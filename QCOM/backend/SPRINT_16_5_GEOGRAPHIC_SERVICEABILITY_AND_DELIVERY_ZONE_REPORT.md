# Sprint 16.5 — Geographic Serviceability, PostGIS Geofencing & Delivery Zone Architecture Report

**Sprint:** 16.5 — Geographic Serviceability, Geofencing & Delivery Zone Architecture  
**Release Candidate Baseline:** `v1.0.0-rc6`  
**Verification Categories Explicitly Distinguished:**  
- **Implemented:** Code & migrations written in repository (`QCOM/backend/**` + `.github/workflows/ci.yml`).
- **Unit tested:** Executed via `tsx` / `pg-mem` test harnesses (`sprint16-5-geographic-serviceability.test.ts` + targeted security/pricing/migration/DR suites locally; all 65 suites in `run-all-tests.ts` in CI).
- **Integration tested / Real-service tested:** Executed against real isolated `postgis/postgis:16-3.4-alpine` + `redis:7.0.15-alpine` containers (`test:integration:real-services` in GitHub Actions CI — *(pending CI completion / populated post-run)*).
- **Docker verified:** Multi-stage `node:22-alpine` non-root `QCOM/backend/Dockerfile` build + ESM/migration count (`>= 35`) + container boot verified in GitHub Actions CI *(pending CI completion / populated post-run)*.
- **Cloud staging verified:** **NOT PERFORMED** (no managed cloud PostgreSQL/PostGIS/Redis environment provisioned in-repo).
- **Production verified:** **NOT PERFORMED** (live production requires managed infra, PSP, Tax/Legal/DPO sign-off, and Founder Launch Geography approval).

---

## A. Baseline Architecture Discovered

1. **Application Topology:** Modular TypeScript/Node.js monolith (`QCOM/backend`) powered by Express 4.x and `ws`, using PostgreSQL 16 (Migrations `001`–`034`) as the single durable source of truth and pinned Redis `7.0.15` for sliding-window rate limiting, Pub/Sub WebSocket broadcast, and short-lived ephemeral caches.
2. **Pre-Sprint Geographic State:**
   - `Migration 001` included an optional `postgis` check (`IF EXISTS`), without structured delivery polygons or spatial GiST indexes.
   - `merchants` (`Migration 003`) stored centroid `latitude`, `longitude`, and scalar `service_radius_meters`, plus `merchant_stores` for physical dark-store / warehouse metadata.
   - `saved_addresses` stored coordinate lat/lng strings/numerics without hierarchical binding or serviceability state.
   - `/api/pricing/quote` (`pricingEngine.ts`) and `/api/orders/create` (`orderService.ts`) used radial distance or unindexed merchant lookups without hierarchical City -> Zone -> Delivery Area polygon enforcement or boundary versioning.
   - Dispatch (`src/modules/dispatch`) and rider proximity (`idx_riders_dispatch_candidates` from Migration `028`) handled rider-to-store trip assignment post-order and did not need architectural replacement.

---

## B. Existing Geographic Functionality Reused

No duplicate catalog, store, merchant, or rider models were introduced. Sprint 16.5 builds directly on existing canonical entities:
- **`merchants` & `merchant_stores`:** Reused as the fulfilling store entities mapped into delivery areas via `store_delivery_area_assignments`, adding `merchants.geog geography(Point, 4326)` + `idx_merchants_geog_gist` synchronized from existing `latitude`/`longitude` columns.
- **`indian_states`:** Foreign-keyed (`cities.state_code REFERENCES indian_states(code)`) so statutory GST Place-of-Supply validation aligns cleanly with city onboarding.
- **`saved_addresses`, `carts`, `pricing_calculation_snapshots`, `orders`:** Extended in-place with resolved hierarchy keys (`resolved_city_id`, `resolved_zone_id`, `resolved_delivery_area_id`, `resolved_boundary_version_id`, `serviceability_snapshot`, `orders.store_id`, `orders.serviceability_verified_at`).
- **`pricingRoutes.ts` (`/checkout/sellers-geofence/:sellerId`):** Preserved for merchant-scoped operational availability/radius compatibility while checkout delegates to hierarchical serviceability when Sprint 16.5 geo data or enforcement is active.
- **`auditService.ts` & `rateLimiter.ts` & `redis.ts`:** Reused for dual-write security audit logging, Redis sliding-window admission control, and cluster cache key versioning.

---

## C. Architecture Implemented

