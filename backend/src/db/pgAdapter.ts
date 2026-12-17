import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool, type PoolClient } from 'pg';
import type { DatabaseAdapter, DatabaseClient, SqlParam } from './types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.resolve(__dirname, '../../../database/migrations');

function wrapPgClient(client: Pool | PoolClient): DatabaseClient {
  return {
    async query<T = Record<string, unknown>>(sql: string, params: SqlParam[] = []): Promise<T[]> {
      const result = await client.query(sql, params);
      return result.rows as T[];
    },
    async queryOne<T = Record<string, unknown>>(
      sql: string,
      params: SqlParam[] = [],
    ): Promise<T | null> {
      const result = await client.query(sql, params);
      return (result.rows[0] as T | undefined) ?? null;
    },
    async execute(sql: string, params: SqlParam[] = []): Promise<number> {
      const result = await client.query(sql, params);
      return result.rowCount ?? 0;
    },
  };
}

export class PgDatabaseAdapter implements DatabaseAdapter {
  public readonly driver = 'postgres' as const;
  private readonly pool: Pool;
  private readonly clientWrapper: DatabaseClient;

  constructor(databaseUrl: string) {
    const useSsl =
      databaseUrl.includes('sslmode=require') ||
      databaseUrl.includes('render.com') ||
      process.env.PGSSL === 'true';

    this.pool = new Pool({
      connectionString: databaseUrl,
      max: 15,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      ssl: useSsl ? { rejectUnauthorized: true } : undefined,
    });
    this.clientWrapper = wrapPgClient(this.pool);
  }

  query<T = Record<string, unknown>>(sql: string, params?: SqlParam[]): Promise<T[]> {
    return this.clientWrapper.query<T>(sql, params);
  }

  queryOne<T = Record<string, unknown>>(sql: string, params?: SqlParam[]): Promise<T | null> {
    return this.clientWrapper.queryOne<T>(sql, params);
  }

  execute(sql: string, params?: SqlParam[]): Promise<number> {
    return this.clientWrapper.execute(sql, params);
  }

  async transaction<T>(fn: (tx: DatabaseClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(wrapPgClient(client));
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async runMigrations(): Promise<string[]> {
    await this.execute(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    const files = (await fs.readdir(MIGRATIONS_DIR))
      .filter((f) => f.endsWith('.sql'))
      .sort();

    const appliedRows = await this.query<{ version: string }>(
      'SELECT version FROM schema_migrations',
    );
    const applied = new Set(appliedRows.map((r) => r.version));
    const newlyApplied: string[] = [];

    for (const file of files) {
      if (applied.has(file)) continue;
      const sql = await fs.readFile(path.join(MIGRATIONS_DIR, file), 'utf8');
      await this.transaction(async (tx) => {
        await tx.execute(sql);
        await tx.execute('INSERT INTO schema_migrations (version) VALUES ($1)', [file]);
      });
      newlyApplied.push(file);
    }

    return newlyApplied;
  }

  async healthCheck(): Promise<boolean> {
    try {
      await this.query('SELECT 1 AS ok');
      return true;
    } catch {
      return false;
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
