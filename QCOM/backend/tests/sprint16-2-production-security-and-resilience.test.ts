import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { createApp } from '../src/app.js';
import { env, EnvConfig, sanitizeConnectionString, validateProductionSecurity } from '../src/config/env.js';
import { setPool } from '../src/database/connection.js';
import { REDIS_FAILURE_MATRIX } from '../src/database/redis.js';
import { runMigrations } from '../src/database/migrator.js';
import { runSeeds } from '../seeds/seedData.js';
import { AuthService } from '../src/modules/auth/authService.js';
import { signAccessToken, verifyAccessToken } from '../src/modules/auth/jwt.js';
import { recordAuditEvent } from '../src/modules/audit/auditService.js';
import { sanitizeUrlForLog } from '../src/middleware/requestLogger.js';
import { metricsService } from '../src/modules/observability/metricsService.js';
import { OutboxService } from '../src/modules/outbox/outboxService.js';
import { computeWorkerBackoff } from '../src/modules/recovery/financialRecoveryWorker.js';
import { orderService } from '../src/modules/orders/orderService.js';
import { createTestDatabase } from './helpers/testDb.js';

export async function runSprint16_2ProductionSecurityAndResilienceTests(): Promise<void> {
  console.log('\n================================================================================');
  console.log('  SPRINT 16.2 — PRODUCTION SECURITY, DPDP, OBSERVABILITY & RESILIENCE SUITE');
  console.log('================================================================================');

  const { pool } = createTestDatabase();
  setPool(pool);
  await runMigrations({ poolOverride: pool });
  await runSeeds(pool);
  metricsService.resetForTest();

  const app = createApp();
  const authService = new AuthService();

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as any;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  async function apiCall(
    pathUrl: string,
    opts: { method?: string; token?: string; body?: any; headers?: Record<string, string> } = {}
  ): Promise<{ status: number; data: any }> {
    const res = await fetch(`${baseUrl}${pathUrl}`, {
      method: opts.method || 'GET',
      headers: {
        'Content-Type': 'application/json',
        ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
        ...(opts.headers || {}),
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
    return { status: res.status, data };
  }

  let passedGroups = 0;

  try {
    // -------------------------------------------------------------------------
    // Shared Test Actors & Seeded Inventory Lookup
    // -------------------------------------------------------------------------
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
      'Sprint16.2 DPDP Customer',
      pool
    );
    const custToken = custAuth.accessToken;
    const custUserId = custAuth.user.id;
    const custRefresh = custAuth.refreshToken;

    const merchRow = (await pool.query(`SELECT id, latitude, longitude FROM merchants LIMIT 1`)).rows[0];
    const prodRow = (
      await pool.query(
        `SELECT p.id FROM products p JOIN store_inventory si ON si.product_id = p.id WHERE si.merchant_id = $1 LIMIT 1`,
        [merchRow.id]
      )
    ).rows[0];

    // =========================================================================
    // GROUP 1: JWT Zero-Downtime Secret Rotation & Fail-Closed Production Config
    // =========================================================================
    console.log('[Group 1] Verifying zero-downtime JWT secret rotation & production fail-closed config...');
    const origSecret = process.env.JWT_ACCESS_SECRET;
    const origPrev = process.env.JWT_ACCESS_SECRET_PREVIOUS;
    try {
      const secretV1 = 'qcom_test_jwt_secret_v1_rotation_alpha_0123456789';
      const secretV2 = 'qcom_test_jwt_secret_v2_rotation_bravo_0123456789';
      process.env.JWT_ACCESS_SECRET = secretV1;
      delete process.env.JWT_ACCESS_SECRET_PREVIOUS;

      const tokenSignedWithV1 = signAccessToken({
        sub: custUserId,
        session_id: custAuth.session.id,
        token_version: 1,
        roles: ['CUSTOMER'],
      });

      // Rotate to V2 while keeping V1 in JWT_ACCESS_SECRET_PREVIOUS
      process.env.JWT_ACCESS_SECRET = secretV2;
      process.env.JWT_ACCESS_SECRET_PREVIOUS = secretV1;

      const verifiedOld = verifyAccessToken(tokenSignedWithV1);
      assert.equal(verifiedOld.sub, custUserId, 'Token signed with V1 must verify cleanly during V1->V2 overlap window.');

      const tokenSignedWithV2 = signAccessToken({
        sub: custUserId,
        session_id: custAuth.session.id,
        token_version: 1,
        roles: ['CUSTOMER'],
      });
      assert.equal(verifyAccessToken(tokenSignedWithV2).sub, custUserId, 'Token signed with V2 must verify with current key.');

      // Drop V1 after overlap expires -> V1 token must immediately fail
      delete process.env.JWT_ACCESS_SECRET_PREVIOUS;
      assert.throws(() => verifyAccessToken(tokenSignedWithV1), /Invalid JWT signature|invalid or tampered/i);
      assert.equal(verifyAccessToken(tokenSignedWithV2).sub, custUserId);
    } finally {
      if (origSecret !== undefined) process.env.JWT_ACCESS_SECRET = origSecret;
      else delete process.env.JWT_ACCESS_SECRET;
      if (origPrev !== undefined) process.env.JWT_ACCESS_SECRET_PREVIOUS = origPrev;
      else delete process.env.JWT_ACCESS_SECRET_PREVIOUS;
    }

    // Fail-closed config validation: previous secret equals current OR migration URL equals runtime URL
    const validProdBase: EnvConfig = {
      NODE_ENV: 'production',
      PORT: 4000,
      LOG_LEVEL: 'info',
      DATABASE_URL: 'postgresql://qcom_app_runtime:StrongAppPass123456!@db.internal:5432/qcom_prod',
      DATABASE_MIGRATION_URL: 'postgresql://qcom_migrator:StrongMigPass123456!@db.internal:5432/qcom_prod',
      DATABASE_MAX_POOL_SIZE: 10,
      DATABASE_IDLE_TIMEOUT_MS: 30000,
      DATABASE_CONNECTION_TIMEOUT_MS: 5000,
      DATABASE_STATEMENT_TIMEOUT_MS: 10000,
      DATABASE_QUERY_TIMEOUT_MS: 10000,
      DATABASE_SSL_REJECT_UNAUTHORIZED: true,
      DATABASE_SSL_MODE: 'verify-full',
      REDIS_URL: 'rediss://:StrongRedisPass12345@redis.internal:6379',
      REDIS_TLS_REJECT_UNAUTHORIZED: true,
      PAYMENT_MODE: 'none',
      COD_ONLY_MODE: false,
      TELEPHONY_MODE: 'twilio',
      CORS_ALLOWED_ORIGINS: 'https://app.qcom.example',
      TRUST_PROXY_CIDRS: '10.0.0.0/8',
      JWT_SECRET: 'prod_jwt_secret_minimum_32_characters_alpha_001',
      JWT_ACCESS_SECRET: 'prod_jwt_access_minimum_32_characters_alpha_002',
      JWT_REFRESH_SECRET: 'prod_jwt_refresh_minimum_32_characters_alpha_003',
      JWT_ISSUER: 'qcom-auth-engine',
      JWT_AUDIENCE: 'qcom-clients',
      ACCESS_TOKEN_TTL_MINUTES: 15,
      REFRESH_TOKEN_TTL_DAYS: 30,
      OTP_TTL_MINUTES: 5,
      OTP_MAX_ATTEMPTS: 5,
      OTP_RESEND_SECONDS: 30,
      OTP_REQUEST_WINDOW_MINUTES: 10,
      OTP_MAX_REQUESTS_PER_WINDOW: 3,
      ADMIN_SESSION_TTL_HOURS: 24,
      OSRM_BASE_URL: 'https://router.project-osrm.org',
      PAYMENT_WEBHOOK_SECRET: 'prod_payment_webhook_secret_very_strong_004',
      PAYMENT_SECRET: 'prod_payment_internal_secret_very_strong_005',
      RAZORPAY_WEBHOOK_SECRET: 'prod_payment_webhook_secret_very_strong_004',
      RESERVATION_TTL_MINUTES: 15,
      QCOM_LEGAL_NAME: 'QCOM Quick Commerce Pvt Ltd',
      EINVOICING_ENABLED: false,
    };
    assert.doesNotThrow(() => validateProductionSecurity(validProdBase));
    assert.throws(
      () => validateProductionSecurity({ ...validProdBase, JWT_ACCESS_SECRET_PREVIOUS: validProdBase.JWT_ACCESS_SECRET }),
      /JWT_ACCESS_SECRET_PREVIOUS must differ/i
    );
    assert.throws(
      () => validateProductionSecurity({ ...validProdBase, DATABASE_MIGRATION_URL: validProdBase.DATABASE_URL }),
      /least-privilege credentials distinct from DATABASE_MIGRATION_URL/i
    );
    passedGroups++;
    console.log('✓ Group 1 passed.');

    // =========================================================================
    // GROUP 2: Connection URL, Query Param & Audit Log Redaction
    // =========================================================================
    console.log('[Group 2] Verifying credential, URL query parameter, and audit payload redaction...');
    const maskedRedis = sanitizeConnectionString('redis://:SuperSecretRedisPwd!@10.20.30.40:6379/0');
    assert.ok(!maskedRedis.includes('SuperSecretRedisPwd!'), 'Redis password must never appear in sanitized logs.');
    assert.ok(maskedRedis.includes('******'), 'Sanitized URL must mask password component.');

    const cleanUrl = sanitizeUrlForLog('/ws?token=jwt.abc.xyz&otp=991122&orderId=ord-123&phone=9876543210');
    assert.ok(!cleanUrl.includes('jwt.abc.xyz'), 'Query JWT token must be scrubbed.');
    assert.ok(!cleanUrl.includes('991122'), 'Query OTP must be scrubbed.');
    assert.ok(!cleanUrl.includes('9876543210'), 'Query phone must be scrubbed.');
    assert.ok(cleanUrl.includes('orderId=ord-123'), 'Non-sensitive orderId param must remain intact for correlation.');

    await recordAuditEvent({
      actorId: custUserId,
      actorType: 'USER',
      action: 'SPRINT16_2_REDACTION_CHECK',
      entityType: 'SECURITY_CHECK',
      entityId: custUserId,
      newState: {
        pan_number: 'ABCDE1234F',
        bank_account_number: '009911223344',
        upi_vpa: 'vendor@okaxis',
        otp_code: '654321',
        database_url: 'postgresql://user:secret@host/db',
        safeField: 'VISIBLE_MARKER',
      },
      poolOverride: pool,
    });
    const auditRow = (
      await pool.query(
        `SELECT new_state FROM audit_logs WHERE action = 'SPRINT16_2_REDACTION_CHECK' ORDER BY created_at DESC LIMIT 1`
      )
    ).rows[0];
    const serializedAudit = typeof auditRow.new_state === 'string' ? auditRow.new_state : JSON.stringify(auditRow.new_state);
    assert.ok(!serializedAudit.includes('ABCDE1234F'));
    assert.ok(!serializedAudit.includes('009911223344'));
    assert.ok(!serializedAudit.includes('vendor@okaxis'));
    assert.ok(!serializedAudit.includes('654321'));
    assert.ok(serializedAudit.includes('VISIBLE_MARKER'));
    passedGroups++;
    console.log('✓ Group 2 passed.');

    // =========================================================================
    // GROUP 3: Outbox Consumer Registration, Graceful Drain & Worker Backoff
    // =========================================================================
    console.log('[Group 3] Verifying idempotent outbox consumer lifecycle, graceful drain & backoff...');
    const testOutbox = new OutboxService();
    let orderEventsSeen = 0;
    testOutbox.registerCoreConsumersIdempotent({
      onOrderCreated: async () => {
        orderEventsSeen++;
      },
    });
    // Second registration call must be idempotent and NOT attach duplicate handlers
    testOutbox.registerCoreConsumersIdempotent({
      onOrderCreated: async () => {
        orderEventsSeen++;
      },
    });

    await pool.query(`DELETE FROM outbox_events`);

    // Use proper transaction client for staging both known & genuinely unregistered events
    const client = await pool.connect();
    try {
      await testOutbox.stageEvent(client, {
        eventType: 'ORDER_CREATED',
        aggregateType: 'ORDER',
        aggregateId: crypto.randomUUID(),
        payload: { orderId: 'o-created-1' },
      });
      await testOutbox.stageEvent(client, {
        eventType: 'OrderCancelled',
        aggregateType: 'ORDER',
        aggregateId: crypto.randomUUID(),
        payload: { orderId: 'o-cancelled-1' },
      });
      await testOutbox.stageEvent(client, {
        eventType: 'UNREGISTERED_SYNTHETIC_EVENT_16_2',
        aggregateType: 'TEST',
        aggregateId: crypto.randomUUID(),
        payload: { test: true },
      });
    } finally {
      client.release();
    }

    const batchRes = await testOutbox.processOutboxBatch(10);
    assert.equal(orderEventsSeen, 1, 'Idempotent core consumer registration must fire handler once per event.');
    assert.equal(batchRes.succeeded, 2, 'ORDER_CREATED and OrderCancelled must both succeed without NO_REGISTERED_CONSUMER.');
    assert.equal(batchRes.failed, 1, 'Unregistered synthetic event must still fail closed with NO_REGISTERED_CONSUMER.');
    await testOutbox.stopOutboxRelayer();

    // Verify bounded jittered backoff
    for (let attempt = 1; attempt <= 6; attempt++) {
      const nextAt = computeWorkerBackoff(attempt);
      const deltaMs = nextAt.getTime() - Date.now();
      assert.ok(deltaMs >= 4500 && deltaMs <= 1805000, `Worker backoff ${deltaMs}ms must respect [5s, 30m] bounds.`);
    }
    passedGroups++;
    console.log('✓ Group 3 passed.');

    // =========================================================================
    // GROUP 4: Readiness Probe Draining State, Redaction & Observability Endpoints
    // =========================================================================
    console.log('[Group 4] Verifying /ready shutdown drain, prod redaction, metrics & alerts endpoints...');
    const readyUp = await apiCall('/ready');
    assert.equal(readyUp.status, 200);
    assert.equal(readyUp.data.status, 'READY');

    // Verify shutdown drain state immediately flips /ready to 503 DRAINING while /health stays 200 OK
    metricsService.setShuttingDown(true);
    const liveDuringDrain = await apiCall('/health/live');
    assert.equal(liveDuringDrain.status, 200, 'Liveness must stay 200 OK during shutdown drain.');
    const readyDuringDrain = await apiCall('/ready');
    assert.equal(readyDuringDrain.status, 503, 'Readiness must return 503 DRAINING immediately on shutdown.');
    assert.equal(readyDuringDrain.data.status, 'DRAINING');
    metricsService.setShuttingDown(false);

    // Verify production mode strips sensitive internal payment provider/mode fields on /ready
    const prevNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const readyProd = await apiCall('/ready');
      assert.equal(readyProd.status, 200);
      assert.equal(readyProd.data.payments.mode, undefined, 'Production /ready must not expose payments.mode.');
      assert.equal(readyProd.data.payments.provider, undefined, 'Production /ready must not expose payments.provider.');
      assert.equal(readyProd.data.cache.warning, undefined, 'Production /ready must not expose raw cache error.');
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
    }

    // RBAC enforcement on observability endpoints: customer token gets 403, admin token gets 200
    const custObsDeny = await apiCall('/api/v1/admin/observability/metrics', { token: custToken });
    assert.equal(custObsDeny.status, 403, 'Customer must be denied access to admin observability metrics.');

    const metricsRes = await apiCall('/api/v1/admin/observability/metrics', { token: adminToken });
    assert.equal(metricsRes.status, 200);
    assert.ok(metricsRes.data.metrics.http.totalRequests >= 1);
    assert.ok(typeof metricsRes.data.metrics.http.latencyMs.p95 === 'number');
    assert.ok(metricsRes.data.metrics.queues && typeof metricsRes.data.metrics.queues.outboxPending === 'number');
    assert.ok(
      metricsRes.data.redisDependencyPolicy &&
      typeof metricsRes.data.redisDependencyPolicy === 'object' &&
      Object.keys(metricsRes.data.redisDependencyPolicy).length === Object.keys(REDIS_FAILURE_MATRIX).length
    );

    const alertsRes = await apiCall('/api/v1/admin/observability/alerts', { token: adminToken });
    assert.equal(alertsRes.status, 200);
    assert.ok(Array.isArray(alertsRes.data.alerts));
    assert.ok(alertsRes.data.alerts.every((a: any) => typeof a.runbook === 'string' && a.runbook.startsWith('runbooks/')));
    passedGroups++;
    console.log('✓ Group 4 passed.');

    // =========================================================================
    // GROUP 5: DPDP Privacy Consents, Portable Data Export & Financial-Safe Erasure
    // =========================================================================
    console.log('[Group 5] Verifying DPDP consents, data export, open-order block & anonymized erasure...');
    const initConsents = await apiCall('/api/v1/profile/consents', { token: custToken });
    assert.equal(initConsents.status, 200);
    assert.ok(Array.isArray(initConsents.data.consents));
    assert.equal(
      initConsents.data.consents.find((c: any) => c.purpose === 'ORDER_FULFILLMENT')?.granted,
      true
    );
    assert.equal(
      initConsents.data.consents.find((c: any) => c.purpose === 'PROMOTIONAL_MARKETING')?.granted,
      false
    );

    const updConsents = await apiCall('/api/v1/profile/consents', {
      method: 'PUT',
      token: custToken,
      body: { consents: { PROMOTIONAL_MARKETING: true, ANALYTICS_OPTIMIZATION: true }, consentVersion: '2.0' },
    });
    assert.equal(updConsents.status, 200);
    assert.equal(
      updConsents.data.consents.find((c: any) => c.purpose === 'PROMOTIONAL_MARKETING')?.granted,
      true
    );

    const postConsentHist = await apiCall('/api/v1/profile/consents', { token: custToken });
    assert.ok(postConsentHist.data.history.length >= 2, 'Consent history must record every immutable opt-in/opt-out transition.');

    // Create an order -> initially OPEN, so erasure MUST be blocked (409)
    const createdOrder = await orderService.createOrder({
      userId: custUserId,
      merchantId: merchRow.id,
      items: [{ productId: prodRow.id, quantity: 1 }],
      placeOfSupplyStateCode: '29',
      paymentMethod: 'Pay on Delivery',
      jobSite: {
        address: 'Plot 12, HSR Layout, Bengaluru',
        latitude: Number(merchRow.latitude) + 0.01,
        longitude: Number(merchRow.longitude) + 0.01,
      },
      idempotencyKey: `s162_dpdp_ord_${Date.now()}`,
    });

    const exportRes = await apiCall('/api/v1/profile/data-export', { token: custToken });
    assert.equal(exportRes.status, 200);
    assert.ok(exportRes.data.dataExport.legalRetentionNotice.includes('GST'));
    assert.ok(exportRes.data.dataExport.ordersSummary.some((o: any) => o.orderId === createdOrder.order.id));

    const blockedErasure = await apiCall('/api/v1/profile/erasure', {
      method: 'POST',
      token: custToken,
      body: { reason: 'Testing active-order erasure block' },
    });
    assert.equal(blockedErasure.status, 409, 'Erasure must return 409 when user has open in-flight orders.');
    assert.equal(blockedErasure.data.error, 'ERASURE_BLOCKED_ACTIVE_LIABILITIES');

    // Also test rider unresolved COD cash blocks erasure
    const riderOtp = await authService.requestOtp('+91-9888877776', 'LOGIN', '127.0.0.1', pool);
    const riderAuth = await authService.verifyOtp('+91-9888877776', riderOtp.debugOtp!, 'LOGIN', '127.0.0.1', 'DeliveryApp', 'COD Rider', pool);
    await pool.query(
      `INSERT INTO riders (user_id, rider_code, name, phone, status, vehicle_type, floating_cash_balance, floating_cash_limit)
       VALUES ($1, $2, 'COD Rider', $3, 'IDLE_AT_HUB', 'ev_scooter', 1500.00, 10000.00)`,
      [riderAuth.user.id, `RDR-S162-${Date.now()}`, '+91-9888877776']
    );
    const blockedRiderErasure = await apiCall('/api/v1/profile/erasure', {
      method: 'POST',
      token: riderAuth.accessToken,
      body: { reason: 'Rider trying to erase account while holding COD cash' },
    });
    assert.equal(blockedRiderErasure.status, 409, 'Erasure must block when rider holds unsettled COD floating cash.');
    assert.ok(String(blockedRiderErasure.data.message).includes('UNRESOLVED_COD_LIABILITIES'));

    // Complete order so customer has no active in-flight liabilities, then execute erasure
    await pool.query(`UPDATE orders SET status = 'delivered', delivered_at = NOW() WHERE id = $1`, [createdOrder.order.id]);
    const erasureOk = await apiCall('/api/v1/profile/erasure', {
      method: 'POST',
      token: custToken,
      body: { reason: 'Customer DPDP erasure request' },
    });
    assert.equal(erasureOk.status, 200);
    assert.equal(erasureOk.data.erasure.status, 'COMPLETED');
    assert.ok(erasureOk.data.erasure.retainedFinancialRecordCount >= 1);

    // Verify PII anonymized on users, saved rows cleared, session revoked, and order record preserved
    const userAfter = (await pool.query(`SELECT name, phone, email, deleted_at, anonymized_at FROM users WHERE id = $1`, [custUserId])).rows[0];
    assert.equal(userAfter.name, 'Deleted User');
    assert.ok(String(userAfter.phone).startsWith('DEL-'));
    assert.equal(userAfter.email, null);
    assert.ok(userAfter.deleted_at && userAfter.anonymized_at);

    const preservedOrder = (await pool.query(`SELECT id, total_amount FROM orders WHERE id = $1`, [createdOrder.order.id])).rows[0];
    assert.ok(preservedOrder, 'Statutory order record must remain intact after DPDP erasure.');

    // Existing bearer token and refresh token must both be rejected immediately
    const postErasureProfile = await apiCall('/api/v1/profile', { token: custToken });
    assert.equal(postErasureProfile.status, 401, 'Revoked session bearer token must be rejected immediately after erasure.');
    await assert.rejects(
      () => authService.refreshTokens(custRefresh, '127.0.0.1', 'CustomerApp', pool),
      /deleted\/erased|Session|revoked/i
    );
    passedGroups++;
    console.log('✓ Group 5 passed.');

    assert.equal(passedGroups, 5);
    console.log('\n✓ ALL 5 SPRINT 16.2 TEST GROUPS PASSED!');
  } finally {
    metricsService.resetForTest();
    setPool(null);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await pool.end();
  }
}
