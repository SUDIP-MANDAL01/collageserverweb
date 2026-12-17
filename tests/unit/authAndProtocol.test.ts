import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  PROTOCOL_VERSION,
  agentToBackendMessageSchema,
  browserToBackendMessageSchema,
  computeBackoffDelayMs,
} from '../../shared/dist/index.js';
import {
  hashPassword,
  verifyPassword,
  signWsTicket,
  verifyWsTicket,
  sha256Hex,
  constantTimeEqualHex,
} from '../../backend/dist/utils/crypto.js';
import { CredentialStore } from '../../agent/dist/credentials.js';
import { PtyManager } from '../../agent/dist/ptyManager.js';

describe('Unit: Crypto, Auth & Tickets', () => {
  it('hashes and verifies passwords using Argon2id', async () => {
    const hash = await hashPassword('CorrectHorseBatteryStaple!99');
    expect(hash.startsWith('$argon2id$')).toBe(true);
    expect(await verifyPassword(hash, 'CorrectHorseBatteryStaple!99')).toBe(true);
    expect(await verifyPassword(hash, 'wrong-password')).toBe(false);
  });

  it('performs constant-time SHA-256 comparisons', () => {
    const h1 = sha256Hex('secret-token-1');
    const h2 = sha256Hex('secret-token-1');
    const h3 = sha256Hex('secret-token-2');
    expect(constantTimeEqualHex(h1, h2)).toBe(true);
    expect(constantTimeEqualHex(h1, h3)).toBe(false);
  });

  it('signs, validates, and rejects tampered or expired WS tickets', () => {
    const secret = 'test-ticket-secret-must-be-at-least-32-bytes-long';
    const ticket = signWsTicket(
      {
        jti: crypto.randomUUID(),
        userId: crypto.randomUUID(),
        sessionId: 'new',
        deviceId: crypto.randomUUID(),
        exp: Date.now() + 60_000,
      },
      secret,
    );

    const verified = verifyWsTicket(ticket, secret);
    expect(verified).not.toBeNull();

    // Tamper signature
    const tampered = `${ticket.slice(0, -4)}AAAA`;
    expect(verifyWsTicket(tampered, secret)).toBeNull();

    // Expired ticket
    const expired = signWsTicket(
      {
        jti: crypto.randomUUID(),
        userId: crypto.randomUUID(),
        sessionId: 'new',
        deviceId: crypto.randomUUID(),
        exp: Date.now() - 1_000,
      },
      secret,
    );
    expect(verifyWsTicket(expired, secret)).toBeNull();
  });
});

describe('Unit: Protocol Validation & Reconnect Backoff', () => {
  it('validates strict protocol schemas and rejects malformed frames', () => {
    const validConnect = browserToBackendMessageSchema.safeParse({
      v: PROTOCOL_VERSION,
      type: 'terminal:connect',
      id: crypto.randomUUID(),
      deviceId: crypto.randomUUID(),
      cols: 80,
      rows: 24,
    });
    expect(validConnect.success).toBe(true);

    const invalidType = agentToBackendMessageSchema.safeParse({
      v: PROTOCOL_VERSION,
      type: 'agent:exec_arbitrary',
      id: crypto.randomUUID(),
      cmd: 'rm -rf /',
    });
    expect(invalidType.success).toBe(false);

    const invalidResize = browserToBackendMessageSchema.safeParse({
      v: PROTOCOL_VERSION,
      type: 'terminal:resize',
      id: crypto.randomUUID(),
      sessionId: crypto.randomUUID(),
      cols: 5000,
      rows: 24,
    });
    expect(invalidResize.success).toBe(false);
  });

  it('computes bounded exponential backoff with jitter', () => {
    const d0 = computeBackoffDelayMs(0, { baseDelayMs: 1000, maxDelayMs: 60_000, random: () => 0.5 });
    const d3 = computeBackoffDelayMs(3, { baseDelayMs: 1000, maxDelayMs: 60_000, random: () => 0.5 });
    const d20 = computeBackoffDelayMs(20, { baseDelayMs: 1000, maxDelayMs: 60_000, random: () => 1 });
    expect(d0).toBe(1000);
    expect(d3).toBe(8000);
    expect(d20).toBeLessThanOrEqual(60_000);
  });
});

describe('Unit: Agent Encrypted Credential Store & Real PTY Manager', () => {
  it('encrypts credentials at rest with AES-256-GCM and rejects tampering', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rs-cred-test-'));
    try {
      const store = new CredentialStore(tmpDir);
      await store.save({
        deviceId: crypto.randomUUID(),
        deviceName: 'ubuntu-unit',
        deviceSecret: 'rsd_super_secret_device_credential_value_123456',
        wsUrl: 'wss://example.onrender.com/ws/agent',
        backendUrl: 'https://example.onrender.com',
        enrolledAt: new Date().toISOString(),
      });

      const rawFile = await fs.readFile(path.join(tmpDir, 'credentials.enc'), 'utf8');
      expect(rawFile).not.toContain('rsd_super_secret_device_credential_value_123456');

      const loaded = await store.load();
      expect(loaded?.deviceName).toBe('ubuntu-unit');
      expect(loaded?.deviceSecret).toBe('rsd_super_secret_device_credential_value_123456');

      // Tamper ciphertext
      const parsed = JSON.parse(rawFile) as { v: number; iv: string; tag: string; ciphertext: string };
      parsed.ciphertext = Buffer.from('corrupted-bytes').toString('base64');
      await fs.writeFile(path.join(tmpDir, 'credentials.enc'), JSON.stringify(parsed));
      await expect(store.load()).rejects.toThrow();
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('spawns a real interactive PTY, handles UTF-8 output, resize, and clean exit', async () => {
    const sessionId = crypto.randomUUID();
    let readyPid = 0;
    let outputText = '';
    let exitResult: { exitCode: number | null; signal: number | null } | null = null;

    const ptyManager = new PtyManager({
      onReady: (info) => {
        readyPid = info.pid;
      },
      onOutput: ({ dataBase64 }) => {
        outputText += Buffer.from(dataBase64, 'base64').toString('utf8');
      },
      onExit: (info) => {
        exitResult = { exitCode: info.exitCode, signal: info.signal };
      },
      onError: (err) => {
        throw new Error(`Unexpected PTY error: ${err.message}`);
      },
    });

    // Ensure REMOTESHELL_ secret env vars do not leak into child PTY
    process.env.REMOTESHELL_ENROLL_TOKEN = 'rse_must_not_leak';
    ptyManager.createSession({ sessionId, cols: 80, rows: 24, shell: '/bin/sh' });
    delete process.env.REMOTESHELL_ENROLL_TOKEN;

    expect(readyPid).toBeGreaterThan(0);
    ptyManager.resizeSession(sessionId, 100, 30);
    ptyManager.writeInput(
      sessionId,
      1,
      Buffer.from('echo "UNIT_PTY_✓_$REMOTESHELL_ENROLL_TOKEN"\nexit 0\n', 'utf8').toString('base64'),
      'base64',
    );

    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 5000;
      const timer = setInterval(() => {
        if (exitResult) {
          clearInterval(timer);
          resolve();
        } else if (Date.now() > deadline) {
          clearInterval(timer);
          reject(new Error(`Timed out waiting for PTY exit; output=${outputText}`));
        }
      }, 25);
    });

    expect(outputText).toContain('UNIT_PTY_✓_');
    expect(outputText).not.toContain('rse_must_not_leak');
    expect(exitResult?.exitCode).toBe(0);
  });
});