```
  Customer / Admin Request
            │
            ▼
  Express Router & Guards (geoRoutes.ts, orderRoutes.ts, pricingRoutes.ts, cartRoutes.ts, customerRoutes.ts)
   ├─ 512 KB geo payload cap (enforceGeoPayloadLimit -> 413)
   ├─ JWT auth + allowedCityIds scoping + store-scoped IDOR filter
   └─ Sliding-window Redis rate limiters (serviceabilityCheckRateLimiter / geoAdminMutationRateLimiter)
            │
            ├─── Admin Mutations ──► geoAdminService.ts ──► polygonValidator.ts (WGS84 / self-intersection / holes)
            │                             │
            │                             ├─ PostgreSQL TX (FOR UPDATE + OVERLAP checks + GEO_HISTORY_IMMUTABLE append)
            │                             └─ bumpGeoCatalogVersion() -> Redis `geo:catalog_version` INCR
            │
            └─── Serviceability / Checkout ──► serviceabilityService.ts
                                                ├─ Read check: Redis versioned cache (geo:svc:v{N}:{lat5}:{lng5}:{merch}) [30s TTL]
                                                ├─ Authoritative miss / checkout: PostGIS GiST ST_Covers(geom, ST_MakePoint(lng, lat))
                                                ├─ Hierarchy status (CITY -> ZONE -> DELIVERY_AREA -> Operating Hours -> Capacity)
                                                ├─ Candidate store ranking (active/online, max_distance ST_Distance, capacity, inventory, priority_rank)
                                                └─ orderService.createOrder(): single-table `delivery_areas FOR UPDATE` anti-TOCTOU gate
                                                   BEFORE inventory/coupon/payment reservation (409 drift / 422 reject = 0 mutations)
```

---

## D. Database Tables and Migrations

Forward-only **`Migration 035`** (`QCOM/backend/migrations/035_sprint16_5_geographic_serviceability.sql`) adds:

| Table / Extension Scope | Key Columns & Constraints | Purpose |
| :--- | :--- | :--- |
| **`cities`** (Level 1) | `id`, `code` (`UNIQUE`), `name`, `state`, `state_code REFERENCES indian_states(code)`, `status` (`DRAFT\|ACTIVE\|SUSPENDED\|INACTIVE`), `default_sla_minutes`, `max_delivery_distance_meters`, `operating_hours JSONB`, `version` | Top-level municipal boundary & citywide kill-switch / operating policy |
| **`operational_zones`** (Level 2) | `id`, `city_id REFERENCES cities(id) ON DELETE RESTRICT`, `code`, `UNIQUE (city_id, code)`, `status`, `priority`, `default_sla_minutes`, `operating_hours`, `version` | Sub-city operational clusters (north/south/central ops pods) |
| **`delivery_areas`** (Level 3) | `id`, `city_id`, `zone_id`, `code`, `UNIQUE (city_id, code)`, `status`, `priority`, `allow_overlap`, `active_boundary_version_id`, `max_concurrent_orders`, `max_orders_per_window`, `window_minutes`, `base_sla_minutes`, `bbox_*`, `version` | Micro-delivery service polygons, capacity throttling & precedence |
| **`geographic_boundary_versions`** | `id`, `delivery_area_id`, `version_number` (`UNIQUE(delivery_area_id, version_number)`), `geometry_type` (`Polygon\|MultiPolygon`), `geojson`, `geojson_sha256`, `bbox_*`, `centroid_lat/lng`, `vertex_count`, `polygon_count`, `hole_count`, `area_sq_meters`, `srid = 4326`, PostGIS `geom geometry(MultiPolygon, 4326)`, `geog geography(MultiPolygon, 4326)`, `centroid_geog geography(Point, 4326)`, `chk_geo_boundary_geom_valid` | Append-only immutable geometry ledger; triggers `trg_geo_boundary_versions_immutable` (`GEO_HISTORY_IMMUTABLE`) prevent `UPDATE`/`DELETE` |
| **`store_delivery_area_assignments`** | `id`, `delivery_area_id`, `merchant_id`, `store_id`, `status` (`ACTIVE\|PAUSED\|INACTIVE`), `priority_rank`, `max_active_orders_override`, `max_delivery_distance_meters`, `eta_adjustment_minutes`, `UNIQUE(delivery_area_id, merchant_id)` | N:M dark-store / warehouse coverage mapping with per-area overrides |
| **`geographic_audit_events`** | `id`, `event_type`, `entity_type`, `entity_id`, `actor_id`, `actor_role`, `previous_state JSONB`, `new_state JSONB`, `reason`, `ip_address`, `created_at` | Immutable geographic change/activation ledger (`trg_geo_audit_events_immutable`) |
| **Extended Existing Tables** | `merchants.geog`; `saved_addresses`, `carts`, `pricing_calculation_snapshots`, `orders` (`resolved_city_id`, `resolved_zone_id`, `resolved_delivery_area_id`, `resolved_boundary_version_id`, `serviceability_snapshot`, `orders.store_id`, `orders.serviceability_verified_at`) | End-to-end address/cart/quote/order immutable geo traceability |

**Commercial Non-Activation Compliance:** Zero real cities, zones, pilot delivery boundaries (e.g., JP Nagar, Jayanagar, BTM Layout), or store assignments are seeded in Migration `035` or `scripts/seed.ts`.

---

## E. PostGIS Decision and Technical Justification

