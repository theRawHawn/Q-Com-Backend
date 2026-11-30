import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/app.js';
import {
  env,
  EnvConfig,
  parseEnvObject,
  validateProductionSecurity,
} from '../src/config/env.js';
import { securityHeadersMiddleware } from '../src/middleware/securityHeaders.js';
import { setPool } from '../src/database/connection.js';
import { runMigrations } from '../src/database/migrator.js';
import { runSeeds } from '../seeds/seedData.js';
import { AuthService } from '../src/modules/auth/authService.js';
import { metricsService } from '../src/modules/observability/metricsService.js';
import { alertService, ALERT_ESCALATION_POLICY } from '../src/modules/observability/alertService.js';
import { OutboxService, outboxService } from '../src/modules/outbox/outboxService.js';
import { orderService } from '../src/modules/orders/orderService.js';
import { createTestDatabase } from './helpers/testDb.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BACKEND_ROOT = path.resolve(__dirname, '..');

function makeValidProdEnv(overrides: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    NODE_ENV: 'production',
    PORT: '4000',
    LOG_LEVEL: 'info',
    DATABASE_URL: 'postgresql://qcom_app_runtime:StrongAppRuntimePass_2026!@db.internal:5432/qcom_prod',
    DATABASE_POOL_URL: 'postgresql://qcom_app_runtime:StrongAppRuntimePass_2026!@pgbouncer.internal:6432/qcom_prod',
    DATABASE_MIGRATION_URL: 'postgresql://qcom_migrator:StrongMigratorPass_2026!@db.internal:5432/qcom_prod',
    DATABASE_REPORTING_URL: 'postgresql://qcom_readonly:StrongReadOnlyPass_2026!@replica.internal:5432/qcom_prod',
    DATABASE_SSL_REJECT_UNAUTHORIZED: 'true',
    REDIS_URL: 'rediss://:StrongRedisPassword_2026!@redis.internal:6380',
    PAYMENT_MODE: 'none',
    TELEPHONY_MODE: 'twilio',
    CORS_ALLOWED_ORIGINS: 'https://app.qcom.example,https://admin.qcom.example',
    TRUST_PROXY_CIDRS: '10.0.0.0/8',
    JWT_SECRET: 'prod_jwt_fallback_distinct_key_at_least_32_chars_001',
    JWT_ACCESS_SECRET: 'prod_jwt_access_secret_distinct_at_least_32_chars_002',
    JWT_REFRESH_SECRET: 'prod_jwt_refresh_secret_distinct_at_least_32_chars_003',
    PAYMENT_SECRET: 'prod_payment_internal_hmac_secret_at_least_32_chars_004',
    PAYMENT_WEBHOOK_SECRET: 'prod_payment_webhook_secret_at_least_32_chars_005',
    RAZORPAY_WEBHOOK_SECRET: 'prod_payment_webhook_secret_at_least_32_chars_005',
    EINVOICING_ENABLED: 'false',
    ...overrides,
  };
}

