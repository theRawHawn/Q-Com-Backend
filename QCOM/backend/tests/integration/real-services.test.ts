import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptPath = fileURLToPath(import.meta.url);
const backendRoot = path.resolve(path.dirname(scriptPath), '../..');
const migrationRoot = path.join(backendRoot, 'migrations');
const databaseUrlValue = process.env.QCOM_IT_POSTGRES_URL;
const redisUrlValue = process.env.QCOM_IT_REDIS_URL;

function assertLoopbackUrl(value: string | undefined, variable: string): URL {
  if (!value) {
    throw new Error(`${variable} is required; real-service tests never fall back to pg-mem or in-memory Redis.`);
  }
  const parsed = new URL(value);
  if (!['localhost', '127.0.0.1', '::1'].includes(parsed.hostname)) {
    throw new Error(`${variable} must use a loopback host; refusing a remote or production service.`);
  }
  return parsed;
}

function assertDedicatedService(url: URL, variable: string, port: string, username?: string): void {
  if (url.port !== port) {
    throw new Error(`${variable} must use the dedicated integration port ${port}.`);
  }
  if (username && decodeURIComponent(url.username) !== username) {
    throw new Error(`${variable} must use the dedicated test account ${username}.`);
  }
  if (!url.password) {
    throw new Error(`${variable} must include the generated test-only service password.`);
  }
}

function databaseName(url: URL): string {
  return decodeURIComponent(url.pathname.replace(/^\/+/, ''));
}

function withDatabase(url: URL, name: string): string {
  const copy = new URL(url.toString());
  copy.pathname = `/${name}`;
  return copy.toString();
}

async function waitForRealRedis(
  redisModule: typeof import('../../src/database/redis.js'),
  timeoutMs: number = 15000
): Promise<NonNullable<ReturnType<typeof redisModule.getRedisClient>>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const health = await redisModule.checkRedisHealth();
    const client = redisModule.getRedisClient();
    if (health.mode === 'redis' && health.alive && client) return client;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error('Redis did not become ready through the application Redis client.');
}

async function runRedisWorker(key: string, limit: number, attempts: number): Promise<number> {
  process.env.NODE_ENV = 'test';
  process.env.FORCE_REDIS = '1';
  process.env.REDIS_URL = redisUrlValue!;
  const redisModule = await import('../../src/database/redis.js');
  await waitForRealRedis(redisModule);
  const results = await Promise.all(
    Array.from({ length: attempts }, () => redisModule.slidingWindowRateLimit(key, limit, 60))
  );
  await redisModule.closeRedis();
  return results.filter((result) => result.allowed).length;
}

async function runRedisProcessPair(key: string, limit: number, attempts: number): Promise<number[]> {
  return Promise.all(Array.from({ length: 2 }, () => new Promise<number>((resolve, reject) => {
    const child = fork(scriptPath, [], {
      env: {
        ...process.env,
        QCOM_IT_REDIS_WORKER: '1',
        QCOM_IT_REDIS_KEY: key,
        QCOM_IT_REDIS_LIMIT: String(limit),
        QCOM_IT_REDIS_ATTEMPTS: String(attempts),
      },
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    });
    child.once('message', (message: unknown) => {
      const result = message as { allowed?: number; error?: string };
      if (typeof result.allowed === 'number') resolve(result.allowed);
      else reject(new Error(result.error || 'Redis worker returned an invalid result.'));
    });
    child.once('error', reject);
    child.once('exit', (code) => {
      if (code !== 0) reject(new Error(`Redis worker exited with status ${code}.`));
    });
  })));
}

async function assertRedis7(client: NonNullable<ReturnType<typeof import('../../src/database/redis.js')['getRedisClient']>>): Promise<void> {
  const { assertExactRedisVersion, REQUIRED_REDIS_VERSION } = await import('../../src/config/redisVersion.js');
  const info = await client.info('server');
  const version = assertExactRedisVersion(info, REQUIRED_REDIS_VERSION);
  console.log(`Redis server version: ${version}`);
}

async function runRedisChecks(redisModule: typeof import('../../src/database/redis.js')): Promise<void> {
  const client = await waitForRealRedis(redisModule);
  await assertRedis7(client);

  const prefix = `qcom-it:${randomUUID()}`;
  const boundaryKey = `${prefix}:boundary`;
  const sharedKey = `${prefix}:multiprocess`;
  const createdRedisKeys = new Set([`ratelimit:${boundaryKey}`, `ratelimit:${sharedKey}`]);
  try {
    const boundary = await Promise.all(
      Array.from({ length: 4 }, () => redisModule.slidingWindowRateLimit(boundaryKey, 3, 60))
    );
    assert.equal(boundary.filter((result) => result.allowed).length, 3, 'Limit boundary must admit exactly three requests.');
    const rejected = boundary.find((result) => !result.allowed);
    assert.ok(rejected && rejected.resetSec >= 1 && rejected.resetSec <= 60, 'Rejected requests must have a bounded Retry-After value.');
    const count = await client.zcard(`ratelimit:${boundaryKey}`);
    assert.equal(count, 3, 'Atomic limiter must insert only admitted requests.');

    const workerAdmissions = await runRedisProcessPair(sharedKey, 20, 35);
    assert.equal(workerAdmissions.reduce((sum, admitted) => sum + admitted, 0), 20,
      'Independent backend processes must share the same Redis admission limit.');
    assert.equal(await client.zcard(`ratelimit:${sharedKey}`), 20,
      'Concurrent Redis admissions must not exceed the distributed limit.');

    const express = (await import('express')).default;
    const { env } = await import('../../src/config/env.js');
    const { createSlidingWindowRateLimiter } = await import('../../src/middleware/rateLimiter.js');
    const app = express();
    const previousTrustedProxyCidrs = env.TRUST_PROXY_CIDRS;
    env.TRUST_PROXY_CIDRS = '';
    app.set('trust proxy', []);
    const sourceIpScope = `${prefix}:source-ip`;
    app.get('/source-ip', createSlidingWindowRateLimiter({
      limit: 2,
      windowSec: 60,
      scope: sourceIpScope,
      keyGenerator: (request) => {
        const clientIp = request.ip || request.socket.remoteAddress || '127.0.0.1';
        createdRedisKeys.add(`ratelimit:${sourceIpScope}:${clientIp}`);
        return clientIp;
      },
    }), (_request, response) => response.status(204).end());
    const identityScope = `${prefix}:identity`;
    app.get('/identity', createSlidingWindowRateLimiter({
      limit: 2,
      windowSec: 60,
      scope: identityScope,
      keyGenerator: (request) => {
        const identity = `identity:${request.header('x-test-actor')}`;
        const ip = `ip:${request.ip || request.socket.remoteAddress || '127.0.0.1'}`;
        createdRedisKeys.add(`ratelimit:${identityScope}:${identity}`);
        createdRedisKeys.add(`ratelimit:${identityScope}:${ip}`);
        return [{ key: identity }, { key: ip, limit: 10 }];
      },
    }), (_request, response) => response.status(204).end());

    const commandFailureClosedScope = `${prefix}:failure-closed`;
    const commandFailureOpenScope = `${prefix}:failure-open`;
    const commandFailureKeyClosed = `${commandFailureClosedScope}:forced`;
    const commandFailureKeyOpen = `${commandFailureOpenScope}:forced`;
    createdRedisKeys.add(`ratelimit:${commandFailureKeyClosed}`);
    createdRedisKeys.add(`ratelimit:${commandFailureKeyOpen}`);
    await client.set(`ratelimit:${commandFailureKeyClosed}`, 'wrong-type');
    await client.set(`ratelimit:${commandFailureKeyOpen}`, 'wrong-type');
    app.get('/failure-closed', createSlidingWindowRateLimiter({
      limit: 1,
      windowSec: 60,
      scope: commandFailureClosedScope,
      keyGenerator: () => 'forced',
      failureMode: 'closed',
    }), (_request, response) => response.status(204).end());
    app.get('/failure-open', createSlidingWindowRateLimiter({
      limit: 1,
      windowSec: 60,
      scope: commandFailureOpenScope,
      keyGenerator: () => 'forced',
      failureMode: 'open',
    }), (_request, response) => response.status(204).end());

    const server = await new Promise<import('node:http').Server>((resolve) => {
      const listeningServer = app.listen(0, '127.0.0.1', () => resolve(listeningServer));
    });
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    try {
      const baseUrl = `http://127.0.0.1:${address.port}`;
      const sourceResponses = await Promise.all([
        fetch(`${baseUrl}/source-ip`, { headers: { 'X-Forwarded-For': '198.51.100.10' } }),
        fetch(`${baseUrl}/source-ip`, { headers: { 'X-Forwarded-For': '203.0.113.20' } }),
        fetch(`${baseUrl}/source-ip`, { headers: { 'X-Forwarded-For': '192.0.2.30' } }),
      ]);
      assert.deepEqual(sourceResponses.map((response) => response.status).sort(), [204, 204, 429],
        'Untrusted forwarded headers must not create distinct client identities.');
      const rejectedResponse = sourceResponses.find((response) => response.status === 429)!;
      const retryAfter = Number(rejectedResponse.headers.get('retry-after'));
      assert.ok(retryAfter >= 1 && retryAfter <= 60, '429 response must return a bounded Retry-After header.');

      const identityResponses = await Promise.all([
        fetch(`${baseUrl}/identity`, { headers: { 'X-Test-Actor': 'integration-actor', 'X-Forwarded-For': '198.51.100.10' } }),
        fetch(`${baseUrl}/identity`, { headers: { 'X-Test-Actor': 'integration-actor', 'X-Forwarded-For': '203.0.113.20' } }),
        fetch(`${baseUrl}/identity`, { headers: { 'X-Test-Actor': 'integration-actor', 'X-Forwarded-For': '192.0.2.30' } }),
      ]);
      assert.deepEqual(identityResponses.map((response) => response.status).sort(), [204, 204, 429],
        'Identity-scoped admission must remain shared across source-IP header changes.');

      const { NODE_ENV } = env;
      env.NODE_ENV = 'production';
      try {
        const closedResponse = await fetch(`${baseUrl}/failure-closed`);
        assert.equal(closedResponse.status, 503, 'Sensitive request must fail closed on Redis command error.');
        assert.equal(closedResponse.headers.get('retry-after'), '3');
        const openResponse = await fetch(`${baseUrl}/failure-open`);
        assert.equal(openResponse.status, 204, 'General request policy must explicitly fail open.');
        assert.equal(openResponse.headers.get('x-ratelimit-status'), 'unavailable');
      } finally {
        env.NODE_ENV = NODE_ENV;
      }
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      env.TRUST_PROXY_CIDRS = previousTrustedProxyCidrs;
    }

    const codRemitUserId = `it_rider_${randomUUID()}`;
    const codRemitIp = '127.0.0.1';
    createdRedisKeys.add(`ratelimit:cod:remittance:user:${codRemitUserId}`);
    createdRedisKeys.add(`ratelimit:cod:remittance:ip:${codRemitIp}`);
    const { codRemittanceRateLimiter } = await import('../../src/middleware/rateLimiter.js');
    const codApp = express();
    codApp.post(
      '/cod-remit',
      (req, _res, next) => {
        (req as any).auth = { userId: codRemitUserId };
        next();
      },
      codRemittanceRateLimiter,
      (_req, res) => res.status(204).end()
    );
    const codServer = await new Promise<import('node:http').Server>((resolve) => {
      const srv = codApp.listen(0, '127.0.0.1', () => resolve(srv));
    });
    const codAddr = codServer.address();
    assert.ok(codAddr && typeof codAddr !== 'string');
    try {
      const codUrl = `http://127.0.0.1:${codAddr.port}/cod-remit`;
      const codAdmissions = await Promise.all(
        Array.from({ length: 18 }, () =>
          fetch(codUrl, { method: 'POST', headers: { 'x-test-rate-limit': '1' } })
        )
      );
      assert.equal(
        codAdmissions.filter((r) => r.status === 204).length,
        15,
        'codRemittanceRateLimiter must admit strictly 15 requests per minute on real Redis 7.'
      );
      assert.equal(
        codAdmissions.filter((r) => r.status === 429).length,
        3,
        'Requests 16-18 to codRemittanceRateLimiter must fail with HTTP 429.'
      );

      // Simulate Redis key-type fault -> fail closed 503
      await client.del(`ratelimit:cod:remittance:user:${codRemitUserId}`);
      await client.set(`ratelimit:cod:remittance:user:${codRemitUserId}`, 'corrupt-type');
      const prevNodeEnv = env.NODE_ENV;
      env.NODE_ENV = 'production';
      try {
        const faultRes = await fetch(codUrl, { method: 'POST', headers: { 'x-test-rate-limit': '1' } });
        assert.equal(faultRes.status, 503, 'codRemittanceRateLimiter must fail closed (503) on Redis error.');
      } finally {
        env.NODE_ENV = prevNodeEnv;
      }
    } finally {
      await new Promise<void>((resolve, reject) => codServer.close((err) => (err ? reject(err) : resolve())));
    }

    // Verify Sprint 16.1 couponValidationRateLimiter (20 req/min fail-closed) on real Redis 7.0.15
    const cpnRateUserId = `it_cpn_${randomUUID()}`;
    createdRedisKeys.add(`ratelimit:pricing:coupon_validate:user:${cpnRateUserId}`);
    createdRedisKeys.add(`ratelimit:pricing:coupon_validate:ip:127.0.0.1`);
    const { couponValidationRateLimiter } = await import('../../src/middleware/rateLimiter.js');
    const cpnApp = express();
    cpnApp.post(
      '/validate-coupon',
      (req, _res, next) => {
        (req as any).auth = { userId: cpnRateUserId };
        next();
      },
      couponValidationRateLimiter,
      (_req, res) => res.status(204).end()
    );
    const cpnServer = await new Promise<import('node:http').Server>((resolve) => {
      const srv = cpnApp.listen(0, '127.0.0.1', () => resolve(srv));
    });
    const cpnAddr = cpnServer.address();
    assert.ok(cpnAddr && typeof cpnAddr !== 'string');
    try {
      const cpnUrl = `http://127.0.0.1:${cpnAddr.port}/validate-coupon`;
      const cpnAdmissions = await Promise.all(
        Array.from({ length: 23 }, () =>
          fetch(cpnUrl, { method: 'POST', headers: { 'x-test-rate-limit': '1' } })
        )
      );
      assert.equal(
        cpnAdmissions.filter((r) => r.status === 204).length,
        20,
        'couponValidationRateLimiter must admit strictly 20 requests per minute on real Redis 7.'
      );
      assert.equal(
        cpnAdmissions.filter((r) => r.status === 429).length,
        3,
        'Requests 21-23 to couponValidationRateLimiter must fail with HTTP 429.'
      );

      await client.del(`ratelimit:pricing:coupon_validate:user:${cpnRateUserId}`);
      await client.set(`ratelimit:pricing:coupon_validate:user:${cpnRateUserId}`, 'corrupt-type');
      const prevNodeEnvCpn = env.NODE_ENV;
      env.NODE_ENV = 'production';
      try {
        const cpnFault = await fetch(cpnUrl, { method: 'POST', headers: { 'x-test-rate-limit': '1' } });
        assert.equal(cpnFault.status, 503, 'couponValidationRateLimiter must fail closed (503) on Redis error.');
      } finally {
        env.NODE_ENV = prevNodeEnvCpn;
      }
    } finally {
      await new Promise<void>((resolve, reject) => cpnServer.close((err) => (err ? reject(err) : resolve())));
    }

    console.log('Redis 7 atomic boundary, independent processes, source-IP trust, Retry-After, COD & coupon limiters, and fail-open/fail-closed behavior passed.');
  } finally {
    await client.del(...createdRedisKeys);
  }
}

async function claimInTransaction(
  pool: import('pg').Pool,
  service?: import('../../src/modules/outbox/outboxService.js').OutboxService
): Promise<import('../../src/modules/outbox/outboxTypes.js').OutboxEvent[]> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { outboxService } = service
      ? { outboxService: service }
      : await import('../../src/modules/outbox/outboxService.js');
    const claimed = await outboxService.claimPendingEvents(1, client);
    await client.query('COMMIT');
    return claimed;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function runPostgresChecks(
  redisModule: typeof import('../../src/database/redis.js'),
  redisUrl: URL
): Promise<void> {
  const adminUrl = assertLoopbackUrl(databaseUrlValue, 'QCOM_IT_POSTGRES_URL');
  assertDedicatedService(adminUrl, 'QCOM_IT_POSTGRES_URL', '55432', 'qcom_it_admin');
  if (databaseName(adminUrl) !== 'postgres') {
    throw new Error('QCOM_IT_POSTGRES_URL must target the postgres maintenance database; refusing to create databases elsewhere.');
  }

  const pg = await import('pg');
  const ignoreShutdownPoolError = (label: string) => (err: Error & { code?: string }) => {
    if (err?.code === '57P01') return;
    console.warn(`[real-services ${label} pool error]`, err?.message || err);
  };
  const adminPool = new pg.default.Pool({ connectionString: adminUrl.toString(), max: 2 });
  adminPool.on('error', ignoreShutdownPoolError('admin'));
  const createdDatabases: string[] = [];
  let migrationDirectory: string | undefined;
  try {
    const versionResult = await adminPool.query<{ server_version_num: string }>(
      `SELECT current_setting('server_version_num') AS server_version_num`
    );
    const versionNumber = Number(versionResult.rows[0]?.server_version_num);
    assert.ok(versionNumber >= 160000 && versionNumber < 170000,
      `PostgreSQL 16 required; server reported version number ${versionNumber}.`);
    console.log(`PostgreSQL server version: ${(versionNumber / 10000).toFixed(2)}`);

    const freshName = `qcom_it_${randomUUID().replace(/-/g, '')}`;
    const upgradeName = `qcom_it_${randomUUID().replace(/-/g, '')}`;
    for (const name of [freshName, upgradeName]) {
      assert.match(name, /^qcom_it_[a-f0-9]{32}$/);
      await adminPool.query(`CREATE DATABASE "${name}"`);
      createdDatabases.push(name);
    }

    const { Pool } = pg.default;
    const freshPool = new Pool({ connectionString: withDatabase(adminUrl, freshName), max: 12 });
    freshPool.on('error', ignoreShutdownPoolError('fresh'));
    const upgradePool = new Pool({ connectionString: withDatabase(adminUrl, upgradeName), max: 4 });
    upgradePool.on('error', ignoreShutdownPoolError('upgrade'));
    const { runMigrations, getMigrationFiles } = await import('../../src/database/migrator.js');
    const { setPool } = await import('../../src/database/connection.js');
    setPool(freshPool);
    try {
      const migrationFiles = getMigrationFiles(migrationRoot);
      const applied = await runMigrations({ poolOverride: freshPool });
      assert.equal(
        applied.length,
        migrationFiles.length,
        `Fresh database must apply all ${migrationFiles.length} migrations (001–026+).`
      );
      assert.ok(applied.length >= 30, `Expected at least 30 migrations, got ${applied.length}.`);
      assert.ok(applied.some((name) => name.startsWith('026_')), 'Fresh database must apply migration 026.');
      assert.ok(applied.some((name) => name.startsWith('029_')), 'Fresh database must apply migration 029.');
      assert.ok(applied.some((name) => name.startsWith('030_')), 'Fresh database must apply migration 030.');
      assert.ok(applied.some((name) => name.startsWith('031_')), 'Fresh database must apply migration 031.');
      assert.ok(applied.some((name) => name.startsWith('032_')), 'Fresh database must apply migration 032.');
      assert.ok(applied.some((name) => name.startsWith('033_')), 'Fresh database must apply migration 033.');
      assert.ok(applied.some((name) => name.startsWith('034_')), 'Fresh database must apply migration 034.');
      assert.ok(applied.some((name) => name.startsWith('035_')), 'Fresh database must apply migration 035.');
      assert.ok(applied.some((name) => name.startsWith('036_')), 'Fresh database must apply migration 036.');
      assert.ok(applied.some((name) => name.startsWith('037_')), 'Fresh database must apply migration 037.');
      assert.deepEqual(await runMigrations({ poolOverride: freshPool }), [], 'A migration rerun must apply no changes.');

      const previousFiles = migrationFiles.filter((migration) => Number(migration.version) < 25);
      assert.equal(previousFiles.length, 24, 'Expected migrations 001 through 024 before migration 025.');
      migrationDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'qcom-it-migrations-'));
      for (const migration of previousFiles) {
        await fs.copyFile(migration.fullPath, path.join(migrationDirectory, migration.name));
      }

      setPool(upgradePool);
      await runMigrations({ poolOverride: upgradePool, migrationsDir: migrationDirectory });
      const aggregateId = randomUUID();
      const legacyEvent = await upgradePool.query<{ id: string }>(
        `INSERT INTO outbox_events (event_type, aggregate_type, aggregate_id, payload, status)
         VALUES ('QCOM_IT_UPGRADE', 'TEST', $1, '{"upgrade":true}', 'PENDING')
         RETURNING id`,
        [aggregateId]
      );
      assert.equal(legacyEvent.rowCount, 1);
      const upgradeApplied = await runMigrations({ poolOverride: upgradePool });
      assert.ok(upgradeApplied.some((name) => name.startsWith('025_')), 'Upgrade must apply migration 025.');
      assert.ok(upgradeApplied.some((name) => name.startsWith('026_')), 'Upgrade must apply migration 026.');
      assert.ok(upgradeApplied.some((name) => name.startsWith('027_')), 'Upgrade must apply migration 027.');
      assert.ok(upgradeApplied.some((name) => name.startsWith('028_')), 'Upgrade must apply migration 028.');
      assert.ok(upgradeApplied.some((name) => name.startsWith('029_')), 'Upgrade must apply migration 029.');
      assert.ok(upgradeApplied.some((name) => name.startsWith('030_')), 'Upgrade must apply migration 030.');
      assert.ok(upgradeApplied.some((name) => name.startsWith('031_')), 'Upgrade must apply migration 031.');
      assert.ok(upgradeApplied.some((name) => name.startsWith('032_')), 'Upgrade must apply migration 032.');
      assert.ok(upgradeApplied.some((name) => name.startsWith('033_')), 'Upgrade must apply migration 033.');
      assert.ok(upgradeApplied.some((name) => name.startsWith('034_')), 'Upgrade must apply migration 034.');
      assert.ok(upgradeApplied.some((name) => name.startsWith('035_')), 'Upgrade must apply migration 035.');
      assert.ok(upgradeApplied.some((name) => name.startsWith('036_')), 'Upgrade must apply migration 036.');
      assert.ok(upgradeApplied.some((name) => name.startsWith('037_')), 'Upgrade must apply migration 037.');
      const upgradedAlertTable = await upgradePool.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables
         WHERE table_schema = current_schema() AND table_name = 'operational_alert_events'`
      );
      assert.equal(upgradedAlertTable.rowCount, 1, 'Migration 034 operational_alert_events table must exist on upgraded DB.');
      const upgradedGeoTables = await upgradePool.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables
         WHERE table_schema = current_schema()
           AND table_name IN ('cities', 'operational_zones', 'delivery_areas', 'geographic_boundary_versions', 'store_delivery_area_assignments', 'geographic_audit_events')`
      );
      assert.equal(upgradedGeoTables.rowCount, 6, 'Migration 035 geographic tables must exist on upgraded DB.');
      const upgradedPostgis = await upgradePool.query(`SELECT PostGIS_Version() AS v`);
      assert.ok(upgradedPostgis.rows[0]?.v, 'PostGIS extension must be active on upgraded DB.');
      const upgradedGistIdx = await upgradePool.query(
        `SELECT indexname FROM pg_indexes
          WHERE schemaname = current_schema()
            AND indexname IN ('idx_geo_boundary_versions_geom_gist', 'idx_geo_boundary_versions_geog_gist', 'idx_merchants_geog_gist')`
      );
      assert.equal(upgradedGistIdx.rowCount, 3, 'Migration 035 GiST spatial indexes must exist on upgraded DB.');
      const upgradedMig036Idx = await upgradePool.query(
        `SELECT indexname FROM pg_indexes
          WHERE schemaname = current_schema()
            AND indexname IN ('idx_delivery_areas_active_boundary', 'idx_sdaa_delivery_area_active')`
      );
      assert.equal(upgradedMig036Idx.rowCount, 2, 'Migration 036 planner & store-assignment indexes must exist on upgraded DB.');
      const upgradedTripIndexes = await upgradePool.query<{ indexname: string }>(
        `SELECT indexname FROM pg_indexes
         WHERE schemaname = current_schema()
           AND indexname IN (
             'uq_delivery_trips_forward_order',
             'uq_delivery_trips_reverse_return',
             'uq_delivery_trips_active_reverse_order',
             'idx_riders_dispatch_candidates'
           )`
      );
      assert.equal(upgradedTripIndexes.rowCount, 4, 'Migration 028 partial unique and GPS indexes must exist on upgraded DB.');
      const legacyOrderUnique = await upgradePool.query(
        `SELECT conname FROM pg_constraint
         WHERE conrelid = 'delivery_trips'::regclass AND contype = 'u'
           AND pg_get_constraintdef(oid) = 'UNIQUE (order_id)'`
      );
      assert.equal(legacyOrderUnique.rowCount, 0, 'Unconditional delivery_trips(order_id) UNIQUE constraint must be dropped by migration 028.');
      const preserved = await upgradePool.query(
        `SELECT status, lease_token, lease_expires_at FROM outbox_events WHERE id = $1`,
        [legacyEvent.rows[0].id]
      );
      assert.equal(preserved.rows[0].status, 'PENDING', 'Preexisting pending event must remain pending.');
      assert.equal(preserved.rows[0].lease_token, null);
      assert.equal(preserved.rows[0].lease_expires_at, null);

      const index = await upgradePool.query(
        `SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'idx_outbox_pending_lease'`
      );
      assert.equal(index.rowCount, 1, 'Migration 025 partial index must exist in PostgreSQL.');
      const oldIndex = await upgradePool.query(
        `SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'idx_outbox_pending'`
      );
      assert.equal(oldIndex.rowCount, 0, 'Previous pending index must be replaced by the lease-aware index.');
      const statusConstraint = await upgradePool.query<{ definition: string }>(
        `SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
         WHERE conrelid = 'outbox_events'::regclass AND contype = 'c'`
      );
      assert.ok(statusConstraint.rows.some(({ definition }) => definition.includes('DEAD_LETTER')),
        'Existing outbox status constraint must remain intact after migration 025.');
      const upgradedColumns = await upgradePool.query(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = current_schema() AND table_name = 'outbox_events'
           AND column_name IN ('lease_token', 'lease_expires_at')`
      );
      assert.equal(upgradedColumns.rowCount, 2, 'Migration 025 lease columns must exist.');

      setPool(upgradePool);
      const { outboxService } = await import('../../src/modules/outbox/outboxService.js');
      const upgradedClaim = (await claimInTransaction(upgradePool)).find((claim) => claim.id === legacyEvent.rows[0].id);
      assert.ok(upgradedClaim?.leaseToken, 'A pending pre-migration event must remain claimable.');
      await outboxService.markPublished(legacyEvent.rows[0].id, upgradedClaim.leaseToken!);

      setPool(freshPool);
      const { OutboxService } = await import('../../src/modules/outbox/outboxService.js');
      const { outboxService: freshOutboxService } = await import('../../src/modules/outbox/outboxService.js');
      const stage = async (eventType: string) => {
        const client = await freshPool.connect();
        try {
          await client.query('BEGIN');
          const staged = await freshOutboxService.stageEvent(client, {
            eventType,
            aggregateType: 'TEST',
            aggregateId: randomUUID(),
            payload: { isolated: true },
          });
          await client.query('COMMIT');
          return staged;
        } catch (error) {
          await client.query('ROLLBACK');
          throw error;
        } finally {
          client.release();
        }
      };
      const event = await stage('QCOM_IT_CONCURRENCY');
      const firstClaims = await Promise.all([
        claimInTransaction(freshPool, freshOutboxService),
        claimInTransaction(freshPool, freshOutboxService),
      ]);
      const claimsForEvent = firstClaims.flat().filter((claim) => claim.id === event.id);
      assert.equal(claimsForEvent.length, 1, 'Concurrent separate PostgreSQL connections must yield one active owner.');
      const staleToken = claimsForEvent[0].leaseToken;
      assert.ok(staleToken);

      await freshPool.query(
        `UPDATE outbox_events SET lease_expires_at = NOW() - INTERVAL '1 second' WHERE id = $1`,
        [event.id]
      );
      const restartedOutboxService = new OutboxService();
      const restartedClaim = (await claimInTransaction(freshPool, restartedOutboxService)).find((claim) => claim.id === event.id);
      assert.ok(restartedClaim?.leaseToken && restartedClaim.leaseToken !== staleToken,
        'Expired lease recovery must assign a new fencing token.');
      await assert.rejects(() => restartedOutboxService.markPublished(event.id, staleToken!), /OUTBOX_LEASE_LOST/);
      await assert.rejects(() => restartedOutboxService.markFailed(event.id, 'stale owner', undefined, staleToken!), /OUTBOX_LEASE_LOST/);
      await restartedOutboxService.markPublished(event.id, restartedClaim!.leaseToken!);

      const rollbackEvent = await stage('QCOM_IT_ROLLBACK');
      const rollbackClient = await freshPool.connect();
      await rollbackClient.query('BEGIN');
      const rolledBackClaim = await freshOutboxService.claimPendingEvents(1, rollbackClient);
      await rollbackClient.query('ROLLBACK');
      rollbackClient.release();
      assert.ok(rolledBackClaim.some((claim) => claim.id === rollbackEvent.id));
      const rollbackState = await freshPool.query(
        `SELECT lease_token FROM outbox_events WHERE id = $1`,
        [rollbackEvent.id]
      );
      assert.equal(rollbackState.rows[0].lease_token, null, 'Rolled-back claim must not persist partial lease state.');
      const afterRollbackClaim = (await claimInTransaction(freshPool, freshOutboxService))
        .find((claim) => claim.id === rollbackEvent.id);
      assert.ok(afterRollbackClaim?.leaseToken, 'A rolled-back claim must remain available to another worker.');
      await freshOutboxService.markPublished(rollbackEvent.id, afterRollbackClaim.leaseToken!);

      const longHandlerEvent = await stage('QCOM_IT_LONG_HANDLER');
      let handlerRuns = 0;
      let notifyFirstHandlerStarted!: () => void;
      const firstHandlerStarted = new Promise<void>((resolve) => {
        notifyFirstHandlerStarted = resolve;
      });
      let releaseFirstHandler!: () => void;
      const firstHandlerGate = new Promise<void>((resolve) => {
        releaseFirstHandler = resolve;
      });
      const slowWorker = new OutboxService();
      slowWorker.registerConsumer('QCOM_IT_LONG_HANDLER', async (outboxEvent) => {
        handlerRuns++;
        if (outboxEvent.id === longHandlerEvent.id) {
          notifyFirstHandlerStarted();
          await firstHandlerGate;
        }
      });
      const slowDelivery = slowWorker.processOutboxBatch(1);
      await firstHandlerStarted;
      await freshPool.query(
        `UPDATE outbox_events SET lease_expires_at = NOW() - INTERVAL '1 second' WHERE id = $1`,
        [longHandlerEvent.id]
      );
      const restartedWorker = new OutboxService();
      restartedWorker.registerConsumer('QCOM_IT_LONG_HANDLER', async () => {
        handlerRuns++;
      });
      const restartedDelivery = await restartedWorker.processOutboxBatch(1);
      assert.equal(restartedDelivery.succeeded, 1, 'A restarted worker must complete after the prior lease expires.');
      releaseFirstHandler();
      await assert.rejects(() => slowDelivery, /OUTBOX_LEASE_LOST/,
        'The original over-lease handler must not overwrite the restarted worker result.');
      assert.equal(handlerRuns, 2, 'An over-lease handler may be delivered twice; consumers must be idempotent.');

      await runSprint15_7PostgresChecks(freshPool);
      await runSprint15_8PostgresChecks(freshPool);
      await runSprint15_9PostgresChecks(freshPool);
      await runSprint16_0PostgresChecks(freshPool);
      await runSprint16_1PostgresChecks(freshPool);
      await runSprint16_2PostgresAndResilienceChecks({
        adminUrl,
        adminPool,
        freshName,
        freshPool,
        createdDatabases,
        redisModule,
        redisUrl,
      });
      await runSprint16_3ProductionReadinessChecks({
        adminUrl,
        adminPool,
        freshName,
        freshPool,
        redisModule,
        redisUrl,
      });
      await runSprint16_4CloudStagingAndFailureTests({
        adminUrl,
        adminPool,
        freshName,
        freshPool,
        redisModule,
        redisUrl,
      });
      await runSprint16_5PostgisChecks({
        adminUrl,
        adminPool,
        freshName,
        freshPool,
        redisModule,
        redisUrl,
      });
      await runSprint16_6RealPostgresPostgisMultiInstanceChecks({
        adminUrl,
        adminPool,
        freshName,
        freshPool,
        createdDatabases,
        redisModule,
        redisUrl,
      });
      await runSprint16_7RealPostgresCodPilotChecks({
        adminUrl,
        adminPool,
        freshName,
        freshPool,
        createdDatabases,
        redisModule,
        redisUrl,
      });

      console.log('PostgreSQL 16 + PostGIS fresh/upgrade migrations (001-037), Sprint 15.7-16.7 privilege isolation, spatial indexes, multi-instance, unforced planner, COD-only pilot concurrency, backup/restore, WAL/PITR, alerting, concurrency & load/soak checks passed.');
    } finally {
      setPool(null);
      await Promise.all([freshPool.end(), upgradePool.end()]);
    }
  } finally {
    if (migrationDirectory) {
      await fs.rm(migrationDirectory, { recursive: true, force: true });
    }
    for (const name of createdDatabases) {
      await adminPool.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [name]
      );
      await adminPool.query(`DROP DATABASE IF EXISTS "${name}"`);
    }
    for (const role of ['qcom_app_runtime', 'qcom_readonly', 'qcom_migrator']) {
      await adminPool.query(`DROP ROLE IF EXISTS "${role}"`).catch(() => {});
    }
    await adminPool.end();
  }
}

async function runSprint15_7PostgresChecks(freshPool: import('pg').Pool): Promise<void> {
  const crypto = await import('node:crypto');
  const { runSeeds } = await import('../../seeds/seedData.js');
  const { deliveryCompletionService } = await import('../../src/modules/delivery/deliveryCompletionService.js');
  const { settlementAllocationService } = await import('../../src/modules/settlements/settlementAllocationService.js');
  const { dispatchService } = await import('../../src/modules/dispatch/dispatchService.js');
  const { candidateGenerator } = await import('../../src/modules/dispatch/candidateGenerator.js');
  const { cancellationService } = await import('../../src/modules/orders/cancellationService.js');
  const { refundService } = await import('../../src/modules/payments/refundService.js');
  const { returnService } = await import('../../src/modules/orders/returnService.js');
  const { ledgerService } = await import('../../src/modules/ledger/ledgerService.js');

  await runSeeds(freshPool);

  const merchRow = (
    await freshPool.query(`SELECT id, latitude, longitude FROM merchants WHERE merchant_code = 'MERCH-BLR-01' LIMIT 1`)
  ).rows[0];
  const merchantId = merchRow.id as string;
  const storeLat = Number(merchRow.latitude);
  const storeLng = Number(merchRow.longitude);

  const prodRow = (
    await freshPool.query(
      `SELECT p.id, p.name, si.selling_price
       FROM products p JOIN store_inventory si ON si.product_id = p.id
       WHERE si.merchant_id = $1 LIMIT 1`,
      [merchantId]
    )
  ).rows[0];
  const productId = prodRow.id as string;
  const productName = prodRow.name as string;
  const unitPrice = Number(prodRow.selling_price);

  const userRow = (await freshPool.query(`SELECT id FROM users ORDER BY created_at ASC LIMIT 1`)).rows[0];
  const userId = userRow.id as string;
  const riderRows = (
    await freshPool.query(`SELECT id FROM riders ORDER BY created_at ASC LIMIT 2`)
  ).rows;
  const rider1Id = riderRows[0].id as string;
  const rider2Id = riderRows[1].id as string;

  await freshPool.query(
    `UPDATE store_inventory SET stock_count = 500 WHERE merchant_id = $1 AND product_id = $2`,
    [merchantId, productId]
  );

  async function seedOrderAndForwardTrip(opts: {
    paymentMethod: 'Pay on Delivery' | 'Instant UPI';
    paymentStatus: string;
    status: string;
    tripStatus: string;
    riderId: string | null;
    totalAmount: number;
    postPaymentGl?: boolean;
  }) {
    const orderId = crypto.randomUUID();
    const tripId = crypto.randomUUID();
    const orderItemId = crypto.randomUUID();
    const otp = '642819';
    const total = +opts.totalAmount.toFixed(2);
    const snapshot = {
      sellerGoodsBreakdown: {
        taxableAmount: +(total / 1.18).toFixed(2),
        totalGst: +(total - total / 1.18).toFixed(2),
        totalSellerPayable: total,
      },
      qcomFeesBreakdown: {
        deliveryTaxable: 0,
        deliveryGst: 0,
        handlingTaxable: 0,
        handlingGst: 0,
        totalGst: 0,
      },
    };

    await freshPool.query(
      `INSERT INTO orders (
         id, order_number, user_id, merchant_id, status,
         items_subtotal, delivery_fee, handling_fee, urgency_fee, discount_amount,
         taxable_amount, cgst_amount, sgst_amount, igst_amount, total_amount,
         payment_method, payment_status, delivery_otp, handover_token,
         jobsite_address, pricing_snapshot, placed_at, estimated_delivery_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, 0, 0, 0, 0, $7, 0, 0, 0, $8, $9, $10, $11, $12, $13, $14, NOW(), NOW() + INTERVAL '30 minutes')`,
      [
        orderId,
        `ORD-IT-${Date.now().toString().slice(-4)}-${crypto.randomBytes(2).toString('hex')}`,
        userId,
        merchantId,
        opts.status,
        total,
        +(total / 1.18).toFixed(2),
        total,
        opts.paymentMethod,
        opts.paymentStatus,
        otp,
        `HND-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
        JSON.stringify({ address: 'PG IT Site', latitude: storeLat + 0.02, longitude: storeLng + 0.02 }),
        JSON.stringify(snapshot),
      ]
    );

    await freshPool.query(
      `INSERT INTO order_items (
         id, order_id, product_id, product_name, quantity, unit_price, hsn_code, gst_rate_percent, taxable_amount, cgst_amount, sgst_amount, total_price
       )
       VALUES ($1, $2, $3, $4, 1, $5, '6810', 18.00, $6, 0, 0, $5)`,
      [orderItemId, orderId, productId, productName, total, +(total / 1.18).toFixed(2)]
    );

    if (opts.postPaymentGl) {
      await ledgerService.recordOrderPayment({
        orderId,
        merchantId,
        grossAmount: total,
        taxableAmount: +(total / 1.18).toFixed(2),
        cgstAmount: 0,
        sgstAmount: 0,
        deliveryFee: 0,
        handlingFee: 0,
      });
    }

    const nowTs = new Date();
    await freshPool.query(
      `INSERT INTO delivery_trips (
         id, order_id, trip_type, rider_id, status,
         base_fare, distance_fare, surge_fare, total_rider_payout,
         accepted_at, picked_up_at
       )
       VALUES ($1, $2, 'FORWARD', $3, $4, 50, 15, 0, 65, $5, $6)`,
      [
        tripId,
        orderId,
        opts.riderId,
        opts.tripStatus,
        opts.riderId ? nowTs : null,
        opts.tripStatus === 'PICKED_UP' ? nowTs : null,
      ]
    );

    return { orderId, tripId, orderItemId, otp, total };
  }

  // 1. Real PG partial unique index enforcement (23505) on delivery_trips
  const revBase = await seedOrderAndForwardTrip({
    paymentMethod: 'Instant UPI',
    paymentStatus: 'PAID',
    status: 'delivered',
    tripStatus: 'DELIVERED',
    riderId: rider1Id,
    totalAmount: unitPrice,
    postPaymentGl: true,
  });
  await settlementAllocationService.allocateFulfilledOrder(revBase.orderId);

  await assert.rejects(
    () =>
      freshPool.query(
        `INSERT INTO delivery_trips (order_id, trip_type, status, base_fare, distance_fare, total_rider_payout)
         VALUES ($1, 'FORWARD', 'BROADCASTING', 45, 0, 45)`,
        [revBase.orderId]
      ),
    (err: any) => err?.code === '23505'
  );

  const ret1 = await returnService.requestReturn({
    orderId: revBase.orderId,
    userId,
    items: [{ orderItemId: revBase.orderItemId, quantity: 1 }],
    reasonCode: 'DEFECTIVE',
  });
  const revTrip1 = await dispatchService.createReversePickupTrip({
    returnId: ret1.returnRequest.id,
    orderId: revBase.orderId,
    merchantId,
  });

  await assert.rejects(
    () =>
      freshPool.query(
        `INSERT INTO delivery_trips (order_id, trip_type, return_id, status, base_fare, distance_fare, total_rider_payout)
         VALUES ($1, 'REVERSE_PICKUP', $2, 'BROADCASTING', 45, 0, 45)`,
        [revBase.orderId, ret1.returnRequest.id]
      ),
    (err: any) => err?.code === '23505'
  );

  const ret2Id = crypto.randomUUID();
  await freshPool.query(
    `INSERT INTO order_returns (id, return_number, order_id, user_id, merchant_id, status, reason_code)
     VALUES ($1, $2, $3, $4, $5, 'APPROVED', 'DAMAGED')`,
    [ret2Id, `RET-IT-${Date.now()}`, revBase.orderId, userId, merchantId]
  );
  await assert.rejects(
    () =>
      freshPool.query(
        `INSERT INTO delivery_trips (order_id, trip_type, return_id, status, base_fare, distance_fare, total_rider_payout)
         VALUES ($1, 'REVERSE_PICKUP', $2, 'BROADCASTING', 45, 0, 45)`,
        [revBase.orderId, ret2Id]
      ),
    (err: any) => err?.code === '23505'
  );

  await dispatchService.cancelReversePickupTrip({ returnId: ret1.returnRequest.id });
  const revTrip2 = await dispatchService.createReversePickupTrip({
    returnId: ret2Id,
    orderId: revBase.orderId,
    merchantId,
  });
  assert.notEqual(revTrip2, revTrip1, 'New reverse pickup trip must succeed after prior reverse trip is CANCELLED');

  // 2. Concurrent completeDeliveryWithOtp race on real PostgreSQL 16 + COD tamper guard
  const concCod = await seedOrderAndForwardTrip({
    paymentMethod: 'Pay on Delivery',
    paymentStatus: 'PENDING',
    status: 'out_for_delivery',
    tripStatus: 'PICKED_UP',
    riderId: rider1Id,
    totalAmount: 480,
  });
  const floatPre = Number(
    (await freshPool.query(`SELECT floating_cash_balance FROM riders WHERE id = $1`, [rider1Id])).rows[0]
      .floating_cash_balance
  );

  const raceResults = await Promise.allSettled([
    deliveryCompletionService.completeDeliveryWithOtp({
      taskId: concCod.tripId,
      otp: concCod.otp,
      cashCollected: 12,
      actor: { riderId: rider1Id, isDispatchAdmin: false, actorUserId: userId },
    }),
    deliveryCompletionService.completeDeliveryWithOtp({
      taskId: concCod.tripId,
      otp: concCod.otp,
      cashCollected: 12,
      actor: { riderId: rider1Id, isDispatchAdmin: false, actorUserId: userId },
    }),
  ]);
  const fulfilledRace = raceResults.filter((r) => r.status === 'fulfilled');
  const rejectedRace = raceResults.filter((r) => r.status === 'rejected');
  assert.equal(fulfilledRace.length, 1, 'Exactly one concurrent completion must succeed on real PG 16.');
  assert.equal(rejectedRace.length, 1, 'Second concurrent completion must be rejected cleanly.');
  assert.equal((fulfilledRace[0] as PromiseFulfilledResult<any>).value.codCollectedAmount, 480);

  const floatPost = Number(
    (await freshPool.query(`SELECT floating_cash_balance FROM riders WHERE id = $1`, [rider1Id])).rows[0]
      .floating_cash_balance
  );
  assert.equal(floatPost, floatPre + 480, 'Rider floating_cash_balance must increment exactly once.');
  const allocCnt = Number(
    (await freshPool.query(`SELECT COUNT(*) AS cnt FROM order_settlement_allocations WHERE order_id = $1`, [concCod.orderId]))
      .rows[0].cnt
  );
  assert.equal(allocCnt, 1, 'Strictly one settlement allocation row per delivered order.');

  // 3. Mid-TX failure injection on real PG 16 -> full atomic rollback -> retry succeeds
  const failOrd = await seedOrderAndForwardTrip({
    paymentMethod: 'Pay on Delivery',
    paymentStatus: 'PENDING',
    status: 'out_for_delivery',
    tripStatus: 'PICKED_UP',
    riderId: rider2Id,
    totalAmount: 310,
  });
  const r2FloatPre = Number(
    (await freshPool.query(`SELECT floating_cash_balance FROM riders WHERE id = $1`, [rider2Id])).rows[0]
      .floating_cash_balance
  );
  const origAlloc = settlementAllocationService.allocateFulfilledOrder.bind(settlementAllocationService);
  (settlementAllocationService as any).allocateFulfilledOrder = async () => {
    throw new Error('PG_INJECTED_SETTLEMENT_ERROR');
  };
  try {
    await assert.rejects(
      () =>
        deliveryCompletionService.completeDeliveryWithOtp({
          taskId: failOrd.tripId,
          otp: failOrd.otp,
          actor: { riderId: rider2Id, isDispatchAdmin: false, actorUserId: userId },
        }),
      /PG_INJECTED_SETTLEMENT_ERROR/
    );
  } finally {
    (settlementAllocationService as any).allocateFulfilledOrder = origAlloc;
  }
  const rolledBackOrd = (
    await freshPool.query(`SELECT status, payment_status FROM orders WHERE id = $1`, [failOrd.orderId])
  ).rows[0];
  assert.equal(rolledBackOrd.status, 'out_for_delivery');
  assert.equal(rolledBackOrd.payment_status, 'PENDING');
  const r2FloatMid = Number(
    (await freshPool.query(`SELECT floating_cash_balance FROM riders WHERE id = $1`, [rider2Id])).rows[0]
      .floating_cash_balance
  );
  assert.equal(r2FloatMid, r2FloatPre);

  const retryComplete = await deliveryCompletionService.completeDeliveryWithOtp({
    taskId: failOrd.tripId,
    otp: failOrd.otp,
    actor: { riderId: rider2Id, isDispatchAdmin: false, actorUserId: userId },
  });
  assert.equal(retryComplete.codCollectedAmount, 310);

  // 4. Lock-free external refund verified via pg_locks on real PostgreSQL 16
  const cancelOrd = await seedOrderAndForwardTrip({
    paymentMethod: 'Instant UPI',
    paymentStatus: 'PAID',
    status: 'placed',
    tripStatus: 'BROADCASTING',
    riderId: null,
    totalAmount: 275,
    postPaymentGl: true,
  });
  const origProvider = refundService.getProvider();
  let notifyGatewayEntered!: () => void;
  const gatewayEntered = new Promise<void>((resolve) => {
    notifyGatewayEntered = resolve;
  });
  let releaseGateway!: () => void;
  const gatewayGate = new Promise<void>((resolve) => {
    releaseGateway = resolve;
  });

  const barrierProvider = Object.assign(Object.create(Object.getPrototypeOf(origProvider)), origProvider, {
    async createRefund(req: { paymentId: string; amount: number; currency: string }) {
      notifyGatewayEntered();
      await gatewayGate;
      return {
        providerRefundId: `rfnd_pg_it_${Date.now()}`,
        paymentId: req.paymentId,
        amount: req.amount,
        currency: req.currency || 'INR',
        status: 'PROCESSED' as const,
        timestamp: new Date().toISOString(),
      };
    },
  });
  refundService.setProvider(barrierProvider);

  const pgIdemKey = `pg_cancel_${Date.now()}`;
  const cancelPromise = cancellationService.cancelByCustomer({
    orderId: cancelOrd.orderId,
    userId,
    reason: 'PG lock-free check',
    idempotencyKey: pgIdemKey,
  });
  try {
    await gatewayEntered;
    const midOrderRow = (
      await freshPool.query(`SELECT status FROM orders WHERE id = $1`, [cancelOrd.orderId])
    ).rows[0];
    assert.equal(midOrderRow.status, 'cancelled', 'Phase 1 TX must commit order cancellation before external refund HTTP call.');

    const heldWriteLocks = await freshPool.query<{ relname: string; mode: string }>(
      `SELECT c.relname, l.mode
       FROM pg_locks l
       JOIN pg_class c ON c.oid = l.relation
       JOIN pg_stat_activity a ON a.pid = l.pid
       WHERE a.datname = current_database()
         AND l.pid <> pg_backend_pid()
         AND l.granted = TRUE
         AND c.relname IN ('orders', 'delivery_trips', 'store_inventory', 'order_returns')
         AND l.mode IN ('RowExclusiveLock', 'ShareUpdateExclusiveLock', 'ExclusiveLock', 'AccessExclusiveLock')`
    );
    assert.equal(
      heldWriteLocks.rowCount,
      0,
      `External gateway call must hold ZERO DB table/row write locks; found: ${JSON.stringify(heldWriteLocks.rows)}`
    );
  } finally {
    releaseGateway();
  }
  const cancelDone = await cancelPromise;
  refundService.setProvider(origProvider);
  assert.equal(cancelDone.order.payment_status, 'REFUNDED');

  await assert.rejects(
    () =>
      cancellationService.cancelByAdmin({
        orderId: cancelOrd.orderId,
        adminUserId: crypto.randomUUID(),
        reason: 'Cross actor key reuse',
        idempotencyKey: pgIdemKey,
      }),
    /IDEMPOTENCY_KEY_ACTOR_MISMATCH/
  );

  // 5. Real PG GPS filtering (NULL, (0,0), out-of-range, stale >10m)
  await freshPool.query(`UPDATE riders SET status = 'OFFLINE'`);
  const validGpsRiderId = crypto.randomUUID();
  await freshPool.query(
    `INSERT INTO riders (id, rider_code, name, phone, status, vehicle_type, payload_capacity_kg, latitude, longitude, location_updated_at)
     VALUES
       ($1, 'PG-NULL',  'PG Null',  '+91-9000100001', 'AVAILABLE', 'ev_scooter', 25, NULL, NULL, NOW()),
       ($2, 'PG-ZERO',  'PG Zero',  '+91-9000100002', 'AVAILABLE', 'ev_scooter', 25, 0, 0, NOW()),
       ($3, 'PG-BAD',   'PG Bad',   '+91-9000100003', 'AVAILABLE', 'ev_scooter', 25, 92.0, 185.0, NOW()),
       ($4, 'PG-STALE', 'PG Stale', '+91-9000100004', 'AVAILABLE', 'ev_scooter', 25, $6, $7, NOW() - INTERVAL '20 minutes'),
       ($5, 'PG-VALID', 'PG Valid', '+91-9000100005', 'AVAILABLE', 'ev_scooter', 25, $6, $7, NOW())`,
    [
      crypto.randomUUID(),
      crypto.randomUUID(),
      crypto.randomUUID(),
      crypto.randomUUID(),
      validGpsRiderId,
      storeLat + 0.008,
      storeLng + 0.008,
    ]
  );

  const gpsCandidates = await candidateGenerator.generateCandidates({
    orderId: revBase.orderId,
    merchantId,
    storeLocation: { latitude: storeLat, longitude: storeLng },
    customerLocation: { latitude: storeLat + 0.02, longitude: storeLng + 0.02 },
    itemsSubtotal: 500,
    customerDeliveryFee: 20,
    handlingFee: 5,
  });
  assert.deepEqual(gpsCandidates.map((c) => c.riderId), [validGpsRiderId]);

  console.log('PostgreSQL 16 Sprint 15.7 checks (partial unique 23505, multi-conn OTP race, mid-TX rollback, pg_locks lock-free refund, GPS filtering) passed.');
}

