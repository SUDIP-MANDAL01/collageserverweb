import { loadConfig } from '../config/env.js';
import { PgDatabaseAdapter } from './pgAdapter.js';
import { SqliteDatabaseAdapter } from './sqliteAdapter.js';

async function main(): Promise<void> {
  const config = loadConfig();
  if (config.dbDriver === 'postgres') {
    if (!config.databaseUrl) {
      throw new Error('DATABASE_URL is required');
    }
    const pg = new PgDatabaseAdapter(config.databaseUrl);
    const applied = await pg.runMigrations();
    console.log(
      applied.length > 0
        ? `Applied PostgreSQL migrations: ${applied.join(', ')}`
        : 'PostgreSQL schema is up to date',
    );
    await pg.close();
    return;
  }

  const sqlite = await SqliteDatabaseAdapter.create(config.sqlitePath);
  console.log(`SQLite schema initialized at ${config.sqlitePath}`);
  await sqlite.close();
}

const isCli =
  typeof process !== 'undefined' &&
  process.argv[1] !== undefined &&
  import.meta.url.endsWith(process.argv[1]);

if (isCli) {
  main().catch((err) => {
    console.error('Migration failed:', err);
    process.exit(1);
  });
}