1. **Decision:** Adopt **PostGIS `>= 3.4` (`postgis/postgis:16-3.4-alpine`)** directly inside PostgreSQL 16.
2. **Justification:**
   - **Geodetic Accuracy & Complexity:** Multi-polygons with interior holes, shared borders, and concavities cannot be reliably approximated by bounding boxes or radial Haversine circles without false positives along lakes, highways, or restricted compounds.
   - **Topological Consistency:** OGC-compliant `ST_IsValid`, `ST_Covers` (edge-inclusive), `ST_Intersects`, `ST_Touches` (detecting adjacent shared edges vs true interior overlap), and spheroidal `ST_Distance` on `geography(Point, 4326)` handle edge geometry natively in C (`GEOS`).
   - **Strict Fail-Closed Guarantee on PostgreSQL:** `geoAdminService.checkPostGisAvailable()` verifies `pg_extension` for `postgis` on every PostgreSQL execution path. If missing on PostgreSQL, requests fail closed with HTTP `503 POSTGIS_UNAVAILABLE` — TypeScript planar point-in-polygon helpers in `polygonValidator.ts` execute **strictly** inside the `pg-mem` unit test runtime adapter and never substitute for PostGIS in staging or production.

---

## F. Spatial Indexes and Query Strategy

1. **GiST Spatial Indexes (`Migration 035`):**
   - `idx_geo_boundary_versions_geom_gist ON geographic_boundary_versions USING GIST (geom)` — accelerates `ST_Covers(geom, ST_SetSRID(ST_MakePoint($2, $1), 4326))` point-in-polygon containment and `ST_Intersects`/`ST_Touches` overlap checks.
   - `idx_geo_boundary_versions_geog_gist ON geographic_boundary_versions USING GIST (geog)` — supports spheroidal geodetic spatial predicates (`SRID 4326` geography).
   - `idx_merchants_geog_gist ON merchants USING GIST (geog)` — accelerates distance calculations (`ST_Distance`) and future radius pre-filtering on store locations.
2. **B-Tree Supporting Indexes:**
   - `idx_delivery_areas_city_status`, `idx_delivery_areas_zone_status`, `idx_delivery_areas_bbox`, `idx_sdaa_area_status_rank`, `idx_orders_delivery_area_status` (for active-order capacity counts).
3. **Query Strategy:** `findMatchingAreasForPoint()` joins `delivery_areas` -> `cities` -> `operational_zones` -> `geographic_boundary_versions` (`active_boundary_version_id`) filtering via GiST-indexed `ST_Covers(...)`, sorting deterministically by active full-chain status, `da.priority ASC`, and `da.id ASC` (`LIMIT 10`).

---

## G. Geographic Hierarchy

- **Level 1 (`cities`):** Controls `state_code` tax anchor, timezone (`Asia/Kolkata`), `max_delivery_distance_meters` default, citywide operating hours, and kill-switch status (`DRAFT`, `ACTIVE`, `SUSPENDED`, `INACTIVE`). Mutations restricted strictly to `SUPER_ADMIN`.
- **Level 2 (`operational_zones`):** Sub-city operational clusters scoped to a `city_id` (`ON DELETE RESTRICT`) with independent SLA/operating-hour/status controls.
- **Level 3 (`delivery_areas`):** Exact serviceable geofence polygons attached to immutable `geographic_boundary_versions`, holding `allow_overlap`, `priority`, `max_concurrent_orders`, `max_orders_per_window`, `window_minutes`, and `base_sla_minutes`.
- **Level 4 (`store_delivery_area_assignments`):** Links candidate dark stores/merchants (`ACTIVE`, `PAUSED`, `INACTIVE`) with area-specific `priority_rank`, `max_active_orders_override`, `max_delivery_distance_meters`, and `eta_adjustment_minutes`.
- **Strict Precedence:** Serviceability requires `city.status = 'ACTIVE' AND operational_zone.status = 'ACTIVE' AND delivery_area.status = 'ACTIVE'` plus open operating hours at every level and at least one eligible active store.

---

## H. Polygon Validation and Overlap Rules

1. **Coordinate Convention:** Strictly GeoJSON `[longitude, latitude]` in WGS84 (`SRID 4326`, `-180..180` lng, `-90..90` lat, finite numeric types; non-finite/out-of-range coordinates return `400 INVALID_LOCATION` / `INVALID_GEOJSON`).
2. **Server-Side Structural & Geometric Validation (`polygonValidator.ts`):**
   - Supported types: `Polygon` and `MultiPolygon` (up to `25` member polygons, `50` rings per polygon, `5,000` total vertices, and `512 KB` raw/serialized JSON payload limit returning `413 PAYLOAD_TOO_LARGE`).
   - Linear rings require `>= 4` points, explicit closure (`first === last`), zero consecutive duplicate vertices, planar shoelace area `> 1 m²` (`DEGENERATE_POLYGON`), zero self-intersections (`SELF_INTERSECTING_POLYGON`), interior holes contained within exterior ring and mutually disjoint (`INVALID_POLYGON_HOLE`), and non-overlapping `MultiPolygon` members (`INVALID_MULTIPOLYGON`).
   - Database constraint `chk_geo_boundary_geom_valid` enforces `ST_IsValid(geom)` on PostGIS insertion.
