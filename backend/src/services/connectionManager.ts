import crypto from 'node:crypto';
import type { Logger } from 'pino';
import { WebSocket } from 'ws';
import {
  PROTOCOL_LIMITS,
  PROTOCOL_VERSION,
  WS_CLOSE_CODES,
  type BackendToAgentMessage,
  type BackendToBrowserMessage,
  type TerminalSessionStatus,
} from '@remoteshell/shared';
import type { AppConfig } from '../config/env.js';
import type { AuditRepository } from '../repositories/auditRepository.js';
import type { DeviceRepository } from '../repositories/deviceRepository.js';
import type { TerminalSessionRepository } from '../repositories/terminalSessionRepository.js';

interface AgentConnection {
  deviceId: string;
  userId: string;
  deviceName: string;
  generationId: string;
  socket: WebSocket;
  connectedAt: number;
  lastHeartbeatAt: number;
  activeSessionCount: number;
}

class BoundedScrollbackBuffer {
  private readonly chunks: Buffer[] = [];
  private totalBytes = 0;

  constructor(private readonly maxBytes: number) {}

  push(chunk: Buffer): void {
    if (chunk.length === 0) return;
    if (chunk.length >= this.maxBytes) {
      this.chunks.length = 0;
      this.chunks.push(chunk.subarray(chunk.length - this.maxBytes));
      this.totalBytes = this.maxBytes;
      return;
    }

    this.chunks.push(chunk);
    this.totalBytes += chunk.length;

    while (this.totalBytes > this.maxBytes && this.chunks.length > 0) {
      const oldest = this.chunks[0]!;
      const excess = this.totalBytes - this.maxBytes;
      if (oldest.length <= excess) {
        this.chunks.shift();
        this.totalBytes -= oldest.length;
      } else {
        this.chunks[0] = oldest.subarray(excess);
        this.totalBytes -= excess;
      }
    }
  }

  snapshotBase64(): string | null {
    if (this.totalBytes === 0) return null;
    return Buffer.concat(this.chunks, this.totalBytes).toString('base64');
  }
}

interface ActiveTerminalBridge {
  sessionId: string;
  userId: string;
  deviceId: string;
  title: string;
  status: TerminalSessionStatus;
  cols: number;
  rows: number;
  browserSockets: Set<WebSocket>;
  scrollback: BoundedScrollbackBuffer;
  pendingInputs: { seq: number; data: string; encoding: 'base64' | 'utf8' }[];
  graceTimer: NodeJS.Timeout | null;
  idleTimer: NodeJS.Timeout | null;
  lastOutputSeq: number;
  lastInputSeq: number;
}

export class ConnectionManager {
  private readonly agents = new Map<string, AgentConnection>();
  private readonly sessions = new Map<string, ActiveTerminalBridge>();
  private readonly consumedTickets = new Map<string, number>();
  private readonly watchdogInterval: NodeJS.Timeout;

  constructor(
    private readonly config: AppConfig,
    private readonly devices: DeviceRepository,
    private readonly terminalSessions: TerminalSessionRepository,
    private readonly audit: AuditRepository,
    private readonly logger: Logger,
  ) {
    this.watchdogInterval = setInterval(() => {
      this.runWatchdog();
    }, 10_000);
    this.watchdogInterval.unref();
  }

  stop(): void {
    clearInterval(this.watchdogInterval);
    for (const bridge of this.sessions.values()) {
      if (bridge.graceTimer) clearTimeout(bridge.graceTimer);
      if (bridge.idleTimer) clearTimeout(bridge.idleTimer);
      for (const ws of bridge.browserSockets) {
        if (ws.readyState === WebSocket.OPEN) {
          ws.close(WS_CLOSE_CODES.GOING_AWAY, 'Server shutting down');
        }
      }
    }
    for (const agent of this.agents.values()) {
      if (agent.socket.readyState === WebSocket.OPEN) {
        agent.socket.close(WS_CLOSE_CODES.GOING_AWAY, 'Server shutting down');
      }
    }
    this.sessions.clear();
    this.agents.clear();
  }

  consumeTicketOnce(jti: string, expMs: number): boolean {
    if (this.consumedTickets.has(jti)) {
      return false;
    }
    this.consumedTickets.set(jti, expMs);
    return true;
  }

  isDeviceOnline(deviceId: string): boolean {
    const conn = this.agents.get(deviceId);
    return Boolean(conn && conn.socket.readyState === WebSocket.OPEN);
  }

