import crypto from 'node:crypto';
import type { DeviceStatus, DeviceSummary } from '@remoteshell/shared';
import type { DatabaseAdapter } from '../db/types.js';
import { toBool, toIsoString } from '../db/types.js';
import { constantTimeEqualHex, sha256Hex } from '../utils/crypto.js';

export interface DeviceRecord {
  id: string;
  userId: string;
  name: string;
  hostname: string | null;
  platform: string | null;
  arch: string | null;
  agentVersion: string | null;
  status: DeviceStatus;
  lastSeenAt: string | null;
  revokedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface RawDeviceRow {
  id: string;
  user_id: string;
  name: string;
  hostname: string | null;
  platform: string | null;
  arch: string | null;
  agent_version: string | null;
  status: DeviceStatus;
  last_seen_at: unknown;
  revoked_at: unknown;
  created_at: unknown;
  updated_at: unknown;
  active_session_count?: number | string;
}

function mapDevice(row: RawDeviceRow): DeviceRecord {
  return {
    id: row.id,
    userId: row.user_id,
    name: row.name,
    hostname: row.hostname,
    platform: row.platform,
    arch: row.arch,
    agentVersion: row.agent_version,
    status: row.status,
    lastSeenAt: toIsoString(row.last_seen_at),
    revokedAt: toIsoString(row.revoked_at),
    createdAt: toIsoString(row.created_at) ?? new Date().toISOString(),
    updatedAt: toIsoString(row.updated_at) ?? new Date().toISOString(),
  };
}

export class DeviceRepository {
  constructor(private readonly db: DatabaseAdapter) {}

  async createEnrollmentToken(input: {
    userId: string;
    deviceName: string;
    tokenHash: string;
    expiresAt: Date;
    deviceId?: string | null;
  }): Promise<{ id: string; deviceName: string; expiresAt: string }> {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const expiresAt = input.expiresAt.toISOString();

    await this.db.execute(
      `INSERT INTO enrollment_tokens (id, user_id, device_id, device_name, token_hash, expires_at, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [id, input.userId, input.deviceId ?? null, input.deviceName.trim(), input.tokenHash, expiresAt, now],
    );

    return { id, deviceName: input.deviceName.trim(), expiresAt };
  }

  /**
   * Atomically validates and consumes a single-use enrollment token, creating (or re-enrolling)
   * the device and storing a hashed device credential.
   */
  async consumeEnrollmentToken(input: {
    tokenHash: string;
    secretHash: string;
    hostname: string;
    platform: string;
    arch: string;
    agentVersion: string;
    reEnrollDeviceId?: string;
  }): Promise<{ device: DeviceRecord; userId: string } | null> {
    const now = new Date().toISOString();

    return this.db.transaction(async (tx) => {
      const tokenRow = await tx.queryOne<{
        id: string;
        user_id: string;
        device_id: string | null;
        device_name: string;
        expires_at: unknown;
        used_at: unknown;
      }>(
        `SELECT id, user_id, device_id, device_name, expires_at, used_at
         FROM enrollment_tokens
         WHERE token_hash = $1`,
        [input.tokenHash],
      );

      if (!tokenRow || tokenRow.used_at !== null) {
        return null;
      }

      const exp = toIsoString(tokenRow.expires_at);
      if (!exp || new Date(exp).getTime() <= Date.now()) {
        return null;
      }

      let deviceId: string;
      let createdAt = now;

      if (tokenRow.device_id) {
        const targetDevice = await tx.queryOne<RawDeviceRow>(
          `SELECT id, user_id, name, hostname, platform, arch, agent_version, status, last_seen_at, revoked_at, created_at, updated_at
           FROM devices
           WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL`,
          [tokenRow.device_id, tokenRow.user_id],
        );
        if (!targetDevice) {
          return null;
        }
        deviceId = targetDevice.id;
        createdAt = toIsoString(targetDevice.created_at) ?? now;

        await tx.execute(
          `UPDATE devices
           SET hostname = $1, platform = $2, arch = $3, agent_version = $4, status = 'offline', last_seen_at = $5, updated_at = $6
           WHERE id = $7`,
          [input.hostname, input.platform, input.arch, input.agentVersion, now, now, deviceId],
        );

        await tx.execute(
          `UPDATE device_credentials
           SET is_active = $1, rotated_at = $2
           WHERE device_id = $3 AND is_active = $4`,
          [false, now, deviceId, true],
        );

        const maxRow = await tx.queryOne<{ max_ver: number | null }>(
          `SELECT MAX(version) AS max_ver FROM device_credentials WHERE device_id = $1`,
          [deviceId],
        );
        const nextVersion = Number(maxRow?.max_ver ?? 0) + 1;

        await tx.execute(
          `INSERT INTO device_credentials (id, device_id, secret_hash, version, is_active, created_at)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [crypto.randomUUID(), deviceId, input.secretHash, nextVersion, true, now],
        );
      } else {
        const duplicateName = await tx.queryOne<{ id: string }>(
          `SELECT id FROM devices WHERE user_id = $1 AND name = $2 AND revoked_at IS NULL`,
          [tokenRow.user_id, tokenRow.device_name],
        );
        if (duplicateName) {
          return null;
        }
        deviceId = crypto.randomUUID();
        await tx.execute(
          `INSERT INTO devices (id, user_id, name, hostname, platform, arch, agent_version, status, last_seen_at, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'offline', $8, $9, $10)`,
          [
            deviceId,
            tokenRow.user_id,
            tokenRow.device_name,
            input.hostname,
            input.platform,
            input.arch,
            input.agentVersion,
            now,
            now,
            now,
          ],
        );

        await tx.execute(
          `INSERT INTO device_credentials (id, device_id, secret_hash, version, is_active, created_at)
           VALUES ($1, $2, $3, 1, $4, $5)`,
          [crypto.randomUUID(), deviceId, input.secretHash, true, now],
        );
      }