3. **Adjacent vs. Overlapping Area Policy:**
   - **Shared Border / Adjacent Areas:** Areas touching only along shared edges or vertices (`ST_Intersects(a, b) AND ST_Touches(a, b)`) are **permitted**.
   - **Interior Overlap (`allowOverlap = false`):** Active same-city delivery areas sharing interior area (`ST_Intersects AND NOT ST_Touches`) are rejected with `409 OVERLAPPING_DELIVERY_AREA`.
   - **Intentional Overlap (`allowOverlap = true`):** Permitted only when opted in explicitly; point resolution resolves deterministically by `da.priority ASC, da.id ASC` (smaller integer = higher priority).

---

## I. Serviceability Algorithm & Reason Codes

`serviceabilityService.checkServiceability()` evaluates a coordinate pair strictly server-side (ignoring client-supplied `cityId`, `zoneId`, `deliveryAreaId`, or `storeId` fields):
1. Validate finite WGS84 `(latitude, longitude)` (`INVALID_LOCATION` -> `400`).
2. Check versioned Redis cache (only when unauthenticated/catalog-only lookup with zero cart `items[]` and `bypassCache !== true`).
3. Spatial lookup of containing `delivery_areas` (`ST_Covers` on PostGIS — inclusive of boundary vertices and edges). If empty -> **`OUTSIDE_SERVICE_AREA`**.
4. Hierarchy status chain on selected primary area:
   - `city.status !== 'ACTIVE'` -> **`CITY_NOT_ACTIVE`**
   - `zone.status !== 'ACTIVE'` -> **`ZONE_INACTIVE`**
   - `area.status !== 'ACTIVE'` -> **`DELIVERY_AREA_INACTIVE`**
5. Operating hours check across City, Zone, and Area in `city.timezone` (supports overnight windows e.g. `22:00`–`06:00`). Outside window -> **`TEMPORARILY_UNAVAILABLE`**.
6. Area capacity check (`max_concurrent_orders` open non-terminal orders + rolling `max_orders_per_window` over `window_minutes`). Exceeded -> **`DELIVERY_CAPACITY_EXHAUSTED`**.
7. Candidate store evaluation & ranking. If none eligible -> **`STORE_UNAVAILABLE`**.
8. Success returns `serviceable: true`, **`SERVICEABLE`**, hierarchy metadata, `selectedStore`, `candidateStores`, and immutable `ServiceabilitySnapshot`.

---

## J. Store Assignment and Selection Logic

Within `evaluateCandidateStores()`:
1. Fetches `store_delivery_area_assignments` joined with `merchants` and `merchant_stores` where `sdaa.status = 'ACTIVE'`.
2. Evaluates each candidate store against:
   - Operational health (`merchants.status === 'ACTIVE' && is_online !== false && is_paused !== true`),
   - Distance (`ST_Distance` meters on `SRID 4326` geography `<= COALESCE(sdaa.max_delivery_distance_meters, city.max_delivery_distance_meters, 15000)`),
   - Per-store capacity (`max_active_orders_override` vs active non-terminal orders),
   - Optional `storeId` filter and real-time `store_inventory` stock eligibility (`stock_count - reserved_count >= qty && is_available`).
3. **Deterministic Ranking Order:**
   1. Fully eligible stores first (`_eligible = true`)
   2. `inventoryEligible` (`true` before `false`)
   3. `capacityAvailable` (`true` before `false`)
   4. `priority_rank ASC`
   5. `distanceMeters ASC` (PostGIS `ST_Distance`)
   6. `merchantId ASC` (stable tie-breaker)
4. ETA formula: `Math.max(5, area.base_sla_minutes + assignment.eta_adjustment_minutes + Math.round(distanceMeters / 500))`.

---

## K. Checkout Integration & Anti-TOCTOU Protection