export async function runSprint16_3ProductionReadinessTests(): Promise<void> {
  console.log('\n================================================================================');
  console.log('  SPRINT 16.3 — PRODUCTION INFRASTRUCTURE READINESS, SECURITY & ALERTING SUITE');
  console.log('================================================================================');

  const { pool } = createTestDatabase();
  setPool(pool);
  await runMigrations({ poolOverride: pool });
  await runSeeds(pool);
  metricsService.resetForTest();
  alertService.resetForTest();

  const app = createApp();
  const authService = new AuthService();

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  async function apiCall(
    pathUrl: string,
    opts: { method?: string; token?: string; body?: any } = {}
  ): Promise<{ status: number; data: any; headers: Headers }> {
    const res = await fetch(`${baseUrl}${pathUrl}`, {
      method: opts.method || 'GET',
      headers: {
        'Content-Type': 'application/json',
        ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
      },
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    });
    const text = await res.text();
    let data: any = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = { raw: text };
    }
    return { status: res.status, data, headers: res.headers };
  }

  let passedGroups = 0;

  try {
    const adminAuth = await authService.adminLogin(
      'EMP-001',
      process.env.SEED_ADMIN_PASSWORD || 'QcomSeedAdmin#2026',
      '127.0.0.1',
      'AdminPortal',
      pool
    );
    const adminToken = adminAuth.accessToken;

    const custOtp = await authService.requestOtp('+91-9876543210', 'LOGIN', '127.0.0.1', pool);
    const custAuth = await authService.verifyOtp(
      '+91-9876543210',
      custOtp.debugOtp!,
      'LOGIN',
      '127.0.0.1',
      'CustomerApp',
      'Sprint16.3 Customer',
      pool
    );
    const custToken = custAuth.accessToken;
    const custUserId = custAuth.user.id;

    // =========================================================================
    // GROUP 1: Phase B — Zod v4 Upgrade, Strict Boolean Coercion & Prod Gate
    // =========================================================================
    console.log('[Group 1] Verifying Zod v4 schema bounds, strict boolean coercion, and fail-closed env validation...');

    // 1.1 Valid production posture with PAYMENT_MODE=none passes cleanly
    const validParsed = parseEnvObject(makeValidProdEnv());
    assert.equal(validParsed.PAYMENT_MODE, 'none');
    assert.equal(validParsed.DATABASE_SSL_REJECT_UNAUTHORIZED, true);
    assert.equal(validParsed.EINVOICING_ENABLED, false);
    assert.equal(validParsed.ALERT_WEBHOOK_TIMEOUT_MS, 3000);

    // 1.2 CRITICAL BUG FIX CHECK: DATABASE_SSL_REJECT_UNAUTHORIZED='false' or '0' must parse to false AND fail closed in prod!
    const testParsedFalse = parseEnvObject({
      NODE_ENV: 'test',
      DATABASE_SSL_REJECT_UNAUTHORIZED: 'false',
      EINVOICING_ENABLED: '0',
    });
    assert.equal(testParsedFalse.DATABASE_SSL_REJECT_UNAUTHORIZED, false, 'String "false" must parse to boolean false.');
    assert.equal(testParsedFalse.EINVOICING_ENABLED, false, 'String "0" must parse to boolean false.');

    assert.throws(
      () => parseEnvObject(makeValidProdEnv({ DATABASE_SSL_REJECT_UNAUTHORIZED: 'false' })),
      /Database TLS certificate validation cannot be disabled in production/i,
      'Production DATABASE_SSL_REJECT_UNAUTHORIZED="false" must fail closed!'
    );
    assert.throws(
      () => parseEnvObject(makeValidProdEnv({ DATABASE_SSL_REJECT_UNAUTHORIZED: '0' })),
      /Database TLS certificate validation cannot be disabled in production/i,
      'Production DATABASE_SSL_REJECT_UNAUTHORIZED="0" must fail closed!'
    );
    assert.throws(
      () => parseEnvObject(makeValidProdEnv({ DATABASE_SSL_REJECT_UNAUTHORIZED: 'not_a_boolean' })),
      /Invalid environment configuration/i,
      'Invalid boolean string must fail schema validation.'
    );

    // 1.3 Zod v4 DoS / bounds regression guard: oversized DATABASE_URL & invalid ALERT_WEBHOOK_URL rejected
    assert.throws(
      () => parseEnvObject({ NODE_ENV: 'test', DATABASE_URL: `postgresql://localhost:5432/${'a'.repeat(1100)}` }),
      /Invalid environment configuration/i
    );
    assert.throws(
      () => parseEnvObject({ NODE_ENV: 'test', ALERT_WEBHOOK_URL: `https://example.com/${'x'.repeat(600)}` }),
      /Invalid environment configuration/i
    );

    passedGroups++;
    console.log('✓ Group 1 passed.');

    // =========================================================================
    // GROUP 2: Phase E — Tightened Production Security Config, Headers & Role Script
    // =========================================================================
    console.log('[Group 2] Verifying Phase E production secret hygiene, transport security, headers & role script fail-closed...');

    assert.throws(
      () => parseEnvObject(makeValidProdEnv({
        DATABASE_REPORTING_URL: 'postgresql://qcom_app_runtime:StrongAppRuntimePass_2026!@db.internal:5432/qcom_prod',
      })),
      /DATABASE_REPORTING_URL must use dedicated read-only credentials/i
    );
    assert.throws(
      () => parseEnvObject(makeValidProdEnv({
        DATABASE_URL: 'postgresql://qcom_app_runtime:qcom_password@db.internal:5432/qcom_prod',
      })),
      /requires a non-template, strong credential/i
    );
    assert.throws(
      () => parseEnvObject(makeValidProdEnv({ REDIS_URL: 'redis://:StrongRedisPassword_2026!@redis.internal:6379' })),
      /non-local REDIS_URL must use TLS \(rediss:\/\/\)/i
    );
    assert.throws(
      () => parseEnvObject(makeValidProdEnv({ REDIS_URL: 'rediss://redis.internal:6379' })),
      /non-local REDIS_URL requires authentication credentials/i
    );
    assert.throws(
      () => parseEnvObject(makeValidProdEnv({ CORS_ALLOWED_ORIGINS: 'https://app.qcom.example, *' })),
      /Wildcard CORS origin/i
    );
    assert.throws(
      () => parseEnvObject(makeValidProdEnv({ JWT_REFRESH_SECRET: 'prod_jwt_access_secret_distinct_at_least_32_chars_002' })),
      /JWT_ACCESS_SECRET and JWT_REFRESH_SECRET must be distinct/i
    );
    assert.throws(
      () => parseEnvObject(makeValidProdEnv({ ALERT_WEBHOOK_URL: 'http://alerts.internal/hook', ALERT_WEBHOOK_SECRET: 'strong_alert_hmac_secret_2026' })),
      /ALERT_WEBHOOK_URL must use HTTPS/i
    );
    assert.throws(
      () => parseEnvObject(makeValidProdEnv({ ALERT_WEBHOOK_URL: 'https://alerts.internal/hook', ALERT_WEBHOOK_SECRET: 'short' })),
      /ALERT_WEBHOOK_URL requires high-entropy ALERT_WEBHOOK_SECRET/i
    );
    assert.throws(
      () => parseEnvObject(makeValidProdEnv({ PAYMENT_SECRET: 'short_secret' })),
      /high-entropy non-default PAYMENT_SECRET/i
    );

    // Verify securityHeadersMiddleware adds Permissions-Policy & HSTS on HTTPS/production
    const headerCapture: Record<string, string> = {};
    securityHeadersMiddleware(
      { secure: true, headers: {} } as any,
      { setHeader: (k: string, v: string) => { headerCapture[k.toLowerCase()] = v; } } as any,
      () => {}
    );
    assert.equal(headerCapture['permissions-policy'], 'geolocation=(), microphone=(), camera=()');
    assert.ok(headerCapture['strict-transport-security']?.includes('max-age=31536000'));
    assert.equal(headerCapture['x-content-type-options'], 'nosniff');

    // Verify provision-db-roles.ts CLI fails closed in NODE_ENV=production without explicit strong passwords
    assert.throws(
      () =>
        execFileSync('npx', ['tsx', path.join(BACKEND_ROOT, 'scripts/provision-db-roles.ts')], {
          cwd: BACKEND_ROOT,
          env: {
            ...process.env,
            NODE_ENV: 'production',
            QCOM_MIGRATOR_PASSWORD: '',
            QCOM_APP_RUNTIME_PASSWORD: '',
            QCOM_READONLY_PASSWORD: '',
          },
          stdio: 'pipe',
        }),
      (err: any) => err?.status !== 0
    );

    passedGroups++;
    console.log('✓ Group 2 passed.');

    // =========================================================================
    // GROUP 3: Phase D — All 18 Failure Condition Alert Evaluators (21 Codes)
    // =========================================================================
    console.log('[Group 3] Verifying all 18 failure condition evaluators & alerting thresholds...');

    // Record simulated operational anomalies across DB rows & metricsService
    metricsService.recordAuthFailure();
    for (let i = 0; i < 21; i++) metricsService.recordAuthFailure();
    for (let i = 0; i < 5; i++) metricsService.recordWorkerFailure();
    for (let i = 0; i < 3; i++) metricsService.recordDependencyTimeout('postgres');
    metricsService.recordRateLimitRejection(true);
    for (let i = 0; i < 20; i++) metricsService.recordHttpRequest(i < 3 ? 500 : 200, 10);

    metricsService.registerWorker('stale_test_worker', 50);
    metricsService.recordWorkerHeartbeat('stale_test_worker', Date.now() - 500);
    metricsService.recordInfrastructureVerificationStatus('backup', 'FAILED', 'Simulated backup failure');
    metricsService.recordInfrastructureVerificationStatus('wal', 'FAILED', 'Simulated WAL failure');
    metricsService.recordInfrastructureVerificationStatus('pitr', 'FAILED', 'Simulated PITR failure');

    // Create a sample order so DB-backed alert anomaly rows reference a real order_id
    const merchRow = (await pool.query(`SELECT id, latitude, longitude FROM merchants LIMIT 1`)).rows[0];
    const prodRow = (
      await pool.query(
        `SELECT p.id FROM products p JOIN store_inventory si ON si.product_id = p.id WHERE si.merchant_id = $1 AND si.stock_count >= 10 LIMIT 1`,
        [merchRow.id]
      )
    ).rows[0];
    const anomalyOrderCreated = await orderService.createOrder({
      userId: custUserId,
      merchantId: merchRow.id,
      items: [{ productId: prodRow.id, quantity: 1 }],
      placeOfSupplyStateCode: '29',
      paymentMethod: 'Instant UPI',
      jobSite: {
        address: 'S163 Alert Anomaly Site',
        latitude: Number(merchRow.latitude) + 0.01,
        longitude: Number(merchRow.longitude) + 0.01,
      },
      idempotencyKey: `s163_anomaly_ord_${Date.now()}`,
    });
    const sampleOrderId = anomalyOrderCreated.order.id;
    await pool.query(
      `INSERT INTO outbox_events (id, event_type, aggregate_type, aggregate_id, payload, status)
       VALUES ($1, 'S163_DLQ', 'ORDER', $2, '{}', 'DEAD_LETTER')`,
      [crypto.randomUUID(), sampleOrderId]
    );
    await pool.query(
      `INSERT INTO refunds (id, refund_number, order_id, amount, reason_code, reason_description, refund_type, status, requires_manual_review, created_at, updated_at)
       VALUES ($1, $2, $3, 100.00, 'CUSTOMER_CANCELLED', 'Stale test refund', 'FULL', 'PROCESSING', TRUE, NOW() - INTERVAL '20 minutes', NOW())`,
      [crypto.randomUUID(), `RFND-S163-${Date.now()}`, sampleOrderId]
    );
    const reconRunId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO reconciliation_runs (id, run_type, triggered_by, status)
       VALUES ($1, 'TEST', 's163_alert_test', 'COMPLETED')`,
      [reconRunId]
    );
    await pool.query(
      `INSERT INTO reconciliation_discrepancies (
         id, discrepancy_key, run_id, category, severity, status, order_id, expected_amount, actual_amount, details
       )
       VALUES
         ($1, $5, $3, 'LEDGER_BALANCE_MISMATCH', 'CRITICAL', 'OPEN', $4, 100.00, 90.00, '{}'),
         ($2, $6, $3, 'COD_CASH_MISMATCH', 'HIGH', 'OPEN', $4, 500.00, 450.00, '{}')`,
      [
        crypto.randomUUID(),
        crypto.randomUUID(),
        reconRunId,
        sampleOrderId,
        `s163_disc_gl_${Date.now()}`,
        `s163_disc_cod_${Date.now()}`,
      ]
    );
    const sampleRider = await pool.query(`SELECT id FROM riders LIMIT 1`);
    if (sampleRider.rows.length > 0) {
      await pool.query(
        `INSERT INTO cod_remittances (id, remittance_reference, rider_id, submitted_amount, remittance_method, status, submitted_at, created_at)
         VALUES ($1, $2, $3, 1000.00, 'CASH_HUB', 'SUBMITTED', NOW() - INTERVAL '6 hours', NOW() - INTERVAL '6 hours')`,
        [crypto.randomUUID(), `REMIT-S163-${Date.now()}`, sampleRider.rows[0].id]
      );
    }

    const snap = await metricsService.getOperationalSnapshot();
    const byId = new Map(snap.alerts.map((a) => [a.id, a]));
    for (const requiredCode of [
      'BACKGROUND_WORKER_STOPPED',
      'REPEATED_WORKER_FAILURES',
      'OUTBOX_DEAD_LETTER_BACKLOG',
      'OPEN_RECONCILIATION_DISCREPANCIES',
      'CRITICAL_RECONCILIATION_DISCREPANCIES',
      'FINANCIAL_LEDGER_DISCREPANCIES',
      'COD_REMITTANCE_DISCREPANCIES',
      'STALE_COD_REMITTANCE_BACKLOG',
      'STALE_PROCESSING_REFUNDS',
      'BACKUP_VERIFICATION_FAILED',
      'WAL_ARCHIVING_FAILED',
      'PITR_VERIFICATION_FAILED',
      'AUTH_ABUSE_DETECTED',
      'RATE_LIMITER_UNAVAILABLE',
      'HIGH_HTTP_5XX_RATE',
      'DEPENDENCY_TIMEOUTS_ELEVATED',
    ]) {
      const evaluated = byId.get(requiredCode);
      assert.ok(evaluated, `Alert '${requiredCode}' must exist in operational evaluator.`);
      assert.equal(evaluated.triggered, true, `Alert '${requiredCode}' must trigger under simulated anomaly.`);
      assert.ok(evaluated.runbook.startsWith('runbooks/'), `Alert '${requiredCode}' must map to an incident runbook.`);
      assert.ok(evaluated.escalationTier.length > 0, `Alert '${requiredCode}' must map to an escalationTier.`);
    }
    for (const infraCode of ['DATABASE_UNAVAILABLE', 'DB_POOL_EXHAUSTION', 'DB_POOL_WAITING_CONTENTION', 'REDIS_UNHEALTHY', 'OUTBOX_PENDING_BACKLOG']) {
      assert.ok(byId.has(infraCode), `Alert evaluator '${infraCode}' must always be registered.`);
    }

    metricsService.resetForTest();
    passedGroups++;
    console.log('✓ Group 3 passed.');

    // =========================================================================
    // GROUP 4: Phase D — External Webhook HMAC Delivery, Cooldown & Failure Tolerance
    // =========================================================================
    console.log('[Group 4] Verifying UNCONFIGURED honesty, real signed HMAC webhook delivery, cooldown, resolution & outage safety...');

    // 4.1 When ALERT_WEBHOOK_URL is unset, status must explicitly report UNCONFIGURED
    const unconfiguredStatus = alertService.getExternalDeliveryStatus('', '');
    assert.equal(unconfiguredStatus.configured, false);
    assert.equal(unconfiguredStatus.status, 'UNCONFIGURED');
    assert.equal(unconfiguredStatus.transport, 'NONE');

    // 4.2 Real local HTTP sink verifies HMAC signature, delivery payload, cooldown anti-storm, and FIRING -> RESOLVED
    const receivedWebhooks: Array<{ signature: string; timestamp: string; body: any; rawBody: string }> = [];
    const webhookSecret = 'qcom_test_alert_hmac_secret_key_2026_12345';
    let sinkReturnStatus = 200;

    const sinkSrv = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8');
        receivedWebhooks.push({
          signature: String(req.headers['x-qcom-alert-signature'] || ''),
          timestamp: String(req.headers['x-qcom-alert-timestamp'] || ''),
          rawBody,
          body: JSON.parse(rawBody),
        });
        res.statusCode = sinkReturnStatus;
        res.end(sinkReturnStatus === 200 ? 'ok' : 'sink-error');
      });
    });
    await new Promise<void>((resolve) => sinkSrv.listen(0, '127.0.0.1', resolve));
    const sinkAddr = sinkSrv.address() as { port: number };
    const sinkUrl = `http://127.0.0.1:${sinkAddr.port}/alerts`;

    try {
      const sampleAlert = {
        id: 'TEST_S163_ALERT_DISPATCH',
        category: 'FINANCIAL' as const,
        severity: 'CRITICAL' as const,
        triggered: true,
        currentValue: 4,
        threshold: 0,
        message: 'Synthetic financial alert verification',
        runbook: 'runbooks/06-cod-reconciliation.md',
        escalationTier: 'FINANCE_ONCALL',
      };

      const dispatch1 = await alertService.evaluateAndDispatchAlerts({
        alerts: [sampleAlert],
        poolOverride: pool,
        webhookUrlOverride: sinkUrl,
        webhookSecretOverride: webhookSecret,
        cooldownSecondsOverride: 300,
      });
      assert.equal(dispatch1.dispatchedCount, 1);
      assert.equal(dispatch1.outcomes[0].deliveryStatus, 'DELIVERED');
      assert.equal(receivedWebhooks.length, 1);

      // Verify HMAC-SHA256 signature matches exact signed payload
      const wh = receivedWebhooks[0];
      const expectedSig =
        'sha256=' +
        crypto.createHmac('sha256', webhookSecret).update(`${wh.timestamp}.${wh.rawBody}`).digest('hex');
      assert.equal(wh.signature, expectedSig, 'Webhook receiver must verify HMAC-SHA256 signature.');
      assert.equal(wh.body.alertCode, 'TEST_S163_ALERT_DISPATCH');
      assert.equal(wh.body.escalationPolicy.acknowledgeSlaMinutes, ALERT_ESCALATION_POLICY.CRITICAL.acknowledgeSlaMinutes);

      // Anti-storm cooldown suppresses immediate repeat dispatch
      const dispatch2 = await alertService.evaluateAndDispatchAlerts({
        alerts: [sampleAlert],
        poolOverride: pool,
        webhookUrlOverride: sinkUrl,
        webhookSecretOverride: webhookSecret,
        cooldownSecondsOverride: 300,
      });
      assert.equal(dispatch2.dispatchedCount, 0);
      assert.equal(dispatch2.suppressedCount, 1);
      assert.equal(dispatch2.outcomes[0].deliveryStatus, 'SUPPRESSED_COOLDOWN');
      assert.equal(receivedWebhooks.length, 1, 'Cooldown must suppress duplicate external HTTP webhook dispatch.');

      // Resolve alert -> updates fallback ring / DB without crashing
      await alertService.evaluateAndDispatchAlerts({
        alerts: [{ ...sampleAlert, triggered: false, currentValue: 0 }],
        poolOverride: pool,
        webhookUrlOverride: sinkUrl,
        webhookSecretOverride: webhookSecret,
      });

      // Webhook HTTP 500 or unreachable target fails gracefully WITHOUT throwing / crashing caller
      sinkReturnStatus = 500;
      const dispatchFail = await alertService.evaluateAndDispatchAlerts({
        alerts: [{ ...sampleAlert, id: 'TEST_S163_FAIL_NONFATAL' }],
        poolOverride: pool,
        webhookUrlOverride: sinkUrl,
        webhookSecretOverride: webhookSecret,
        maxRetriesOverride: 1,
      });
      assert.equal(dispatchFail.failedDeliveryCount, 1);
      assert.equal(dispatchFail.outcomes[0].deliveryStatus, 'FAILED');
    } finally {
      await new Promise<void>((resolve) => sinkSrv.close(() => resolve()));
    }

    // 4.3 Admin RBAC enforcement on observability alert endpoints
    const unauthAlerts = await apiCall('/api/v1/admin/observability/alerts');
    assert.equal(unauthAlerts.status, 401);

    const custAlerts = await apiCall('/api/v1/admin/observability/alerts', { token: custToken });
    assert.equal(custAlerts.status, 403);

    const adminAlerts = await apiCall('/api/v1/admin/observability/alerts', { token: adminToken });
    assert.equal(adminAlerts.status, 200);
    assert.equal(adminAlerts.data.externalDelivery.status, 'UNCONFIGURED');
    assert.ok(adminAlerts.data.escalationPolicy.CRITICAL.acknowledgeSlaMinutes === 5);

    const adminHistory = await apiCall('/api/v1/admin/observability/alerts/history', { token: adminToken });
    assert.equal(adminHistory.status, 200);
    assert.equal(adminHistory.data.success, true);

    const adminReadiness = await apiCall('/api/v1/admin/observability/readiness', { token: adminToken });
    assert.equal(adminReadiness.status, 200);
    assert.equal(adminReadiness.data.readiness.externalAlerting.status, 'UNCONFIGURED');

    passedGroups++;
    console.log('✓ Group 4 passed.');

    // =========================================================================
    // GROUP 5: Phase F — Order Idempotency & Worker Outbox Regression Sanity
    // =========================================================================
    console.log('[Group 5] Verifying order idempotency & outbox atomic relay regression invariants...');

    const idemKey = `s163_idem_${Date.now()}`;
    const orderPayload = {
      merchantId: merchRow.id,
      items: [{ productId: prodRow.id, quantity: 1 }],
      placeOfSupplyStateCode: '29',
      paymentMethod: 'Pay on Delivery',
      deliveryLocation: {
        address: 'S163 Regression Site',
        latitude: Number(merchRow.latitude) + 0.01,
        longitude: Number(merchRow.longitude) + 0.01,
      },
    };
    const [httpOrd1, httpOrd2] = await Promise.all([
      fetch(`${baseUrl}/api/v1/orders/create`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${custToken}`,
          'Idempotency-Key': idemKey,
        },
        body: JSON.stringify(orderPayload),
      }),
      fetch(`${baseUrl}/api/v1/orders/create`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${custToken}`,
          'Idempotency-Key': idemKey,
        },
        body: JSON.stringify(orderPayload),
      }),
    ]);
    const ordJson1 = (await httpOrd1.json()) as any;
    const ordJson2 = (await httpOrd2.json()) as any;
    const ordStatuses = [httpOrd1.status, httpOrd2.status].sort();
    assert.ok(
      (ordStatuses[0] === 200 || ordStatuses[0] === 201) && (ordStatuses[1] === 201 || ordStatuses[1] === 409),
      `Concurrent identical Idempotency-Key requests must return 201 + 200/409 replay protection, got ${ordStatuses}`
    );
    const replayOrd = await fetch(`${baseUrl}/api/v1/orders/create`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${custToken}`,
        'Idempotency-Key': idemKey,
      },
      body: JSON.stringify(orderPayload),
    });
    const replayJson = (await replayOrd.json()) as any;
    const createdOrderId = ordJson1.order?.id || ordJson2.order?.id;
    assert.ok(createdOrderId, 'Order must be created cleanly.');
    assert.equal(replayJson.order?.id, createdOrderId, 'Idempotent retry after commit must return the exact same order ID.');

    // Verify outbox worker registration & heartbeat API works cleanly
    const workerOutbox = new OutboxService();
    workerOutbox.registerConsumer('S163_HEARTBEAT_EVT', async () => {});
    await workerOutbox.processOutboxBatch(5);
    assert.equal(metricsService.getStaleWorkers().length, 0);
    await workerOutbox.stopOutboxRelayer();

    passedGroups++;
    console.log('✓ Group 5 passed.');

    console.log(`\n✓ Sprint 16.3 Suite Passed (${passedGroups}/5 test groups passed)!`);
  } finally {
    metricsService.resetForTest();
    alertService.resetForTest();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const scriptPath = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
  runSprint16_3ProductionReadinessTests()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('❌ Sprint 16.3 test suite failed:', err);
      process.exit(1);
    });
}
