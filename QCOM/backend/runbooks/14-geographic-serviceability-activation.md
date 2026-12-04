# Runbook 14 — Geographic Serviceability, PostGIS Verification & Delivery Zone Activation

**Scope:** Controlled Onboarding, Boundary Versioning, Emergency Suspension & Cache Invalidation (`QCOM/backend`)  
**Policy Rule:** Zero commercial pilot areas are pre-seeded or pre-activated in migrations or seeds. Do **not** activate any real-world delivery zone until Founder & Operations sign-off is explicitly granted.  
**Related Files:**
- `QCOM/backend/migrations/035_sprint16_5_geographic_serviceability.sql`
- `QCOM/backend/migrations/036_sprint16_6_geo_integrity_and_indexes.sql` (`idx_delivery_areas_active_boundary`, `idx_sdaa_delivery_area_active`)
- `QCOM/backend/scripts/provision-db-roles.ts` (`prepareMigratorSchemaAndExtensions()`, `ensurePostGisExtension()`, `applyPostMigrationRoleGrants()`)
- `QCOM/backend/src/modules/geo/geoAdminService.ts` (top-down lock DAG, per-city `pg_advisory_xact_lock`, `GEO_HISTORY_IMMUTABLE` audit)
- `QCOM/backend/src/modules/geo/polygonValidator.ts` (`512 KB`, `5000` vertices, SRID `4326` `[longitude, latitude]`)
- `QCOM/backend/src/modules/geo/serviceabilityService.ts` (`assertCheckoutServiceable` lock DAG + under-lock hours/capacity/store revalidation, GiST `ST_Covers` / `ST_Distance`)
- `QCOM/backend/src/modules/geo/geoCache.ts` (`geo:catalog_version`, `expectedVersion` write guard, `toFixed(6)` key precision, `bumpGeoCacheIfCapacityCapped()`)

---

## 1. Pre-Activation PostGIS & Privilege Checklist

Before onboarding any staging or launch city:

1. **Verify PostGIS Extension, GiST & Migration 036 Supporting Indexes on PostgreSQL 16:**
   ```sql
   SELECT PostGIS_Full_Version();
   SELECT indexname, indexdef
     FROM pg_indexes
    WHERE tablename IN ('geographic_boundary_versions', 'merchants', 'delivery_areas', 'store_delivery_area_assignments')
      AND (indexdef ILIKE '%USING gist%' OR indexname IN ('idx_delivery_areas_active_boundary', 'idx_sdaa_delivery_area_active'));
   ```
   Confirm `idx_geo_boundary_versions_geom_gist`, `idx_geo_boundary_versions_geog_gist`, `idx_merchants_geog_gist`, `idx_delivery_areas_active_boundary`, and `idx_sdaa_delivery_area_active` exist so PostgreSQL 16's **unforced** query planner selects the spatial GiST join without `SET LOCAL enable_seqscan = off`. Never bypass `503 POSTGIS_UNAVAILABLE` in production or staging.

2. **Confirm Separated Role Grants Before & After Migrations 035–036:**
   ```bash
   DATABASE_ADMIN_URL="postgresql://<superuser>:***@<host>:5432/<db>" \
   npm --prefix QCOM/backend run db:roles:provision
   ```
   On fresh databases, `prepareMigratorSchemaAndExtensions()` installs `postgis` under admin/superuser and hands `SCHEMA public` ownership to `NOSUPERUSER qcom_migrator` prior to running migrations `001`–`036`. Afterward, `applyPostMigrationRoleGrants()` ensures `qcom_app_runtime` has `SELECT, INSERT` only on `geographic_boundary_versions` and `geographic_audit_events`, and lacks `DELETE`/`TRUNCATE` on `cities`, `operational_zones`, `delivery_areas`, and `store_delivery_area_assignments`.

---

## 2. Controlled Geography Onboarding Sequence (Strict Order)

1. **Validate GeoJSON Before Persisting (`[longitude, latitude]` WGS84):**
   - Test polygons via `POST /api/v1/admin/geo/boundaries/validate` (Admin Bearer required).
   - Confirm exterior ring closure (`first == last`), zero duplicate consecutive vertices, zero self-intersections, holes strictly inside exterior rings, disjoint `MultiPolygon` members, area `> 1 m²`, vertex count `<= 5000`, and payload `<= 512 KB`.

2. **Create Hierarchy in `DRAFT` State:**
   - Level 1 City (`SUPER_ADMIN` only): `POST /api/v1/admin/geo/cities` (`status: 'DRAFT'`, valid `stateCode` in `indian_states`).
   - Level 2 Operational Zone (`SUPER_ADMIN`/`OPERATIONS`/`ADMIN`): `POST /api/v1/admin/geo/zones` (`status: 'DRAFT'`).
   - Level 3 Delivery Area + Boundary Version v1: `POST /api/v1/admin/geo/delivery-areas` (`status: 'DRAFT'`, optional `allowOverlap: false`, `maxConcurrentOrders`, `maxOrdersPerWindow`, `windowMinutes`).