  getConnectedAgentMetrics(deviceId: string): {
    online: boolean;
    lastHeartbeatAt: number | null;
    connectedAt: number | null;
    activeSessionCount: number;
  } {
    const conn = this.agents.get(deviceId);
    if (!conn || conn.socket.readyState !== WebSocket.OPEN) {
      return {
        online: false,
        lastHeartbeatAt: null,
        connectedAt: null,
        activeSessionCount: 0,
      };
    }
    return {
      online: true,
      lastHeartbeatAt: conn.lastHeartbeatAt,
      connectedAt: conn.connectedAt,
      activeSessionCount: conn.activeSessionCount,
    };
  }

  getOnlineDeviceCountForUser(userId: string): number {
    let count = 0;
    for (const conn of this.agents.values()) {
      if (conn.userId === userId && conn.socket.readyState === WebSocket.OPEN) {
        count += 1;
      }
    }
    return count;
  }

  async registerAgentConnection(params: {
    deviceId: string;
    userId: string;
    deviceName: string;
    generationId: string;
    socket: WebSocket;
    hostname: string;
    platform: string;
    arch: string;
    agentVersion: string;
  }): Promise<void> {
    const existing = this.agents.get(params.deviceId);
    if (existing) {
      if (existing.generationId === params.generationId && existing.socket === params.socket) {
        return;
      }
      this.logger.info(
        { deviceId: params.deviceId, oldGen: existing.generationId, newGen: params.generationId },
        'Evicting previous agent connection for newer generation',
      );
      if (existing.socket.readyState === WebSocket.OPEN || existing.socket.readyState === WebSocket.CONNECTING) {
        existing.socket.close(WS_CLOSE_CODES.STALE_GENERATION, 'Superseded by newer connection');
      }
    }

    const now = Date.now();
    const conn: AgentConnection = {
      deviceId: params.deviceId,
      userId: params.userId,
      deviceName: params.deviceName,
      generationId: params.generationId,
      socket: params.socket,
      connectedAt: now,
      lastHeartbeatAt: now,
      activeSessionCount: 0,
    };
    this.agents.set(params.deviceId, conn);

    await this.devices.markAgentConnected(params.deviceId, {
      hostname: params.hostname,
      platform: params.platform,
      arch: params.arch,
      agentVersion: params.agentVersion,
    });

    await this.audit.record({
      userId: params.userId,
      deviceId: params.deviceId,
      eventType: 'agent_connected',
      severity: 'info',
      metadata: {
        generationId: params.generationId,
        hostname: params.hostname,
        platform: params.platform,
        agentVersion: params.agentVersion,
      },
    });

    this.sendToAgent(conn, {
      v: PROTOCOL_VERSION,
      type: 'agent:authorized',
      id: crypto.randomUUID(),
      deviceId: params.deviceId,
      deviceName: params.deviceName,
      generationId: params.generationId,
      heartbeatIntervalMs: PROTOCOL_LIMITS.HEARTBEAT_INTERVAL_MS,
      maxPayloadBytes: this.config.maxWsPayloadBytes,
    });
  }

  async handleAgentAuthenticated(
    deviceId: string,
    generationId: string,
    activeSessionIds: string[],
  ): Promise<void> {
    const conn = this.agents.get(deviceId);
    if (!conn || conn.generationId !== generationId) return;
    conn.activeSessionCount = activeSessionIds.length;

    const liveSet = new Set(activeSessionIds);
    // Reconcile any existing sessions for this device
    for (const [sessionId, bridge] of this.sessions.entries()) {
      if (bridge.deviceId !== deviceId) continue;
      if (liveSet.has(sessionId)) {
        if (bridge.status === 'agent_offline') {
          bridge.status = bridge.browserSockets.size > 0 ? 'active' : 'detached';
          await this.terminalSessions.updateStatus(sessionId, bridge.status);
          this.broadcastStatusToBrowsers(bridge);
        }
      } else if (bridge.status !== 'opening') {
        await this.closeSessionLocally(sessionId, 'Agent restarted and session no longer exists');
      }
    }
  }

