import crypto from 'node:crypto';
import type { AuditEventSummary } from '@remoteshell/shared';
import type { DatabaseAdapter } from '../db/types.js';
import { toIsoString } from '../db/types.js';

interface RawAuditRow {
  id: string;
  user_id: string | null;
  device_id: string | null;
  session_id: string | null;
  event_type: string;
  severity: 'info' | 'warn' | 'critical';
  ip_address: string | null;
  metadata_json: string;
  created_at: unknown;
}

export class AuditRepository {
  constructor(private readonly db: DatabaseAdapter) {}

  async record(input: {
    userId?: string | null;
    deviceId?: string | null;
    sessionId?: string | null;
    eventType: string;
    severity?: 'info' | 'warn' | 'critical';
    ipAddress?: string | null;
    metadata?: Record<string, unknown>;
  }): Promise<void> {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const metadataJson = JSON.stringify(input.metadata ?? {});
    await this.db.execute(
      `INSERT INTO audit_events (id, user_id, device_id, session_id, event_type, severity, ip_address, metadata_json, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        id,
        input.userId ?? null,
        input.deviceId ?? null,
        input.sessionId ?? null,
        input.eventType,
        input.severity ?? 'info',
        input.ipAddress ?? null,
        metadataJson,
        now,
      ],
    );
  }

  async listForUser(userId: string, limit: number = 100): Promise<AuditEventSummary[]> {
    const safeLimit = Math.max(1, Math.min(200, limit));
    const rows = await this.db.query<RawAuditRow>(
      `SELECT id, user_id, device_id, session_id, event_type, severity, ip_address, metadata_json, created_at
       FROM audit_events
       WHERE user_id = $1
       ORDER BY created_at DESC
       LIMIT $2`,
      [userId, safeLimit],
    );

    return rows.map((row) => {
      let metadata: Record<string, unknown> = {};
      try {
        metadata = JSON.parse(row.metadata_json) as Record<string, unknown>;
      } catch {
        metadata = {};
      }
      return {
        id: row.id,
        eventType: row.event_type,
        severity: row.severity,
        deviceId: row.device_id,
        sessionId: row.session_id,
        ipAddress: row.ip_address,
        metadata,
        createdAt: toIsoString(row.created_at) ?? new Date().toISOString(),
      };
    });
  }
}
