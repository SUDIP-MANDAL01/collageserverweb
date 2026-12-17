import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { PROTOCOL_VERSION, type BackendToBrowserMessage } from '../../shared/dist/index.js';
import { createRemoteShellServer, type RemoteShellServer } from '../../backend/dist/app.js';
import { enrollDevice, RemoteShellAgentClient } from '../../agent/dist/index.js';
import { apiFetch, CookieJar } from '../helpers/httpClient.js';

describe('E2E: Full Lifecycle (Enroll -> Terminal -> Browser Reconnect -> Agent Restart -> Revoke)', () => {
  let server: RemoteShellServer;
  let baseUrl: string;
  let wsBaseUrl: string;
  let tmpDir: string;
  let activeAgent: RemoteShellAgentClient | null = null;

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rs-e2e-'));
    server = await createRemoteShellServer({
      configOverrides: {
        NODE_ENV: 'test',
        PORT: '0',
        DB_DRIVER: 'sqlite',
        SQLITE_PATH: path.join(tmpDir, 'e2e.sqlite'),
        PUBLIC_URL: 'http://127.0.0.1:3001',
        ALLOWED_ORIGINS: 'http://127.0.0.1:3001',
        TERMINAL_RECONNECT_GRACE_SECONDS: '30',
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
    await activeAgent?.stop(true);
    await server.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('completes the entire end-to-end operator workflow', async () => {
    const jar = new CookieJar();
    const reg = await apiFetch(baseUrl, jar, '/api/v1/auth/register', {
      method: 'POST',
      body: JSON.stringify({
        email: 'e2e@example.com',
        displayName: 'E2E User',
        password: 'E2ESecurePassword!2026',
      }),
    });
    expect(reg.status).toBe(201);

    const tokenRes = await apiFetch<{ token: string }>(
      baseUrl,
      jar,
      '/api/v1/devices/enroll-tokens',
      {
        method: 'POST',
        body: JSON.stringify({ deviceName: 'e2e-ubuntu-box' }),
      },
    );

    const agentDir = path.join(tmpDir, 'agent');
    const enrolled = await enrollDevice({
      backendUrl: baseUrl,
      enrollmentToken: tokenRes.data.token,
      dataDir: agentDir,
    });

    // 1. Start agent
    let agent = new RemoteShellAgentClient({ dataDir: agentDir });
    activeAgent = agent;
    await agent.start(true);
    await new Promise((r) => setTimeout(r, 200));

    // 2. Open browser terminal & run command
    const t1 = await apiFetch<{ ticket: string }>(baseUrl, jar, '/api/v1/sessions/ws-ticket', {
      method: 'POST',
      body: JSON.stringify({ deviceId: enrolled.deviceId }),
    });
    const ws1 = new WebSocket(`${wsBaseUrl}/ws/client?ticket=${encodeURIComponent(t1.data.ticket)}`, {
      origin: baseUrl,
    });

    let sessionId = '';
    let out1 = '';
    await new Promise<void>((resolve, reject) => {
      ws1.on('open', () => {
        ws1.send(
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
      ws1.on('message', (raw) => {
        const msg = JSON.parse(raw.toString()) as BackendToBrowserMessage;
        if (msg.type === 'terminal:connected') {
          sessionId = msg.sessionId;
          ws1.send(
            JSON.stringify({
              v: PROTOCOL_VERSION,
              type: 'terminal:input',
              id: crypto.randomUUID(),
              sessionId,
              seq: 1,
              data: Buffer.from('export RS_E2E_VAR="PERSISTED"\necho "FIRST_$RS_E2E_VAR"\n', 'utf8').toString('base64'),
              encoding: 'base64',
            }),
          );
        } else if (msg.type === 'terminal:output') {
          out1 += Buffer.from(msg.data, 'base64').toString('utf8');
          if (out1.includes('FIRST_PERSISTED')) resolve();
        } else if (msg.type === 'terminal:error') {
          reject(new Error(`ws1 error: ${msg.message}`));
        }
      });
      ws1.on('error', reject);
    });

    // 3. Disconnect browser without closing session (simulates tab refresh / Wi-Fi blip)
    ws1.send(
      JSON.stringify({
        v: PROTOCOL_VERSION,
        type: 'terminal:disconnect',
        id: crypto.randomUUID(),
        sessionId,
        closeSession: false,
      }),
    );
    ws1.close();
    await new Promise((r) => setTimeout(r, 150));

    // 4. Reconnect browser to the exact same sessionId & verify env var + scrollback survived!
    const t2 = await apiFetch<{ ticket: string }>(baseUrl, jar, '/api/v1/sessions/ws-ticket', {
      method: 'POST',
      body: JSON.stringify({ deviceId: enrolled.deviceId, sessionId }),
    });
    expect(t2.status).toBe(200);

    const ws2 = new WebSocket(`${wsBaseUrl}/ws/client?ticket=${encodeURIComponent(t2.data.ticket)}`, {
      origin: baseUrl,
    });

    let reattached = false;
    let out2 = '';
    await new Promise<void>((resolve, reject) => {
      ws2.on('open', () => {
        ws2.send(
          JSON.stringify({
            v: PROTOCOL_VERSION,
            type: 'terminal:connect',
            id: crypto.randomUUID(),
            deviceId: enrolled.deviceId,
            sessionId,
            cols: 80,
            rows: 24,
          }),
        );
      });
      ws2.on('message', (raw) => {
        const msg = JSON.parse(raw.toString()) as BackendToBrowserMessage;
        if (msg.type === 'terminal:connected') {
          reattached = msg.reattached;
          ws2.send(
            JSON.stringify({
              v: PROTOCOL_VERSION,
              type: 'terminal:input',
              id: crypto.randomUUID(),
              sessionId,
              seq: 2,
              data: Buffer.from('echo "SECOND_$RS_E2E_VAR"\n', 'utf8').toString('base64'),
              encoding: 'base64',
            }),
          );
        } else if (msg.type === 'terminal:output') {
          out2 += Buffer.from(msg.data, 'base64').toString('utf8');
          if (out2.includes('SECOND_PERSISTED')) resolve();
        }
      });
      ws2.on('error', reject);
    });
    expect(reattached).toBe(true);
    expect(out2).toContain('FIRST_PERSISTED');
    ws2.close();

    // 5. Restart agent completely from encrypted credentials.enc
    await agent.stop(true);
    await new Promise((r) => setTimeout(r, 150));

    let devCheck = await apiFetch<{ devices: { id: string; status: string }[] }>(
      baseUrl,
      jar,
      '/api/v1/devices',
    );
    expect(devCheck.data.devices[0]?.status).toBe('offline');

    agent = new RemoteShellAgentClient({ dataDir: agentDir });
    activeAgent = agent;
    await agent.start(true);
    await new Promise((r) => setTimeout(r, 250));

    devCheck = await apiFetch<{ devices: { id: string; status: string }[] }>(
      baseUrl,
      jar,
      '/api/v1/devices',
    );
    expect(devCheck.data.devices[0]?.status).toBe('online');

    // 6. Revoke device and confirm revoked agent cannot reconnect
    const revoke = await apiFetch(baseUrl, jar, `/api/v1/devices/${enrolled.deviceId}/revoke`, {
      method: 'POST',
    });
    expect(revoke.status).toBe(200);
    await new Promise((r) => setTimeout(r, 200));
    expect(agent.isRevoked).toBe(true);
    await agent.stop(true);

    // Attempt fresh start after revocation -> backend rejects with 4003 DEVICE_REVOKED
    const revokedAgent = new RemoteShellAgentClient({ dataDir: agentDir });
    activeAgent = revokedAgent;
    await revokedAgent.start(true);
    await new Promise((r) => setTimeout(r, 250));
    expect(revokedAgent.isRevoked).toBe(true);
    expect(revokedAgent.isConnected).toBe(false);
    await revokedAgent.stop(true);
  });
});