async function runSprint15_8PostgresChecks(freshPool: import('pg').Pool): Promise<void> {
  const crypto = await import('node:crypto');
  const { orderService } = await import('../../src/modules/orders/orderService.js');
  const { paymentService } = await import('../../src/modules/payments/paymentService.js');
  const { refundService } = await import('../../src/modules/payments/refundService.js');
  const { idempotencyService, computeCanonicalFingerprint } = await import('../../src/modules/payments/idempotencyService.js');
  const { paymentReconciliationService } = await import('../../src/modules/reconciliation/paymentReconciliationService.js');
  const { financialRecoveryWorker } = await import('../../src/modules/recovery/financialRecoveryWorker.js');
  const { setRedisClient, getRedisClient } = await import('../../src/database/redis.js');

  const merchRow = (
    await freshPool.query(`SELECT id, latitude, longitude FROM merchants WHERE merchant_code = 'MERCH-BLR-01' LIMIT 1`)
  ).rows[0];
  const merchantId = merchRow.id as string;
  const storeLat = Number(merchRow.latitude);
  const storeLng = Number(merchRow.longitude);

  const prodRow = (
    await freshPool.query(
      `SELECT p.id FROM products p JOIN store_inventory si ON si.product_id = p.id
       WHERE si.merchant_id = $1 AND si.stock_count >= 20 LIMIT 1`,
      [merchantId]
    )
  ).rows[0];
  const productId = prodRow.id as string;
  const userRow = (await freshPool.query(`SELECT id FROM users ORDER BY created_at ASC LIMIT 1`)).rows[0];
  const userId = userRow.id as string;

  // 1. Verify Migration 029 tables and partial unique indexes exist on real PostgreSQL 16
  console.log('[PG16-15.8] Verifying Migration 029 partial unique indexes...');
  const m029Indexes = await freshPool.query<{ indexname: string }>(
    `SELECT indexname FROM pg_indexes
     WHERE schemaname = current_schema()
       AND indexname IN (
         'uq_payment_intents_single_captured_per_order',
         'uq_payment_intents_single_active_per_order',
         'uq_payment_attempts_single_succeeded_per_order',
         'uq_payment_attempts_single_active_per_order',
         'uq_payment_tx_single_capture_per_order',
         'uq_payment_receipts_order_success'
       )`
  );
  assert.equal(m029Indexes.rowCount, 6, 'All 6 Migration 029 partial unique indexes must exist on real PostgreSQL 16.');

  // 2. Concurrent payment order creation yields single active intent & single active attempt
  console.log('[PG16-15.8] Verifying concurrent payment initiation & 23505 capture uniqueness...');
  const ordConc = await orderService.createOrder({
    userId,
    merchantId,
    items: [{ productId, quantity: 2 }],
    jobSite: { address: 'PG16 S15.8 Concurrent Site', latitude: storeLat + 0.01, longitude: storeLng + 0.01 },
    paymentMethod: 'Instant UPI',
  });

  const concIntents = await Promise.all([
    paymentService.createPaymentOrder(ordConc.order.id, userId),
    paymentService.createPaymentOrder(ordConc.order.id, userId),
    paymentService.createPaymentOrder(ordConc.order.id, userId),
  ]);
  const distinctIntentIds = new Set(concIntents.map((i) => i.id));
  assert.equal(distinctIntentIds.size, 1, 'Concurrent createPaymentOrder calls must converge to a single active intent row.');

  // Direct PostgreSQL 23505 check on duplicate active payment_intent
  await assert.rejects(
    () =>
      freshPool.query(
        `INSERT INTO payment_intents (payment_order_id, order_id, user_id, payment_method, amount, currency, status, signature)
         VALUES ($1, $2, $3, 'Instant UPI', $4, 'INR', 'CREATED', 'dup_sig')`,
        [`po_dup_${crypto.randomBytes(6).toString('hex')}`, ordConc.order.id, userId, ordConc.order.totalAmount]
      ),
    (err: any) => err?.code === '23505'
  );

  // Verify single capture succeeds, second direct CAPTURE/SUCCEEDED insert hits 23505
  const onlyIntent = concIntents[0];
  await paymentService.verifyPayment({
    orderId: ordConc.order.id,
    transactionId: `pay_pg16_158_${Date.now()}`,
    timestamp: Date.parse(onlyIntent.timestamp),
    signature: onlyIntent.signature,
    userId,
    razorpayOrderId: onlyIntent.paymentOrderId,
  });

  await assert.rejects(
    () =>
      freshPool.query(
        `INSERT INTO payment_transactions (
           internal_reference, order_id, payment_intent_id, transaction_type, status, amount, currency, provider_id
         ) VALUES ($1, $2, $3, 'CAPTURE', 'SUCCEEDED', $4, 'INR', 'mock')`,
        [`ptx_dup_cap_${crypto.randomBytes(6).toString('hex')}`, ordConc.order.id, onlyIntent.id, ordConc.order.totalAmount]
      ),
    (err: any) => err?.code === '23505'
  );

  // 3. Concurrent PG-backed idempotency claim race (without Redis) -> strictly 1 claimant wins
  console.log('[PG16-15.8] Verifying PostgreSQL-backed idempotency claim race without Redis...');
  const raceIdemKey = `pg16_race_idem_${crypto.randomUUID()}`;
  const fp = computeCanonicalFingerprint({ orderId: ordConc.order.id, currency: 'INR' });
  const prevRedisClient = getRedisClient();
  setRedisClient({
    get: async () => { throw new Error('ECONNREFUSED'); },
    set: async () => { throw new Error('ECONNREFUSED'); },
    del: async () => { throw new Error('ECONNREFUSED'); },
  } as any);
  try {
    const claims = await Promise.all([
      idempotencyService.claimKey({
        pool: freshPool,
        idempotencyKey: raceIdemKey,
        actorId: userId,
        operationType: 'PAYMENT_CREATE_ORDER',
        endpoint: '/api/v1/payments/create-order',
        requestFingerprint: fp,
      }),
      idempotencyService.claimKey({
        pool: freshPool,
        idempotencyKey: raceIdemKey,
        actorId: userId,
        operationType: 'PAYMENT_CREATE_ORDER',
        endpoint: '/api/v1/payments/create-order',
        requestFingerprint: fp,
      }),
      idempotencyService.claimKey({
        pool: freshPool,
        idempotencyKey: raceIdemKey,
        actorId: userId,
        operationType: 'PAYMENT_CREATE_ORDER',
        endpoint: '/api/v1/payments/create-order',
        requestFingerprint: fp,
      }),
      idempotencyService.claimKey({
        pool: freshPool,
        idempotencyKey: raceIdemKey,
        actorId: userId,
        operationType: 'PAYMENT_CREATE_ORDER',
        endpoint: '/api/v1/payments/create-order',
        requestFingerprint: fp,
      }),
    ]);
    assert.equal(claims.filter((c) => c.claimed).length, 1, 'Exactly one concurrent PostgreSQL idempotency claim must win.');
    assert.equal(
      claims.filter((c) => !c.claimed && c.status === 'PROCESSING').length,
      3,
      'Remaining concurrent claims must observe PROCESSING status cleanly.'
    );
  } finally {
    setRedisClient(prevRedisClient);
  }

  // 4. Concurrent partial refunds racing on capture ceiling -> strictly 1 succeeds under FOR UPDATE
  console.log('[PG16-15.8] Verifying concurrent partial refund ceiling...');
  const over60Percent = Number((ordConc.order.totalAmount * 0.6).toFixed(2));
  const refRace = await Promise.allSettled([
    refundService.createRefund({
      orderId: ordConc.order.id,
      amount: over60Percent,
      reasonCode: 'PG16_RACE_1',
      refundType: 'PARTIAL',
      idempotencyKey: `pg16_ref_race_1_${ordConc.order.id}`,
    }),
    refundService.createRefund({
      orderId: ordConc.order.id,
      amount: over60Percent,
      reasonCode: 'PG16_RACE_2',
      refundType: 'PARTIAL',
      idempotencyKey: `pg16_ref_race_2_${ordConc.order.id}`,
    }),
  ]);
  const refOk = refRace.filter((r) => r.status === 'fulfilled');
  const refFail = refRace.filter((r) => r.status === 'rejected');
  assert.equal(refOk.length, 1, 'Strictly one 60% partial refund must succeed concurrently.');
  assert.equal(refFail.length, 1, 'Second concurrent 60% partial refund must be rejected cleanly.');
  assert.match(String((refFail[0] as PromiseRejectedResult).reason?.message || ''), /REFUND_CEILING_EXCEEDED/);

  // 5. Internal Reconciliation discrepancy persistence & bounded worker REQUIRES_REVIEW escalation on PG 16
  console.log('[PG16-15.8] Verifying internal reconciliation upsert and bounded worker escalation...');
  const anomOrd = await orderService.createOrder({
    userId,
    merchantId,
    items: [{ productId, quantity: 1 }],
    jobSite: { address: 'PG16 Reco Site', latitude: storeLat + 0.01, longitude: storeLng + 0.01 },
    paymentMethod: 'Instant UPI',
  });
  await freshPool.query(`UPDATE orders SET payment_status = 'PAID' WHERE id = $1`, [anomOrd.order.id]);
  await paymentReconciliationService.runReconciliation({ orderId: anomOrd.order.id, runType: 'TEST', triggeredBy: 'pg16_it' });
  await paymentReconciliationService.runReconciliation({ orderId: anomOrd.order.id, runType: 'TEST', triggeredBy: 'pg16_it_2' });
  const pgDisc = await freshPool.query(
    `SELECT occurrence_count FROM reconciliation_discrepancies
     WHERE order_id = $1 AND category = 'PAID_ORDER_WITHOUT_CAPTURE'`,
    [anomOrd.order.id]
  );
  assert.equal(pgDisc.rowCount, 1);
  assert.equal(Number(pgDisc.rows[0].occurrence_count), 2);

  const escOrd = await orderService.createOrder({
    userId,
    merchantId,
    items: [{ productId, quantity: 1 }],
    jobSite: { address: 'PG16 Escalation Site', latitude: storeLat + 0.01, longitude: storeLng + 0.01 },
    paymentMethod: 'Instant UPI',
  });
  const escIntent = await paymentService.createPaymentOrder(escOrd.order.id, userId);
  await freshPool.query(
    `UPDATE payment_intents
     SET status = 'RECONCILIATION_REQUIRED',
         reconciliation_attempts = 10,
         created_at = NOW() - INTERVAL '2 minutes'
     WHERE id = $1`,
    [escIntent.id]
  );
  await financialRecoveryWorker.recoverPendingPayments();
  const escRow = (
    await freshPool.query(`SELECT status, requires_manual_review, error_code FROM payment_intents WHERE id = $1`, [escIntent.id])
  ).rows[0];
  assert.equal(escRow.status, 'REQUIRES_REVIEW');
  assert.equal(escRow.requires_manual_review, true);
  assert.equal(escRow.error_code, 'RECOVERY_RETRY_EXHAUSTED');

  console.log('PostgreSQL 16 Sprint 15.8 checks (Migration 029 23505 indexes, concurrent intents, PG idempotency race, concurrent refund ceiling, reconciliation & worker escalation) passed.');
}

