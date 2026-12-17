import crypto from 'node:crypto';
import type { IncomingMessage, Server as HttpServer } from 'node:http';
import type { Duplex } from 'node:stream';
import type { Logger } from 'pino';
import { WebSocket, WebSocketServer } from 'ws';
import {
  PROTOCOL_LIMITS,
  PROTOCOL_VERSION,
  WS_CLOSE_CODES,
  agentToBackendMessageSchema,
  browserToBackendMessageSchema,
} from '@remoteshell/shared';
import type { AppConfig } from '../config/env.js';
import { isOriginAllowed } from '../middleware/auth.js';
import type { AuditRepository } from '../repositories/auditRepository.js';
import type { DeviceRepository } from '../repositories/deviceRepository.js';
import type { ConnectionManager } from '../services/connectionManager.js';
import { verifyWsTicket, type WsTicketPayload } from '../utils/crypto.js';

function rejectUpgrade(socket: Duplex, statusCode: number, reason: string): void {
  if (!socket.destroyed) {
    socket.write(
      `HTTP/1.1 ${statusCode} ${reason}\r\nConnection: close\r\nContent-Type: text/plain\r\n\r\n${reason}`,
    );
    socket.destroy();
  }
}

function rawDataToString(raw: unknown): string | null {
  if (typeof raw === 'string') return raw;
  if (Buffer.isBuffer(raw)) return raw.toString('utf8');
  if (Array.isArray(raw)) return Buffer.concat(raw as Buffer[]).toString('utf8');
  if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString('utf8');
  return null;
}

