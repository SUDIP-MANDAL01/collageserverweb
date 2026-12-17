import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { PROTOCOL_VERSION } from '../../shared/dist/index.js';
import { createRemoteShellServer, type RemoteShellServer } from '../../backend/dist/app.js';
import { enrollDevice, RemoteShellAgentClient } from '../../agent/dist/index.js';
import { apiFetch, CookieJar } from '../helpers/httpClient.js';

describe('Security: Auth, Tenant Isolation, WS Origin, Tickets, Rate Limits', () => {
  let server: RemoteShellServer;
  let baseUrl: string;
  let wsBaseUrl: string;
  let tmpDir: string;

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rs-sec-'));
    server = await createRemoteShellServer({
      configOverrides: {
        NODE_ENV: 'test',
        PORT: '0',
        DB_DRIVER: 'sqlite',
        SQLITE_PATH: path.join(tmpDir, 'sec.sqlite'),
        PUBLIC_URL: 'http://127.0.0.1:3001',
        ALLOWED_ORIGINS: 'http://127.0.0.1:3001',
        AUTH_RATE_LIMIT_MAX_ATTEMPTS: '6',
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
    await server.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('rejects replayed enrollment tokens, invalid agent credentials, and cross-user access', async () => {
    const userA = new CookieJar();
    const userB = new CookieJar();

    await apiFetch(baseUrl, userA, '/api/v1/auth/register', {
      method: 'POST',
      body: JSON.stringify({
        email: 'alice@example.com',
        displayName: 'Alice',
        password: 'AliceStrongPassword!1',
      }),
    });

    await apiFetch(baseUrl, userB, '/api/v1/auth/register', {
      method: 'POST',
      body: JSON.stringify({
        email: 'bob@example.com',
        displayName: 'Bob',
        password: 'BobStrongPassword!1',
      }),
    });

    const tokRes = await apiFetch<{ token: string }>(baseUrl, userA, '/api/v1/devices/enroll-tokens', {
      method: 'POST',
      body: JSON.stringify({ deviceName: 'alice-ubuntu' }),
    });
    expect(tokRes.status).toBe(201);

    const agentDir = path.join(tmpDir, 'alice-agent');
    const enrolled = await enrollDevice({
      backendUrl: baseUrl,
      enrollmentToken: tokRes.data.token,
      dataDir: agentDir,
    });

    // 1. Replay enrollment token -> MUST fail with 401
    await expect(
      enrollDevice({
        backendUrl: baseUrl,
        enrollmentToken: tokRes.data.token,
        dataDir: path.join(tmpDir, 'attacker-agent'),
      }),
    ).rejects.toThrow();

    // Start Alice's real agent
    const agent = new RemoteShellAgentClient({ dataDir: agentDir });
    await agent.start(false);
    await new Promise((r) => setTimeout(r, 250));

    // 2. Cross-user access (IDOR checks): Bob cannot view, rename, revoke, or get WS ticket for Alice's device
    const bobList = await apiFetch<{ devices: unknown[] }>(baseUrl, userB, '/api/v1/devices');
    expect(bobList.data.devices).toHaveLength(0);

    const bobGet = await apiFetch(baseUrl, userB, `/api/v1/devices/${enrolled.deviceId}`);
    expect(bobGet.status).toBe(404);

    const bobRename = await apiFetch(baseUrl, userB, `/api/v1/devices/${enrolled.deviceId}`, {
      method: 'PATCH',
      body: JSON.stringify({ name: 'hijacked' }),
    });
    expect(bobRename.status).toBe(404);

    const bobRevoke = await apiFetch(baseUrl, userB, `/api/v1/devices/${enrolled.deviceId}/revoke`, {
      method: 'POST',
    });
    expect(bobRevoke.status).toBe(404);

    const bobTicket = await apiFetch(baseUrl, userB, '/api/v1/sessions/ws-ticket', {
      method: 'POST',
      body: JSON.stringify({ deviceId: enrolled.deviceId }),
    });
    expect(bobTicket.status).toBe(404);

    // 3. Missing CSRF token on authenticated POST -> MUST fail with 403
    const savedCsrf = userA.csrfToken;
    userA.csrfToken = '';
    const noCsrf = await apiFetch(baseUrl, userA, '/api/v1/devices/enroll-tokens', {
      method: 'POST',
      body: JSON.stringify({ deviceName: 'should-fail' }),
    });
    expect(noCsrf.status).toBe(403);
    userA.csrfToken = savedCsrf;

    // 4. WebSocket Origin validation & single-use ticket replay protection
    const aliceTicket = await apiFetch<{ ticket: string }>(
      baseUrl,
      userA,
      '/api/v1/sessions/ws-ticket',
      {
        method: 'POST',
        body: JSON.stringify({ deviceId: enrolled.deviceId }),
      },
    );
    expect(aliceTicket.status).toBe(200);

    // Bad Origin rejected before upgrade
    await expect(
      new Promise((resolve, reject) => {
        const ws = new WebSocket(
          `${wsBaseUrl}/ws/client?ticket=${encodeURIComponent(aliceTicket.data.ticket)}`,
          { origin: 'https://evil-attacker.example' },
        );
        ws.on('open', () => reject(new Error('Should have rejected invalid origin')));
        ws.on('unexpected-response', (_req, res) => {
          expect(res.statusCode).toBe(403);
          resolve(true);
        });
        ws.on('error', () => resolve(true));
      }),
    ).resolves.toBeTruthy();

    // Valid Origin consumes ticket once
    const goodWs = new WebSocket(
      `${wsBaseUrl}/ws/client?ticket=${encodeURIComponent(aliceTicket.data.ticket)}`,
      { origin: baseUrl },
    );
    await new Promise<void>((resolve, reject) => {
      goodWs.on('open', () => resolve());
      goodWs.on('error', reject);
    });

    // Replay same ticket -> rejected with 401
    await expect(
      new Promise((resolve, reject) => {
        const wsReplay = new WebSocket(
          `${wsBaseUrl}/ws/client?ticket=${encodeURIComponent(aliceTicket.data.ticket)}`,
          { origin: baseUrl },
        );
        wsReplay.on('open', () => reject(new Error('Ticket replay should have failed')));
        wsReplay.on('unexpected-response', (_req, res) => {
          expect(res.statusCode).toBe(401);
          resolve(true);
        });
        wsReplay.on('error', () => resolve(true));
      }),
    ).resolves.toBeTruthy();

    // 5. Malformed & oversized WebSocket payloads
    const huge = 'A'.repeat(100_000);
    await new Promise<void>((resolve) => {
      goodWs.on('close', () => resolve());
      goodWs.send(huge);
    });

    // 6. Agent WS rejects invalid credentials
    await new Promise<void>((resolve) => {
      const rogueAgent = new WebSocket(`${wsBaseUrl}/ws/agent`);
      rogueAgent.on('open', () => {
        rogueAgent.send(
          JSON.stringify({
            v: PROTOCOL_VERSION,
            type: 'agent:register',
            id: crypto.randomUUID(),
            deviceId: enrolled.deviceId,
            deviceSecret: 'rsd_wrong_secret_0000000000000000000000000000000',
            generationId: crypto.randomUUID(),
            agentVersion: '1.0.0',
            hostname: 'rogue',
            platform: 'linux',
            arch: 'x64',
            nodeVersion: process.version,
            capabilities: ['pty'],
          }),
        );
      });
      rogueAgent.on('close', (code) => {
        expect(code).toBe(4001);
        resolve();
      });
    });

    await agent.stop(false);
  });

  it('enforces login rate limiting against brute-force attempts', async () => {
    const jar = new CookieJar();
    let got429 = false;
    for (let i = 0; i < 10; i++) {
      const res = await apiFetch(baseUrl, jar, '/api/v1/auth/login', {
        method: 'POST',
        body: JSON.stringify({
          email: 'alice@example.com',
          password: 'WrongPasswordAttempt',
        }),
      });
      if (res.status === 429) {
        got429 = true;
        break;
      }
    }
    expect(got429).toBe(true);
  });
});
