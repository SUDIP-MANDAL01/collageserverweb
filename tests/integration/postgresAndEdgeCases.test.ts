import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { PROTOCOL_VERSION, type BackendToBrowserMessage } from '../../shared/dist/index.js';
import { createRemoteShellServer, type RemoteShellServer } from '../../backend/dist/app.js';
import { PgDatabaseAdapter } from '../../backend/dist/db/pgAdapter.js';
import { UserRepository } from '../../backend/dist/repositories/userRepository.js';
import { DeviceRepository } from '../../backend/dist/repositories/deviceRepository.js';
import { hashPassword, sha256Hex } from '../../backend/dist/utils/crypto.js';
import { enrollDevice, RemoteShellAgentClient } from '../../agent/dist/index.js';
import { apiFetch, CookieJar } from '../helpers/httpClient.js';

describe('Integration: Interactive PTY Signals, Large Output & Credential Rotation', () => {
  let server: RemoteShellServer;
  let baseUrl: string;
  let wsBaseUrl: string;
  let tmpDir: string;
  let activeAgent: RemoteShellAgentClient | null = null;

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rs-edge-'));
    server = await createRemoteShellServer({
      configOverrides: {
        NODE_ENV: 'test',
        PORT: '0',
        DB_DRIVER: 'sqlite',
        SQLITE_PATH: path.join(tmpDir, 'edge.sqlite'),
        PUBLIC_URL: 'http://127.0.0.1:3001',
        ALLOWED_ORIGINS: 'http://127.0.0.1:3001',
        LOG_LEVEL: 'silent',
      },
    });
    const info = await server.listen();
    baseUrl = info.url;
    wsBaseUrl = baseUrl.replace('http://', 'ws://');
    server.config.publicUrl = baseUrl;
    server.config.allowedOrigins.push(baseUrl);
  });

  afterAll(async () => {
    await activeAgent?.stop(false);
    await server.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('handles Ctrl+C signal interruption, >100KB output, and credential rotation', async () => {
    const jar = new CookieJar();
    await apiFetch(baseUrl, jar, '/api/v1/auth/register', {
      method: 'POST',
      body: JSON.stringify({
        email: 'edge@example.com',
        displayName: 'Edge Tester',
        password: 'EdgeStrongPassword!2026',
      }),
    });

    const tok1 = await apiFetch<{ token: string }>(baseUrl, jar, '/api/v1/devices/enroll-tokens', {
      method: 'POST',
      body: JSON.stringify({ deviceName: 'ubuntu-edge' }),
    });
    const agentDir = path.join(tmpDir, 'agent');
    const enrolled = await enrollDevice({
      backendUrl: baseUrl,
      enrollmentToken: tok1.data.token,
      dataDir: agentDir,
    });

    // Duplicate new enrollment with same active device name should fail with 409
    const dupTok = await apiFetch(baseUrl, jar, '/api/v1/devices/enroll-tokens', {
      method: 'POST',
      body: JSON.stringify({ deviceName: 'ubuntu-edge' }),
    });
    expect(dupTok.status).toBe(409);

    activeAgent = new RemoteShellAgentClient({ dataDir: agentDir });
    await activeAgent.start(false);
    await new Promise((r) => setTimeout(r, 200));

    const ticketRes = await apiFetch<{ ticket: string }>(baseUrl, jar, '/api/v1/sessions/ws-ticket', {
      method: 'POST',
      body: JSON.stringify({ deviceId: enrolled.deviceId }),
    });
    const ws = new WebSocket(`${wsBaseUrl}/ws/client?ticket=${encodeURIComponent(ticketRes.data.ticket)}`, {
      origin: baseUrl,
    });

    let sessionId = '';
    let output = '';
    let seq = 0;

    await new Promise<void>((resolve, reject) => {
      ws.on('open', () => {
        ws.send(
          JSON.stringify({
            v: PROTOCOL_VERSION,
            type: 'terminal:connect',
            id: crypto.randomUUID(),
            deviceId: enrolled.deviceId,
            cols: 80,
            rows: 24,
          }),
        );
      });
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString()) as BackendToBrowserMessage;
        if (msg.type === 'terminal:connected') {
          sessionId = msg.sessionId;
          // Start a long sleep, then interrupt with Ctrl+C (\x03)
          seq += 1;
          ws.send(
            JSON.stringify({
              v: PROTOCOL_VERSION,
              type: 'terminal:input',
              id: crypto.randomUUID(),
              sessionId,
              seq,
              data: Buffer.from('sleep 30\n', 'utf8').toString('base64'),
              encoding: 'base64',
            }),
          );
          setTimeout(() => {
            seq += 1;
            ws.send(
              JSON.stringify({
                v: PROTOCOL_VERSION,
                type: 'terminal:input',
                id: crypto.randomUUID(),
                sessionId,
                seq,
                data: Buffer.from('\x03echo "AFTER_SIGINT"\n', 'utf8').toString('base64'),
                encoding: 'base64',
              }),
            );
          }, 150);
        } else if (msg.type === 'terminal:output') {
          output += Buffer.from(msg.data, 'base64').toString('utf8');
          if (output.includes('AFTER_SIGINT')) resolve();
        }
      });
      ws.on('error', reject);
    });

    // Large output (> 100 KB) without dropping data or crashing frame limits
    output = '';
    seq += 1;
    ws.send(
      JSON.stringify({
        v: PROTOCOL_VERSION,
        type: 'terminal:input',
        id: crypto.randomUUID(),
        sessionId,
        seq,
        data: Buffer.from(
          'node -e "console.log(\'X\'.repeat(110000)); console.log(\'LARGE_\' + \'DONE\')"\n',
          'utf8',
        ).toString('base64'),
        encoding: 'base64',
      }),
    );

    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 5000;
      const timer = setInterval(() => {
        if (output.includes('LARGE_DONE')) {
          clearInterval(timer);
          resolve();
        } else if (Date.now() > deadline) {
          clearInterval(timer);
          reject(new Error(`Timed out waiting for large output; len=${output.length}`));
        }
      }, 40);
    });

    expect(output.length).toBeGreaterThan(100_000);
    ws.close();

    // Credential rotation: old secret invalidated when rotation token is used
    const oldCredsRaw = await fs.readFile(path.join(agentDir, 'credentials.enc'), 'utf8');
    const rotRes = await apiFetch<{ token: string }>(
      baseUrl,
      jar,
      `/api/v1/devices/${enrolled.deviceId}/rotate-credential`,
      { method: 'POST' },
    );
    expect(rotRes.status).toBe(201);

    await activeAgent.stop(false);
    const rotated = await enrollDevice({
      backendUrl: baseUrl,
      enrollmentToken: rotRes.data.token,
      dataDir: agentDir,
    });
    expect(rotated.deviceId).toBe(enrolled.deviceId);
    const newCredsRaw = await fs.readFile(path.join(agentDir, 'credentials.enc'), 'utf8');
    expect(newCredsRaw).not.toBe(oldCredsRaw);

    activeAgent = new RemoteShellAgentClient({ dataDir: agentDir });
    await activeAgent.start(false);
    await new Promise((r) => setTimeout(r, 200));
    expect(activeAgent.isConnected).toBe(true);
  });
});