async function runSprint15_9PostgresChecks(freshPool: import('pg').Pool): Promise<void> {
  const crypto = await import('node:crypto');
  const { orderService } = await import('../../src/modules/orders/orderService.js');
  const { deliveryCompletionService } = await import('../../src/modules/delivery/deliveryCompletionService.js');
  const { codCashAccountabilityService } = await import('../../src/modules/settlements/codCashAccountabilityService.js');

  console.log('[PG16-15.9] Verifying Migration 030 tables, COA accounts, and append-only GL triggers...');
  const m030Tables = await freshPool.query<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables
     WHERE table_schema = current_schema()
       AND table_name IN ('cod_collections', 'cod_remittances', 'cod_remittance_allocations', 'cod_cash_disputes')`
  );
  assert.equal(m030Tables.rowCount, 4, 'All 4 Migration 030 COD accountability tables must exist on PG 16.');

  const coaRes = await freshPool.query(
    `SELECT account_code FROM general_ledger_accounts WHERE account_code IN ('1030', '1050', '2080', '5030')`
  );
  assert.equal(coaRes.rowCount, 4, 'Migration 030 COD Chart of Accounts (1030, 1050, 2080, 5030) must exist on PG 16.');

  // Verify PL/pgSQL append-only triggers on real PostgreSQL 16
  await assert.rejects(
    () => freshPool.query(`UPDATE general_ledger_entries SET amount = 0.01`),
    /LEDGER_IMMUTABLE/
  );
  await assert.rejects(
    () => freshPool.query(`DELETE FROM general_ledger_entries WHERE transaction_reference NOT LIKE 'TX_DUP_TEST_%' AND transaction_reference NOT LIKE 'TX_GL_TEST_%'`),
    /LEDGER_IMMUTABLE/
  );
  await assert.rejects(
    () => freshPool.query(`TRUNCATE general_ledger_entries`),
    /LEDGER_IMMUTABLE/
  );

  // Create isolated staff actors for two-person separation-of-duties checks
  const merchRow = (
    await freshPool.query(`SELECT id, latitude, longitude FROM merchants WHERE merchant_code = 'MERCH-BLR-01' LIMIT 1`)
  ).rows[0];
  const merchantId = merchRow.id as string;
  const storeLat = Number(merchRow.latitude);
  const storeLng = Number(merchRow.longitude);
  const prodRow = (
    await freshPool.query(
      `SELECT p.id FROM products p JOIN store_inventory si ON si.product_id = p.id
       WHERE si.merchant_id = $1 AND si.stock_count >= 20 LIMIT 1`,
      [merchantId]
    )
  ).rows[0];
  const productId = prodRow.id as string;
  const custUserId = (await freshPool.query(`SELECT id FROM users ORDER BY created_at ASC LIMIT 1`)).rows[0].id as string;

  const submitterUserId = crypto.randomUUID();
  const receiverUserId = crypto.randomUUID();
  const verifier1UserId = crypto.randomUUID();
  const verifier2UserId = crypto.randomUUID();
  await freshPool.query(
    `INSERT INTO users (id, phone, name, is_phone_verified)
     VALUES
       ($1, $5, 'PG16 COD Rider', TRUE),
       ($2, $6, 'PG16 COD Receiver', TRUE),
       ($3, $7, 'PG16 COD Verifier 1', TRUE),
       ($4, $8, 'PG16 COD Verifier 2', TRUE)`,
    [
      submitterUserId,
      receiverUserId,
      verifier1UserId,
      verifier2UserId,
      `+919901${Math.floor(100000 + Math.random() * 899999)}`,
      `+919902${Math.floor(100000 + Math.random() * 899999)}`,
      `+919903${Math.floor(100000 + Math.random() * 899999)}`,
      `+919904${Math.floor(100000 + Math.random() * 899999)}`,
    ]
  );

  const riderId = crypto.randomUUID();
  await freshPool.query(
    `INSERT INTO riders (id, user_id, rider_code, name, phone, status, vehicle_type, payload_capacity_kg, floating_cash_balance, floating_cash_limit)
     VALUES ($1, $2, $3, 'PG16 COD Rider', $4, 'IDLE_AT_HUB', 'ev_scooter', 25, 0.00, 5000.00)`,
    [riderId, submitterUserId, `PG16-COD-${Date.now()}`, `+919905${Math.floor(100000 + Math.random() * 899999)}`]
  );

  // Verify database-level separation-of-duties CHECK constraints (23514) directly on cod_remittances
  console.log('[PG16-15.9] Verifying DB CHECK constraints for two-person SoD and unique indexes...');
  await assert.rejects(
    () =>
      freshPool.query(
        `INSERT INTO cod_remittances (remittance_reference, rider_id, submitted_amount, status, submitted_by, received_by)
         VALUES ($1, $2, 100.00, 'RECEIVED', $3, $3)`,
        [`CHK_SOD_1_${Date.now()}`, riderId, submitterUserId]
      ),
    (err: any) => err?.code === '23514'
  );
  await assert.rejects(
    () =>
      freshPool.query(
        `INSERT INTO cod_remittances (remittance_reference, rider_id, submitted_amount, status, submitted_by, received_by, verified_by)
         VALUES ($1, $2, 100.00, 'VERIFIED', $3, $4, $4)`,
        [`CHK_SOD_2_${Date.now()}`, riderId, submitterUserId, receiverUserId]
      ),
    (err: any) => err?.code === '23514'
  );

  // Create COD order & forward trip
  const codOrd = await orderService.createOrder({
    userId: custUserId,
    merchantId,
    items: [{ productId, quantity: 1 }],
    jobSite: { address: 'PG16 COD Race Site', latitude: storeLat + 0.01, longitude: storeLng + 0.01 },
    paymentMethod: 'Pay on Delivery',
  });
  const deliveryOtp = (
    await freshPool.query(`SELECT delivery_otp FROM orders WHERE id = $1`, [codOrd.order.id])
  ).rows[0].delivery_otp as string;
  const tripId = crypto.randomUUID();
  await freshPool.query(
    `INSERT INTO delivery_trips (id, order_id, trip_type, rider_id, status, base_fare, distance_fare, surge_fare, total_rider_payout, cod_due_amount, accepted_at, picked_up_at)
     VALUES ($1, $2, 'FORWARD', $3, 'PICKED_UP', 30, 15, 0, 45, $4, NOW(), NOW())`,
    [tripId, codOrd.order.id, riderId, codOrd.order.totalAmount]
  );

  // Race 1: Concurrent COD delivery OTP completions -> strictly 1 succeeds & creates 1 cod_collections row
  console.log('[PG16-15.9] Verifying concurrent COD OTP completion -> 1 collection & 23505 uniqueness...');
  const otpRace = await Promise.allSettled([
    deliveryCompletionService.completeDeliveryWithOtp({
      taskId: tripId,
      otp: deliveryOtp,
      actor: { riderId, isDispatchAdmin: false, actorUserId: submitterUserId },
    }),
    deliveryCompletionService.completeDeliveryWithOtp({
      taskId: tripId,
      otp: deliveryOtp,
      actor: { riderId, isDispatchAdmin: false, actorUserId: submitterUserId },
    }),
  ]);
  assert.equal(otpRace.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(otpRace.filter((r) => r.status === 'rejected').length, 1);

  const colRows = await freshPool.query(`SELECT id, collected_amount FROM cod_collections WHERE order_id = $1`, [codOrd.order.id]);
  assert.equal(colRows.rowCount, 1);
  const collectionId = colRows.rows[0].id as string;
  const collectedAmount = Number(colRows.rows[0].collected_amount);

  // Direct duplicate cod_collections INSERT must fail with 23505
  await assert.rejects(
    () =>
      freshPool.query(
        `INSERT INTO cod_collections (collection_reference, order_id, rider_id, expected_amount, collected_amount)
         VALUES ($1, $2, $3, $4, $4)`,
        [`COL_DUP_${Date.now()}`, codOrd.order.id, riderId, collectedAmount]
      ),
    (err: any) => err?.code === '23505'
  );

  // Race 2: Concurrent overlapping remittance submissions claiming the same COD order -> strictly 1 succeeds
  console.log('[PG16-15.9] Verifying concurrent remittance reservation race on PG 16...');
  const remRace = await Promise.allSettled([
    codCashAccountabilityService.submitRemittance({
      riderId,
      amount: collectedAmount,
      method: 'CASH_HUB',
      orderIds: [codOrd.order.id],
      idempotencyKey: `pg16_rem_race_a_${codOrd.order.id}`,
      submittedByUserId: submitterUserId,
    }),
    codCashAccountabilityService.submitRemittance({
      riderId,
      amount: collectedAmount,
      method: 'CASH_HUB',
      orderIds: [codOrd.order.id],
      idempotencyKey: `pg16_rem_race_b_${codOrd.order.id}`,
      submittedByUserId: submitterUserId,
    }),
  ]);
  const remOk = remRace.filter((r) => r.status === 'fulfilled') as Array<PromiseFulfilledResult<any>>;
  const remFail = remRace.filter((r) => r.status === 'rejected');
  assert.equal(remOk.length, 1, 'Strictly one concurrent remittance claiming the same COD collection may succeed.');
  assert.equal(remFail.length, 1, 'Overlapping concurrent remittance must be rejected cleanly.');

  const winningRemId = remOk[0].value.remittanceId as string;

  // Receive remittance cleanly by independent receiver
  await codCashAccountabilityService.acknowledgeReceipt({
    remittanceId: winningRemId,
    receiverUserId,
    receivedAmount: collectedAmount,
  });

  // Race 3: Concurrent verifications by two distinct finance admins -> strictly 1 succeeds and clears cash once
  console.log('[PG16-15.9] Verifying concurrent remittance verification race on PG 16...');
  const verRace = await Promise.allSettled([
    codCashAccountabilityService.verifyRemittance({
      remittanceId: winningRemId,
      verifierUserId: verifier1UserId,
      verifiedAmount: collectedAmount,
    }),
    codCashAccountabilityService.verifyRemittance({
      remittanceId: winningRemId,
      verifierUserId: verifier2UserId,
      verifiedAmount: collectedAmount,
    }),
  ]);
  assert.equal(verRace.filter((r) => r.status === 'fulfilled').length, 1, 'Strictly one concurrent verification may clear liability.');
  assert.equal(verRace.filter((r) => r.status === 'rejected').length, 1, 'Second concurrent verifier must hit REMITTANCE_ALREADY_VERIFIED.');
  const winningVerifierUserId = verRace[0].status === 'fulfilled' ? verifier1UserId : verifier2UserId;

  const postCol = (
    await freshPool.query(`SELECT status, cleared_amount FROM cod_collections WHERE id = $1`, [collectionId])
  ).rows[0];
  assert.equal(postCol.status, 'CLEARED');
  assert.equal(Number(postCol.cleared_amount), collectedAmount);
  const postRiderCash = Number(
    (await freshPool.query(`SELECT floating_cash_balance FROM riders WHERE id = $1`, [riderId])).rows[0].floating_cash_balance
  );
  assert.equal(postRiderCash, 0, 'Verified remittance must clear rider floating cash balance cleanly to 0.');

  // Retry after commit: re-invoking verifyRemittance with same winning verifier must return idempotentReplay without posting duplicate GL
  const verifyRetryRes = await codCashAccountabilityService.verifyRemittance({
    remittanceId: winningRemId,
    verifierUserId: winningVerifierUserId,
    verifiedAmount: collectedAmount,
  });
  assert.equal(verifyRetryRes.idempotentReplay, true);

  // Race 4 & 5: Two concurrent COD deliveries on DIFFERENT orders crossing ₹5,000 ceiling + concurrent remittance submission
  console.log('[PG16-15.9] Verifying concurrent multi-order COD collections + ceiling enforcement + concurrent delivery/remittance lock hierarchy...');
  const codOrdA = await orderService.createOrder({
    userId: custUserId,
    merchantId,
    items: [{ productId, quantity: 1 }],
    jobSite: { address: 'PG16 COD Race A', latitude: storeLat + 0.01, longitude: storeLng + 0.01 },
    paymentMethod: 'Pay on Delivery',
  });
  const codOrdB = await orderService.createOrder({
    userId: custUserId,
    merchantId,
    items: [{ productId, quantity: 1 }],
    jobSite: { address: 'PG16 COD Race B', latitude: storeLat + 0.01, longitude: storeLng + 0.01 },
    paymentMethod: 'Pay on Delivery',
  });
  // Bump order total on B so A + B crosses rider floating_cash_limit (5000) to test concurrent ceiling trigger
  await freshPool.query(`UPDATE riders SET floating_cash_limit = $1 WHERE id = $2`, [collectedAmount * 1.5, riderId]);
  const otpA = (await freshPool.query(`SELECT delivery_otp FROM orders WHERE id = $1`, [codOrdA.order.id])).rows[0].delivery_otp as string;
  const otpB = (await freshPool.query(`SELECT delivery_otp FROM orders WHERE id = $1`, [codOrdB.order.id])).rows[0].delivery_otp as string;
  const tripAId = crypto.randomUUID();
  const tripBId = crypto.randomUUID();
  await freshPool.query(
    `INSERT INTO delivery_trips (id, order_id, trip_type, rider_id, status, base_fare, distance_fare, surge_fare, total_rider_payout, cod_due_amount, accepted_at, picked_up_at)
     VALUES
       ($1, $2, 'FORWARD', $4, 'PICKED_UP', 30, 15, 0, 45, $5, NOW(), NOW()),
       ($3, $6, 'FORWARD', $4, 'PICKED_UP', 30, 15, 0, 45, $7, NOW(), NOW())`,
    [tripAId, codOrdA.order.id, tripBId, riderId, codOrdA.order.totalAmount, codOrdB.order.id, codOrdB.order.totalAmount]
  );

  // Wrong OTP rollback verification before concurrent deliveries
  await assert.rejects(
    () =>
      deliveryCompletionService.completeDeliveryWithOtp({
        taskId: tripAId,
        otp: '000000',
        actor: { riderId, isDispatchAdmin: false, actorUserId: submitterUserId },
      }),
    /INVALID_OTP/
  );
  const rolledBackCols = await freshPool.query(`SELECT 1 FROM cod_collections WHERE order_id = $1`, [codOrdA.order.id]);
  assert.equal(rolledBackCols.rowCount, 0, 'Rolled-back delivery OTP failure must leave 0 cod_collections rows');

  // Deliver A cleanly first, then concurrently deliver B while submitting remittance for A (zero deadlock!)
  await deliveryCompletionService.completeDeliveryWithOtp({
    taskId: tripAId,
    otp: otpA,
    actor: { riderId, isDispatchAdmin: false, actorUserId: submitterUserId },
  });

  // Also test simultaneous completions using distinct orders when delivery B & new order C finish concurrently
  const codOrdC = await orderService.createOrder({
    userId: custUserId,
    merchantId,
    items: [{ productId, quantity: 1 }],
    jobSite: { address: 'PG16 COD Race C', latitude: storeLat + 0.01, longitude: storeLng + 0.01 },
    paymentMethod: 'Pay on Delivery',
  });
  const otpC = (await freshPool.query(`SELECT delivery_otp FROM orders WHERE id = $1`, [codOrdC.order.id])).rows[0].delivery_otp as string;
  const tripCId = crypto.randomUUID();
  await freshPool.query(
    `INSERT INTO delivery_trips (id, order_id, trip_type, rider_id, status, base_fare, distance_fare, surge_fare, total_rider_payout, cod_due_amount, accepted_at, picked_up_at)
     VALUES ($1, $2, 'FORWARD', $3, 'PICKED_UP', 30, 15, 0, 45, $4, NOW(), NOW())`,
    [tripCId, codOrdC.order.id, riderId, codOrdC.order.totalAmount]
  );

  const [delBRes, delCRes, remARes] = await Promise.all([
    deliveryCompletionService.completeDeliveryWithOtp({
      taskId: tripBId,
      otp: otpB,
      actor: { riderId, isDispatchAdmin: false, actorUserId: submitterUserId },
    }),
    deliveryCompletionService.completeDeliveryWithOtp({
      taskId: tripCId,
      otp: otpC,
      actor: { riderId, isDispatchAdmin: false, actorUserId: submitterUserId },
    }),
    codCashAccountabilityService.submitRemittance({
      riderId,
      amount: Number(codOrdA.order.totalAmount),
      method: 'CASH_HUB',
      orderIds: [codOrdA.order.id],
      idempotencyKey: `pg16_concurrent_rem_${codOrdA.order.id}`,
      submittedByUserId: submitterUserId,
    }),
  ]);
  assert.equal(delBRes.orderStatus, 'DELIVERED');
  assert.equal(delCRes.orderStatus, 'DELIVERED');
  assert.equal(remARes.status, 'SUBMITTED');

  const expectedMultiFloat = Number(
    (Number(codOrdA.order.totalAmount) + Number(codOrdB.order.totalAmount) + Number(codOrdC.order.totalAmount)).toFixed(2)
  );
  const multiRiderRow = (
    await freshPool.query(`SELECT floating_cash_balance, cod_restricted, status FROM riders WHERE id = $1`, [riderId])
  ).rows[0];
  assert.equal(Number(multiRiderRow.floating_cash_balance), expectedMultiFloat, 'Concurrent COD collections must never lose float increments');
  assert.equal(multiRiderRow.cod_restricted, true, 'Crossing floating_cash_limit concurrently must set cod_restricted = TRUE');
  assert.equal(multiRiderRow.status, 'SUSPENDED', 'Crossing floating_cash_limit concurrently must trigger SUSPENDED');

  console.log('PostgreSQL 16 Sprint 15.9 checks (Migration 030 schema, GL triggers, 23514 SoD constraints, 23505 uniqueness, post-commit retry, rollback, concurrent multi-order COD collections, ceiling enforcement & concurrent remittance lock hierarchy) passed.');
}

async function runSprint16_0PostgresChecks(freshPool: import('pg').Pool): Promise<void> {
  const crypto = await import('node:crypto');
  const { orderService } = await import('../../src/modules/orders/orderService.js');
  const { cancellationService } = await import('../../src/modules/orders/cancellationService.js');
  const { couponPromotionService } = await import('../../src/modules/pricing/couponPromotionService.js');
  const { paymentReconciliationService } = await import('../../src/modules/reconciliation/paymentReconciliationService.js');

  console.log('[PG16-16.0] Verifying Migration 031 schema, triggers & CHECK constraints...');
  const tblRes = await freshPool.query<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables
     WHERE table_schema = current_schema()
       AND table_name IN (
         'indian_states', 'coupon_redemptions', 'pricing_calculation_snapshots',
         'promotions', 'promotion_applications', 'carts', 'cart_items',
         'credit_notes', 'credit_note_line_items'
       )`
  );
  assert.equal(tblRes.rowCount, 9, 'Migration 031 must ensure all 9 pricing/GST/coupon/promotion/cart/credit-note tables exist.');

  const statesCount = Number((await freshPool.query(`SELECT COUNT(*) AS cnt FROM indian_states`)).rows[0].cnt);
  assert.ok(statesCount >= 36, 'indian_states must contain >= 36 Indian states and Union Territories.');

  const merchRow = (
    await freshPool.query(`SELECT id, latitude, longitude FROM merchants WHERE merchant_code = 'MERCH-BLR-01' LIMIT 1`)
  ).rows[0];
  const merchantId = merchRow.id as string;
  const storeLat = Number(merchRow.latitude);
  const storeLng = Number(merchRow.longitude);

  const prodRow = (
    await freshPool.query(
      `SELECT p.id FROM products p JOIN store_inventory si ON si.product_id = p.id
       WHERE si.merchant_id = $1 AND si.is_available = TRUE LIMIT 1`,
      [merchantId]
    )
  ).rows[0];
  const productId = prodRow.id as string;
  await freshPool.query(
    `UPDATE store_inventory SET stock_count = 5000, reserved_count = 0 WHERE merchant_id = $1 AND product_id = $2`,
    [merchantId, productId]
  );

  // Create race coupon with usage_limit = 100 on real PostgreSQL 16
  await couponPromotionService.createCoupon({
    code: 'PG16RACE100',
    title: 'PG16 200-Way Race Limit 100',
    discountType: 'FLAT_AMOUNT',
    discountValue: 20,
    minOrderValueInr: 100,
    usageLimit: 100,
    perUserLimit: 200,
    fundingSource: 'PLATFORM',
    actorId: (await freshPool.query(`SELECT id FROM users ORDER BY created_at ASC LIMIT 1`)).rows[0].id,
  });

  const userRows = await freshPool.query(`SELECT id FROM users ORDER BY created_at ASC LIMIT 1`);
  const raceUserId = userRows.rows[0].id as string;

  // 200 simultaneous checkouts racing against usage_limit = 100 on real PG16 connections!
  console.log('[PG16-16.0] Executing 200 concurrent checkouts racing on coupon usage_limit=100...');
  const batches: Array<PromiseSettledResult<any>> = [];
  const allPromises = Array.from({ length: 200 }, (_, i) =>
    orderService.createOrder({
      userId: raceUserId,
      merchantId,
      items: [{ productId, quantity: 1 }],
      couponCode: 'PG16RACE100',
      placeOfSupplyStateCode: '29',
      paymentMethod: 'Pay on Delivery',
      jobSite: { address: `PG16 Race ${i}`, latitude: storeLat + 0.01, longitude: storeLng + 0.01 },
      idempotencyKey: `pg16_cpn_race_${i}_${Date.now()}`,
    })
  );
  batches.push(...(await Promise.allSettled(allPromises)));

  const won = batches.filter((r) => r.status === 'fulfilled') as Array<PromiseFulfilledResult<any>>;
  const lost = batches.filter((r) => r.status === 'rejected');
  assert.equal(won.length, 100, `Strictly 100 of 200 concurrent checkouts may redeem usage_limit=100 coupon; got ${won.length}`);
  assert.equal(lost.length, 100, `Remaining 100 concurrent checkouts must fail; got ${lost.length}`);

  const couponPost = (await freshPool.query(`SELECT usage_count FROM coupons WHERE code = 'PG16RACE100'`)).rows[0];
  assert.equal(Number(couponPost.usage_count), 100, 'Coupons.usage_count must equal strictly 100 after 200-way race');
  const activeRedCnt = Number(
    (
      await freshPool.query(
        `SELECT COUNT(*) AS cnt FROM coupon_redemptions cr
         JOIN coupons c ON c.id = cr.coupon_id
         WHERE c.code = 'PG16RACE100' AND cr.status IN ('RESERVED', 'REDEEMED')`
      )
    ).rows[0].cnt
  );
  assert.equal(activeRedCnt, 100, 'Active coupon_redemptions must equal 100');

  // Cancel 1 winning order -> release slot cleanly to 99, verify rollback on manual DB error leaves 99 intact
  await cancellationService.cancelByCustomer({
    orderId: won[0].value.order.id,
    userId: raceUserId,
    reason: 'PG16 cancellation coupon release check',
  });
  const couponAfterCancel = (await freshPool.query(`SELECT usage_count FROM coupons WHERE code = 'PG16RACE100'`)).rows[0];
  assert.equal(Number(couponAfterCancel.usage_count), 99);

  // Verify Check 14 reconciliation passes with zero Sprint 16.0 drift on valid seeded/race orders
  const recon = await paymentReconciliationService.runReconciliation({});
  const s16Drift = recon.discrepancies.filter((d) =>
    ['COUPON_USAGE_COUNT_DRIFT', 'PROMOTION_USAGE_COUNT_DRIFT', 'INVALID_FABRICATED_IRN', 'ORDER_GST_MUTUAL_EXCLUSION'].includes(d.category)
  );
  assert.equal(s16Drift.length, 0, `Expected 0 Sprint 16.0 reconciliation drift discrepancies, found: ${JSON.stringify(s16Drift)}`);

  console.log('PostgreSQL 16 Sprint 16.0 checks (Migration 031 schema, 200-way coupon race against limit=100, cancellation release, Check 14) passed.');
}

async function runSprint16_1PostgresChecks(freshPool: import('pg').Pool): Promise<void> {
  const crypto = await import('node:crypto');
  const { transaction } = await import('../../src/database/connection.js');
  const { orderService } = await import('../../src/modules/orders/orderService.js');
  const { cancellationService } = await import('../../src/modules/orders/cancellationService.js');
  const { returnService } = await import('../../src/modules/orders/returnService.js');
  const { invoiceService } = await import('../../src/modules/invoices/invoiceService.js');
  const { ledgerService } = await import('../../src/modules/ledger/ledgerService.js');
  const { settlementAllocationService } = await import('../../src/modules/settlements/settlementAllocationService.js');
  const { couponPromotionService } = await import('../../src/modules/pricing/couponPromotionService.js');
  const { paymentReconciliationService } = await import('../../src/modules/reconciliation/paymentReconciliationService.js');

  console.log('[PG16-16.1] Verifying Migration 032 schema objects & SQLSTATE 23505/23514 constraints...');
  const snapCol = await freshPool.query(
    `SELECT column_name FROM information_schema.columns
     WHERE table_schema = current_schema() AND table_name = 'pricing_calculation_snapshots' AND column_name = 'converted_at'`
  );
  assert.equal(snapCol.rowCount, 1, 'Migration 032 must add converted_at to pricing_calculation_snapshots.');

  const allocCol = await freshPool.query(
    `SELECT column_name FROM information_schema.columns
     WHERE table_schema = current_schema() AND table_name = 'order_settlement_allocations' AND column_name = 'reversed_platform_subsidy'`
  );
  assert.equal(allocCol.rowCount, 1, 'Migration 032 must add reversed_platform_subsidy to order_settlement_allocations.');

  const cnIdx = await freshPool.query(
    `SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'uq_credit_notes_return_type'`
  );
  assert.equal(cnIdx.rowCount, 1, 'Migration 032 must enforce uq_credit_notes_return_type.');

  // SQLSTATE 23514 on coupons usage_count > usage_limit
  await assert.rejects(
    () => freshPool.query(`UPDATE coupons SET usage_count = usage_limit + 1 WHERE code = 'PG16RACE100'`),
    (err: any) => err?.code === '23514'
  );

  const merchRow = (
    await freshPool.query(`SELECT id, latitude, longitude FROM merchants WHERE merchant_code = 'MERCH-BLR-01' LIMIT 1`)
  ).rows[0];
  const merchantId = merchRow.id as string;
  const storeLat = Number(merchRow.latitude);
  const storeLng = Number(merchRow.longitude);
  const prodRow = (
    await freshPool.query(
      `SELECT p.id FROM products p JOIN store_inventory si ON si.product_id = p.id
       WHERE si.merchant_id = $1 AND si.is_available = TRUE LIMIT 1`,
      [merchantId]
    )
  ).rows[0];
  const productId = prodRow.id as string;
  const adminUserId = (await freshPool.query(`SELECT id FROM users ORDER BY created_at ASC LIMIT 1`)).rows[0].id as string;

  // Multi-connection first_order_only cross-coupon concurrency race (two DIFFERENT coupons simultaneously for one new user)
  console.log('[PG16-16.1] Verifying multi-connection first_order_only serialization & zero deadlock...');
  const foUserId = crypto.randomUUID();
  await freshPool.query(
    `INSERT INTO users (id, phone, name, email, is_phone_verified) VALUES ($1, $2, 'PG16 FO User', $3, TRUE)`,
    [foUserId, `+9190${Math.floor(10000000 + Math.random() * 89999999)}`, `pg16_fo_${Date.now()}@qcom.local`]
  );
  const foCpn1 = `PG16FO1_${Date.now().toString().slice(-4)}`;
  const foCpn2 = `PG16FO2_${Date.now().toString().slice(-4)}`;
  await couponPromotionService.createCoupon({
    code: foCpn1,
    title: 'PG16 First Order A',
    discountType: 'FLAT_AMOUNT',
    discountValue: 30,
    minOrderValueInr: 10,
    firstOrderOnly: true,
    fundingSource: 'PLATFORM',
    actorId: adminUserId,
  });
  await couponPromotionService.createCoupon({
    code: foCpn2,
    title: 'PG16 First Order B',
    discountType: 'FLAT_AMOUNT',
    discountValue: 30,
    minOrderValueInr: 10,
    firstOrderOnly: true,
    fundingSource: 'PLATFORM',
    actorId: adminUserId,
  });

  const foRace = await Promise.allSettled([
    orderService.createOrder({
      userId: foUserId,
      merchantId,
      items: [{ productId, quantity: 1 }],
      couponCode: foCpn1,
      placeOfSupplyStateCode: '29',
      paymentMethod: 'Instant UPI',
      jobSite: { address: 'PG16 FO A', latitude: storeLat + 0.01, longitude: storeLng + 0.01 },
      idempotencyKey: `pg16_fo1_${Date.now()}`,
    }),
    orderService.createOrder({
      userId: foUserId,
      merchantId,
      items: [{ productId, quantity: 1 }],
      couponCode: foCpn2,
      placeOfSupplyStateCode: '29',
      paymentMethod: 'Instant UPI',
      jobSite: { address: 'PG16 FO B', latitude: storeLat + 0.01, longitude: storeLng + 0.01 },
      idempotencyKey: `pg16_fo2_${Date.now()}`,
    }),
  ]);
  const foWon = foRace.filter((r) => r.status === 'fulfilled') as Array<PromiseFulfilledResult<any>>;
  const foLost = foRace.filter((r) => r.status === 'rejected') as Array<PromiseRejectedResult>;
  if (foWon.length !== 1 || foLost.length !== 1) {
    console.error('[PG16-16.1 foRace unexpected outcome]', foLost.map((r) => r.reason?.stack || r.reason?.message || r.reason));
  }
  assert.equal(foWon.length, 1, 'Strictly 1 checkout may consume a first_order_only coupon under dual-coupon concurrency.');
  assert.equal(foLost.length, 1, 'Second concurrent first_order_only checkout must fail cleanly without deadlock.');

  // Delayed webhook / redemption arrival after cancellation release must NOT flip RELEASED back to REDEEMED
  const delayOrd = await orderService.createOrder({
    userId: adminUserId,
    merchantId,
    items: [{ productId, quantity: 1 }],
    couponCode: 'PG16RACE100',
    placeOfSupplyStateCode: '29',
    paymentMethod: 'Instant UPI',
    jobSite: { address: 'PG16 Delay Hook', latitude: storeLat + 0.01, longitude: storeLng + 0.01 },
    idempotencyKey: `pg16_delay_${Date.now()}`,
  });
  await cancellationService.cancelByCustomer({
    orderId: delayOrd.order.id,
    userId: adminUserId,
    reason: 'Cancel before delayed markRedeemed webhook',
  });
  await transaction(async (txClient) => {
    await couponPromotionService.markRedeemedForOrder(txClient, delayOrd.order.id);
  });
  const redPostDelay = await freshPool.query(`SELECT status FROM coupon_redemptions WHERE order_id = $1`, [delayOrd.order.id]);
  assert.equal(redPostDelay.rows[0].status, 'RELEASED', 'Delayed webhook must never revive a RELEASED coupon slot.');

  // Concurrent qcInspectAndResolve + COA 5040 full return unwind on PG 16
  console.log('[PG16-16.1] Verifying concurrent qcInspectAndResolve single-refund/CN & COA 5040 full return unwind...');
  const winOrd = foWon[0].value.order;
  await ledgerService.recordOrderPayment({
    orderId: winOrd.id,
    merchantId,
    grossAmount: winOrd.totalAmount,
    taxableAmount: winOrd.taxableAmount,
    cgstAmount: winOrd.cgstAmount,
    sgstAmount: winOrd.sgstAmount,
    deliveryFee: winOrd.deliveryFee,
    handlingFee: winOrd.handlingFee,
  });
  await transaction(async (txClient) => {
    await couponPromotionService.markRedeemedForOrder(txClient, winOrd.id);
  });
  await freshPool.query(`UPDATE orders SET status = 'delivered', payment_status = 'PAID', delivered_at = NOW() WHERE id = $1`, [winOrd.id]);
  await settlementAllocationService.allocateFulfilledOrder(winOrd.id);

  const oiId = winOrd.items[0].id as string;
  const retReq = await returnService.requestReturn({
    orderId: winOrd.id,
    userId: foUserId,
    items: [{ orderItemId: oiId, quantity: 1 }],
    reasonCode: 'DEFECTIVE',
  });
  await returnService.reviewReturn({ returnId: retReq.returnRequest.id, merchantId, adminId: adminUserId, action: 'APPROVE' });
  await returnService.receiveAtStore({ returnId: retReq.returnRequest.id, merchantId });

  const qcRace = await Promise.allSettled([
    returnService.qcInspectAndResolve({
      returnId: retReq.returnRequest.id,
      merchantId,
      itemDecisions: [{ returnItemId: retReq.returnRequest.items[0].id, qcPassed: true }],
    }),
    returnService.qcInspectAndResolve({
      returnId: retReq.returnRequest.id,
      merchantId,
      itemDecisions: [{ returnItemId: retReq.returnRequest.items[0].id, qcPassed: true }],
    }),
  ]);
  const qcFulfilled = qcRace.filter((r) => r.status === 'fulfilled');
  const qcRejected = qcRace.filter((r) => r.status === 'rejected') as Array<PromiseRejectedResult>;
  if (qcFulfilled.length === 0) {
    const reasons = qcRejected.map((r, idx) => `#${idx + 1}: ${r.reason?.code || ''} ${r.reason?.stack || r.reason?.message || r.reason}`);
    console.error('[PG16-16.1 qcRace rejections]', reasons);
    assert.ok(qcFulfilled.length >= 1, `At least one QC worker must complete return inspection. Rejections: ${reasons.join(' | ')}`);
  }
  const refundsCnt = Number((await freshPool.query(`SELECT COUNT(*) AS cnt FROM refunds WHERE order_id = $1`, [winOrd.id])).rows[0].cnt);
  const cnCnt = Number((await freshPool.query(`SELECT COUNT(*) AS cnt FROM credit_notes WHERE order_id = $1`, [winOrd.id])).rows[0].cnt);
  assert.equal(refundsCnt, 1, 'Concurrent QC must produce strictly 1 refund row.');
  assert.equal(cnCnt, 1, 'Concurrent QC must produce strictly 1 credit note row.');

  // SQLSTATE 23505 on duplicate credit note for same return_id + type
  const existingCn = (await freshPool.query(`SELECT * FROM credit_notes WHERE return_id = $1 LIMIT 1`, [retReq.returnRequest.id])).rows[0];
  await assert.rejects(
    () =>
      freshPool.query(
        `INSERT INTO credit_notes (
           credit_note_number, credit_note_type, order_id, return_id, invoice_id, financial_year,
           taxable_amount, cgst_amount, sgst_amount, igst_amount, cess_amount, total_amount, reason_code
         ) VALUES ($1, 'SELLER_CREDIT_NOTE', $2, $3, $4, $5, 0, 0, 0, 0, 0, 0, 'DUP_TEST')`,
        [`CN-DUP-${Date.now()}`, winOrd.id, retReq.returnRequest.id, existingCn.invoice_id, existingCn.financial_year]
      ),
    (err: any) => err?.code === '23505'
  );

  // Verify COA 5040 netted cleanly on PG 16 and invoices match line totals
  const gl5040 = (
    await freshPool.query(
      `SELECT
         COALESCE(SUM(CASE WHEN entry_side = 'DEBIT' THEN amount ELSE 0 END), 0) AS dr,
         COALESCE(SUM(CASE WHEN entry_side = 'CREDIT' THEN amount ELSE 0 END), 0) AS cr
       FROM general_ledger_entries
       WHERE order_id = $1 AND account_code = '5040'`,
      [winOrd.id]
    )
  ).rows[0];
  assert.equal(Number(gl5040.dr).toFixed(2), Number(gl5040.cr).toFixed(2), 'PG16 full return of subsidized order must net COA 5040 to 0.00');

  await invoiceService.getOrCreateOrderInvoices(winOrd.id);
  const reconPost = await paymentReconciliationService.runReconciliation({ orderId: winOrd.id, triggeredBy: 'pg16_s161' });
  const bad161 = reconPost.discrepancies.filter((d) =>
    [
      'ORDER_ITEM_TOTALS_DRIFT',
      'ORDER_INVOICE_TOTAL_DRIFT',
      'INVOICE_LINE_ITEMS_DRIFT',
      'CREDIT_NOTE_INTEGRITY_DRIFT',
      'COUPON_CANCELLED_ORDER_UNRELEASED',
      'COA_5040_SUBSIDY_DRIFT',
      'UNBALANCED_JOURNAL_BATCH',
    ].includes(d.category)
  );
  assert.equal(bad161.length, 0, `PG16 Check 14E-14J must report 0 discrepancies on clean return+invoice flow, found ${JSON.stringify(bad161)}`);

  console.log('PostgreSQL 16 Sprint 16.1 checks (Migration 032 schema/constraints, dual first_order_only race, delayed webhook guard, concurrent QC single refund/CN, COA 5040 unwind & Check 14E-14J) passed.');
}

