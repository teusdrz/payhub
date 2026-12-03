import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import * as schema from './schema.js';
import type { Database } from './types.js';

export interface DatabaseHandle {
  db: Database;
  ping: () => Promise<void>;
  close: () => Promise<void>;
}

export function createDatabase(options: { url: string; poolMax: number }): DatabaseHandle {
  const pool = new pg.Pool({
    connectionString: options.url,
    max: options.poolMax,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 15_000,
    application_name: 'payhub-api',
  });

  const db = drizzle(pool, { schema }) as unknown as Database;

  return {
    db,
    ping: async () => {
      await pool.query('SELECT 1');
    },
    close: () => pool.end(),
  };
}
