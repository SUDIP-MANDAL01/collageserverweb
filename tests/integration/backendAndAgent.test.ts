import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { PROTOCOL_VERSION, type BackendToBrowserMessage } from '../../shared/dist/index.js';
import { createRemoteShellServer, type RemoteShellServer } from '../../backend/dist/app.js';
import { enrollDevice, RemoteShellAgentClient } from '../../agent/dist/index.js';
import { apiFetch, CookieJar } from '../helpers/httpClient.js';

describe('Integration: Backend + Real Agent + Real PTY', () => {
  let server: RemoteShellServer;
  let baseUrl: string;
  let wsBaseUrl: string;
  let tmpDir: string;

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rs-int-'));
    server = await createRemoteShellServer({
      configOverrides: {
        NODE_ENV: 'test',
        PORT: '0',
        DB_DRIVER: 'sqlite',
        SQLITE_PATH: path.join(tmpDir, 'test.sqlite'),
        PUBLIC_URL: 'http://127.0.0.1:3001',
        ALLOWED_ORIGINS: 'http://127.0.0.1:3001',
        LOG_LEVEL: 'silent',
      },
    });
    const info = await server.listen();
    baseUrl = info.url;
    wsBaseUrl = baseUrl.replace('http://', 'ws://');
    // Update allowedOrigins & publicUrl dynamically for ephemeral port
    server.config.publicUrl = baseUrl;
    server.config.allowedOrigins.push(baseUrl);
  });

  afterAll(async () => {
    await server.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('registers user, enrolls agent, opens multiple PTYs, resizes, and revokes device', async () => {
    const jar = new CookieJar();
    const reg = await apiFetch<{ user: { id: string } }>(baseUrl, jar, '/api/v1/auth/register', {
      method: 'POST',
      body: JSON.stringify({
        email: 'operator@example.com',
        displayName: 'Operator One',
        password: 'StrongPassword!2026',
      }),
    });
    expect(reg.status).toBe(201);

    const tokRes = await apiFetch<{ token: string }>(baseUrl, jar, '/api/v1/devices/enroll-tokens', {
      method: 'POST',
      body: JSON.stringify({ deviceName: 'ubuntu-server-01' }),
    });
    expect(tokRes.status).toBe(201);

    const agentDataDir = path.join(tmpDir, 'agent-home');
    const enrolled = await enrollDevice({
      backendUrl: baseUrl,
      enrollmentToken: tokRes.data.token,
      dataDir: agentDataDir,
    });
    expect(enrolled.deviceName).toBe('ubuntu-server-01');

    // Start real agent
    const agent = new RemoteShellAgentClient({ dataDir: agentDataDir });
    await agent.start(false);

    // Wait until device shows online via API
    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 5000;
      const timer = setInterval(async () => {
        const devList = await apiFetch<{ devices: { id: string; status: string }[] }>(
          baseUrl,
          jar,
          '/api/v1/devices',
        );
        const found = devList.data.devices.find((d) => d.id === enrolled.deviceId);
        if (found?.status === 'online') {
          clearInterval(timer);
          resolve();
        } else if (Date.now() > deadline) {
          clearInterval(timer);
          reject(new Error('Agent did not come online in time'));
        }
      }, 50);
    });

    // Open two concurrent terminal sessions via WS tickets
    async function openSession(): Promise<{
      ws: WebSocket;
      sessionId: string;
      getOutput: () => string;
    }> {
      const ticketRes = await apiFetch<{ ticket: string }>(baseUrl, jar, '/api/v1/sessions/ws-ticket', {
        method: 'POST',
        body: JSON.stringify({ deviceId: enrolled.deviceId }),
      });
      expect(ticketRes.status).toBe(200);

      const ws = new WebSocket(
        `${wsBaseUrl}/ws/client?ticket=${encodeURIComponent(ticketRes.data.ticket)}`,
        { origin: baseUrl },
      );

      let sessionId = '';
      let output = '';

      await new Promise<void>((resolve, reject) => {
        ws.on('open', () => {
          ws.send(
            JSON.stringify({
              v: PROTOCOL_VERSION,
              type: 'terminal:connect',
              id: 'msg-connect-1',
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
            resolve();
          } else if (msg.type === 'terminal:output') {
            output += Buffer.from(msg.data, 'base64').toString('utf8');
          }
        });
        ws.on('error', reject);
      });

      return { ws, sessionId, getOutput: () => output };
    }

    const term1 = await openSession();
    const term2 = await openSession();
    expect(term1.sessionId).not.toBe(term2.sessionId);

    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 3000;
      const timer = setInterval(() => {
        if (agent.activePtyCount === 2) {
          clearInterval(timer);
          resolve();
        } else if (Date.now() > deadline) {
          clearInterval(timer);
          reject(new Error(`Expected 2 active PTYs, got ${agent.activePtyCount}`));
        }
      }, 25);
    });

    // Resize & run command in term1
    term1.ws.send(
      JSON.stringify({
        v: PROTOCOL_VERSION,
        type: 'terminal:resize',
        id: 'msg-resize-1',
        sessionId: term1.sessionId,
        cols: 120,
        rows: 40,
      }),
    );
    term1.ws.send(
      JSON.stringify({
        v: PROTOCOL_VERSION,
        type: 'terminal:input',
        id: 'msg-input-1',
        sessionId: term1.sessionId,
        seq: 1,
        data: Buffer.from('echo "INT_SHELL_OK" && stty size\n', 'utf8').toString('base64'),
        encoding: 'base64',
      }),
    );

    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 5000;
      const timer = setInterval(() => {
        if (term1.getOutput().includes('INT_SHELL_OK') && term1.getOutput().includes('40 120')) {
          clearInterval(timer);
          resolve();
        } else if (Date.now() > deadline) {
          clearInterval(timer);
          reject(new Error(`Timed out waiting for shell output: ${term1.getOutput()}`));
        }
      }, 40);
    });

    // Close term2 explicitly
    const closeRes = await apiFetch(baseUrl, jar, `/api/v1/sessions/${term2.sessionId}/terminate`, {
      method: 'POST',
    });
    expect(closeRes.status).toBe(200);
    term1.ws.close();
    term2.ws.close();

    // Revoke device and verify agent enters permanent revoked state
    const revokeRes = await apiFetch(baseUrl, jar, `/api/v1/devices/${enrolled.deviceId}/revoke`, {
      method: 'POST',
    });
    expect(revokeRes.status).toBe(200);

    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 3000;
      const timer = setInterval(() => {
        if (agent.isRevoked && !agent.isConnected) {
          clearInterval(timer);
          resolve();
        } else if (Date.now() > deadline) {
          clearInterval(timer);
          reject(new Error('Agent did not process revocation'));
        }
      }, 25);
    });

    await agent.stop(false);
  });
});
