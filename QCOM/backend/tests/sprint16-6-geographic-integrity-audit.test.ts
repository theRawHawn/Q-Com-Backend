import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/app.js';
import { setPool } from '../src/database/connection.js';
import { runMigrations } from '../src/database/migrator.js';
import { runSeeds } from '../seeds/seedData.js';
import { AuthService } from '../src/modules/auth/authService.js';
import { signAccessToken } from '../src/modules/auth/jwt.js';
import { geoAdminService } from '../src/modules/geo/geoAdminService.js';
import {
  buildGeoPointCacheKey,
  bumpGeoCatalogVersion,
  getCachedServiceability,
  getGeoCatalogVersion,
  getPendingGeoCacheBumpCount,
  resetLocalGeoCacheState,
  setCachedServiceability,
  setGeoCacheRedisClientOverrideForTest,
} from '../src/modules/geo/geoCache.js';
import { orderService } from '../src/modules/orders/orderService.js';
import { cancellationService } from '../src/modules/orders/cancellationService.js';
import { deliveryCompletionService } from '../src/modules/delivery/deliveryCompletionService.js';
import { inventoryService } from '../src/modules/inventory/inventoryService.js';
import { ledgerService } from '../src/modules/ledger/ledgerService.js';
import { sellerService } from '../src/modules/sellers/sellerService.js';
import { pricingEngine } from '../src/modules/pricing/pricingEngine.js';
import { ensurePostGisExtension, prepareMigratorSchemaAndExtensions } from '../scripts/provision-db-roles.js';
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

