import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import type { AppConfig } from '../config/env.js';
import {
  clearSessionCookie,
  createRequireAuth,
  getClientIp,
  setSessionCookie,
} from '../middleware/auth.js';
import type { AuditRepository } from '../repositories/auditRepository.js';
import type { UserRepository } from '../repositories/userRepository.js';
import { generateRandomToken, hashPassword, sha256Hex, verifyPassword } from '../utils/crypto.js';

const registerSchema = z.object({
  email: z.string().email().max(255),
  displayName: z.string().trim().min(2).max(80),
  password: z.string().min(10).max(128),
});

const loginSchema = z.object({
  email: z.string().email().max(255),
  password: z.string().min(1).max(128),
});

const profileSchema = z.object({
  displayName: z.string().trim().min(2).max(80),
});

const changePasswordSchema = z.object({
  currentPassword: z.string().min(1).max(128),
  newPassword: z.string().min(10).max(128),
});

const passwordResetRequestSchema = z.object({
  email: z.string().email().max(255),
});

const passwordResetConfirmSchema = z.object({
  token: z.string().min(16).max(256),
  newPassword: z.string().min(10).max(128),
});

export interface AuthRouterDeps {
  config: AppConfig;
  users: UserRepository;
  audit: AuditRepository;
  onPasswordResetToken?: (email: string, resetToken: string) => Promise<void>;
}