  async handleAgentHeartbeat(
    deviceId: string,
    generationId: string,
    timestamp: number,
    activeSessionCount: number,
  ): Promise<void> {
    const conn = this.agents.get(deviceId);
    if (!conn || conn.generationId !== generationId) return;

    conn.lastHeartbeatAt = Date.now();
    conn.activeSessionCount = activeSessionCount;
    void this.devices.touchHeartbeat(deviceId).catch(() => {});

    this.sendToAgent(conn, {
      v: PROTOCOL_VERSION,
      type: 'agent:pong',
      id: crypto.randomUUID(),
      timestamp,
      serverTime: Date.now(),
    });
  }

  async handleAgentDisconnect(deviceId: string, generationId: string, reason: string): Promise<void> {
    const conn = this.agents.get(deviceId);
    if (!conn || conn.generationId !== generationId) {
      return; // Stale connection close event; ignore so we don't clobber the newer connection
    }

    this.agents.delete(deviceId);
    await this.devices.markAgentDisconnected(deviceId);
    await this.terminalSessions.markDeviceSessionsOffline(deviceId);

    for (const bridge of this.sessions.values()) {
      if (bridge.deviceId === deviceId && bridge.status !== 'closed') {
        bridge.status = 'agent_offline';
        this.broadcastStatusToBrowsers(bridge);
      }
    }

    await this.audit.record({
      userId: conn.userId,
      deviceId,
      eventType: 'agent_disconnected',
      severity: 'warn',
      metadata: { generationId, reason },
    });
  }

  async revokeConnectedDevice(deviceId: string, reason: string): Promise<void> {
    const conn = this.agents.get(deviceId);
    if (conn) {
      this.sendToAgent(conn, {
        v: PROTOCOL_VERSION,
        type: 'agent:revoke',
        id: crypto.randomUUID(),
        reason,
      });
      conn.socket.close(WS_CLOSE_CODES.DEVICE_REVOKED, reason);
      this.agents.delete(deviceId);
    }

    for (const [sessionId, bridge] of this.sessions.entries()) {
      if (bridge.deviceId === deviceId) {
        await this.closeSessionLocally(sessionId, 'Device revoked');
      }
    }
  }

