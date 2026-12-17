import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import {
  PROTOCOL_LIMITS,
  PROTOCOL_VERSION,
  WS_CLOSE_CODES,
  backendToAgentMessageSchema,
  computeBackoffDelayMs,
  type AgentToBackendMessage,
} from '@remoteshell/shared';
import { CredentialStore, type StoredDeviceCredentials } from './credentials.js';
import { PtyManager } from './ptyManager.js';

export const AGENT_VERSION = '1.0.0';

export interface EnrollResult {
  deviceId: string;
  deviceName: string;
  wsUrl: string;
}

export function validateBackendUrl(backendUrl: string, allowInsecureLocal: boolean = true): URL {
  const url = new URL(backendUrl);
  const isLocalHost =
    url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '::1';

  if (url.protocol === 'https:') return url;
  if (url.protocol === 'http:' && isLocalHost && allowInsecureLocal) return url;

  throw new Error(
    `Refusing insecure backend URL "${backendUrl}". Use https:// for remote servers.`,
  );
}

export function validateWsUrl(wsUrl: string, allowInsecureLocal: boolean = true): URL {
  const url = new URL(wsUrl);
  const isLocalHost =
    url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '::1';

  if (url.protocol === 'wss:') return url;
  if (
    url.protocol === 'ws:' &&
    (process.env.REMOTESHELL_ALLOW_INSECURE_WS === 'true' || (isLocalHost && allowInsecureLocal))
  ) {
    return url;
  }

  throw new Error(`Refusing insecure WebSocket URL "${wsUrl}". Use wss:// for remote servers.`);
}

export async function enrollDevice(params: {
  backendUrl: string;
  enrollmentToken: string;
  dataDir?: string;
}): Promise<EnrollResult> {
  const baseUrl = validateBackendUrl(params.backendUrl.replace(/\/$/, ''));
  const enrollEndpoint = `${baseUrl.toString().replace(/\/$/, '')}/api/v1/agent/enroll`;
  const store = new CredentialStore(params.dataDir);
  const existing = await store.load().catch(() => null);

  const response = await fetch(enrollEndpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      enrollmentToken: params.enrollmentToken.trim(),
      hostname: os.hostname(),
      platform: `${os.platform()} ${os.release()}`,
      arch: os.arch(),
      agentVersion: AGENT_VERSION,
      reEnrollDeviceId: existing?.deviceId,
    }),
  });

  if (!response.ok) {
    const errBody = (await response.json().catch(() => ({}))) as { error?: string };
    throw new Error(errBody.error || `Enrollment failed with HTTP ${response.status}`);
  }

  const data = (await response.json()) as {
    deviceId: string;
    deviceName: string;
    deviceSecret: string;
    wsUrl: string;
  };

  const creds: StoredDeviceCredentials = {
    deviceId: data.deviceId,
    deviceName: data.deviceName,
    deviceSecret: data.deviceSecret,
    wsUrl: data.wsUrl,
    backendUrl: baseUrl.toString().replace(/\/$/, ''),
    enrolledAt: new Date().toISOString(),
  };

  await store.save(creds);

  return {
    deviceId: creds.deviceId,
    deviceName: creds.deviceName,
    wsUrl: creds.wsUrl,
  };
}

export interface AgentClientOptions {
  dataDir?: string;
  credentials?: StoredDeviceCredentials;
  onStatusChange?: (status: 'connecting' | 'connected' | 'disconnected' | 'revoked') => void;
  onLog?: (level: 'info' | 'warn' | 'error', message: string, meta?: Record<string, unknown>) => void;
}

export class RemoteShellAgentClient {
  private readonly store: CredentialStore;
  private readonly ptyManager: PtyManager;
  private credentials: StoredDeviceCredentials | null;
  private ws: WebSocket | null = null;
  private generationId: string | null = null;
  private stopped = false;
  private revoked = false;
  private reconnectAttempt = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private lastPongAt = 0;
  private heartbeatIntervalMs: number = PROTOCOL_LIMITS.HEARTBEAT_INTERVAL_MS;
  private readonly pidPath: string;
  private readonly onStatusChange?: AgentClientOptions['onStatusChange'];
  private readonly onLog: NonNullable<AgentClientOptions['onLog']>;