describe('Integration: Real PostgreSQL Migration & Repository Roundtrip', () => {
  it('runs 001_initial_schema.sql against PostgreSQL and verifies user/device/credential queries', async () => {
    const pgAdminUrl = process.env.TEST_POSTGRES_URL || 'postgresql://localhost:5432/postgres';
    const tempDbName = `remoteshell_test_${Date.now()}`;
    let adminPg: PgDatabaseAdapter | null = null;
    let testPg: PgDatabaseAdapter | null = null;

    try {
      adminPg = new PgDatabaseAdapter(pgAdminUrl);
      const reachable = await adminPg.healthCheck();
      if (!reachable) {
        // Local PostgreSQL not accessible in this environment; skip gracefully
        return;
      }

      await adminPg.execute(`CREATE DATABASE ${tempDbName}`);
      const testUrl = new URL(pgAdminUrl);
      testUrl.pathname = `/${tempDbName}`;

      testPg = new PgDatabaseAdapter(testUrl.toString());
      const applied = await testPg.runMigrations();
      expect(applied).toContain('001_initial_schema.sql');

      const users = new UserRepository(testPg);
      const devices = new DeviceRepository(testPg);

      const user = await users.createUser({
        email: 'pgtest@example.com',
        displayName: 'PG Operator',
        passwordHash: await hashPassword('PostgresPassword!2026'),
      });

      const tok = await devices.createEnrollmentToken({
        userId: user.id,
        deviceName: 'pg-ubuntu-host',
        tokenHash: sha256Hex('rse_pg_token_1234567890123456'),
        expiresAt: new Date(Date.now() + 60_000),
      });
      expect(tok.deviceName).toBe('pg-ubuntu-host');

      const enrolled = await devices.consumeEnrollmentToken({
        tokenHash: sha256Hex('rse_pg_token_1234567890123456'),
        secretHash: sha256Hex('rsd_pg_secret_123456789012345678901234567890'),
        hostname: 'pg-host',
        platform: 'linux 6.8',
        arch: 'x64',
        agentVersion: '1.0.0',
      });
      expect(enrolled).not.toBeNull();

      const verifyOk = await devices.verifyAgentCredentials(
        enrolled!.device.id,
        'rsd_pg_secret_123456789012345678901234567890',
      );
      expect('device' in verifyOk).toBe(true);

      await devices.markAgentConnected(enrolled!.device.id, {
        hostname: 'pg-host',
        platform: 'linux 6.8',
        arch: 'x64',
        agentVersion: '1.0.0',
      });

      const resetCount = await devices.markAllOnlineDevicesOffline();
      expect(resetCount).toBe(1);
    } finally {
      await testPg?.close();
      if (adminPg) {
        await adminPg.execute(`DROP DATABASE IF EXISTS ${tempDbName} WITH (FORCE)`).catch(() => {});
        await adminPg.close();
      }
    }
  });
});
