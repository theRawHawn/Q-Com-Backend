import pg from 'pg';
import { env, redactSensitiveText } from '../config/env.js';
import { metricsService } from '../modules/observability/metricsService.js';

const { Pool } = pg;

function isLocalDatabaseHost(connectionString: string): boolean {
  try {
    const parsed = new URL(connectionString);
    const host = parsed.hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  } catch {
    return connectionString.includes('localhost') || connectionString.includes('127.0.0.1') || connectionString.includes('[::1]');
  }
}

export function resolveDatabaseSslConfig(connectionString: string, sslModeOverride?: string) {
  const sslMode = sslModeOverride || env.DATABASE_SSL_MODE || 'verify-full';
  if (sslMode === 'disable' || isLocalDatabaseHost(connectionString)) {
    return undefined;
  }
  if (env.NODE_ENV === 'production' || sslMode === 'require' || sslMode === 'verify-ca' || sslMode === 'verify-full') {
    return {
      rejectUnauthorized: env.DATABASE_SSL_REJECT_UNAUTHORIZED,
      ca: env.DATABASE_CA_CERT || undefined,
    };
  }
  return undefined;
}

let pool: pg.Pool | null = null;
let reportingPool: pg.Pool | null = null;
let migrationPool: pg.Pool | null = null;

export interface QueryResult<T = any> {
  rows: T[];
  rowCount: number | null;
  command: string;
}

export type TransactionClient = pg.PoolClient;

/**
 * Returns the active PostgreSQL connection pool, initializing it if necessary.
 */
export function getPool(): pg.Pool {
  if (!pool) {
    const connectionString = env.DATABASE_POOL_URL || env.DATABASE_URL;
    pool = new Pool({
      connectionString,
      max: env.DATABASE_MAX_POOL_SIZE,
      idleTimeoutMillis: env.DATABASE_IDLE_TIMEOUT_MS,
      connectionTimeoutMillis: env.DATABASE_CONNECTION_TIMEOUT_MS,
      statement_timeout: env.DATABASE_STATEMENT_TIMEOUT_MS,
      query_timeout: env.DATABASE_QUERY_TIMEOUT_MS,
      ssl: resolveDatabaseSslConfig(connectionString),
    });

    pool.on('error', (err) => {
      console.error('[Database Pool Error] Unexpected idle client error:', redactSensitiveText(err.message));
    });
  }
  return pool;
}

/**
 * Returns a read-only reporting pool when DATABASE_REPORTING_URL is configured;
 * safely falls back to the primary runtime pool in single-role local/test runs.
 */
export function getReportingPool(): pg.Pool {
  if (pool && (pool as any).__pgMemDb) {
    return pool;
  }
  const reportingUrl = process.env.DATABASE_REPORTING_URL || env.DATABASE_REPORTING_URL;
  if (!reportingUrl) {
    return getPool();
  }
  if (!reportingPool) {
    reportingPool = new Pool({
      connectionString: reportingUrl,
      max: Math.max(2, Math.floor(env.DATABASE_MAX_POOL_SIZE / 2)),
      idleTimeoutMillis: env.DATABASE_IDLE_TIMEOUT_MS,
      connectionTimeoutMillis: env.DATABASE_CONNECTION_TIMEOUT_MS,
      statement_timeout: env.DATABASE_STATEMENT_TIMEOUT_MS,
      query_timeout: env.DATABASE_QUERY_TIMEOUT_MS,
      ssl: resolveDatabaseSslConfig(reportingUrl),
    });
    reportingPool.on('error', (err) => {
      console.error('[Reporting Pool Error] Unexpected idle client error:', redactSensitiveText(err.message));
    });
  }
  return reportingPool;
}

/**
 * Creates a dedicated DDL/migration pool using DATABASE_MIGRATION_URL when configured,
 * keeping DDL privileges isolated from runtime application connections.
 */
export function createMigrationPool(): pg.Pool {
  const migrationUrl = process.env.DATABASE_MIGRATION_URL || env.DATABASE_MIGRATION_URL || env.DATABASE_URL;
  if (!migrationPool) {
    migrationPool = new Pool({
      connectionString: migrationUrl,
      max: 2,
      idleTimeoutMillis: env.DATABASE_IDLE_TIMEOUT_MS,
      connectionTimeoutMillis: env.DATABASE_CONNECTION_TIMEOUT_MS,
      ssl: resolveDatabaseSslConfig(migrationUrl),
    });
    migrationPool.on('error', (err) => {
      console.error('[Migration Pool Error] Unexpected idle client error:', redactSensitiveText(err.message));
    });
  }
  return migrationPool;
}