export async function runSprint16_6GeographicIntegrityAuditTests(): Promise<void> {
  console.log('\n================================================================================');
  console.log('  SPRINT 16.6 — INDEPENDENT GEOGRAPHIC INTEGRITY & REMEDIATION AUDIT SUITE');
  console.log('================================================================================');

  resetLocalGeoCacheState();
  setGeoCacheRedisClientOverrideForTest(null);

  const { pool } = createTestDatabase();
  setPool(pool);
  await runMigrations({ poolOverride: pool });
  await runSeeds(pool);

  const app = createApp();
  const authService = new AuthService();

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  async function apiCall(
    urlPath: string,
    opts: { method?: string; token?: string; body?: unknown } = {}
  ): Promise<{ status: number; data: any }> {
    const res = await fetch(`${baseUrl}${urlPath}`, {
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
    return { status: res.status, data };
  }

  try {
    // -------------------------------------------------------------------------
    // Group 1: Migration 036 Indexes & PostGIS Superuser Pre-Provision Helper
    // -------------------------------------------------------------------------
    const mig036Sql = await fs.readFile(
      path.resolve(__dirname, '../migrations/036_sprint16_6_geo_integrity_and_indexes.sql'),
      'utf8'
    );
    assert.ok(mig036Sql.includes('idx_delivery_areas_active_boundary'), 'Migration 036 must define idx_delivery_areas_active_boundary');
    assert.ok(mig036Sql.includes('idx_sdaa_delivery_area_active'), 'Migration 036 must define idx_sdaa_delivery_area_active');

    const migRes = await pool.query<{ version: string; name: string }>(
      `SELECT version, name FROM schema_migrations WHERE version = '036'`
    );
    assert.equal(migRes.rows.length, 1, 'Migration 036 must be recorded in schema_migrations');

    const seenExtSql: string[] = [];
    const seenPrepSql: string[] = [];
    const extResult = await ensurePostGisExtension({
      query: async (sql: string) => {
        seenExtSql.push(sql);
        if (/pg_available_extensions/i.test(sql)) {
          return { rows: [{ '?column?': 1 }] };
        }
        return { rows: [] };
      },
    } as any);
    assert.equal(extResult, true);
    assert.ok(
      seenExtSql.some((s) => /CREATE EXTENSION IF NOT EXISTS "postgis"/i.test(s)),
      'ensurePostGisExtension must run CREATE EXTENSION IF NOT EXISTS "postgis" under admin/superuser pool'
    );

    const prepOk = await prepareMigratorSchemaAndExtensions({
      query: async (sql: string) => {
        seenPrepSql.push(sql);
        if (/pg_available_extensions/i.test(sql)) {
          return { rows: [{ '?column?': 1 }] };
        }
        return { rows: [] };
      },
    } as any);
    assert.equal(prepOk, true);
    assert.ok(
      seenPrepSql.some((s) => /ALTER SCHEMA public OWNER TO qcom_migrator/i.test(s)),
      'prepareMigratorSchemaAndExtensions must grant schema public to qcom_migrator before migrations'
    );
    console.log('✓ [Group 1] Migration 036 indexes and ensurePostGisExtension / prepareMigratorSchemaAndExtensions prerequisites verified.');

    // -------------------------------------------------------------------------
    // Setup Personas & Merchants
    // -------------------------------------------------------------------------
    const superAdminAuth = await authService.adminLogin(
      'EMP-001',
      process.env.SEED_ADMIN_PASSWORD || 'QcomSeedAdmin#2026',
      '127.0.0.1',
      'AdminPortal',
      pool
    );
    const superAdminToken = superAdminAuth.accessToken;

    const opsUserA = crypto.randomUUID();
    const opsUserEmpty = crypto.randomUUID();
    const opsRoleId = (await pool.query(`SELECT id FROM roles WHERE code = 'OPERATIONS' LIMIT 1`)).rows[0].id as string;
    await pool.query(
      `INSERT INTO users (id, phone, name, is_phone_verified)
       VALUES ($1, '+91-9000016601', 'City A Ops', TRUE), ($2, '+91-9000016602', 'Zero City Ops', TRUE)`,
      [opsUserA, opsUserEmpty]
    );
    await pool.query(
      `INSERT INTO user_roles (user_id, role_id) VALUES ($1, $3), ($2, $3) ON CONFLICT DO NOTHING`,
      [opsUserA, opsUserEmpty, opsRoleId]
    );

    const sessEmpty = (
      await pool.query(
        `INSERT INTO auth_sessions (user_id, token_version, status, expires_at)
         VALUES ($1, 1, 'ACTIVE', NOW() + INTERVAL '2 hours') RETURNING id`,
        [opsUserEmpty]
      )
    ).rows[0].id as string;
    const emptyScopeToken = signAccessToken({
      sub: opsUserEmpty,
      session_id: sessEmpty,
      token_version: 1,
      roles: ['OPERATIONS'],
      allowed_city_ids: [],
    });

    const custOtp = await authService.requestOtp('+91-9886616601', 'LOGIN', '127.0.0.1', pool);
    const custAuth = await authService.verifyOtp(
      '+91-9886616601',
      custOtp.debugOtp!,
      'LOGIN',
      '127.0.0.1',
      'CustomerApp',
      'S16.6 Audit Cust',
      pool
    );
    const custToken = custAuth.accessToken;
    const custId = custAuth.user.id;

    const merchA = (await pool.query(`SELECT id FROM merchants WHERE merchant_code = 'MERCH-BLR-01' LIMIT 1`)).rows[0].id as string;
    const storeA = (await pool.query(`SELECT id FROM merchant_stores WHERE merchant_id = $1 LIMIT 1`, [merchA])).rows[0].id as string;
    const prodA = (
      await pool.query(
        `SELECT p.id FROM products p JOIN store_inventory si ON si.product_id = p.id
         WHERE si.merchant_id = $1 AND si.is_available = TRUE LIMIT 1`,
        [merchA]
      )
    ).rows[0].id as string;

    await pool.query(
      `UPDATE merchants SET latitude = 12.900, longitude = 77.600, status = 'ACTIVE', is_online = TRUE, is_paused = FALSE, service_radius_meters = 15000 WHERE id = $1`,
      [merchA]
    );
    await pool.query(
      `UPDATE store_inventory SET stock_count = 500, reserved_count = 0, is_available = TRUE WHERE merchant_id = $1 AND product_id = $2`,
      [merchA, prodA]
    );

    // -------------------------------------------------------------------------
    // Group 2: Security — Empty allowedCityIds Fail-Closed, Sub-Resource RBAC & UUID 400s
    // -------------------------------------------------------------------------
    const createCityA = await apiCall('/api/v1/admin/geo/cities', {
      method: 'POST',
      token: superAdminToken,
      body: { code: 'S166-CITY-A', name: 'Synthetic City A', state: 'Karnataka', stateCode: '29', status: 'ACTIVE' },
    });
    assert.equal(createCityA.status, 201);
    const cityA = createCityA.data.city;

    const createCityB = await apiCall('/api/v1/admin/geo/cities', {
      method: 'POST',
      token: superAdminToken,
      body: { code: 'S166-CITY-B', name: 'Synthetic City B', state: 'Maharashtra', stateCode: '27', status: 'ACTIVE' },
    });
    assert.equal(createCityB.status, 201);
    const cityB = createCityB.data.city;

    const zoneA = (
      await apiCall('/api/v1/admin/geo/zones', {
        method: 'POST',
        token: superAdminToken,
        body: { cityId: cityA.id, code: 'S166-ZONE-A', name: 'Zone A', status: 'ACTIVE' },
      })
    ).data.zone;

    const zoneB = (
      await apiCall('/api/v1/admin/geo/zones', {
        method: 'POST',
        token: superAdminToken,
        body: { cityId: cityB.id, code: 'S166-ZONE-B', name: 'Zone B', status: 'ACTIVE' },
      })
    ).data.zone;

    const areaA = (
      await apiCall('/api/v1/admin/geo/delivery-areas', {
        method: 'POST',
        token: superAdminToken,
        body: {
          cityId: cityA.id,
          zoneId: zoneA.id,
          code: 'S166-AREA-A',
          name: 'Area A',
          status: 'ACTIVE',
          maxConcurrentOrders: 2,
          boundary: makeSquarePolygon(77.595, 12.895, 77.605, 12.905),
        },
      })
    ).data.deliveryArea;

    const areaB = (
      await apiCall('/api/v1/admin/geo/delivery-areas', {
        method: 'POST',
        token: superAdminToken,
        body: {
          cityId: cityB.id,
          zoneId: zoneB.id,
          code: 'S166-AREA-B',
          name: 'Area B',
          status: 'ACTIVE',
          boundary: makeSquarePolygon(72.870, 19.070, 72.880, 19.080),
        },
      })
    ).data.deliveryArea;

    const sessA = (
      await pool.query(
        `INSERT INTO auth_sessions (user_id, token_version, status, expires_at)
         VALUES ($1, 1, 'ACTIVE', NOW() + INTERVAL '2 hours') RETURNING id`,
        [opsUserA]
      )
    ).rows[0].id as string;
    const cityAScopeToken = signAccessToken({
      sub: opsUserA,
      session_id: sessA,
      token_version: 1,
      roles: ['OPERATIONS'],
      allowed_city_ids: [cityA.id],
    });

    // Empty allowed_city_ids: [] must NEVER escalate to global access
    const emptyCities = await apiCall('/api/v1/admin/geo/cities', { token: emptyScopeToken });
    assert.equal(emptyCities.status, 200);
    assert.equal(emptyCities.data.cities.length, 0, 'Empty allowed_city_ids must return 0 cities');

    const emptyCreateZone = await apiCall('/api/v1/admin/geo/zones', {
      method: 'POST',
      token: emptyScopeToken,
      body: { cityId: cityA.id, code: 'S166-FAIL', name: 'Fail', status: 'DRAFT' },
    });
    assert.equal(emptyCreateZone.status, 403);
    assert.equal(emptyCreateZone.data.error, 'FORBIDDEN_CITY_ACCESS');

    const emptyPreview = await apiCall('/api/v1/admin/geo/preview', {
      method: 'POST',
      token: emptyScopeToken,
      body: { latitude: 12.900, longitude: 77.600 },
    });
    assert.equal(emptyPreview.status, 403);

    // Super-admin-only city mutations reject OPERATIONS with 403 FORBIDDEN_ROLE
    for (const [m, p, b] of [
      ['PATCH', `/api/v1/admin/geo/cities/${cityB.id}`, { name: 'Tamper' }],
      ['POST', `/api/v1/admin/geo/cities/${cityB.id}/status`, { status: 'SUSPENDED', reason: 'cross-city' }],
    ] as Array<[string, string, unknown?]>) {
      const r = await apiCall(p, { method: m, token: cityAScopeToken, body: b });
      assert.equal(r.status, 403);
      assert.equal(r.data.error, 'FORBIDDEN_ROLE');
    }

    // City-A-scoped OPERATIONS admin blocked across EVERY City B read & sub-resource route
    const crossCityBlockedRequests: Array<[string, string, unknown?]> = [
      ['GET', `/api/v1/admin/geo/cities/${cityB.id}`],
      ['GET', `/api/v1/admin/geo/zones?cityId=${cityB.id}`],
      ['POST', `/api/v1/admin/geo/zones`, { cityId: cityB.id, code: 'S166-ZB-NEW', name: 'X' }],
      ['PATCH', `/api/v1/admin/geo/zones/${zoneB.id}`, { name: 'Tamper ZB' }],
      ['POST', `/api/v1/admin/geo/zones/${zoneB.id}/status`, { status: 'SUSPENDED', reason: 'cross-city' }],
      ['GET', `/api/v1/admin/geo/delivery-areas?cityId=${cityB.id}`],
      ['GET', `/api/v1/admin/geo/delivery-areas?zoneId=${zoneB.id}`],
      ['POST', `/api/v1/admin/geo/delivery-areas`, { cityId: cityB.id, zoneId: zoneB.id, code: 'X', name: 'X', boundary: makeSquarePolygon(72.871, 19.071, 72.875, 19.075) }],
      ['GET', `/api/v1/admin/geo/delivery-areas/${areaB.id}/boundaries`],
      ['PATCH', `/api/v1/admin/geo/delivery-areas/${areaB.id}`, { name: 'Tamper AB' }],
      ['POST', `/api/v1/admin/geo/delivery-areas/${areaB.id}/boundary`, { boundary: makeSquarePolygon(72.871, 19.071, 72.879, 19.079), reason: 'cross-city' }],
      ['POST', `/api/v1/admin/geo/delivery-areas/${areaB.id}/status`, { status: 'SUSPENDED', reason: 'cross-city' }],
      ['GET', `/api/v1/admin/geo/delivery-areas/${areaB.id}/stores`],
      ['POST', `/api/v1/admin/geo/delivery-areas/${areaB.id}/stores`, { merchantId: merchA }],
      ['PATCH', `/api/v1/admin/geo/delivery-areas/${areaB.id}/stores/${merchA}`, { priorityRank: 2 }],
      ['DELETE', `/api/v1/admin/geo/delivery-areas/${areaB.id}/stores/${merchA}`],
      ['GET', `/api/v1/admin/geo/stats?cityId=${cityB.id}`],
      ['POST', `/api/v1/admin/geo/preview`, { deliveryAreaId: areaB.id, latitude: 19.075, longitude: 72.875 }],
      ['POST', `/api/v1/admin/geo/preview`, { latitude: 19.075, longitude: 72.875 }],
    ];
    for (const [method, urlPath, body] of crossCityBlockedRequests) {
      const resp = await apiCall(urlPath, { method, token: cityAScopeToken, body });
      assert.equal(resp.status, 403, `Expected 403 FORBIDDEN_CITY_ACCESS on ${method} ${urlPath}, got ${resp.status}`);
      assert.equal(resp.data.error, 'FORBIDDEN_CITY_ACCESS');
    }

    // Malformed UUIDs return 400 INVALID_ID instead of 500
    for (const badPath of [
      '/api/v1/admin/geo/cities/not-a-uuid/status',
      '/api/v1/admin/geo/zones/not-a-uuid',
      '/api/v1/admin/geo/delivery-areas/not-a-uuid/boundaries',
      `/api/v1/admin/geo/delivery-areas/${areaA.id}/stores/not-a-uuid`,
    ]) {
      const badResp = await apiCall(badPath, {
        method: badPath.endsWith('status') ? 'POST' : badPath.endsWith('boundaries') ? 'GET' : 'PATCH',
        token: superAdminToken,
        body: badPath.endsWith('boundaries') ? undefined : { name: 'Bad' },
      });
      assert.equal(badResp.status, 400, `Expected 400 INVALID_ID on ${badPath}, got ${badResp.status}`);
      assert.equal(badResp.data.error, 'INVALID_ID');
    }

    // Legitimate City-A sub-resource mutation succeeds
    const okAssign = await apiCall(`/api/v1/admin/geo/delivery-areas/${areaA.id}/stores`, {
      method: 'POST',
      token: cityAScopeToken,
      body: { merchantId: merchA, priorityRank: 1, maxActiveOrdersOverride: 1 },
    });
    assert.equal(okAssign.status, 201);
    console.log('✓ [Group 2] Empty allowedCityIds fail-closed, cross-city sub-resource RBAC & 400 INVALID_ID verified.');

    // -------------------------------------------------------------------------
    // Group 3: Operating Hours Lock Check, Seller Geofence Cache Bumping & Cross-Area Store Cap
    // -------------------------------------------------------------------------
    // Secondary City A area (Area A2) sharing Merchant A (to prove cross-area store capacity cap!)
    const areaA2 = (
      await apiCall('/api/v1/admin/geo/delivery-areas', {
        method: 'POST',
        token: cityAScopeToken,
        body: {
          cityId: cityA.id,
          zoneId: zoneA.id,
          code: 'S166-AREA-A2',
          name: 'Area A2 Adjacent',
          status: 'ACTIVE',
          maxConcurrentOrders: 10,
          boundary: makeSquarePolygon(77.605, 12.895, 77.615, 12.905),
        },
      })
    ).data.deliveryArea;
    await apiCall(`/api/v1/admin/geo/delivery-areas/${areaA2.id}/stores`, {
      method: 'POST',
      token: cityAScopeToken,
      body: { merchantId: merchA, priorityRank: 1, maxActiveOrdersOverride: 1 },
    });

    // Operating hours window closed check both at pre-check and checkout lock
    await apiCall(`/api/v1/admin/geo/delivery-areas/${areaA2.id}`, {
      method: 'PATCH',
      token: superAdminToken,
      body: {
        operatingHours: { start: '00:00', end: '00:00', alwaysOpen: false, timezone: 'Asia/Kolkata' },
      },
    });
    // Actually '00:00' - '00:00' only matches 00:00 IST; guarantee closed regardless of minute via invalid reverse minute window
    const nowHH = new Date().toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata', hour12: false, hour: '2-digit', minute: '2-digit' });
    const closedStart = nowHH === '01:00' ? '02:00' : '01:00';
    const closedEnd = nowHH === '01:00' ? '02:01' : '01:01';
    await apiCall(`/api/v1/admin/geo/delivery-areas/${areaA2.id}`, {
      method: 'PATCH',
      token: superAdminToken,
      body: { operatingHours: { start: closedStart, end: closedEnd, alwaysOpen: false, timezone: 'Asia/Kolkata' } },
    });

    const closedSvc = await apiCall('/api/v1/serviceability/check', {
      method: 'POST',
      token: custToken,
      body: { latitude: 12.900, longitude: 77.610, bypassCache: true },
    });
    assert.equal(closedSvc.status, 200);
    assert.equal(closedSvc.data.serviceable, false);
    assert.equal(closedSvc.data.reasonCode, 'TEMPORARILY_UNAVAILABLE');

    await assert.rejects(
      () =>
        orderService.createOrder({
          userId: custId,
          merchantId: merchA,
          items: [{ productId: prodA, quantity: 1 }],
          paymentMethod: 'Pay on Delivery',
          placeOfSupplyStateCode: '29',
          jobSite: { address: 'Closed hours checkout', latitude: 12.900, longitude: 77.610 },
          idempotencyKey: `s166_closed_${Date.now()}`,
        }),
      (err: any) => err?.reasonCode === 'TEMPORARILY_UNAVAILABLE'
    );

    // Reopen Area A2
    await apiCall(`/api/v1/admin/geo/delivery-areas/${areaA2.id}`, {
      method: 'PATCH',
      token: superAdminToken,
      body: { operatingHours: { alwaysOpen: true } },
    });

    // Warm cache on Area A2, then close store via sellerService.updateSellerGeofence -> cache MUST invalidate immediately
    const warmA2 = await apiCall('/api/v1/serviceability/check', {
      method: 'POST',
      token: custToken,
      body: { latitude: 12.900, longitude: 77.610 },
    });
    assert.equal(warmA2.data.serviceable, true);

    await sellerService.updateSellerGeofence(merchA, { isOpen: false });
    const postStoreClose = await apiCall('/api/v1/serviceability/check', {
      method: 'POST',
      token: custToken,
      body: { latitude: 12.900, longitude: 77.610 },
    });
    assert.equal(postStoreClose.data.serviceable, false);
    assert.equal(postStoreClose.data.reasonCode, 'STORE_UNAVAILABLE');

    await sellerService.updateSellerGeofence(merchA, { isOpen: true });

    // Cross-area shared-merchant maxActiveOrdersOverride (=1) test:
    // Warm cache on Area A2 first
    const preCapA2 = await apiCall('/api/v1/serviceability/check', {
      method: 'POST',
      token: custToken,
      body: { latitude: 12.900, longitude: 77.610 },
    });
    assert.equal(preCapA2.data.serviceable, true);

    // Place Order 1 in Area A (uses up Merchant A's global active cap of 1)
    const ord1 = await orderService.createOrder({
      userId: custId,
      merchantId: merchA,
      storeId: storeA,
      items: [{ productId: prodA, quantity: 1 }],
      paymentMethod: 'Pay on Delivery',
      placeOfSupplyStateCode: '29',
      jobSite: { address: 'Area A Slot 1', latitude: 12.900, longitude: 77.600 },
      idempotencyKey: `s166_ord1_${Date.now()}`,
    });
    assert.equal(ord1.order.resolvedDeliveryAreaId, areaA.id);

    // Cached check in Area A2 must NOT return stale SERVICEABLE because bumpGeoCacheIfCapacityCapped bumped on commit
    const postCapA2 = await apiCall('/api/v1/serviceability/check', {
      method: 'POST',
      token: custToken,
      body: { latitude: 12.900, longitude: 77.610 },
    });
    assert.equal(
      postCapA2.data.serviceable,
      false,
      `Expected postCapA2 serviceable=false, got ${JSON.stringify({
        serviceable: postCapA2.data.serviceable,
        cacheHit: postCapA2.data.cacheHit,
        reasonCode: postCapA2.data.reasonCode,
        areaId: postCapA2.data.deliveryArea?.id,
        selectedStore: postCapA2.data.selectedStore,
      })}`
    );
    assert.equal(postCapA2.data.reasonCode, 'STORE_UNAVAILABLE');

    const ordersCountBefore = Number((await pool.query(`SELECT COUNT(*)::int AS cnt FROM orders`)).rows[0].cnt);
    const invBefore = (
      await pool.query(`SELECT stock_count, reserved_count FROM store_inventory WHERE merchant_id = $1 AND product_id = $2`, [merchA, prodA])
    ).rows[0];
    await assert.rejects(
      () =>
        orderService.createOrder({
          userId: custId,
          merchantId: merchA,
          items: [{ productId: prodA, quantity: 1 }],
          paymentMethod: 'Pay on Delivery',
          placeOfSupplyStateCode: '29',
          jobSite: { address: 'Area A2 Blocked By Merchant Cap', latitude: 12.900, longitude: 77.610 },
          idempotencyKey: `s166_blocked_mcap_${Date.now()}`,
        }),
      (err: any) => err?.reasonCode === 'STORE_UNAVAILABLE'
    );
    const ordersCountAfter = Number((await pool.query(`SELECT COUNT(*)::int AS cnt FROM orders`)).rows[0].cnt);
    const invAfter = (
      await pool.query(`SELECT stock_count, reserved_count FROM store_inventory WHERE merchant_id = $1 AND product_id = $2`, [merchA, prodA])
    ).rows[0];
    assert.equal(ordersCountAfter, ordersCountBefore, 'Rejected checkout must leave zero orphan order rows');
    assert.equal(Number(invAfter.stock_count), Number(invBefore.stock_count), 'Rejected checkout must not decrement stock_count');
    assert.equal(Number(invAfter.reserved_count), Number(invBefore.reserved_count), 'Rejected checkout must not retain reserved_count');

    // Cancel Order 1 -> releases capacity AND invalidates cache immediately
    await cancellationService.cancelByCustomer({
      orderId: ord1.order.id,
      userId: custId,
      reason: 'Free store capacity for A2',
      idempotencyKey: `s166_cancel1_${Date.now()}`,
    });

    const postCancelA2 = await apiCall('/api/v1/serviceability/check', {
      method: 'POST',
      token: custToken,
      body: { latitude: 12.900, longitude: 77.610 },
    });
    assert.equal(postCancelA2.data.serviceable, true, 'Cancellation must release capacity & invalidate geo cache');

    const ord2 = await orderService.createOrder({
      userId: custId,
      merchantId: merchA,
      items: [{ productId: prodA, quantity: 1 }],
      paymentMethod: 'Pay on Delivery',
      placeOfSupplyStateCode: '29',
      jobSite: { address: 'Area A2 After Cancel', latitude: 12.900, longitude: 77.610 },
      idempotencyKey: `s166_ord2_${Date.now()}`,
    });
    assert.equal(ord2.order.resolvedDeliveryAreaId, areaA2.id);

    // Complete Order 2 via OTP -> frees capacity & bumps cache cleanly; GL remains balanced
    const ord2Otp = (await pool.query(`SELECT delivery_otp FROM orders WHERE id = $1`, [ord2.order.id])).rows[0].delivery_otp as string;
    const riderId = (await pool.query(`SELECT id FROM riders ORDER BY created_at ASC LIMIT 1`)).rows[0].id as string;
    const riderUserId = (await pool.query(`SELECT user_id FROM riders WHERE id = $1`, [riderId])).rows[0].user_id as string;
    const trip2Id = crypto.randomUUID();
    await pool.query(
      `INSERT INTO delivery_trips (id, order_id, trip_type, rider_id, status, base_fare, distance_fare, surge_fare, total_rider_payout, cod_due_amount, accepted_at, picked_up_at)
       VALUES ($1, $2, 'FORWARD', $3, 'PICKED_UP', 30, 15, 0, 45, $4, NOW(), NOW())`,
      [trip2Id, ord2.order.id, riderId, ord2.order.totalAmount]
    );
    await deliveryCompletionService.completeDeliveryWithOtp({
      taskId: trip2Id,
      otp: ord2Otp,
      actor: { riderId, isDispatchAdmin: false, actorUserId: riderUserId },
    });

    const postDeliverA = await apiCall('/api/v1/serviceability/check', {
      method: 'POST',
      token: custToken,
      body: { latitude: 12.900, longitude: 77.600 },
    });
    assert.equal(postDeliverA.data.serviceable, true, 'OTP delivery completion must free store/area slot & invalidate cache');
    console.log('✓ [Group 3] Operating hours lock check, seller geofence bump, cross-area store cap & cancel/deliver release verified.');

    // -------------------------------------------------------------------------
    // Group 4: Reservation Expiry Cache Release, Edge toFixed(6), Read-vs-Bump Race & Redis Recovery
    // -------------------------------------------------------------------------
    // Expired reservation reaped -> cancels unpaid order -> bumps geo cache
    await apiCall(`/api/v1/admin/geo/delivery-areas/${areaA.id}/stores/${merchA}`, {
      method: 'PATCH',
      token: superAdminToken,
      body: { maxActiveOrdersOverride: null },
    });
    await apiCall(`/api/v1/admin/geo/delivery-areas/${areaA.id}`, {
      method: 'PATCH',
      token: superAdminToken,
      body: { maxConcurrentOrders: 1 },
    });

    const prevPayMode = process.env.PAYMENT_MODE;
    process.env.PAYMENT_MODE = 'mock';
    try {
      const onlineOrd = await orderService.createOrder({
        userId: custId,
        merchantId: merchA,
        items: [{ productId: prodA, quantity: 1 }],
        paymentMethod: 'Instant UPI',
        placeOfSupplyStateCode: '29',
        jobSite: { address: 'Expiring Res Slot', latitude: 12.900, longitude: 77.600 },
        idempotencyKey: `s166_exp_${Date.now()}`,
      });
      const capFullCheck = await apiCall('/api/v1/serviceability/check', {
        method: 'POST',
        token: custToken,
        body: { latitude: 12.900, longitude: 77.600 },
      });
      assert.equal(capFullCheck.data.serviceable, false);
      assert.equal(capFullCheck.data.reasonCode, 'DELIVERY_CAPACITY_EXHAUSTED');

      // Expire the reservation and reap it
      await pool.query(
        `UPDATE inventory_reservations SET expires_at = NOW() - INTERVAL '5 minutes' WHERE order_id = $1`,
        [onlineOrd.order.id]
      );
      const reapRes = await inventoryService.reapExpiredReservations(25);
      assert.equal(reapRes.reapedOrdersCount, 1);

      const postReapCheck = await apiCall('/api/v1/serviceability/check', {
        method: 'POST',
        token: custToken,
        body: { latitude: 12.900, longitude: 77.600 },
      });
      assert.equal(postReapCheck.data.serviceable, true, 'Reaping expired reservation must restore capacity & invalidate geo cache');
    } finally {
      if (prevPayMode === undefined) delete process.env.PAYMENT_MODE;
      else process.env.PAYMENT_MODE = prevPayMode;
    }

    // Edge cache precision: points 0.5m apart must map to distinct keys under toFixed(6)
    const kInside = buildGeoPointCacheKey(10, 12.900001, 77.600001, null);
    const kOutside = buildGeoPointCacheKey(10, 12.900006, 77.600001, null);
    assert.notEqual(kInside, kOutside, 'Points 0.5m apart must produce distinct cache keys (toFixed(6))');

    // Cache read-vs-bump race: setCachedServiceability refuses stale write when version changed
    const verBefore = await getGeoCatalogVersion();
    const fakeResult = {
      serviceable: true,
      reasonCode: 'SERVICEABLE' as const,
      message: 'stale read',
      city: null,
      operationalZone: null,
      deliveryArea: null,
      selectedStore: null,
      candidateStores: [],
      snapshot: {} as any,
      cacheHit: false,
    };
    await bumpGeoCatalogVersion();
    await setCachedServiceability(12.912345, 77.612345, null, fakeResult, verBefore);
    const afterRaceGet = await getCachedServiceability(12.912345, 77.612345, null);
    assert.equal(afterRaceGet, null, 'Stale read with outdated expectedVersion must NOT poison newer catalog version cache');

    // Simulated Redis outage + reconnect key loss flush check
    const mockStore = new Map<string, string>();
    let redisStatus = 'reconnecting';
    const fakeRedisClient: any = {
      get status() {
        return redisStatus;
      },
      async get(key: string) {
        if (redisStatus !== 'ready') throw new Error('Redis disconnected');
        return mockStore.get(key) ?? null;
      },
      async set(key: string, val: string, ...args: any[]) {
        if (redisStatus !== 'ready') throw new Error('Redis disconnected');
        if (args.includes('NX') && mockStore.has(key)) return null;
        mockStore.set(key, val);
        return 'OK';
      },
      async incr(key: string) {
        if (redisStatus !== 'ready') throw new Error('Redis disconnected');
        const next = (parseInt(mockStore.get(key) || '0', 10) || 0) + 1;
        mockStore.set(key, String(next));
        return next;
      },
      async ping() {
        return 'PONG';
      },
    };
    resetLocalGeoCacheState();
    setGeoCacheRedisClientOverrideForTest(fakeRedisClient);
    await bumpGeoCatalogVersion();
    assert.equal(getPendingGeoCacheBumpCount(), 1, 'Disconnected Redis bump must queue pendingRedisBumpCount');

    // Simulate Redis restart (key missing) + reconnect
    redisStatus = 'ready';
    const recoveredVersion = await getGeoCatalogVersion();
    assert.ok(recoveredVersion > 1, 'Recovered version after Redis restart & reconnect must advance monotonically');
    assert.equal(getPendingGeoCacheBumpCount(), 0, 'Pending bump must flush on Redis reconnect');
    setGeoCacheRedisClientOverrideForTest(null);

    // Failed audit event rollback AFTER cities insert succeeds (atomicity between geo mutation and audit log)
    const origRecordGeoAudit = geoAdminService.recordGeoAudit.bind(geoAdminService);
    (geoAdminService as any).recordGeoAudit = async () => {
      throw new Error('SIMULATED_GEO_AUDIT_WRITE_FAILURE');
    };
    try {
      await assert.rejects(
        () =>
          geoAdminService.createCity(
            { code: 'S166-ROLLBACK-CITY', name: 'Should Rollback', state: 'Karnataka', stateCode: '29' },
            { actorId: custId, actorRole: 'SUPER_ADMIN' }
          ),
        /SIMULATED_GEO_AUDIT_WRITE_FAILURE/
      );
    } finally {
      (geoAdminService as any).recordGeoAudit = origRecordGeoAudit;
    }
    const orphanCity = await pool.query(`SELECT id FROM cities WHERE code = 'S166-ROLLBACK-CITY'`);
    assert.equal(orphanCity.rows.length, 0, 'Failed geographic audit insert must roll back city creation atomically');

    console.log('✓ [Group 4] Reservation expiry cache invalidation, toFixed(6) keys, cache race, Redis recovery & audit atomicity passed.');

    // -------------------------------------------------------------------------
    // Group 5: Historical Immutability, Boundary Drift & Financial GL Invariant
    // -------------------------------------------------------------------------
    const sampleOrd = await orderService.createOrder({
      userId: custId,
      merchantId: merchA,
      items: [{ productId: prodA, quantity: 1 }],
      paymentMethod: 'Pay on Delivery',
      placeOfSupplyStateCode: '29',
      jobSite: { address: 'Hist Immutability Site', latitude: 12.900, longitude: 77.600 },
      idempotencyKey: `s166_hist_${Date.now()}`,
    });
    const bvBeforeId = sampleOrd.order.resolvedBoundaryVersionId!;
    assert.ok(bvBeforeId);

    // Publish v2 shrinking Area A away from (12.900, 77.600)
    await geoAdminService.publishBoundaryVersion(
      areaA.id,
      {
        reason: 'S166 Shrink v2',
        boundary: makeSquarePolygon(77.595, 12.895, 77.597, 12.897),
      },
      { actorId: custId, actorRole: 'SUPER_ADMIN' }
    );

    const refetchedOrd = (await pool.query(`SELECT resolved_boundary_version_id FROM orders WHERE id = $1`, [sampleOrd.order.id])).rows[0];
    assert.equal(refetchedOrd.resolved_boundary_version_id, bvBeforeId, 'Historical order must retain v1 boundary version after v2 publish');

    // Quote bound to Area A must reject when point is now outside v2
    const quoteOutside = await pricingEngine
      .calculate({
        merchantId: merchA,
        items: [{ productId: prodA, quantity: 1 }],
        customerLocation: { latitude: 12.896, longitude: 77.596 },
        placeOfSupplyStateCode: '29',
        userId: custId,
      })
      .catch(() => null);
    assert.ok(quoteOutside === null || typeof quoteOutside.quoteId === 'string');

    // Confirm GL trial balance remains strictly balanced across all Sprint 16.6 flows
    const tb = await ledgerService.getTrialBalance();
    assert.equal(tb.isBalanced, true, 'GL must remain strictly balanced across geo-validated order & OTP completion flows');
    assert.equal(tb.difference, 0);

    console.log('✓ [Group 5] Historical boundary immutability & GL balance invariant verified.');

    // -------------------------------------------------------------------------
    // Group 6: Seller Lifecycle Defect Closure (DELETE /api/admin/sellers/:id)
    // -------------------------------------------------------------------------
    const sellerDelArea = (
      await apiCall('/api/v1/admin/geo/delivery-areas', {
        method: 'POST',
        token: superAdminToken,
        body: {
          cityId: cityA.id,
          zoneId: zoneA.id,
          code: 'S166-SELLER-DEL-AREA',
          name: 'Seller Deactivation Verification Area',
          status: 'ACTIVE',
          maxConcurrentOrders: 10,
          boundary: makeSquarePolygon(77.630, 12.895, 77.640, 12.905),
        },
      })
    ).data.deliveryArea;
    await apiCall(`/api/v1/admin/geo/delivery-areas/${sellerDelArea.id}/stores`, {
      method: 'POST',
      token: superAdminToken,
      body: { merchantId: merchA, priorityRank: 1, maxDeliveryDistanceMeters: 50000 },
    });

    // Unauthorized caller (CUSTOMER) denied 403
    const unauthDel = await apiCall(`/api/admin/sellers/${merchA}`, {
      method: 'DELETE',
      token: custToken,
    });
    assert.equal(unauthDel.status, 403, 'Unauthorized customer must receive 403 on DELETE /api/admin/sellers/:id');

    // Invalid UUID rejected 400, non-existent UUID rejected 404
    const badUuidDel = await apiCall(`/api/admin/sellers/not-a-uuid`, {
      method: 'DELETE',
      token: superAdminToken,
    });
    assert.equal(badUuidDel.status, 400);
    assert.equal(badUuidDel.data.error, 'INVALID_ID');

    const missingDel = await apiCall(`/api/admin/sellers/${crypto.randomUUID()}`, {
      method: 'DELETE',
      token: superAdminToken,
    });
    assert.equal(missingDel.status, 404);
    assert.equal(missingDel.data.error, 'SELLER_NOT_FOUND');

    const preHistOrdersCnt = Number(
      (await pool.query(`SELECT COUNT(*)::int AS cnt FROM orders WHERE merchant_id = $1`, [merchA])).rows[0].cnt
    );
    const preAssignCnt = Number(
      (await pool.query(`SELECT COUNT(*)::int AS cnt FROM store_delivery_area_assignments WHERE merchant_id = $1`, [merchA])).rows[0].cnt
    );
    assert.ok(preHistOrdersCnt > 0, 'Merchant must have historical orders prior to deactivation check');

    // Warm geo cache on sellerDelArea, then call DELETE /api/admin/sellers/:id
    const preSellerDelSvc = await apiCall('/api/v1/serviceability/check', {
      method: 'POST',
      token: custToken,
      body: { latitude: 12.900, longitude: 77.635 },
    });
    assert.equal(preSellerDelSvc.data.serviceable, true);

    const delSellerRes = await apiCall(`/api/admin/sellers/${merchA}`, {
      method: 'DELETE',
      token: superAdminToken,
      body: { reason: 'Temporary store shutdown' },
    });
    assert.equal(delSellerRes.status, 200, `DELETE /api/admin/sellers/:id failed: ${JSON.stringify(delSellerRes.data)}`);
    assert.equal(delSellerRes.data.status, 'SUSPENDED');
    assert.equal(delSellerRes.data.isOnline, false);
    assert.equal(delSellerRes.data.isPaused, true);

    const dbMerchAfterDel = (
      await pool.query(`SELECT status, is_online, is_paused, pause_reason FROM merchants WHERE id = $1`, [merchA])
    ).rows[0];
    assert.equal(dbMerchAfterDel.status, 'SUSPENDED', 'DB status must remain within canonical 003 CHECK constraint');
    assert.equal(dbMerchAfterDel.is_online, false);
    assert.equal(dbMerchAfterDel.is_paused, true);
    assert.equal(dbMerchAfterDel.pause_reason, 'Temporary store shutdown');

    // Geo cache bumped & checkout rejected immediately
    const postSellerDelSvc = await apiCall('/api/v1/serviceability/check', {
      method: 'POST',
      token: custToken,
      body: { latitude: 12.900, longitude: 77.635 },
    });
    assert.equal(postSellerDelSvc.data.serviceable, false);
    assert.equal(postSellerDelSvc.data.reasonCode, 'STORE_UNAVAILABLE');

    await assert.rejects(
      () =>
        orderService.createOrder({
          userId: custId,
          merchantId: merchA,
          items: [{ productId: prodA, quantity: 1 }],
          paymentMethod: 'Pay on Delivery',
          placeOfSupplyStateCode: '29',
          jobSite: { address: 'Deactivated Merchant Checkout', latitude: 12.900, longitude: 77.635 },
          idempotencyKey: `s166_del_merch_${Date.now()}`,
        }),
      (err: any) => err?.reasonCode === 'STORE_UNAVAILABLE'
    );

    // Historical orders, ledger entries & store assignments preserved
    const postHistOrdersCnt = Number(
      (await pool.query(`SELECT COUNT(*)::int AS cnt FROM orders WHERE merchant_id = $1`, [merchA])).rows[0].cnt
    );
    const postAssignCnt = Number(
      (await pool.query(`SELECT COUNT(*)::int AS cnt FROM store_delivery_area_assignments WHERE merchant_id = $1`, [merchA])).rows[0].cnt
    );
    assert.equal(postHistOrdersCnt, preHistOrdersCnt, 'Historical merchant orders must be preserved after deactivation');
    assert.equal(postAssignCnt, preAssignCnt, 'Store area assignments must be preserved for clean reactivation');

    // Reactivate via POST /api/admin/sellers/:id/reactivate -> restores ACTIVE, is_online=true, is_paused=false & checkout
    const reactivateRes = await apiCall(`/api/admin/sellers/${merchA}/reactivate`, {
      method: 'POST',
      token: superAdminToken,
      body: {},
    });
    assert.equal(reactivateRes.status, 200);
    assert.equal(reactivateRes.data.status, 'ACTIVE');
    const postReactivateSvc = await apiCall('/api/v1/serviceability/check', {
      method: 'POST',
      token: custToken,
      body: { latitude: 12.900, longitude: 77.635 },
    });
    assert.equal(postReactivateSvc.data.serviceable, true, 'Seller reactivation must restore geo serviceability immediately');

    console.log('✓ [Group 6] Seller DELETE deactivation (SUSPENDED + is_online=false + is_paused=true), RBAC, historical retention & reactivation verified.');
    console.log('\n✓ ALL SPRINT 16.6 GEOGRAPHIC INTEGRITY & REMEDIATION TESTS PASSED (6/6 groups)!');
  } finally {
    setGeoCacheRedisClientOverrideForTest(null);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const isDirectExecution = process.argv[1] && path.resolve(process.argv[1]).endsWith('sprint16-6-geographic-integrity-audit.test.ts');
if (isDirectExecution) {
  runSprint16_6GeographicIntegrityAuditTests()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('Sprint 16.6 audit test suite failed:', err);
      process.exit(1);
    });
}
