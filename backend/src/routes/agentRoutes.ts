import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import type { AppConfig } from '../config/env.js';
import { getClientIp } from '../middleware/auth.js';
import type { AuditRepository } from '../repositories/auditRepository.js';
import type { DeviceRepository } from '../repositories/deviceRepository.js';
import { generateRandomToken, sha256Hex } from '../utils/crypto.js';

const agentEnrollSchema = z.object({
  enrollmentToken: z.string().min(16).max(256),
  hostname: z.string().trim().min(1).max(255),
  platform: z.string().trim().min(1).max(64),
  arch: z.string().trim().min(1).max(32),
  agentVersion: z.string().trim().min(1).max(32),
  reEnrollDeviceId: z.string().uuid().optional(),
});

export function createAgentRouter(deps: {
  config: AppConfig;
  devices: DeviceRepository;
  audit: AuditRepository;
}): Router {
  const router = Router();

  const enrollLimiter = rateLimit({
    windowMs: deps.config.authRateLimitWindowMs,
    max: deps.config.enrollRateLimitMaxAttempts,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many enrollment attempts', code: 'RATE_LIMITED' },
  });

  router.post('/enroll', enrollLimiter, async (req, res, next) => {
    try {
      const parsed = agentEnrollSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid enrollment payload', details: parsed.error.flatten() });
        return;
      }

      const rawDeviceSecret = `rsd_${generateRandomToken(48)}`;
      const secretHash = sha256Hex(rawDeviceSecret);
      const tokenHash = sha256Hex(parsed.data.enrollmentToken.trim());

      const result = await deps.devices.consumeEnrollmentToken({
        tokenHash,
        secretHash,
        hostname: parsed.data.hostname,
        platform: parsed.data.platform,
        arch: parsed.data.arch,
        agentVersion: parsed.data.agentVersion,
        reEnrollDeviceId: parsed.data.reEnrollDeviceId,
      });

      if (!result) {
        await deps.audit.record({
          eventType: 'device_enroll_failed',
          severity: 'warn',
          ipAddress: getClientIp(req),
          metadata: { hostname: parsed.data.hostname },
        });
        res.status(401).json({
          error: 'Enrollment token is invalid, expired, or already used',
          code: 'INVALID_ENROLLMENT_TOKEN',
        });
        return;
      }

      await deps.audit.record({
        userId: result.userId,
        deviceId: result.device.id,
        eventType: 'device_registered',
        severity: 'info',
        ipAddress: getClientIp(req),
        metadata: {
          deviceName: result.device.name,
          hostname: result.device.hostname,
          platform: result.device.platform,
        },
      });

      const wsUrlObj = new URL(deps.config.publicUrl);
      wsUrlObj.protocol = wsUrlObj.protocol === 'https:' ? 'wss:' : 'ws:';
      const wsEndpoint = `${wsUrlObj.toString().replace(/\/$/, '')}/ws/agent`;

      res.status(201).json({
        deviceId: result.device.id,
        deviceName: result.device.name,
        deviceSecret: rawDeviceSecret,
        wsUrl: wsEndpoint,
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
