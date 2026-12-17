import type { AppConfig } from '../config/env.js';
import { PgDatabaseAdapter } from './pgAdapter.js';
import { SqliteDatabaseAdapter } from './sqliteAdapter.js';
import type { DatabaseAdapter } from './types.js';

export * from './types.js';
export { PgDatabaseAdapter } from './pgAdapter.js';
export { SqliteDatabaseAdapter } from './sqliteAdapter.js';

export async function createDatabase(config: AppConfig): Promise<DatabaseAdapter> {
  if (config.dbDriver === 'postgres') {
    if (!config.databaseUrl) {
      throw new Error('DATABASE_URL is required for PostgreSQL');
    }
    const pg = new PgDatabaseAdapter(config.databaseUrl);
    await pg.runMigrations();
    return pg;
  }

  return SqliteDatabaseAdapter.create(config.sqlitePath);
}