export function attachWebSocketGateway(deps: {
  server: HttpServer;
  config: AppConfig;
  devices: DeviceRepository;
  audit: AuditRepository;
  connections: ConnectionManager;
  logger: Logger;
}): { close: () => Promise<void> } {
  const agentWss = new WebSocketServer({
    noServer: true,
    maxPayload: deps.config.maxWsPayloadBytes,
  });

  const clientWss = new WebSocketServer({
    noServer: true,
    maxPayload: deps.config.maxWsPayloadBytes,
  });

  deps.server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const parsedUrl = new URL(req.url ?? '/', 'http://localhost');

    if (parsedUrl.pathname === '/ws/agent') {
      agentWss.handleUpgrade(req, socket, head, (ws) => {
        handleAgentSocket(ws, req);
      });
      return;
    }

    if (parsedUrl.pathname === '/ws/client') {
      const origin = req.headers.origin;
      if (!isOriginAllowed(origin, deps.config.allowedOrigins)) {
        void deps.audit.record({
          eventType: 'ws_invalid_origin',
          severity: 'warn',
          ipAddress: req.socket.remoteAddress ?? null,
          metadata: { origin: origin ?? 'missing' },
        });
        rejectUpgrade(socket, 403, 'Forbidden Origin');
        return;
      }

      const ticketParam = parsedUrl.searchParams.get('ticket');
      if (!ticketParam) {
        rejectUpgrade(socket, 401, 'Missing WebSocket ticket');
        return;
      }

      const ticket = verifyWsTicket(ticketParam, deps.config.ticketSecret);
      if (!ticket || !deps.connections.consumeTicketOnce(ticket.jti, ticket.exp)) {
        void deps.audit.record({
          eventType: 'ws_invalid_ticket',
          severity: 'warn',
          ipAddress: req.socket.remoteAddress ?? null,
        });
        rejectUpgrade(socket, 401, 'Invalid or expired WebSocket ticket');
        return;
      }

      clientWss.handleUpgrade(req, socket, head, (ws) => {
        handleClientSocket(ws, ticket);
      });
      return;
    }

    rejectUpgrade(socket, 404, 'Not Found');
  });

  function handleAgentSocket(ws: WebSocket, req: IncomingMessage): void {
    let authenticatedDeviceId: string | null = null;
    let authenticatedGenId: string | null = null;

    const authTimeout = setTimeout(() => {
      if (!authenticatedDeviceId) {
        ws.close(WS_CLOSE_CODES.UNAUTHORIZED, 'Agent authentication timed out');
      }
    }, PROTOCOL_LIMITS.AGENT_AUTH_TIMEOUT_MS);
    authTimeout.unref();

    ws.on('message', async (raw) => {
      const text = rawDataToString(raw);
      if (text === null) {
        ws.close(WS_CLOSE_CODES.PROTOCOL_ERROR, 'Invalid frame');
        return;
      }

      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        ws.close(WS_CLOSE_CODES.PROTOCOL_ERROR, 'Malformed JSON');
        return;
      }

      const parsed = agentToBackendMessageSchema.safeParse(json);
      if (!parsed.success) {
        ws.close(WS_CLOSE_CODES.PROTOCOL_ERROR, 'Invalid protocol message');
        return;
      }

      const msg = parsed.data;

      if (!authenticatedDeviceId) {
        if (msg.type !== 'agent:register') {
          ws.close(WS_CLOSE_CODES.UNAUTHORIZED, 'Must register first');
          return;
        }

        const authResult = await deps.devices.verifyAgentCredentials(msg.deviceId, msg.deviceSecret);
        if ('reason' in authResult) {
          await deps.audit.record({
            deviceId: authResult.reason === 'not_found' ? null : msg.deviceId,
            eventType: 'agent_auth_failed',
            severity: 'warn',
            ipAddress: req.socket.remoteAddress ?? null,
            metadata: { reason: authResult.reason },
          });
          if (authResult.reason === 'revoked') {
            ws.close(WS_CLOSE_CODES.DEVICE_REVOKED, 'Device has been revoked');
          } else {
            ws.close(WS_CLOSE_CODES.UNAUTHORIZED, 'Invalid device credentials');
          }
          return;
        }

        clearTimeout(authTimeout);
        authenticatedDeviceId = authResult.device.id;
        authenticatedGenId = msg.generationId;

        await deps.connections.registerAgentConnection({
          deviceId: authResult.device.id,
          userId: authResult.device.userId,
          deviceName: authResult.device.name,
          generationId: msg.generationId,
          socket: ws,
          hostname: msg.hostname,
          platform: msg.platform,
          arch: msg.arch,
          agentVersion: msg.agentVersion,
        });
        return;
      }

      if (!authenticatedGenId) return;

      switch (msg.type) {
        case 'agent:register':
          ws.close(WS_CLOSE_CODES.PROTOCOL_ERROR, 'Already registered');
          break;
        case 'agent:authenticated':
          await deps.connections.handleAgentAuthenticated(
            authenticatedDeviceId,
            msg.generationId,
            msg.activeSessionIds,
          );
          break;
        case 'agent:heartbeat':
          await deps.connections.handleAgentHeartbeat(
            authenticatedDeviceId,
            msg.generationId,
            msg.timestamp,
            msg.activeSessionCount,
          );
          break;
        case 'agent:status':
          await deps.connections.handleAgentAuthenticated(
            authenticatedDeviceId,
            msg.generationId,
            msg.activeSessionIds,
          );
          break;
        case 'terminal:ready':
          await deps.connections.handleTerminalReady(authenticatedDeviceId, msg.sessionId);
          break;
        case 'terminal:output':
          deps.connections.handleTerminalOutputFromAgent(
            authenticatedDeviceId,
            msg.sessionId,
            msg.seq,
            msg.data,
            msg.encoding,
          );
          break;
        case 'terminal:exit':
          await deps.connections.handleTerminalExitFromAgent(
            authenticatedDeviceId,
            msg.sessionId,
            msg.exitCode,
            msg.signal,
          );
          break;
        case 'terminal:error':
          await deps.connections.handleTerminalErrorFromAgent(
            authenticatedDeviceId,
            msg.sessionId,
            msg.code,
            msg.message,
          );
          break;
      }
    });

    ws.on('close', (code, reason) => {
      clearTimeout(authTimeout);
      if (authenticatedDeviceId && authenticatedGenId) {
        void deps.connections.handleAgentDisconnect(
          authenticatedDeviceId,
          authenticatedGenId,
          `code=${code} reason=${reason.toString('utf8') || 'closed'}`,
        );
      }
    });

    ws.on('error', (err) => {
      deps.logger.warn({ err, deviceId: authenticatedDeviceId }, 'Agent WebSocket error');
    });
  }

  function handleClientSocket(ws: WebSocket, ticket: WsTicketPayload): void {
    ws.on('message', async (raw) => {
      const text = rawDataToString(raw);
      if (text === null) {
        ws.close(WS_CLOSE_CODES.PROTOCOL_ERROR, 'Invalid frame');
        return;
      }

      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        ws.close(WS_CLOSE_CODES.PROTOCOL_ERROR, 'Malformed JSON');
        return;
      }

      const parsed = browserToBackendMessageSchema.safeParse(json);
      if (!parsed.success) {
        ws.send(
          JSON.stringify({
            v: PROTOCOL_VERSION,
            type: 'terminal:error',
            id: crypto.randomUUID(),
            code: 'INVALID_MESSAGE',
            message: 'Invalid terminal message format',
          }),
        );
        return;
      }

      const msg = parsed.data;

      switch (msg.type) {
        case 'terminal:connect': {
          if (msg.deviceId !== ticket.deviceId) {
            ws.send(
              JSON.stringify({
                v: PROTOCOL_VERSION,
                type: 'terminal:error',
                id: crypto.randomUUID(),
                code: 'FORBIDDEN_DEVICE',
                message: 'Ticket is not authorized for this device',
              }),
            );
            return;
          }
          if (ticket.sessionId !== 'new' && msg.sessionId !== ticket.sessionId) {
            ws.send(
              JSON.stringify({
                v: PROTOCOL_VERSION,
                type: 'terminal:error',
                id: crypto.randomUUID(),
                code: 'FORBIDDEN_SESSION',
                message: 'Ticket is not authorized for this session',
              }),
            );
            return;
          }
          await deps.connections.connectBrowserToTerminal({
            ws,
            userId: ticket.userId,
            deviceId: msg.deviceId,
            sessionId: msg.sessionId,
            title: msg.title,
            cols: msg.cols,
            rows: msg.rows,
          });
          break;
        }
        case 'terminal:input':
          deps.connections.forwardInputFromBrowser(
            ticket.userId,
            msg.sessionId,
            msg.seq,
            msg.data,
            msg.encoding,
          );
          break;
        case 'terminal:resize':
          await deps.connections.forwardResizeFromBrowser(
            ticket.userId,
            msg.sessionId,
            msg.cols,
            msg.rows,
          );
          break;
        case 'terminal:disconnect':
          await deps.connections.detachBrowserSocket(ws, {
            sessionId: msg.sessionId,
            closeSession: msg.closeSession,
          });
          break;
        case 'terminal:ping':
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(
              JSON.stringify({
                v: PROTOCOL_VERSION,
                type: 'terminal:pong',
                id: msg.id,
                clientTime: msg.clientTime,
                serverTime: Date.now(),
              }),
            );
          }
          break;
      }
    });

    ws.on('close', () => {
      void deps.connections.detachBrowserSocket(ws);
    });

    ws.on('error', (err) => {
      deps.logger.warn({ err, userId: ticket.userId }, 'Browser WebSocket error');
    });
  }

  return {
    async close(): Promise<void> {
      for (const client of agentWss.clients) {
        client.terminate();
      }
      for (const client of clientWss.clients) {
        client.terminate();
      }
      await Promise.all([
        new Promise<void>((resolve) => agentWss.close(() => resolve())),
        new Promise<void>((resolve) => clientWss.close(() => resolve())),
      ]);
    },
  };
}