export function getPoolStats(): {
  totalCount: number;
  idleCount: number;
  waitingCount: number;
  maxPoolSize: number;
} {
  if (!pool) {
    return {
      totalCount: 0,
      idleCount: 0,
      waitingCount: 0,
      maxPoolSize: env.DATABASE_MAX_POOL_SIZE,
    };
  }
  return {
    totalCount: typeof (pool as any).totalCount === 'number' ? (pool as any).totalCount : 0,
    idleCount: typeof (pool as any).idleCount === 'number' ? (pool as any).idleCount : 0,
    waitingCount: typeof (pool as any).waitingCount === 'number' ? (pool as any).waitingCount : 0,
    maxPoolSize: env.DATABASE_MAX_POOL_SIZE,
  };
}

/**
 * Allows injecting a custom pool (e.g. for testing with pg-mem or test harness).
 */
export function setPool(customPool: pg.Pool | null): void {
  pool = customPool;
}

/**
 * Executes a parameterized SQL query against the connection pool.
 */
export async function query<T = any>(text: string, params?: any[]): Promise<QueryResult<T>> {
  const currentPool = getPool();
  const start = Date.now();
  try {
    const res = await currentPool.query(text, params);
    return {
      rows: res.rows,
      rowCount: res.rowCount,
      command: res.command,
    };
  } catch (err: any) {
    const duration = Date.now() - start;
    metricsService.recordDbQueryError();
    const msg = String(err?.message || '').toLowerCase();
    if (err?.code === '57014' || msg.includes('timeout') || msg.includes('econnrefused')) {
      metricsService.recordDependencyTimeout('postgres');
    }
    // Log query failure without leaking database password or credentials
    console.error(`[Database Query Error] [${duration}ms] Error: ${redactSensitiveText(err.message)}. SQL snippet: "${text.slice(0, 100)}..."`);
    throw err;
  }
}

/**
 * Executes a callback within a managed ACID transaction.
 * Automatically issues BEGIN, COMMIT, or ROLLBACK and safely releases the client.
 */
let memDbMutex: Promise<any> = Promise.resolve();

export async function transaction<T>(
  callback: (client: TransactionClient) => Promise<T>,
  poolOverride?: pg.Pool
): Promise<T> {
  const currentPool = poolOverride || getPool();
  const memDb = (currentPool as any).__pgMemDb;

  if (memDb) {
    const runInQueue = async () => {
      let memDbBackup: any = null;
      if (memDb) {
        memDbBackup = memDb.backup();
      }
      const client = await currentPool.connect();
      try {
        await client.query('BEGIN');
        const result = await callback(client);
        await client.query('COMMIT');
        return result;
      } catch (err: any) {
        console.error('[Database Transaction Error] [pg-mem]', err?.code || 'ERR', err?.message || err);
        if (memDbBackup) {
          try {
            memDbBackup.restore();
          } catch (restoreErr: any) {
            console.error('[pg-mem Restore Error]', restoreErr.message);
          }
        }
        try {
          await client.query('ROLLBACK');
        } catch (rollbackErr: any) {
          console.error('[Database Rollback Error] Failed to rollback transaction:', rollbackErr.message);
        }
        throw err;
      } finally {
        client.release();
      }
    };

    const next = memDbMutex.then(runInQueue, runInQueue);
    memDbMutex = next.catch(() => {});
    return next;
  }

  const txStart = Date.now();
  const client = await currentPool.connect();
  try {
    await client.query('BEGIN');
    const result = await callback(client);
    await client.query('COMMIT');
    metricsService.recordDbTransaction(true, Date.now() - txStart);
    return result;
  } catch (err: any) {
    metricsService.recordDbTransaction(false, Date.now() - txStart);
    const msg = String(err?.message || '').toLowerCase();
    if (err?.code === '57014' || msg.includes('timeout') || msg.includes('econnrefused')) {
      metricsService.recordDependencyTimeout('postgres');
    }
    console.error('[Database Transaction Error]', err?.code || 'ERR', redactSensitiveText(err?.message || err));
    try {
      await client.query('ROLLBACK');
    } catch (rollbackErr: any) {
      console.error('[Database Rollback Error] Failed to rollback transaction:', redactSensitiveText(rollbackErr.message));
    }
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Checks PostgreSQL connectivity for readiness probes.
 */
export async function checkDatabaseHealth(): Promise<{ alive: boolean; latencyMs: number; error?: string }> {
  const start = Date.now();
  try {
    const currentPool = getPool();
    await currentPool.query('SELECT 1 AS alive');
    return {
      alive: true,
      latencyMs: Date.now() - start,
    };
  } catch (err: any) {
    return {
      alive: false,
      latencyMs: Date.now() - start,
      error: err.message || 'Database unreachable',
    };
  }
}

/**
 * Drains and gracefully closes all active PostgreSQL connection pools.
 */
export async function closePool(): Promise<void> {
  if (reportingPool) {
    await reportingPool.end();
    reportingPool = null;
  }
  if (migrationPool) {
    await migrationPool.end();
    migrationPool = null;
  }
  if (pool) {
    await pool.end();
    pool = null;
  }
}