  async connectBrowserToTerminal(params: {
    ws: WebSocket;
    userId: string;
    deviceId: string;
    sessionId?: string;
    title?: string;
    cols: number;
    rows: number;
  }): Promise<void> {
    const device = await this.devices.findByIdForUser(params.deviceId, params.userId);
    if (!device || device.status === 'revoked') {
      this.sendToBrowser(params.ws, {
        v: PROTOCOL_VERSION,
        type: 'terminal:error',
        id: crypto.randomUUID(),
        sessionId: params.sessionId,
        code: 'DEVICE_NOT_FOUND',
        message: 'Device not found or revoked',
      });
      return;
    }

    const agentConn = this.agents.get(params.deviceId);
    if (!agentConn || agentConn.socket.readyState !== WebSocket.OPEN) {
      this.sendToBrowser(params.ws, {
        v: PROTOCOL_VERSION,
        type: 'terminal:error',
        id: crypto.randomUUID(),
        sessionId: params.sessionId,
        code: 'AGENT_OFFLINE',
        message: 'Ubuntu agent is currently offline',
      });
      return;
    }

    // Reattach to existing session if requested
    if (params.sessionId) {
      const existingBridge = this.sessions.get(params.sessionId);
      if (!existingBridge || existingBridge.userId !== params.userId || existingBridge.deviceId !== params.deviceId) {
        this.sendToBrowser(params.ws, {
          v: PROTOCOL_VERSION,
          type: 'terminal:error',
          id: crypto.randomUUID(),
          sessionId: params.sessionId,
          code: 'SESSION_NOT_FOUND',
          message: 'Terminal session no longer exists or is owned by another account',
        });
        return;
      }

      if (existingBridge.graceTimer) {
        clearTimeout(existingBridge.graceTimer);
        existingBridge.graceTimer = null;
      }
      this.resetIdleTimer(existingBridge);

      existingBridge.browserSockets.add(params.ws);
      existingBridge.cols = params.cols;
      existingBridge.rows = params.rows;
      existingBridge.status = 'active';
      await this.terminalSessions.updateStatus(existingBridge.sessionId, 'active');
      await this.terminalSessions.updateSize(existingBridge.sessionId, params.cols, params.rows);

      this.sendToBrowser(params.ws, {
        v: PROTOCOL_VERSION,
        type: 'terminal:connected',
        id: crypto.randomUUID(),
        sessionId: existingBridge.sessionId,
        deviceId: existingBridge.deviceId,
        title: existingBridge.title,
        status: existingBridge.status,
        cols: params.cols,
        rows: params.rows,
        reattached: true,
      });

      const snapshot = existingBridge.scrollback.snapshotBase64();
      if (snapshot) {
        this.sendToBrowser(params.ws, {
          v: PROTOCOL_VERSION,
          type: 'terminal:output',
          id: crypto.randomUUID(),
          sessionId: existingBridge.sessionId,
          seq: existingBridge.lastOutputSeq,
          data: snapshot,
          encoding: 'base64',
        });
      }

      this.sendToAgent(agentConn, {
        v: PROTOCOL_VERSION,
        type: 'terminal:reconnect',
        id: crypto.randomUUID(),
        sessionId: existingBridge.sessionId,
        cols: params.cols,
        rows: params.rows,
      });
      return;
    }

    // Enforce per-device concurrent terminal session limit
    const activeCount = await this.terminalSessions.countActiveForDevice(params.deviceId);
    if (activeCount >= this.config.maxTerminalsPerDevice) {
      this.sendToBrowser(params.ws, {
        v: PROTOCOL_VERSION,
        type: 'terminal:error',
        id: crypto.randomUUID(),
        code: 'MAX_SESSIONS_REACHED',
        message: `Maximum of ${this.config.maxTerminalsPerDevice} concurrent terminal sessions reached on this device`,
      });
      return;
    }

    const sessionRecord = await this.terminalSessions.create({
      userId: params.userId,
      deviceId: params.deviceId,
      title: params.title ?? `Shell ${activeCount + 1}`,
      cols: params.cols,
      rows: params.rows,
    });

    const bridge: ActiveTerminalBridge = {
      sessionId: sessionRecord.id,
      userId: params.userId,
      deviceId: params.deviceId,
      title: sessionRecord.title,
      status: 'opening',
      cols: params.cols,
      rows: params.rows,
      browserSockets: new Set([params.ws]),
      scrollback: new BoundedScrollbackBuffer(this.config.terminalMaxScrollbackBytes),
      pendingInputs: [],
      graceTimer: null,
      idleTimer: null,
      lastOutputSeq: 0,
      lastInputSeq: -1,
    };
    this.resetIdleTimer(bridge);
    this.sessions.set(sessionRecord.id, bridge);

    await this.audit.record({
      userId: params.userId,
      deviceId: params.deviceId,
      sessionId: sessionRecord.id,
      eventType: 'terminal_created',
      severity: 'info',
      metadata: { cols: params.cols, rows: params.rows },
    });

    this.sendToBrowser(params.ws, {
      v: PROTOCOL_VERSION,
      type: 'terminal:connected',
      id: crypto.randomUUID(),
      sessionId: sessionRecord.id,
      deviceId: params.deviceId,
      title: sessionRecord.title,
      status: 'opening',
      cols: params.cols,
      rows: params.rows,
      reattached: false,
    });

    this.sendToAgent(agentConn, {
      v: PROTOCOL_VERSION,
      type: 'terminal:create',
      id: crypto.randomUUID(),
      sessionId: sessionRecord.id,
      cols: params.cols,
      rows: params.rows,
    });
  }

  async handleTerminalReady(deviceId: string, sessionId: string): Promise<void> {
    const bridge = this.sessions.get(sessionId);
    if (!bridge || bridge.deviceId !== deviceId) return;
    bridge.status = bridge.browserSockets.size > 0 ? 'active' : 'detached';
    await this.terminalSessions.updateStatus(sessionId, bridge.status);
    this.broadcastStatusToBrowsers(bridge);

    if (bridge.pendingInputs.length > 0) {
      const agent = this.agents.get(bridge.deviceId);
      if (agent && agent.socket.readyState === WebSocket.OPEN) {
        for (const item of bridge.pendingInputs) {
          this.sendToAgent(agent, {
            v: PROTOCOL_VERSION,
            type: 'terminal:input',
            id: crypto.randomUUID(),
            sessionId,
            seq: item.seq,
            data: item.data,
            encoding: item.encoding,
          });
        }
      }
      bridge.pendingInputs.length = 0;
    }
  }