      // Atomically mark token consumed (single-use enforcement)
      const consumed = await tx.execute(
        `UPDATE enrollment_tokens SET used_at = $1, device_id = $2 WHERE id = $3 AND used_at IS NULL`,
        [now, deviceId, tokenRow.id],
      );
      if (consumed !== 1) {
        throw new Error('Enrollment token already consumed');
      }

      return {
        userId: tokenRow.user_id,
        device: {
          id: deviceId,
          userId: tokenRow.user_id,
          name: tokenRow.device_name,
          hostname: input.hostname,
          platform: input.platform,
          arch: input.arch,
          agentVersion: input.agentVersion,
          status: 'offline',
          lastSeenAt: now,
          revokedAt: null,
          createdAt,
          updatedAt: now,
        },
      };
    });
  }

  async verifyAgentCredentials(
    deviceId: string,
    rawSecret: string,
  ): Promise<{ device: DeviceRecord } | { reason: 'not_found' | 'revoked' | 'invalid_secret' }> {
    const deviceRow = await this.db.queryOne<RawDeviceRow>(
      `SELECT id, user_id, name, hostname, platform, arch, agent_version, status, last_seen_at, revoked_at, created_at, updated_at
       FROM devices
       WHERE id = $1`,
      [deviceId],
    );
    if (!deviceRow) {
      return { reason: 'not_found' };
    }
    const device = mapDevice(deviceRow);
    if (device.status === 'revoked' || device.revokedAt !== null) {
      return { reason: 'revoked' };
    }

    const credRow = await this.db.queryOne<{
      id: string;
      secret_hash: string;
      is_active: unknown;
      revoked_at: unknown;
    }>(
      `SELECT id, secret_hash, is_active, revoked_at
       FROM device_credentials
       WHERE device_id = $1 AND is_active = $2 AND revoked_at IS NULL`,
      [deviceId, true],
    );

    if (!credRow || !toBool(credRow.is_active) || credRow.revoked_at !== null) {
      return { reason: 'revoked' };
    }

    const incomingHash = sha256Hex(rawSecret);
    if (!constantTimeEqualHex(credRow.secret_hash, incomingHash)) {
      return { reason: 'invalid_secret' };
    }

    return { device };
  }

  async listForUser(userId: string): Promise<DeviceSummary[]> {
    const rows = await this.db.query<RawDeviceRow>(
      `SELECT d.id, d.user_id, d.name, d.hostname, d.platform, d.arch, d.agent_version,
              d.status, d.last_seen_at, d.revoked_at, d.created_at, d.updated_at,
              COUNT(CASE WHEN ts.status IN ('opening', 'active', 'detached') THEN 1 END) AS active_session_count
       FROM devices d
       LEFT JOIN terminal_sessions ts ON ts.device_id = d.id
       WHERE d.user_id = $1
       GROUP BY d.id
       ORDER BY d.created_at DESC`,
      [userId],
    );

    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      hostname: row.hostname,
      platform: row.platform,
      arch: row.arch,
      agentVersion: row.agent_version,
      status: row.status,
      lastSeenAt: toIsoString(row.last_seen_at),
      activeSessionCount: Number(row.active_session_count ?? 0),
      createdAt: toIsoString(row.created_at) ?? new Date().toISOString(),
      revokedAt: toIsoString(row.revoked_at),
    }));
  }

  async findByIdForUser(deviceId: string, userId: string): Promise<DeviceSummary | null> {
    const row = await this.db.queryOne<RawDeviceRow>(
      `SELECT d.id, d.user_id, d.name, d.hostname, d.platform, d.arch, d.agent_version,
              d.status, d.last_seen_at, d.revoked_at, d.created_at, d.updated_at,
              COUNT(CASE WHEN ts.status IN ('opening', 'active', 'detached') THEN 1 END) AS active_session_count
       FROM devices d
       LEFT JOIN terminal_sessions ts ON ts.device_id = d.id
       WHERE d.id = $1 AND d.user_id = $2
       GROUP BY d.id`,
      [deviceId, userId],
    );
    if (!row) return null;
    return {
      id: row.id,
      name: row.name,
      hostname: row.hostname,
      platform: row.platform,
      arch: row.arch,
      agentVersion: row.agent_version,
      status: row.status,
      lastSeenAt: toIsoString(row.last_seen_at),
      activeSessionCount: Number(row.active_session_count ?? 0),
      createdAt: toIsoString(row.created_at) ?? new Date().toISOString(),
      revokedAt: toIsoString(row.revoked_at),
    };
  }

  async renameForUser(deviceId: string, userId: string, name: string): Promise<DeviceSummary | null> {
    const now = new Date().toISOString();
    const updated = await this.db.execute(
      `UPDATE devices SET name = $1, updated_at = $2
       WHERE id = $3 AND user_id = $4 AND revoked_at IS NULL`,
      [name.trim(), now, deviceId, userId],
    );
    if (updated === 0) return null;
    return this.findByIdForUser(deviceId, userId);
  }

  async revokeForUser(deviceId: string, userId: string): Promise<boolean> {
    const now = new Date().toISOString();
    return this.db.transaction(async (tx) => {
      const updated = await tx.execute(
        `UPDATE devices
         SET status = 'revoked', revoked_at = $1, updated_at = $2
         WHERE id = $3 AND user_id = $4 AND revoked_at IS NULL`,
        [now, now, deviceId, userId],
      );
      if (updated === 0) return false;

      await tx.execute(
        `UPDATE device_credentials
         SET is_active = $1, revoked_at = $2
         WHERE device_id = $3 AND revoked_at IS NULL`,
        [false, now, deviceId],
      );

      await tx.execute(
        `UPDATE terminal_sessions
         SET status = 'closed', closed_at = $1
         WHERE device_id = $2 AND closed_at IS NULL`,
        [now, deviceId],
      );

      return true;
    });
  }

  async markAgentConnected(
    deviceId: string,
    info: { hostname: string; platform: string; arch: string; agentVersion: string },
  ): Promise<void> {
    const now = new Date().toISOString();
    await this.db.execute(
      `UPDATE devices
       SET status = 'online', hostname = $1, platform = $2, arch = $3, agent_version = $4, last_seen_at = $5, updated_at = $6
       WHERE id = $7 AND revoked_at IS NULL`,
      [info.hostname, info.platform, info.arch, info.agentVersion, now, now, deviceId],
    );
  }

  async touchHeartbeat(deviceId: string): Promise<void> {
    const now = new Date().toISOString();
    await this.db.execute(
      `UPDATE devices SET last_seen_at = $1, updated_at = $2 WHERE id = $3 AND revoked_at IS NULL`,
      [now, now, deviceId],
    );
  }

  async markAgentDisconnected(deviceId: string): Promise<void> {
    const now = new Date().toISOString();
    await this.db.execute(
      `UPDATE devices SET status = 'offline', last_seen_at = $1, updated_at = $2
       WHERE id = $3 AND status = 'online' AND revoked_at IS NULL`,
      [now, now, deviceId],
    );
  }

  async markAllOnlineDevicesOffline(): Promise<number> {
    const now = new Date().toISOString();
    return this.db.execute(
      `UPDATE devices SET status = 'offline', updated_at = $1 WHERE status = 'online'`,
      [now],
    );
  }
}