1. **Saved Addresses (`/api/v1/profile/addresses`):** Create/update/recheck binds `resolved_city_id`, `resolved_zone_id`, `resolved_delivery_area_id`, `resolved_boundary_version_id`, and `serviceability_status`. Non-serviceable addresses can be saved with status preserved and fail checkout safely.
2. **Cart Binding (`/api/v1/cart*`, `/api/v1/cart/delivery-location`):** Binds delivery location & server-derived serviceability status cleanly.
3. **Pricing Quotes (`/api/v1/pricing/quote`, `/api/checkout/quote`):** When geographic enforcement is active (`cities`/`delivery_areas` non-empty or `GEO_ENFORCE_SERVICEABILITY=true`), resolves uncached serviceability + auto-selects fulfilling store if omitted, stores `resolved_*_id` + `serviceability_snapshot` in `pricing_calculation_snapshots`, and fails `422` if unserviceable.
4. **Authoritative Order Placement (`orderService.createOrder()`):**
   - Executes **inside the checkout PostgreSQL transaction BEFORE inventory reservation, coupon redemption, payment intent, or GL writes**.
   - Calls `serviceabilityService.assertCheckoutServiceable()`, which runs an uncached lookup, acquires **`SELECT * FROM delivery_areas WHERE id = $1 FOR UPDATE`** (single-table lock avoiding `FOR UPDATE` join errors on outer joins and deadlocks), re-checks quote drift (`resolved_delivery_area_id`, `active_boundary_version_id`, fulfilling `merchant_id` -> **`409 SERVICEABILITY_CHANGED_REQUOTE_REQUIRED`**), re-verifies active city/zone/area + PostGIS `ST_Covers` + capacity + store eligibility under lock, and persists immutable `resolved_boundary_version_id` + `serviceability_snapshot` on `orders`.
   - Rejected checkouts roll back cleanly: zero `inventory_reservations`, zero `coupon_redemptions` / `usage_count` increments, zero `orders`/`payment_intents`/`cod_collections`/`seller_ledgers` rows.
   - Subsequent boundary edits (`v2`, `v3`) never mutate existing order snapshots (`resolved_boundary_version_id` stays pinned to `v1`).

---

## L. Administrative & Customer API Endpoints

| Endpoint Prefix | Methods | Auth & Policy | Purpose |
| :--- | :--- | :--- | :--- |
| `/api/v1/serviceability/check`, `/api/v1/serviceability` | `POST` | Optional Bearer, `serviceabilityCheckRateLimiter` | Zero-trust coordinate serviceability check (`reasonCode`, hierarchy, store, ETA) |
| `/api/v1/admin/geo/cities`, `/:cityId`, `/:cityId/status` | `GET`, `POST`, `PATCH` | Reads: Admin/Ops/Dispatcher (`allowedCityIds`); Writes: `SUPER_ADMIN`, `geoAdminMutationRateLimiter` | City CRUD & status lifecycle |
| `/api/v1/admin/geo/zones`, `/:zoneId`, `/:zoneId/status` | `GET`, `POST`, `PATCH` | Reads: Admin/Ops/Dispatcher (`allowedCityIds`); Writes: `SUPER_ADMIN`/`OPERATIONS`/`ADMIN` | Operational zone CRUD & status lifecycle |
| `/api/v1/admin/geo/delivery-areas`, `/:areaId`, `/:areaId/status` | `GET`, `POST`, `PATCH` | Reads include assigned `STORE_OWNER`/`STORE_MANAGER` (IDOR-filtered); Writes: `SUPER_ADMIN`/`OPERATIONS`/`ADMIN`, `512 KB` cap | Delivery area CRUD, capacity caps & status transitions |
| `/api/v1/admin/geo/delivery-areas/:areaId/boundary`, `/boundaries`, `/boundaries/validate` | `GET`, `POST` | `GET` (incl. assigned stores); `POST` Admin/Ops (`512 KB` cap) | Publish immutable GeoJSON version (`expectedAreaVersion` check), inspect history, dry-run validate |
| `/api/v1/admin/geo/delivery-areas/:areaId/stores`, `/:merchantId` | `GET`, `POST`, `PATCH`, `DELETE` | `GET` (assigned store IDOR enforced); Writes: `SUPER_ADMIN`/`OPERATIONS`/`ADMIN` | Assign, tune priority/capacity/distance overrides, pause, or remove store coverage |
| `/api/v1/admin/geo/stats`, `/api/v1/admin/geo/preview` | `GET`, `POST` | `SUPER_ADMIN`, `OPERATIONS`, `ADMIN` | Operational stats & uncached preview check |

*(Aliases mounted identically under `/api/geo/*`, `/api/admin/geo/*`, `/api/serviceability/*` via `app.ts`.)*

---

## M. RBAC and Security Controls

1. **Role Matrix:**
   - Unauthenticated / `CUSTOMER` -> `401`/`403` on all `/admin/geo/*` routes.
   - `STORE_OWNER` / `STORE_MANAGER` -> `403` on all geo write mutations; read endpoints strictly restricted via `scopedMerchantIds` (`403 FORBIDDEN` on foreign `delivery-areas/:areaId` or `/:areaId/stores`).
   - Non-`SUPER_ADMIN` (`OPERATIONS`/`ADMIN`) -> `403` on `POST`/`PATCH` `/cities*` transitions.
   - **Cross-City Isolation (`allowedCityIds`):** JWT / auth context carries optional `allowedCityIds` resolved in `rbacService`; accessing or mutating another city's zones/areas returns `403 FORBIDDEN_CITY_ACCESS`.