  handleTerminalOutputFromAgent(
    deviceId: string,
    sessionId: string,
    seq: number,
    data: string,
    encoding: 'base64' | 'utf8',
  ): void {
    const bridge = this.sessions.get(sessionId);
    if (!bridge || bridge.deviceId !== deviceId) return;

    bridge.lastOutputSeq = seq;
    const rawBuf = Buffer.from(data, encoding === 'base64' ? 'base64' : 'utf8');
    bridge.scrollback.push(rawBuf);
    this.resetIdleTimer(bridge);

    const payload: BackendToBrowserMessage = {
      v: PROTOCOL_VERSION,
      type: 'terminal:output',
      id: crypto.randomUUID(),
      sessionId,
      seq,
      data,
      encoding,
    };

    for (const ws of bridge.browserSockets) {
      this.sendToBrowser(ws, payload);
    }
  }

  async handleTerminalExitFromAgent(
    deviceId: string,
    sessionId: string,
    exitCode: number | null,
    signal: number | null,
  ): Promise<void> {
    const bridge = this.sessions.get(sessionId);
    if (!bridge || bridge.deviceId !== deviceId) return;

    for (const ws of bridge.browserSockets) {
      this.sendToBrowser(ws, {
        v: PROTOCOL_VERSION,
        type: 'terminal:exit',
        id: crypto.randomUUID(),
        sessionId,
        exitCode,
        signal,
      });
    }

    await this.closeSessionLocally(sessionId, `Process exited (code=${exitCode ?? 'null'})`);
  }

  async handleTerminalErrorFromAgent(
    deviceId: string,
    sessionId: string,
    code: string,
    message: string,
  ): Promise<void> {
    const bridge = this.sessions.get(sessionId);
    if (!bridge || bridge.deviceId !== deviceId) return;

    for (const ws of bridge.browserSockets) {
      this.sendToBrowser(ws, {
        v: PROTOCOL_VERSION,
        type: 'terminal:error',
        id: crypto.randomUUID(),
        sessionId,
        code,
        message,
      });
    }

    await this.terminalSessions.updateStatus(sessionId, 'error');
    bridge.status = 'error';
    this.broadcastStatusToBrowsers(bridge);
  }

  forwardInputFromBrowser(
    userId: string,
    sessionId: string,
    seq: number,
    data: string,
    encoding: 'base64' | 'utf8',
  ): void {
    const bridge = this.sessions.get(sessionId);
    if (!bridge || bridge.userId !== userId) return;
    // Duplicate message protection via sequence check
    if (seq <= bridge.lastInputSeq) return;
    bridge.lastInputSeq = seq;
    this.resetIdleTimer(bridge);

    if (bridge.status === 'opening') {
      if (bridge.pendingInputs.length < 32) {
        bridge.pendingInputs.push({ seq, data, encoding });
      }
      return;
    }

    const agent = this.agents.get(bridge.deviceId);
    if (!agent || agent.socket.readyState !== WebSocket.OPEN) return;

    this.sendToAgent(agent, {
      v: PROTOCOL_VERSION,
      type: 'terminal:input',
      id: crypto.randomUUID(),
      sessionId,
      seq,
      data,
      encoding,
    });
  }

  async forwardResizeFromBrowser(
    userId: string,
    sessionId: string,
    cols: number,
    rows: number,
  ): Promise<void> {
    const bridge = this.sessions.get(sessionId);
    if (!bridge || bridge.userId !== userId) return;
    bridge.cols = cols;
    bridge.rows = rows;
    await this.terminalSessions.updateSize(sessionId, cols, rows);

    const agent = this.agents.get(bridge.deviceId);
    if (!agent || agent.socket.readyState !== WebSocket.OPEN) return;

    this.sendToAgent(agent, {
      v: PROTOCOL_VERSION,
      type: 'terminal:resize',
      id: crypto.randomUUID(),
      sessionId,
      cols,
      rows,
    });
  }

  async detachBrowserSocket(ws: WebSocket, closeExplicitSession?: { sessionId: string; closeSession: boolean }): Promise<void> {
    for (const [sessionId, bridge] of this.sessions.entries()) {
      if (!bridge.browserSockets.has(ws)) continue;
      if (closeExplicitSession && closeExplicitSession.sessionId !== sessionId) continue;

      bridge.browserSockets.delete(ws);

      if (closeExplicitSession?.closeSession) {
        await this.terminateTerminalSession(bridge.userId, sessionId, 'Closed by user');
        continue;
      }

      if (bridge.browserSockets.size === 0 && bridge.status !== 'closed' && bridge.status !== 'error') {
        bridge.status = 'detached';
        await this.terminalSessions.updateStatus(sessionId, 'detached');
        if (bridge.graceTimer) clearTimeout(bridge.graceTimer);
        bridge.graceTimer = setTimeout(() => {
          void this.terminateTerminalSession(
            bridge.userId,
            sessionId,
            'Browser reconnect grace period expired',
          );
        }, this.config.terminalReconnectGraceMs);
        bridge.graceTimer.unref();
      }
    }
  }