  constructor(options: AgentClientOptions = {}) {
    this.store = new CredentialStore(options.dataDir);
    this.credentials = options.credentials ?? null;
    this.pidPath = path.join(this.store.dir, 'agent.pid');
    this.onStatusChange = options.onStatusChange;
    this.onLog =
      options.onLog ??
      ((level, msg, meta) => {
        const line = meta ? `${msg} ${JSON.stringify(meta)}` : msg;
        if (level === 'error') console.error(`[agent] ${line}`);
        else if (level === 'warn') console.warn(`[agent] ${line}`);
        else console.log(`[agent] ${line}`);
      });

    this.ptyManager = new PtyManager(
      {
        onReady: ({ sessionId, pid, shell, cols, rows }) => {
          this.send({
            v: PROTOCOL_VERSION,
            type: 'terminal:ready',
            id: crypto.randomUUID(),
            sessionId,
            pid,
            shell,
            cols,
            rows,
          });
        },
        onOutput: ({ sessionId, seq, dataBase64 }) => {
          this.send({
            v: PROTOCOL_VERSION,
            type: 'terminal:output',
            id: crypto.randomUUID(),
            sessionId,
            seq,
            data: dataBase64,
            encoding: 'base64',
          });
        },
        onExit: ({ sessionId, exitCode, signal }) => {
          this.send({
            v: PROTOCOL_VERSION,
            type: 'terminal:exit',
            id: crypto.randomUUID(),
            sessionId,
            exitCode,
            signal,
          });
        },
        onError: ({ sessionId, code, message }) => {
          this.send({
            v: PROTOCOL_VERSION,
            type: 'terminal:error',
            id: crypto.randomUUID(),
            sessionId,
            code,
            message,
          });
        },
      },
      () => this.ws?.bufferedAmount ?? 0,
    );
  }

  get isRevoked(): boolean {
    return this.revoked;
  }

  get isConnected(): boolean {
    return Boolean(this.ws && this.ws.readyState === WebSocket.OPEN);
  }

  get activePtyCount(): number {
    return this.ptyManager.activeCount;
  }

  async acquirePidLock(): Promise<void> {
    await this.store.ensureDataDir();
    try {
      const existingRaw = await fs.readFile(this.pidPath, 'utf8');
      const existingPid = Number(existingRaw.trim());
      if (Number.isInteger(existingPid) && existingPid > 0 && existingPid !== process.pid) {
        try {
          process.kill(existingPid, 0);
          throw new Error(`RemoteShell agent is already running (PID ${existingPid})`);
        } catch (err) {
          if (err instanceof Error && err.message.includes('already running')) {
            throw err;
          }
          // Stale PID file; safe to overwrite
        }
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes('already running')) {
        throw err;
      }
    }
    await fs.writeFile(this.pidPath, `${process.pid}\n`, { mode: 0o600 });
  }

  async releasePidLock(): Promise<void> {
    try {
      const raw = await fs.readFile(this.pidPath, 'utf8');
      if (Number(raw.trim()) === process.pid) {
        await fs.rm(this.pidPath, { force: true });
      }
    } catch {
      // Ignore missing PID file
    }
  }

  async start(usePidLock: boolean = true): Promise<void> {
    if (!this.credentials) {
      this.credentials = await this.store.load();
    }
    if (!this.credentials) {
      throw new Error('No enrolled device credentials found. Run enrollment first.');
    }

    if (usePidLock) {
      await this.acquirePidLock();
    }

    this.stopped = false;
    this.revoked = false;
    this.connect();
  }

