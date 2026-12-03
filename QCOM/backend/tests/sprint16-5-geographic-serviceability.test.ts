import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { createApp } from '../src/app.js';
import { getPool, setPool } from '../src/database/connection.js';
import { runMigrations } from '../src/database/migrator.js';
import { runSeeds } from '../seeds/seedData.js';
import { AuthService } from '../src/modules/auth/authService.js';
import { signAccessToken } from '../src/modules/auth/jwt.js';
import { geoAdminService } from '../src/modules/geo/geoAdminService.js';
import { validateAndNormalizeBoundaryGeoJson } from '../src/modules/geo/polygonValidator.js';
import { createTestDatabase } from './helpers/testDb.js';

// Strictly synthetic non-production test coordinates (TEST-BLR test grid, NOT any real operational area)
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

export async function runSprint16_5GeographicServiceabilityTests(): Promise<void> {
  console.log('\n================================================================================');
  console.log('  SPRINT 16.5 — GEOGRAPHIC SERVICEABILITY, GEOFENCING & DELIVERY ZONE SUITE');
  console.log('================================================================================');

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

  let groupCount = 0;

  try {
    // -------------------------------------------------------------------------
    // Setup Personas: SUPER_ADMIN, OPERATIONS, STORE_OWNER, CUSTOMER, RIDER
    // -------------------------------------------------------------------------
    const superAdminAuth = await authService.adminLogin(
      'EMP-001',
      process.env.SEED_ADMIN_PASSWORD || 'QcomSeedAdmin#2026',
      '127.0.0.1',
      'AdminPortal',
      pool
    );
    const superAdminToken = superAdminAuth.accessToken;

    const opsUserId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO users (id, phone, name, is_phone_verified)
       VALUES ($1, '+91-9000016501', 'Test Geo Ops Admin', TRUE)`,
      [opsUserId]
    );
    const opsRoleRes = await pool.query(`SELECT id FROM roles WHERE code = 'OPERATIONS' LIMIT 1`);
    assert.ok(opsRoleRes.rows.length > 0, 'OPERATIONS role must be seeded');
    await pool.query(
      `INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      [opsUserId, opsRoleRes.rows[0].id]
    );
    const opsSess = await pool.query(
      `INSERT INTO auth_sessions (user_id, token_version, status, expires_at)
       VALUES ($1, 1, 'ACTIVE', NOW() + INTERVAL '2 hours') RETURNING id`,
      [opsUserId]
    );
    const opsToken = signAccessToken({
      sub: opsUserId,
      session_id: opsSess.rows[0].id,
      token_version: 1,
      roles: ['OPERATIONS'],
    });

    const custAOtp = await authService.requestOtp('+91-9876543210', 'LOGIN', '127.0.0.1', pool);
    const custAAuth = await authService.verifyOtp(
      '+91-9876543210',
      custAOtp.debugOtp!,
      'LOGIN',
      '127.0.0.1',
      'CustomerApp',
      'Geo Cust A',
      pool
    );
    const custAToken = custAAuth.accessToken;
    const custAId = custAAuth.user.id;

    const custBOtp = await authService.requestOtp('+91-9988771650', 'LOGIN', '127.0.0.1', pool);
    const custBAuth = await authService.verifyOtp(
      '+91-9988771650',
      custBOtp.debugOtp!,
      'LOGIN',
      '127.0.0.1',
      'CustomerApp',
      'Geo Cust B',
      pool
    );
    const custBToken = custBAuth.accessToken;

    const riderOtp = await authService.requestOtp('+91-9740011111', 'LOGIN', '127.0.0.1', pool);
    const riderAuth = await authService.verifyOtp(
      '+91-9740011111',
      riderOtp.debugOtp!,
      'LOGIN',
      '127.0.0.1',
      'DeliveryApp',
      'Geo Rider',
      pool
    );
    const riderToken = riderAuth.accessToken;

    // Seed two merchants + products + inventory at synthetic coordinates (77.600, 12.900)
    const merchARow = (
      await pool.query(`SELECT id FROM merchants WHERE merchant_code = 'MERCH-BLR-01' LIMIT 1`)
    ).rows[0];
    const merchantAId = merchARow.id as string;

    const storeARow = (
      await pool.query(`SELECT id FROM merchant_stores WHERE merchant_id = $1 LIMIT 1`, [merchantAId])
    ).rows[0];
    const storeAId = storeARow.id as string;

    const merchBRes = await pool.query(`SELECT id FROM merchants WHERE merchant_code = 'MERCH-BLR-02' LIMIT 1`);
    let merchantBId: string;
    if (merchBRes.rows.length > 0) {
      merchantBId = merchBRes.rows[0].id;
    } else {
      merchantBId = crypto.randomUUID();
      await pool.query(
        `INSERT INTO merchants (
           id, merchant_code, name, business_name, constitution_type, pan_number, pan_status,
           locality, address, latitude, longitude, phone, gstin, state_code, service_radius_meters, status, is_online
         ) VALUES (
           $1, 'MERCH-BLR-02', 'TEST Merchant B Hub', 'TEST Merchant B Hub Pvt Ltd', 'COMPANY', 'ABCDE1234F', 'VALID_PAN',
           'TEST Grid East', 'TEST Hub B Road', 12.9040, 77.6040, '+91-9845099999', '29ABCDE1234F2Z5', '29', 10000, 'ACTIVE', TRUE
         )`,
        [merchantBId]
      );
    }

    // Place Merchant A right at test centroid (12.9000, 77.6000) and Merchant B slightly farther (12.9040, 77.6040)
    await pool.query(
      `UPDATE merchants SET latitude = 12.9000, longitude = 77.6000, status = 'ACTIVE', is_online = TRUE, is_paused = FALSE WHERE id = $1`,
      [merchantAId]
    );
    await pool.query(
      `UPDATE merchants SET latitude = 12.9040, longitude = 77.6040, status = 'ACTIVE', is_online = TRUE, is_paused = FALSE WHERE id = $1`,
      [merchantBId]
    );

    const storeBExisting = await pool.query(`SELECT id FROM merchant_stores WHERE merchant_id = $1 LIMIT 1`, [merchantBId]);
    let storeBId: string;
    if (storeBExisting.rows.length > 0) {
      storeBId = storeBExisting.rows[0].id;
    } else {
      storeBId = crypto.randomUUID();
      await pool.query(
        `INSERT INTO merchant_stores (
           id, merchant_id, store_code, store_name, is_primary
         ) VALUES (
           $1, $2, 'TEST-STR-B', 'TEST Hub B Store', TRUE
         )`,
        [storeBId, merchantBId]
      );
    }

    // Ensure at least two products exist with known inventory on Merchant A & B
    const prodList = (
      await pool.query(
        `SELECT p.id, si.selling_price FROM products p
         JOIN store_inventory si ON si.product_id = p.id
         WHERE si.merchant_id = $1 AND si.is_available = TRUE
         ORDER BY p.name ASC LIMIT 2`,
        [merchantAId]
      )
    ).rows;
    assert.ok(prodList.length >= 1, 'Seed products required');
    const prod1Id = prodList[0].id as string;

    // Second product stocked ONLY in Merchant B (0 stock in Merchant A) to test non-closest store fallback
    const prod2Id = crypto.randomUUID();
    await pool.query(
      `INSERT INTO products (id, sku, name, category, subcategory, hsn_code, gst_rate_percent, is_active)
       VALUES ($1, 'TEST-GEO-SKU-B', 'TEST Geo Exclusive Item', 'Cement & Concrete', 'Cement', '2523', 18.00, TRUE)`,
      [prod2Id]
    );
    await pool.query(
      `INSERT INTO store_inventory (id, merchant_id, product_id, selling_price, original_mrp, stock_count, reserved_count, bin_location, is_available)
       VALUES
         ($1, $2, $3, 400.00, 450.00, 0, 0, 'BIN-A0', TRUE),
         ($4, $5, $3, 400.00, 450.00, 50, 0, 'BIN-B50', TRUE)`,
      [crypto.randomUUID(), merchantAId, prod2Id, crypto.randomUUID(), merchantBId]
    );
    // Give Merchant B stock of prod1Id too
    const invB1 = await pool.query(`SELECT id FROM store_inventory WHERE merchant_id = $1 AND product_id = $2`, [merchantBId, prod1Id]);
    if (invB1.rows.length === 0) {
      await pool.query(
        `INSERT INTO store_inventory (id, merchant_id, product_id, selling_price, original_mrp, stock_count, reserved_count, bin_location, is_available)
         VALUES ($1, $2, $3, $4, $5, 100, 0, 'BIN-B1', TRUE)`,
        [crypto.randomUUID(), merchantBId, prod1Id, Number(prodList[0].selling_price), Number(prodList[0].selling_price) + 50]
      );
    }

    // Create a store owner account tied strictly to Merchant B via user_roles + store_staff for IDOR & RBAC tests
    const storeOwnerUserId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO users (id, phone, name, is_phone_verified) VALUES ($1, '+91-9000016599', 'Test Store B Owner', TRUE)`,
      [storeOwnerUserId]
    );
    const storeRoleRes = await pool.query(`SELECT id FROM roles WHERE code = 'STORE_OWNER' LIMIT 1`);
    assert.ok(storeRoleRes.rows.length > 0, 'STORE_OWNER role must be seeded');
    await pool.query(
      `INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      [storeOwnerUserId, storeRoleRes.rows[0].id]
    );
    await pool.query(
      `INSERT INTO store_staff (merchant_id, user_id, name, phone, role, is_active)
       VALUES ($1, $2, 'Test Store B Owner', '+91-9000016599', 'STORE_OWNER', TRUE)`,
      [merchantBId, storeOwnerUserId]
    );
    const storeSess = await pool.query(
      `INSERT INTO auth_sessions (user_id, token_version, status, expires_at)
       VALUES ($1, 1, 'ACTIVE', NOW() + INTERVAL '2 hours') RETURNING id`,
      [storeOwnerUserId]
    );
    const storeBOwnerToken = signAccessToken({
      sub: storeOwnerUserId,
      session_id: storeSess.rows[0].id,
      token_version: 1,
      roles: ['STORE_OWNER'],
    });

    // Verify clean default seeds contain ZERO operational polygons or cities
    const seededCityCount = await pool.query(`SELECT COUNT(*)::int AS cnt FROM cities`);
    assert.equal(seededCityCount.rows[0].cnt, 0, 'Production seed must NOT activate or invent real Bengaluru polygons');

    // =========================================================================
    // GROUP A: COORDINATE VALIDATION, POLYGON VALIDATION & GEOJSON CONTRACT
    // =========================================================================
    for (const badCoord of [
      { latitude: 91, longitude: 77.6 },
      { latitude: -91, longitude: 77.6 },
      { latitude: 12.9, longitude: 181 },
      { latitude: '12.9', longitude: 77.6 },
      { latitude: null, longitude: 77.6 },
      {},
    ]) {
      const badRes = await apiCall('/api/v1/serviceability/check', {
        method: 'POST',
        body: badCoord,
      });
      assert.equal(badRes.status, 400, `Bad coordinate ${JSON.stringify(badCoord)} must fail with 400`);
      assert.equal(badRes.data.error, 'INVALID_LOCATION');
    }

    // Verify invalid geometries fail deterministically
    assert.throws(
      () => validateAndNormalizeBoundaryGeoJson({ type: 'Point', coordinates: [77.6, 12.9] }),
      (err: any) => err?.code === 'UNSUPPORTED_GEOMETRY_TYPE'
    );
    assert.throws(
      () =>
        validateAndNormalizeBoundaryGeoJson({
          type: 'Polygon',
          coordinates: [[[77.5, 12.8], [77.6, 12.8], [77.6, 12.9], [77.5, 12.9]]], // unclosed ring
        }),
      (err: any) => err?.code === 'INVALID_GEOJSON' && /closed/i.test(err.message)
    );
    assert.throws(
      () =>
        validateAndNormalizeBoundaryGeoJson({
          type: 'Polygon',
          // Asymmetric self-intersecting bowtie (non-zero net area)
          coordinates: [[[77.5, 12.8], [77.63, 12.9], [77.5, 12.9], [77.58, 12.8], [77.5, 12.8]]],
        }),
      (err: any) => err?.code === 'SELF_INTERSECTING_POLYGON'
    );
    assert.throws(
      () =>
        validateAndNormalizeBoundaryGeoJson({
          type: 'Polygon',
          coordinates: [[[77.5, 12.8], [77.6, 12.8], [77.6, 12.8], [77.6, 12.9], [77.5, 12.8]]],
        }),
      (err: any) => err?.code === 'INVALID_GEOJSON' && /duplicate consecutive vertex/i.test(err.message)
    );

    groupCount++;
    console.log(`✓ [Group ${groupCount}] Coordinate validation & server-side polygon validation (unclosed, bowtie, duplicate vertex, type) passed.`);

    // =========================================================================
    // GROUP B: RBAC, PAYLOAD LIMITS, HIERARCHY & ADJACENT / OVERLAP POLICY
    // =========================================================================
    // Unauthorized actors rejected on /admin/geo
    const custCityTry = await apiCall('/api/v1/admin/geo/cities', {
      method: 'POST',
      token: custAToken,
      body: { code: 'TEST-BLR', name: 'Test Bengaluru', state: 'Karnataka', stateCode: '29' },
    });
    assert.equal(custCityTry.status, 403);

    const riderCityTry = await apiCall('/api/v1/admin/geo/cities', {
      method: 'POST',
      token: riderToken,
      body: { code: 'TEST-BLR', name: 'Test Bengaluru', state: 'Karnataka', stateCode: '29' },
    });
    assert.equal(riderCityTry.status, 403);

    // OPERATIONS admin cannot create cities (strictly SUPER_ADMIN)
    const opsCityTry = await apiCall('/api/v1/admin/geo/cities', {
      method: 'POST',
      token: opsToken,
      body: { code: 'TEST-BLR', name: 'Test Bengaluru', state: 'Karnataka', stateCode: '29' },
    });
    assert.equal(opsCityTry.status, 403, 'OPERATIONS must not be allowed to create cities');

    // SUPER_ADMIN creates synthetic test city TEST-BLR (initially DRAFT)
    const cityCreateRes = await apiCall('/api/v1/admin/geo/cities', {
      method: 'POST',
      token: superAdminToken,
      body: {
        code: 'TEST-BLR',
        name: 'TEST Bengaluru Grid',
        state: 'Karnataka',
        stateCode: '29',
        status: 'DRAFT',
      },
    });
    assert.equal(cityCreateRes.status, 201);
    const cityId = cityCreateRes.data.city.id as string;

    // Secondary city TEST-HYD for cross-city isolation testing
    const hydRes = await apiCall('/api/v1/admin/geo/cities', {
      method: 'POST',
      token: superAdminToken,
      body: { code: 'TEST-HYD', name: 'TEST Hyderabad Grid', state: 'Telangana', stateCode: '36', status: 'ACTIVE' },
    });
    assert.equal(hydRes.status, 201);
    const hydCityId = hydRes.data.city.id as string;

    // City-scoped ops token referencing only hydCityId cannot access TEST-BLR
    const scopedOpsToken = signAccessToken({
      sub: opsUserId,
      session_id: opsSess.rows[0].id,
      token_version: 1,
      roles: ['OPERATIONS'],
      allowed_city_ids: [hydCityId],
    });
    const crossCityRead = await apiCall(`/api/v1/admin/geo/cities/${cityId}`, {
      token: scopedOpsToken,
    });
    assert.equal(crossCityRead.status, 403);
    assert.equal(crossCityRead.data.error, 'FORBIDDEN_CITY_ACCESS');

    // OPERATIONS creates Zone TEST-ZONE-SOUTH in TEST-BLR (DRAFT initially)
    const zoneCreateRes = await apiCall('/api/v1/admin/geo/zones', {
      method: 'POST',
      token: opsToken,
      body: {
        cityId,
        code: 'TEST-ZONE-SOUTH',
        name: 'TEST South Synthetic Zone',
        status: 'DRAFT',
      },
    });
    assert.equal(zoneCreateRes.status, 201);
    const zoneId = zoneCreateRes.data.zone.id as string;

    // Oversized GeoJSON payload (> 512KB) rejected with HTTP 413
    const hugeCoords = Array.from({ length: 18000 }, (_, i) => {
      const ang = (i / 18000) * Math.PI * 2;
      return [77.6 + 0.01 * Math.cos(ang), 12.9 + 0.01 * Math.sin(ang)];
    });
    hugeCoords.push(hugeCoords[0]);
    const oversizedRes = await apiCall('/api/v1/admin/geo/boundaries/validate', {
      method: 'POST',
      token: opsToken,
      body: { boundary: { type: 'Polygon', coordinates: [hugeCoords] } },
    });
    assert.equal(oversizedRes.status, 413);
    assert.equal(oversizedRes.data.error, 'PAYLOAD_TOO_LARGE');

    // Polygon with an interior hole: outer square [77.595..77.605, 12.895..12.905], hole [77.598..77.599, 12.898..12.899]
    const polygonWithHole = {
      type: 'Polygon',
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

    const area1Create = await apiCall('/api/v1/admin/geo/delivery-areas', {
      method: 'POST',
      token: opsToken,
      body: {
        cityId,
        zoneId,
        code: 'TEST-AREA-WEST',
        name: 'TEST Area West Synthetic',
        status: 'ACTIVE',
        priority: 10,
        boundary: polygonWithHole,
      },
    });
    assert.equal(area1Create.status, 201);
    const area1Id = area1Create.data.deliveryArea.id as string;
    const area1BoundaryV1Id = area1Create.data.boundaryVersion.id as string;

    // Assign Merchant A (priority 1, closer) and Merchant B (priority 2, farther) to TEST-AREA-WEST
    const assignARes = await apiCall(`/api/v1/admin/geo/delivery-areas/${area1Id}/stores`, {
      method: 'POST',
      token: opsToken,
      body: { merchantId: merchantAId, priorityRank: 1, maxDeliveryDistanceMeters: 5000 },
    });
    assert.equal(assignARes.status, 201);

    const assignBRes = await apiCall(`/api/v1/admin/geo/delivery-areas/${area1Id}/stores`, {
      method: 'POST',
      token: opsToken,
      body: { merchantId: merchantBId, priorityRank: 2, maxDeliveryDistanceMeters: 10000 },
    });
    assert.equal(assignBRes.status, 201);

    // Adjacent area TEST-AREA-EAST sharing exact edge lng=77.605 must be ALLOWED (ST_Touches)
    const adjacentEastRes = await apiCall('/api/v1/admin/geo/delivery-areas', {
      method: 'POST',
      token: opsToken,
      body: {
        cityId,
        zoneId,
        code: 'TEST-AREA-EAST',
        name: 'TEST Area East Adjacent',
        status: 'ACTIVE',
        priority: 20,
        boundary: makeSquarePolygon(77.605, 12.895, 77.615, 12.905),
      },
    });
    assert.equal(adjacentEastRes.status, 201, 'Adjacent edge-sharing area must be permitted');
    const areaEastId = adjacentEastRes.data.deliveryArea.id as string;

    // Store B also serves TEST-AREA-EAST (1 store -> multiple areas)
    const assignBEastRes = await apiCall(`/api/v1/admin/geo/delivery-areas/${areaEastId}/stores`, {
      method: 'POST',
      token: opsToken,
      body: { merchantId: merchantBId, priorityRank: 1 },
    });
    assert.equal(assignBEastRes.status, 201);

    // Accidental overlapping active area without allowOverlap=true must be rejected (409 OVERLAPPING_DELIVERY_AREA)
    const accidentalOverlapRes = await apiCall('/api/v1/admin/geo/delivery-areas', {
      method: 'POST',
      token: opsToken,
      body: {
        cityId,
        zoneId,
        code: 'TEST-AREA-OVERLAP-BAD',
        name: 'TEST Overlap Rejected',
        status: 'ACTIVE',
        allowOverlap: false,
        boundary: makeSquarePolygon(77.601, 12.897, 77.608, 12.903),
      },
    });
    assert.equal(accidentalOverlapRes.status, 409);
    assert.equal(accidentalOverlapRes.data.error, 'OVERLAPPING_DELIVERY_AREA');

    // Intentional MultiPolygon overlay with allowOverlap=true & higher precedence priority=5 allowed
    const multiPolygonOverlay = {
      type: 'MultiPolygon',
      coordinates: [
        makeSquarePolygon(77.596, 12.906, 77.599, 12.909).coordinates,
        makeSquarePolygon(77.616, 12.896, 77.620, 12.900).coordinates,
      ],
    };
    const multiPolyAreaRes = await apiCall('/api/v1/admin/geo/delivery-areas', {
      method: 'POST',
      token: opsToken,
      body: {
        cityId,
        zoneId,
        code: 'TEST-AREA-MULTI',
        name: 'TEST MultiPolygon Islands',
        status: 'ACTIVE',
        allowOverlap: true,
        priority: 5,
        boundary: multiPolygonOverlay,
      },
    });
    assert.equal(multiPolyAreaRes.status, 201);
    const areaMultiId = multiPolyAreaRes.data.deliveryArea.id as string;
    await apiCall(`/api/v1/admin/geo/delivery-areas/${areaMultiId}/stores`, {
      method: 'POST',
      token: opsToken,
      body: { merchantId: merchantBId, priorityRank: 1 },
    });

    // Store Owner RBAC & IDOR scoping checks:
    // Merchant B IS assigned to TEST-AREA-WEST & TEST-AREA-EAST & TEST-AREA-MULTI, NOT to a newly created unassigned area
    const unassignedAreaRes = await apiCall('/api/v1/admin/geo/delivery-areas', {
      method: 'POST',
      token: opsToken,
      body: {
        cityId,
        zoneId,
        code: 'TEST-AREA-UNASSIGNED',
        name: 'TEST Unassigned Area',
        status: 'DRAFT',
        boundary: makeSquarePolygon(77.630, 12.910, 77.635, 12.915),
      },
    });
    assert.equal(unassignedAreaRes.status, 201);
    const unassignedAreaId = unassignedAreaRes.data.deliveryArea.id as string;

    const storeOwnerAssignedList = await apiCall('/api/v1/admin/geo/delivery-areas', { token: storeBOwnerToken });
    assert.equal(storeOwnerAssignedList.status, 200);
    assert.ok(
      !storeOwnerAssignedList.data.deliveryAreas.some((da: any) => da.id === unassignedAreaId),
      'Store Owner listing must exclude unassigned areas'
    );

    const storeOwnerIdorTry = await apiCall(`/api/v1/admin/geo/delivery-areas/${unassignedAreaId}`, {
      token: storeBOwnerToken,
    });
    assert.equal(storeOwnerIdorTry.status, 403, 'Store Owner accessing unassigned area must get 403');

    const storeOwnerMutationTry = await apiCall(`/api/v1/admin/geo/delivery-areas/${area1Id}/status`, {
      method: 'POST',
      token: storeBOwnerToken,
      body: { status: 'SUSPENDED' },
    });
    assert.equal(storeOwnerMutationTry.status, 403, 'Store Owner cannot suspend delivery area');

    groupCount++;
    console.log(`✓ [Group ${groupCount}] Hierarchy creation, RBAC, IDOR, cross-city isolation, 413 payload guard, adjacent vs overlap & MultiPolygon passed.`);

    // =========================================================================
    // GROUP C: HIERARCHICAL SERVICEABILITY STATES & POLYGON INCLUSION RULES
    // =========================================================================
    // 1. City is DRAFT -> CITY_NOT_ACTIVE
    const cityDraftCheck = await apiCall('/api/v1/serviceability/check', {
      method: 'POST',
      body: {
        latitude: 12.900,
        longitude: 77.600,
        // Adversarial client-supplied spoofing must be ignored
        cityId: hydCityId,
        deliveryAreaId: areaEastId,
        storeId: storeBId,
      },
    });
    assert.equal(cityDraftCheck.status, 200);
    assert.equal(cityDraftCheck.data.serviceable, false);
    assert.equal(cityDraftCheck.data.reasonCode, 'CITY_NOT_ACTIVE');

    // Activate City (SUPER_ADMIN), keep Zone DRAFT -> ZONE_INACTIVE
    const cityActRes = await apiCall(`/api/v1/admin/geo/cities/${cityId}/status`, {
      method: 'POST',
      token: superAdminToken,
      body: { status: 'ACTIVE', reason: 'Test activation' },
    });
    assert.equal(cityActRes.status, 200);

    const zoneDraftCheck = await apiCall('/api/v1/serviceability/check', {
      method: 'POST',
      body: { latitude: 12.900, longitude: 77.600 },
    });
    assert.equal(zoneDraftCheck.data.serviceable, false);
    assert.equal(zoneDraftCheck.data.reasonCode, 'ZONE_INACTIVE');

    // Activate Zone -> Now inside TEST-AREA-WEST is SERVICEABLE!
    const zoneActRes = await apiCall(`/api/v1/admin/geo/zones/${zoneId}/status`, {
      method: 'POST',
      token: opsToken,
      body: { status: 'ACTIVE', reason: 'Test zone activation' },
    });
    assert.equal(zoneActRes.status, 200);

    // Point inside polygon -> SERVICEABLE, selects closer priority-1 Store A
    const insideCheck = await apiCall('/api/v1/serviceability/check', {
      method: 'POST',
      body: {
        latitude: 12.901,
        longitude: 77.601,
        cityId: hydCityId, // ignored!
      },
    });
    assert.equal(insideCheck.status, 200);
    assert.equal(insideCheck.data.serviceable, true);
    assert.equal(insideCheck.data.reasonCode, 'SERVICEABLE');
    assert.equal(insideCheck.data.deliveryArea.code, 'TEST-AREA-WEST');
    assert.equal(insideCheck.data.selectedStore.merchantId, merchantAId);
    assert.ok(insideCheck.data.candidateStores.length === 2, 'Must list both eligible stores');

    // Point inside interior hole -> OUTSIDE_SERVICE_AREA
    const holeCheck = await apiCall('/api/v1/serviceability/check', {
      method: 'POST',
      body: { latitude: 12.8985, longitude: 77.5985 },
    });
    assert.equal(holeCheck.data.serviceable, false);
    assert.equal(holeCheck.data.reasonCode, 'OUTSIDE_SERVICE_AREA');

    // Point completely outside -> OUTSIDE_SERVICE_AREA
    const outsideCheck = await apiCall('/api/v1/serviceability/check', {
      method: 'POST',
      body: { latitude: 12.950, longitude: 77.700 },
    });
    assert.equal(outsideCheck.data.serviceable, false);
    assert.equal(outsideCheck.data.reasonCode, 'OUTSIDE_SERVICE_AREA');

    // Point exactly on west edge (lng=77.595, lat=12.900) -> inclusive boundary SERVICEABLE
    const edgeCheck = await apiCall('/api/v1/serviceability/check', {
      method: 'POST',
      body: { latitude: 12.900, longitude: 77.595 },
    });
    assert.equal(edgeCheck.data.serviceable, true, 'Exact boundary vertex/edge must be inclusively serviceable');

    // MultiPolygon island 2 -> SERVICEABLE, selects Store B
    const island2Check = await apiCall('/api/v1/serviceability/check', {
      method: 'POST',
      body: { latitude: 12.898, longitude: 77.618 },
    });
    assert.equal(island2Check.data.serviceable, true);
    assert.equal(island2Check.data.deliveryArea.code, 'TEST-AREA-MULTI');
    assert.equal(island2Check.data.selectedStore.merchantId, merchantBId);

    // Deterministic Multi-store Inventory Eligibility:
    // Customer at (12.900, 77.600) is 0m from Store A, ~620m from Store B.
    // Requesting prod2Id (0 stock at Store A, 50 at Store B) MUST pick Store B!
    const stockAwareCheck = await apiCall('/api/v1/serviceability/check', {
      method: 'POST',
      body: {
        latitude: 12.900,
        longitude: 77.600,
        items: [{ productId: prod2Id, quantity: 1 }],
      },
    });
    assert.equal(stockAwareCheck.data.serviceable, true);
    assert.equal(
      stockAwareCheck.data.selectedStore.merchantId,
      merchantBId,
      'Must deterministically pick Store B when closer Store A lacks stock'
    );

    // Non-overlapping operational hours window -> TEMPORARILY_UNAVAILABLE
    await apiCall(`/api/v1/admin/geo/delivery-areas/${areaEastId}`, {
      method: 'PATCH',
      token: opsToken,
      body: { operatingHours: { alwaysOpen: false, start: '03:00', end: '03:00', timezone: 'Asia/Kolkata' } },
    });
    // Actually 03:00..03:00 only matches minute 03:00; use dynamic non-current minute:
    const closedHoursCheck = await apiCall(`/api/v1/admin/geo/delivery-areas/${areaEastId}`, {
      method: 'PATCH',
      token: opsToken,
      body: {
        operatingHours: (() => {
          const istParts = new Intl.DateTimeFormat('en-GB', {
            timeZone: 'Asia/Kolkata',
            hour: '2-digit',
            minute: '2-digit',
            hour12: false,
          }).formatToParts(new Date(Date.now() - 2 * 60 * 60 * 1000));
          const hh = istParts.find((p) => p.type === 'hour')?.value || '02';
          const mm = istParts.find((p) => p.type === 'minute')?.value || '00';
          return { alwaysOpen: false, start: `${hh}:${mm}`, end: `${hh}:${mm}`, timezone: 'Asia/Kolkata' };
        })(),
      },
    });
    assert.equal(closedHoursCheck.status, 200);
    const closedCheckRes = await apiCall('/api/v1/serviceability/check', {
      method: 'POST',
      body: { latitude: 12.900, longitude: 77.610 },
    });
    assert.equal(closedCheckRes.data.serviceable, false);
    assert.equal(closedCheckRes.data.reasonCode, 'TEMPORARILY_UNAVAILABLE');

    // Restore TEST-AREA-EAST to alwaysOpen
    await apiCall(`/api/v1/admin/geo/delivery-areas/${areaEastId}`, {
      method: 'PATCH',
      token: opsToken,
      body: { operatingHours: { alwaysOpen: true, timezone: 'Asia/Kolkata' } },
    });

    groupCount++;
    console.log(`✓ [Group ${groupCount}] Hierarchy states, hole exclusion, edge inclusion, MultiPolygon, closed-hours & inventory-aware store selection passed.`);

    // =========================================================================
    // GROUP D: MULTI-STAGE REVALIDATION, SAVED ADDRESSES, CART, QUOTE & ORDERS
    // =========================================================================
    // 1. Saved address creation (outside rejected, inside persisted, IDOR blocked)
    const outsideAddrRes = await apiCall('/api/v1/profile/addresses', {
      method: 'POST',
      token: custAToken,
      body: {
        label: 'Outside Spot',
        address: 'Far Out Plot',
        latitude: 12.96,
        longitude: 77.72,
      },
    });
    assert.equal(outsideAddrRes.status, 422);
    assert.equal(outsideAddrRes.data.reasonCode, 'OUTSIDE_SERVICE_AREA');

    const insideAddrRes = await apiCall('/api/v1/profile/addresses', {
      method: 'POST',
      token: custAToken,
      body: {
        label: 'TEST Site West',
        address: 'TEST Plot 12, West Grid',
        latitude: 12.901,
        longitude: 77.601,
        isDefault: true,
      },
    });
    assert.equal(insideAddrRes.status, 201);
    const savedAddrId = insideAddrRes.data.savedAddress.id as string;
    assert.equal(insideAddrRes.data.savedAddress.serviceabilityStatus, 'SERVICEABLE');
    assert.equal(insideAddrRes.data.savedAddress.resolvedDeliveryAreaId, area1Id);

    // IDOR: Customer B cannot select Customer A's address
    const idorSelectRes = await apiCall(`/api/v1/profile/addresses/${savedAddrId}/select`, {
      method: 'POST',
      token: custBToken,
    });
    assert.ok(idorSelectRes.status === 403 || idorSelectRes.status === 404);

    // Customer A selects address successfully
    const selectAddrOk = await apiCall(`/api/v1/profile/addresses/${savedAddrId}/select`, {
      method: 'POST',
      token: custAToken,
    });
    assert.equal(selectAddrOk.status, 200);
    assert.equal(selectAddrOk.data.serviceability.serviceable, true);

    // 2. Cart & Checkout Preparation Revalidation
    const cartOutsideRes = await apiCall('/api/v1/cart/items', {
      method: 'POST',
      token: custAToken,
      body: {
        merchantId: merchantAId,
        productId: prod1Id,
        quantity: 1,
        customerLocation: { latitude: 12.96, longitude: 77.72 },
      },
    });
    assert.equal(cartOutsideRes.status, 422);
    assert.equal(cartOutsideRes.data.error, 'OUTSIDE_SERVICE_AREA');

    const cartInsideRes = await apiCall('/api/v1/cart/items', {
      method: 'POST',
      token: custAToken,
      body: {
        merchantId: merchantAId,
        productId: prod1Id,
        quantity: 1,
        deliveryAddressId: savedAddrId,
      },
    });
    assert.equal(cartInsideRes.status, 200);

    const prepareCheckoutRes = await apiCall('/api/v1/cart/prepare-checkout', {
      method: 'POST',
      token: custAToken,
      body: {
        merchantId: merchantAId,
        deliveryAddressId: savedAddrId,
      },
    });
    assert.equal(prepareCheckoutRes.status, 200);

    // 3. Pricing Quote Revalidation (bad coords rejected instead of silent fallback)
    const badQuoteCoordRes = await apiCall('/api/v1/pricing/quote', {
      method: 'POST',
      token: custAToken,
      body: {
        merchantId: merchantAId,
        items: [{ productId: prod1Id, quantity: 1 }],
        customerLocation: { latitude: 'bad' },
      },
    });
    assert.equal(badQuoteCoordRes.status, 400);
    assert.equal(badQuoteCoordRes.data.error, 'INVALID_LOCATION');

    const quoteRes = await apiCall('/api/v1/pricing/quote', {
      method: 'POST',
      token: custAToken,
      body: {
        items: [{ productId: prod1Id, quantity: 1 }],
        deliveryAddressId: savedAddrId,
        placeOfSupplyStateCode: '29',
      },
    });
    assert.equal(quoteRes.status, 200);
    assert.equal(quoteRes.data.quote.merchantId, merchantAId);
    const quoteId = quoteRes.data.quote.quoteId as string;

    const quoteRowCheck = await pool.query(
      `SELECT resolved_delivery_area_id, resolved_boundary_version_id, serviceability_snapshot
         FROM pricing_calculation_snapshots WHERE id = $1`,
      [quoteId]
    );
    assert.equal(quoteRowCheck.rows[0].resolved_delivery_area_id, area1Id);
    assert.equal(quoteRowCheck.rows[0].resolved_boundary_version_id, area1BoundaryV1Id);

    // 4. Financial & Inventory Zero-Mutation Proof on Failed Serviceability Checkout
    // Create a coupon to verify it is NEVER consumed when order fails serviceability
    const testCouponCode = `GEOTEST${Date.now().toString().slice(-6)}`;
    await pool.query(
      `INSERT INTO coupons (
         code, description, discount_type, discount_value, usage_limit, usage_count, is_active, valid_from, valid_to
       ) VALUES ($1, 'Geo Test Coupon', 'FLAT_AMOUNT', 10.00, 10, 0, TRUE, NOW() - INTERVAL '1 hour', NOW() + INTERVAL '2 hours')`,
      [testCouponCode]
    );

    const invBeforeFail = await pool.query(
      `SELECT stock_count, reserved_count FROM store_inventory WHERE merchant_id = $1 AND product_id = $2`,
      [merchantAId, prod1Id]
    );
    const ordersBeforeFail = await pool.query(`SELECT COUNT(*)::int AS cnt FROM orders`);
    const glBeforeFail = await pool.query(`SELECT COUNT(*)::int AS cnt FROM general_ledger_entries`);

    const failedOutsideOrder = await apiCall('/api/v1/orders/create', {
      method: 'POST',
      token: custAToken,
      headers: { 'Idempotency-Key': `geo_fail_out_${Date.now()}` },
      body: {
        merchantId: merchantAId,
        items: [{ productId: prod1Id, quantity: 1 }],
        paymentMethod: 'Pay on Delivery',
        placeOfSupplyStateCode: '29',
        couponCode: testCouponCode,
        deliveryLocation: { address: 'Outside Hole', latitude: 12.8985, longitude: 77.5985 },
      },
    });
    assert.equal(failedOutsideOrder.status, 422);
    assert.equal(failedOutsideOrder.data.error, 'OUTSIDE_SERVICE_AREA');

    const invAfterFail = await pool.query(
      `SELECT stock_count, reserved_count FROM store_inventory WHERE merchant_id = $1 AND product_id = $2`,
      [merchantAId, prod1Id]
    );
    const ordersAfterFail = await pool.query(`SELECT COUNT(*)::int AS cnt FROM orders`);
    const glAfterFail = await pool.query(`SELECT COUNT(*)::int AS cnt FROM general_ledger_entries`);
    const couponAfterFail = await pool.query(`SELECT usage_count FROM coupons WHERE code = $1`, [testCouponCode]);

    assert.equal(invAfterFail.rows[0].stock_count, invBeforeFail.rows[0].stock_count, 'Failed geo must not decrement stock');
    assert.equal(invAfterFail.rows[0].reserved_count, invBeforeFail.rows[0].reserved_count, 'Failed geo must not reserve stock');
    assert.equal(ordersAfterFail.rows[0].cnt, ordersBeforeFail.rows[0].cnt, 'Failed geo must not create order');
    assert.equal(glAfterFail.rows[0].cnt, glBeforeFail.rows[0].cnt, 'Failed geo must not write GL entries');
    assert.equal(Number(couponAfterFail.rows[0].usage_count), 0, 'Failed geo must not consume coupons');

    // 5. Successful Serviceable Checkout using Quote + SavedAddress + Duplicate Idempotency
    const idemOrderKey = `geo_ok_ord_${Date.now()}`;
    const orderCreateRes1 = await apiCall('/api/v1/orders/create', {
      method: 'POST',
      token: custAToken,
      headers: { 'Idempotency-Key': idemOrderKey },
      body: {
        quoteId,
        items: [{ productId: prod1Id, quantity: 1 }],
        paymentMethod: 'Pay on Delivery',
        placeOfSupplyStateCode: '29',
        deliveryAddressId: savedAddrId,
      },
    });
    assert.equal(orderCreateRes1.status, 200);
    const order1Id = orderCreateRes1.data.order.id as string;
    assert.equal(orderCreateRes1.data.order.resolvedDeliveryAreaId, area1Id);
    assert.equal(orderCreateRes1.data.order.resolvedBoundaryVersionId, area1BoundaryV1Id);

    // Duplicate submission with identical Idempotency-Key returns same order
    const orderCreateResDup = await apiCall('/api/v1/orders/create', {
      method: 'POST',
      token: custAToken,
      headers: { 'Idempotency-Key': idemOrderKey },
      body: {
        quoteId,
        items: [{ productId: prod1Id, quantity: 1 }],
        paymentMethod: 'Pay on Delivery',
        placeOfSupplyStateCode: '29',
        deliveryAddressId: savedAddrId,
      },
    });
    assert.equal(orderCreateResDup.status, 200);
    assert.equal(orderCreateResDup.data.order.id, order1Id);

    groupCount++;
    console.log(`✓ [Group ${groupCount}] Saved address, cart, quote, zero-mutation failure check & serviceable order creation passed.`);

    // =========================================================================
    // GROUP E: ANTI-TOCTOU BOUNDARY DRIFT, SUSPENSION, OPTIMISTIC LOCK & IMMUTABILITY
    // =========================================================================
    // Quote v2 created while point (12.901, 77.601) is in boundary v1
    const preChangeQuote = await apiCall('/api/v1/pricing/quote', {
      method: 'POST',
      token: custAToken,
      body: {
        items: [{ productId: prod1Id, quantity: 1 }],
        deliveryAddressId: savedAddrId,
        placeOfSupplyStateCode: '29',
      },
    });
    assert.equal(preChangeQuote.status, 200);
    const driftQuoteId = preChangeQuote.data.quote.quoteId as string;

    // Publish boundary version 2 (keeps 12.901, 77.601 inside, but boundary_version_id changes!)
    const boundaryV2Res = await apiCall(`/api/v1/admin/geo/delivery-areas/${area1Id}/boundary`, {
      method: 'POST',
      token: opsToken,
      body: {
        reason: 'Adjust west perimeter v2',
        boundary: makeSquarePolygon(77.594, 12.894, 77.605, 12.905),
      },
    });
    assert.equal(boundaryV2Res.status, 200);
    const area1BoundaryV2Id = boundaryV2Res.data.boundaryVersion.id as string;
    assert.notEqual(area1BoundaryV2Id, area1BoundaryV1Id);

    // Order using pre-change quote must fail with 409 SERVICEABILITY_CHANGED_REQUOTE_REQUIRED
    const driftOrderTry = await apiCall('/api/v1/orders/create', {
      method: 'POST',
      token: custAToken,
      body: {
        quoteId: driftQuoteId,
        items: [{ productId: prod1Id, quantity: 1 }],
        paymentMethod: 'Pay on Delivery',
        placeOfSupplyStateCode: '29',
        deliveryAddressId: savedAddrId,
      },
    });
    assert.equal(driftOrderTry.status, 409);
    assert.equal(driftOrderTry.data.error, 'SERVICEABILITY_CHANGED_REQUOTE_REQUIRED');

    // Now publish boundary v3 shrinking area to [77.594..77.596, 12.894..12.896] so customer's savedAddr (12.901, 77.601) is OUTSIDE
    const boundaryV3Res = await apiCall(`/api/v1/admin/geo/delivery-areas/${area1Id}/boundary`, {
      method: 'POST',
      token: opsToken,
      body: {
        reason: 'Shrink boundary v3',
        boundary: makeSquarePolygon(77.594, 12.894, 77.596, 12.896),
      },
    });
    assert.equal(boundaryV3Res.status, 200);

    // Saved address selection and order creation now fail cleanly
    const shrunkSelectTry = await apiCall(`/api/v1/profile/addresses/${savedAddrId}/select`, {
      method: 'POST',
      token: custAToken,
    });
    assert.equal(shrunkSelectTry.status, 422);
    assert.equal(shrunkSelectTry.data.reasonCode, 'OUTSIDE_SERVICE_AREA');

    // Suspend delivery area and verify existing Order #1 STILL preserves v1 historical snapshot untouched!
    await apiCall(`/api/v1/admin/geo/delivery-areas/${area1Id}/status`, {
      method: 'POST',
      token: opsToken,
      body: { status: 'SUSPENDED', reason: 'Simulated storm suspension' },
    });

    const suspendedOrderCheck = await apiCall('/api/v1/orders/create', {
      method: 'POST',
      token: custAToken,
      body: {
        merchantId: merchantAId,
        items: [{ productId: prod1Id, quantity: 1 }],
        paymentMethod: 'Pay on Delivery',
        placeOfSupplyStateCode: '29',
        deliveryLocation: { address: 'Inside Suspended V3', latitude: 12.895, longitude: 77.595 },
      },
    });
    assert.equal(suspendedOrderCheck.status, 422);
    assert.equal(suspendedOrderCheck.data.error, 'DELIVERY_AREA_INACTIVE');

    // Verify historical Order #1 still points to boundary v1 despite v2/v3 publications & area suspension
    const order1Row = (
      await pool.query(
        `SELECT resolved_delivery_area_id, resolved_boundary_version_id, serviceability_snapshot
           FROM orders WHERE id = $1`,
        [order1Id]
      )
    ).rows[0];
    assert.equal(order1Row.resolved_delivery_area_id, area1Id);
    assert.equal(order1Row.resolved_boundary_version_id, area1BoundaryV1Id, 'Historical order must retain original boundary v1');

    // Optimistic concurrency conflict (stale expectedVersion -> 409 VERSION_CONFLICT)
    const detailsRes = await apiCall(`/api/v1/admin/geo/delivery-areas/${area1Id}`, { token: opsToken });
    const currentVer = Number(detailsRes.data.deliveryArea.version);
    const conflictPatch = await apiCall(`/api/v1/admin/geo/delivery-areas/${area1Id}`, {
      method: 'PATCH',
      token: opsToken,
      body: { name: 'Stale Version Write', expectedVersion: currentVer - 1 },
    });
    assert.equal(conflictPatch.status, 409);
    assert.equal(conflictPatch.data.error, 'VERSION_CONFLICT');

    // Reactivate & restore TEST-AREA-WEST boundary, set maxConcurrentOrders = 1 to verify capacity exhaustion
    await apiCall(`/api/v1/admin/geo/delivery-areas/${area1Id}/boundary`, {
      method: 'POST',
      token: opsToken,
      body: { reason: 'Restore polygon for capacity check', boundary: makeSquarePolygon(77.595, 12.895, 77.605, 12.905) },
    });
    await apiCall(`/api/v1/admin/geo/delivery-areas/${area1Id}`, {
      method: 'PATCH',
      token: opsToken,
      body: { maxConcurrentOrders: 1 },
    });
    await apiCall(`/api/v1/admin/geo/delivery-areas/${area1Id}/status`, {
      method: 'POST',
      token: opsToken,
      body: { status: 'ACTIVE', reason: 'Reactivate' },
    });

    // Order #1 is already active ('placed') in area1Id, so area maxConcurrentOrders=1 is already full!
    const capacityCheck = await apiCall('/api/v1/serviceability/check', {
      method: 'POST',
      body: { latitude: 12.901, longitude: 77.601 },
    });
    assert.equal(capacityCheck.data.serviceable, false);
    assert.equal(capacityCheck.data.reasonCode, 'DELIVERY_CAPACITY_EXHAUSTED');

    // Stats, preview & audit history checks
    const statsRes = await apiCall(`/api/v1/admin/geo/stats?cityId=${cityId}`, { token: opsToken });
    assert.equal(statsRes.status, 200);
    assert.ok(Array.isArray(statsRes.data.stats) && statsRes.data.stats.length >= 3);

    const previewRes = await apiCall('/api/v1/admin/geo/preview', {
      method: 'POST',
      token: opsToken,
      body: { latitude: 12.901, longitude: 77.601 },
    });
    assert.equal(previewRes.status, 200);
    assert.equal(previewRes.data.preview.deliveryArea.code, 'TEST-AREA-WEST');

    const auditCount = await pool.query(`SELECT COUNT(*)::int AS cnt FROM geographic_audit_events`);
    assert.ok(auditCount.rows[0].cnt >= 8, 'All geographic mutations must be durably audited');

    groupCount++;
    console.log(`✓ [Group ${groupCount}] Anti-TOCTOU drift, boundary v1 historical immutability, capacity exhaustion, optimistic lock, stats & audits passed.`);

    // Rate-limiter check on /api/v1/serviceability/check (60/min window -> hitting >60 triggers 429)
    // Lift maxConcurrentOrders first, then send burst
    let saw429 = false;
    for (let i = 0; i < 65; i++) {
      const r = await apiCall('/api/v1/serviceability/check', {
        method: 'POST',
        token: custAToken,
        headers: { 'x-test-rate-limit': '1' },
        body: { latitude: 12.950, longitude: 77.700 },
      });
      if (r.status === 429) {
        saw429 = true;
        break;
      }
    }
    assert.equal(saw429, true, 'Serviceability check rate limiter must return HTTP 429 on abuse bursts');

    // Remove store assignment soft-delete check
    const removeAssignRes = await apiCall(`/api/v1/admin/geo/delivery-areas/${areaEastId}/stores/${merchantBId}`, {
      method: 'DELETE',
      token: opsToken,
      body: { reason: 'End test store coverage' },
    });
    assert.equal(removeAssignRes.status, 200);
    assert.equal(removeAssignRes.data.assignment.status, 'INACTIVE');

    const eastNoStoreCheck = await apiCall('/api/v1/serviceability/check', {
      method: 'POST',
      body: { latitude: 12.900, longitude: 77.610 },
    });
    assert.equal(eastNoStoreCheck.data.serviceable, false);
    assert.equal(eastNoStoreCheck.data.reasonCode, 'STORE_UNAVAILABLE');

    groupCount++;
    console.log(`✓ [Group ${groupCount}] Rate-limiting (429) and store assignment deactivation (STORE_UNAVAILABLE) passed.`);

    console.log(`\n✓ ALL SPRINT 16.5 GEOGRAPHIC SERVICEABILITY TESTS PASSED (${groupCount}/${groupCount} groups)!`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await pool.end();
    if (getPool() === pool) {
      setPool(null);
    }
  }
}

if (process.argv[1]?.includes('sprint16-5')) {
  runSprint16_5GeographicServiceabilityTests()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
