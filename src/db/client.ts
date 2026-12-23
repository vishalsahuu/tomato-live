import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { env } from '../config/env';
import { logger } from '../config/logger';

export const pool = new Pool({
  connectionString: env.DATABASE_URL,
  max: env.PG_POOL_MAX,
  connectionTimeoutMillis: 5000,
  statement_timeout: 10000,
});
pool.on('error', (err) => logger.error({ err }, 'postgres pool error'));

export const db = drizzle(pool);
export type Db = typeof db;
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