  async stop(usePidLock: boolean = true): Promise<void> {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.ptyManager.closeAll();
    if (this.ws) {
      const socket = this.ws;
      this.ws = null;
      if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
        socket.close(WS_CLOSE_CODES.GOING_AWAY, 'Agent shutting down');
      }
    }
    if (usePidLock) {
      await this.releasePidLock();
    }
  }

  private connect(): void {
    if (this.stopped || this.revoked || !this.credentials) return;

    let validatedWsUrl: URL;
    try {
      validatedWsUrl = validateWsUrl(this.credentials.wsUrl);
    } catch (err) {
      this.onLog('error', err instanceof Error ? err.message : 'Invalid WS URL');
      return;
    }

    this.onStatusChange?.('connecting');
    const generationId = crypto.randomUUID();
    this.generationId = generationId;

    const ws = new WebSocket(validatedWsUrl.toString(), {
      handshakeTimeout: 15_000,
      maxPayload: PROTOCOL_LIMITS.MAX_WS_PAYLOAD_BYTES,
    });
    this.ws = ws;

    ws.on('open', () => {
      if (this.ws !== ws || !this.credentials) return;
      this.lastPongAt = Date.now();
      this.send({
        v: PROTOCOL_VERSION,
        type: 'agent:register',
        id: crypto.randomUUID(),
        deviceId: this.credentials.deviceId,
        deviceSecret: this.credentials.deviceSecret,
        generationId,
        agentVersion: AGENT_VERSION,
        hostname: os.hostname(),
        platform: `${os.platform()} ${os.release()}`,
        arch: os.arch(),
        nodeVersion: process.version,
        capabilities: ['pty', 'resize', 'multi-session'],
      });
    });

    ws.on('message', (raw) => {
      if (this.ws !== ws) return;
      this.handleMessage(raw, generationId);
    });

    ws.on('close', (code, reasonBuf) => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.heartbeatTimer) {
        clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = null;
      }

      const reason = reasonBuf.toString('utf8');
      if (code === WS_CLOSE_CODES.DEVICE_REVOKED) {
        this.revoked = true;
        this.onStatusChange?.('revoked');
        this.ptyManager.closeAll();
        this.onLog('error', 'Device has been revoked by owner. Stopping agent.', { code, reason });
        return;
      }

      if (code === WS_CLOSE_CODES.UNAUTHORIZED) {
        this.onStatusChange?.('disconnected');
        this.onLog('error', 'Device credentials rejected by backend. Re-enrollment required.', {
          code,
          reason,
        });
        this.stopped = true;
        return;
      }

      this.onStatusChange?.('disconnected');
      if (!this.stopped) {
        this.scheduleReconnect(`close code=${code} ${reason}`);
      }
    });

    ws.on('error', (err) => {
      if (this.ws !== ws) return;
      this.onLog('warn', 'WebSocket transport error', { error: err.message });
    });
  }

  private scheduleReconnect(reason: string): void {
    if (this.stopped || this.revoked || this.reconnectTimer) return;
    const delayMs = computeBackoffDelayMs(this.reconnectAttempt, {
      baseDelayMs: 1_000,
      maxDelayMs: 60_000,
      jitterRatio: 0.3,
    });
    this.reconnectAttempt += 1;
    this.onLog('info', `Scheduling reconnect attempt #${this.reconnectAttempt}`, {
      delayMs,
      reason,
    });

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delayMs);
  }

  private handleMessage(raw: WebSocket.RawData, generationId: string): void {
    const text = typeof raw === 'string' ? raw : raw.toString('utf8');
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      this.onLog('warn', 'Received malformed JSON from backend');
      return;
    }

    const parsed = backendToAgentMessageSchema.safeParse(json);
    if (!parsed.success) {
      this.onLog('warn', 'Rejected invalid/unknown message from backend');
      return;
    }

    const msg = parsed.data;
    switch (msg.type) {
      case 'agent:authorized': {
        if (msg.generationId !== generationId) return;
        this.reconnectAttempt = 0;
        this.heartbeatIntervalMs = msg.heartbeatIntervalMs;
        this.lastPongAt = Date.now();
        this.startHeartbeatLoop(generationId);
        this.onStatusChange?.('connected');
        this.onLog('info', 'Connected and authorized with backend', {
          deviceId: msg.deviceId,
          deviceName: msg.deviceName,
        });

        this.send({
          v: PROTOCOL_VERSION,
          type: 'agent:authenticated',
          id: crypto.randomUUID(),
          deviceId: msg.deviceId,
          generationId,
          activeSessionIds: this.ptyManager.activeSessionIds,
        });
        break;
      }
      case 'agent:pong':
        this.lastPongAt = Date.now();
        break;
      case 'agent:revoke':
        this.revoked = true;
        this.onStatusChange?.('revoked');
        this.ptyManager.closeAll();
        this.onLog('error', 'Received revocation notice from backend', { reason: msg.reason });
        void this.stop();
        break;
      case 'terminal:create':
        this.ptyManager.createSession({
          sessionId: msg.sessionId,
          cols: msg.cols,
          rows: msg.rows,
          shell: msg.shell,
        });
        break;
      case 'terminal:input':
        this.ptyManager.writeInput(msg.sessionId, msg.seq, msg.data, msg.encoding);
        break;
      case 'terminal:resize':
        this.ptyManager.resizeSession(msg.sessionId, msg.cols, msg.rows);
        break;
      case 'terminal:close':
        this.ptyManager.closeSession(msg.sessionId);
        break;
      case 'terminal:reconnect':
        if (this.ptyManager.hasSession(msg.sessionId)) {
          if (msg.cols && msg.rows) {
            this.ptyManager.resizeSession(msg.sessionId, msg.cols, msg.rows);
          }
        } else {
          this.send({
            v: PROTOCOL_VERSION,
            type: 'terminal:error',
            id: crypto.randomUUID(),
            sessionId: msg.sessionId,
            code: 'SESSION_EXITED',
            message: 'PTY session is no longer running on agent',
          });
        }
        break;
    }
  }

  private startHeartbeatLoop(generationId: string): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
    }

    this.heartbeatTimer = setInterval(() => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN || this.generationId !== generationId) {
        return;
      }

      if (Date.now() - this.lastPongAt > PROTOCOL_LIMITS.HEARTBEAT_TIMEOUT_MS) {
        this.onLog('warn', 'Backend heartbeat pong timed out; terminating stale socket');
        this.ws.terminate();
        return;
      }

      this.send({
        v: PROTOCOL_VERSION,
        type: 'agent:heartbeat',
        id: crypto.randomUUID(),
        generationId,
        timestamp: Date.now(),
        activeSessionCount: this.ptyManager.activeCount,
        uptimeSeconds: Math.floor(process.uptime()),
      });
    }, this.heartbeatIntervalMs);
  }

  private send(msg: AgentToBackendMessage): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }
}
