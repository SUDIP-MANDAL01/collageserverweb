import crypto from 'node:crypto';
import type { TerminalSessionStatus, TerminalSessionSummary } from '@remoteshell/shared';
import type { DatabaseAdapter } from '../db/types.js';
import { toIsoString } from '../db/types.js';

interface RawTerminalSessionRow {
  id: string;
  user_id: string;
  device_id: string;
  device_name?: string;
  title: string;
  status: TerminalSessionStatus;
  cols: number;
  rows: number;
  created_at: unknown;
  last_activity_at: unknown;
  closed_at: unknown;
}

function mapSession(row: RawTerminalSessionRow): TerminalSessionSummary {
  return {
    id: row.id,
    deviceId: row.device_id,
    deviceName: row.device_name ?? 'Machine',
    title: row.title,
    status: row.status,
    cols: Number(row.cols),
    rows: Number(row.rows),
    createdAt: toIsoString(row.created_at) ?? new Date().toISOString(),
    lastActivityAt: toIsoString(row.last_activity_at) ?? new Date().toISOString(),
    closedAt: toIsoString(row.closed_at),
  };
}

export class TerminalSessionRepository {
  constructor(private readonly db: DatabaseAdapter) {}

  async create(input: {
    id?: string;
    userId: string;
    deviceId: string;
    title: string;
    cols: number;
    rows: number;
  }): Promise<TerminalSessionSummary> {
    const id = input.id ?? crypto.randomUUID();
    const now = new Date().toISOString();
    await this.db.execute(
      `INSERT INTO terminal_sessions (id, user_id, device_id, title, status, cols, rows, created_at, last_activity_at)
       VALUES ($1, $2, $3, $4, 'opening', $5, $6, $7, $8)`,
      [id, input.userId, input.deviceId, input.title, input.cols, input.rows, now, now],
    );
    const created = await this.findByIdForUser(id, input.userId);
    if (!created) {
      throw new Error('Failed to load created terminal session');
    }
    return created;
  }

  async findByIdForUser(sessionId: string, userId: string): Promise<TerminalSessionSummary | null> {
    const row = await this.db.queryOne<RawTerminalSessionRow>(
      `SELECT ts.id, ts.user_id, ts.device_id, d.name AS device_name, ts.title, ts.status,
              ts.cols, ts.rows, ts.created_at, ts.last_activity_at, ts.closed_at
       FROM terminal_sessions ts
       JOIN devices d ON d.id = ts.device_id
       WHERE ts.id = $1 AND ts.user_id = $2`,
      [sessionId, userId],
    );
    return row ? mapSession(row) : null;
  }

  async listForUser(
    userId: string,
    options: { includeClosed?: boolean } = {},
  ): Promise<TerminalSessionSummary[]> {
    const filter = options.includeClosed ? '' : `AND ts.status NOT IN ('closed', 'error')`;
    const rows = await this.db.query<RawTerminalSessionRow>(
      `SELECT ts.id, ts.user_id, ts.device_id, d.name AS device_name, ts.title, ts.status,
              ts.cols, ts.rows, ts.created_at, ts.last_activity_at, ts.closed_at
       FROM terminal_sessions ts
       JOIN devices d ON d.id = ts.device_id
       WHERE ts.user_id = $1 ${filter}
       ORDER BY ts.last_activity_at DESC
       LIMIT 100`,
      [userId],
    );
    return rows.map(mapSession);
  }

  async countActiveForDevice(deviceId: string): Promise<number> {
    const row = await this.db.queryOne<{ cnt: number | string }>(
      `SELECT COUNT(*) AS cnt FROM terminal_sessions
       WHERE device_id = $1 AND status IN ('opening', 'active', 'detached')`,
      [deviceId],
    );
    return Number(row?.cnt ?? 0);
  }

  async updateStatus(sessionId: string, status: TerminalSessionStatus): Promise<void> {
    const now = new Date().toISOString();
    const closedAt = status === 'closed' || status === 'error' ? now : null;
    if (closedAt) {
      await this.db.execute(
        `UPDATE terminal_sessions SET status = $1, last_activity_at = $2, closed_at = $3 WHERE id = $4`,
        [status, now, closedAt, sessionId],
      );
    } else {
      await this.db.execute(
        `UPDATE terminal_sessions SET status = $1, last_activity_at = $2 WHERE id = $3`,
        [status, now, sessionId],
      );
    }
  }

  async renameForUser(
    sessionId: string,
    userId: string,
    title: string,
  ): Promise<TerminalSessionSummary | null> {
    const now = new Date().toISOString();
    const updated = await this.db.execute(
      `UPDATE terminal_sessions SET title = $1, last_activity_at = $2
       WHERE id = $3 AND user_id = $4 AND closed_at IS NULL`,
      [title.trim(), now, sessionId, userId],
    );
    if (updated === 0) return null;
    return this.findByIdForUser(sessionId, userId);
  }

  async updateSize(sessionId: string, cols: number, rows: number): Promise<void> {
    await this.db.execute(
      `UPDATE terminal_sessions SET cols = $1, rows = $2, last_activity_at = $3 WHERE id = $4`,
      [cols, rows, new Date().toISOString(), sessionId],
    );
  }

  async markDeviceSessionsOffline(deviceId: string): Promise<void> {
    await this.db.execute(
      `UPDATE terminal_sessions
       SET status = 'agent_offline', last_activity_at = $1
       WHERE device_id = $2 AND status IN ('opening', 'active', 'detached')`,
      [new Date().toISOString(), deviceId],
    );
  }

  async markAllOpenSessionsOffline(): Promise<void> {
    await this.db.execute(
      `UPDATE terminal_sessions
       SET status = 'agent_offline', last_activity_at = $1
       WHERE status IN ('opening', 'active', 'detached')`,
      [new Date().toISOString()],
    );
  }
}