  async terminateTerminalSession(userId: string, sessionId: string, reason: string): Promise<boolean> {
    const bridge = this.sessions.get(sessionId);
    if (bridge) {
      if (bridge.userId !== userId) return false;
      const agent = this.agents.get(bridge.deviceId);
      if (agent && agent.socket.readyState === WebSocket.OPEN) {
        this.sendToAgent(agent, {
          v: PROTOCOL_VERSION,
          type: 'terminal:close',
          id: crypto.randomUUID(),
          sessionId,
          reason,
        });
      }
      await this.closeSessionLocally(sessionId, reason);
      return true;
    }

    // Fallback for sessions persisted in DB without an active in-memory bridge
    const dbSession = await this.terminalSessions.findByIdForUser(sessionId, userId);
    if (!dbSession) return false;
    await this.terminalSessions.updateStatus(sessionId, 'closed');
    await this.audit.record({
      userId,
      deviceId: dbSession.deviceId,
      sessionId,
      eventType: 'terminal_closed',
      severity: 'info',
      metadata: { reason },
    });
    return true;
  }

  private async closeSessionLocally(sessionId: string, reason: string): Promise<void> {
    const bridge = this.sessions.get(sessionId);
    if (!bridge) return;

    if (bridge.graceTimer) clearTimeout(bridge.graceTimer);
    if (bridge.idleTimer) clearTimeout(bridge.idleTimer);
    bridge.status = 'closed';
    this.broadcastStatusToBrowsers(bridge);

    for (const ws of bridge.browserSockets) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.close(WS_CLOSE_CODES.NORMAL, reason);
      }
    }
    bridge.browserSockets.clear();
    this.sessions.delete(sessionId);

    await this.terminalSessions.updateStatus(sessionId, 'closed');
    await this.audit.record({
      userId: bridge.userId,
      deviceId: bridge.deviceId,
      sessionId,
      eventType: 'terminal_closed',
      severity: 'info',
      metadata: { reason },
    });
  }

  private resetIdleTimer(bridge: ActiveTerminalBridge): void {
    if (bridge.idleTimer) clearTimeout(bridge.idleTimer);
    bridge.idleTimer = setTimeout(() => {
      void this.terminateTerminalSession(
        bridge.userId,
        bridge.sessionId,
        'Terminal session idle timeout reached',
      );
    }, this.config.terminalIdleTimeoutMs);
    bridge.idleTimer.unref();
  }

  private broadcastStatusToBrowsers(bridge: ActiveTerminalBridge): void {
    const msg: BackendToBrowserMessage = {
      v: PROTOCOL_VERSION,
      type: 'terminal:status',
      id: crypto.randomUUID(),
      sessionId: bridge.sessionId,
      status: bridge.status,
    };
    for (const ws of bridge.browserSockets) {
      this.sendToBrowser(ws, msg);
    }
  }

  private sendToAgent(conn: AgentConnection, msg: BackendToAgentMessage): void {
    if (conn.socket.readyState === WebSocket.OPEN) {
      conn.socket.send(JSON.stringify(msg));
    }
  }

  private sendToBrowser(ws: WebSocket, msg: BackendToBrowserMessage): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
    }
  }

  private runWatchdog(): void {
    const now = Date.now();
    // Prune expired single-use ticket entries
    for (const [jti, exp] of this.consumedTickets.entries()) {
      if (now > exp) {
        this.consumedTickets.delete(jti);
      }
    }

    // Evict stale agents that missed heartbeats
    for (const [deviceId, conn] of this.agents.entries()) {
      if (now - conn.lastHeartbeatAt > PROTOCOL_LIMITS.HEARTBEAT_TIMEOUT_MS) {
        this.logger.warn({ deviceId, generationId: conn.generationId }, 'Agent heartbeat timed out');
        conn.socket.terminate();
        void this.handleAgentDisconnect(deviceId, conn.generationId, 'Heartbeat timeout');
      }
    }
  }
}
