import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { PROTOCOL_VERSION } from '@remoteshell/shared';
import type { AppConfig } from '../config/env.js';
import { createRequireAuth, getClientIp } from '../middleware/auth.js';
import type { AuditRepository } from '../repositories/auditRepository.js';
import type { DeviceRepository } from '../repositories/deviceRepository.js';
import type { TerminalSessionRepository } from '../repositories/terminalSessionRepository.js';
import type { UserRepository } from '../repositories/userRepository.js';
import type { ConnectionManager } from '../services/connectionManager.js';
import { signWsTicket } from '../utils/crypto.js';

const ticketRequestSchema = z.object({
  deviceId: z.string().uuid(),
  sessionId: z.string().uuid().optional(),
});

const renameSessionSchema = z.object({
  title: z.string().trim().min(1).max(64),
});

export function createSessionRouter(deps: {
  config: AppConfig;
  users: UserRepository;
  devices: DeviceRepository;
  terminalSessions: TerminalSessionRepository;
  audit: AuditRepository;
  connections: ConnectionManager;
}): Router {
  const router = Router();
  const requireAuth = createRequireAuth(deps.users, deps.config);

  router.use(requireAuth);

  router.get('/sessions', async (req, res, next) => {
    try {
      const includeClosed = req.query.includeClosed === 'true';
      const sessions = await deps.terminalSessions.listForUser(req.auth!.user.id, {
        includeClosed,
      });
      res.json({ sessions });
    } catch (err) {
      next(err);
    }
  });

  router.post('/sessions/ws-ticket', async (req, res, next) => {
    try {
      const parsed = ticketRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid deviceId or sessionId' });
        return;
      }

      const device = await deps.devices.findByIdForUser(parsed.data.deviceId, req.auth!.user.id);
      if (!device || device.status === 'revoked') {
        res.status(404).json({ error: 'Device not found or revoked' });
        return;
      }

      if (!deps.connections.isDeviceOnline(device.id)) {
        res.status(409).json({ error: 'Machine is currently offline', code: 'AGENT_OFFLINE' });
        return;
      }

      if (parsed.data.sessionId) {
        const existingSession = await deps.terminalSessions.findByIdForUser(
          parsed.data.sessionId,
          req.auth!.user.id,
        );
        if (!existingSession || existingSession.deviceId !== device.id || existingSession.status === 'closed') {
          res.status(404).json({ error: 'Terminal session not found or closed' });
          return;
        }
      }

      const exp = Date.now() + deps.config.wsTicketTtlMs;
      const ticket = signWsTicket(
        {
          jti: crypto.randomUUID(),
          userId: req.auth!.user.id,
          sessionId: parsed.data.sessionId ?? 'new',
          deviceId: device.id,
          exp,
        },
        deps.config.ticketSecret,
      );

      res.json({
        ticket,
        expiresAt: new Date(exp).toISOString(),
      });
    } catch (err) {
      next(err);
    }
  });

  router.patch('/sessions/:sessionId', async (req, res, next) => {
    try {
      const sessionId = z.string().uuid().safeParse(req.params.sessionId);
      const parsed = renameSessionSchema.safeParse(req.body);
      if (!sessionId.success || !parsed.success) {
        res.status(400).json({ error: 'Invalid session ID or title' });
        return;
      }

      const updated = await deps.terminalSessions.renameForUser(
        sessionId.data,
        req.auth!.user.id,
        parsed.data.title,
      );
      if (!updated) {
        res.status(404).json({ error: 'Terminal session not found' });
        return;
      }

      res.json({ session: updated });
    } catch (err) {
      next(err);
    }
  });

  router.post('/sessions/:sessionId/terminate', async (req, res, next) => {
    try {
      const sessionId = z.string().uuid().safeParse(req.params.sessionId);
      if (!sessionId.success) {
        res.status(400).json({ error: 'Invalid session ID' });
        return;
      }

      const ok = await deps.connections.terminateTerminalSession(
        req.auth!.user.id,
        sessionId.data,
        'Terminated via dashboard',
      );
      if (!ok) {
        res.status(404).json({ error: 'Terminal session not found' });
        return;
      }

      await deps.audit.record({
        userId: req.auth!.user.id,
        sessionId: sessionId.data,
        eventType: 'terminal_terminated_via_api',
        severity: 'info',
        ipAddress: getClientIp(req),
      });

      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  router.get('/audit', async (req, res, next) => {
    try {
      const events = await deps.audit.listForUser(req.auth!.user.id, 100);
      res.json({ events });
    } catch (err) {
      next(err);
    }
  });

  router.get('/diagnostics', async (req, res, next) => {
    try {
      const devices = await deps.devices.listForUser(req.auth!.user.id);
      const sessions = await deps.terminalSessions.listForUser(req.auth!.user.id, {
        includeClosed: false,
      });

      res.json({
        diagnostics: {
          protocolVersion: PROTOCOL_VERSION,
          onlineMachines: deps.connections.getOnlineDeviceCountForUser(req.auth!.user.id),
          totalMachines: devices.filter((d) => d.status !== 'revoked').length,
          activeTerminalSessions: sessions.length,
          serverUptimeSeconds: Math.floor(process.uptime()),
          maxWsPayloadBytes: deps.config.maxWsPayloadBytes,
          reconnectGraceSeconds: Math.floor(deps.config.terminalReconnectGraceMs / 1000),
        },
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