export function createAuthRouter(deps: AuthRouterDeps): Router {
  const router = Router();
  const requireAuth = createRequireAuth(deps.users, deps.config);

  const authLimiter = rateLimit({
    windowMs: deps.config.authRateLimitWindowMs,
    max: deps.config.authRateLimitMaxAttempts,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many authentication attempts. Please try again later.', code: 'RATE_LIMITED' },
  });

  router.post('/register', authLimiter, async (req, res, next) => {
    try {
      const parsed = registerSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid registration details', details: parsed.error.flatten() });
        return;
      }

      const existing = await deps.users.findByEmail(parsed.data.email);
      if (existing) {
        res.status(409).json({ error: 'An account with this email already exists', code: 'EMAIL_EXISTS' });
        return;
      }

      const passwordHash = await hashPassword(parsed.data.password);
      const user = await deps.users.createUser({
        email: parsed.data.email,
        displayName: parsed.data.displayName,
        passwordHash,
      });

      const rawToken = generateRandomToken(32);
      const csrfToken = generateRandomToken(24);
      const expiresAt = new Date(Date.now() + deps.config.userSessionTtlMs);
      await deps.users.createSession({
        userId: user.id,
        tokenHash: sha256Hex(rawToken),
        csrfToken,
        userAgent: req.headers['user-agent']?.slice(0, 255) ?? null,
        ipAddress: getClientIp(req),
        expiresAt,
      });

      await deps.audit.record({
        userId: user.id,
        eventType: 'user_registered',
        severity: 'info',
        ipAddress: getClientIp(req),
      });

      setSessionCookie(res, rawToken, deps.config);
      res.status(201).json({
        user: {
          id: user.id,
          email: user.email,
          displayName: user.displayName,
          createdAt: user.createdAt,
        },
        csrfToken,
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/login', authLimiter, async (req, res, next) => {
    try {
      const parsed = loginSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid email or password format' });
        return;
      }

      const user = await deps.users.findByEmail(parsed.data.email);
      const valid = user ? await verifyPassword(user.passwordHash, parsed.data.password) : false;

      if (!user || !valid) {
        await deps.audit.record({
          userId: user?.id ?? null,
          eventType: 'auth_login_failed',
          severity: 'warn',
          ipAddress: getClientIp(req),
          metadata: { email: parsed.data.email.toLowerCase() },
        });
        res.status(401).json({ error: 'Invalid email or password', code: 'INVALID_CREDENTIALS' });
        return;
      }

      const rawToken = generateRandomToken(32);
      const csrfToken = generateRandomToken(24);
      const expiresAt = new Date(Date.now() + deps.config.userSessionTtlMs);
      await deps.users.createSession({
        userId: user.id,
        tokenHash: sha256Hex(rawToken),
        csrfToken,
        userAgent: req.headers['user-agent']?.slice(0, 255) ?? null,
        ipAddress: getClientIp(req),
        expiresAt,
      });

      await deps.audit.record({
        userId: user.id,
        eventType: 'auth_login_succeeded',
        severity: 'info',
        ipAddress: getClientIp(req),
      });

      setSessionCookie(res, rawToken, deps.config);
      res.json({
        user: {
          id: user.id,
          email: user.email,
          displayName: user.displayName,
          createdAt: user.createdAt,
        },
        csrfToken,
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/logout', requireAuth, async (req, res, next) => {
    try {
      await deps.users.revokeSession(req.auth!.session.id);
      await deps.audit.record({
        userId: req.auth!.user.id,
        eventType: 'auth_logout',
        severity: 'info',
        ipAddress: getClientIp(req),
      });
      clearSessionCookie(res, deps.config);
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  router.get('/me', requireAuth, (req, res) => {
    const { user, session } = req.auth!;
    res.json({
      user: {
        id: user.id,
        email: user.email,
        displayName: user.displayName,
        createdAt: user.createdAt,
      },
      csrfToken: session.csrfToken,
      sessionExpiresAt: session.expiresAt,
    });
  });

  router.patch('/profile', requireAuth, async (req, res, next) => {
    try {
      const parsed = profileSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid display name' });
        return;
      }
      const updated = await deps.users.updateDisplayName(req.auth!.user.id, parsed.data.displayName);
      if (!updated) {
        res.status(404).json({ error: 'User not found' });
        return;
      }
      res.json({
        user: {
          id: updated.id,
          email: updated.email,
          displayName: updated.displayName,
          createdAt: updated.createdAt,
        },
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/change-password', requireAuth, async (req, res, next) => {
    try {
      const parsed = changePasswordSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'New password must be at least 10 characters' });
        return;
      }

      const valid = await verifyPassword(req.auth!.user.passwordHash, parsed.data.currentPassword);
      if (!valid) {
        res.status(401).json({ error: 'Current password is incorrect', code: 'INVALID_CREDENTIALS' });
        return;
      }

      const nextHash = await hashPassword(parsed.data.newPassword);
      await deps.users.updatePassword(req.auth!.user.id, nextHash);
      await deps.users.revokeAllUserSessions(req.auth!.user.id, req.auth!.session.id);

      await deps.audit.record({
        userId: req.auth!.user.id,
        eventType: 'password_changed',
        severity: 'info',
        ipAddress: getClientIp(req),
      });

      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  router.post('/password-reset/request', authLimiter, async (req, res, next) => {
    try {
      const parsed = passwordResetRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Valid email is required' });
        return;
      }

      const user = await deps.users.findByEmail(parsed.data.email);
      if (user) {
        const rawToken = generateRandomToken(32);
        const expiresAt = new Date(Date.now() + 30 * 60 * 1000);
        await deps.users.createPasswordResetToken({
          userId: user.id,
          tokenHash: sha256Hex(rawToken),
          expiresAt,
        });
        await deps.audit.record({
          userId: user.id,
          eventType: 'password_reset_requested',
          severity: 'info',
          ipAddress: getClientIp(req),
        });
        if (deps.onPasswordResetToken) {
          await deps.onPasswordResetToken(user.email, rawToken);
        }
      }

      // Always return generic response to prevent account enumeration
      res.json({
        ok: true,
        message: 'If an account with that email exists, password reset instructions have been issued.',
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/password-reset/confirm', authLimiter, async (req, res, next) => {
    try {
      const parsed = passwordResetConfirmSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid reset token or password too short (min 10 chars)' });
        return;
      }

      const result = await deps.users.consumePasswordResetToken(sha256Hex(parsed.data.token));
      if (!result) {
        res.status(400).json({ error: 'Reset token is invalid or expired', code: 'INVALID_RESET_TOKEN' });
        return;
      }

      const newHash = await hashPassword(parsed.data.newPassword);
      await deps.users.updatePassword(result.userId, newHash);
      await deps.users.revokeAllUserSessions(result.userId);

      await deps.audit.record({
        userId: result.userId,
        eventType: 'password_reset_completed',
        severity: 'info',
        ipAddress: getClientIp(req),
      });

      clearSessionCookie(res, deps.config);
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