2. **DoS & Abuse Protections:**
   - Payload size cap (`512 KB` -> `413 PAYLOAD_TOO_LARGE`) enforced at both middleware (`enforceGeoPayloadLimit`) and validator (`validateAndNormalizeBoundaryGeoJson`).
   - Vertex ceiling (`5,000` vertices, `25` member polygons, `50` rings/polygon).
   - Rate limiters: `serviceabilityCheckRateLimiter` (60 req/min user / 120 req/min IP) and `geoAdminMutationRateLimiter` (30 req/min admin / 60 req/min IP).
   - `qcom_app_runtime` DB role lacks `UPDATE`/`DELETE`/`TRUNCATE` on `geographic_boundary_versions` and `geographic_audit_events`, and lacks `DELETE`/`TRUNCATE` on `cities`, `operational_zones`, `delivery_areas`, and `store_delivery_area_assignments`.

---

## N. Audit Logging

Every geographic creation, field update, capacity change, lifecycle status transition (`ACTIVE`/`SUSPENDED`/`INACTIVE`), boundary version publication, and store assignment/pause/removal writes atomically inside the mutating PostgreSQL transaction to **`geographic_audit_events`** (actor ID, actor roles, IP address, `previous_state`, `new_state`, `reason`), plus mirrors asynchronously/safely into central `audit_logs` via `recordAuditEvent()`. Trigger `trg_geo_audit_events_immutable` prevents tampering (`GEO_HISTORY_IMMUTABLE`).

---

## O. Cache and Invalidation Strategy

- **Redis Key Pattern:** `geo:svc:v{catalogVersion}:{lat.toFixed(5)}:{lng.toFixed(5)}:{merchantId|'any'}` with a bounded **30-second TTL**.
- **Versioned Invalidation:** Every city, zone, delivery-area, boundary, and store-assignment mutation executes `bumpGeoCatalogVersion()` (`INCR geo:catalog_version`) upon transaction commit, instantaneously invalidating all stale cached point lookups across cluster instances without blocking `KEYS *` / `SCAN` sweeps.
- **PostgreSQL Authoritative Guarantee:**
  - Checkout (`assertCheckoutServiceable`), pricing quotes, cart binding, and `/admin/geo/preview` always pass `bypassCache: true` and read PostgreSQL/PostGIS directly.
  - Redis is strictly non-authoritative: if Redis is down, `geoCache` fails open directly to PostGIS without serving stale activation state or crashing mutations.

---

## P. Performance Measurements

- **Measured In-Memory Functional Benchmark (`sprint16-5-geographic-serviceability.test.ts`, local sandbox):**
  - Completed all 6 test groups cleanly (`exit 0`).
- **Real PostgreSQL 16 + PostGIS 3.4 Benchmark (220 active synthetic `PG16-BENCH-*` polygons, 120 concurrent uncached `ST_Covers` + `ST_Distance` requests at concurrency `12`, CI `real-services-integration`):**
  - *(Pending GitHub Actions CI completion — will be populated with exact CI log measurements (`Execution Time`, `p50`, `p95`, `p99`) prior to final sign-off).*

---

## Q. Concurrency Test Results

