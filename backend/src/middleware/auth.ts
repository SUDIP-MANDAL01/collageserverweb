import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import type { AppConfig } from '../config/env.js';
import type { SessionRecord, UserRecord, UserRepository } from '../repositories/userRepository.js';
import { sha256Hex } from '../utils/crypto.js';

export const SESSION_COOKIE_NAME = 'rs_session';

export interface AuthContext {
  user: UserRecord;
  session: SessionRecord;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      auth?: AuthContext;
    }
  }
}

export function setSessionCookie(
  res: Response,
  rawToken: string,
  config: AppConfig,
): void {
  res.cookie(SESSION_COOKIE_NAME, rawToken, {
    httpOnly: true,
    secure: config.cookieSecure,
    sameSite: config.cookieSameSite,
    path: '/',
    maxAge: config.userSessionTtlMs,
  });
}

export function clearSessionCookie(res: Response, config: AppConfig): void {
  res.clearCookie(SESSION_COOKIE_NAME, {
    httpOnly: true,
    secure: config.cookieSecure,
    sameSite: config.cookieSameSite,
    path: '/',
  });
}

export function getClientIp(req: Request): string | null {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length > 0) {
    const first = forwarded.split(',')[0]?.trim();
    if (first) return first;
  }
  return req.ip || req.socket.remoteAddress || null;
}

export function isOriginAllowed(origin: string | undefined, allowedOrigins: string[]): boolean {
  if (!origin) return false;
  return allowedOrigins.includes(origin);
}

export function createRequireAuth(users: UserRepository, config: AppConfig) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const rawToken = req.cookies?.[SESSION_COOKIE_NAME];
      if (typeof rawToken !== 'string' || rawToken.length < 16) {
        res.status(401).json({ error: 'Authentication required', code: 'UNAUTHORIZED' });
        return;
      }

      const tokenHash = sha256Hex(rawToken);
      const session = await users.findActiveSessionByTokenHash(tokenHash);
      if (!session) {
        clearSessionCookie(res, config);
        res.status(401).json({ error: 'Session expired or invalid', code: 'SESSION_EXPIRED' });
        return;
      }

      const user = await users.findById(session.userId);
      if (!user) {
        clearSessionCookie(res, config);
        res.status(401).json({ error: 'Account not found', code: 'UNAUTHORIZED' });
        return;
      }

      // CSRF protection for state-changing requests authenticated via cookies
      const method = req.method.toUpperCase();
      if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
        const origin = req.headers.origin;
        if (origin && !isOriginAllowed(origin, config.allowedOrigins)) {
          res.status(403).json({ error: 'Forbidden origin', code: 'INVALID_ORIGIN' });
          return;
        }

        const headerToken = req.headers['x-csrf-token'];
        if (typeof headerToken !== 'string' || headerToken.length === 0) {
          res.status(403).json({ error: 'Missing CSRF token', code: 'CSRF_INVALID' });
          return;
        }

        const expectedBuf = Buffer.from(session.csrfToken, 'utf8');
        const actualBuf = Buffer.from(headerToken, 'utf8');
        if (
          expectedBuf.length !== actualBuf.length ||
          !crypto.timingSafeEqual(expectedBuf, actualBuf)
        ) {
          res.status(403).json({ error: 'Invalid CSRF token', code: 'CSRF_INVALID' });
          return;
        }
      }

      req.auth = { user, session };
      // Touch session asynchronously without delaying response
      void users.touchSession(session.id).catch(() => {});
      next();
    } catch (err) {
      next(err);
    }
  };
}
