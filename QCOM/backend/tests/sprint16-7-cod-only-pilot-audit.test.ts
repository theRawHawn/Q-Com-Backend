import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/app.js';
import { env } from '../src/config/env.js';
import { setPool } from '../src/database/connection.js';
import { runMigrations } from '../src/database/migrator.js';
import { runSeeds } from '../seeds/seedData.js';
import { AuthService } from '../src/modules/auth/authService.js';
import { deliveryCompletionService } from '../src/modules/delivery/deliveryCompletionService.js';
import { dispatchService } from '../src/modules/dispatch/dispatchService.js';
import { geoAdminService } from '../src/modules/geo/geoAdminService.js';
import { resetLocalGeoCacheState, setGeoCacheRedisClientOverrideForTest } from '../src/modules/geo/geoCache.js';
import { inventoryService } from '../src/modules/inventory/inventoryService.js';
import { ledgerService } from '../src/modules/ledger/ledgerService.js';
import { cancellationService } from '../src/modules/orders/cancellationService.js';
import { orderService } from '../src/modules/orders/orderService.js';
import { returnService } from '../src/modules/orders/returnService.js';
import { paymentLogger } from '../src/modules/payments/paymentLogger.js';
import { refundService } from '../src/modules/payments/refundService.js';
import { paymentReconciliationService } from '../src/modules/reconciliation/paymentReconciliationService.js';
import {
  CodAccountabilityError,
  codCashAccountabilityService,
} from '../src/modules/settlements/codCashAccountabilityService.js';
import { riderPayoutService } from '../src/modules/settlements/riderPayoutService.js';
import { createTestDatabase } from './helpers/testDb.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function makeSquarePolygon(minLng: number, minLat: number, maxLng: number, maxLat: number) {
  return {
    type: 'Polygon' as const,
    coordinates: [
      [
        [minLng, minLat],
        [maxLng, minLat],
        [maxLng, maxLat],
        [minLng, maxLat],
        [minLng, minLat],
      ],
    ],
  };
}