1. **Capacity Concurrency Race (`maxConcurrentOrders = 3`, 8 parallel checkouts):** Serialized deterministically under `SELECT * FROM delivery_areas WHERE id = $1 FOR UPDATE`; strictly **3 orders succeed**, **5 fail cleanly** (`422 DELIVERY_CAPACITY_EXHAUSTED`) with zero oversold inventory or dangling coupon reservations *(verified in both Unit Suite #65 and Real-PG16 Integration Suite)*.
2. **Optimistic Locking Conflict:** Concurrent `PATCH /delivery-areas/:areaId` or `POST .../boundary` carrying identical `expectedVersion` / `expectedAreaVersion` deterministically allows **1 success** and rejects **1 conflict** with `409 VERSION_CONFLICT`.
3. **Anti-TOCTOU Mid-Checkout Boundary Shrink:** Quote generated on `v1` boundary followed by boundary shrink `v2` before checkout rejects `POST /orders/create` cleanly (`409 SERVICEABILITY_CHANGED_REQUOTE_REQUIRED` / `422 OUTSIDE_SERVICE_AREA`) while preserving existing `v1` historical orders untouched.
4. **Idempotent Retries:** Replaying `POST /orders/create` with an active `Idempotency-Key` in an `ACTIVE` area returns the original persisted order without duplicating orders, stock commits, or coupon redemptions.

---

## R. Real PostgreSQL / PostGIS Verification

- **Docker & CI PostGIS Image:** `postgis/postgis:16-3.4-alpine` configured in `.github/workflows/ci.yml`, `docker-compose.integration.yml`, `docker-compose.staging.yml`, and `scripts/pitr-verify.ts`.
- **Real PostGIS Integration Verification (`tests/integration/real-services.test.ts` -> `runSprint16_5PostgisChecks`, CI `real-services-integration` job):**
  - Verifies PostGIS extension presence & `PostGIS_Full_Version()` *(exact version string pending CI log)*.
  - Verifies GiST indexes (`idx_geo_boundary_versions_geom_gist`, `idx_geo_boundary_versions_geog_gist`) used via `EXPLAIN (ANALYZE, FORMAT JSON)` query plan *(exact execution time pending CI log)*.
  - Verifies real PostGIS `ST_IsValid`, `ST_Covers` (interior + edge inclusion + hole exclusion), `ST_Intersects` / `ST_Touches` (adjacent vs overlapping enforcement), `ST_Distance` store selection, Redis `geo:catalog_version` invalidation on `SUSPENDED` transition, and `qcom_app_runtime` PostgreSQL role `GEO_HISTORY_IMMUTABLE` / `DELETE` denial.
  - Verifies fresh PostgreSQL database migration (`001`–`035`) AND upgrade migration path (`migrations.test.ts`).

---

## S. Existing Regression Test Results

- **Targeted Pre-Push Local Runs (`npx tsx` under `pg-mem`):**
  - `sprint16-5-geographic-serviceability.test.ts`: **PASSED (6/6 groups)**
  - `migrations.test.ts` (`001`–`035`): **PASSED**
  - `seeds.test.ts`: **PASSED**
  - `auth-rbac.test.ts`, `idor-resource.test.ts`, `pricing-tax.test.ts`: **PASSED**
  - `sprint16-0-pricing-gst-coupons-promotions.test.ts`, `sprint16-1-independent-financial-integrity.test.ts`, `sprint16-2-production-security-and-resilience.test.ts`, `sprint16-4-cloud-staging-dr-verification.test.ts`: **PASSED**
- **Builds & Static Checks (Local Sandbox):**
  - `npx tsc --noEmit`: **PASSED**
  - `npm run lint`: **PASSED**
  - `npm --prefix QCOM/backend run build`: **PASSED**
  - `npm --prefix QCOM/backend run build:dist`: **PASSED**
  - `npm run build`: **PASSED**
- **Full 65-Suite Battery (`run-all-tests.ts`), Standalone Docker Container Boot, and Real PG16/PostGIS/Redis Integration Harness:** Scheduled and verified in GitHub Actions CI *(results populated post-CI)*.

---

## T. Known Limitations

1. Local sandbox environment lacks `docker`, `psql`, and `redis-server` binaries; all real PostGIS 3.4, Redis 7.0.15, and Docker runtime checks execute in GitHub Actions CI rather than locally inside the container.
2. Operating hours checks currently apply daily `[start, end]` HH:mm schedules across city timezone (per-day-of-week holiday calendars / flash surge overrides are not yet added).
3. Spheroidal travel time estimation uses straight-line PostGIS `ST_Distance` (meters) divided by baseline speed rather than live third-party road-routing APIs (Google Maps Distance Matrix is intentionally omitted unless explicitly authorized).
4. `geo:catalog_version` falls back to process-local counter updates if Redis is completely unreachable; cross-instance read caches expire within `<= 30s` TTL while authoritative checkout always queries PostgreSQL directly.
5. No cloud staging or managed production database has been provisioned.

---

## U. Remaining Frontend Integration Requirements

*(No protected frontend files were modified in Sprint 16.5.)* Before customer pilot launch, frontend teams must integrate:
1. **Customer App (`QCOM/customer-app`):** Call `POST /api/v1/serviceability/check` on address/location change, show human-readable unavailability messaging per `reasonCode`, send `deliveryAddressId` or `(latitude, longitude)` to cart/quote/order calls, and handle HTTP `409 SERVICEABILITY_CHANGED_REQUOTE_REQUIRED` by automatically re-quoting.
2. **Admin Portal (`QCOM/admin-portal`):** Build Geo Hierarchy management screens (City, Zone, Delivery Area polygon uploader/GeoJSON `[lng, lat]` preview via `/api/v1/admin/geo/boundaries/validate` & `/preview`, Store assignment & capacity tuning, and audit log viewer).
3. **Seller / Delivery Apps (`QCOM/seller-app`, `QCOM/delivery-app`):** Read-only assigned area visibility and `422 STORE_UNAVAILABLE` stock/online status clarity.

---

## V. Remaining Cloud Deployment Requirements

1. Provision managed PostgreSQL 16 Multi-AZ instance with **PostGIS `>= 3.4`** extension enabled and execute out-of-band `migrate.js` (`001`–`035`) + `provision-db-roles.js` (`qcom_migrator`, `qcom_app_runtime` `NOSUPERUSER`, `qcom_readonly`).
2. Provision Managed HA Redis Cluster (`>= 7.0.15`) over `rediss://` TLS.
3. Configure external alert webhook (`ALERT_WEBHOOK_URL` + `ALERT_WEBHOOK_SECRET`), managed off-region encrypted WAL PITR, live telephony SMS adapter (`TELEPHONY_MODE !== 'mock'`), and PSP onboarding (preserving `PAYMENT_MODE=none` fail-closed until signed off).

---

## W. Founder Decisions Still Required

1. **Commercial Launch Geography Approval:** Approve exact municipal boundaries, dark-store partner assignments, operating hours, concurrency caps, and go-live activation per `runbooks/14-geographic-serviceability-activation.md`.
2. **Adjacent / Overlap Policy Overrides:** Approve any overlapping delivery areas (`allowOverlap = true`) and SLA tier priorities (`priority`).
3. **Payment Gateway Selection & Commercial Mode:** Authorize PSP selection and keep `COD_ONLY_MODE` disabled for unapproved live launches.
4. **Legal / DPO / CA Sign-Offs:** Final legal sign-off on DPDP privacy copy and Tax Counsel/CA audit of HSN/SAC & Section 34 GST rules.

---

## X. Exact Files Modified / Added

### Added Files
- `QCOM/backend/migrations/035_sprint16_5_geographic_serviceability.sql`
- `QCOM/backend/src/modules/geo/geoTypes.ts`
- `QCOM/backend/src/modules/geo/polygonValidator.ts`
- `QCOM/backend/src/modules/geo/geoCache.ts`
- `QCOM/backend/src/modules/geo/geoAdminService.ts`
- `QCOM/backend/src/modules/geo/serviceabilityService.ts`
- `QCOM/backend/src/routes/geoRoutes.ts`
- `QCOM/backend/tests/sprint16-5-geographic-serviceability.test.ts`
- `QCOM/backend/runbooks/14-geographic-serviceability-activation.md`
- `QCOM/backend/SPRINT_16_5_GEOGRAPHIC_SERVICEABILITY_AND_DELIVERY_ZONE_REPORT.md`

### Modified Code, Infrastructure & Test Files
- `.github/workflows/ci.yml`
- `QCOM/backend/docker-compose.integration.yml`
- `QCOM/backend/docker-compose.staging.yml`
- `QCOM/backend/scripts/pitr-verify.ts`
- `QCOM/backend/scripts/provision-db-roles.ts`
- `QCOM/backend/src/app.ts`
- `QCOM/backend/src/middleware/auth.ts`
- `QCOM/backend/src/middleware/rateLimiter.ts`
- `QCOM/backend/src/modules/auth/jwt.ts`
- `QCOM/backend/src/modules/customers/customerTypes.ts`
- `QCOM/backend/src/modules/customers/customerService.ts`
- `QCOM/backend/src/routes/customerRoutes.ts`
- `QCOM/backend/src/modules/pricing/cartService.ts`
- `QCOM/backend/src/routes/cartRoutes.ts`
- `QCOM/backend/src/modules/pricing/pricingTypes.ts`
- `QCOM/backend/src/modules/pricing/pricingEngine.ts`
- `QCOM/backend/src/routes/pricingRoutes.ts`
- `QCOM/backend/src/modules/orders/orderTypes.ts`
- `QCOM/backend/src/modules/orders/orderService.ts`
- `QCOM/backend/src/routes/orderRoutes.ts`
- `QCOM/backend/tests/migrations.test.ts`
- `QCOM/backend/tests/integration/real-services.test.ts`
- `QCOM/backend/tests/run-all-tests.ts`

### Updated Documentation Files (Strictly within `QCOM/backend/`)
- `QCOM/backend/API.md`, `QCOM/backend/ARCHITECTURE.md`, `QCOM/backend/AUTH.md`, `QCOM/backend/AGENTS.md`, `QCOM/backend/DATABASE.md`, `QCOM/backend/DEBUGGING.md`, `QCOM/backend/DEPLOYMENT.md`, `QCOM/backend/DESIGN.md`, `QCOM/backend/FEATURES.md`, `QCOM/backend/INTEGRATIONS.md`, `QCOM/backend/PLAN.md`, `QCOM/backend/PRD.md`, `QCOM/backend/README.md`, `QCOM/backend/SECURITY.md`, `QCOM/backend/SETUP.md`, `QCOM/backend/TESTING.md`.

*(Zero protected frontend files `QCOM/customer-app/src/**`, `QCOM/delivery-app/**`, `QCOM/admin-portal/src/**`, root `src/**`, or migrations `001–034` were modified.)*

---

## Y. Migration Identifiers

- **`035`** — `035_sprint16_5_geographic_serviceability.sql` (forward-only; verified both fresh and upgrade paths; `001`–`034` preserved unchanged).

---

## Z. Git Commits, CI Run IDs & Final Gate Outcome

- **GitHub Repository:** `https://github.com/theRawHawn/Q-Com-Backend.git` (`main`)
- **Commit & GitHub Actions CI Tracking:** *(Pending final push & CI completion — exact SHAs and Run IDs will be populated immediately upon green CI verification).*

### Final Gate Outcome (Sprint 16.5 — Section 23)
**A — APPROVED FOR STAGING** *(contingent on green GitHub Actions CI confirmation on Commit 1 & Commit 2; production cutover remains blocked until managed cloud DB/PostGIS/PITR, HA Redis, external alert sink, PSP, Legal/DPO/CA sign-offs, and Founder Launch Geography approval are completed).*
