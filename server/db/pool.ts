import pg from 'pg';
import { getConfig } from '../config.ts';

const { Pool } = pg;

let sharedPool: pg.Pool | null = null;

function attachPoolErrorHandler(pool: pg.Pool): pg.Pool {
  pool.on('error', (err) => {
    console.error('[pg-pool] idle client error:', err instanceof Error ? err.message : String(err));
  });
  return pool;
}

export function getPool(overrideUrl?: string): pg.Pool {
  if (overrideUrl) {
    return attachPoolErrorHandler(
      new Pool({
        connectionString: overrideUrl,
        max: 10,
        idleTimeoutMillis: 30_000,
        connectionTimeoutMillis: 10_000,
      }),
    );
  }
  if (!sharedPool) {
    sharedPool = attachPoolErrorHandler(
      new Pool({
        connectionString: getConfig().databaseUrl,
        max: 16,
        idleTimeoutMillis: 30_000,
        connectionTimeoutMillis: 10_000,
      }),
    );
  }
  return sharedPool;
}

export async function withTransaction<T>(
  pool: pg.Pool,
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function closePool(): Promise<void> {
  if (sharedPool) {
    await sharedPool.end();
    sharedPool = null;
  }
}