3. **Assign Dark Store / Merchant Coverage & Verify Coordinates:**
   - Verify merchant has valid `latitude`/`longitude` (triggers `merchants.geog` population) and verified GSTIN/tax classifications.
   - Assign store via `POST /api/v1/admin/geo/delivery-areas/:areaId/stores` (`priorityRank`, optional `maxDeliveryDistanceMeters` / `maxActiveOrdersOverride`).

4. **Dry-Run Verification Prior to Activation:**
   - Execute uncached internal preview: `POST /api/v1/admin/geo/preview` with interior point, edge vertex (inclusive edge policy), outside coordinate (`OUTSIDE_SERVICE_AREA`), and hole coordinate.
   - Verify expected `selectedStore`, `distanceMeters`, and `estimatedEtaMinutes`.

5. **Founder-Authorized Activation:**
   - Transition City -> Zone -> Delivery Area to `ACTIVE` (`POST /.../status` with `status: 'ACTIVE'` and audit `reason` referencing signed approval ticket).
   - Confirm `geo:catalog_version` incremented in Redis cleanly (`cacheHit` refreshes automatically for all sub-keys).

---

## 3. Safe Boundary Edits Without Corrupting Historical Orders

1. Always publish new geometry via `POST /api/v1/admin/geo/delivery-areas/:areaId/boundary` passing `expectedAreaVersion` (prevents lost concurrent updates -> `409 VERSION_CONFLICT`).
2. `geographic_boundary_versions` is append-only (`GEO_HISTORY_IMMUTABLE`): a new row (`version_number = v + 1`) is inserted and `delivery_areas.active_boundary_version_id` updates atomically.
3. Existing `orders` keep their immutable `resolved_boundary_version_id` and `serviceability_snapshot`.
4. Any in-flight customer checkout whose quote referenced `v1` while the boundary shrunk/moved to `v2` is rejected cleanly inside `orderService.createOrder` (`cities FOR SHARE -> operational_zones FOR SHARE -> delivery_areas FOR UPDATE -> sdaa FOR SHARE -> merchants FOR SHARE`) with `409 SERVICEABILITY_CHANGED_REQUOTE_REQUIRED` (zero inventory reservation, zero coupon consumption, zero GL entries).

---

## 4. Emergency Suspension & Rollback Procedures

| Incident Scenario | Immediate Action | Expected Runtime Behavior |
| :--- | :--- | :--- |
| **Zone Flood / Rider Strike / Dark-Store Outage** | `POST /api/v1/admin/geo/delivery-areas/:areaId/status` (`{ "status": "SUSPENDED", "reason": "<incident-id>" }`) or pause store (`PATCH .../stores/:merchantId` with `{ "status": "PAUSED" }`) | `bumpGeoCatalogVersion()` invalidates cached reads immediately (`expectedVersion` prevents stale read-vs-bump poisoning); capacity exhaustion/release paths also call `bumpGeoCacheIfCapacityCapped()`; new checkouts fail closed (`422 DELIVERY_AREA_INACTIVE` or `STORE_UNAVAILABLE`) before stock/coupon locks; in-flight orders proceed undisturbed. |
| **City-Wide Halting** | `SUPER_ADMIN` executes `POST /api/v1/admin/geo/cities/:cityId/status` (`{ "status": "SUSPENDED", "reason": "..." }`) | Halts all zones and delivery areas in the city atomically under parent-child lock DAG + Redis cache version bump (`CITY_NOT_ACTIVE`); recovers monotonically across Redis key loss via epoch `SET NX`. |
| **Bad Boundary Version Rollback** | Re-publish the prior approved GeoJSON snapshot from `GET /api/v1/admin/geo/delivery-areas/:areaId/boundaries` via `POST .../boundary` with `reason: "Rollback to vN"` | Creates an audited new immutable boundary snapshot `v(N+2)` restoring exact prior geometry while preserving full edit history. |

---

## 5. Escalation Triggers
- `503 POSTGIS_UNAVAILABLE` in logs or `/serviceability/check`: Escalate immediately to DBA/Infra Lead (**Sev-1**).
- Elevated `409 SERVICEABILITY_CHANGED_REQUOTE_REQUIRED` or `422 DELIVERY_CAPACITY_EXHAUSTED`: Coordinate with City Operations to adjust `maxConcurrentOrders` or assign backup stores (`priorityRank`).