export async function runSprint16_7CodOnlyPilotAuditTests(): Promise<void> {
  console.log('\n================================================================================');
  console.log('  SPRINT 16.7 — COD-ONLY PILOT READINESS & OPERATIONAL SAFETY AUDIT SUITE');
  console.log('================================================================================');

  resetLocalGeoCacheState();
  setGeoCacheRedisClientOverrideForTest(null);

  const { pool } = createTestDatabase();
  setPool(pool);
  await runMigrations({ poolOverride: pool });
  await runSeeds(pool);
  paymentLogger.resetMetrics();

  const prevPaymentMode = process.env.PAYMENT_MODE;
  const prevCodOnlyMode = process.env.COD_ONLY_MODE;
  const prevEnvPaymentMode = env.PAYMENT_MODE;
  const prevEnvCodOnlyMode = env.COD_ONLY_MODE;

  const app = createApp();
  const authService = new AuthService();

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  async function apiCall(
    urlPath: string,
    opts: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {}
  ): Promise<{ status: number; data: any }> {
    const res = await fetch(`${baseUrl}${urlPath}`, {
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

  try {
    // -------------------------------------------------------------------------
    // Setup Actors & Geographic Sandbox
    // -------------------------------------------------------------------------
    const superAdminAuth = await authService.adminLogin(
      'EMP-001',
      process.env.SEED_ADMIN_PASSWORD || 'QcomSeedAdmin#2026',
      '127.0.0.1',
      'AdminPortal',
      pool
    );
    const superAdminToken = superAdminAuth.accessToken;
    const superAdminId = superAdminAuth.user.id;

    const opsAuth = await authService.adminLogin(
      'OPS',
      process.env.SEED_ADMIN_PASSWORD || 'QcomSeedAdmin#2026',
      '127.0.0.1',
      'AdminPortal',
      pool
    );
    const opsToken = opsAuth.accessToken;
    const opsUserId = opsAuth.user.id;

    const finUserId = crypto.randomUUID();
    const finPhone = '+91-8000016701';
    await pool.query(
      `INSERT INTO users (id, phone, name, email, is_phone_verified, account_type)
       VALUES ($1, $2, 'Pilot Finance Controller', 'fin167@qcom.local', TRUE, 'business')`,
      [finUserId, finPhone]
    );
    const finRoleRes = await pool.query(`SELECT id FROM roles WHERE code = 'FINANCE_ADMIN' LIMIT 1`);
    await pool.query(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)`, [finUserId, finRoleRes.rows[0].id]);
    const finOtp = await authService.requestOtp(finPhone, 'LOGIN', '127.0.0.1', pool);
    const finAuth = await authService.verifyOtp(finPhone, finOtp.debugOtp!, 'LOGIN', '127.0.0.1', 'AdminPortal', undefined, pool);
    const finToken = finAuth.accessToken;

    const custOtp = await authService.requestOtp('+91-9123416700', 'LOGIN', '127.0.0.1', pool);
    const custAuth = await authService.verifyOtp(
      '+91-9123416700',
      custOtp.debugOtp!,
      'LOGIN',
      '127.0.0.1',
      'CustomerApp',
      'Pilot Contractor',
      pool
    );
    const custToken = custAuth.accessToken;
    const custId = custAuth.user.id;

    const rider1Otp = await authService.requestOtp('+91-9812345678', 'LOGIN', '127.0.0.1', pool);
    const rider1Auth = await authService.verifyOtp('+91-9812345678', rider1Otp.debugOtp!, 'LOGIN', '127.0.0.1', 'DeliveryApp', undefined, pool);
    const rider1Token = rider1Auth.accessToken;
    const rider1UserId = rider1Auth.user.id;
    const rider1Id = (await pool.query(`SELECT id FROM riders WHERE phone = '+91-9812345678' LIMIT 1`)).rows[0].id as string;

    const rider2Otp = await authService.requestOtp('+91-9812345679', 'LOGIN', '127.0.0.1', pool);
    const rider2Auth = await authService.verifyOtp('+91-9812345679', rider2Otp.debugOtp!, 'LOGIN', '127.0.0.1', 'DeliveryApp', undefined, pool);
    const rider2Token = rider2Auth.accessToken;
    const rider2UserId = rider2Auth.user.id;
    const rider2Id = (await pool.query(`SELECT id FROM riders WHERE phone = '+91-9812345679' LIMIT 1`)).rows[0].id as string;

    const merchRow = (await pool.query(`SELECT id, latitude, longitude FROM merchants WHERE merchant_code = 'MERCH-BLR-01' LIMIT 1`)).rows[0];
    const merchantId = merchRow.id as string;
    const storeLat = Number(merchRow.latitude);
    const storeLng = Number(merchRow.longitude);

    const prodRow = (
      await pool.query(
        `SELECT p.id, p.name, si.selling_price FROM products p JOIN store_inventory si ON si.product_id = p.id WHERE si.merchant_id = $1 LIMIT 1`,
        [merchantId]
      )
    ).rows[0];
    const productId = prodRow.id as string;
    const unitPrice = Number(prodRow.selling_price);

    await pool.query(`UPDATE store_inventory SET stock_count = 500, reserved_count = 0 WHERE merchant_id = $1 AND product_id = $2`, [merchantId, productId]);
    await pool.query(
      `UPDATE riders
       SET status = 'AVAILABLE',
           floating_cash_balance = 0.00,
           floating_cash_limit = 2500.00,
           cod_restricted = FALSE,
           cod_restriction_reason = NULL,
           cod_restricted_at = NULL,
           active_cod_dispute_count = 0,
           cod_ceiling_override_limit = NULL,
           cod_ceiling_override_until = NULL,
           latitude = $1,
           longitude = $2,
           location_updated_at = NOW(),
           wallet_balance = 1000.00
       WHERE id = $3`,
      [storeLat + 0.002, storeLng + 0.002, rider1Id]
    );
    await pool.query(
      `UPDATE riders
       SET status = 'AVAILABLE',
           floating_cash_balance = 0.00,
           floating_cash_limit = 2500.00,
           cod_restricted = FALSE,
           cod_restriction_reason = NULL,
           active_cod_dispute_count = 0,
           latitude = $1,
           longitude = $2,
           location_updated_at = NOW(),
           wallet_balance = 500.00
       WHERE id = $3`,
      [storeLat + 0.003, storeLng + 0.003, rider2Id]
    );

    // -------------------------------------------------------------------------
    // GROUP 1: Migration 037, COA 2090 & Partial Unique Index uq_refunds_manual_utr
    // -------------------------------------------------------------------------
    const mig037Sql = await fs.readFile(path.resolve(__dirname, '../migrations/037_sprint16_7_cod_pilot_safety.sql'), 'utf8');
    assert.ok(mig037Sql.includes("'2090'"), 'Migration 037 must seed COA 2090 Customer Refund Payable');
    assert.ok(mig037Sql.includes('uq_refunds_manual_utr'), 'Migration 037 must define partial unique index uq_refunds_manual_utr');

    const mig037Row = await pool.query(`SELECT version FROM schema_migrations WHERE version = '037'`);
    assert.equal(mig037Row.rows.length, 1, 'Migration 037 must be recorded in schema_migrations');

    const coa2090 = (
      await pool.query(`SELECT account_code, account_name, category, normal_balance FROM general_ledger_accounts WHERE account_code = '2090'`)
    ).rows[0];
    assert.ok(coa2090, 'COA 2090 must exist after migrations & seeds');
    assert.equal(coa2090.category, 'LIABILITY');
    assert.equal(coa2090.normal_balance, 'CREDIT');
    console.log('✓ [Group 1] Migration 037, COA 2090 (LIABILITY/CREDIT), and UTR schema verified.');

    // -------------------------------------------------------------------------
    // GROUP 2: PAYMENT_MODE=none & COD_ONLY_MODE=true Safety + Alias Acceptance
    // -------------------------------------------------------------------------
    process.env.PAYMENT_MODE = 'none';
    env.PAYMENT_MODE = 'none';
    process.env.COD_ONLY_MODE = 'true';
    env.COD_ONLY_MODE = true;

    const readyCodOnly = await apiCall('/ready');
    assert.equal(readyCodOnly.status, 200);
    assert.equal(readyCodOnly.data.payments.onlinePaymentsAvailable, false);
    assert.equal(readyCodOnly.data.payments.codOnlyMode, true);

    const healthReadyCodOnly = await apiCall('/health/ready');
    assert.equal(healthReadyCodOnly.status, 200);
    assert.equal(healthReadyCodOnly.data.payments.codOnlyMode, true);

    const onlineBlockedKey = `s167_online_blocked_${Date.now()}`;
    const blockedOnlineHttp = await apiCall('/api/v1/orders/create', {
      method: 'POST',
      token: custToken,
      headers: { 'Idempotency-Key': onlineBlockedKey },
      body: {
        merchantId,
        items: [{ productId, quantity: 1 }],
        paymentMethod: 'Instant UPI',
        placeOfSupplyStateCode: '29',
        deliveryLocation: { address: 'COD Only Test', latitude: storeLat + 0.005, longitude: storeLng + 0.005 },
      },
    });
    assert.equal(blockedOnlineHttp.status, 503);
    assert.equal(blockedOnlineHttp.data.error, 'ONLINE_PAYMENT_DISABLED_COD_ONLY');
    const leakedIdemOnline = await pool.query(`SELECT 1 FROM idempotency_keys WHERE idempotency_key = $1`, [onlineBlockedKey]);
    assert.equal(leakedIdemOnline.rows.length, 0, 'Rejected online checkout under COD_ONLY_MODE must NOT poison idempotency_keys');

    await assert.rejects(
      () =>
        orderService.createOrder({
          userId: custId,
          merchantId,
          items: [{ productId, quantity: 1 }],
          paymentMethod: 'Corporate Card',
          placeOfSupplyStateCode: '29',
          jobSite: { address: 'Direct online block', latitude: storeLat + 0.005, longitude: storeLng + 0.005 },
        }),
      (e: any) => e?.code === 'ONLINE_PAYMENT_DISABLED_COD_ONLY' && e?.statusCode === 503
    );

    // PAYMENT_MODE=none with COD_ONLY_MODE=false still blocks HTTP online checkout cleanly
    process.env.COD_ONLY_MODE = 'false';
    env.COD_ONLY_MODE = false;
    const blockedNoGwKey = `s167_nogw_${Date.now()}`;
    const blockedNoGwHttp = await apiCall('/api/v1/orders/create', {
      method: 'POST',
      token: custToken,
      headers: { 'Idempotency-Key': blockedNoGwKey },
      body: {
        merchantId,
        items: [{ productId, quantity: 1 }],
        paymentMethod: 'Instant UPI',
        placeOfSupplyStateCode: '29',
        deliveryLocation: { address: 'No Gateway Test', latitude: storeLat + 0.005, longitude: storeLng + 0.005 },
      },
    });
    assert.equal(blockedNoGwHttp.status, 503);
    assert.equal(blockedNoGwHttp.data.error, 'PAYMENT_GATEWAY_NOT_CONFIGURED');

    // Re-enable COD_ONLY_MODE=true for synthetic pilot suite
    process.env.COD_ONLY_MODE = 'true';
    env.COD_ONLY_MODE = true;

    // Default omitted paymentMethod resolves to COD cleanly, and all COD aliases normalize to 'Pay on Delivery'
    for (const alias of [undefined, 'Pay on Delivery', 'cash_on_delivery', 'cod', 'cash', 'Pay on Jobsite']) {
      const ordAlias = await apiCall('/api/v1/orders/create', {
        method: 'POST',
        token: custToken,
        headers: { 'Idempotency-Key': `s167_alias_${alias || 'default'}_${Date.now()}` },
        body: {
          merchantId,
          items: [{ productId, quantity: 1 }],
          ...(alias ? { paymentMethod: alias } : {}),
          placeOfSupplyStateCode: '29',
          deliveryLocation: { address: `Alias ${alias}`, latitude: storeLat + 0.004, longitude: storeLng + 0.004 },
        },
      });
      assert.equal(ordAlias.status, 200, `Expected 200 for COD alias '${alias}', got ${JSON.stringify(ordAlias.data)}`);
      assert.equal(ordAlias.data.order.paymentMethod, 'Pay on Delivery');
      assert.equal(ordAlias.data.order.paymentStatus, 'PENDING');
      await cancellationService.cancelByCustomer({ orderId: ordAlias.data.order.id, userId: custId, reason: 'Cleanup alias check' });
    }
    console.log('✓ [Group 2] COD_ONLY_MODE=true + PAYMENT_MODE=none fail-closed gating and COD aliases verified.');

    // -------------------------------------------------------------------------
    // GROUP 3: Authoritative Geo Serviceability, Client Price Tampering Block
    // -------------------------------------------------------------------------
    const actor = { actorId: superAdminId, actorRole: 'SUPER_ADMIN', ipAddress: '127.0.0.1' };
    const pilotCity = await geoAdminService.createCity(
      { code: 'S167-SYNTH-CITY', name: 'Sprint 16.7 Synthetic Pilot City', state: 'Karnataka', stateCode: '29', status: 'ACTIVE', maxDeliveryDistanceMeters: 50000 },
      actor
    );
    const pilotZone = await geoAdminService.createZone(
      { cityId: pilotCity.id, code: 'S167-ZONE', name: 'Synthetic Pilot Zone', status: 'ACTIVE' },
      actor
    );
    const { deliveryArea: pilotArea } = await geoAdminService.createDeliveryArea(
      {
        cityId: pilotCity.id,
        zoneId: pilotZone.id,
        code: 'S167-AREA-1',
        name: 'Synthetic Bounded COD Area',
        status: 'ACTIVE',
        maxConcurrentOrders: 50,
        boundary: makeSquarePolygon(storeLng - 0.05, storeLat - 0.05, storeLng + 0.05, storeLat + 0.05),
      },
      actor
    );
    await geoAdminService.assignStoreToDeliveryArea(
      { deliveryAreaId: pilotArea.id, merchantId, priorityRank: 1, maxDeliveryDistanceMeters: 15000 },
      actor
    );

    // Out-of-bounds customer blocked cleanly with 422
    const outOfAreaRes = await apiCall('/api/v1/orders/create', {
      method: 'POST',
      token: custToken,
      headers: { 'Idempotency-Key': `s167_ooa_${Date.now()}` },
      body: {
        items: [{ productId, quantity: 1 }],
        paymentMethod: 'cash_on_delivery',
        placeOfSupplyStateCode: '29',
        deliveryLocation: { address: 'Outside Pilot Polygon', latitude: storeLat + 1.5, longitude: storeLng + 1.5 },
      },
    });
    assert.equal(outOfAreaRes.status, 422);

    // Client-tampered pricing fields are completely ignored in favor of authoritative DB unitPrice
    const tamperedCheckoutRes = await apiCall('/api/v1/orders/create', {
      method: 'POST',
      token: custToken,
      headers: { 'Idempotency-Key': `s167_tamper_${Date.now()}` },
      body: {
        items: [{ productId, quantity: 2, unitPrice: 0.01, price: 0.01 }],
        totalAmount: 0.02,
        deliveryFee: 0,
        paymentMethod: 'cash_on_delivery',
        placeOfSupplyStateCode: '29',
        deliveryLocation: { address: 'Inside Pilot Polygon', latitude: storeLat + 0.008, longitude: storeLng + 0.008 },
      },
    });
    assert.equal(tamperedCheckoutRes.status, 200);
    assert.ok(tamperedCheckoutRes.data.order.totalAmount >= unitPrice * 2, 'Backend must ignore tampered 0.01 client prices');
    await cancellationService.cancelByCustomer({
      orderId: tamperedCheckoutRes.data.order.id,
      userId: custId,
      reason: 'Cleanup price tamper check',
    });
    console.log('✓ [Group 3] Geo serviceability enforcement and server-authoritative pricing integrity verified.');

    // -------------------------------------------------------------------------
    // GROUP 4: P1 Cancelled-COD Reaper Safety, Dispatch TOCTOU & Admin Stub Remediation
    // -------------------------------------------------------------------------
    const ordForReaper = await orderService.createOrder({
      userId: custId,
      merchantId,
      items: [{ productId, quantity: 3 }],
      paymentMethod: 'Pay on Delivery',
      placeOfSupplyStateCode: '29',
      jobSite: { address: 'Reaper Safety Check', latitude: storeLat + 0.005, longitude: storeLng + 0.005 },
    });
    // Cancel order, capture restored stock count (500), then inject an expired stale RESERVED row to simulate a partial/delayed cleanup race
    await cancellationService.cancelByCustomer({
      orderId: ordForReaper.order.id,
      userId: custId,
      reason: 'Customer cancelled before dispatch',
    });
    const stockAfterCancel = Number(
      (await pool.query(`SELECT stock_count, reserved_count FROM store_inventory WHERE merchant_id = $1 AND product_id = $2`, [merchantId, productId])).rows[0].stock_count
    );
    await pool.query(
      `INSERT INTO inventory_reservations (id, order_id, merchant_id, product_id, quantity, status, expires_at)
       VALUES ($1, $2, $3, $4, 3, 'RESERVED', NOW() - INTERVAL '10 minutes')
       ON CONFLICT DO NOTHING`,
      [crypto.randomUUID(), ordForReaper.order.id, merchantId, productId]
    );
    await pool.query(
      `UPDATE store_inventory SET reserved_count = reserved_count + 3 WHERE merchant_id = $1 AND product_id = $2`,
      [merchantId, productId]
    );
    await inventoryService.reapExpiredReservations(25);

    const stockAfterReap = (
      await pool.query(`SELECT stock_count, reserved_count FROM store_inventory WHERE merchant_id = $1 AND product_id = $2`, [merchantId, productId])
    ).rows[0];
    assert.equal(Number(stockAfterReap.stock_count), stockAfterCancel, 'Expired reservation on CANCELLED COD order must NEVER deduct physical stock');
    assert.equal(Number(stockAfterReap.reserved_count), 0, 'Expired reservation on CANCELLED COD order must release reserved_count back to 0');

    // Cancelled order CANNOT be assigned via /api/admin/orders/:orderId/assign-rider or dispatchService
    const assignCancelledRes = await apiCall(`/api/admin/orders/${ordForReaper.order.id}/assign-rider`, {
      method: 'POST',
      token: opsToken,
      body: { riderId: rider1Id },
    });
    assert.equal(assignCancelledRes.status, 409);
    assert.equal(assignCancelledRes.data.error, 'ORDER_NOT_DISPATCHABLE');
    await assert.rejects(
      () => dispatchService.assignOrder({ orderId: ordForReaper.order.id }),
      /ORDER_NOT_DISPATCHABLE/
    );

    // Fake admin refund approve without UTR rejected cleanly
    const unknownApprove = await apiCall(`/api/admin/refunds/${crypto.randomUUID()}/approve`, {
      method: 'POST',
      token: finToken,
      body: { channel: 'BANK_TRANSFER' },
    });
    assert.equal(unknownApprove.status, 404, 'Admin compatibility refund approve must 404 on unknown refund ID');
    console.log('✓ [Group 4] Expired COD reservation reaper safety, dispatch TOCTOU locks & admin refund stub hardening verified.');

    // -------------------------------------------------------------------------
    // GROUP 5: Full E2E COD Order -> Dispatch -> Pickup -> OTP Delivery -> Return QC -> Manual UTR Disbursement
    // -------------------------------------------------------------------------
    const e2eCreateKey = `s167_e2e_${Date.now()}`;
    const e2eOrdRes = await apiCall('/api/v1/orders/create', {
      method: 'POST',
      token: custToken,
      headers: { 'Idempotency-Key': e2eCreateKey },
      body: {
        items: [{ productId, quantity: 1 }],
        paymentMethod: 'cash_on_delivery',
        placeOfSupplyStateCode: '29',
        deliveryLocation: { address: 'E2E Jobsite 16.7', latitude: storeLat + 0.01, longitude: storeLng + 0.01 },
      },
    });
    assert.equal(e2eOrdRes.status, 200);
    const e2eOrderId = e2eOrdRes.data.order.id as string;
    const e2eTotal = Number(e2eOrdRes.data.order.totalAmount);

    // Duplicate retry with identical Idempotency-Key returns cached order without creating a second order
    const e2eRetryRes = await apiCall('/api/v1/orders/create', {
      method: 'POST',
      token: custToken,
      headers: { 'Idempotency-Key': e2eCreateKey },
      body: {
        items: [{ productId, quantity: 1 }],
        paymentMethod: 'cash_on_delivery',
        placeOfSupplyStateCode: '29',
        deliveryLocation: { address: 'E2E Jobsite 16.7', latitude: storeLat + 0.01, longitude: storeLng + 0.01 },
      },
    });
    assert.equal(e2eRetryRes.status, 200);
    assert.equal(e2eRetryRes.data.order.id, e2eOrderId);

    // Dispatch assignment & rider acceptance + pickup + forward delivery trip creation
    const e2eDbOrd = (await pool.query(`SELECT delivery_otp FROM orders WHERE id = $1`, [e2eOrderId])).rows[0];
    const e2eOtp = String(e2eDbOrd.delivery_otp);
    assert.equal(e2eOtp.length, 6, 'Authoritative backend delivery OTP must be 6 digits');

    const e2eTripId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO delivery_trips (id, order_id, trip_type, rider_id, status, base_fare, distance_fare, surge_fare, total_rider_payout, cod_due_amount)
       VALUES ($1, $2, 'FORWARD', NULL, 'BROADCASTING', 35.00, 15.00, 0.00, 50.00, $3)`,
      [e2eTripId, e2eOrderId, e2eTotal]
    );

    // Block COD assignment if rider is COD restricted, then allow eligible rider
    await pool.query(`UPDATE riders SET cod_restricted = TRUE, cod_restriction_reason = 'PILOT_TEST_BLOCK' WHERE id = $1`, [rider2Id]);
    const blockedAssign = await apiCall(`/api/admin/orders/${e2eOrderId}/assign-rider`, {
      method: 'POST',
      token: opsToken,
      body: { riderId: rider2Id },
    });
    assert.equal(blockedAssign.status, 409);
    assert.equal(blockedAssign.data.error, 'RIDER_COD_RESTRICTED');
    await pool.query(`UPDATE riders SET cod_restricted = FALSE, cod_restriction_reason = NULL WHERE id = $1`, [rider2Id]);

    const okAssign = await apiCall(`/api/admin/orders/${e2eOrderId}/assign-rider`, {
      method: 'POST',
      token: opsToken,
      body: { riderId: rider1Id },
    });
    assert.equal(okAssign.status, 200);

    await deliveryCompletionService.arrivedAtPickup({
      taskId: e2eTripId,
      actor: { riderId: rider1Id, isDispatchAdmin: false, actorUserId: rider1UserId },
    });
    await deliveryCompletionService.confirmPickup({
      taskId: e2eTripId,
      actor: { riderId: rider1Id, isDispatchAdmin: false, actorUserId: rider1UserId },
    });

    // Unassigned rider cannot complete delivery
    const wrongRiderOtp = await apiCall(`/api/tasks/${e2eTripId}/verify-otp`, {
      method: 'POST',
      token: rider2Token,
      body: { otp: e2eOtp },
    });
    assert.equal(wrongRiderOtp.status, 403);

    // Assigned rider completes COD delivery via OTP
    const deliverOk = await apiCall(`/api/tasks/${e2eTripId}/verify-otp`, {
      method: 'POST',
      token: rider1Token,
      body: { otp: e2eOtp, cashCollected: 1.0 },
    });
    assert.equal(deliverOk.status, 200);
    assert.equal(deliverOk.data.codCollectedAmount, e2eTotal, 'Must ignore tampered cashCollected and record authoritative total');

    // Duplicate delivery OTP call rejected cleanly
    const dupOtpCall = await apiCall(`/api/tasks/${e2eTripId}/verify-otp`, {
      method: 'POST',
      token: rider1Token,
      body: { otp: e2eOtp },
    });
    assert.equal(dupOtpCall.status, 409);

    // Duplicate collection record prevention
    await assert.rejects(
      () => codCashAccountabilityService.recordCodCollection({ orderId: e2eOrderId, riderId: rider2Id }),
      (e: any) => e instanceof CodAccountabilityError && e.errorCode === 'COD_ALREADY_COLLECTED_OTHER_RIDER'
    );

    // Verify customer return + QC inspection stages manual COD refund PENDING on COA 2090 (0 premature 1020)
    const e2eItemRow = (await pool.query(`SELECT id FROM order_items WHERE order_id = $1 LIMIT 1`, [e2eOrderId])).rows[0];
    const retReq = await returnService.requestReturn({
      orderId: e2eOrderId,
      userId: custId,
      items: [{ orderItemId: e2eItemRow.id, quantity: 1 }],
      reasonCode: 'DEFECTIVE',
    });
    const qcRes = await returnService.qcInspectAndResolve({
      returnId: retReq.returnRequest.id,
      merchantId,
      itemDecisions: [{ returnItemId: retReq.returnRequest.items[0].id, qcPassed: true, notes: 'QC passed for pilot return' }],
      qcNotes: 'QC verified',
    });
    assert.equal(qcRes.refund?.status, 'PENDING');
    const codRefundId = qcRes.refund!.id;
    const codRefundAmount = Number(qcRes.refund!.amount);
    assert.ok(codRefundAmount > 0, 'Return QC refund amount must be positive');

    // Customer, Rider & Ops cannot confirm COD disbursement or approve via admin compatibility route without UTR
    const custConfirmDenied = await apiCall(`/api/v1/admin/refunds/${codRefundId}/confirm-cod-disbursement`, {
      method: 'POST',
      token: custToken,
      body: { utrNumber: 'UTR_UNAUTH_001', channel: 'IMPS' },
    });
    assert.equal(custConfirmDenied.status, 403);

    const opsConfirmDenied = await apiCall(`/api/v1/admin/refunds/${codRefundId}/confirm-cod-disbursement`, {
      method: 'POST',
      token: opsToken,
      body: { utrNumber: 'UTR_UNAUTH_002', channel: 'IMPS' },
    });
    assert.equal(opsConfirmDenied.status, 403);

    const approveNoUtr = await apiCall(`/api/admin/refunds/${codRefundId}/approve`, {
      method: 'POST',
      token: finToken,
      body: { channel: 'IMPS' },
    });
    assert.equal(approveNoUtr.status, 400);
    assert.equal(approveNoUtr.data.error, 'MISSING_UTR_NUMBER');

    const gl2090Before = (
      await pool.query(
        `SELECT COALESCE(SUM(CASE WHEN entry_side='CREDIT' THEN amount ELSE -amount END), 0) AS net
         FROM general_ledger_entries WHERE order_id = $1 AND account_code = '2090'`,
        [e2eOrderId]
      )
    ).rows[0];
    assert.equal(Number(gl2090Before.net), codRefundAmount);

    const disbIdemKey = `s167_disb_${Date.now()}`;
    const utrRef = `UTR167${Date.now()}`;
    const disbRes = await apiCall(`/api/v1/admin/refunds/${codRefundId}/confirm-cod-disbursement`, {
      method: 'POST',
      token: finToken,
      headers: { 'Idempotency-Key': disbIdemKey },
      body: { utrNumber: utrRef, channel: 'NEFT', notes: 'Pilot manual refund payout' },
    });
    assert.equal(disbRes.status, 200);
    assert.equal(disbRes.data.refund.status, 'COMPLETED');
    assert.equal(disbRes.data.refund.providerRefundId, utrRef);

    // Idempotent replay with same key & same UTR returns 200
    const disbReplay = await apiCall(`/api/v1/admin/refunds/${codRefundId}/confirm-cod-disbursement`, {
      method: 'POST',
      token: finToken,
      headers: { 'Idempotency-Key': disbIdemKey },
      body: { utrNumber: utrRef, channel: 'NEFT', notes: 'Pilot manual refund payout' },
    });
    assert.equal(disbReplay.status, 200);

    // Confirm COA 2090 cleared to 0.00 and COA 1020 credited once
    const gl2090After = (
      await pool.query(
        `SELECT COALESCE(SUM(CASE WHEN entry_side='CREDIT' THEN amount ELSE -amount END), 0) AS net
         FROM general_ledger_entries WHERE order_id = $1 AND account_code = '2090'`,
        [e2eOrderId]
      )
    ).rows[0];
    assert.equal(Number(gl2090After.net), 0);

    const gl1020Credits = (
      await pool.query(
        `SELECT COALESCE(SUM(amount), 0) AS cr
         FROM general_ledger_entries WHERE order_id = $1 AND account_code = '1020' AND transaction_type = 'REFUND' AND entry_side = 'CREDIT'`,
        [e2eOrderId]
      )
    ).rows[0];
    assert.equal(Number(gl1020Credits.cr), codRefundAmount);
    console.log('✓ [Group 5] Full E2E COD order -> delivery -> return QC -> 2090 staged -> manual UTR disbursement verified.');

    // -------------------------------------------------------------------------
    // GROUP 6: 3-Stage COD Remittance, SoD Enforcement & Shortage Dispute Recovery
    // -------------------------------------------------------------------------
    const riderSummary = await apiCall(`/api/v1/settlements/rider/${rider1Id}/cod-summary`, { token: rider1Token });
    assert.equal(riderSummary.status, 200);
    const heldCash = Number(riderSummary.data.summary.totalOutstandingAmount);
    assert.ok(heldCash >= e2eTotal);

    const subRem = await apiCall('/api/v1/settlements/cod/remittances', {
      method: 'POST',
      token: rider1Token,
      headers: { 'Idempotency-Key': `s167_rem_${Date.now()}` },
      body: { riderId: rider1Id, amount: heldCash, method: 'CASH_HUB', collectionLocation: 'SYNTH-HUB-01' },
    });
    assert.equal(subRem.status, 201);
    const remId = subRem.data.remittance.remittanceId as string;

    // Cannot verify before hub receipt
    const skipVerify = await apiCall(`/api/v1/settlements/cod/remittances/${remId}/verify`, {
      method: 'POST',
      token: finToken,
      body: { verifiedAmount: heldCash },
    });
    assert.equal(skipVerify.status, 409);

    // Rider cannot acknowledge own remittance
    await assert.rejects(
      () => codCashAccountabilityService.acknowledgeReceipt({ remittanceId: remId, receiverUserId: rider1UserId }),
      (e: any) => e instanceof CodAccountabilityError && e.errorCode === 'SELF_RECEIPT_FORBIDDEN'
    );

    // Ops acknowledges receipt
    const opsReceive = await apiCall(`/api/v1/settlements/cod/remittances/${remId}/receive`, {
      method: 'POST',
      token: opsToken,
      body: { receivedAmount: heldCash, collectionLocation: 'SYNTH-HUB-01', evidenceReference: 'SLIP-167' },
    });
    assert.equal(opsReceive.status, 200);

    // Ops cannot verify own received remittance
    const opsSelfVerify = await apiCall(`/api/v1/settlements/cod/remittances/${remId}/verify`, {
      method: 'POST',
      token: opsToken,
      body: { verifiedAmount: heldCash },
    });
    assert.equal(opsSelfVerify.status, 403);

    // Finance verifies with ₹20 shortage -> opens dispute, blocks rider payout
    const shortVerified = Math.max(1, Number((heldCash - 20).toFixed(2)));
    const finVerifyShort = await apiCall(`/api/v1/settlements/cod/remittances/${remId}/verify`, {
      method: 'POST',
      token: finToken,
      body: { verifiedAmount: shortVerified, discrepancyNotes: 'Pilot shortage ₹20 count variance' },
    });
    assert.equal(finVerifyShort.status, 200);
    assert.equal(finVerifyShort.data.remittance.status, 'SHORTAGE');
    assert.ok(finVerifyShort.data.remittance.disputeId);

    await assert.rejects(
      () => riderPayoutService.executeRiderPayout({ riderId: rider1Id, amount: 50, method: 'UPI' }),
      /PAYOUT_HELD/
    );

    const resolveShort = await apiCall(`/api/v1/settlements/cod/disputes/${finVerifyShort.data.remittance.disputeId}/resolve`, {
      method: 'POST',
      token: finToken,
      body: { resolutionType: 'RECOVERED_FROM_WALLET', notes: 'Resolved shortage for pilot check' },
    });
    assert.equal(resolveShort.status, 200);
    assert.equal(resolveShort.data.resolution.remainingCash, 0);

    const tb = await ledgerService.getTrialBalance();
    assert.equal(tb.isBalanced, true, `Global trial balance must be 0 diff; got ${tb.difference}`);
    assert.equal(tb.difference, 0);

    const reconRes = await paymentReconciliationService.runReconciliation({
      runType: 'TEST',
      triggeredBy: finUserId,
      autoRepair: true,
    });
    assert.ok(reconRes.runId, 'Reconciliation run must complete and persist runId');
    console.log('✓ [Group 6] 3-stage COD remittance SoD, shortage hold/recovery, reconciliation & 0.00 trial balance verified.');

    // -------------------------------------------------------------------------
    // GROUP 7: Emergency Area Suspension, Existing Order Preservation & Audit Trail
    // -------------------------------------------------------------------------
    const activeBeforeSusp = await apiCall('/api/v1/orders/create', {
      method: 'POST',
      token: custToken,
      headers: { 'Idempotency-Key': `s167_pre_susp_${Date.now()}` },
      body: {
        items: [{ productId, quantity: 1 }],
        paymentMethod: 'cash_on_delivery',
        placeOfSupplyStateCode: '29',
        deliveryLocation: { address: 'Pre-suspension valid order', latitude: storeLat + 0.004, longitude: storeLng + 0.004 },
      },
    });
    assert.equal(activeBeforeSusp.status, 200);
    const activeOrderId = activeBeforeSusp.data.order.id as string;

    const suspendRes = await apiCall(`/api/v1/admin/geo/delivery-areas/${pilotArea.id}/status`, {
      method: 'POST',
      token: superAdminToken,
      body: { status: 'SUSPENDED', reason: 'Pilot safety drill immediate halt' },
    });
    assert.equal(suspendRes.status, 200);

    const blockedAfterSusp = await apiCall('/api/v1/orders/create', {
      method: 'POST',
      token: custToken,
      headers: { 'Idempotency-Key': `s167_post_susp_${Date.now()}` },
      body: {
        items: [{ productId, quantity: 1 }],
        paymentMethod: 'cash_on_delivery',
        placeOfSupplyStateCode: '29',
        deliveryLocation: { address: 'Blocked post-suspension', latitude: storeLat + 0.004, longitude: storeLng + 0.004 },
      },
    });
    assert.equal(blockedAfterSusp.status, 422);
    assert.equal(blockedAfterSusp.data.reasonCode, 'DELIVERY_AREA_INACTIVE');

    // Existing placed order remains intact and safely cancellable despite area suspension
    const existingStillPlaced = (await pool.query(`SELECT status FROM orders WHERE id = $1`, [activeOrderId])).rows[0];
    assert.equal(existingStillPlaced.status, 'placed');
    const cancelDuringSusp = await apiCall(`/api/v1/orders/${activeOrderId}/cancel`, {
      method: 'POST',
      token: custToken,
      headers: { 'Idempotency-Key': `s167_can_during_susp_${Date.now()}` },
      body: { reason: 'Safe cancellation during area suspension' },
    });
    assert.equal(cancelDuringSusp.status, 200);

    const geoAuditRes = await pool.query(
      `SELECT actor_id, event_type FROM geographic_audit_events WHERE entity_id = $1`,
      [pilotArea.id]
    );
    assert.ok(geoAuditRes.rows.some((r) => r.event_type === 'AREA_STATUS_CHANGED' || r.event_type === 'DELIVERY_AREA_SUSPENDED' || r.actor_id === superAdminId));

    const codDisbAudit = await pool.query(
      `SELECT actor_id, action, entity_id FROM audit_logs WHERE action = 'MANUAL_COD_REFUND_DISBURSED' AND entity_id = $1`,
      [codRefundId]
    );
    assert.equal(codDisbAudit.rows.length, 1, 'Manual COD disbursement must persist audit_logs row');
    console.log('✓ [Group 7] Emergency suspension halt, in-flight preservation & audit trails verified.');

    console.log('\n✓ ALL 7 SPRINT 16.7 AUDIT & SAFETY GROUPS PASSED!');
  } finally {
    process.env.PAYMENT_MODE = prevPaymentMode;
    process.env.COD_ONLY_MODE = prevCodOnlyMode;
    env.PAYMENT_MODE = prevEnvPaymentMode;
    env.COD_ONLY_MODE = prevEnvCodOnlyMode;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await pool.end();
  }
}

const thisFile = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === thisFile) {
  runSprint16_7CodOnlyPilotAuditTests().catch((err) => {
    console.error('Sprint 16.7 COD-only pilot audit suite failed:', err);
    process.exit(1);
  });
}
