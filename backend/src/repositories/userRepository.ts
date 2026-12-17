import crypto from 'node:crypto';
import type { DatabaseAdapter } from '../db/types.js';
import { toIsoString } from '../db/types.js';

export interface UserRecord {
  id: string;
  email: string;
  displayName: string;
  passwordHash: string;
  createdAt: string;
  updatedAt: string;
}

export interface SessionRecord {
  id: string;
  userId: string;
  tokenHash: string;
  csrfToken: string;
  userAgent: string | null;
  ipAddress: string | null;
  expiresAt: string;
  revokedAt: string | null;
  createdAt: string;
  lastSeenAt: string;
}

interface RawUserRow {
  id: string;
  email: string;
  display_name: string;
  password_hash: string;
  created_at: unknown;
  updated_at: unknown;
}

interface RawSessionRow {
  id: string;
  user_id: string;
  token_hash: string;
  csrf_token: string;
  user_agent: string | null;
  ip_address: string | null;
  expires_at: unknown;
  revoked_at: unknown;
  created_at: unknown;
  last_seen_at: unknown;
}

function mapUser(row: RawUserRow): UserRecord {
  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name,
    passwordHash: row.password_hash,
    createdAt: toIsoString(row.created_at) ?? new Date().toISOString(),
    updatedAt: toIsoString(row.updated_at) ?? new Date().toISOString(),
  };
}

function mapSession(row: RawSessionRow): SessionRecord {
  return {
    id: row.id,
    userId: row.user_id,
    tokenHash: row.token_hash,
    csrfToken: row.csrf_token,
    userAgent: row.user_agent,
    ipAddress: row.ip_address,
    expiresAt: toIsoString(row.expires_at) ?? new Date().toISOString(),
    revokedAt: toIsoString(row.revoked_at),
    createdAt: toIsoString(row.created_at) ?? new Date().toISOString(),
    lastSeenAt: toIsoString(row.last_seen_at) ?? new Date().toISOString(),
  };
}

export class UserRepository {
  constructor(private readonly db: DatabaseAdapter) {}

  async createUser(input: {
    email: string;
    displayName: string;
    passwordHash: string;
  }): Promise<UserRecord> {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const normalizedEmail = input.email.trim().toLowerCase();
    await this.db.execute(
      `INSERT INTO users (id, email, display_name, password_hash, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [id, normalizedEmail, input.displayName.trim(), input.passwordHash, now, now],
    );
    return {
      id,
      email: normalizedEmail,
      displayName: input.displayName.trim(),
      passwordHash: input.passwordHash,
      createdAt: now,
      updatedAt: now,
    };
  }

  async findByEmail(email: string): Promise<UserRecord | null> {
    const row = await this.db.queryOne<RawUserRow>(
      `SELECT id, email, display_name, password_hash, created_at, updated_at
       FROM users WHERE email = $1`,
      [email.trim().toLowerCase()],
    );
    return row ? mapUser(row) : null;
  }

  async findById(id: string): Promise<UserRecord | null> {
    const row = await this.db.queryOne<RawUserRow>(
      `SELECT id, email, display_name, password_hash, created_at, updated_at
       FROM users WHERE id = $1`,
      [id],
    );
    return row ? mapUser(row) : null;
  }

  async updateDisplayName(userId: string, displayName: string): Promise<UserRecord | null> {
    const now = new Date().toISOString();
    const updated = await this.db.execute(
      `UPDATE users SET display_name = $1, updated_at = $2 WHERE id = $3`,
      [displayName.trim(), now, userId],
    );
    if (updated === 0) return null;
    return this.findById(userId);
  }

  async updatePassword(userId: string, passwordHash: string): Promise<void> {
    const now = new Date().toISOString();
    await this.db.execute(
      `UPDATE users SET password_hash = $1, updated_at = $2 WHERE id = $3`,
      [passwordHash, now, userId],
    );
  }

  async createSession(input: {
    userId: string;
    tokenHash: string;
    csrfToken: string;
    userAgent: string | null;
    ipAddress: string | null;
    expiresAt: Date;
  }): Promise<SessionRecord> {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const expiresAt = input.expiresAt.toISOString();
    await this.db.execute(
      `INSERT INTO sessions (id, user_id, token_hash, csrf_token, user_agent, ip_address, expires_at, created_at, last_seen_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        id,
        input.userId,
        input.tokenHash,
        input.csrfToken,
        input.userAgent,
        input.ipAddress,
        expiresAt,
        now,
        now,
      ],
    );
    return {
      id,
      userId: input.userId,
      tokenHash: input.tokenHash,
      csrfToken: input.csrfToken,
      userAgent: input.userAgent,
      ipAddress: input.ipAddress,
      expiresAt,
      revokedAt: null,
      createdAt: now,
      lastSeenAt: now,
    };
  }

  async findActiveSessionByTokenHash(tokenHash: string): Promise<SessionRecord | null> {
    const row = await this.db.queryOne<RawSessionRow>(
      `SELECT id, user_id, token_hash, csrf_token, user_agent, ip_address, expires_at, revoked_at, created_at, last_seen_at
       FROM sessions
       WHERE token_hash = $1 AND revoked_at IS NULL`,
      [tokenHash],
    );
    if (!row) return null;
    const session = mapSession(row);
    if (new Date(session.expiresAt).getTime() <= Date.now()) {
      return null;
    }
    return session;
  }

  async touchSession(sessionId: string): Promise<void> {
    await this.db.execute(`UPDATE sessions SET last_seen_at = $1 WHERE id = $2`, [
      new Date().toISOString(),
      sessionId,
    ]);
  }

  async revokeSession(sessionId: string): Promise<void> {
    await this.db.execute(
      `UPDATE sessions SET revoked_at = $1 WHERE id = $2 AND revoked_at IS NULL`,
      [new Date().toISOString(), sessionId],
    );
  }

  async revokeAllUserSessions(userId: string, exceptSessionId?: string): Promise<void> {
    const now = new Date().toISOString();
    if (exceptSessionId) {
      await this.db.execute(
        `UPDATE sessions SET revoked_at = $1 WHERE user_id = $2 AND id <> $3 AND revoked_at IS NULL`,
        [now, userId, exceptSessionId],
      );
      return;
    }
    await this.db.execute(
      `UPDATE sessions SET revoked_at = $1 WHERE user_id = $2 AND revoked_at IS NULL`,
      [now, userId],
    );
  }

  async createPasswordResetToken(input: {
    userId: string;
    tokenHash: string;
    expiresAt: Date;
  }): Promise<string> {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    await this.db.execute(
      `INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at, created_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [id, input.userId, input.tokenHash, input.expiresAt.toISOString(), now],
    );
    return id;
  }

  async consumePasswordResetToken(tokenHash: string): Promise<{ userId: string } | null> {
    const now = new Date().toISOString();
    return this.db.transaction(async (tx) => {
      const row = await tx.queryOne<{
        id: string;
        user_id: string;
        expires_at: unknown;
        used_at: unknown;
      }>(
        `SELECT id, user_id, expires_at, used_at FROM password_reset_tokens WHERE token_hash = $1`,
        [tokenHash],
      );
      if (!row || row.used_at !== null) return null;
      const exp = toIsoString(row.expires_at);
      if (!exp || new Date(exp).getTime() <= Date.now()) return null;

      const updated = await tx.execute(
        `UPDATE password_reset_tokens SET used_at = $1 WHERE id = $2 AND used_at IS NULL`,
        [now, row.id],
      );
      if (updated !== 1) return null;
      return { userId: row.user_id };
    });
  }
}