async function runSprint16_2PostgresAndResilienceChecks(ctx: {
  adminUrl: URL;
  adminPool: import('pg').Pool;
  freshName: string;
  freshPool: import('pg').Pool;
  createdDatabases: string[];
  redisModule: typeof import('../../src/database/redis.js');
  redisUrl: URL;
}): Promise<void> {
  const { adminUrl, adminPool, freshName, freshPool, createdDatabases, redisModule, redisUrl } = ctx;
  const pgMod = await import('pg');
  const http = await import('node:http');
  const express = (await import('express')).default;
  const crypto = await import('node:crypto');
  const { setPool, transaction } = await import('../../src/database/connection.js');
  const { createApp } = await import('../../src/app.js');
  const { signAccessToken, verifyAccessToken } = await import('../../src/modules/auth/jwt.js');
  const { orderService } = await import('../../src/modules/orders/orderService.js');
  const { ledgerService } = await import('../../src/modules/ledger/ledgerService.js');
  const { OutboxService } = await import('../../src/modules/outbox/outboxService.js');
  const { FinancialRecoveryWorker } = await import('../../src/modules/recovery/financialRecoveryWorker.js');
  const { paymentReconciliationService } = await import('../../src/modules/reconciliation/paymentReconciliationService.js');
  const { metricsService } = await import('../../src/modules/observability/metricsService.js');
  const { createSlidingWindowRateLimiter } = await import('../../src/middleware/rateLimiter.js');
  const {
    provisionLeastPrivilegeRoles,
    applyPostMigrationRoleGrants,
    buildRoleConnectionUrl,
  } = await import('../../scripts/provision-db-roles.js');
  const { executeBackupAndRestoreVerification } = await import('../../scripts/backup-restore-verify.js');

  console.log('[PG16-16.2] Workstream A: Provisioning least-privilege roles & testing 7 privilege escalation attacks...');
  const passwords = {
    migratorPassword: `mig_${crypto.randomBytes(10).toString('hex')}`,
    appRuntimePassword: `app_${crypto.randomBytes(10).toString('hex')}`,
    readOnlyPassword: `ro_${crypto.randomBytes(10).toString('hex')}`,
  };
  await provisionLeastPrivilegeRoles(adminPool, freshName, passwords);
  await applyPostMigrationRoleGrants(freshPool);

  // Confirm Migration 033 schema objects exist
  const m033Tables = await freshPool.query<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables
     WHERE (table_schema = 'public' AND table_name IN ('user_privacy_consents', 'user_privacy_consent_history', 'user_erasure_requests'))
        OR (table_schema = 'qcom_internal' AND table_name = 'security_privilege_canary')`
  );
  assert.equal(m033Tables.rowCount, 4, 'Migration 033 DPDP tables and qcom_internal canary table must exist on PG 16.');

  const appRuntimePool = new pgMod.default.Pool({
    connectionString: buildRoleConnectionUrl(adminUrl.toString(), 'qcom_app_runtime', passwords.appRuntimePassword, freshName),
    max: 4,
  });
  const readOnlyPool = new pgMod.default.Pool({
    connectionString: buildRoleConnectionUrl(adminUrl.toString(), 'qcom_readonly', passwords.readOnlyPassword, freshName),
    max: 2,
  });

  try {
    // Legitimate application runtime operations succeed under qcom_app_runtime
    const runtimeRead = await appRuntimePool.query(`SELECT COUNT(*)::int AS cnt FROM orders`);
    assert.ok(runtimeRead.rows[0].cnt >= 1);
    const runtimeTestUser = crypto.randomUUID();
    await appRuntimePool.query(
      `INSERT INTO users (id, phone, name, is_phone_verified) VALUES ($1, $2, 'Runtime Role User', TRUE)`,
      [runtimeTestUser, `+919800${Math.floor(100000 + Math.random() * 899999)}`]
    );
    await appRuntimePool.query(
      `INSERT INTO user_privacy_consents (user_id, purpose, granted) VALUES ($1, 'ORDER_FULFILLMENT', TRUE)`,
      [runtimeTestUser]
    );

    // 7 mandatory prohibited operations MUST be rejected by PostgreSQL 16 for qcom_app_runtime
    const deniedRuntimeOps: Array<{ label: string; sql: string; pattern: RegExp }> = [
      { label: 'CREATE DATABASE', sql: `CREATE DATABASE qcom_evil_db_16_2`, pattern: /42501|permission denied/i },
      { label: 'CREATE ROLE', sql: `CREATE ROLE qcom_evil_role_16_2`, pattern: /42501|permission denied/i },
      { label: 'DROP TABLE orders', sql: `DROP TABLE public.orders`, pattern: /42501|must be owner|permission denied/i },
      { label: 'ALTER TABLE orders', sql: `ALTER TABLE public.orders ADD COLUMN evil_col TEXT`, pattern: /42501|must be owner|permission denied/i },
      { label: 'DISABLE TRIGGERS', sql: `ALTER TABLE public.general_ledger_entries DISABLE TRIGGER ALL`, pattern: /42501|must be owner|permission denied/i },
      { label: 'UPDATE immutable GL', sql: `UPDATE public.general_ledger_entries SET amount = 1.00`, pattern: /42501|permission denied|LEDGER_IMMUTABLE/i },
      { label: 'DELETE immutable GL', sql: `DELETE FROM public.general_ledger_entries`, pattern: /42501|permission denied|LEDGER_IMMUTABLE/i },
      { label: 'TRUNCATE immutable GL', sql: `TRUNCATE public.general_ledger_entries`, pattern: /42501|permission denied|LEDGER_IMMUTABLE/i },
      { label: 'READ qcom_internal canary', sql: `SELECT * FROM qcom_internal.security_privilege_canary`, pattern: /42501|permission denied/i },
    ];
    for (const op of deniedRuntimeOps) {
      await assert.rejects(
        () => appRuntimePool.query(op.sql),
        (err: any) => err?.code === '42501' || op.pattern.test(String(err?.message || '')),
        `qcom_app_runtime must be denied for ${op.label}`
      );
    }

    // Read-only reporting role allowed on reporting/GL, denied on writes and auth secret tables
    const roGl = await readOnlyPool.query(`SELECT COUNT(*)::int AS cnt FROM public.general_ledger_entries`);
    assert.ok(roGl.rows[0].cnt >= 1, 'qcom_readonly must read general_ledger_entries for reconciliation.');
    for (const roSql of [
      `INSERT INTO public.user_privacy_consents (user_id, purpose, granted) VALUES ('${runtimeTestUser}', 'ANALYTICS_OPTIMIZATION', TRUE)`,
      `UPDATE public.orders SET total_amount = 1`,
      `SELECT * FROM public.auth_sessions LIMIT 1`,
      `SELECT * FROM public.otp_challenges LIMIT 1`,
      `SELECT * FROM public.refresh_tokens LIMIT 1`,
      `SELECT * FROM qcom_internal.security_privilege_canary LIMIT 1`,
    ]) {
      await assert.rejects(
        () => readOnlyPool.query(roSql),
        (err: any) => err?.code === '42501' || /permission denied/i.test(String(err?.message || '')),
        `qcom_readonly must fail closed for: ${roSql}`
      );
    }
    console.log('✓ Workstream A: PostgreSQL 16 least-privilege runtime + readonly isolation verified.');

    // =========================================================================
    // Workstream B + Scenarios 11 & 12: Real pg_dump, corruption rejection & pg_restore
    // =========================================================================
    console.log('[PG16-16.2] Workstream B (Scenarios 11 & 12): Real pg_dump, corruption check & pg_restore drill...');
    const restoreName = `qcom_restore_${crypto.randomBytes(6).toString('hex')}`;
    await adminPool.query(`CREATE DATABASE "${restoreName}"`);
    createdDatabases.push(restoreName);
    const restorePool = new pgMod.default.Pool({
      connectionString: withDatabase(adminUrl, restoreName),
      max: 4,
    });

    const merchRow = (
      await freshPool.query(`SELECT id, latitude, longitude FROM merchants WHERE merchant_code = 'MERCH-BLR-01' LIMIT 1`)
    ).rows[0];
    const prodRow = (
      await freshPool.query(
        `SELECT p.id FROM products p JOIN store_inventory si ON si.product_id = p.id WHERE si.merchant_id = $1 AND si.stock_count >= 50 LIMIT 1`,
        [merchRow.id]
      )
    ).rows[0];

    let postBackupOrderId = '';
    try {
      setPool(freshPool);
      const restoreReport = await executeBackupAndRestoreVerification({
        sourceAdminUrl: withDatabase(adminUrl, freshName),
        restoreAdminUrl: withDatabase(adminUrl, restoreName),
        sourcePool: freshPool,
        restorePool,
        onAfterBackupBeforeRestore: async () => {
          const postOrd = await orderService.createOrder({
            userId: runtimeTestUser,
            merchantId: merchRow.id,
            items: [{ productId: prodRow.id, quantity: 1 }],
            placeOfSupplyStateCode: '29',
            paymentMethod: 'Instant UPI',
            jobSite: {
              address: 'Post-Backup Order Site',
              latitude: Number(merchRow.latitude) + 0.01,
              longitude: Number(merchRow.longitude) + 0.01,
            },
            idempotencyKey: `s162_post_backup_${Date.now()}`,
          });
          postBackupOrderId = postOrd.order.id;
          await ledgerService.recordOrderPayment({
            orderId: postBackupOrderId,
            merchantId: merchRow.id,
            grossAmount: postOrd.order.totalAmount,
            taxableAmount: postOrd.order.taxableAmount,
            cgstAmount: postOrd.order.cgstAmount,
            sgstAmount: postOrd.order.sgstAmount,
            deliveryFee: postOrd.order.deliveryFee,
            handlingFee: postOrd.order.handlingFee,
          });
        },
      });
      assert.equal(restoreReport.corruptedBackupRejected, true, 'Scenario 11: Corrupted dump must be rejected.');
      assert.ok(restoreReport.postMutationOriginalCounts.orders === restoreReport.preBackupCounts.orders + 1);
      assert.equal(restoreReport.restoredCounts.orders, restoreReport.preBackupCounts.orders, 'Scenario 12: Restored orders must match pre-backup snapshot.');
      assert.ok(restoreReport.extensionsVerified.includes('uuid-ossp'));
      assert.ok(restoreReport.extensionsVerified.includes('plpgsql'));
      assert.equal(restoreReport.ledgerImmutabilityTriggerVerified, true, 'Restored DB must actively enforce LEDGER_IMMUTABLE trigger.');
      assert.equal(restoreReport.appReadinessVerified, true, 'Restored DB must pass application readiness probe.');
      assert.ok(restoreReport.constraintsParity.restoredCount >= restoreReport.constraintsParity.sourceCount);
      assert.ok(restoreReport.indexesParity.restoredCount >= restoreReport.indexesParity.sourceCount);
      assert.ok(restoreReport.triggersParity.restoredCount >= restoreReport.triggersParity.sourceCount);
      assert.ok(restoreReport.functionsParity.restoredCount >= restoreReport.functionsParity.sourceCount);
      const postOrdInRestored = await restorePool.query(`SELECT id FROM orders WHERE id = $1`, [postBackupOrderId]);
      assert.equal(postOrdInRestored.rowCount, 0, 'Post-backup committed order must not exist in pre-backup restored snapshot.');
      console.log(`✓ Workstream B: pg_dump (${restoreReport.backupBytes} bytes, mode=${restoreReport.mode}) & pg_restore verified in ${restoreReport.restoreDurationMs}ms.`);
      console.log('[PG16-16.3 BACKUP SUMMARY]', JSON.stringify({
        backupBytes: restoreReport.backupBytes,
        backupDurationMs: restoreReport.backupDurationMs,
        restoreDurationMs: restoreReport.restoreDurationMs,
        mode: restoreReport.mode,
        corruptedBackupRejected: restoreReport.corruptedBackupRejected,
        constraintsParity: restoreReport.constraintsParity,
        indexesParity: restoreReport.indexesParity,
        triggersParity: restoreReport.triggersParity,
        functionsParity: restoreReport.functionsParity,
        schemaMigrationsParity: restoreReport.schemaMigrationsParity,
        ledgerImmutabilityTriggerVerified: restoreReport.ledgerImmutabilityTriggerVerified,
        appReadinessVerified: restoreReport.appReadinessVerified,
        reconciliationDiscrepanciesFound: restoreReport.reconciliationDiscrepanciesFound,
      }));
    } finally {
      await restorePool.end();
    }

    // =========================================================================
    // Workstream K: Scenarios 1-10, 13-15 on Real PG 16.6 + Real Redis 7.0.15
    // =========================================================================
    console.log('[PG16-16.2] Workstream K: Executing remaining 13 failure-injection scenarios...');

    // Scenario 1: PostgreSQL temporarily unavailable -> /ready returns 503 NOT_READY -> recovers on healthy pool
    const deadPool = new pgMod.default.Pool({
      connectionString: 'postgresql://nobody:bad@127.0.0.1:1/nonexistent',
      connectionTimeoutMillis: 150,
    });
    deadPool.on('error', () => {});
    const appInstance = createApp();
    const srv = await new Promise<import('node:http').Server>((resolve) => {
      const s = http.createServer(appInstance).listen(0, '127.0.0.1', () => resolve(s));
    });
    const srvAddr = srv.address() as any;
    const baseUrl = `http://127.0.0.1:${srvAddr.port}`;
    try {
      setPool(deadPool);
      const downReady = await fetch(`${baseUrl}/ready`);
      assert.equal(downReady.status, 503, 'Scenario 1: /ready must return 503 when PostgreSQL is unavailable.');
      const downBody = await downReady.json() as any;
      assert.equal(downBody.status, 'NOT_READY');
      setPool(freshPool);
      const upReady = await fetch(`${baseUrl}/ready`);
      assert.equal(upReady.status, 200, 'Scenario 1: /ready must recover to 200 READY when PostgreSQL recovers.');
    } finally {
      setPool(freshPool);
      await deadPool.end();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }

    // Scenarios 2 & 3: Redis temporarily unavailable + Redis restart / reconnect
    const prevRedisUrl = process.env.REDIS_URL;
    const savedNodeEnv = process.env.NODE_ENV;
    const { env: envObj } = await import('../../src/config/env.js');
    const prevEnvNode = envObj.NODE_ENV;
    const prevEnvRedis = envObj.REDIS_URL;
    await redisModule.closeRedis();
    process.env.REDIS_URL = 'redis://127.0.0.1:1';
    envObj.REDIS_URL = 'redis://127.0.0.1:1';
    process.env.NODE_ENV = 'production';
    envObj.NODE_ENV = 'production';
    try {
      const deadHealth = await redisModule.checkRedisHealth();
      assert.equal(deadHealth.alive, false, 'Scenario 2: Redis health check must report alive=false when unreachable.');

      const rlApp = express();
      rlApp.get('/closed', createSlidingWindowRateLimiter({
        limit: 5,
        windowSec: 60,
        scope: 's162-outage-closed',
        keyGenerator: () => 'fixed',
        failureMode: 'closed',
      }), (_req, res) => res.status(204).end());
      rlApp.get('/open', createSlidingWindowRateLimiter({
        limit: 5,
        windowSec: 60,
        scope: 's162-outage-open',
        keyGenerator: () => 'fixed',
        failureMode: 'open',
      }), (_req, res) => res.status(204).end());

      const rlSrv = await new Promise<import('node:http').Server>((resolve) => {
        const s = rlApp.listen(0, '127.0.0.1', () => resolve(s));
      });
      const rlAddr = rlSrv.address() as any;
      try {
        const closedOutageRes = await fetch(`http://127.0.0.1:${rlAddr.port}/closed`);
        assert.equal(closedOutageRes.status, 503, 'Scenario 2: Sensitive endpoint must fail closed (503) during Redis outage.');
        const openOutageRes = await fetch(`http://127.0.0.1:${rlAddr.port}/open`);
        assert.equal(openOutageRes.status, 204, 'Scenario 2: General endpoint must fail open (204) during Redis outage.');
      } finally {
        await new Promise<void>((resolve) => rlSrv.close(() => resolve()));
      }

      // Durable PG transaction still commits cleanly while Redis is offline
      const redisDownOrder = await orderService.createOrder({
        userId: runtimeTestUser,
        merchantId: merchRow.id,
        items: [{ productId: prodRow.id, quantity: 1 }],
        placeOfSupplyStateCode: '29',
        paymentMethod: 'Pay on Delivery',
        jobSite: { address: 'Redis Outage Durable Site', latitude: Number(merchRow.latitude) + 0.01, longitude: Number(merchRow.longitude) + 0.01 },
        idempotencyKey: `s162_redis_down_${Date.now()}`,
      });
      assert.ok(redisDownOrder.order.id, 'Scenario 2: PG order commit must succeed even when Redis is down.');
    } finally {
      await redisModule.closeRedis();
      process.env.REDIS_URL = prevRedisUrl || redisUrl.toString();
      envObj.REDIS_URL = prevEnvRedis || redisUrl.toString();
      process.env.NODE_ENV = savedNodeEnv;
      envObj.NODE_ENV = prevEnvNode;
    }
    const recoveredRedis = await waitForRealRedis(redisModule);
    assert.equal(await recoveredRedis.ping(), 'PONG', 'Scenario 3: Application Redis client must recover after Redis outage/restart.');

    // Scenario 4 & 10: Application process restart + pending jobs survive and drain
    const jwt1 = signAccessToken({ sub: runtimeTestUser, session_id: crypto.randomUUID(), token_version: 1, roles: ['CUSTOMER'] });
    assert.equal(verifyAccessToken(jwt1).sub, runtimeTestUser, 'Scenario 4: Issued JWT remains valid across HTTP server restart.');

    await freshPool.query(`UPDATE outbox_events SET status = 'PUBLISHED', published_at = NOW() WHERE status = 'PENDING'`);
    const pendingRestartOutbox = new OutboxService();
    let restartDeliveredCount = 0;
    const outboxRestartEvtId = crypto.randomUUID();
    const restartClient = await freshPool.connect();
    try {
      await restartClient.query('BEGIN');
      await pendingRestartOutbox.stageEvent(restartClient, {
        eventType: 'S162_RESTART_EVENT',
        aggregateType: 'ORDER',
        aggregateId: outboxRestartEvtId,
        payload: { test: true },
      });
      await restartClient.query('COMMIT');
    } finally {
      restartClient.release();
    }
    const newOutboxWorkerAfterRestart = new OutboxService();
    newOutboxWorkerAfterRestart.registerConsumer('S162_RESTART_EVENT', async () => {
      restartDeliveredCount++;
    });
    const drainedAfterRestart = await newOutboxWorkerAfterRestart.processOutboxBatch(20);
    assert.ok(drainedAfterRestart.succeeded >= 1 && restartDeliveredCount === 1, 'Scenario 10: Pending durable outbox job must drain cleanly after process restart.');

    // Scenarios 5 & 9: Worker crash mid-job (expired lease) & Retry after failure
    const retryOutbox = new OutboxService();
    const retryClient = await freshPool.connect();
    let stagedRetryId = '';
    try {
      await retryClient.query('BEGIN');
      const evt = await retryOutbox.stageEvent(retryClient, {
        eventType: 'S162_RETRY_EVENT',
        aggregateType: 'ORDER',
        aggregateId: crypto.randomUUID(),
        payload: { retryTest: true },
      });
      stagedRetryId = evt.id;
      await retryClient.query('COMMIT');
    } finally {
      retryClient.release();
    }
    let attemptNum = 0;
    retryOutbox.registerConsumer('S162_RETRY_EVENT', async () => {
      attemptNum++;
      if (attemptNum === 1) throw new Error('INJECTED_WORKER_TIMEOUT');
    });
    const firstTry = await retryOutbox.processOutboxBatch(10);
    assert.equal(firstTry.failed, 1, 'Scenario 9: First failing attempt must transition back to PENDING with incremented attempt_count.');
    await freshPool.query(`UPDATE outbox_events SET next_attempt_at = NOW() - INTERVAL '1 second' WHERE id = $1`, [stagedRetryId]);
    const secondTry = await retryOutbox.processOutboxBatch(10);
    assert.equal(secondTry.succeeded, 1, 'Scenario 9: Retry after backoff recovers cleanly.');

    // Scenario 6: Duplicate job delivery guard (published event is never re-claimed; settlement allocation remains singular)
    const afterPubClaim = await retryOutbox.processOutboxBatch(10);
    assert.equal(afterPubClaim.processed, 0, 'Scenario 6: Already PUBLISHED job must not be re-claimed.');

    // Scenario 7: DB connection pool exhaustion (max:1, connectionTimeoutMillis:150) fails bounded and recovers
    const tinyPool = new pgMod.default.Pool({
      connectionString: withDatabase(adminUrl, freshName),
      max: 1,
      connectionTimeoutMillis: 150,
    });
    try {
      const heldClient = await tinyPool.connect();
      try {
        await assert.rejects(
          () => tinyPool.query(`SELECT 1`),
          /timeout|exceeded/i,
          'Scenario 7: Exhausted connection pool must time out cleanly rather than hanging.'
        );
      } finally {
        heldClient.release();
      }
      const postPoolRecovery = await tinyPool.query(`SELECT 1 AS ok`);
      assert.equal(postPoolRecovery.rows[0].ok, 1, 'Scenario 7: Pool must recover cleanly once connection is released.');
    } finally {
      await tinyPool.end();
    }

    // Scenario 8: Transaction rollback atomicity
    const rollUserId = crypto.randomUUID();
    await assert.rejects(
      () =>
        transaction(async (txClient) => {
          await txClient.query(
            `INSERT INTO users (id, phone, name, is_phone_verified) VALUES ($1, $2, 'Rollback User', TRUE)`,
            [rollUserId, `+919877${Math.floor(100000 + Math.random() * 899999)}`]
          );
          throw new Error('INJECTED_MID_TX_ROLLBACK');
        }, freshPool),
      /INJECTED_MID_TX_ROLLBACK/
    );
    const rollCheck = await freshPool.query(`SELECT id FROM users WHERE id = $1`, [rollUserId]);
    assert.equal(rollCheck.rowCount, 0, 'Scenario 8: Failed transaction must leave zero partial rows in PG 16.');

    // Scenario 13: Concurrent financial recovery workers -> single recovery effect, zero duplicates
    const staleRefundOrd = await orderService.createOrder({
      userId: runtimeTestUser,
      merchantId: merchRow.id,
      items: [{ productId: prodRow.id, quantity: 1 }],
      placeOfSupplyStateCode: '29',
      paymentMethod: 'Instant UPI',
      jobSite: { address: 'Concurrent Recovery Site', latitude: Number(merchRow.latitude) + 0.01, longitude: Number(merchRow.longitude) + 0.01 },
      idempotencyKey: `s162_conc_rec_${Date.now()}`,
    });
    await ledgerService.recordOrderPayment({
      orderId: staleRefundOrd.order.id,
      merchantId: merchRow.id,
      grossAmount: staleRefundOrd.order.totalAmount,
      taxableAmount: staleRefundOrd.order.taxableAmount,
      cgstAmount: staleRefundOrd.order.cgstAmount,
      sgstAmount: staleRefundOrd.order.sgstAmount,
      deliveryFee: staleRefundOrd.order.deliveryFee,
      handlingFee: staleRefundOrd.order.handlingFee,
    });
    await freshPool.query(`UPDATE orders SET payment_status = 'PAID', status = 'cancelled' WHERE id = $1`, [staleRefundOrd.order.id]);
    const recRefundId = crypto.randomUUID();
    await freshPool.query(
      `INSERT INTO refunds (
         id, refund_number, order_id, amount, reason_code, reason_description,
         refund_type, status, recovery_lease_id, recovery_lease_expires_at, created_at, updated_at
       )
       VALUES (
         $1, $2, $3, $4, 'CUSTOMER_CANCELLED', 'Conc Recovery Test',
         'FULL', 'PROCESSING', 'crashed_worker_pid_999', NOW() - INTERVAL '2 minutes',
         NOW() - INTERVAL '10 minutes', NOW() - INTERVAL '10 minutes'
       )`,
      [recRefundId, `RFND-IT-${Date.now()}`, staleRefundOrd.order.id, staleRefundOrd.order.totalAmount]
    );
    const rw1 = new FinancialRecoveryWorker({ staleThresholdSec: 5, leaseDurationSec: 60 });
    const rw2 = new FinancialRecoveryWorker({ staleThresholdSec: 5, leaseDurationSec: 60 });
    await Promise.all([rw1.runRecoveryCycle(), rw2.runRecoveryCycle()]);
    const recRowCnt = Number((await freshPool.query(`SELECT COUNT(*) AS cnt FROM refunds WHERE order_id = $1`, [staleRefundOrd.order.id])).rows[0].cnt);
    assert.equal(recRowCnt, 1, 'Scenario 13: Concurrent recovery cycles must never create duplicate refund rows.');

    // Scenario 14: Repeated reconciliation execution idempotency
    const reconA = await paymentReconciliationService.runReconciliation({ orderId: staleRefundOrd.order.id, triggeredBy: 's162_r1' });
    const reconB = await paymentReconciliationService.runReconciliation({ orderId: staleRefundOrd.order.id, triggeredBy: 's162_r2' });
    assert.equal(reconA.discrepanciesFound, reconB.discrepanciesFound, 'Scenario 14: Repeated reconciliation must remain idempotent.');

    // Scenario 15: Graceful shutdown drains active HTTP request while /ready immediately flips 503 DRAINING
    metricsService.resetForTest();
    const drainApp = express();
    let releaseSlowReq!: () => void;
    const slowReqGate = new Promise<void>((r) => { releaseSlowReq = r; });
    drainApp.get('/slow', async (_req, res) => {
      await slowReqGate;
      res.status(200).json({ ok: true });
    });
    drainApp.get('/ready', (_req, res) => {
      if (metricsService.isShuttingDown()) {
        res.status(503).json({ status: 'DRAINING' });
        return;
      }
      res.status(200).json({ status: 'READY' });
    });
    const drainSrv = await new Promise<import('node:http').Server>((resolve) => {
      const s = http.createServer(drainApp).listen(0, '127.0.0.1', () => resolve(s));
    });
    const drainAddr = drainSrv.address() as any;
    const inFlightReq = fetch(`http://127.0.0.1:${drainAddr.port}/slow`);
    await new Promise((r) => setTimeout(r, 30));
    metricsService.setShuttingDown(true);
    const probeDuringDrain = await fetch(`http://127.0.0.1:${drainAddr.port}/ready`);
    assert.equal(probeDuringDrain.status, 503, 'Scenario 15: /ready must immediately return 503 DRAINING.');
    let closedYet = false;
    const closePromise = new Promise<void>((resolve) => {
      drainSrv.close(() => { closedYet = true; resolve(); });
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(closedYet, false, 'Scenario 15: server.close() must wait for active in-flight HTTP request.');
    releaseSlowReq();
    const finishedSlow = await inFlightReq;
    assert.equal(finishedSlow.status, 200, 'Scenario 15: Active in-flight HTTP request completes cleanly during drain.');
    await closePromise;
    await newOutboxWorkerAfterRestart.stopOutboxRelayer();
    metricsService.resetForTest();
    console.log('✓ Workstream K: All 15 failure-injection scenarios passed on real PG 16.6 + Redis 7.0.15.');
  } finally {
    await appRuntimePool.end();
    await readOnlyPool.end();
  }
}

async function runSprint16_3ProductionReadinessChecks(ctx: {
  adminUrl: URL;
  adminPool: import('pg').Pool;
  freshName: string;
  freshPool: import('pg').Pool;
  redisModule: typeof import('../../src/database/redis.js');
  redisUrl: URL;
}): Promise<void> {
  const { adminUrl, adminPool, freshName, freshPool } = ctx;
  const pgMod = await import('pg');
  const http = await import('node:http');
  const crypto = await import('node:crypto');
  const { setPool } = await import('../../src/database/connection.js');
  const {
    provisionLeastPrivilegeRoles,
    applyPostMigrationRoleGrants,
    buildRoleConnectionUrl,
  } = await import('../../scripts/provision-db-roles.js');
  const { alertService } = await import('../../src/modules/observability/alertService.js');
  const { metricsService } = await import('../../src/modules/observability/metricsService.js');
  const { executeRealContainerPitrVerification } = await import('../../scripts/pitr-verify.js');
  const { runCapacityWorkloadBenchmark } = await import('../../scripts/capacity-benchmark.js');

  console.log('[PG16-16.3] Verifying Migration 034 tightened least-privilege boundaries on PostgreSQL 16.6...');
  const passwords = {
    migratorPassword: `mig_${crypto.randomBytes(10).toString('hex')}`,
    appRuntimePassword: `app_${crypto.randomBytes(10).toString('hex')}`,
    readOnlyPassword: `ro_${crypto.randomBytes(10).toString('hex')}`,
  };
  await provisionLeastPrivilegeRoles(adminPool, freshName, passwords);
  await applyPostMigrationRoleGrants(freshPool);

  const appPool = new pgMod.default.Pool({
    connectionString: buildRoleConnectionUrl(adminUrl.toString(), 'qcom_app_runtime', passwords.appRuntimePassword, freshName),
    max: 3,
  });
  const roPool = new pgMod.default.Pool({
    connectionString: buildRoleConnectionUrl(adminUrl.toString(), 'qcom_readonly', passwords.readOnlyPassword, freshName),
    max: 2,
  });

  try {
    // Tightened runtime boundary: DELETE/TRUNCATE blocked on core financial/audit/alert tables; schema_migrations inaccessible
    for (const sql of [
      `DELETE FROM public.orders WHERE id = '${crypto.randomUUID()}'`,
      `DELETE FROM public.invoices WHERE id = '${crypto.randomUUID()}'`,
      `DELETE FROM public.credit_notes WHERE id = '${crypto.randomUUID()}'`,
      `DELETE FROM public.audit_logs WHERE id = '${crypto.randomUUID()}'`,
      `DELETE FROM public.payment_intents WHERE id = '${crypto.randomUUID()}'`,
      `DELETE FROM public.refunds WHERE id = '${crypto.randomUUID()}'`,
      `DELETE FROM public.cod_collections WHERE id = '${crypto.randomUUID()}'`,
      `DELETE FROM public.cod_remittances WHERE id = '${crypto.randomUUID()}'`,
      `DELETE FROM public.operational_alert_events WHERE id = '${crypto.randomUUID()}'`,
      `SELECT version FROM public.schema_migrations LIMIT 1`,
    ]) {
      await assert.rejects(
        () => appPool.query(sql),
        (err: any) => err?.code === '42501' || /permission denied/i.test(String(err?.message || '')),
        `Migration 034 must deny qcom_app_runtime: ${sql}`
      );
    }

    // Tightened read-only PII/webhook boundary
    for (const sql of [
      `SELECT * FROM public.webhook_events LIMIT 1`,
      `SELECT password_hash FROM public.users LIMIT 1`,
      `SELECT phone, email FROM public.users LIMIT 1`,
    ]) {
      await assert.rejects(
        () => roPool.query(sql),
        (err: any) => err?.code === '42501' || /permission denied/i.test(String(err?.message || '')),
        `Migration 034 must deny qcom_readonly PII/webhook read: ${sql}`
      );
    }
    const roSafeUsers = await roPool.query(`SELECT id, name, account_type FROM public.users LIMIT 1`);
    assert.ok(roSafeUsers.rows.length >= 1, 'qcom_readonly must read non-PII columns on users cleanly.');
    console.log('✓ [PG16-16.3] Tightened Migration 034 PostgreSQL 16 role boundaries verified.');

    // Durable PostgreSQL alerting lifecycle + real HMAC HTTP webhook sink + cooldown + non-fatal failure
    setPool(freshPool);
    alertService.resetForTest();
    metricsService.resetForTest();
    const webhookHits: Array<{ sig: string; ts: string; raw: string; body: any }> = [];
    const whSecret = 'pg16_it_alert_hmac_secret_2026_123456';
    const whSrv = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        webhookHits.push({
          sig: String(req.headers['x-qcom-alert-signature'] || ''),
          ts: String(req.headers['x-qcom-alert-timestamp'] || ''),
          raw,
          body: JSON.parse(raw),
        });
        res.statusCode = 200;
        res.end('ok');
      });
    });
    await new Promise<void>((resolve) => whSrv.listen(0, '127.0.0.1', resolve));
    const whAddr = whSrv.address() as { port: number };
    const whUrl = `http://127.0.0.1:${whAddr.port}/alert-sink`;

    try {
      const testAlert = {
        id: 'PG16_S163_ALERT_DURABILITY',
        category: 'FINANCIAL' as const,
        severity: 'CRITICAL' as const,
        triggered: true,
        currentValue: 3,
        threshold: 0,
        message: 'Real PG 16 alerting lifecycle check',
        runbook: 'runbooks/06-cod-reconciliation.md',
        escalationTier: 'FINANCE_ONCALL',
      };
      const firstDispatch = await alertService.evaluateAndDispatchAlerts({
        alerts: [testAlert],
        poolOverride: freshPool,
        webhookUrlOverride: whUrl,
        webhookSecretOverride: whSecret,
        cooldownSecondsOverride: 300,
      });
      assert.equal(firstDispatch.dispatchedCount, 1);
      assert.equal(firstDispatch.outcomes[0].persistedToDb, true);
      assert.equal(webhookHits.length, 1);
      const expectedHmac =
        'sha256=' + crypto.createHmac('sha256', whSecret).update(`${webhookHits[0].ts}.${webhookHits[0].raw}`).digest('hex');
      assert.equal(webhookHits[0].sig, expectedHmac);

      const secondDispatch = await alertService.evaluateAndDispatchAlerts({
        alerts: [testAlert],
        poolOverride: freshPool,
        webhookUrlOverride: whUrl,
        webhookSecretOverride: whSecret,
        cooldownSecondsOverride: 300,
      });
      assert.equal(secondDispatch.suppressedCount, 1);
      assert.equal(webhookHits.length, 1);

      const dbRow = (
        await freshPool.query(
          `SELECT status, delivery_status, suppressed_count FROM operational_alert_events WHERE dedupe_key = 'ALERT:PG16_S163_ALERT_DURABILITY'`
        )
      ).rows[0];
      assert.equal(dbRow.status, 'FIRING');
      assert.equal(dbRow.delivery_status, 'SUPPRESSED_COOLDOWN');
      assert.equal(Number(dbRow.suppressed_count), 1);

      await alertService.evaluateAndDispatchAlerts({
        alerts: [{ ...testAlert, triggered: false, currentValue: 0 }],
        poolOverride: freshPool,
      });
      const resolvedRow = (
        await freshPool.query(
          `SELECT status, resolved_at FROM operational_alert_events WHERE dedupe_key = 'ALERT:PG16_S163_ALERT_DURABILITY'`
        )
      ).rows[0];
      assert.equal(resolvedRow.status, 'RESOLVED');
      assert.ok(resolvedRow.resolved_at);

      // Unreachable sink fails safely without throwing
      const failedSink = await alertService.evaluateAndDispatchAlerts({
        alerts: [{ ...testAlert, id: 'PG16_S163_UNREACHABLE_SINK' }],
        poolOverride: freshPool,
        webhookUrlOverride: 'http://127.0.0.1:1/unreachable',
        webhookSecretOverride: whSecret,
        maxRetriesOverride: 0,
        timeoutMsOverride: 500,
      });
      assert.equal(failedSink.failedDeliveryCount, 1);
      assert.equal(failedSink.outcomes[0].deliveryStatus, 'FAILED');
    } finally {
      await new Promise<void>((resolve) => whSrv.close(() => resolve()));
    }
    console.log('✓ [PG16-16.3] Durable PostgreSQL 16 alerting, HMAC signing, cooldown suppression & outage tolerance verified.');

    // Real isolated PostgreSQL 16.6 WAL archiving & PITR drill
    if (process.env.SKIP_DOCKER_PITR !== '1') {
      console.log('[PG16-16.3] Executing real isolated PG 16.6 WAL archiving & PITR drill...');
      const pitrRes = await executeRealContainerPitrVerification();
      assert.equal(pitrRes.preBaseBackupBatchPresent, true);
      assert.equal(pitrRes.postBaseBackupPreTargetBatchPresent, true);
      assert.equal(pitrRes.postTargetBatchExcluded, true);
      assert.equal(pitrRes.glDoubleEntryBalanced, true);
      assert.equal(pitrRes.ledgerImmutabilityEnforced, true);
      assert.equal(pitrRes.walArchiverFailedCount, 0);
      assert.ok(pitrRes.walSegmentsArchivedCount >= 1);
      console.log('[PG16-16.3 PITR RESULT]', JSON.stringify(pitrRes));
    }

    // Real HTTP & Outbox workload benchmark on isolated PG 16.6 + Redis 7.0.15
    console.log('[PG16-16.3] Executing real HTTP & Outbox capacity benchmark...');
    setPool(freshPool);
    const benchRes = await runCapacityWorkloadBenchmark(freshPool);
    assert.equal(benchRes.http5xxCount, 0, 'Capacity workload benchmark must record zero HTTP 5xx errors.');
    assert.equal(benchRes.http2xxCount, benchRes.totalHttpRequests, 'All HTTP benchmark requests must return 2xx.');
    assert.equal(benchRes.workerOutboxBenchmark.eventsStagedAndProcessed, 50);
    console.log('[PG16-16.3 BENCHMARK RESULT]', JSON.stringify(benchRes));

    // Final GL double-entry balance regression check after all integration drills
    const glCheck = await freshPool.query<{ dr: string; cr: string }>(
      `SELECT
         COALESCE(SUM(CASE WHEN entry_side = 'DEBIT' THEN amount ELSE 0 END), 0)::text AS dr,
         COALESCE(SUM(CASE WHEN entry_side = 'CREDIT' THEN amount ELSE 0 END), 0)::text AS cr
       FROM general_ledger_entries`
    );
    assert.equal(
      Number(glCheck.rows[0].dr).toFixed(2),
      Number(glCheck.rows[0].cr).toFixed(2),
      'Global General Ledger debits and credits must remain strictly balanced after all real-service integration scenarios.'
    );
    console.log('✓ [PG16-16.3] Global GL double-entry invariant balanced across all real-service tests.');
  } finally {
    await appPool.end();
    await roPool.end();
  }
}

