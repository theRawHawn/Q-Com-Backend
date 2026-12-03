# Runbook 14 — Geographic Serviceability, PostGIS Verification & Delivery Zone Activation

**Scope:** Controlled Onboarding, Boundary Versioning, Emergency Suspension & Cache Invalidation (`QCOM/backend`)  
**Policy Rule:** Zero commercial pilot areas are pre-seeded or pre-activated in migrations or seeds. Do **not** activate any real-world delivery zone until Founder & Operations sign-off is explicitly granted.  
**Related Files:**
- `QCOM/backend/migrations/035_sprint16_5_geographic_serviceability.sql`
- `QCOM/backend/src/modules/geo/geoAdminService.ts` (`POST`/`PATCH` hierarchy & `GEO_HISTORY_IMMUTABLE` audit)
- `QCOM/backend/src/modules/geo/polygonValidator.ts` (`512 KB`, `5000` vertices, SRID `4326` `[longitude, latitude]`)
- `QCOM/backend/src/modules/geo/serviceabilityService.ts` (`assertCheckoutServiceable`, GiST `ST_Covers` / `ST_Distance`)
- `QCOM/backend/src/modules/geo/geoCache.ts` (`geo:catalog_version`)

---

## 1. Pre-Activation PostGIS & Privilege Checklist

Before onboarding any staging or launch city:

1. **Verify PostGIS Extension & GiST Spatial Indexes on PostgreSQL 16:**
   ```sql
   SELECT PostGIS_Full_Version();
   SELECT indexname, indexdef
     FROM pg_indexes
    WHERE tablename IN ('geographic_boundary_versions', 'merchants')
      AND indexdef ILIKE '%USING gist%';
   ```
   Confirm `idx_geo_boundary_versions_geom_gist`, `idx_geo_boundary_versions_geog_gist`, and `idx_merchants_geog_gist` exist. Never bypass `503 POSTGIS_UNAVAILABLE` in production or staging.

2. **Confirm Separated Role Grants After Migration 035:**
   ```bash
   DATABASE_URL="postgresql://qcom_migrator:***@<host>:5432/<db>" \
   npm --prefix QCOM/backend run db:roles:provision
   ```
   Ensure `qcom_app_runtime` has `SELECT, INSERT` only on `geographic_boundary_versions` and `geographic_audit_events`, and lacks `DELETE`/`TRUNCATE` on `cities`, `operational_zones`, `delivery_areas`, and `store_delivery_area_assignments`.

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
4. Any in-flight customer checkout whose quote referenced `v1` while the boundary shrunk/moved to `v2` is rejected cleanly inside `orderService.createOrder` (`delivery_areas FOR UPDATE`) with `409 SERVICEABILITY_CHANGED_REQUOTE_REQUIRED` (zero inventory reservation, zero coupon consumption, zero GL entries).

---

## 4. Emergency Suspension & Rollback Procedures

| Incident Scenario | Immediate Action | Expected Runtime Behavior |
| :--- | :--- | :--- |
| **Zone Flood / Rider Strike / Dark-Store Outage** | `POST /api/v1/admin/geo/delivery-areas/:areaId/status` (`{ "status": "SUSPENDED", "reason": "<incident-id>" }`) or pause store (`PATCH .../stores/:merchantId` with `{ "status": "PAUSED" }`) | `bumpGeoCatalogVersion()` invalidates cached reads immediately; new checkouts fail closed (`422 DELIVERY_AREA_INACTIVE` or `STORE_UNAVAILABLE`) before stock/coupon locks; in-flight orders proceed undisturbed. |
| **City-Wide Halting** | `SUPER_ADMIN` executes `POST /api/v1/admin/geo/cities/:cityId/status` (`{ "status": "SUSPENDED", "reason": "..." }`) | Halts all zones and delivery areas in the city in O(1) DB update + cache version bump (`CITY_NOT_ACTIVE`). |
| **Bad Boundary Version Rollback** | Re-publish the prior approved GeoJSON snapshot from `GET /api/v1/admin/geo/delivery-areas/:areaId/boundaries` via `POST .../boundary` with `reason: "Rollback to vN"` | Creates an audited new immutable boundary snapshot `v(N+2)` restoring exact prior geometry while preserving full edit history. |

---

## 5. Escalation Triggers
- `503 POSTGIS_UNAVAILABLE` in logs or `/serviceability/check`: Escalate immediately to DBA/Infra Lead (**Sev-1**).
- Elevated `409 SERVICEABILITY_CHANGED_REQUOTE_REQUIRED` or `422 DELIVERY_CAPACITY_EXHAUSTED`: Coordinate with City Operations to adjust `maxConcurrentOrders` or assign backup stores (`priorityRank`).
