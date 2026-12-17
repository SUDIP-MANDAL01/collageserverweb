import { Router } from 'express';
import { z } from 'zod';
import type { AppConfig } from '../config/env.js';
import { createRequireAuth, getClientIp } from '../middleware/auth.js';
import type { AuditRepository } from '../repositories/auditRepository.js';
import type { DeviceRepository } from '../repositories/deviceRepository.js';
import type { UserRepository } from '../repositories/userRepository.js';
import type { ConnectionManager } from '../services/connectionManager.js';
import { generateRandomToken, sha256Hex } from '../utils/crypto.js';

const createEnrollmentSchema = z.object({
  deviceName: z
    .string()
    .trim()
    .min(2)
    .max(64)
    .regex(/^[a-zA-Z0-9._-]+$/, 'Device name may contain letters, numbers, dot, dash, underscore'),
});

const renameDeviceSchema = z.object({
  name: z
    .string()
    .trim()
    .min(2)
    .max(64)
    .regex(/^[a-zA-Z0-9._-]+$/, 'Device name may contain letters, numbers, dot, dash, underscore'),
});

function toWsUrl(publicUrl: string): string {
  const url = new URL(publicUrl);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.toString().replace(/\/$/, '');
}

export function createDeviceRouter(deps: {
  config: AppConfig;
  users: UserRepository;
  devices: DeviceRepository;
  audit: AuditRepository;
  connections: ConnectionManager;
}): Router {
  const router = Router();
  const requireAuth = createRequireAuth(deps.users, deps.config);

  router.use(requireAuth);

  router.get('/', async (req, res, next) => {
    try {
      const list = await deps.devices.listForUser(req.auth!.user.id);
      const enriched = list.map((d) => {
        const live = deps.connections.getConnectedAgentMetrics(d.id);
        return {
          ...d,
          status: d.status === 'revoked' ? 'revoked' : live.online ? 'online' : d.status === 'pending' ? 'pending' : 'offline',
          health: live,
        };
      });
      res.json({ devices: enriched });
    } catch (err) {
      next(err);
    }
  });

  router.get('/:deviceId', async (req, res, next) => {
    try {
      const deviceId = z.string().uuid().safeParse(req.params.deviceId);
      if (!deviceId.success) {
        res.status(400).json({ error: 'Invalid device ID' });
        return;
      }

      const device = await deps.devices.findByIdForUser(deviceId.data, req.auth!.user.id);
      if (!device) {
        res.status(404).json({ error: 'Device not found' });
        return;
      }

      const live = deps.connections.getConnectedAgentMetrics(device.id);
      res.json({
        device: {
          ...device,
          status: device.status === 'revoked' ? 'revoked' : live.online ? 'online' : device.status === 'pending' ? 'pending' : 'offline',
          health: live,
        },
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/enroll-tokens', async (req, res, next) => {
    try {
      const parsed = createEnrollmentSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid device name', details: parsed.error.flatten() });
        return;
      }

      const existingDevices = await deps.devices.listForUser(req.auth!.user.id);
      if (
        existingDevices.some(
          (d) => d.name === parsed.data.deviceName && d.status !== 'revoked',
        )
      ) {
        res.status(409).json({
          error: 'An active machine with this label already exists. Choose a unique name or rotate its key.',
          code: 'DEVICE_NAME_EXISTS',
        });
        return;
      }

      const rawToken = `rse_${generateRandomToken(24)}`;
      const expiresAt = new Date(Date.now() + deps.config.enrollmentTokenTtlMs);
      const record = await deps.devices.createEnrollmentToken({
        userId: req.auth!.user.id,
        deviceName: parsed.data.deviceName,
        tokenHash: sha256Hex(rawToken),
        expiresAt,
      });

      await deps.audit.record({
        userId: req.auth!.user.id,
        eventType: 'enrollment_token_created',
        severity: 'info',
        ipAddress: getClientIp(req),
        metadata: { deviceName: record.deviceName, enrollmentId: record.id },
      });

      const backendUrl = deps.config.publicUrl.replace(/\/$/, '');
      const backendWsUrl = toWsUrl(backendUrl);

      res.status(201).json({
        enrollmentId: record.id,
        token: rawToken,
        deviceName: record.deviceName,
        expiresAt: record.expiresAt,
        backendWsUrl,
        installCommand: `REMOTESHELL_BACKEND_URL="${backendUrl}" REMOTESHELL_ENROLL_TOKEN="${rawToken}" node "$HOME/.remoteshell/app/agent/dist/cli.js" enroll`,
      });
    } catch (err) {
      next(err);
    }
  });

  router.patch('/:deviceId', async (req, res, next) => {
    try {
      const deviceId = z.string().uuid().safeParse(req.params.deviceId);
      const parsed = renameDeviceSchema.safeParse(req.body);
      if (!deviceId.success || !parsed.success) {
        res.status(400).json({ error: 'Invalid device ID or name' });
        return;
      }

      const updated = await deps.devices.renameForUser(
        deviceId.data,
        req.auth!.user.id,
        parsed.data.name,
      );
      if (!updated) {
        res.status(404).json({ error: 'Device not found or revoked' });
        return;
      }

      await deps.audit.record({
        userId: req.auth!.user.id,
        deviceId: updated.id,
        eventType: 'device_renamed',
        severity: 'info',
        ipAddress: getClientIp(req),
        metadata: { newName: updated.name },
      });

      res.json({ device: updated });
    } catch (err) {
      next(err);
    }
  });

  router.post('/:deviceId/rotate-credential', async (req, res, next) => {
    try {
      const deviceId = z.string().uuid().safeParse(req.params.deviceId);
      if (!deviceId.success) {
        res.status(400).json({ error: 'Invalid device ID' });
        return;
      }

      const device = await deps.devices.findByIdForUser(deviceId.data, req.auth!.user.id);
      if (!device || device.status === 'revoked') {
        res.status(404).json({ error: 'Active device not found' });
        return;
      }

      const rawToken = `rse_${generateRandomToken(24)}`;
      const expiresAt = new Date(Date.now() + deps.config.enrollmentTokenTtlMs);
      const record = await deps.devices.createEnrollmentToken({
        userId: req.auth!.user.id,
        deviceName: device.name,
        tokenHash: sha256Hex(rawToken),
        expiresAt,
        deviceId: device.id,
      });

      await deps.audit.record({
        userId: req.auth!.user.id,
        deviceId: device.id,
        eventType: 'device_rotation_token_issued',
        severity: 'info',
        ipAddress: getClientIp(req),
      });

      const backendUrl = deps.config.publicUrl.replace(/\/$/, '');
      res.status(201).json({
        enrollmentId: record.id,
        token: rawToken,
        deviceName: device.name,
        expiresAt: record.expiresAt,
        backendWsUrl: toWsUrl(backendUrl),
        installCommand: `REMOTESHELL_BACKEND_URL="${backendUrl}" REMOTESHELL_ENROLL_TOKEN="${rawToken}" node "$HOME/.remoteshell/app/agent/dist/cli.js" enroll`,
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/:deviceId/revoke', async (req, res, next) => {
    try {
      const deviceId = z.string().uuid().safeParse(req.params.deviceId);
      if (!deviceId.success) {
        res.status(400).json({ error: 'Invalid device ID' });
        return;
      }

      const revoked = await deps.devices.revokeForUser(deviceId.data, req.auth!.user.id);
      if (!revoked) {
        res.status(404).json({ error: 'Device not found or already revoked' });
        return;
      }

      await deps.connections.revokeConnectedDevice(deviceId.data, 'Device revoked by owner');

      await deps.audit.record({
        userId: req.auth!.user.id,
        deviceId: deviceId.data,
        eventType: 'device_revoked',
        severity: 'critical',
        ipAddress: getClientIp(req),
      });

      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