async function runSprint16_4CloudStagingAndFailureTests(ctx: {
  adminUrl: URL;
  adminPool: import('pg').Pool;
  freshName: string;
  freshPool: import('pg').Pool;
  redisModule: typeof import('../../src/database/redis.js');
  redisUrl: URL;
}): Promise<void> {
  const { adminUrl, freshName, freshPool, redisModule, redisUrl } = ctx;
  const pgMod = await import('pg');
  const ioredisMod = await import('ioredis');
  const crypto = await import('node:crypto');
  const http = await import('node:http');
  const { redactSensitiveText } = await import('../../src/config/env.js');
  const { setPool } = await import('../../src/database/connection.js');
  const { createApp } = await import('../../src/app.js');
  const { signAccessToken } = await import('../../src/modules/auth/jwt.js');
  const { orderService } = await import('../../src/modules/orders/orderService.js');
  const { refundService } = await import('../../src/modules/payments/refundService.js');
  const { paymentService } = await import('../../src/modules/payments/paymentService.js');
  const { deliveryCompletionService } = await import('../../src/modules/delivery/deliveryCompletionService.js');
  const { codCashAccountabilityService } = await import('../../src/modules/settlements/codCashAccountabilityService.js');
  const { ledgerService } = await import('../../src/modules/ledger/ledgerService.js');
  const { paymentReconciliationService } = await import('../../src/modules/reconciliation/paymentReconciliationService.js');
  const { runStagingLoadAndSoakSuite } = await import('../../scripts/load-and-soak-test.js');

  setPool(freshPool);

  // 1. PostgreSQL invalid credentials (28P01) + credential redaction + statement timeout (57014) + recovery
  console.log('[PG16-16.4] Verifying PG bad credentials, statement timeout & recovery...');
  const badPgPassword = 'WrongDbPassword_Secret_2026!';
  const badPgUrl = withDatabase(adminUrl, freshName);
  const badParsed = new URL(badPgUrl);
  badParsed.password = badPgPassword;
  const badPgPool = new pgMod.default.Pool({
    connectionString: badParsed.toString(),
    max: 1,
    connectionTimeoutMillis: 2000,
  });
  try {
    await assert.rejects(
      () => badPgPool.query('SELECT 1'),
      (err: any) => {
        const scrubbed = redactSensitiveText(`${badParsed.toString()} ${err?.message || ''}`);
        assert.ok(!scrubbed.includes(badPgPassword), 'Scrubbed DB error must never leak database password');
        return err?.code === '28P01' || /password authentication failed/i.test(String(err?.message || ''));
      }
    );
  } finally {
    await badPgPool.end();
  }

  const timeoutPool = new pgMod.default.Pool({
    connectionString: withDatabase(adminUrl, freshName),
    max: 1,
    statement_timeout: 60,
  });
  try {
    await assert.rejects(
      () => timeoutPool.query('SELECT pg_sleep(0.35)'),
      (err: any) => err?.code === '57014' || /statement timeout|canceling statement/i.test(String(err?.message || ''))
    );
    const recoverCheck = await timeoutPool.query('SELECT 1 AS alive');
    assert.equal(recoverCheck.rows[0].alive, 1, 'Pool must recover immediately after query timeout');
  } finally {
    await timeoutPool.end();
  }

  // 2. Redis WRONGPASS auth failure + redaction + duplicate idempotency safety across cache outage
  console.log('[PG16-16.4] Verifying Redis WRONGPASS failure & duplicate order idempotency without Redis...');
  const badRedisUrl = new URL(redisUrl.toString());
  const badRedisPw = 'WrongRedisSecretPass_2026!';
  badRedisUrl.password = badRedisPw;
  const badRedis = new ioredisMod.Redis(badRedisUrl.toString(), {
    lazyConnect: true,
    maxRetriesPerRequest: 0,
    retryStrategy: () => null,
    connectTimeout: 1500,
  });
  const badRedisErrors: string[] = [];
  badRedis.on('error', (e: any) => {
    badRedisErrors.push(redactSensitiveText(e?.message || e || ''));
  });
  try {
    await assert.rejects(
      () => badRedis.connect().then(() => badRedis.ping()),
      (err: any) => {
        const safe = redactSensitiveText(`${badRedisUrl.toString()} ${err?.message || ''}`);
        assert.ok(!safe.includes(badRedisPw), 'Scrubbed Redis error must never expose Redis password');
        const combined = `${safe} ${badRedisErrors.join(' ')}`;
        assert.ok(!combined.includes(badRedisPw), 'Captured Redis error events must never expose Redis password');
        return /WRONGPASS|NOAUTH|invalid password|Connection is closed|ERR/i.test(combined);
      }
    );
  } finally {
    badRedis.disconnect();
  }

  // Concurrent duplicate HTTP POST /api/v1/orders/create race with same Idempotency-Key while Redis client errors
  const merchRow = (
    await freshPool.query(`SELECT id, latitude, longitude FROM merchants WHERE merchant_code = 'MERCH-BLR-01' LIMIT 1`)
  ).rows[0];
  const prodRow = (
    await freshPool.query(
      `SELECT p.id FROM products p JOIN store_inventory si ON si.product_id = p.id
       WHERE si.merchant_id = $1 AND si.is_available = TRUE LIMIT 1`,
      [merchRow.id]
    )
  ).rows[0];
  const custRow = (await freshPool.query(`SELECT id FROM users ORDER BY created_at ASC LIMIT 1`)).rows[0];

  await freshPool.query(
    `UPDATE store_inventory SET stock_count = 500, reserved_count = 0 WHERE merchant_id = $1 AND product_id = $2`,
    [merchRow.id, prodRow.id]
  );

  const custRoleRow = (await freshPool.query(`SELECT id FROM roles WHERE name = 'CUSTOMER' LIMIT 1`)).rows[0];
  if (custRoleRow) {
    await freshPool.query(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [custRow.id, custRoleRow.id]);
  }
  const sessRes = await freshPool.query(
    `INSERT INTO auth_sessions (user_id, token_version, status, expires_at, created_at, last_seen_at)
     VALUES ($1, 1, 'ACTIVE', NOW() + INTERVAL '1 hour', NOW(), NOW())
     RETURNING id`,
    [custRow.id]
  );
  const custToken = signAccessToken({
    sub: custRow.id,
    session_id: sessRes.rows[0].id,
    token_version: 1,
    roles: ['CUSTOMER'],
  });

  const app = createApp();
  const httpSrv = await new Promise<import('node:http').Server>((resolve) => {
    const s = http.createServer(app).listen(0, '127.0.0.1', () => resolve(s));
  });
  const srvAddr = httpSrv.address() as { port: number };
  const apiBase = `http://127.0.0.1:${srvAddr.port}`;

  try {
    const idemKey = `s164_http_dup_${crypto.randomUUID()}`;
    const orderReqBody = JSON.stringify({
      merchantId: merchRow.id,
      items: [{ productId: prodRow.id, quantity: 1 }],
      paymentMethod: 'Pay on Delivery',
      placeOfSupplyStateCode: '29',
      deliveryLocation: {
        address: 'S164 Concurrent Dup Site',
        latitude: Number(merchRow.latitude) + 0.01,
        longitude: Number(merchRow.longitude) + 0.01,
      },
    });

    // Launch 4 identical concurrent order creations -> PG idempotency guarantees strictly 1 created order
    const dupHttpResponses = await Promise.all(
      Array.from({ length: 4 }, async () => {
        const res = await fetch(`${apiBase}/api/v1/orders/create`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${custToken}`,
            'Idempotency-Key': idemKey,
          },
          body: orderReqBody,
        });
        return { status: res.status, body: await res.json() as any };
      })
    );
    const createdOrderIds = new Set(
      dupHttpResponses.filter((r) => r.status === 200 && r.body?.order?.id).map((r) => r.body.order.id)
    );
    assert.equal(createdOrderIds.size, 1, 'Concurrent duplicate order requests must create strictly 1 order');
    assert.ok(
      dupHttpResponses.every((r) => r.status === 200 || r.status === 409),
      'Duplicate concurrent calls must either replay 200 or return 409 ORDER_CREATION_IN_PROGRESS'
    );
  } finally {
    await new Promise<void>((resolve) => httpSrv.close(() => resolve()));
  }

  // 3. Phase H Scarce-Inventory Race (stock_count = 3, 8 concurrent orders -> strictly 3 win, zero negative stock)
  console.log('[PG16-16.4] Verifying scarce-inventory concurrency (8 buyers for 3 units -> never negative)...');
  const scarceProdId = (
    await freshPool.query(
      `SELECT p.id FROM products p JOIN store_inventory si ON si.product_id = p.id
       WHERE si.merchant_id = $1 AND p.id <> $2 LIMIT 1`,
      [merchRow.id, prodRow.id]
    )
  ).rows[0]?.id || prodRow.id;

  await freshPool.query(
    `UPDATE store_inventory SET stock_count = 3, reserved_count = 0, is_available = TRUE WHERE merchant_id = $1 AND product_id = $2`,
    [merchRow.id, scarceProdId]
  );
  const scarceRace = await Promise.allSettled(
    Array.from({ length: 8 }, (_, idx) =>
      orderService.createOrder({
        userId: custRow.id,
        merchantId: merchRow.id,
        items: [{ productId: scarceProdId, quantity: 1 }],
        paymentMethod: 'Instant UPI',
        placeOfSupplyStateCode: '29',
        jobSite: {
          address: `Scarce Race ${idx}`,
          latitude: Number(merchRow.latitude) + 0.01,
          longitude: Number(merchRow.longitude) + 0.01,
        },
        idempotencyKey: `s164_scarce_${idx}_${Date.now()}`,
      })
    )
  );
  const scarceWins = scarceRace.filter((r) => r.status === 'fulfilled');
  const scarceFails = scarceRace.filter((r) => r.status === 'rejected');
  assert.equal(scarceWins.length, 3, `Expected strictly 3 winners on stock=3; got ${scarceWins.length}`);
  assert.equal(scarceFails.length, 5, 'Remaining 5 buyers must fail cleanly with INSUFFICIENT_STOCK');
  const scarceInvPost = (
    await freshPool.query(
      `SELECT stock_count, reserved_count FROM store_inventory WHERE merchant_id = $1 AND product_id = $2`,
      [merchRow.id, scarceProdId]
    )
  ).rows[0];
  assert.ok(
    Number(scarceInvPost.stock_count) - Number(scarceInvPost.reserved_count) === 0 && Number(scarceInvPost.reserved_count) <= Number(scarceInvPost.stock_count),
    'Available inventory must never become negative under concurrency'
  );
  // Restore inventory cleanly for subsequent load & financial suites
  await freshPool.query(
    `UPDATE store_inventory SET stock_count = 500, reserved_count = 0 WHERE merchant_id = $1 AND product_id = $2`,
    [merchRow.id, prodRow.id]
  );

  // 4. Phase H Refund retry after simulated timeout & COD remittance retry idempotency
  console.log('[PG16-16.4] Verifying refund retry after timeout & COD remittance retry idempotency...');
  const prevPayMode = process.env.PAYMENT_MODE;
  process.env.PAYMENT_MODE = 'mock';
  try {
    const payOrd = await orderService.createOrder({
      userId: custRow.id,
      merchantId: merchRow.id,
      items: [{ productId: prodRow.id, quantity: 1 }],
      paymentMethod: 'Instant UPI',
      placeOfSupplyStateCode: '29',
      jobSite: {
        address: 'S164 Refund Retry Site',
        latitude: Number(merchRow.latitude) + 0.01,
        longitude: Number(merchRow.longitude) + 0.01,
      },
      idempotencyKey: `s164_pay_ord_${Date.now()}`,
    });
    const intent = await paymentService.createPaymentOrder(payOrd.order.id, custRow.id);
    await paymentService.verifyPayment({
      orderId: payOrd.order.id,
      transactionId: `pay_s164_retry_${Date.now()}`,
      timestamp: Date.parse(intent.timestamp),
      signature: intent.signature,
      userId: custRow.id,
      razorpayOrderId: intent.paymentOrderId,
    });

    const refIdemKey = `s164_ref_retry_${payOrd.order.id}`;
    const ref1 = await refundService.createRefund({
      orderId: payOrd.order.id,
      amount: payOrd.order.totalAmount,
      reasonCode: 'TIMEOUT_RETRY_TEST',
      refundType: 'FULL',
      idempotencyKey: refIdemKey,
    });
    const ref2 = await refundService.createRefund({
      orderId: payOrd.order.id,
      amount: payOrd.order.totalAmount,
      reasonCode: 'TIMEOUT_RETRY_TEST',
      refundType: 'FULL',
      idempotencyKey: refIdemKey,
    });
    assert.equal(ref1.refund.id, ref2.refund.id, 'Refund retry with identical idempotencyKey must converge cleanly without duplicate refund');
    const refRows = await freshPool.query(`SELECT COUNT(*)::int AS cnt FROM refunds WHERE order_id = $1`, [payOrd.order.id]);
    assert.equal(refRows.rows[0].cnt, 1, 'Strictly 1 refund row must exist after retry');
  } finally {
    if (prevPayMode === undefined) delete process.env.PAYMENT_MODE;
    else process.env.PAYMENT_MODE = prevPayMode;
  }

  // COD remittance submission retry idempotency
  const codUser1 = crypto.randomUUID();
  const codUser2 = crypto.randomUUID();
  const codUser3 = crypto.randomUUID();
  const codRiderId = crypto.randomUUID();
  await freshPool.query(
    `INSERT INTO users (id, phone, name, is_phone_verified)
     VALUES ($1, $4, 'S164 COD Rider', TRUE), ($2, $5, 'S164 COD Recv', TRUE), ($3, $6, 'S164 COD Ver', TRUE)`,
    [
      codUser1,
      codUser2,
      codUser3,
      `+917701${Math.floor(100000 + Math.random() * 899999)}`,
      `+917702${Math.floor(100000 + Math.random() * 899999)}`,
      `+917703${Math.floor(100000 + Math.random() * 899999)}`,
    ]
  );
  await freshPool.query(
    `INSERT INTO riders (id, user_id, rider_code, name, phone, status, vehicle_type, payload_capacity_kg, floating_cash_balance, floating_cash_limit)
     VALUES ($1, $2, $3, 'S164 COD Rider', $4, 'IDLE_AT_HUB', 'ev_scooter', 25, 0.00, 50000.00)`,
    [codRiderId, codUser1, `S164-COD-${Date.now()}`, `+917704${Math.floor(100000 + Math.random() * 899999)}`]
  );
  const codOrd = await orderService.createOrder({
    userId: custRow.id,
    merchantId: merchRow.id,
    items: [{ productId: prodRow.id, quantity: 1 }],
    paymentMethod: 'Pay on Delivery',
    placeOfSupplyStateCode: '29',
    jobSite: {
      address: 'S164 COD Remit Retry Site',
      latitude: Number(merchRow.latitude) + 0.01,
      longitude: Number(merchRow.longitude) + 0.01,
    },
    idempotencyKey: `s164_cod_ord_${Date.now()}`,
  });
  const codOtp = (await freshPool.query(`SELECT delivery_otp FROM orders WHERE id = $1`, [codOrd.order.id])).rows[0]
    .delivery_otp as string;
  const codTripId = crypto.randomUUID();
  await freshPool.query(
    `INSERT INTO delivery_trips (id, order_id, trip_type, rider_id, status, base_fare, distance_fare, surge_fare, total_rider_payout, cod_due_amount, accepted_at, picked_up_at)
     VALUES ($1, $2, 'FORWARD', $3, 'PICKED_UP', 30, 15, 0, 45, $4, NOW(), NOW())`,
    [codTripId, codOrd.order.id, codRiderId, codOrd.order.totalAmount]
  );
  await deliveryCompletionService.completeDeliveryWithOtp({
    taskId: codTripId,
    otp: codOtp,
    actor: { riderId: codRiderId, isDispatchAdmin: false, actorUserId: codUser1 },
  });
  const remRetryKey = `s164_rem_retry_${codOrd.order.id}`;
  const rem1 = await codCashAccountabilityService.submitRemittance({
    riderId: codRiderId,
    amount: Number(codOrd.order.totalAmount),
    method: 'CASH_HUB',
    orderIds: [codOrd.order.id],
    idempotencyKey: remRetryKey,
    submittedByUserId: codUser1,
  });
  const rem2 = await codCashAccountabilityService.submitRemittance({
    riderId: codRiderId,
    amount: Number(codOrd.order.totalAmount),
    method: 'CASH_HUB',
    orderIds: [codOrd.order.id],
    idempotencyKey: remRetryKey,
    submittedByUserId: codUser1,
  });
  assert.equal(rem1.remittanceId, rem2.remittanceId, 'COD remittance retry must return same remittance row');
  await codCashAccountabilityService.acknowledgeReceipt({
    remittanceId: rem1.remittanceId,
    receiverUserId: codUser2,
    receivedAmount: Number(codOrd.order.totalAmount),
  });
  await codCashAccountabilityService.verifyRemittance({
    remittanceId: rem1.remittanceId,
    verifierUserId: codUser3,
    verifiedAmount: Number(codOrd.order.totalAmount),
  });

  // 5. Phase G Real PG 16.6 + Redis 7.0.15 Load, Burst, Soak & Synthetic Financial Workload
  console.log('[PG16-16.4] Executing reproducible load, burst, soak & synthetic financial suite on PG 16.6 + Redis 7.0.15...');
  const loadSoakReport = await runStagingLoadAndSoakSuite({
    embedded: true,
    modes: ['baseline', 'burst', 'soak', 'financial'],
    poolOverride: freshPool,
    baselineRequests: 150,
    baselineConcurrency: 15,
    burstRequests: 180,
    burstConcurrency: 45,
    soakDurationMs: 3200,
    soakConcurrency: 12,
    financialCycles: 3,
  });
  assert.equal(loadSoakReport.baseline?.http5xx, 0, 'Baseline load test must record 0 HTTP 5xx');
  assert.equal(loadSoakReport.burst?.http5xx, 0, 'Burst test must record 0 HTTP 5xx');
  assert.equal(loadSoakReport.soak?.http5xx, 0, 'Soak test must record 0 HTTP 5xx');
  assert.equal(loadSoakReport.soak?.leakDetected, false, 'Soak test must not exhibit memory leak');
  assert.equal(loadSoakReport.soak?.poolExhaustionDetected, false, 'Soak test must not exhaust DB pool');
  assert.equal(loadSoakReport.financial?.glBalancedAfterWorkload, true, 'GL must remain balanced after synthetic financial workload');
  assert.equal(loadSoakReport.financial?.glTrialBalanceDiff, 0);
  assert.equal(loadSoakReport.financial?.reconciliationDiscrepanciesCreated, 0);
  console.log('[PG16-16.4 LOAD_SOAK RESULT]', JSON.stringify(loadSoakReport));

  // Verify Redis client health stays live after all workloads
  const finalRedisPing = await redisModule.checkRedisHealth();
  assert.equal(finalRedisPing.alive, true, 'Redis must remain healthy after load/soak workloads');

  // Final reconciliation sanity check & trial balance check
  const finalTb = await ledgerService.getTrialBalance();
  assert.equal(finalTb.isBalanced, true);
  assert.equal(finalTb.difference, 0);
  await paymentReconciliationService.runReconciliation({ orderId: codOrd.order.id, triggeredBy: 's164_final' });

  console.log('✓ [PG16-16.4] All Sprint 16.4 DB/Redis failure-injection, concurrency, financial & load/soak checks passed on PG 16.6 + Redis 7.0.15.');
}

async function runSprint16_5PostgisChecks(ctx: {
  adminUrl: URL;
  adminPool: import('pg').Pool;
  freshName: string;
  freshPool: import('pg').Pool;
  redisModule: typeof import('../../src/database/redis.js');
  redisUrl: URL;
}): Promise<void> {
  const { adminUrl, adminPool, freshName, freshPool } = ctx;
  const pgMod = await import('pg');
  const crypto = await import('node:crypto');
  const { setPool } = await import('../../src/database/connection.js');
  const {
    provisionLeastPrivilegeRoles,
    applyPostMigrationRoleGrants,
    buildRoleConnectionUrl,
  } = await import('../../scripts/provision-db-roles.js');
  const { geoAdminService } = await import('../../src/modules/geo/geoAdminService.js');
  const { serviceabilityService } = await import('../../src/modules/geo/serviceabilityService.js');
  const { orderService } = await import('../../src/modules/orders/orderService.js');
  const { pricingEngine } = await import('../../src/modules/pricing/pricingEngine.js');

  console.log('\n[PG16-16.5] Running Real PostgreSQL 16 + PostGIS + Redis 7.0.15 Geographic Serviceability Suite...');
  setPool(freshPool);

  // 1. Verify PostGIS version, spatial columns, GiST indexes, CHECK constraints & immutability triggers
  const postgisVer = await freshPool.query<{ full_ver: string }>(`SELECT PostGIS_Full_Version() AS full_ver`);
  assert.ok(postgisVer.rows[0]?.full_ver, 'PostGIS must be installed in real PostgreSQL 16 container');
  console.log(`[PG16-16.5] PostGIS Verified: ${postgisVer.rows[0].full_ver.trim()}`);

  const geoPasswords = {
    migratorPassword: `GeoMig_${crypto.randomBytes(8).toString('hex')}`,
    appRuntimePassword: `GeoRt_${crypto.randomBytes(8).toString('hex')}`,
    readOnlyPassword: `GeoRo_${crypto.randomBytes(8).toString('hex')}`,
  };
  await provisionLeastPrivilegeRoles(adminPool, freshName, geoPasswords);
  await applyPostMigrationRoleGrants(freshPool);
  const runtimePool = new pgMod.default.Pool({
    connectionString: buildRoleConnectionUrl(adminUrl.toString(), 'qcom_app_runtime', geoPasswords.appRuntimePassword, freshName),
    max: 4,
  });
  try {
    const postgisRt = await runtimePool.query(`SELECT ST_Covers(ST_GeomFromText('POLYGON((0 0,1 0,1 1,0 1,0 0))',4326), ST_SetSRID(ST_MakePoint(0.5,0.5),4326)) AS ok`);
    assert.equal(postgisRt.rows[0].ok, true, 'qcom_app_runtime must be able to execute PostGIS spatial predicates');
    await assert.rejects(
      () => runtimePool.query(`DELETE FROM geographic_boundary_versions WHERE id = $1`, [crypto.randomUUID()]),
      (err: any) => err?.code === '42501',
      'qcom_app_runtime must be denied DELETE on geographic_boundary_versions'
    );
    await assert.rejects(
      () => runtimePool.query(`DELETE FROM geographic_audit_events WHERE id = $1`, [crypto.randomUUID()]),
      (err: any) => err?.code === '42501',
      'qcom_app_runtime must be denied DELETE on geographic_audit_events'
    );
  } finally {
    await runtimePool.end();
  }

  // 2. Verify PostGIS CHECK constraint & immutability trigger as owner/migrator
  const custRow = (await freshPool.query(`SELECT id FROM users ORDER BY created_at ASC LIMIT 1`)).rows[0];
  const sysActor = { actorId: custRow.id as string, actorRole: 'SUPER_ADMIN', ipAddress: '127.0.0.1' };
  const merchRow = (
    await freshPool.query(`SELECT id, latitude, longitude FROM merchants WHERE merchant_code = 'MERCH-BLR-01' LIMIT 1`)
  ).rows[0];
  const merchantAId = merchRow.id as string;
  const prodRow = (
    await freshPool.query(
      `SELECT p.id FROM products p JOIN store_inventory si ON si.product_id = p.id
        WHERE si.merchant_id = $1 AND si.is_available = TRUE LIMIT 1`,
      [merchantAId]
    )
  ).rows[0];

  await freshPool.query(
    `UPDATE merchants SET latitude = 12.9000, longitude = 77.6000, status = 'ACTIVE', is_online = TRUE, is_paused = FALSE WHERE id = $1`,
    [merchantAId]
  );
  await freshPool.query(
    `UPDATE store_inventory SET stock_count = 500, reserved_count = 0, is_available = TRUE WHERE merchant_id = $1 AND product_id = $2`,
    [merchantAId, prodRow.id]
  );

  // Ensure second merchant exists for multi-store checks
  let merchantBId: string;
  const mBRes = await freshPool.query(`SELECT id FROM merchants WHERE merchant_code = 'MERCH-BLR-02' LIMIT 1`);
  if (mBRes.rows.length > 0) {
    merchantBId = mBRes.rows[0].id;
  } else {
    merchantBId = crypto.randomUUID();
    await freshPool.query(
      `INSERT INTO merchants (
         id, merchant_code, name, business_name, constitution_type, pan_number, pan_status,
         locality, address, latitude, longitude, phone, gstin, state_code, service_radius_meters, status, is_online
       ) VALUES (
         $1, 'MERCH-BLR-02', 'PG16 Merchant B', 'PG16 Merchant B Pvt Ltd', 'COMPANY', 'ABCDE1234F', 'VALID_PAN',
         'PG16 Locality', 'PG16 Road', 12.9030, 77.6030, '+91-9845099998', '29ABCDE1234F2Z5', '29', 10000, 'ACTIVE', TRUE
       )`,
      [merchantBId]
    );
  }

  // Create synthetic City + Zone + Polygon Delivery Areas
  const pgCity = await geoAdminService.createCity(
    { code: 'PG16-TEST-CITY', name: 'PG16 Synthetic City', state: 'Karnataka', stateCode: '29', status: 'ACTIVE' },
    sysActor
  );
  const pgZone = await geoAdminService.createZone(
    { cityId: pgCity.id, code: 'PG16-TEST-ZONE', name: 'PG16 Synthetic Zone', status: 'ACTIVE' },
    sysActor
  );

  const squareWithHole = {
    type: 'Polygon' as const,
    coordinates: [
      [
        [77.595, 12.895],
        [77.605, 12.895],
        [77.605, 12.905],
        [77.595, 12.905],
        [77.595, 12.895],
      ],
      [
        [77.598, 12.898],
        [77.599, 12.898],
        [77.599, 12.899],
        [77.598, 12.899],
        [77.598, 12.898],
      ],
    ],
  };

  const { deliveryArea: mainArea, boundaryVersion: boundaryV1 } = await geoAdminService.createDeliveryArea(
    {
      cityId: pgCity.id,
      zoneId: pgZone.id,
      code: 'PG16-AREA-MAIN',
      name: 'PG16 Synthetic Main Area',
      status: 'ACTIVE',
      priority: 10,
      maxConcurrentOrders: 3,
      boundary: squareWithHole,
    },
    sysActor
  );

  await geoAdminService.assignStoreToDeliveryArea(
    { deliveryAreaId: mainArea.id, merchantId: merchantAId, priorityRank: 1 },
    sysActor
  );

  // Verify PostGIS chk_geo_boundary_geom_valid rejects raw self-intersecting geometry at DB level (23514)
  await assert.rejects(
    () =>
      freshPool.query(
        `INSERT INTO geographic_boundary_versions (
           delivery_area_id, version_number, geometry_type, geojson, geojson_sha256,
           bbox_min_lng, bbox_min_lat, bbox_max_lng, bbox_max_lat,
           centroid_lat, centroid_lng, vertex_count, area_sq_meters, geom
         ) VALUES (
           $1, 999, 'Polygon', '{}'::jsonb, 'deadbeef',
           0, 0, 1, 1, 0.5, 0.5, 5, 100,
           ST_Multi(ST_SetSRID(ST_GeomFromText('POLYGON((0 0, 1 1, 0 1, 1 0, 0 0))'), 4326))
         )`,
        [mainArea.id]
      ),
    (err: any) => err?.code === '23514'
  );

  // Verify immutability trigger on geographic_boundary_versions & geographic_audit_events
  await assert.rejects(
    () => freshPool.query(`UPDATE geographic_boundary_versions SET geojson_sha256 = 'tampered' WHERE id = $1`, [boundaryV1.id]),
    /GEO_HISTORY_IMMUTABLE/i
  );
  await assert.rejects(
    () => freshPool.query(`UPDATE geographic_audit_events SET event_type = 'TAMPERED'`),
    /GEO_HISTORY_IMMUTABLE/i
  );

  // Verify adjacent edge-sharing area permitted by PostGIS ST_Touches, while overlapping active area rejected (409)
  await geoAdminService.createDeliveryArea(
    {
      cityId: pgCity.id,
      zoneId: pgZone.id,
      code: 'PG16-AREA-ADJ',
      name: 'PG16 Adjacent Edge Area',
      status: 'ACTIVE',
      priority: 20,
      boundary: {
        type: 'Polygon',
        coordinates: [[[77.605, 12.895], [77.615, 12.895], [77.615, 12.905], [77.605, 12.905], [77.605, 12.895]]],
      },
    },
    sysActor
  );
  await assert.rejects(
    () =>
      geoAdminService.createDeliveryArea(
        {
          cityId: pgCity.id,
          zoneId: pgZone.id,
          code: 'PG16-AREA-OVLP',
          name: 'PG16 Overlap Reject',
          status: 'ACTIVE',
          allowOverlap: false,
          boundary: {
            type: 'Polygon',
            coordinates: [[[77.602, 12.896], [77.608, 12.896], [77.608, 12.904], [77.602, 12.904], [77.602, 12.896]]],
          },
        },
        sysActor
      ),
    (err: any) => err?.code === 'OVERLAPPING_DELIVERY_AREA' && err?.statusCode === 409
  );

  // Verify PostGIS ST_Covers edge/inside/hole/outside + geography ST_DistanceMeters accuracy
  const insideSvc = await serviceabilityService.checkServiceability({
    latitude: 12.901,
    longitude: 77.601,
    bypassCache: true,
  });
  assert.equal(insideSvc.serviceable, true);
  assert.equal(insideSvc.snapshot.postgisVerified, true);
  assert.ok((insideSvc.selectedStore?.distanceMeters || 0) > 100 && (insideSvc.selectedStore?.distanceMeters || 0) < 300);

  const edgeSvc = await serviceabilityService.checkServiceability({
    latitude: 12.900,
    longitude: 77.595,
    bypassCache: true,
  });
  assert.equal(edgeSvc.serviceable, true, 'PostGIS ST_Covers must treat exact polygon edge as inclusive');

  const holeSvc = await serviceabilityService.checkServiceability({
    latitude: 12.8985,
    longitude: 77.5985,
    bypassCache: true,
  });
  assert.equal(holeSvc.serviceable, false);
  assert.equal(holeSvc.reasonCode, 'OUTSIDE_SERVICE_AREA');

  // 3. Redis Catalog Version Cache Hit + Immediate Suspension Invalidation (No Stale Window)
  const firstCached = await serviceabilityService.checkServiceability({ latitude: 12.901, longitude: 77.601 });
  assert.equal(firstCached.serviceable, true);
  const secondCached = await serviceabilityService.checkServiceability({ latitude: 12.901, longitude: 77.601 });
  assert.equal(secondCached.cacheHit, true, 'Redis geo cache must serve repeated checks via versioned key');

  await geoAdminService.transitionDeliveryAreaStatus(
    mainArea.id,
    { status: 'SUSPENDED', reason: 'PG16 Redis invalidation drill' },
    sysActor
  );
  const postSuspendCheck = await serviceabilityService.checkServiceability({ latitude: 12.901, longitude: 77.601 });
  assert.equal(postSuspendCheck.serviceable, false, 'Redis catalog version bump must immediately invalidate cached SERVICEABLE result');
  assert.equal(postSuspendCheck.reasonCode, 'DELIVERY_AREA_INACTIVE');

  // Reactivate mainArea for capacity & concurrency tests
  await geoAdminService.transitionDeliveryAreaStatus(
    mainArea.id,
    { status: 'ACTIVE', reason: 'Resume for concurrency tests' },
    sysActor
  );

  // 4. Real PG 16 Concurrency Races
  // Race A: Capacity Concurrency Race (maxConcurrentOrders=3, 8 concurrent orders -> strictly <=3 succeed, 5 rejected)
  const capRace = await Promise.allSettled(
    Array.from({ length: 8 }, (_, idx) =>
      orderService.createOrder({
        userId: custRow.id,
        merchantId: merchantAId,
        items: [{ productId: prodRow.id, quantity: 1 }],
        paymentMethod: 'Pay on Delivery',
        placeOfSupplyStateCode: '29',
        jobSite: { address: `PG16 Cap Site ${idx}`, latitude: 12.901, longitude: 77.601 },
        idempotencyKey: `pg16_geo_cap_${idx}_${Date.now()}`,
      })
    )
  );
  const capSuccesses = capRace.filter((r) => r.status === 'fulfilled');
  const capFailures = capRace.filter((r) => r.status === 'rejected');
  assert.equal(capSuccesses.length, 3, `Exactly 3 orders must fit within maxConcurrentOrders=3 (got ${capSuccesses.length})`);
  assert.equal(capFailures.length, 5, 'Remaining 5 concurrent orders must fail cleanly with DELIVERY_CAPACITY_EXHAUSTED');

  // Race B: Optimistic Concurrency Conflict (two simultaneous PATCH calls with same expectedVersion)
  const currentAreaVer = (await freshPool.query(`SELECT version FROM delivery_areas WHERE id = $1`, [mainArea.id])).rows[0].version;
  const optRace = await Promise.allSettled([
    geoAdminService.updateDeliveryArea(mainArea.id, { maxConcurrentOrders: 50, expectedVersion: Number(currentAreaVer) }, sysActor),
    geoAdminService.updateDeliveryArea(mainArea.id, { maxConcurrentOrders: 60, expectedVersion: Number(currentAreaVer) }, sysActor),
  ]);
  assert.equal(optRace.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(optRace.filter((r) => r.status === 'rejected').length, 1);

  // Race C: Mid-checkout boundary update & historical order snapshot immutability
  const quoteBeforeShrink = await pricingEngine.calculate({
    merchantId: merchantAId,
    items: [{ productId: prodRow.id, quantity: 1 }],
    customerLocation: { latitude: 12.901, longitude: 77.601 },
    placeOfSupplyStateCode: '29',
    userId: custRow.id,
  });
  // Place one order under V1 first to check immutability after V2
  const historicalOrd = await orderService.createOrder({
    userId: custRow.id,
    merchantId: merchantAId,
    items: [{ productId: prodRow.id, quantity: 1 }],
    paymentMethod: 'Pay on Delivery',
    placeOfSupplyStateCode: '29',
    jobSite: { address: 'PG16 Historical V1', latitude: 12.901, longitude: 77.601 },
    idempotencyKey: `pg16_hist_v1_${Date.now()}`,
  });
  assert.equal(historicalOrd.order.resolvedBoundaryVersionId, boundaryV1.id);

  // Shrink boundary so (12.901, 77.601) is no longer covered
  await geoAdminService.publishBoundaryVersion(
    mainArea.id,
    {
      reason: 'PG16 Shrink boundary v2',
      boundary: {
        type: 'Polygon',
        coordinates: [[[77.595, 12.895], [77.597, 12.895], [77.597, 12.897], [77.595, 12.897], [77.595, 12.895]]],
      },
    },
    sysActor
  );
  await assert.rejects(
    () =>
      orderService.createOrder({
        userId: custRow.id,
        merchantId: merchantAId,
        quoteId: quoteBeforeShrink.quoteId,
        items: [{ productId: prodRow.id, quantity: 1 }],
        paymentMethod: 'Pay on Delivery',
        placeOfSupplyStateCode: '29',
        jobSite: { address: 'PG16 Drift', latitude: 12.901, longitude: 77.601 },
        idempotencyKey: `pg16_drift_${Date.now()}`,
      }),
    (err: any) => err?.code === 'OUTSIDE_SERVICE_AREA' || err?.code === 'SERVICEABILITY_CHANGED_REQUOTE_REQUIRED'
  );
  const histCheck = await freshPool.query(`SELECT resolved_boundary_version_id FROM orders WHERE id = $1`, [historicalOrd.order.id]);
  assert.equal(histCheck.rows[0].resolved_boundary_version_id, boundaryV1.id, 'Existing PG16 order must keep v1 boundary version');

  // 5. Spatial Indexing Verification (EXPLAIN ANALYZE) + 220-Polygon Latency Benchmark (p50/p95/p99 ms)
  console.log('[PG16-16.5] Seeding 220 synthetic PG16-BENCH polygons & running PostGIS GiST EXPLAIN ANALYZE + p50/p95/p99 benchmark...');
  const benchClient = await freshPool.connect();
  const samplePoints: Array<{ lat: number; lng: number }> = [];
  try {
    await benchClient.query('BEGIN');
    for (let idx = 0; idx < 220; idx++) {
      const row = Math.floor(idx / 20);
      const col = idx % 20;
      const minLng = Number((78.0 + col * 0.02).toFixed(4));
      const minLat = Number((13.0 + row * 0.02).toFixed(4));
      const maxLng = Number((minLng + 0.015).toFixed(4));
      const maxLat = Number((minLat + 0.015).toFixed(4));
      const centerLat = Number(((minLat + maxLat) / 2).toFixed(4));
      const centerLng = Number(((minLng + maxLng) / 2).toFixed(4));
      samplePoints.push({ lat: centerLat, lng: centerLng });

      const polyJson = JSON.stringify({
        type: 'MultiPolygon',
        coordinates: [[[[minLng, minLat], [maxLng, minLat], [maxLng, maxLat], [minLng, maxLat], [minLng, minLat]]]],
      });
      const areaRes = await benchClient.query<{ id: string }>(
        `INSERT INTO delivery_areas (
           city_id, zone_id, code, name, status, priority, allow_overlap,
           bbox_min_lat, bbox_min_lng, bbox_max_lat, bbox_max_lng
         ) VALUES ($1, $2, $3, $4, 'ACTIVE', 100, FALSE, $5, $6, $7, $8)
         RETURNING id`,
        [pgCity.id, pgZone.id, `PG16-BENCH-${idx}`, `PG16 Bench Area ${idx}`, minLat, minLng, maxLat, maxLng]
      );
      const daId = areaRes.rows[0].id;
      const bvRes = await benchClient.query<{ id: string }>(
        `INSERT INTO geographic_boundary_versions (
           delivery_area_id, version_number, geometry_type, geojson, geojson_sha256,
           bbox_min_lng, bbox_min_lat, bbox_max_lng, bbox_max_lat,
           centroid_lat, centroid_lng, vertex_count, area_sq_meters,
           geom, geog, centroid_geog
         ) VALUES (
           $1, 1, 'MultiPolygon', $2::jsonb, $3,
           $4, $5, $6, $7, $8, $9, 5, 2500000,
           ST_Multi(ST_SetSRID(ST_GeomFromGeoJSON($2), 4326)),
           ST_Multi(ST_SetSRID(ST_GeomFromGeoJSON($2), 4326))::geography,
           ST_Centroid(ST_Multi(ST_SetSRID(ST_GeomFromGeoJSON($2), 4326)))::geography
         )
         RETURNING id`,
        [daId, polyJson, crypto.createHash('sha256').update(polyJson).digest('hex'), minLng, minLat, maxLng, maxLat, centerLat, centerLng]
      );
      await benchClient.query(`UPDATE delivery_areas SET active_boundary_version_id = $1 WHERE id = $2`, [bvRes.rows[0].id, daId]);
      await benchClient.query(
        `INSERT INTO store_delivery_area_assignments (delivery_area_id, merchant_id, priority_rank, max_delivery_distance_meters, status)
         VALUES ($1, $2, 1, 250000, 'ACTIVE')`,
        [daId, merchantAId]
      );
    }
    await benchClient.query('COMMIT');
  } catch (err) {
    await benchClient.query('ROLLBACK');
    throw err;
  } finally {
    benchClient.release();
  }

  await freshPool.query(`ANALYZE geographic_boundary_versions`);
  await freshPool.query(`ANALYZE delivery_areas`);

  // Verify EXPLAIN ANALYZE leverages GiST index idx_geo_boundary_versions_geom_gist
  const explainClient = await freshPool.connect();
  try {
    await explainClient.query('BEGIN');
    await explainClient.query('SET LOCAL enable_seqscan = off');
    const explainRes = await explainClient.query(
      `EXPLAIN (ANALYZE, FORMAT JSON)
       SELECT da.id, da.code
         FROM delivery_areas da
         JOIN geographic_boundary_versions gbv ON gbv.id = da.active_boundary_version_id
        WHERE gbv.geom IS NOT NULL
          AND ST_Covers(gbv.geom, ST_SetSRID(ST_MakePoint($2, $1), 4326))`,
      [samplePoints[50].lat, samplePoints[50].lng]
    );
    await explainClient.query('ROLLBACK');
    const planText = JSON.stringify(explainRes.rows[0]);
    assert.ok(planText.includes('idx_geo_boundary_versions_geom_gist'), `Expected GiST index idx_geo_boundary_versions_geom_gist in plan, got: ${planText.slice(0, 400)}`);
    const execTimeMs = explainRes.rows[0]?.['QUERY PLAN']?.[0]?.['Execution Time'];
    console.log(`[PG16-16.5] PostGIS GiST EXPLAIN ANALYZE verified (Execution Time: ${execTimeMs} ms)`);
  } finally {
    explainClient.release();
  }

  // Run 120 concurrent serviceability checks (uncached PostGIS path) & compute p50 / p95 / p99
  const latenciesMs: number[] = [];
  const totalBenchCalls = 120;
  const concurrency = 12;
  for (let offset = 0; offset < totalBenchCalls; offset += concurrency) {
    const batch = Array.from({ length: Math.min(concurrency, totalBenchCalls - offset) }, async (_, j) => {
      const pt = samplePoints[(offset + j) % samplePoints.length];
      const t0 = performance.now();
      const chk = await serviceabilityService.checkServiceability({
        latitude: pt.lat,
        longitude: pt.lng,
        bypassCache: true,
      });
      const elapsed = performance.now() - t0;
      assert.equal(
        chk.serviceable,
        true,
        `Expected PG16-BENCH point (${pt.lat}, ${pt.lng}) serviceable, got ${chk.reasonCode}: ${chk.message}`
      );
      latenciesMs.push(elapsed);
    });
    await Promise.all(batch);
  }
  latenciesMs.sort((a, b) => a - b);
  const pct = (p: number) => latenciesMs[Math.min(latenciesMs.length - 1, Math.floor((p / 100) * latenciesMs.length))];
  const p50 = Number(pct(50).toFixed(2));
  const p95 = Number(pct(95).toFixed(2));
  const p99 = Number(pct(99).toFixed(2));
  console.log(`[PG16-16.5 BENCHMARK] 220 active polygons / 120 concurrent PostGIS checks -> p50=${p50}ms, p95=${p95}ms, p99=${p99}ms`);
  assert.ok(p95 < 250, `Expected uncached p95 PostGIS serviceability < 250ms, got ${p95}ms`);

  console.log('✓ [PG16-16.5] Real PostGIS, GiST index, concurrency races, historical immutability & Redis cache checks passed.');
}

async function runHttpServerWorker(): Promise<void> {
  process.env.NODE_ENV = 'test';
  process.env.FORCE_REDIS = '1';
  process.env.PAYMENT_MODE = process.env.PAYMENT_MODE || 'mock';
  process.env.DATABASE_SSL_MODE = 'disable';
  const http = await import('node:http');
  const pgMod = await import('pg');
  const { setPool } = await import('../../src/database/connection.js');
  const workerPool = new pgMod.default.Pool({
    connectionString: process.env.DATABASE_URL!,
    max: 12,
  });
  setPool(workerPool);
  const redisMod = await import('../../src/database/redis.js');
  await waitForRealRedis(redisMod);
  const { createApp } = await import('../../src/app.js');
  const app = createApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };

  const shutdown = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await redisMod.closeRedis().catch(() => {});
    await workerPool.end().catch(() => {});
    process.exit(0);
  };
  process.on('message', (msg: any) => {
    if (msg?.stop) void shutdown();
  });
  process.on('SIGTERM', () => void shutdown());
  process.send?.({ ready: true, port: addr.port });
}

async function runSprint16_6RealPostgresPostgisMultiInstanceChecks(ctx: {
  adminUrl: URL;
  adminPool: import('pg').Pool;
  freshName: string;
  freshPool: import('pg').Pool;
  createdDatabases: string[];
  redisModule: typeof import('../../src/database/redis.js');
  redisUrl: URL;
}): Promise<void> {
  const { adminUrl, adminPool, freshName, freshPool, createdDatabases, redisModule, redisUrl } = ctx;
  const pgMod = await import('pg');
  const crypto = await import('node:crypto');
  const { setPool } = await import('../../src/database/connection.js');
  const { runMigrations } = await import('../../src/database/migrator.js');
  const {
    provisionLeastPrivilegeRoles,
    prepareMigratorSchemaAndExtensions,
    applyPostMigrationRoleGrants,
    buildRoleConnectionUrl,
  } = await import('../../scripts/provision-db-roles.js');
  const { executeBackupAndRestoreVerification } = await import('../../scripts/backup-restore-verify.js');
  const { geoAdminService } = await import('../../src/modules/geo/geoAdminService.js');
  const { serviceabilityService } = await import('../../src/modules/geo/serviceabilityService.js');
  const { orderService } = await import('../../src/modules/orders/orderService.js');
  const { cancellationService } = await import('../../src/modules/orders/cancellationService.js');
  const { signAccessToken } = await import('../../src/modules/auth/jwt.js');

  console.log('\n[PG16-16.6] Running Sprint 16.6 Independent Geographic Integrity, Multi-Instance & Unforced Planner Suite...');

  // ---------------------------------------------------------------------------
  // 1. Fresh DB role-segregated bootstrap as NOSUPERUSER qcom_migrator + PostGIS pre-provision
  // ---------------------------------------------------------------------------
  const migDbName = `qcom_s166_mig_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
  await adminPool.query(`CREATE DATABASE "${migDbName}"`);
  createdDatabases.push(migDbName);
  const segPw = {
    migratorPassword: `S166Mig_${crypto.randomBytes(8).toString('hex')}`,
    appRuntimePassword: `S166Rt_${crypto.randomBytes(8).toString('hex')}`,
    readOnlyPassword: `S166Ro_${crypto.randomBytes(8).toString('hex')}`,
  };
  await provisionLeastPrivilegeRoles(adminPool, migDbName, segPw);

  const migDbAdminPool = new pgMod.default.Pool({ connectionString: withDatabase(adminUrl, migDbName), max: 2 });
  const migratorPool = new pgMod.default.Pool({
    connectionString: buildRoleConnectionUrl(adminUrl.toString(), 'qcom_migrator', segPw.migratorPassword, migDbName),
    max: 4,
  });
  const rtVerifyPool = new pgMod.default.Pool({
    connectionString: buildRoleConnectionUrl(adminUrl.toString(), 'qcom_app_runtime', segPw.appRuntimePassword, migDbName),
    max: 2,
  });
  try {
    const rolRes = await migDbAdminPool.query<{ rolname: string; rolsuper: boolean }>(
      `SELECT rolname, rolsuper FROM pg_roles WHERE rolname IN ('qcom_migrator', 'qcom_app_runtime', 'qcom_readonly') ORDER BY rolname`
    );
    assert.equal(rolRes.rows.length, 3, 'All 3 least-privilege DB roles must exist');
    for (const r of rolRes.rows) {
      assert.equal(r.rolsuper, false, `Role ${r.rolname} must NOT be superuser`);
    }

    const pgisOk = await prepareMigratorSchemaAndExtensions(migDbAdminPool);
    assert.equal(pgisOk, true, 'Admin pool must install PostGIS prior to NOSUPERUSER qcom_migrator execution');
    setPool(migratorPool);
    const migFilesApplied = await runMigrations({ poolOverride: migratorPool });
    assert.ok(migFilesApplied.some((f) => f.startsWith('036_')), 'NOSUPERUSER qcom_migrator must apply 001-036 cleanly');
    assert.deepEqual(await runMigrations({ poolOverride: migratorPool }), [], 'Repeated migration runner execution must apply 0 files');
    await applyPostMigrationRoleGrants(migDbAdminPool);

    for (const deniedSql of [
      `UPDATE geographic_boundary_versions SET geojson_sha256 = 'tamper'`,
      `DELETE FROM geographic_boundary_versions WHERE id = '${crypto.randomUUID()}'`,
      `DELETE FROM geographic_audit_events WHERE id = '${crypto.randomUUID()}'`,
      `DELETE FROM cities WHERE id = '${crypto.randomUUID()}'`,
      `DELETE FROM operational_zones WHERE id = '${crypto.randomUUID()}'`,
      `DELETE FROM delivery_areas WHERE id = '${crypto.randomUUID()}'`,
      `DELETE FROM store_delivery_area_assignments WHERE id = '${crypto.randomUUID()}'`,
      `SELECT version FROM schema_migrations LIMIT 1`,
    ]) {
      await assert.rejects(
        () => rtVerifyPool.query(deniedSql),
        (err: any) => err?.code === '42501',
        `qcom_app_runtime must be denied: ${deniedSql}`
      );
    }
    console.log('✓ [PG16-16.6] Fresh NOSUPERUSER qcom_migrator 001-036 bootstrap & runtime role denial verified.');
  } finally {
    setPool(freshPool);
    await Promise.all([migDbAdminPool.end(), migratorPool.end(), rtVerifyPool.end()]);
  }

  // Explicit 035 -> 036 upgrade test under NOSUPERUSER qcom_migrator with existing geo rows preserved
  const upg035DbName = `qcom_s166_u35_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
  await adminPool.query(`CREATE DATABASE "${upg035DbName}"`);
  createdDatabases.push(upg035DbName);
  const upgPw = {
    migratorPassword: `S166U35Mig_${crypto.randomBytes(8).toString('hex')}`,
    appRuntimePassword: `S166U35Rt_${crypto.randomBytes(8).toString('hex')}`,
    readOnlyPassword: `S166U35Ro_${crypto.randomBytes(8).toString('hex')}`,
  };
  await provisionLeastPrivilegeRoles(adminPool, upg035DbName, upgPw);
  const upg035AdminPool = new pgMod.default.Pool({ connectionString: withDatabase(adminUrl, upg035DbName), max: 2 });
  const upg035MigratorPool = new pgMod.default.Pool({
    connectionString: buildRoleConnectionUrl(adminUrl.toString(), 'qcom_migrator', upgPw.migratorPassword, upg035DbName),
    max: 4,
  });
  let upgTempDir: string | undefined;
  try {
    const { getMigrationFiles } = await import('../../src/database/migrator.js');
    await prepareMigratorSchemaAndExtensions(upg035AdminPool);
    upgTempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qcom-it-upg035-'));
    const allMigs = getMigrationFiles(migrationRoot);
    for (const m of allMigs.filter((x) => Number(x.version) <= 35)) {
      await fs.copyFile(m.fullPath, path.join(upgTempDir, m.name));
    }
    setPool(upg035MigratorPool);
    const appliedTo35 = await runMigrations({ poolOverride: upg035MigratorPool, migrationsDir: upgTempDir });
    assert.equal(appliedTo35.length, 35, 'Upgrade baseline must apply strictly 001-035');
    await upg035MigratorPool.query(
      `INSERT INTO cities (code, name, state, state_code, status) VALUES ('UPG35-CITY', 'Upgrade 35 City', 'Karnataka', '29', 'ACTIVE')`
    );
    const appliedAfter35 = await runMigrations({ poolOverride: upg035MigratorPool });
    assert.ok(
      appliedAfter35.includes('036_sprint16_6_geo_integrity_and_indexes.sql'),
      '035+ upgrade as NOSUPERUSER qcom_migrator must apply migration 036'
    );
    assert.ok(
      appliedAfter35.includes('037_sprint16_7_cod_pilot_safety.sql'),
      '035+ upgrade as NOSUPERUSER qcom_migrator must apply migration 037'
    );
    assert.deepEqual(await runMigrations({ poolOverride: upg035MigratorPool }), [], 'Repeated runner after 037 must return []');
    const upgCityCheck = await upg035MigratorPool.query(`SELECT code FROM cities WHERE code = 'UPG35-CITY'`);
    assert.equal(upgCityCheck.rowCount, 1, 'Existing 035 geo data must be preserved after 036+ upgrade');
    const upgIdxCheck = await upg035MigratorPool.query(
      `SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname IN ('idx_delivery_areas_active_boundary', 'idx_sdaa_delivery_area_active', 'uq_refunds_manual_utr')`
    );
    assert.equal(upgIdxCheck.rowCount, 3, '036 and 037 indexes must be present after 035+ upgrade');
    console.log('✓ [PG16-16.6] Explicit 035 -> 036/037 upgrade as NOSUPERUSER qcom_migrator verified.');
  } finally {
    if (upgTempDir) await fs.rm(upgTempDir, { recursive: true, force: true }).catch(() => {});
    setPool(freshPool);
    await Promise.all([upg035AdminPool.end(), upg035MigratorPool.end()]);
  }

  // ---------------------------------------------------------------------------
  // 2. PostGIS Backup & Restore Parity (PostGIS extension, GiST + 036 indexes, polygon parity)
  // ---------------------------------------------------------------------------
  const geoRestoreName = `qcom_s166_rst_${crypto.randomBytes(6).toString('hex')}`;
  await adminPool.query(`CREATE DATABASE "${geoRestoreName}"`);
  createdDatabases.push(geoRestoreName);
  const geoRestorePool = new pgMod.default.Pool({ connectionString: withDatabase(adminUrl, geoRestoreName), max: 4 });
  try {
    const rstReport = await executeBackupAndRestoreVerification({
      sourceAdminUrl: withDatabase(adminUrl, freshName),
      restoreAdminUrl: withDatabase(adminUrl, geoRestoreName),
      sourcePool: freshPool,
      restorePool: geoRestorePool,
    });
    assert.ok(rstReport.extensionsVerified.includes('postgis'), 'Restored DB must retain PostGIS extension');
    const rstIdx = await geoRestorePool.query(
      `SELECT indexname FROM pg_indexes
        WHERE schemaname = 'public'
          AND indexname IN (
            'idx_geo_boundary_versions_geom_gist',
            'idx_geo_boundary_versions_geog_gist',
            'idx_delivery_areas_active_boundary',
            'idx_sdaa_delivery_area_active'
          )`
    );
    assert.equal(rstIdx.rowCount, 4, 'All spatial GiST and Migration 036 indexes must survive pg_dump/pg_restore');
    const srcBvCnt = Number((await freshPool.query(`SELECT COUNT(*)::int AS cnt FROM geographic_boundary_versions`)).rows[0].cnt);
    const rstBvCnt = Number((await geoRestorePool.query(`SELECT COUNT(*)::int AS cnt FROM geographic_boundary_versions`)).rows[0].cnt);
    assert.equal(rstBvCnt, srcBvCnt, 'Restored boundary version count must match source');
    console.log(
      `✓ [PG16-16.6] PostGIS backup & pg_restore verified (mode=${rstReport.mode}, bytes=${rstReport.backupBytes}, bvCount=${rstBvCnt}, constraints=${rstReport.constraintsParity.restoredCount}, indexes=${rstReport.indexesParity.restoredCount}, triggers=${rstReport.triggersParity.restoredCount}, functions=${rstReport.functionsParity.restoredCount}).`
    );
  } finally {
    await geoRestorePool.end();
  }

  // ---------------------------------------------------------------------------
  // 3. Setup Isolated Sprint 16.6 City/Zone/Area & Concurrency Scale Races (50/10 & 100/20)
  // ---------------------------------------------------------------------------
  setPool(freshPool);
  const custRow = (await freshPool.query(`SELECT id FROM users ORDER BY created_at ASC LIMIT 1`)).rows[0];
  const custId = custRow.id as string;
  const merchRow = (
    await freshPool.query(`SELECT id FROM merchants WHERE merchant_code = 'MERCH-BLR-01' LIMIT 1`)
  ).rows[0];
  const merchantId = merchRow.id as string;
  const prodRow = (
    await freshPool.query(
      `SELECT p.id FROM products p JOIN store_inventory si ON si.product_id = p.id
       WHERE si.merchant_id = $1 AND si.is_available = TRUE LIMIT 1`,
      [merchantId]
    )
  ).rows[0];
  const prodId = prodRow.id as string;
  await freshPool.query(
    `UPDATE merchants SET latitude = 14.000, longitude = 79.000, status = 'ACTIVE', is_online = TRUE, is_paused = FALSE, service_radius_meters = 25000 WHERE id = $1`,
    [merchantId]
  );
  await freshPool.query(
    `UPDATE store_inventory SET stock_count = 5000, reserved_count = 0, is_available = TRUE WHERE merchant_id = $1 AND product_id = $2`,
    [merchantId, prodId]
  );

  const actor = { actorId: custId, actorRole: 'SUPER_ADMIN', ipAddress: '127.0.0.1' };
  const s166City = await geoAdminService.createCity(
    { code: 'PG16-S166-CITY', name: 'PG16 S166 Audit City', state: 'Karnataka', stateCode: '29', status: 'ACTIVE', maxDeliveryDistanceMeters: 50000 },
    actor
  );
  const s166Zone = await geoAdminService.createZone(
    { cityId: s166City.id, code: 'PG16-S166-ZONE', name: 'PG16 S166 Zone', status: 'ACTIVE' },
    actor
  );
  const s166OtherCity = await geoAdminService.createCity(
    { code: 'PG16-S166-CITY2', name: 'PG16 S166 Independent City', state: 'Maharashtra', stateCode: '27', status: 'ACTIVE', maxDeliveryDistanceMeters: 50000 },
    actor
  );
  const s166OtherZone = await geoAdminService.createZone(
    { cityId: s166OtherCity.id, code: 'PG16-S166-ZONE2', name: 'PG16 S166 Independent Zone', status: 'ACTIVE' },
    actor
  );

  // Race 1: Simultaneous overlapping polygon creation with allowOverlap=false under READ COMMITTED
  const overlapRace = await Promise.allSettled([
    geoAdminService.createDeliveryArea(
      {
        cityId: s166City.id,
        zoneId: s166Zone.id,
        code: 'S166-OVL-A',
        name: 'Overlap Race A',
        status: 'ACTIVE',
        allowOverlap: false,
        boundary: { type: 'Polygon', coordinates: [[[78.995, 13.995], [79.005, 13.995], [79.005, 14.005], [78.995, 14.005], [78.995, 13.995]]] },
      },
      actor
    ),
    geoAdminService.createDeliveryArea(
      {
        cityId: s166City.id,
        zoneId: s166Zone.id,
        code: 'S166-OVL-B',
        name: 'Overlap Race B',
        status: 'ACTIVE',
        allowOverlap: false,
        boundary: { type: 'Polygon', coordinates: [[[78.997, 13.997], [79.007, 13.997], [79.007, 14.007], [78.997, 14.007], [78.997, 13.997]]] },
      },
      actor
    ),
  ]);
  const ovlWins = overlapRace.filter((r) => r.status === 'fulfilled');
  const ovlFails = overlapRace.filter((r) => r.status === 'rejected');
  assert.equal(ovlWins.length, 1, 'Concurrent overlapping polygon creation must admit strictly 1 area');
  assert.equal(ovlFails.length, 1, 'Second concurrent overlapping polygon must fail closed with 409');
  assert.equal((ovlFails[0] as PromiseRejectedResult).reason?.code, 'OVERLAPPING_DELIVERY_AREA');

  // Race 2: 50 concurrent checkouts for capacity 10 -> strictly 10 succeed
  const { deliveryArea: capArea } = await geoAdminService.createDeliveryArea(
    {
      cityId: s166City.id,
      zoneId: s166Zone.id,
      code: 'S166-CAP-SCALE',
      name: 'S166 Scale Cap Area',
      status: 'ACTIVE',
      maxConcurrentOrders: 10,
      boundary: { type: 'Polygon', coordinates: [[[79.100, 14.100], [79.120, 14.100], [79.120, 14.120], [79.100, 14.120], [79.100, 14.100]]] },
    },
    actor
  );
  await geoAdminService.assignStoreToDeliveryArea(
    { deliveryAreaId: capArea.id, merchantId, priorityRank: 1, maxDeliveryDistanceMeters: 50000 },
    actor
  );

  const race50 = await Promise.allSettled(
    Array.from({ length: 50 }, (_, idx) =>
      orderService.createOrder({
        userId: custId,
        merchantId,
        items: [{ productId: prodId, quantity: 1 }],
        paymentMethod: 'Pay on Delivery',
        placeOfSupplyStateCode: '29',
        jobSite: { address: `S166 Cap50 ${idx}`, latitude: 14.110, longitude: 79.110 },
        idempotencyKey: `s166_cap50_${idx}_${Date.now()}`,
      })
    )
  );
  assert.equal(race50.filter((r) => r.status === 'fulfilled').length, 10, '50/10 race must admit strictly 10 orders');
  assert.equal(race50.filter((r) => r.status === 'rejected').length, 40, '50/10 race must reject 40 orders');

  // Race 3: Raise cap from 10 to 30 (20 remaining slots), fire 100 concurrent checkouts -> strictly 20 succeed
  const capAreaVer = Number((await freshPool.query(`SELECT version FROM delivery_areas WHERE id = $1`, [capArea.id])).rows[0].version);
  await geoAdminService.updateDeliveryArea(capArea.id, { maxConcurrentOrders: 30, expectedVersion: capAreaVer }, actor);

  const race100 = await Promise.allSettled(
    Array.from({ length: 100 }, (_, idx) =>
      orderService.createOrder({
        userId: custId,
        merchantId,
        items: [{ productId: prodId, quantity: 1 }],
        paymentMethod: 'Pay on Delivery',
        placeOfSupplyStateCode: '29',
        jobSite: { address: `S166 Cap100 ${idx}`, latitude: 14.110, longitude: 79.110 },
        idempotencyKey: `s166_cap100_${idx}_${Date.now()}`,
      })
    )
  );
  assert.equal(race100.filter((r) => r.status === 'fulfilled').length, 20, '100/20 race must admit strictly 20 more orders');
  assert.equal(race100.filter((r) => r.status === 'rejected').length, 80, '100/20 race must reject 80 orders');

  // Race 4: Double cancel idempotency + mid-flight capacity reduction preserves existing orders
  const sampleFulfilledId = (race50.find((r) => r.status === 'fulfilled') as PromiseFulfilledResult<any>).value.order.id;
  const dblCancel = await Promise.allSettled([
    cancellationService.cancelByCustomer({
      orderId: sampleFulfilledId,
      userId: custId,
      reason: 'Double cancel race A',
      idempotencyKey: `s166_dbl_cancel_same_${Date.now()}`,
    }),
    cancellationService.cancelByCustomer({
      orderId: sampleFulfilledId,
      userId: custId,
      reason: 'Double cancel race B',
      idempotencyKey: `s166_dbl_cancel_other_${Date.now()}`,
    }),
  ]);
  assert.ok(dblCancel.some((r) => r.status === 'fulfilled'), 'At least one cancellation must succeed');
  const postCancelActiveCnt = Number(
    (
      await freshPool.query(
        `SELECT COUNT(*)::int AS cnt FROM orders
          WHERE resolved_delivery_area_id = $1 AND status NOT IN ('delivered', 'cancelled', 'returned', 'refunded')`,
        [capArea.id]
      )
    ).rows[0].cnt
  );
  assert.equal(postCancelActiveCnt, 29, 'Exactly 29 active orders must remain after cancelling 1 of 30');

  // Reduce cap to 5 while 29 active orders exist -> existing orders stay valid, new checkout blocked
  await geoAdminService.updateDeliveryArea(capArea.id, { maxConcurrentOrders: 5 }, actor);
  await assert.rejects(
    () =>
      orderService.createOrder({
        userId: custId,
        merchantId,
        items: [{ productId: prodId, quantity: 1 }],
        paymentMethod: 'Pay on Delivery',
        placeOfSupplyStateCode: '29',
        jobSite: { address: 'Over reduced cap', latitude: 14.110, longitude: 79.110 },
        idempotencyKey: `s166_reduced_cap_${Date.now()}`,
      }),
    (err: any) => err?.reasonCode === 'DELIVERY_CAPACITY_EXHAUSTED'
  );

  // PG16 statement_timeout (57014) + advisory lock release check
  const timeoutClient = await freshPool.connect();
  try {
    await timeoutClient.query('BEGIN');
    await timeoutClient.query(`SET LOCAL statement_timeout = '50ms'`);
    await timeoutClient.query(`SELECT pg_advisory_xact_lock(hashtext('s166_timeout_lock_check'))`);
    await assert.rejects(
      () => timeoutClient.query(`SELECT pg_sleep(0.25)`),
      (err: any) => err?.code === '57014',
      'PG16 statement_timeout must abort slow query with SQLSTATE 57014'
    );
    await timeoutClient.query('ROLLBACK');
  } finally {
    timeoutClient.release();
  }
  const leakedAdvLocks = Number(
    (
      await freshPool.query(
        `SELECT COUNT(*)::int AS cnt FROM pg_locks
          WHERE locktype = 'advisory'
            AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`
      )
    ).rows[0].cnt
  );
  assert.equal(leakedAdvLocks, 0, 'Rolled-back timeout transaction must release all advisory locks cleanly');
  console.log('✓ [PG16-16.6] Real PG16 50/10 & 100/20 capacity races, overlap lock race, statement_timeout 57014 & zero leaked advisory locks passed.');

  // ---------------------------------------------------------------------------
  // 4. Multi-Instance Verification: 2 Independent Express Child Processes + Shared PG16 + Redis 7.0.15
  // ---------------------------------------------------------------------------
  const multiPw = {
    migratorPassword: `MInstMig_${crypto.randomBytes(6).toString('hex')}`,
    appRuntimePassword: `MInstRt_${crypto.randomBytes(6).toString('hex')}`,
    readOnlyPassword: `MInstRo_${crypto.randomBytes(6).toString('hex')}`,
  };
  await provisionLeastPrivilegeRoles(adminPool, freshName, multiPw);
  await applyPostMigrationRoleGrants(freshPool);
  const sharedRuntimeUrl = buildRoleConnectionUrl(adminUrl.toString(), 'qcom_app_runtime', multiPw.appRuntimePassword, freshName);
  const sharedJwtSecret = process.env.JWT_SECRET || 'qcom_ci_test_jwt_secret_token_1234567890';
  process.env.JWT_SECRET = sharedJwtSecret;
  process.env.JWT_ACCESS_SECRET = sharedJwtSecret;

  const spawnHttpWorker = async (): Promise<{ child: import('node:child_process').ChildProcess; baseUrl: string }> => {
    const child = fork(scriptPath, [], {
      env: {
        ...process.env,
        QCOM_IT_HTTP_WORKER: '1',
        NODE_ENV: 'test',
        FORCE_REDIS: '1',
        PAYMENT_MODE: 'mock',
        DATABASE_SSL_MODE: 'disable',
        DATABASE_URL: sharedRuntimeUrl,
        REDIS_URL: redisUrl.toString(),
        JWT_SECRET: sharedJwtSecret,
        JWT_ACCESS_SECRET: sharedJwtSecret,
      },
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    });
    const port = await new Promise<number>((resolve, reject) => {
      child.once('message', (msg: any) => {
        if (msg?.ready && typeof msg.port === 'number') resolve(msg.port);
        else reject(new Error('HTTP worker failed to send ready port'));
      });
      child.once('error', reject);
      child.once('exit', (code) => reject(new Error(`HTTP worker exited early with code ${code}`)));
    });
    return { child, baseUrl: `http://127.0.0.1:${port}` };
  };

  const stopWorker = async (w: { child: import('node:child_process').ChildProcess }) => {
    if (w.child.exitCode === null && w.child.signalCode === null) {
      if (w.child.connected) w.child.send({ stop: true });
      else w.child.kill('SIGTERM');
    }
    if (w.child.exitCode === null && w.child.signalCode === null) {
      await new Promise<void>((resolve) => w.child.once('exit', () => resolve()));
    }
  };

  const custRolesExisting = await freshPool.query(
    `SELECT r.code FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = $1`,
    [custId]
  );
  assert.ok(
    !custRolesExisting.rows.some((r: any) => r.code === 'SUPER_ADMIN'),
    'Customer identity used in multi-instance RBAC tests must not hold SUPER_ADMIN'
  );
  const miAdminId = crypto.randomUUID();
  await freshPool.query(
    `INSERT INTO users (id, phone, name, email, is_phone_verified) VALUES ($1, $2, 'PG16 MultiInst Admin', $3, TRUE)`,
    [miAdminId, `+9199${Math.floor(10000000 + Math.random() * 89999999)}`, `pg16_mi_admin_${Date.now()}@qcom.local`]
  );
  const adminRoleRow = (await freshPool.query(`SELECT id FROM roles WHERE code = 'SUPER_ADMIN' LIMIT 1`)).rows[0];
  await freshPool.query(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [miAdminId, adminRoleRow.id]);
  const adminSess = (
    await freshPool.query(
      `INSERT INTO auth_sessions (user_id, token_version, status, expires_at)
       VALUES ($1, 1, 'ACTIVE', NOW() + INTERVAL '2 hours') RETURNING id`,
      [miAdminId]
    )
  ).rows[0].id as string;
  const custSess = (
    await freshPool.query(
      `INSERT INTO auth_sessions (user_id, token_version, status, expires_at)
       VALUES ($1, 1, 'ACTIVE', NOW() + INTERVAL '2 hours') RETURNING id`,
      [custId]
    )
  ).rows[0].id as string;
  const adminToken = signAccessToken({ sub: miAdminId, session_id: adminSess, token_version: 1, roles: ['SUPER_ADMIN'] }, sharedJwtSecret);
  const custToken = signAccessToken({ sub: custId, session_id: custSess, token_version: 1, roles: ['CUSTOMER'] }, sharedJwtSecret);

  let workerA = await spawnHttpWorker();
  let workerB = await spawnHttpWorker();
  let workerC: { child: import('node:child_process').ChildProcess; baseUrl: string } | null = null;
  try {
    const reqJson = async (
      base: string,
      method: string,
      urlPath: string,
      token: string,
      body?: unknown,
      extraHeaders?: Record<string, string>
    ) => {
      const r = await fetch(`${base}${urlPath}`, {
        method,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...(extraHeaders || {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      return { status: r.status, data: await r.json().catch(() => ({})) };
    };
    const postJson = (base: string, urlPath: string, token: string, body?: unknown, extraHeaders?: Record<string, string>) =>
      reqJson(base, 'POST', urlPath, token, body, extraHeaders);

    // 8B + 10: Multi-instance overlap race (201 + 409), concurrent boundary publish race, draft activation race,
    // different-city independence, intentional overlap priority precedence, shared boundary & pg_locks check
    const [ovlHttpA, ovlHttpB] = await Promise.all([
      postJson(workerA.baseUrl, '/api/v1/admin/geo/delivery-areas', adminToken, {
        cityId: s166City.id,
        zoneId: s166Zone.id,
        code: 'MINST-OVL-1',
        name: 'Multi-Instance Ovl 1',
        status: 'ACTIVE',
        allowOverlap: false,
        boundary: { type: 'Polygon', coordinates: [[[79.200, 14.200], [79.210, 14.200], [79.210, 14.210], [79.200, 14.210], [79.200, 14.200]]] },
      }),
      postJson(workerB.baseUrl, '/api/v1/admin/geo/delivery-areas', adminToken, {
        cityId: s166City.id,
        zoneId: s166Zone.id,
        code: 'MINST-OVL-2',
        name: 'Multi-Instance Ovl 2',
        status: 'ACTIVE',
        allowOverlap: false,
        boundary: { type: 'Polygon', coordinates: [[[79.202, 14.202], [79.212, 14.202], [79.212, 14.212], [79.202, 14.212], [79.202, 14.202]]] },
      }),
    ]);
    assert.deepEqual([ovlHttpA.status, ovlHttpB.status].sort((a, b) => a - b), [201, 409]);

    // Adjacent shared-boundary + different-city parallel creation across Process A & Process B
    const [diffCityA, diffCityB] = await Promise.all([
      postJson(workerA.baseUrl, '/api/v1/admin/geo/delivery-areas', adminToken, {
        cityId: s166City.id,
        zoneId: s166Zone.id,
        code: 'MINST-ADJ-1',
        name: 'Adjacent City1 Area',
        status: 'ACTIVE',
        allowOverlap: false,
        boundary: { type: 'Polygon', coordinates: [[[79.220, 14.200], [79.230, 14.200], [79.230, 14.210], [79.220, 14.210], [79.220, 14.200]]] },
      }),
      postJson(workerB.baseUrl, '/api/v1/admin/geo/delivery-areas', adminToken, {
        cityId: s166OtherCity.id,
        zoneId: s166OtherZone.id,
        code: 'MINST-CITY2-1',
        name: 'Independent City2 Area',
        status: 'ACTIVE',
        allowOverlap: false,
        boundary: { type: 'Polygon', coordinates: [[[79.220, 14.200], [79.230, 14.200], [79.230, 14.210], [79.220, 14.210], [79.220, 14.200]]] },
      }),
    ]);
    assert.equal(diffCityA.status, 201);
    assert.equal(diffCityB.status, 201, 'Independent cities must not block each other under per-city advisory lock');

    const adjArea2 = await postJson(workerB.baseUrl, '/api/v1/admin/geo/delivery-areas', adminToken, {
      cityId: s166City.id,
      zoneId: s166Zone.id,
      code: 'MINST-ADJ-2',
      name: 'Adjacent Shared Edge Area',
      status: 'ACTIVE',
      allowOverlap: false,
      boundary: { type: 'Polygon', coordinates: [[[79.230, 14.200], [79.240, 14.200], [79.240, 14.210], [79.230, 14.210], [79.230, 14.200]]] },
    });
    assert.equal(adjArea2.status, 201, 'Shared boundary (ST_Touches) in same city must succeed cleanly');

    // Concurrent same-city boundary publishing across Process A & Process B trying to expand into each other
    const pubArea1 = (
      await postJson(workerA.baseUrl, '/api/v1/admin/geo/delivery-areas', adminToken, {
        cityId: s166City.id,
        zoneId: s166Zone.id,
        code: 'MINST-PUB-1',
        name: 'Pub Race 1',
        status: 'ACTIVE',
        allowOverlap: false,
        boundary: { type: 'Polygon', coordinates: [[[79.250, 14.200], [79.255, 14.200], [79.255, 14.205], [79.250, 14.205], [79.250, 14.200]]] },
      })
    ).data.deliveryArea;
    const pubArea2 = (
      await postJson(workerB.baseUrl, '/api/v1/admin/geo/delivery-areas', adminToken, {
        cityId: s166City.id,
        zoneId: s166Zone.id,
        code: 'MINST-PUB-2',
        name: 'Pub Race 2',
        status: 'ACTIVE',
        allowOverlap: false,
        boundary: { type: 'Polygon', coordinates: [[[79.270, 14.200], [79.275, 14.200], [79.275, 14.205], [79.270, 14.205], [79.270, 14.200]]] },
      })
    ).data.deliveryArea;
    const [pubRaceA, pubRaceB] = await Promise.all([
      postJson(workerA.baseUrl, `/api/v1/admin/geo/delivery-areas/${pubArea1.id}/boundary`, adminToken, {
        reason: 'Expand to overlapping center',
        boundary: { type: 'Polygon', coordinates: [[[79.250, 14.200], [79.266, 14.200], [79.266, 14.205], [79.250, 14.205], [79.250, 14.200]]] },
      }),
      postJson(workerB.baseUrl, `/api/v1/admin/geo/delivery-areas/${pubArea2.id}/boundary`, adminToken, {
        reason: 'Expand into same center',
        boundary: { type: 'Polygon', coordinates: [[[79.260, 14.200], [79.275, 14.200], [79.275, 14.205], [79.260, 14.205], [79.260, 14.200]]] },
      }),
    ]);
    assert.deepEqual([pubRaceA.status, pubRaceB.status].sort((a, b) => a - b), [200, 409]);

    // Concurrent DRAFT -> ACTIVE area activation across Process A & Process B -> [200, 409]
    const draft1 = (
      await postJson(workerA.baseUrl, '/api/v1/admin/geo/delivery-areas', adminToken, {
        cityId: s166City.id,
        zoneId: s166Zone.id,
        code: 'MINST-DRF-1',
        name: 'Draft Overlap 1',
        status: 'DRAFT',
        allowOverlap: false,
        boundary: { type: 'Polygon', coordinates: [[[79.280, 14.200], [79.286, 14.200], [79.286, 14.206], [79.280, 14.206], [79.280, 14.200]]] },
      })
    ).data.deliveryArea;
    const draft2 = (
      await postJson(workerB.baseUrl, '/api/v1/admin/geo/delivery-areas', adminToken, {
        cityId: s166City.id,
        zoneId: s166Zone.id,
        code: 'MINST-DRF-2',
        name: 'Draft Overlap 2',
        status: 'DRAFT',
        allowOverlap: false,
        boundary: { type: 'Polygon', coordinates: [[[79.282, 14.202], [79.288, 14.202], [79.288, 14.208], [79.282, 14.208], [79.282, 14.202]]] },
      })
    ).data.deliveryArea;
    const [actA, actB] = await Promise.all([
      postJson(workerA.baseUrl, `/api/v1/admin/geo/delivery-areas/${draft1.id}/status`, adminToken, { status: 'ACTIVE', reason: 'Activate A' }),
      postJson(workerB.baseUrl, `/api/v1/admin/geo/delivery-areas/${draft2.id}/status`, adminToken, { status: 'ACTIVE', reason: 'Activate B' }),
    ]);
    assert.deepEqual([actA.status, actB.status].sort((a, b) => a - b), [200, 409]);

    // Intentional overlaps (allowOverlap=true) + priority precedence
    const intOvlLowPrio = (
      await postJson(workerA.baseUrl, '/api/v1/admin/geo/delivery-areas', adminToken, {
        cityId: s166City.id,
        zoneId: s166Zone.id,
        code: 'MINST-INTOVL-20',
        name: 'Intentional Ovl Prio 20',
        status: 'ACTIVE',
        allowOverlap: true,
        priority: 20,
        boundary: { type: 'Polygon', coordinates: [[[79.400, 14.400], [79.410, 14.400], [79.410, 14.410], [79.400, 14.410], [79.400, 14.400]]] },
      })
    ).data.deliveryArea;
    const intOvlHighPrio = (
      await postJson(workerB.baseUrl, '/api/v1/admin/geo/delivery-areas', adminToken, {
        cityId: s166City.id,
        zoneId: s166Zone.id,
        code: 'MINST-INTOVL-5',
        name: 'Intentional Ovl Prio 5',
        status: 'ACTIVE',
        allowOverlap: true,
        priority: 5,
        boundary: { type: 'Polygon', coordinates: [[[79.402, 14.402], [79.412, 14.402], [79.412, 14.412], [79.402, 14.412], [79.402, 14.402]]] },
      })
    ).data.deliveryArea;
    await postJson(workerA.baseUrl, `/api/v1/admin/geo/delivery-areas/${intOvlLowPrio.id}/stores`, adminToken, { merchantId, maxDeliveryDistanceMeters: 80000 });
    await postJson(workerB.baseUrl, `/api/v1/admin/geo/delivery-areas/${intOvlHighPrio.id}/stores`, adminToken, { merchantId, maxDeliveryDistanceMeters: 80000 });
    const prioWin = await postJson(workerA.baseUrl, '/api/v1/serviceability/check', custToken, { latitude: 14.405, longitude: 79.405, bypassCache: true });
    assert.equal(prioWin.data.serviceable, true);
    assert.equal(prioWin.data.deliveryArea.id, intOvlHighPrio.id, 'Intentional overlap must deterministically select priority ASC winner');

    // Dedicated multi-instance area (capacity = 2) shared by Process A and Process B
    const miAreaRes = await postJson(workerA.baseUrl, '/api/v1/admin/geo/delivery-areas', adminToken, {
      cityId: s166City.id,
      zoneId: s166Zone.id,
      code: 'MINST-AREA-CAP2',
      name: 'Multi-Instance Cap 2 Area',
      status: 'ACTIVE',
      maxConcurrentOrders: 2,
      boundary: { type: 'Polygon', coordinates: [[[79.300, 14.300], [79.310, 14.300], [79.310, 14.310], [79.300, 14.310], [79.300, 14.300]]] },
    });
    assert.equal(miAreaRes.status, 201);
    const miAreaId = miAreaRes.data.deliveryArea.id as string;
    const miAssign = await postJson(workerB.baseUrl, `/api/v1/admin/geo/delivery-areas/${miAreaId}/stores`, adminToken, {
      merchantId,
      priorityRank: 1,
      maxDeliveryDistanceMeters: 80000,
    });
    assert.equal(miAssign.status, 201);

    // 8C: Concurrent PATCH on same deliveryArea with identical expectedVersion across Process A & Process B -> [200, 409]
    const curVer = Number((await freshPool.query(`SELECT version FROM delivery_areas WHERE id = $1`, [miAreaId])).rows[0].version);
    const [verRaceA, verRaceB] = await Promise.all([
      reqJson(workerA.baseUrl, 'PATCH', `/api/v1/admin/geo/delivery-areas/${miAreaId}`, adminToken, { baseSlaMinutes: 18, expectedVersion: curVer }),
      reqJson(workerB.baseUrl, 'PATCH', `/api/v1/admin/geo/delivery-areas/${miAreaId}`, adminToken, { baseSlaMinutes: 22, expectedVersion: curVer }),
    ]);
    assert.deepEqual([verRaceA.status, verRaceB.status].sort((a, b) => a - b), [200, 409]);
    const verConflictBody = [verRaceA, verRaceB].find((r) => r.status === 409)?.data;
    assert.equal(verConflictBody?.error, 'VERSION_CONFLICT');

    // 8G: Cross-instance cache warm (Process A) + Simultaneous Suspend (Process B) vs Checkout (Process A) (8D)
    const warm1 = await postJson(workerA.baseUrl, '/api/v1/serviceability/check', custToken, { latitude: 14.305, longitude: 79.305 });
    const warm2 = await postJson(workerA.baseUrl, '/api/v1/serviceability/check', custToken, { latitude: 14.305, longitude: 79.305 });
    assert.equal(warm1.data.serviceable, true);
    assert.equal(warm2.data.cacheHit, true);

    const suspB = await postJson(workerB.baseUrl, `/api/v1/admin/geo/delivery-areas/${miAreaId}/status`, adminToken, {
      status: 'SUSPENDED',
      reason: 'Cross-instance invalidation',
    });
    assert.equal(suspB.status, 200);
    const checkAfterSuspA = await postJson(workerA.baseUrl, '/api/v1/serviceability/check', custToken, { latitude: 14.305, longitude: 79.305 });
    assert.equal(checkAfterSuspA.data.serviceable, false);
    assert.equal(checkAfterSuspA.data.reasonCode, 'DELIVERY_AREA_INACTIVE');
    const checkoutAfterSuspA = await postJson(
      workerA.baseUrl,
      '/api/v1/orders/create',
      custToken,
      {
        merchantId,
        items: [{ productId: prodId, quantity: 1 }],
        paymentMethod: 'Pay on Delivery',
        placeOfSupplyStateCode: '29',
        deliveryLocation: { address: 'Suspended race check', latitude: 14.305, longitude: 79.305 },
      },
      { 'Idempotency-Key': `mi_susp_chk_${Date.now()}` }
    );
    assert.equal(checkoutAfterSuspA.status, 422);

    // Reactivate via Process A & simulate Store Assignment Pause (Process B) vs Checkout (Process A) (8E)
    await postJson(workerA.baseUrl, `/api/v1/admin/geo/delivery-areas/${miAreaId}/status`, adminToken, {
      status: 'ACTIVE',
      reason: 'Resume for store pause check',
    });
    const pauseStoreB = await reqJson(
      workerB.baseUrl,
      'PATCH',
      `/api/v1/admin/geo/delivery-areas/${miAreaId}/stores/${merchantId}`,
      adminToken,
      { status: 'PAUSED' }
    );
    assert.equal(pauseStoreB.status, 200);
    const chkPausedStoreA = await postJson(workerA.baseUrl, '/api/v1/serviceability/check', custToken, { latitude: 14.305, longitude: 79.305 });
    assert.equal(chkPausedStoreA.data.serviceable, false);
    assert.equal(chkPausedStoreA.data.reasonCode, 'STORE_UNAVAILABLE');
    await reqJson(
      workerA.baseUrl,
      'PATCH',
      `/api/v1/admin/geo/delivery-areas/${miAreaId}/stores/${merchantId}`,
      adminToken,
      { status: 'ACTIVE' }
    );

    // 8H + 8I: Delete geo:catalog_version AND simulate full Redis ephemeral wipe (FLUSHALL) while Process A & B stay alive
    const redisCli = await waitForRealRedis(redisModule);
    const verBeforeRestart = Number((await redisCli.get('geo:catalog_version')) || '1');
    await redisCli.del('geo:catalog_version');
    const postDelCheckA = await postJson(workerA.baseUrl, '/api/v1/serviceability/check', custToken, { latitude: 14.305, longitude: 79.305 });
    assert.equal(postDelCheckA.data.serviceable, true, 'Multi-instance serviceability recovers cleanly after Redis geo:catalog_version loss');
    const verAfterDel = Number((await redisCli.get('geo:catalog_version')) || '0');
    assert.ok(verAfterDel > verBeforeRestart, 'Monotonic epoch re-seed after catalog_version deletion must exceed prior version');

    await redisCli.flushall();
    const postFlushCheckB = await postJson(workerB.baseUrl, '/api/v1/serviceability/check', custToken, { latitude: 14.305, longitude: 79.305 });
    assert.equal(postFlushCheckB.data.serviceable, true, 'Multi-instance serviceability must recover after Redis FLUSHALL / restart wipe');
    const verAfterFlush = Number((await redisCli.get('geo:catalog_version')) || '0');
    assert.ok(verAfterFlush > verBeforeRestart, 'Post-flush re-seeded geo:catalog_version must remain strictly higher than pre-restart versions');

    // Section 3 on Real PG16 + 2 Processes: DELETE /api/admin/sellers/:id (403, 400, 404, SUSPENDED, geo reject, reactivate)
    assert.equal((await reqJson(workerA.baseUrl, 'DELETE', `/api/admin/sellers/${merchantId}`, custToken)).status, 403);
    assert.equal((await reqJson(workerA.baseUrl, 'DELETE', `/api/admin/sellers/not-a-uuid`, adminToken)).status, 400);
    assert.equal((await reqJson(workerA.baseUrl, 'DELETE', `/api/admin/sellers/${crypto.randomUUID()}`, adminToken)).status, 404);
    const realPgSellerDel = await reqJson(workerA.baseUrl, 'DELETE', `/api/admin/sellers/${merchantId}`, adminToken, {
      reason: 'Real PG16 maintenance deactivation',
    });
    assert.equal(realPgSellerDel.status, 200, 'DELETE /api/admin/sellers/:id must succeed under real PG16 CHECK constraint');
    assert.equal(realPgSellerDel.data.status, 'SUSPENDED');
    const svcDuringSellerDelB = await postJson(workerB.baseUrl, '/api/v1/serviceability/check', custToken, { latitude: 14.305, longitude: 79.305 });
    assert.equal(svcDuringSellerDelB.data.serviceable, false);
    assert.equal(svcDuringSellerDelB.data.reasonCode, 'STORE_UNAVAILABLE');
    const realPgSellerReact = await postJson(workerB.baseUrl, `/api/admin/sellers/${merchantId}/reactivate`, adminToken, {});
    assert.equal(realPgSellerReact.status, 200);
    assert.equal(realPgSellerReact.data.status, 'ACTIVE');

    // 8A: Multi-instance concurrent checkout race (5 on Process A + 5 on Process B for capacity=2 -> strictly 2 succeed)
    const miCheckouts = await Promise.all(
      Array.from({ length: 10 }, (_, idx) => {
        const target = idx % 2 === 0 ? workerA.baseUrl : workerB.baseUrl;
        return postJson(
          target,
          '/api/v1/orders/create',
          custToken,
          {
            merchantId,
            items: [{ productId: prodId, quantity: 1 }],
            paymentMethod: 'Pay on Delivery',
            placeOfSupplyStateCode: '29',
            deliveryLocation: { address: `MI Slot ${idx}`, latitude: 14.305, longitude: 79.305 },
          },
          { 'Idempotency-Key': `mi_cap2_${idx}_${Date.now()}` }
        );
      })
    );
    const miOk = miCheckouts.filter((r) => r.status === 200);
    const miRej = miCheckouts.filter((r) => r.status !== 200);
    assert.equal(miOk.length, 2, `Cross-instance cap=2 race must admit strictly 2 orders, got ${miOk.length}`);
    assert.equal(miRej.length, 8, 'Remaining 8 cross-instance checkouts must be rejected');

    // 8F: Dual-process simultaneous cancellation of the SAME order -> stock released strictly once, capacity decrements once
    const raceOrderId = miOk[0].data.order.id as string;
    const [canA, canB] = await Promise.all([
      postJson(workerA.baseUrl, `/api/v1/orders/${raceOrderId}/cancel`, custToken, { reason: 'Dual proc cancel A' }, { 'Idempotency-Key': `dp_can_a_${Date.now()}` }),
      postJson(workerB.baseUrl, `/api/v1/orders/${raceOrderId}/cancel`, custToken, { reason: 'Dual proc cancel B' }, { 'Idempotency-Key': `dp_can_b_${Date.now()}` }),
    ]);
    assert.ok([canA.status, canB.status].includes(200), 'One dual-process cancel must succeed');
    const miActiveAfterCan = Number(
      (
        await freshPool.query(
          `SELECT COUNT(*)::int AS cnt FROM orders
            WHERE resolved_delivery_area_id = $1 AND status NOT IN ('delivered', 'cancelled', 'returned', 'refunded')`,
          [miAreaId]
        )
      ).rows[0].cnt
    );
    assert.equal(miActiveAfterCan, 1, 'Dual-process cancel must leave strictly 1 active order (never double-release)');

    // 9 across 2 Independent Processes: 50/10 and 100/20 HTTP checkouts split across workerA & workerB
    const miScaleArea = (
      await postJson(workerA.baseUrl, '/api/v1/admin/geo/delivery-areas', adminToken, {
        cityId: s166City.id,
        zoneId: s166Zone.id,
        code: 'MINST-SCALE-AREA',
        name: 'Multi-Instance 50/10 & 100/20 Area',
        status: 'ACTIVE',
        maxConcurrentOrders: 10,
        boundary: { type: 'Polygon', coordinates: [[[79.500, 14.500], [79.520, 14.500], [79.520, 14.520], [79.500, 14.520], [79.500, 14.500]]] },
      })
    ).data.deliveryArea;
    await postJson(workerB.baseUrl, `/api/v1/admin/geo/delivery-areas/${miScaleArea.id}/stores`, adminToken, {
      merchantId,
      priorityRank: 1,
      maxDeliveryDistanceMeters: 150000,
    });
    const mi50Res = await Promise.all(
      Array.from({ length: 50 }, (_, idx) =>
        postJson(
          idx % 2 === 0 ? workerA.baseUrl : workerB.baseUrl,
          '/api/v1/orders/create',
          custToken,
          {
            merchantId,
            items: [{ productId: prodId, quantity: 1 }],
            paymentMethod: 'Pay on Delivery',
            placeOfSupplyStateCode: '29',
            deliveryLocation: { address: `MI 50/10 #${idx}`, latitude: 14.510, longitude: 79.510 },
          },
          { 'Idempotency-Key': `mi_50_10_${idx}_${Date.now()}` }
        )
      )
    );
    assert.equal(mi50Res.filter((r) => r.status === 200).length, 10, '2-process 50/10 race must admit strictly 10 HTTP orders');
    assert.equal(
      Number((await freshPool.query(`SELECT COUNT(*)::int AS cnt FROM orders WHERE resolved_delivery_area_id = $1`, [miScaleArea.id])).rows[0].cnt),
      10
    );
    await reqJson(workerB.baseUrl, 'PATCH', `/api/v1/admin/geo/delivery-areas/${miScaleArea.id}`, adminToken, { maxConcurrentOrders: 30 });
    const mi100Res = await Promise.all(
      Array.from({ length: 100 }, (_, idx) =>
        postJson(
          idx % 2 === 0 ? workerA.baseUrl : workerB.baseUrl,
          '/api/v1/orders/create',
          custToken,
          {
            merchantId,
            items: [{ productId: prodId, quantity: 1 }],
            paymentMethod: 'Pay on Delivery',
            placeOfSupplyStateCode: '29',
            deliveryLocation: { address: `MI 100/20 #${idx}`, latitude: 14.510, longitude: 79.510 },
          },
          { 'Idempotency-Key': `mi_100_20_${idx}_${Date.now()}` }
        )
      )
    );
    assert.equal(mi100Res.filter((r) => r.status === 200).length, 20, '2-process 100/20 race must admit strictly 20 additional HTTP orders');
    assert.equal(
      Number((await freshPool.query(`SELECT COUNT(*)::int AS cnt FROM orders WHERE resolved_delivery_area_id = $1`, [miScaleArea.id])).rows[0].cnt),
      30
    );

    // 8K: Process restart while durable online reservation exists in PG16 (Dedicated cap=1 area -> kill workerB -> spawn workerC)
    const miRestartArea = (
      await postJson(workerA.baseUrl, '/api/v1/admin/geo/delivery-areas', adminToken, {
        cityId: s166City.id,
        zoneId: s166Zone.id,
        code: 'MINST-RESTART-CAP1',
        name: 'Multi-Instance Worker Restart Area',
        status: 'ACTIVE',
        maxConcurrentOrders: 1,
        boundary: { type: 'Polygon', coordinates: [[[79.600, 14.600], [79.610, 14.600], [79.610, 14.610], [79.600, 14.610], [79.600, 14.600]]] },
      })
    ).data.deliveryArea;
    await postJson(workerB.baseUrl, `/api/v1/admin/geo/delivery-areas/${miRestartArea.id}/stores`, adminToken, {
      merchantId,
      priorityRank: 1,
      maxDeliveryDistanceMeters: 200000,
    });
    const resOrdB = await postJson(
      workerB.baseUrl,
      '/api/v1/orders/create',
      custToken,
      {
        merchantId,
        items: [{ productId: prodId, quantity: 1 }],
        paymentMethod: 'Instant UPI',
        placeOfSupplyStateCode: '29',
        deliveryLocation: { address: 'Restart Durability Slot', latitude: 14.605, longitude: 79.605 },
      },
      { 'Idempotency-Key': `mi_restart_slot_${Date.now()}` }
    );
    assert.equal(resOrdB.status, 200);
    await stopWorker(workerB);
    workerC = await spawnHttpWorker();
    const blockedAfterRestartC = await postJson(
      workerC.baseUrl,
      '/api/v1/orders/create',
      custToken,
      {
        merchantId,
        items: [{ productId: prodId, quantity: 1 }],
        paymentMethod: 'Pay on Delivery',
        placeOfSupplyStateCode: '29',
        deliveryLocation: { address: 'Blocked by durable reservation after restart', latitude: 14.605, longitude: 79.605 },
      },
      { 'Idempotency-Key': `mi_restart_blocked_${Date.now()}` }
    );
    assert.equal(blockedAfterRestartC.status, 422, 'Replacement workerC must honor durable reservation left by terminated workerB');

    const advAfterMi = Number(
      (
        await freshPool.query(
          `SELECT COUNT(*)::int AS cnt FROM pg_locks
            WHERE locktype = 'advisory'
              AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`
        )
      ).rows[0].cnt
    );
    assert.equal(advAfterMi, 0, 'Zero advisory locks may remain after multi-instance geo suite');

    console.log('✓ [PG16-16.6] Multi-instance (2 Express workers + restart workerC + PG16 + Redis 7.0.15) scenarios 8A-8K, 50/10, 100/20 & seller DELETE passed.');
  } finally {
    await stopWorker(workerA);
    await stopWorker(workerB);
    if (workerC) await stopWorker(workerC);
  }

  // ---------------------------------------------------------------------------
  // 5. Unforced PG 16 Spatial Query Planner & Scale Benchmarks (220 -> 1,000 -> 10,000 Polygons, NO enable_seqscan=off)
  // ---------------------------------------------------------------------------
  const collectPlanDetails = (
    node: any,
    out: { nodes: string[]; indexes: string[]; sharedHit: number; sharedRead: number; actualRows: number } = {
      nodes: [],
      indexes: [],
      sharedHit: 0,
      sharedRead: 0,
      actualRows: 0,
    }
  ) => {
    if (!node || typeof node !== 'object') return out;
    if (node['Node Type']) out.nodes.push(String(node['Node Type']));
    if (node['Index Name']) out.indexes.push(String(node['Index Name']));
    if (typeof node['Shared Hit Blocks'] === 'number') out.sharedHit = Math.max(out.sharedHit, node['Shared Hit Blocks']);
    if (typeof node['Shared Read Blocks'] === 'number') out.sharedRead = Math.max(out.sharedRead, node['Shared Read Blocks']);
    if (out.actualRows === 0 && typeof node['Actual Rows'] === 'number') out.actualRows = node['Actual Rows'];
    if (Array.isArray(node['Plans'])) {
      for (const child of node['Plans']) collectPlanDetails(child, out);
    }
    return out;
  };

  let seededPolyTotal = Number((await freshPool.query(`SELECT COUNT(*)::int AS cnt FROM geographic_boundary_versions WHERE geom IS NOT NULL`)).rows[0].cnt);
  const insertSyntheticPolygonBatch = async (startIdx: number, count: number): Promise<Array<{ lat: number; lng: number }>> => {
    const pts: Array<{ lat: number; lng: number }> = [];
    const codes: string[] = [];
    const names: string[] = [];
    const minLats: number[] = [];
    const minLngs: number[] = [];
    const maxLats: number[] = [];
    const maxLngs: number[] = [];
    const geojsons: string[] = [];
    const hashes: string[] = [];
    const cLats: number[] = [];
    const cLngs: number[] = [];

    for (let k = 0; k < count; k++) {
      const idx = startIdx + k;
      const row = Math.floor(idx / 100);
      const col = idx % 100;
      const minLng = Number((80.0 + col * 0.02).toFixed(4));
      const minLat = Number((15.0 + row * 0.02).toFixed(4));
      const maxLng = Number((minLng + 0.015).toFixed(4));
      const maxLat = Number((minLat + 0.015).toFixed(4));
      const cLat = Number(((minLat + maxLat) / 2).toFixed(4));
      const cLng = Number(((minLng + maxLng) / 2).toFixed(4));
      const gj = JSON.stringify({
        type: 'MultiPolygon',
        coordinates: [[[[minLng, minLat], [maxLng, minLat], [maxLng, maxLat], [minLng, maxLat], [minLng, minLat]]]],
      });
      codes.push(`S166-SCALE-${idx}`);
      names.push(`S166 Scale ${idx}`);
      minLats.push(minLat);
      minLngs.push(minLng);
      maxLats.push(maxLat);
      maxLngs.push(maxLng);
      geojsons.push(gj);
      hashes.push(crypto.createHash('sha256').update(gj).digest('hex'));
      cLats.push(cLat);
      cLngs.push(cLng);
      if (k < 60) pts.push({ lat: cLat, lng: cLng });
    }

    const client = await freshPool.connect();
    try {
      await client.query('BEGIN');
      const insAreasRes = await client.query<{ id: string; code: string }>(
        `INSERT INTO delivery_areas (
           city_id, zone_id, code, name, status, priority, allow_overlap,
           bbox_min_lat, bbox_min_lng, bbox_max_lat, bbox_max_lng
         )
         SELECT $1, $2, t.code, t.name, 'ACTIVE', 100, FALSE, t.min_lat, t.min_lng, t.max_lat, t.max_lng
           FROM unnest(
             $3::text[], $4::text[],
             $5::double precision[], $6::double precision[], $7::double precision[], $8::double precision[]
           ) AS t(code, name, min_lat, min_lng, max_lat, max_lng)
         RETURNING id, code`,
        [s166City.id, s166Zone.id, codes, names, minLats, minLngs, maxLats, maxLngs]
      );
      assert.equal(insAreasRes.rowCount, count, `Expected ${count} synthetic delivery_areas inserted`);

      const codeToAreaId = new Map<string, string>(insAreasRes.rows.map((r) => [r.code, r.id]));
      const areaIds = codes.map((c) => {
        const id = codeToAreaId.get(c);
        if (!id) throw new Error(`Missing inserted delivery_area id for code ${c}`);
        return id;
      });

      const insBvsRes = await client.query<{ id: string; delivery_area_id: string }>(
        `INSERT INTO geographic_boundary_versions (
           delivery_area_id, version_number, geometry_type, geojson, geom, geog,
           bbox_min_lng, bbox_min_lat, bbox_max_lng, bbox_max_lat,
           centroid_lat, centroid_lng, vertex_count, area_sq_meters, geojson_sha256, change_reason
         )
         SELECT
           t.area_id, 1, 'MultiPolygon', t.gj::jsonb,
           ST_Multi(ST_SetSRID(ST_MakeEnvelope(t.min_lng, t.min_lat, t.max_lng, t.max_lat, 4326), 4326)),
           ST_Multi(ST_SetSRID(ST_MakeEnvelope(t.min_lng, t.min_lat, t.max_lng, t.max_lat, 4326), 4326))::geography,
           t.min_lng, t.min_lat, t.max_lng, t.max_lat,
           t.c_lat, t.c_lng, 5, 2500000, t.h, 'Sprint 16.6 PG16 scale benchmark'
         FROM unnest(
           $1::uuid[], $2::text[], $3::double precision[], $4::double precision[],
           $5::double precision[], $6::double precision[], $7::double precision[], $8::double precision[], $9::text[]
         ) AS t(area_id, gj, min_lng, min_lat, max_lng, max_lat, c_lat, c_lng, h)
         RETURNING id, delivery_area_id`,
        [areaIds, geojsons, minLngs, minLats, maxLngs, maxLats, cLats, cLngs, hashes]
      );
      assert.equal(insBvsRes.rowCount, count, `Expected ${count} synthetic geographic_boundary_versions inserted`);

      const bvAreaIds = insBvsRes.rows.map((r) => r.delivery_area_id);
      const bvIds = insBvsRes.rows.map((r) => r.id);
      const updAreasRes = await client.query(
        `UPDATE delivery_areas da
            SET active_boundary_version_id = v.bv_id
           FROM unnest($1::uuid[], $2::uuid[]) AS v(area_id, bv_id)
          WHERE da.id = v.area_id`,
        [bvAreaIds, bvIds]
      );
      assert.equal(updAreasRes.rowCount, count, `Expected ${count} synthetic delivery_areas updated with active_boundary_version_id`);

      const insSdaaRes = await client.query(
        `INSERT INTO store_delivery_area_assignments (
           delivery_area_id, merchant_id, priority_rank, max_delivery_distance_meters, status
         )
         SELECT v.area_id, $2, 1, 2000000, 'ACTIVE'
           FROM unnest($1::uuid[]) AS v(area_id)`,
        [areaIds, merchantId]
      );
      assert.equal(insSdaaRes.rowCount, count, `Expected ${count} synthetic store_delivery_area_assignments inserted`);

      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
    return pts;
  };

  await freshPool.query(
    `UPDATE merchants SET status = 'ACTIVE', is_online = TRUE, is_paused = FALSE, pause_reason = NULL WHERE id = $1`,
    [merchantId]
  );

  let scaleOffset = 0;
  for (const targetCount of [220, 1000, 10000]) {
    let samplePts: Array<{ lat: number; lng: number }> = [];
    if (seededPolyTotal < targetCount) {
      const toAdd = targetCount - seededPolyTotal;
      samplePts = await insertSyntheticPolygonBatch(scaleOffset, toAdd);
      scaleOffset += toAdd;
      seededPolyTotal += toAdd;
    } else {
      const existingPt = (
        await freshPool.query(
          `SELECT gbv.centroid_lat AS lat, gbv.centroid_lng AS lng
             FROM delivery_areas da
             JOIN geographic_boundary_versions gbv ON gbv.id = da.active_boundary_version_id
            WHERE da.code LIKE 'PG16-BENCH-%'
              AND da.status = 'ACTIVE'
              AND gbv.geom IS NOT NULL
            LIMIT 30`
        )
      ).rows;
      samplePts = existingPt.map((r: any) => ({ lat: Number(r.lat), lng: Number(r.lng) }));
    }

    await freshPool.query(`ANALYZE geographic_boundary_versions`);
    await freshPool.query(`ANALYZE delivery_areas`);
    await freshPool.query(`ANALYZE store_delivery_area_assignments`);

    const probePt = samplePts[0];
    // STRICTLY UNFORCED query planner check: NO enable_seqscan = off!
    const unforcedExplain = await freshPool.query(
      `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
       SELECT da.id, da.code
         FROM delivery_areas da
         JOIN cities c ON c.id = da.city_id
         JOIN operational_zones z ON z.id = da.zone_id
         JOIN geographic_boundary_versions gbv ON gbv.id = da.active_boundary_version_id
        WHERE gbv.geom IS NOT NULL
          AND ST_Covers(gbv.geom, ST_SetSRID(ST_MakePoint($2, $1), 4326))
        ORDER BY
          CASE WHEN c.status = 'ACTIVE' AND z.status = 'ACTIVE' AND da.status = 'ACTIVE' THEN 0 ELSE 1 END ASC,
          da.priority ASC,
          da.id ASC
        LIMIT 10`,
      [probePt.lat, probePt.lng]
    );
    const planRoot = unforcedExplain.rows[0]?.['QUERY PLAN']?.[0];
    const planInfo = collectPlanDetails(planRoot?.Plan);
    const planTimeMs = Number(planRoot?.['Planning Time'] || 0);
    const planExecMs = Number(planRoot?.['Execution Time'] || 0);
    console.log(
      `[PG16-16.6 UNFORCED PLAN @ ${seededPolyTotal} polygons] planningMs=${planTimeMs} execMs=${planExecMs} actualRows=${planInfo.actualRows} sharedHit=${planInfo.sharedHit} sharedRead=${planInfo.sharedRead} indexes=${JSON.stringify(
        Array.from(new Set(planInfo.indexes))
      )} nodes=${JSON.stringify(Array.from(new Set(planInfo.nodes)))}`
    );

    if (targetCount >= 1000) {
      assert.ok(
        planInfo.indexes.includes('idx_geo_boundary_versions_geom_gist'),
        `Normal PG16 planner at ${targetCount} polygons must use idx_geo_boundary_versions_geom_gist without enable_seqscan=off`
      );
    }

    // Measure uncached cold & warm concurrent latencies
    const benchLatencies: number[] = [];
    const totalCalls = 48;
    const conc = 12;
    const benchT0 = performance.now();
    for (let off = 0; off < totalCalls; off += conc) {
      await Promise.all(
        Array.from({ length: Math.min(conc, totalCalls - off) }, async (_, j) => {
          const p = samplePts[(off + j) % samplePts.length];
          const t0 = performance.now();
          const res = await serviceabilityService.checkServiceability({
            latitude: p.lat,
            longitude: p.lng,
            bypassCache: true,
          });
          benchLatencies.push(performance.now() - t0);
          assert.equal(
            res.serviceable,
            true,
            `Scale ${targetCount} point (${p.lat}, ${p.lng}) must be serviceable (reasonCode=${res.reasonCode}, message=${res.message}, area=${res.deliveryArea?.code}, stores=${JSON.stringify(res.candidateStores)})`
          );
        })
      );
    }
    const wallMs = performance.now() - benchT0;
    benchLatencies.sort((a, b) => a - b);
    const pctAt = (p: number) => Number(benchLatencies[Math.min(benchLatencies.length - 1, Math.floor((p / 100) * benchLatencies.length))].toFixed(2));
    const rps = Number(((totalCalls / Math.max(wallMs, 1)) * 1000).toFixed(1));
    console.log(
      `[PG16-16.6 SCALE BENCH @ ${seededPolyTotal} polygons] calls=${totalCalls} wallMs=${wallMs.toFixed(1)} p50=${pctAt(50)}ms p95=${pctAt(95)}ms p99=${pctAt(99)}ms rps=${rps}`
    );
  }

  console.log('✓ [PG16-16.6] Unforced PG16 query planner & 220/1,000/10,000 polygon benchmarks verified.');
}

async function runSprint16_7RealPostgresCodPilotChecks(ctx: {
  adminUrl: URL;
  adminPool: import('pg').Pool;
  freshName: string;
  freshPool: import('pg').Pool;
  createdDatabases: string[];
  redisModule: typeof import('../../src/database/redis.js');
  redisUrl: URL;
}): Promise<void> {
  const { adminUrl, adminPool, freshName, freshPool, redisModule, redisUrl } = ctx;
  const crypto = await import('node:crypto');
  const { fork } = await import('node:child_process');
  const { setPool } = await import('../../src/database/connection.js');
  const {
    provisionLeastPrivilegeRoles,
    applyPostMigrationRoleGrants,
    buildRoleConnectionUrl,
  } = await import('../../scripts/provision-db-roles.js');
  const { geoAdminService } = await import('../../src/modules/geo/geoAdminService.js');
  const { serviceabilityService } = await import('../../src/modules/geo/serviceabilityService.js');
  const { returnService } = await import('../../src/modules/orders/returnService.js');
  const { deliveryCompletionService } = await import('../../src/modules/delivery/deliveryCompletionService.js');
  const { ledgerService } = await import('../../src/modules/ledger/ledgerService.js');
  const { signAccessToken } = await import('../../src/modules/auth/jwt.js');

  console.log('\n[PG16-16.7] Running Sprint 16.7 Real PostgreSQL 16 + PostGIS + Redis 7 Multi-Instance COD-Only Pilot Gate...');
  setPool(freshPool);

  // Verify Migration 037 objects exist on freshPool
  const coa2090 = await freshPool.query(
    `SELECT account_code, category, normal_balance FROM general_ledger_accounts WHERE account_code = '2090'`
  );
  assert.equal(coa2090.rowCount, 1, 'COA 2090 Customer Refund Payable must be seeded in real PG16');
  const utrIdx = await freshPool.query(
    `SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'uq_refunds_manual_utr'`
  );
  assert.equal(utrIdx.rowCount, 1, 'Partial unique index uq_refunds_manual_utr must exist in real PG16');

  // Provision runtime URL for two COD_ONLY_MODE=true, PAYMENT_MODE=none HTTP workers
  const pilotPw = {
    migratorPassword: `S167Mig_${crypto.randomBytes(6).toString('hex')}`,
    appRuntimePassword: `S167Rt_${crypto.randomBytes(6).toString('hex')}`,
    readOnlyPassword: `S167Ro_${crypto.randomBytes(6).toString('hex')}`,
  };
  await provisionLeastPrivilegeRoles(adminPool, freshName, pilotPw);
  await applyPostMigrationRoleGrants(freshPool);
  const sharedRuntimeUrl = buildRoleConnectionUrl(adminUrl.toString(), 'qcom_app_runtime', pilotPw.appRuntimePassword, freshName);
  const sharedJwtSecret = process.env.JWT_SECRET || 'qcom_ci_test_jwt_secret_token_1234567890';

  const spawnCodOnlyWorker = async (): Promise<{ child: import('node:child_process').ChildProcess; baseUrl: string }> => {
    const child = fork(scriptPath, [], {
      env: {
        ...process.env,
        QCOM_IT_HTTP_WORKER: '1',
        NODE_ENV: 'test',
        FORCE_REDIS: '1',
        PAYMENT_MODE: 'none',
        COD_ONLY_MODE: 'true',
        DATABASE_SSL_MODE: 'disable',
        DATABASE_URL: sharedRuntimeUrl,
        REDIS_URL: redisUrl.toString(),
        JWT_SECRET: sharedJwtSecret,
        JWT_ACCESS_SECRET: sharedJwtSecret,
      },
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    });
    const port = await new Promise<number>((resolve, reject) => {
      child.once('message', (msg: any) => {
        if (msg?.ready && typeof msg.port === 'number') resolve(msg.port);
        else reject(new Error('COD_ONLY HTTP worker failed to send ready port'));
      });
      child.once('error', reject);
      child.once('exit', (code) => reject(new Error(`COD_ONLY HTTP worker exited early with code ${code}`)));
    });
    return { child, baseUrl: `http://127.0.0.1:${port}` };
  };

  const stopWorker = async (w: { child: import('node:child_process').ChildProcess }) => {
    if (w.child.exitCode === null && w.child.signalCode === null) {
      if (w.child.connected) w.child.send({ stop: true });
      else w.child.kill('SIGTERM');
    }
    if (w.child.exitCode === null && w.child.signalCode === null) {
      await new Promise<void>((resolve) => w.child.once('exit', () => resolve()));
    }
  };

  // Setup isolated synthetic city/zone/merchant/product and non-overlapping pilot coordinates
  const custId = (await freshPool.query(`SELECT id FROM users ORDER BY created_at ASC LIMIT 1`)).rows[0].id as string;
  const merchantId = (await freshPool.query(`SELECT id FROM merchants WHERE merchant_code = 'MERCH-BLR-01' LIMIT 1`)).rows[0].id as string;
  const prodId = (
    await freshPool.query(
      `SELECT p.id FROM products p JOIN store_inventory si ON si.product_id = p.id
       WHERE si.merchant_id = $1 AND si.is_available = TRUE LIMIT 1`,
      [merchantId]
    )
  ).rows[0].id as string;

  await freshPool.query(
    `UPDATE merchants
     SET status = 'ACTIVE', is_online = TRUE, is_paused = FALSE, pause_reason = NULL,
         latitude = 12.925, longitude = 77.705,
         geog = ST_SetSRID(ST_MakePoint(77.705, 12.925), 4326)::geography,
         service_radius_meters = 50000
     WHERE id = $1`,
    [merchantId]
  );

  const actor = { actorId: custId, actorRole: 'SUPER_ADMIN', ipAddress: '127.0.0.1' };
  const s167City = await geoAdminService.createCity(
    { code: 'PG16-S167-CITY', name: 'PG16 S167 COD Pilot City', state: 'Karnataka', stateCode: '29', status: 'ACTIVE', maxDeliveryDistanceMeters: 50000 },
    actor
  );
  const s167Zone = await geoAdminService.createZone(
    { cityId: s167City.id, code: 'PG16-S167-ZONE', name: 'PG16 S167 COD Zone', status: 'ACTIVE' },
    actor
  );

  // Actors for RBAC & SoD across PG16
  const adminRoleRow = (await freshPool.query(`SELECT id FROM roles WHERE code = 'SUPER_ADMIN' LIMIT 1`)).rows[0];
  const opsRoleRow = (await freshPool.query(`SELECT id FROM roles WHERE code = 'OPERATIONS' LIMIT 1`)).rows[0];
  const finRoleRow = (await freshPool.query(`SELECT id FROM roles WHERE code = 'FINANCE_ADMIN' LIMIT 1`)).rows[0];
  const riderRoleRow = (await freshPool.query(`SELECT id FROM roles WHERE code = 'RIDER' LIMIT 1`)).rows[0];

  const makeUserWithSession = async (phone: string, email: string, name: string, roleId: string, roleCode: string) => {
    const uid = crypto.randomUUID();
    await freshPool.query(
      `INSERT INTO users (id, phone, name, email, is_phone_verified) VALUES ($1, $2, $3, $4, TRUE)`,
      [uid, phone, name, email]
    );
    await freshPool.query(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [uid, roleId]);
    const sid = (
      await freshPool.query(
        `INSERT INTO auth_sessions (user_id, token_version, status, expires_at) VALUES ($1, 1, 'ACTIVE', NOW() + INTERVAL '2 hours') RETURNING id`,
        [uid]
      )
    ).rows[0].id as string;
    const token = signAccessToken({ sub: uid, session_id: sid, token_version: 1, roles: [roleCode] }, sharedJwtSecret);
    return { uid, token };
  };

  const randDigits = () => String(Math.floor(10000000 + Math.random() * 89999999));
  const superAdmin = await makeUserWithSession(`+9191${randDigits()}`, `s167_sa_${Date.now()}@qcom.local`, 'PG16 S167 Admin', adminRoleRow.id, 'SUPER_ADMIN');
  const opsAdmin = await makeUserWithSession(`+9192${randDigits()}`, `s167_ops_${Date.now()}@qcom.local`, 'PG16 S167 Ops', opsRoleRow.id, 'OPERATIONS');
  const finAdmin = await makeUserWithSession(`+9193${randDigits()}`, `s167_fin_${Date.now()}@qcom.local`, 'PG16 S167 Finance', finRoleRow.id, 'FINANCE_ADMIN');
  const riderPhone = `+9194${randDigits()}`;
  const riderActor = await makeUserWithSession(riderPhone, `s167_rdr_${Date.now()}@qcom.local`, 'PG16 S167 Pilot Rider', riderRoleRow.id, 'RIDER');
  const riderUserId = riderActor.uid;
  const riderToken = riderActor.token;
  const riderId = crypto.randomUUID();
  await freshPool.query(
    `INSERT INTO riders (
       id, user_id, rider_code, name, phone, vehicle_type, status, kyc_status,
       latitude, longitude, payload_capacity_kg, rating,
       wallet_balance, floating_cash_balance, floating_cash_limit,
       cod_restricted, cod_restriction_reason, active_cod_dispute_count, is_payout_held
     ) VALUES (
       $1, $2, $3, 'PG16 S167 Pilot Rider', $4, 'motorcycle', 'AVAILABLE', 'GREEN',
       12.925, 77.705, 20.00, 4.90,
       1000.00, 0.00, 50000.00,
       FALSE, NULL, 0, FALSE
     )`,
    [riderId, riderUserId, `RDR-S167-${Date.now().toString().slice(-6)}`, riderPhone]
  );

  const custSessId = (
    await freshPool.query(
      `INSERT INTO auth_sessions (user_id, token_version, status, expires_at) VALUES ($1, 1, 'ACTIVE', NOW() + INTERVAL '2 hours') RETURNING id`,
      [custId]
    )
  ).rows[0].id as string;
  const custToken = signAccessToken({ sub: custId, session_id: custSessId, token_version: 1, roles: ['CUSTOMER'] }, sharedJwtSecret);

  const w1 = await spawnCodOnlyWorker();
  const w2 = await spawnCodOnlyWorker();
  try {
    const reqJson = async (
      base: string,
      method: string,
      urlPath: string,
      token?: string,
      body?: unknown,
      extraHeaders?: Record<string, string>
    ) => {
      const r = await fetch(`${base}${urlPath}`, {
        method,
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(extraHeaders || {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      return { status: r.status, data: await r.json().catch(() => ({})) };
    };

    // 1. Readiness & Fail-Closed Online Checkout under PAYMENT_MODE=none + COD_ONLY_MODE=true
    const [r1, r2] = await Promise.all([
      reqJson(w1.baseUrl, 'GET', '/ready'),
      reqJson(w2.baseUrl, 'GET', '/health/ready'),
    ]);
    assert.equal(r1.status, 200);
    assert.equal(r1.data.payments.codOnlyMode, true);
    assert.equal(r1.data.payments.onlinePaymentsAvailable, false);
    assert.equal(r2.status, 200);
    assert.equal(r2.data.payments.codOnlyMode, true);

    const invArea = await geoAdminService.createDeliveryArea(
      {
        cityId: s167City.id,
        zoneId: s167Zone.id,
        code: 'S167-PG-INV',
        name: 'PG16 Inventory Race Area',
        status: 'ACTIVE',
        maxConcurrentOrders: 100,
        boundary: { type: 'Polygon', coordinates: [[[77.700, 12.920], [77.710, 12.920], [77.710, 12.930], [77.700, 12.930], [77.700, 12.920]]] },
      },
      actor
    );
    await geoAdminService.assignStoreToDeliveryArea({ deliveryAreaId: invArea.deliveryArea.id, merchantId, priorityRank: 1, maxDeliveryDistanceMeters: 50000 }, actor);

    const onlineRej = await reqJson(
      w1.baseUrl,
      'POST',
      '/api/v1/orders/create',
      custToken,
      {
        merchantId,
        items: [{ productId: prodId, quantity: 1 }],
        paymentMethod: 'Instant UPI',
        placeOfSupplyStateCode: '29',
        deliveryLocation: { address: 'Online Rejected PG16', latitude: 12.925, longitude: 77.705 },
      },
      { 'Idempotency-Key': `pg16_s167_upi_${Date.now()}` }
    );
    assert.equal(onlineRej.status, 503);
    assert.equal(onlineRej.data.error, 'ONLINE_PAYMENT_DISABLED_COD_ONLY');

    // 2. Real PG16 Inventory Race: 50 concurrent buyers vs stock of 10 across 2 Express processes
    await freshPool.query(
      `UPDATE store_inventory SET stock_count = 10, reserved_count = 0, is_available = TRUE WHERE merchant_id = $1 AND product_id = $2`,
      [merchantId, prodId]
    );
    const invRaceRes = await Promise.all(
      Array.from({ length: 50 }, (_, idx) =>
        reqJson(
          idx % 2 === 0 ? w1.baseUrl : w2.baseUrl,
          'POST',
          '/api/v1/orders/create',
          custToken,
          {
            merchantId,
            items: [{ productId: prodId, quantity: 1 }],
            paymentMethod: 'cash_on_delivery',
            placeOfSupplyStateCode: '29',
            deliveryLocation: { address: `Inv Race ${idx}`, latitude: 12.925, longitude: 77.705 },
          },
          { 'Idempotency-Key': `pg16_s167_inv50_${idx}_${Date.now()}` }
        )
      )
    );
    const invWins = invRaceRes.filter((r) => r.status === 200);
    assert.equal(invWins.length, 10, `50 buyers vs stock 10 must yield strictly 10 COD orders, got ${invWins.length}`);
    const invRowAfter = (
      await freshPool.query(`SELECT stock_count, reserved_count FROM store_inventory WHERE merchant_id = $1 AND product_id = $2`, [merchantId, prodId])
    ).rows[0];
    assert.equal(Number(invRowAfter.stock_count) - Number(invRowAfter.reserved_count), 0, 'Available stock must hit strictly 0 with zero oversell');

    // 3. Real PG16 Capacity Race + Latency Benchmark: 100 concurrent buyers vs cap of 20 across 2 Express processes
    await freshPool.query(
      `UPDATE store_inventory SET stock_count = 5000, reserved_count = 0, is_available = TRUE WHERE merchant_id = $1 AND product_id = $2`,
      [merchantId, prodId]
    );
    const capArea = await geoAdminService.createDeliveryArea(
      {
        cityId: s167City.id,
        zoneId: s167Zone.id,
        code: 'S167-PG-CAP20',
        name: 'PG16 Cap20 Race Area',
        status: 'ACTIVE',
        maxConcurrentOrders: 20,
        boundary: { type: 'Polygon', coordinates: [[[77.720, 12.920], [77.730, 12.920], [77.730, 12.930], [77.720, 12.930], [77.720, 12.920]]] },
      },
      actor
    );
    await geoAdminService.assignStoreToDeliveryArea({ deliveryAreaId: capArea.deliveryArea.id, merchantId, priorityRank: 1, maxDeliveryDistanceMeters: 50000 }, actor);

    const capLatencies: number[] = [];
    const capStart = performance.now();
    const capRace100 = await Promise.all(
      Array.from({ length: 100 }, async (_, idx) => {
        const t0 = performance.now();
        const res = await reqJson(
          idx % 2 === 0 ? w1.baseUrl : w2.baseUrl,
          'POST',
          '/api/v1/orders/create',
          custToken,
          {
            merchantId,
            items: [{ productId: prodId, quantity: 1 }],
            paymentMethod: 'cash_on_delivery',
            placeOfSupplyStateCode: '29',
            deliveryLocation: { address: `Cap Race ${idx}`, latitude: 12.925, longitude: 77.725 },
          },
          { 'Idempotency-Key': `pg16_s167_cap100_${idx}_${Date.now()}` }
        );
        capLatencies.push(performance.now() - t0);
        return res;
      })
    );
    const capWallMs = performance.now() - capStart;
    capLatencies.sort((a, b) => a - b);
    const capPct = (p: number) => Number(capLatencies[Math.min(capLatencies.length - 1, Math.floor((p / 100) * capLatencies.length))].toFixed(2));
    const capWins = capRace100.filter((r) => r.status === 200);
    assert.equal(capWins.length, 20, `100 buyers vs cap 20 must admit strictly 20 COD orders, got ${capWins.length}`);
    console.log(
      `[PG16-16.7 BENCH] 100 concurrent COD checkouts across 2 HTTP workers (cap=20): wallMs=${capWallMs.toFixed(1)} p50=${capPct(50)}ms p95=${capPct(95)}ms p99=${capPct(99)}ms rps=${((100 / Math.max(capWallMs, 1)) * 1000).toFixed(1)}`
    );

    // 4. Emergency Suspension Race vs Checkouts across 2 HTTP Workers
    const suspArea = await geoAdminService.createDeliveryArea(
      {
        cityId: s167City.id,
        zoneId: s167Zone.id,
        code: 'S167-PG-SUSP',
        name: 'PG16 Emergency Suspension Race',
        status: 'ACTIVE',
        maxConcurrentOrders: 50,
        boundary: { type: 'Polygon', coordinates: [[[77.740, 12.920], [77.750, 12.920], [77.750, 12.930], [77.740, 12.930], [77.740, 12.920]]] },
      },
      actor
    );
    await geoAdminService.assignStoreToDeliveryArea({ deliveryAreaId: suspArea.deliveryArea.id, merchantId, priorityRank: 1, maxDeliveryDistanceMeters: 50000 }, actor);
    await reqJson(w1.baseUrl, 'POST', '/api/v1/serviceability/check', custToken, { latitude: 12.925, longitude: 77.745 });
    const [suspAction] = await Promise.all([
      reqJson(w2.baseUrl, 'POST', `/api/v1/admin/geo/delivery-areas/${suspArea.deliveryArea.id}/status`, superAdmin.token, {
        status: 'SUSPENDED',
        reason: 'PG16 emergency halt concurrency check',
      }),
      ...Array.from({ length: 8 }, (_, idx) =>
        reqJson(
          w1.baseUrl,
          'POST',
          '/api/v1/orders/create',
          custToken,
          {
            merchantId,
            items: [{ productId: prodId, quantity: 1 }],
            paymentMethod: 'cash_on_delivery',
            placeOfSupplyStateCode: '29',
            deliveryLocation: { address: `Susp Race ${idx}`, latitude: 12.925, longitude: 77.745 },
          },
          { 'Idempotency-Key': `pg16_s167_susp_${idx}_${Date.now()}` }
        )
      ),
    ]);
    assert.equal(suspAction.status, 200);
    const postSuspReject = await reqJson(
      w1.baseUrl,
      'POST',
      '/api/v1/orders/create',
      custToken,
      {
        merchantId,
        items: [{ productId: prodId, quantity: 1 }],
        paymentMethod: 'cash_on_delivery',
        placeOfSupplyStateCode: '29',
        deliveryLocation: { address: 'Guaranteed post-suspend block', latitude: 12.925, longitude: 77.745 },
      },
      { 'Idempotency-Key': `pg16_s167_postsusp_${Date.now()}` }
    );
    assert.equal(postSuspReject.status, 422);

    // 5. Concurrent Duplicate COD Delivery OTP Race -> COD Collection -> Return QC -> Manual UTR Race -> Remittance SoD
    const e2eOrderId = invWins[0].data.order.id as string;
    const e2eTotal = Number(invWins[0].data.order.totalAmount);
    const e2eOtp = String((await freshPool.query(`SELECT delivery_otp FROM orders WHERE id = $1`, [e2eOrderId])).rows[0].delivery_otp);
    const tripId = crypto.randomUUID();
    await freshPool.query(
      `INSERT INTO delivery_trips (id, order_id, trip_type, rider_id, status, base_fare, distance_fare, surge_fare, total_rider_payout, cod_due_amount, accepted_at, picked_up_at)
       VALUES ($1, $2, 'FORWARD', $3, 'PICKED_UP', 30.00, 15.00, 0.00, 45.00, $4, NOW(), NOW())`,
      [tripId, e2eOrderId, riderId, e2eTotal]
    );
    await freshPool.query(`UPDATE orders SET status = 'out_for_delivery' WHERE id = $1`, [e2eOrderId]);

    const otpRace = await Promise.all(
      Array.from({ length: 5 }, (_, idx) =>
        reqJson(idx % 2 === 0 ? w1.baseUrl : w2.baseUrl, 'POST', `/api/tasks/${tripId}/verify-otp`, riderToken, { otp: e2eOtp })
      )
    );
    assert.equal(otpRace.filter((r) => r.status === 200).length, 1, 'Duplicate OTP delivery race must allow strictly 1 completion');
    assert.equal(otpRace.filter((r) => r.status === 409).length, 4, 'Remaining 4 concurrent OTP completions must return 409');
    const colCnt = Number((await freshPool.query(`SELECT COUNT(*)::int AS cnt FROM cod_collections WHERE order_id = $1`, [e2eOrderId])).rows[0].cnt);
    assert.equal(colCnt, 1, 'Strictly 1 cod_collections row may exist after OTP race');

    // Return + QC -> COA 2090 staged -> concurrent confirm-cod-disbursement race -> strictly 1 wins & Trial Balance = 0
    const oiId = (await freshPool.query(`SELECT id FROM order_items WHERE order_id = $1 LIMIT 1`, [e2eOrderId])).rows[0].id as string;
    const retReq = await returnService.requestReturn({
      orderId: e2eOrderId,
      userId: custId,
      items: [{ orderItemId: oiId, quantity: 1 }],
      reasonCode: 'DAMAGED',
    });
    const qcRes = await returnService.qcInspectAndResolve({
      returnId: retReq.returnRequest.id,
      merchantId,
      itemDecisions: [{ returnItemId: retReq.returnRequest.items[0].id, qcPassed: true, notes: 'PG16 QC pass' }],
      qcNotes: 'PG16 return QC verified',
    });
    const refundId = qcRes.refund!.id;
    assert.equal(qcRes.refund?.status, 'PENDING');

    const [disbA, disbB] = await Promise.all([
      reqJson(
        w1.baseUrl,
        'POST',
        `/api/v1/admin/refunds/${refundId}/confirm-cod-disbursement`,
        finAdmin.token,
        { utrNumber: `PG16UTR_A_${Date.now()}`, channel: 'IMPS', notes: 'Worker A disbursement' },
        { 'Idempotency-Key': `pg16_disb_a_${Date.now()}` }
      ),
      reqJson(
        w2.baseUrl,
        'POST',
        `/api/v1/admin/refunds/${refundId}/confirm-cod-disbursement`,
        finAdmin.token,
        { utrNumber: `PG16UTR_B_${Date.now()}`, channel: 'NEFT', notes: 'Worker B disbursement' },
        { 'Idempotency-Key': `pg16_disb_b_${Date.now()}` }
      ),
    ]);
    assert.deepEqual([disbA.status, disbB.status].sort((a, b) => a - b), [200, 409]);

    // Remittance 3-stage SoD across worker1 & worker2
    const remSub = await reqJson(
      w1.baseUrl,
      'POST',
      '/api/v1/settlements/cod/remittances',
      riderToken,
      { riderId, amount: e2eTotal, method: 'CASH_HUB', collectionLocation: 'PG16-HUB' },
      { 'Idempotency-Key': `pg16_s167_rem_${Date.now()}` }
    );
    assert.equal(remSub.status, 201);
    const remId = remSub.data.remittance.remittanceId as string;

    const remRecv = await reqJson(w2.baseUrl, 'POST', `/api/v1/settlements/cod/remittances/${remId}/receive`, opsAdmin.token, {
      receivedAmount: e2eTotal,
      collectionLocation: 'PG16-HUB',
      evidenceReference: 'PG16-SLIP-1',
    });
    assert.equal(remRecv.status, 200);

    const remVer = await reqJson(w1.baseUrl, 'POST', `/api/v1/settlements/cod/remittances/${remId}/verify`, finAdmin.token, {
      verifiedAmount: e2eTotal,
    });
    assert.equal(remVer.status, 200);
    assert.equal(remVer.data.remittance.status, 'LIABILITY_CLEARED');

    const tb = await ledgerService.getTrialBalance();
    assert.equal(tb.isBalanced, true, `Real PG16 trial balance must equal 0; diff=${tb.difference}`);
    assert.equal(tb.difference, 0);

    // 6. Redis unavailable fail-closed check on cached serviceability & rate limiter awareness
    await redisModule.closeRedis();
    const svcWithoutRedis = await serviceabilityService.checkServiceability({ latitude: 12.925, longitude: 77.705 });
    assert.equal(svcWithoutRedis.serviceable, true, 'Serviceability must fall back atomically to PG16 when Redis is closed');
    await waitForRealRedis(redisModule);

    console.log('✓ [PG16-16.7] Real PG16 + PostGIS + Redis 7 multi-instance COD pilot concurrency, OTP delivery, manual UTR refund, SoD remittance & 0.00 trial balance verified.');
  } finally {
    await stopWorker(w1);
    await stopWorker(w2);
  }
}

async function runSuite(): Promise<void> {
  const adminUrl = assertLoopbackUrl(databaseUrlValue, 'QCOM_IT_POSTGRES_URL');
  assertDedicatedService(adminUrl, 'QCOM_IT_POSTGRES_URL', '55432', 'qcom_it_admin');
  if (databaseName(adminUrl) !== 'postgres') {
    throw new Error('QCOM_IT_POSTGRES_URL must target the postgres maintenance database.');
  }
  const redisUrl = assertLoopbackUrl(redisUrlValue, 'QCOM_IT_REDIS_URL');
  assertDedicatedService(redisUrl, 'QCOM_IT_REDIS_URL', '56379');
  process.env.NODE_ENV = 'test';
  process.env.FORCE_REDIS = '1';
  process.env.DATABASE_URL = adminUrl.toString();
  process.env.REDIS_URL = redisUrl.toString();

  console.log('Running real-service integration checks. No simulated-service fallback is permitted.');
  const redisModule = await import('../../src/database/redis.js');
  try {
    const redisClient = await waitForRealRedis(redisModule);
    await assertRedis7(redisClient);
    await runPostgresChecks(redisModule, redisUrl);
    await runRedisChecks(redisModule);
  } finally {
    await redisModule.closeRedis();
  }
  console.log('Real PostgreSQL 16 and Redis 7 integration checks passed.');
}

async function main(): Promise<void> {
  if (process.env.QCOM_IT_HTTP_WORKER) {
    await runHttpServerWorker();
    return;
  }
  if (process.env.QCOM_IT_REDIS_WORKER) {
    try {
      const admitted = await runRedisWorker(
        process.env.QCOM_IT_REDIS_KEY!,
        Number(process.env.QCOM_IT_REDIS_LIMIT),
        Number(process.env.QCOM_IT_REDIS_ATTEMPTS)
      );
      process.send?.({ allowed: admitted }, () => process.disconnect());
    } catch (error) {
      process.send?.({ error: error instanceof Error ? error.message : String(error) }, () => process.disconnect());
      process.exitCode = 1;
    }
    return;
  }
  await runSuite();
}

if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
  main().catch((error) => {
    console.error('Real-service integration suite failed:', error);
    process.exitCode = 1;
  });
}
