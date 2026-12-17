import fs from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseAdapter, DatabaseClient, SqlParam } from './types.js';

type SqliteParamValue = string | number | null;

const SQLITE_SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_users_email ON users (email);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  csrf_token TEXT NOT NULL,
  user_agent TEXT,
  ip_address TEXT,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions (user_id);

CREATE TABLE IF NOT EXISTS password_reset_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  hostname TEXT,
  platform TEXT,
  arch TEXT,
  agent_version TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'online', 'offline', 'revoked')),
  last_seen_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_devices_user_id ON devices (user_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_devices_user_active_name
  ON devices (user_id, name)
  WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS device_credentials (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  secret_hash TEXT NOT NULL UNIQUE,
  version INTEGER NOT NULL DEFAULT 1,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  rotated_at TEXT,
  revoked_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_device_credentials_device_id ON device_credentials (device_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_device_credentials_one_active
  ON device_credentials (device_id)
  WHERE is_active = 1 AND revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS enrollment_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_id TEXT REFERENCES devices(id) ON DELETE SET NULL,
  device_name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS terminal_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  title TEXT NOT NULL DEFAULT 'Shell',
  status TEXT NOT NULL DEFAULT 'opening' CHECK (status IN ('opening', 'active', 'detached', 'agent_offline', 'closed', 'error')),
  cols INTEGER NOT NULL DEFAULT 80,
  rows INTEGER NOT NULL DEFAULT 24,
  created_at TEXT NOT NULL,
  last_activity_at TEXT NOT NULL,
  closed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_terminal_sessions_user_id ON terminal_sessions (user_id);
CREATE INDEX IF NOT EXISTS idx_terminal_sessions_device_id ON terminal_sessions (device_id);

CREATE TABLE IF NOT EXISTS audit_events (
  id TEXT PRIMARY KEY,
  user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  device_id TEXT REFERENCES devices(id) ON DELETE SET NULL,
  session_id TEXT REFERENCES terminal_sessions(id) ON DELETE SET NULL,
  event_type TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'info' CHECK (severity IN ('info', 'warn', 'critical')),
  ip_address TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_events_user_created ON audit_events (user_id, created_at DESC);
`;

function convertPgSqlToSqlite(
  sql: string,
  params: SqlParam[] = [],
): { sql: string; values: SqliteParamValue[] } {
  const values: SqliteParamValue[] = [];
  const normalizedSql = sql.replace(/\$(\d+)/g, (_match, numStr: string) => {
    const idx = Number(numStr) - 1;
    const val = params[idx] ?? null;
    if (typeof val === 'boolean') {
      values.push(val ? 1 : 0);
    } else {
      values.push(val);
    }
    return '?';
  });
  return { sql: normalizedSql, values };
}

export class SqliteDatabaseAdapter implements DatabaseAdapter {
  public readonly driver = 'sqlite' as const;
  private db!: import('node:sqlite').DatabaseSync;
  private readonly filePath: string;

  private constructor(filePath: string) {
    this.filePath = filePath;
  }

  static async create(filePath: string): Promise<SqliteDatabaseAdapter> {
    const adapter = new SqliteDatabaseAdapter(filePath);
    if (filePath !== ':memory:') {
      await fs.mkdir(path.dirname(filePath), { recursive: true });
    }
    const { DatabaseSync } = await import('node:sqlite');
    adapter.db = new DatabaseSync(filePath);
    adapter.db.exec(SQLITE_SCHEMA);
    return adapter;
  }

  async query<T = Record<string, unknown>>(sql: string, params: SqlParam[] = []): Promise<T[]> {
    const { sql: sqliteSql, values } = convertPgSqlToSqlite(sql, params);
    const stmt = this.db.prepare(sqliteSql);
    return stmt.all(...values) as T[];
  }

  async queryOne<T = Record<string, unknown>>(
    sql: string,
    params: SqlParam[] = [],
  ): Promise<T | null> {
    const { sql: sqliteSql, values } = convertPgSqlToSqlite(sql, params);
    const stmt = this.db.prepare(sqliteSql);
    const row = stmt.get(...values) as T | undefined;
    return row ?? null;
  }

  async execute(sql: string, params: SqlParam[] = []): Promise<number> {
    const { sql: sqliteSql, values } = convertPgSqlToSqlite(sql, params);
    const stmt = this.db.prepare(sqliteSql);
    const result = stmt.run(...values);
    return Number(result.changes);
  }

  async transaction<T>(fn: (tx: DatabaseClient) => Promise<T>): Promise<T> {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = await fn(this);
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  async healthCheck(): Promise<boolean> {
    try {
      const row = await this.queryOne<{ ok: number }>('SELECT 1 AS ok');
      return row?.ok === 1;
    } catch {
      return false;
    }
  }

  async close(): Promise<void> {
    this.db.close();
  }
}
