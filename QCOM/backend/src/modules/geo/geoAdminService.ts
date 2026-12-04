import pg from 'pg';
import { getPool, transaction } from '../../database/connection.js';
import { recordAuditEvent } from '../audit/auditService.js';
import { bumpGeoCatalogVersion } from './geoCache.js';
import {
  GeoError,
  GeoJsonBoundary,
  GeoLifecycleStatus,
  OperatingHoursConfig,
  StoreAssignmentStatus,
} from './geoTypes.js';
import {
  boundariesInteriorOverlap,
  validateAndNormalizeBoundaryGeoJson,
} from './polygonValidator.js';

export type QueryRunner = pg.Pool | pg.PoolClient;

export interface GeoActorContext {
  actorId: string;
  actorRole?: string;
  ipAddress?: string;
}

const VALID_LIFECYCLE_STATUSES = new Set<GeoLifecycleStatus>(['DRAFT', 'ACTIVE', 'SUSPENDED', 'INACTIVE']);
const VALID_ASSIGNMENT_STATUSES = new Set<StoreAssignmentStatus>(['ACTIVE', 'PAUSED', 'INACTIVE']);

export function isPgMemRunner(runner?: QueryRunner): boolean {
  const target = runner || getPool();
  return Boolean((target as any)?.__pgMemDb || (getPool() as any)?.__pgMemDb);
}

export function parseGeoJsonValue(raw: unknown): GeoJsonBoundary | null {
  if (!raw) return null;
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw) as GeoJsonBoundary;
    } catch {
      return null;
    }
  }
  if (typeof raw === 'object') {
    return raw as GeoJsonBoundary;
  }
  return null;
}

export class GeoAdminService {
  /**
   * Verifies PostGIS availability when running on real PostgreSQL 16+.
   * Never silently falls back to inaccurate TS spatial logic on PostgreSQL.
   */
  public async checkPostGisAvailable(runnerOverride?: QueryRunner): Promise<boolean> {
    const runner = runnerOverride || getPool();
    if (isPgMemRunner(runner)) {
      return false;
    }
    const extRes = await runner.query(
      `SELECT 1 FROM pg_extension WHERE extname = 'postgis' LIMIT 1`
    );
    if (extRes.rowCount === 0) {
      throw new GeoError(
        'POSTGIS_UNAVAILABLE',
        'PostGIS spatial extension is required on PostgreSQL for geographic boundary operations.',
        503,
        'TEMPORARILY_UNAVAILABLE'
      );
    }
    return true;
  }

  /**
   * Determines whether Sprint 16.5 hierarchical geographic serviceability enforcement is active.
   * Enforcement is active whenever explicit env flag is enabled or at least one city/delivery_area exists.
   * Existing non-geo regression suites with empty cities/delivery_areas remain backwards-compatible,
   * while explicit /serviceability/check always evaluates real boundaries cleanly.
   */
  public async isGeographyEnforcementActive(runnerOverride?: QueryRunner): Promise<boolean> {
    if (process.env.GEO_ENFORCE_SERVICEABILITY === 'true') {
      return true;
    }
    const runner = runnerOverride || getPool();
    try {
      const res = await runner.query(
        `SELECT (
           EXISTS (SELECT 1 FROM cities LIMIT 1) OR
           EXISTS (SELECT 1 FROM delivery_areas LIMIT 1)
         ) AS has_geo`
      );
      return Boolean(res.rows[0]?.has_geo);
    } catch (err: any) {
      // Allow pre-035 isolated schema migration tests to run without crashing
      if (err?.code === '42P01') {
        return false;
      }
      throw err;
    }
  }

  public async recordGeoAudit(
    runner: QueryRunner,
    params: {
      eventType: string;
      entityType:
        | 'CITY'
        | 'OPERATIONAL_ZONE'
        | 'DELIVERY_AREA'
        | 'BOUNDARY_VERSION'
        | 'STORE_ASSIGNMENT'
        | 'SERVICEABILITY_CHECK'
        | 'ORDER_CHECKOUT';
      entityId: string;
      actor: GeoActorContext;
      previousState?: Record<string, unknown> | null;
      newState?: Record<string, unknown> | null;
      reason?: string;
    }
  ): Promise<void> {
    await runner.query(
      `INSERT INTO geographic_audit_events (
         event_type, entity_type, entity_id, actor_id, actor_role, previous_state, new_state, reason, ip_address
       ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9)`,
      [
        params.eventType,
        params.entityType,
        params.entityId,
        params.actor.actorId,
        params.actor.actorRole || null,
        params.previousState ? JSON.stringify(params.previousState) : null,
        params.newState ? JSON.stringify(params.newState) : null,
        params.reason || null,
        params.actor.ipAddress || null,
      ]
    );

    try {
      await recordAuditEvent({
        actorId: params.actor.actorId,
        actorType: 'ADMIN',
        action: params.eventType,
        entityType: params.entityType,
        entityId: params.entityId,
        oldState: params.previousState || undefined,
        newState: params.newState || undefined,
        ipAddress: params.actor.ipAddress,
        poolOverride: runner,
      });
    } catch {
      // Primary audit record is durably written in geographic_audit_events inside the transaction
    }
  }

  private assertValidLifecycleStatus(status: unknown): GeoLifecycleStatus {
    const upper = String(status || '').toUpperCase() as GeoLifecycleStatus;
    if (!VALID_LIFECYCLE_STATUSES.has(upper)) {
      throw new GeoError(
        'INVALID_STATUS',
        `Invalid geographic lifecycle status '${String(status)}'. Allowed: DRAFT, ACTIVE, SUSPENDED, INACTIVE.`,
        400
      );
    }
    return upper;
  }

  private assertValidCode(code: unknown, label: string): string {
    const clean = String(code || '').trim().toUpperCase();
    if (!/^[A-Z0-9_-]{2,64}$/.test(clean)) {
      throw new GeoError(
        'INVALID_CODE',
        `${label} code must be 2-64 alphanumeric characters, hyphens, or underscores.`,
        400
      );
    }
    return clean;
  }

  private async acquireCityOverlapLock(client: pg.PoolClient, cityId: string): Promise<void> {
    if (isPgMemRunner(client)) {
      return;
    }
    await client.query(
      `SELECT pg_advisory_xact_lock(hashtext('geo_city_overlap'), hashtext($1::text))`,
      [cityId]
    );
  }

  public async getZoneCityId(zoneId: string): Promise<string | null> {
    const pool = getPool();
    const res = await pool.query(`SELECT city_id FROM operational_zones WHERE id = $1`, [zoneId]);
    return res.rows[0]?.city_id || null;
  }

  public async getDeliveryAreaCityId(areaId: string): Promise<string | null> {
    const pool = getPool();
    const res = await pool.query(`SELECT city_id FROM delivery_areas WHERE id = $1`, [areaId]);
    return res.rows[0]?.city_id || null;
  }

  private async checkBoundaryInteriorOverlap(params: {
    client: pg.PoolClient;
    cityId: string;
    excludeAreaId?: string;
    candidateGeoJson: GeoJsonBoundary;
    allowOverlap: boolean;
    hasPostGis: boolean;
  }): Promise<void> {
    if (params.allowOverlap) {
      return;
    }

    const validated = validateAndNormalizeBoundaryGeoJson(params.candidateGeoJson);
    const excludeClause = params.excludeAreaId ? `AND da.id <> $2` : '';
    const baseParams: any[] = params.excludeAreaId ? [params.cityId, params.excludeAreaId] : [params.cityId];

    if (params.hasPostGis) {
      const multiJson = JSON.stringify(validated.normalizedMultiPolygon);
      const overlapRes = await params.client.query(
        `SELECT da.id, da.code, da.name
           FROM delivery_areas da
           JOIN geographic_boundary_versions gbv ON gbv.id = da.active_boundary_version_id
          WHERE da.city_id = $1
            ${excludeClause}
            AND da.status = 'ACTIVE'
            AND da.allow_overlap = FALSE
            AND gbv.geom IS NOT NULL
            AND ST_Intersects(
                  gbv.geom,
                  ST_Multi(ST_SetSRID(ST_GeomFromGeoJSON($${baseParams.length + 1}), 4326))
                )
            AND NOT ST_Touches(
                  gbv.geom,
                  ST_Multi(ST_SetSRID(ST_GeomFromGeoJSON($${baseParams.length + 1}), 4326))
                )
          LIMIT 5`,
        [...baseParams, multiJson]
      );
      if (overlapRes.rows.length > 0) {
        const hit = overlapRes.rows[0];
        throw new GeoError(
          'OVERLAPPING_DELIVERY_AREA',
          `Boundary overlaps existing active delivery area '${hit.code}' (${hit.name}) in the same city. Enable allowOverlap=true only for intentional precedence-ranked overlap.`,
          409,
          undefined,
          { conflictingAreaIds: overlapRes.rows.map((r: any) => r.id) }
        );
      }
      return;
    }

    const candidatesRes = await params.client.query(
      `SELECT da.id, da.code, da.name, gbv.geojson
         FROM delivery_areas da
         JOIN geographic_boundary_versions gbv ON gbv.id = da.active_boundary_version_id
        WHERE da.city_id = $1
          ${excludeClause}
          AND da.status = 'ACTIVE'
          AND da.allow_overlap = FALSE`,
      baseParams
    );

    for (const row of candidatesRes.rows) {
      const existingBoundary = parseGeoJsonValue(row.geojson);
      if (existingBoundary && boundariesInteriorOverlap(validated.geojson, existingBoundary)) {
        throw new GeoError(
          'OVERLAPPING_DELIVERY_AREA',
          `Boundary overlaps existing active delivery area '${row.code}' (${row.name}) in the same city. Enable allowOverlap=true only for intentional precedence-ranked overlap.`,
          409,
          undefined,
          { conflictingAreaIds: [row.id] }
        );
      }
    }
  }

  private async publishBoundaryVersionInTx(params: {
    client: pg.PoolClient;
    areaRow: any;
    boundary: unknown;
    reason?: string;
    actor: GeoActorContext;
    hasPostGis: boolean;
  }): Promise<any> {
    const validated = validateAndNormalizeBoundaryGeoJson(params.boundary);

    if (params.areaRow.status === 'ACTIVE' && !params.areaRow.allow_overlap) {
      await this.checkBoundaryInteriorOverlap({
        client: params.client,
        cityId: params.areaRow.city_id,
        excludeAreaId: params.areaRow.id,
        candidateGeoJson: validated.geojson,
        allowOverlap: false,
        hasPostGis: params.hasPostGis,
      });
    }

    const maxVerRes = await params.client.query(
      `SELECT COALESCE(MAX(version_number), 0)::int AS max_ver
         FROM geographic_boundary_versions
        WHERE delivery_area_id = $1`,
      [params.areaRow.id]
    );
    const nextVersionNumber = Number(maxVerRes.rows[0]?.max_ver || 0) + 1;

    const multiJson = JSON.stringify(validated.normalizedMultiPolygon);

    let insertedBoundary: any;
    if (params.hasPostGis) {
      const validityCheck = await params.client.query(
        `SELECT ST_IsValid(ST_Multi(ST_SetSRID(ST_GeomFromGeoJSON($1), 4326))) AS valid,
                ST_IsValidReason(ST_Multi(ST_SetSRID(ST_GeomFromGeoJSON($1), 4326))) AS reason`,
        [multiJson]
      );
      if (!validityCheck.rows[0]?.valid) {
        throw new GeoError(
          'INVALID_GEOMETRY_POSTGIS',
          `PostGIS rejected boundary geometry: ${validityCheck.rows[0]?.reason || 'invalid geometry'}`,
          400
        );
      }

      const insRes = await params.client.query(
        `INSERT INTO geographic_boundary_versions (
           delivery_area_id, version_number, geometry_type, geojson, geojson_sha256,
           bbox_min_lng, bbox_min_lat, bbox_max_lng, bbox_max_lat,
           centroid_lat, centroid_lng, vertex_count, polygon_count, hole_count,
           area_sq_meters, srid, is_valid, validation_notes, correction_applied, change_reason, created_by,
           geom, geog, centroid_geog
         )
         VALUES (
           $1, $2, $3, $4::jsonb, $5,
           $6, $7, $8, $9,
           $10, $11, $12, $13, $14,
           GREATEST(1, ST_Area(ST_Multi(ST_SetSRID(ST_GeomFromGeoJSON($17), 4326))::geography)),
           4326, TRUE, 'Validated by PostGIS ST_IsValid & server GeoJSON verifier', FALSE, $15, $16,
           ST_Multi(ST_SetSRID(ST_GeomFromGeoJSON($17), 4326)),
           ST_Multi(ST_SetSRID(ST_GeomFromGeoJSON($17), 4326))::geography,
           ST_Centroid(ST_Multi(ST_SetSRID(ST_GeomFromGeoJSON($17), 4326)))::geography
         )
         RETURNING id, delivery_area_id, version_number, geometry_type, geojson, geojson_sha256,
                   bbox_min_lng, bbox_min_lat, bbox_max_lng, bbox_max_lat, centroid_lat, centroid_lng,
                   vertex_count, polygon_count, hole_count, area_sq_meters, srid, change_reason, created_at`,
        [
          params.areaRow.id,
          nextVersionNumber,
          validated.geometryType,
          JSON.stringify(validated.geojson),
          validated.geojsonSha256,
          validated.bbox.minLng,
          validated.bbox.minLat,
          validated.bbox.maxLng,
          validated.bbox.maxLat,
          validated.centroid.lat,
          validated.centroid.lng,
          validated.vertexCount,
          validated.polygonCount,
          validated.holeCount,
          params.reason || null,
          params.actor.actorId,
          multiJson,
        ]
      );
      insertedBoundary = insRes.rows[0];
    } else {
      const insRes = await params.client.query(
        `INSERT INTO geographic_boundary_versions (
           delivery_area_id, version_number, geometry_type, geojson, geojson_sha256,
           bbox_min_lng, bbox_min_lat, bbox_max_lng, bbox_max_lat,
           centroid_lat, centroid_lng, vertex_count, polygon_count, hole_count,
           area_sq_meters, srid, is_valid, validation_notes, correction_applied, change_reason, created_by
         )
         VALUES (
           $1, $2, $3, $4::jsonb, $5,
           $6, $7, $8, $9,
           $10, $11, $12, $13, $14,
           $15, 4326, TRUE, 'Validated by server GeoJSON verifier (pg-mem mode)', FALSE, $16, $17
         )
         RETURNING id, delivery_area_id, version_number, geometry_type, geojson, geojson_sha256,
                   bbox_min_lng, bbox_min_lat, bbox_max_lng, bbox_max_lat, centroid_lat, centroid_lng,
                   vertex_count, polygon_count, hole_count, area_sq_meters, srid, change_reason, created_at`,
        [
          params.areaRow.id,
          nextVersionNumber,
          validated.geometryType,
          JSON.stringify(validated.geojson),
          validated.geojsonSha256,
          validated.bbox.minLng,
          validated.bbox.minLat,
          validated.bbox.maxLng,
          validated.bbox.maxLat,
          validated.centroid.lat,
          validated.centroid.lng,
          validated.vertexCount,
          validated.polygonCount,
          validated.holeCount,
          validated.areaSqMeters,
          params.reason || null,
          params.actor.actorId,
        ]
      );
      insertedBoundary = insRes.rows[0];
    }

    await params.client.query(
      `UPDATE delivery_areas
          SET active_boundary_version_id = $1,
              bbox_min_lat = $2,
              bbox_min_lng = $3,
              bbox_max_lat = $4,
              bbox_max_lng = $5,
              version = version + 1,
              updated_by = $6,
              updated_at = NOW()
        WHERE id = $7`,
      [
        insertedBoundary.id,
        validated.bbox.minLat,
        validated.bbox.minLng,
        validated.bbox.maxLat,
        validated.bbox.maxLng,
        params.actor.actorId,
        params.areaRow.id,
      ]
    );

    await this.recordGeoAudit(params.client, {
      eventType: 'BOUNDARY_VERSION_PUBLISHED',
      entityType: 'BOUNDARY_VERSION',
      entityId: insertedBoundary.id,
      actor: params.actor,
      previousState: params.areaRow.active_boundary_version_id
        ? { activeBoundaryVersionId: params.areaRow.active_boundary_version_id }
        : null,
      newState: {
        deliveryAreaId: params.areaRow.id,
        versionNumber: nextVersionNumber,
        geometryType: validated.geometryType,
        geojsonSha256: validated.geojsonSha256,
        vertexCount: validated.vertexCount,
        polygonCount: validated.polygonCount,
        holeCount: validated.holeCount,
      },
      reason: params.reason,
    });

    return insertedBoundary;
  }

  // =========================================================================
  // CITY OPERATIONS (Level 1)
  // =========================================================================

  public async createCity(
    input: {
      code: string;
      name: string;
      state: string;
      stateCode: string;
      countryCode?: string;
      timezone?: string;
      defaultSlaMinutes?: number;
      maxDeliveryDistanceMeters?: number;
      operatingHours?: OperatingHoursConfig;
      status?: GeoLifecycleStatus;
      metadata?: Record<string, unknown>;
    },
    actor: GeoActorContext
  ) {
    const code = this.assertValidCode(input.code, 'City');
    const name = String(input.name || '').trim();
    const state = String(input.state || '').trim();
    const stateCode = String(input.stateCode || '').trim();
    if (!name || !state || !stateCode) {
      throw new GeoError('MISSING_FIELDS', 'name, state, and stateCode are required for city creation.', 400);
    }
    const status = input.status ? this.assertValidLifecycleStatus(input.status) : 'DRAFT';

    const created = await transaction(async (client) => {
      const stateCheck = await client.query(
        `SELECT code FROM indian_states WHERE code = $1 LIMIT 1`,
        [stateCode]
      );
      if (stateCheck.rows.length === 0) {
        throw new GeoError('INVALID_STATE_CODE', `Indian state code '${stateCode}' does not exist.`, 400);
      }

      try {
        const res = await client.query(
          `INSERT INTO cities (
             code, name, state, state_code, country_code, timezone, status,
             default_sla_minutes, max_delivery_distance_meters, operating_hours, metadata,
             activated_at, created_by, updated_by
           ) VALUES (
             $1, $2, $3, $4, $5, $6, $7,
             $8, $9, $10::jsonb, $11::jsonb,
             $12, $13, $13
           )
           RETURNING *`,
          [
            code,
            name,
            state,
            stateCode,
            String(input.countryCode || 'IN').toUpperCase(),
            input.timezone || 'Asia/Kolkata',
            status,
            input.defaultSlaMinutes ?? 20,
            input.maxDeliveryDistanceMeters ?? 15000,
            JSON.stringify(
              input.operatingHours || { alwaysOpen: true, start: '06:00', end: '23:00', timezone: 'Asia/Kolkata' }
            ),
            JSON.stringify(input.metadata || {}),
            status === 'ACTIVE' ? new Date() : null,
            actor.actorId,
          ]
        );
        const city = res.rows[0];
        await this.recordGeoAudit(client, {
          eventType: 'CITY_CREATED',
          entityType: 'CITY',
          entityId: city.id,
          actor,
          previousState: null,
          newState: city,
        });
        return city;
      } catch (err: any) {
        if (err?.code === '23505') {
          throw new GeoError('CITY_CODE_EXISTS', `City with code '${code}' already exists.`, 409);
        }
        throw err;
      }
    });

    await bumpGeoCatalogVersion();
    return created;
  }

  public async listCities(filters?: { status?: string }) {
    const pool = getPool();
    const params: any[] = [];
    const where: string[] = [];
    if (filters?.status) {
      params.push(String(filters.status).toUpperCase());
      where.push(`status = $${params.length}`);
    }
    const sql = `SELECT * FROM cities ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC`;
    const res = await pool.query(sql, params);
    return res.rows;
  }

  public async getCityById(cityId: string) {
    const pool = getPool();
    const res = await pool.query(`SELECT * FROM cities WHERE id = $1`, [cityId]);
    return res.rows[0] || null;
  }

  public async updateCity(
    cityId: string,
    updates: {
      name?: string;
      timezone?: string;
      defaultSlaMinutes?: number;
      maxDeliveryDistanceMeters?: number;
      operatingHours?: OperatingHoursConfig;
      expectedVersion?: number;
      reason?: string;
    },
    actor: GeoActorContext
  ) {
    const updated = await transaction(async (client) => {
      const existingRes = await client.query(`SELECT * FROM cities WHERE id = $1 FOR UPDATE`, [cityId]);
      if (existingRes.rows.length === 0) {
        throw new GeoError('CITY_NOT_FOUND', `City '${cityId}' not found.`, 404);
      }
      const prev = existingRes.rows[0];
      if (updates.expectedVersion !== undefined && Number(prev.version) !== Number(updates.expectedVersion)) {
        throw new GeoError('VERSION_CONFLICT', 'City was modified concurrently. Refresh and retry.', 409);
      }

      const res = await client.query(
        `UPDATE cities
            SET name = COALESCE($2, name),
                timezone = COALESCE($3, timezone),
                default_sla_minutes = COALESCE($4, default_sla_minutes),
                max_delivery_distance_meters = COALESCE($5, max_delivery_distance_meters),
                operating_hours = COALESCE($6::jsonb, operating_hours),
                version = version + 1,
                updated_by = $7,
                updated_at = NOW()
          WHERE id = $1
          RETURNING *`,
        [
          cityId,
          updates.name !== undefined ? String(updates.name).trim() : null,
          updates.timezone ?? null,
          updates.defaultSlaMinutes ?? null,
          updates.maxDeliveryDistanceMeters ?? null,
          updates.operatingHours ? JSON.stringify(updates.operatingHours) : null,
          actor.actorId,
        ]
      );
      const next = res.rows[0];
      await this.recordGeoAudit(client, {
        eventType: 'CITY_UPDATED',
        entityType: 'CITY',
        entityId: cityId,
        actor,
        previousState: prev,
        newState: next,
        reason: updates.reason,
      });
      return next;
    });

    await bumpGeoCatalogVersion();
    return updated;
  }

  public async transitionCityStatus(
    cityId: string,
    params: { status: GeoLifecycleStatus; reason?: string; expectedVersion?: number },
    actor: GeoActorContext
  ) {
    const status = this.assertValidLifecycleStatus(params.status);
    const updated = await transaction(async (client) => {
      const existingRes = await client.query(`SELECT * FROM cities WHERE id = $1 FOR UPDATE`, [cityId]);
      if (existingRes.rows.length === 0) {
        throw new GeoError('CITY_NOT_FOUND', `City '${cityId}' not found.`, 404);
      }
      const prev = existingRes.rows[0];
      if (params.expectedVersion !== undefined && Number(prev.version) !== Number(params.expectedVersion)) {
        throw new GeoError('VERSION_CONFLICT', 'City was modified concurrently. Refresh and retry.', 409);
      }

      const now = new Date();
      const res = await client.query(
        `UPDATE cities
            SET status = $2,
                suspension_reason = $3,
                activated_at = COALESCE($4, activated_at),
                suspended_at = COALESCE($5, suspended_at),
                deactivated_at = COALESCE($6, deactivated_at),
                version = version + 1,
                updated_by = $7,
                updated_at = NOW()
          WHERE id = $1
          RETURNING *`,
        [
          cityId,
          status,
          status === 'SUSPENDED' ? params.reason || null : null,
          status === 'ACTIVE' ? now : null,
          status === 'SUSPENDED' ? now : null,
          status === 'INACTIVE' ? now : null,
          actor.actorId,
        ]
      );
      const next = res.rows[0];
      await this.recordGeoAudit(client, {
        eventType: 'CITY_STATUS_CHANGED',
        entityType: 'CITY',
        entityId: cityId,
        actor,
        previousState: { status: prev.status, version: prev.version },
        newState: { status: next.status, version: next.version },
        reason: params.reason,
      });
      return next;
    });

    await bumpGeoCatalogVersion();
    return updated;
  }

  // =========================================================================
  // OPERATIONAL ZONE OPERATIONS (Level 2)
  // =========================================================================

  public async createZone(
    input: {
      cityId: string;
      code: string;
      name: string;
      priority?: number;
      defaultSlaMinutes?: number | null;
      operatingHours?: OperatingHoursConfig;
      status?: GeoLifecycleStatus;
      metadata?: Record<string, unknown>;
    },
    actor: GeoActorContext
  ) {
    const code = this.assertValidCode(input.code, 'Operational zone');
    const name = String(input.name || '').trim();
    if (!input.cityId || !name) {
      throw new GeoError('MISSING_FIELDS', 'cityId and name are required.', 400);
    }
    const status = input.status ? this.assertValidLifecycleStatus(input.status) : 'DRAFT';

    const created = await transaction(async (client) => {
      const cityCheck = await client.query(`SELECT id FROM cities WHERE id = $1 FOR SHARE`, [input.cityId]);
      if (cityCheck.rows.length === 0) {
        throw new GeoError('CITY_NOT_FOUND', `Parent city '${input.cityId}' not found.`, 404);
      }

      try {
        const res = await client.query(
          `INSERT INTO operational_zones (
             city_id, code, name, status, priority, default_sla_minutes,
             operating_hours, metadata, activated_at, created_by, updated_by
           ) VALUES (
             $1, $2, $3, $4, $5, $6,
             $7::jsonb, $8::jsonb, $9, $10, $10
           )
           RETURNING *`,
          [
            input.cityId,
            code,
            name,
            status,
            input.priority ?? 100,
            input.defaultSlaMinutes ?? null,
            JSON.stringify(input.operatingHours || {}),
            JSON.stringify(input.metadata || {}),
            status === 'ACTIVE' ? new Date() : null,
            actor.actorId,
          ]
        );
        const zone = res.rows[0];
        await this.recordGeoAudit(client, {
          eventType: 'ZONE_CREATED',
          entityType: 'OPERATIONAL_ZONE',
          entityId: zone.id,
          actor,
          previousState: null,
          newState: zone,
        });
        return zone;
      } catch (err: any) {
        if (err?.code === '23505') {
          throw new GeoError('ZONE_CODE_EXISTS', `Operational zone '${code}' already exists in this city.`, 409);
        }
        throw err;
      }
    });

    await bumpGeoCatalogVersion();
    return created;
  }

  public async listZones(filters?: { cityId?: string; status?: string }) {
    const pool = getPool();
    const params: any[] = [];
    const where: string[] = [];
    if (filters?.cityId) {
      params.push(filters.cityId);
      where.push(`z.city_id = $${params.length}`);
    }
    if (filters?.status) {
      params.push(String(filters.status).toUpperCase());
      where.push(`z.status = $${params.length}`);
    }
    const res = await pool.query(
      `SELECT z.*, c.code AS city_code, c.name AS city_name, c.status AS city_status
         FROM operational_zones z
         JOIN cities c ON c.id = z.city_id
        ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY z.priority ASC, z.created_at DESC`,
      params
    );
    return res.rows;
  }

  public async updateZone(
    zoneId: string,
    updates: {
      name?: string;
      priority?: number;
      defaultSlaMinutes?: number | null;
      operatingHours?: OperatingHoursConfig;
      expectedVersion?: number;
      reason?: string;
    },
    actor: GeoActorContext
  ) {
    const updated = await transaction(async (client) => {
      const zoneMetaRes = await client.query(`SELECT city_id FROM operational_zones WHERE id = $1`, [zoneId]);
      if (zoneMetaRes.rows.length === 0) {
        throw new GeoError('ZONE_NOT_FOUND', `Operational zone '${zoneId}' not found.`, 404);
      }
      // Top-down lock order: cities (FOR SHARE) -> operational_zones (FOR UPDATE)
      await client.query(`SELECT id FROM cities WHERE id = $1 FOR SHARE`, [zoneMetaRes.rows[0].city_id]);
      const existingRes = await client.query(`SELECT * FROM operational_zones WHERE id = $1 FOR UPDATE`, [zoneId]);
      if (existingRes.rows.length === 0) {
        throw new GeoError('ZONE_NOT_FOUND', `Operational zone '${zoneId}' not found.`, 404);
      }
      const prev = existingRes.rows[0];
      if (updates.expectedVersion !== undefined && Number(prev.version) !== Number(updates.expectedVersion)) {
        throw new GeoError('VERSION_CONFLICT', 'Operational zone was modified concurrently. Refresh and retry.', 409);
      }

      const res = await client.query(
        `UPDATE operational_zones
            SET name = COALESCE($2, name),
                priority = COALESCE($3, priority),
                default_sla_minutes = COALESCE($4, default_sla_minutes),
                operating_hours = COALESCE($5::jsonb, operating_hours),
                version = version + 1,
                updated_by = $6,
                updated_at = NOW()
          WHERE id = $1
          RETURNING *`,
        [
          zoneId,
          updates.name !== undefined ? String(updates.name).trim() : null,
          updates.priority ?? null,
          updates.defaultSlaMinutes === undefined ? null : updates.defaultSlaMinutes,
          updates.operatingHours ? JSON.stringify(updates.operatingHours) : null,
          actor.actorId,
        ]
      );
      const next = res.rows[0];
      await this.recordGeoAudit(client, {
        eventType: 'ZONE_UPDATED',
        entityType: 'OPERATIONAL_ZONE',
        entityId: zoneId,
        actor,
        previousState: prev,
        newState: next,
        reason: updates.reason,
      });
      return next;
    });

    await bumpGeoCatalogVersion();
    return updated;
  }

  public async transitionZoneStatus(
    zoneId: string,
    params: { status: GeoLifecycleStatus; reason?: string; expectedVersion?: number },
    actor: GeoActorContext
  ) {
    const status = this.assertValidLifecycleStatus(params.status);
    const updated = await transaction(async (client) => {
      const zoneMetaRes = await client.query(`SELECT city_id FROM operational_zones WHERE id = $1`, [zoneId]);
      if (zoneMetaRes.rows.length === 0) {
        throw new GeoError('ZONE_NOT_FOUND', `Operational zone '${zoneId}' not found.`, 404);
      }
      await client.query(`SELECT id FROM cities WHERE id = $1 FOR SHARE`, [zoneMetaRes.rows[0].city_id]);
      const existingRes = await client.query(`SELECT * FROM operational_zones WHERE id = $1 FOR UPDATE`, [zoneId]);
      if (existingRes.rows.length === 0) {
        throw new GeoError('ZONE_NOT_FOUND', `Operational zone '${zoneId}' not found.`, 404);
      }
      const prev = existingRes.rows[0];
      if (params.expectedVersion !== undefined && Number(prev.version) !== Number(params.expectedVersion)) {
        throw new GeoError('VERSION_CONFLICT', 'Operational zone was modified concurrently. Refresh and retry.', 409);
      }

      const now = new Date();
      const res = await client.query(
        `UPDATE operational_zones
            SET status = $2,
                suspension_reason = $3,
                activated_at = COALESCE($4, activated_at),
                suspended_at = COALESCE($5, suspended_at),
                deactivated_at = COALESCE($6, deactivated_at),
                version = version + 1,
                updated_by = $7,
                updated_at = NOW()
          WHERE id = $1
          RETURNING *`,
        [
          zoneId,
          status,
          status === 'SUSPENDED' ? params.reason || null : null,
          status === 'ACTIVE' ? now : null,
          status === 'SUSPENDED' ? now : null,
          status === 'INACTIVE' ? now : null,
          actor.actorId,
        ]
      );
      const next = res.rows[0];
      await this.recordGeoAudit(client, {
        eventType: 'ZONE_STATUS_CHANGED',
        entityType: 'OPERATIONAL_ZONE',
        entityId: zoneId,
        actor,
        previousState: { status: prev.status, version: prev.version },
        newState: { status: next.status, version: next.version },
        reason: params.reason,
      });
      return next;
    });

    await bumpGeoCatalogVersion();
    return updated;
  }

  // =========================================================================
  // DELIVERY AREA & BOUNDARY VERSIONING OPERATIONS (Level 3)
  // =========================================================================

  public async createDeliveryArea(
    input: {
      cityId: string;
      zoneId: string;
      code: string;
      name: string;
      priority?: number;
      allowOverlap?: boolean;
      maxConcurrentOrders?: number | null;
      maxOrdersPerWindow?: number | null;
      windowMinutes?: number;
      baseSlaMinutes?: number;
      operatingHours?: OperatingHoursConfig;
      status?: GeoLifecycleStatus;
      boundary?: unknown;
      reason?: string;
      metadata?: Record<string, unknown>;
    },
    actor: GeoActorContext
  ) {
    const code = this.assertValidCode(input.code, 'Delivery area');
    const name = String(input.name || '').trim();
    if (!input.cityId || !input.zoneId || !name) {
      throw new GeoError('MISSING_FIELDS', 'cityId, zoneId, and name are required.', 400);
    }
    const status = input.status ? this.assertValidLifecycleStatus(input.status) : 'DRAFT';
    if (status === 'ACTIVE' && !input.boundary) {
      throw new GeoError(
        'BOUNDARY_REQUIRED_FOR_ACTIVATION',
        'Cannot create an ACTIVE delivery area without a valid polygon boundary.',
        400
      );
    }

    const created = await transaction(async (client) => {
      const hasPostGis = await this.checkPostGisAvailable(client);
      const cityCheck = await client.query(`SELECT id FROM cities WHERE id = $1 FOR SHARE`, [input.cityId]);
      if (cityCheck.rows.length === 0) {
        throw new GeoError('CITY_NOT_FOUND', `Parent city '${input.cityId}' not found.`, 404);
      }
      const zoneRes = await client.query(
        `SELECT id, city_id FROM operational_zones WHERE id = $1 FOR SHARE`,
        [input.zoneId]
      );
      if (zoneRes.rows.length === 0) {
        throw new GeoError('ZONE_NOT_FOUND', `Operational zone '${input.zoneId}' not found.`, 404);
      }
      if (zoneRes.rows[0].city_id !== input.cityId) {
        throw new GeoError(
          'CITY_ZONE_MISMATCH',
          'Operational zone does not belong to the specified cityId.',
          400
        );
      }
      if (status === 'ACTIVE' && !input.allowOverlap && input.boundary) {
        await this.acquireCityOverlapLock(client, input.cityId);
      }

      let insertedArea: any;
      try {
        const res = await client.query(
          `INSERT INTO delivery_areas (
             city_id, zone_id, code, name, status, priority, allow_overlap,
             max_concurrent_orders, max_orders_per_window, window_minutes, base_sla_minutes,
             operating_hours, metadata, activated_at, created_by, updated_by
           ) VALUES (
             $1, $2, $3, $4, $5, $6, $7,
             $8, $9, $10, $11,
             $12::jsonb, $13::jsonb, $14, $15, $15
           )
           RETURNING *`,
          [
            input.cityId,
            input.zoneId,
            code,
            name,
            status,
            input.priority ?? 100,
            Boolean(input.allowOverlap),
            input.maxConcurrentOrders ?? null,
            input.maxOrdersPerWindow ?? null,
            input.windowMinutes ?? 60,
            input.baseSlaMinutes ?? 20,
            JSON.stringify(input.operatingHours || {}),
            JSON.stringify(input.metadata || {}),
            status === 'ACTIVE' ? new Date() : null,
            actor.actorId,
          ]
        );
        insertedArea = res.rows[0];
      } catch (err: any) {
        if (err?.code === '23505') {
          throw new GeoError('DELIVERY_AREA_CODE_EXISTS', `Delivery area '${code}' already exists in this city.`, 409);
        }
        throw err;
      }

      let boundaryVersion: any = null;
      if (input.boundary) {
        boundaryVersion = await this.publishBoundaryVersionInTx({
          client,
          areaRow: insertedArea,
          boundary: input.boundary,
          reason: input.reason || 'Initial boundary publication',
          actor,
          hasPostGis,
        });
      }

      const reloadedRes = await client.query(`SELECT * FROM delivery_areas WHERE id = $1`, [insertedArea.id]);
      const finalArea = reloadedRes.rows[0];

      await this.recordGeoAudit(client, {
        eventType: 'DELIVERY_AREA_CREATED',
        entityType: 'DELIVERY_AREA',
        entityId: finalArea.id,
        actor,
        previousState: null,
        newState: finalArea,
        reason: input.reason,
      });

      return { deliveryArea: finalArea, boundaryVersion };
    });

    await bumpGeoCatalogVersion();
    return created;
  }

  public async publishBoundaryVersion(
    areaId: string,
    params: { boundary: unknown; reason?: string; expectedAreaVersion?: number },
    actor: GeoActorContext
  ) {
    const result = await transaction(async (client) => {
      const hasPostGis = await this.checkPostGisAvailable(client);
      const areaMetaRes = await client.query(`SELECT city_id, zone_id FROM delivery_areas WHERE id = $1`, [areaId]);
      if (areaMetaRes.rows.length === 0) {
        throw new GeoError('DELIVERY_AREA_NOT_FOUND', `Delivery area '${areaId}' not found.`, 404);
      }
      const meta = areaMetaRes.rows[0];
      await client.query(`SELECT id FROM cities WHERE id = $1 FOR SHARE`, [meta.city_id]);
      await client.query(`SELECT id FROM operational_zones WHERE id = $1 FOR SHARE`, [meta.zone_id]);
      await this.acquireCityOverlapLock(client, meta.city_id);

      const areaRes = await client.query(`SELECT * FROM delivery_areas WHERE id = $1 FOR UPDATE`, [areaId]);
      if (areaRes.rows.length === 0) {
        throw new GeoError('DELIVERY_AREA_NOT_FOUND', `Delivery area '${areaId}' not found.`, 404);
      }
      const area = areaRes.rows[0];
      if (
        params.expectedAreaVersion !== undefined &&
        Number(area.version) !== Number(params.expectedAreaVersion)
      ) {
        throw new GeoError(
          'VERSION_CONFLICT',
          'Delivery area was modified concurrently. Refresh area version and retry.',
          409
        );
      }

      const boundaryVersion = await this.publishBoundaryVersionInTx({
        client,
        areaRow: area,
        boundary: params.boundary,
        reason: params.reason,
        actor,
        hasPostGis,
      });

      const updatedArea = (await client.query(`SELECT * FROM delivery_areas WHERE id = $1`, [areaId])).rows[0];
      return { deliveryArea: updatedArea, boundaryVersion };
    });

    await bumpGeoCatalogVersion();
    return result;
  }

  public async updateDeliveryArea(
    areaId: string,
    updates: {
      name?: string;
      priority?: number;
      allowOverlap?: boolean;
      maxConcurrentOrders?: number | null;
      maxOrdersPerWindow?: number | null;
      windowMinutes?: number;
      baseSlaMinutes?: number;
      operatingHours?: OperatingHoursConfig;
      expectedVersion?: number;
      reason?: string;
    },
    actor: GeoActorContext
  ) {
    const updated = await transaction(async (client) => {
      const hasPostGis = await this.checkPostGisAvailable(client);
      const areaMetaRes = await client.query(`SELECT city_id, zone_id FROM delivery_areas WHERE id = $1`, [areaId]);
      if (areaMetaRes.rows.length === 0) {
        throw new GeoError('DELIVERY_AREA_NOT_FOUND', `Delivery area '${areaId}' not found.`, 404);
      }
      const meta = areaMetaRes.rows[0];
      await client.query(`SELECT id FROM cities WHERE id = $1 FOR SHARE`, [meta.city_id]);
      await client.query(`SELECT id FROM operational_zones WHERE id = $1 FOR SHARE`, [meta.zone_id]);
      await this.acquireCityOverlapLock(client, meta.city_id);

      const existingRes = await client.query(`SELECT * FROM delivery_areas WHERE id = $1 FOR UPDATE`, [areaId]);
      if (existingRes.rows.length === 0) {
        throw new GeoError('DELIVERY_AREA_NOT_FOUND', `Delivery area '${areaId}' not found.`, 404);
      }
      const prev = existingRes.rows[0];
      if (updates.expectedVersion !== undefined && Number(prev.version) !== Number(updates.expectedVersion)) {
        throw new GeoError(
          'VERSION_CONFLICT',
          'Delivery area was modified concurrently by another administrator.',
          409
        );
      }

      const nextAllowOverlap = updates.allowOverlap !== undefined ? updates.allowOverlap : prev.allow_overlap;
      if (prev.status === 'ACTIVE' && prev.active_boundary_version_id && !nextAllowOverlap) {
        const bRes = await client.query(
          `SELECT geojson FROM geographic_boundary_versions WHERE id = $1`,
          [prev.active_boundary_version_id]
        );
        const geojson = parseGeoJsonValue(bRes.rows[0]?.geojson);
        if (geojson) {
          await this.checkBoundaryInteriorOverlap({
            client,
            cityId: prev.city_id,
            excludeAreaId: areaId,
            candidateGeoJson: geojson,
            allowOverlap: false,
            hasPostGis,
          });
        }
      }

      const res = await client.query(
        `UPDATE delivery_areas
            SET name = COALESCE($2, name),
                priority = COALESCE($3, priority),
                allow_overlap = COALESCE($4, allow_overlap),
                max_concurrent_orders = $5,
                max_orders_per_window = $6,
                window_minutes = COALESCE($7, window_minutes),
                base_sla_minutes = COALESCE($8, base_sla_minutes),
                operating_hours = COALESCE($9::jsonb, operating_hours),
                version = version + 1,
                updated_by = $10,
                updated_at = NOW()
          WHERE id = $1
          RETURNING *`,
        [
          areaId,
          updates.name !== undefined ? String(updates.name).trim() : null,
          updates.priority ?? null,
          updates.allowOverlap ?? null,
          updates.maxConcurrentOrders === undefined ? prev.max_concurrent_orders : updates.maxConcurrentOrders,
          updates.maxOrdersPerWindow === undefined ? prev.max_orders_per_window : updates.maxOrdersPerWindow,
          updates.windowMinutes ?? null,
          updates.baseSlaMinutes ?? null,
          updates.operatingHours ? JSON.stringify(updates.operatingHours) : null,
          actor.actorId,
        ]
      );
      const next = res.rows[0];
      await this.recordGeoAudit(client, {
        eventType: 'DELIVERY_AREA_UPDATED',
        entityType: 'DELIVERY_AREA',
        entityId: areaId,
        actor,
        previousState: prev,
        newState: next,
        reason: updates.reason,
      });
      return next;
    });

    await bumpGeoCatalogVersion();
    return updated;
  }

  public async transitionDeliveryAreaStatus(
    areaId: string,
    params: { status: GeoLifecycleStatus; reason?: string; expectedVersion?: number },
    actor: GeoActorContext
  ) {
    const status = this.assertValidLifecycleStatus(params.status);
    const updated = await transaction(async (client) => {
      const hasPostGis = await this.checkPostGisAvailable(client);
      const areaMetaRes = await client.query(`SELECT city_id, zone_id FROM delivery_areas WHERE id = $1`, [areaId]);
      if (areaMetaRes.rows.length === 0) {
        throw new GeoError('DELIVERY_AREA_NOT_FOUND', `Delivery area '${areaId}' not found.`, 404);
      }
      const meta = areaMetaRes.rows[0];
      await client.query(`SELECT id FROM cities WHERE id = $1 FOR SHARE`, [meta.city_id]);
      await client.query(`SELECT id FROM operational_zones WHERE id = $1 FOR SHARE`, [meta.zone_id]);
      if (status === 'ACTIVE') {
        await this.acquireCityOverlapLock(client, meta.city_id);
      }

      const existingRes = await client.query(`SELECT * FROM delivery_areas WHERE id = $1 FOR UPDATE`, [areaId]);
      if (existingRes.rows.length === 0) {
        throw new GeoError('DELIVERY_AREA_NOT_FOUND', `Delivery area '${areaId}' not found.`, 404);
      }
      const prev = existingRes.rows[0];
      if (params.expectedVersion !== undefined && Number(prev.version) !== Number(params.expectedVersion)) {
        throw new GeoError(
          'VERSION_CONFLICT',
          'Delivery area was modified concurrently by another administrator.',
          409
        );
      }

      if (status === 'ACTIVE') {
        if (!prev.active_boundary_version_id) {
          throw new GeoError(
            'BOUNDARY_REQUIRED_FOR_ACTIVATION',
            'Cannot activate delivery area without an active validated boundary version.',
            400
          );
        }
        if (!prev.allow_overlap) {
          const bRes = await client.query(
            `SELECT geojson FROM geographic_boundary_versions WHERE id = $1`,
            [prev.active_boundary_version_id]
          );
          const geojson = parseGeoJsonValue(bRes.rows[0]?.geojson);
          if (geojson) {
            await this.checkBoundaryInteriorOverlap({
              client,
              cityId: prev.city_id,
              excludeAreaId: areaId,
              candidateGeoJson: geojson,
              allowOverlap: false,
              hasPostGis,
            });
          }
        }
      }

      const now = new Date();
      const res = await client.query(
        `UPDATE delivery_areas
            SET status = $2,
                suspension_reason = $3,
                activated_at = COALESCE($4, activated_at),
                suspended_at = COALESCE($5, suspended_at),
                deactivated_at = COALESCE($6, deactivated_at),
                version = version + 1,
                updated_by = $7,
                updated_at = NOW()
          WHERE id = $1
          RETURNING *`,
        [
          areaId,
          status,
          status === 'SUSPENDED' ? params.reason || null : null,
          status === 'ACTIVE' ? now : null,
          status === 'SUSPENDED' ? now : null,
          status === 'INACTIVE' ? now : null,
          actor.actorId,
        ]
      );
      const next = res.rows[0];
      await this.recordGeoAudit(client, {
        eventType: 'DELIVERY_AREA_STATUS_CHANGED',
        entityType: 'DELIVERY_AREA',
        entityId: areaId,
        actor,
        previousState: { status: prev.status, version: prev.version },
        newState: { status: next.status, version: next.version },
        reason: params.reason,
      });
      return next;
    });

    await bumpGeoCatalogVersion();
    return updated;
  }

  public async listDeliveryAreas(filters?: {
    cityId?: string;
    zoneId?: string;
    status?: string;
    scopedMerchantIds?: string[];
  }) {
    const pool = getPool();
    const params: any[] = [];
    const where: string[] = [];

    if (filters?.cityId) {
      params.push(filters.cityId);
      where.push(`da.city_id = $${params.length}`);
    }
    if (filters?.zoneId) {
      params.push(filters.zoneId);
      where.push(`da.zone_id = $${params.length}`);
    }
    if (filters?.status) {
      params.push(String(filters.status).toUpperCase());
      where.push(`da.status = $${params.length}`);
    }
    if (filters?.scopedMerchantIds) {
      if (filters.scopedMerchantIds.length === 0) {
        return [];
      }
      const scopeRes = await pool.query(
        `SELECT DISTINCT delivery_area_id
           FROM store_delivery_area_assignments
          WHERE merchant_id = ANY($1::uuid[])
            AND status <> 'INACTIVE'`,
        [filters.scopedMerchantIds]
      );
      const scopedAreaIds = scopeRes.rows.map((r: any) => r.delivery_area_id);
      if (scopedAreaIds.length === 0) {
        return [];
      }
      params.push(scopedAreaIds);
      where.push(`da.id = ANY($${params.length}::uuid[])`);
    }

    const res = await pool.query(
      `SELECT da.*,
              c.code AS city_code, c.name AS city_name, c.status AS city_status,
              z.code AS zone_code, z.name AS zone_name, z.status AS zone_status,
              gbv.version_number AS boundary_version_number,
              gbv.geometry_type AS boundary_geometry_type,
              gbv.area_sq_meters AS boundary_area_sq_meters
         FROM delivery_areas da
         JOIN cities c ON c.id = da.city_id
         JOIN operational_zones z ON z.id = da.zone_id
         LEFT JOIN geographic_boundary_versions gbv ON gbv.id = da.active_boundary_version_id
        ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY da.priority ASC, da.created_at DESC`,
      params
    );
    return res.rows;
  }

  public async getDeliveryAreaDetails(areaId: string, scopedMerchantIds?: string[]) {
    const pool = getPool();
    const areaRes = await pool.query(
      `SELECT da.*,
              c.code AS city_code, c.name AS city_name, c.status AS city_status,
              z.code AS zone_code, z.name AS zone_name, z.status AS zone_status
         FROM delivery_areas da
         JOIN cities c ON c.id = da.city_id
         JOIN operational_zones z ON z.id = da.zone_id
        WHERE da.id = $1`,
      [areaId]
    );
    if (areaRes.rows.length === 0) {
      throw new GeoError('DELIVERY_AREA_NOT_FOUND', `Delivery area '${areaId}' not found.`, 404);
    }

    if (scopedMerchantIds) {
      if (scopedMerchantIds.length === 0) {
        throw new GeoError('FORBIDDEN_AREA_ACCESS', 'You are not assigned to this delivery area.', 403);
      }
      const accessRes = await pool.query(
        `SELECT 1 FROM store_delivery_area_assignments
          WHERE delivery_area_id = $1
            AND merchant_id = ANY($2::uuid[])
            AND status <> 'INACTIVE'
          LIMIT 1`,
        [areaId, scopedMerchantIds]
      );
      if (accessRes.rows.length === 0) {
        throw new GeoError(
          'FORBIDDEN_AREA_ACCESS',
          'Access denied: Delivery area is not assigned to your merchant account.',
          403
        );
      }
    }

    const [boundariesRes, storesRes] = await Promise.all([
      pool.query(
        `SELECT id, version_number, geometry_type, geojson, geojson_sha256,
                bbox_min_lng, bbox_min_lat, bbox_max_lng, bbox_max_lat,
                centroid_lat, centroid_lng, vertex_count, polygon_count, hole_count,
                area_sq_meters, srid, change_reason, created_by, created_at
           FROM geographic_boundary_versions
          WHERE delivery_area_id = $1
          ORDER BY version_number DESC`,
        [areaId]
      ),
      this.listAreaStores(areaId, scopedMerchantIds),
    ]);

    return {
      deliveryArea: areaRes.rows[0],
      activeBoundary:
        boundariesRes.rows.find((b) => b.id === areaRes.rows[0].active_boundary_version_id) ||
        boundariesRes.rows[0] ||
        null,
      boundaryVersions: boundariesRes.rows,
      storeAssignments: storesRes,
    };
  }

  public async listBoundaryVersions(areaId: string, scopedMerchantIds?: string[]) {
    const details = await this.getDeliveryAreaDetails(areaId, scopedMerchantIds);
    return details.boundaryVersions;
  }

  // =========================================================================
  // STORE COVERAGE ASSIGNMENTS
  // =========================================================================

  public async assignStoreToDeliveryArea(
    input: {
      deliveryAreaId: string;
      merchantId: string;
      storeId?: string;
      priorityRank?: number;
      maxActiveOrdersOverride?: number | null;
      maxDeliveryDistanceMeters?: number | null;
      etaAdjustmentMinutes?: number;
      status?: StoreAssignmentStatus;
    },
    actor: GeoActorContext
  ) {
    const status = input.status ? String(input.status).toUpperCase() as StoreAssignmentStatus : 'ACTIVE';
    if (!VALID_ASSIGNMENT_STATUSES.has(status)) {
      throw new GeoError('INVALID_STATUS', 'Store assignment status must be ACTIVE, PAUSED, or INACTIVE.', 400);
    }

    const assignment = await transaction(async (client) => {
      const areaRes = await client.query(`SELECT id, city_id FROM delivery_areas WHERE id = $1 FOR SHARE`, [input.deliveryAreaId]);
      if (areaRes.rows.length === 0) {
        throw new GeoError('DELIVERY_AREA_NOT_FOUND', `Delivery area '${input.deliveryAreaId}' not found.`, 404);
      }

      const merchRes = await client.query(`SELECT id, status FROM merchants WHERE id = $1 FOR SHARE`, [input.merchantId]);
      if (merchRes.rows.length === 0) {
        throw new GeoError('MERCHANT_NOT_FOUND', `Merchant '${input.merchantId}' not found.`, 404);
      }

      let resolvedStoreId = input.storeId || null;
      if (resolvedStoreId) {
        const storeRes = await client.query(
          `SELECT id FROM merchant_stores WHERE id = $1 AND merchant_id = $2`,
          [resolvedStoreId, input.merchantId]
        );
        if (storeRes.rows.length === 0) {
          throw new GeoError(
            'INVALID_STORE_MERCHANT_MISMATCH',
            'Specified storeId does not belong to the specified merchantId.',
            400
          );
        }
      } else {
        const defaultStoreRes = await client.query(
          `SELECT id FROM merchant_stores WHERE merchant_id = $1 ORDER BY is_primary DESC, created_at ASC LIMIT 1`,
          [input.merchantId]
        );
        resolvedStoreId = defaultStoreRes.rows[0]?.id || null;
      }

      const res = await client.query(
        `INSERT INTO store_delivery_area_assignments (
           delivery_area_id, merchant_id, store_id, status, priority_rank,
           max_active_orders_override, max_delivery_distance_meters, eta_adjustment_minutes,
           assigned_by, updated_by
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9)
         ON CONFLICT (delivery_area_id, merchant_id) DO UPDATE SET
           store_id = COALESCE(EXCLUDED.store_id, store_delivery_area_assignments.store_id),
           status = EXCLUDED.status,
           priority_rank = EXCLUDED.priority_rank,
           max_active_orders_override = EXCLUDED.max_active_orders_override,
           max_delivery_distance_meters = EXCLUDED.max_delivery_distance_meters,
           eta_adjustment_minutes = EXCLUDED.eta_adjustment_minutes,
           updated_by = EXCLUDED.updated_by,
           updated_at = NOW()
         RETURNING *`,
        [
          input.deliveryAreaId,
          input.merchantId,
          resolvedStoreId,
          status,
          input.priorityRank ?? 100,
          input.maxActiveOrdersOverride ?? null,
          input.maxDeliveryDistanceMeters ?? null,
          input.etaAdjustmentMinutes ?? 0,
          actor.actorId,
        ]
      );
      const row = res.rows[0];
      await this.recordGeoAudit(client, {
        eventType: 'STORE_ASSIGNED_TO_DELIVERY_AREA',
        entityType: 'STORE_ASSIGNMENT',
        entityId: row.id,
        actor,
        previousState: null,
        newState: row,
      });
      return row;
    });

    await bumpGeoCatalogVersion();
    return assignment;
  }

  public async updateStoreAssignment(
    deliveryAreaId: string,
    merchantId: string,
    updates: {
      status?: StoreAssignmentStatus;
      priorityRank?: number;
      maxActiveOrdersOverride?: number | null;
      maxDeliveryDistanceMeters?: number | null;
      etaAdjustmentMinutes?: number;
      reason?: string;
    },
    actor: GeoActorContext
  ) {
    if (updates.status && !VALID_ASSIGNMENT_STATUSES.has(updates.status)) {
      throw new GeoError('INVALID_STATUS', 'Store assignment status must be ACTIVE, PAUSED, or INACTIVE.', 400);
    }

    const updated = await transaction(async (client) => {
      await client.query(`SELECT id FROM delivery_areas WHERE id = $1 FOR SHARE`, [deliveryAreaId]);
      const prevRes = await client.query(
        `SELECT * FROM store_delivery_area_assignments
          WHERE delivery_area_id = $1 AND merchant_id = $2
          FOR UPDATE`,
        [deliveryAreaId, merchantId]
      );
      if (prevRes.rows.length === 0) {
        throw new GeoError(
          'STORE_ASSIGNMENT_NOT_FOUND',
          'Store assignment does not exist for this delivery area.',
          404
        );
      }
      await client.query(`SELECT id FROM merchants WHERE id = $1 FOR SHARE`, [merchantId]);
      const prev = prevRes.rows[0];
      const res = await client.query(
        `UPDATE store_delivery_area_assignments
            SET status = COALESCE($3, status),
                priority_rank = COALESCE($4, priority_rank),
                max_active_orders_override = $5,
                max_delivery_distance_meters = $6,
                eta_adjustment_minutes = COALESCE($7, eta_adjustment_minutes),
                updated_by = $8,
                updated_at = NOW()
          WHERE delivery_area_id = $1 AND merchant_id = $2
          RETURNING *`,
        [
          deliveryAreaId,
          merchantId,
          updates.status ?? null,
          updates.priorityRank ?? null,
          updates.maxActiveOrdersOverride === undefined ? prev.max_active_orders_override : updates.maxActiveOrdersOverride,
          updates.maxDeliveryDistanceMeters === undefined
            ? prev.max_delivery_distance_meters
            : updates.maxDeliveryDistanceMeters,
          updates.etaAdjustmentMinutes ?? null,
          actor.actorId,
        ]
      );
      const next = res.rows[0];
      await this.recordGeoAudit(client, {
        eventType: 'STORE_ASSIGNMENT_UPDATED',
        entityType: 'STORE_ASSIGNMENT',
        entityId: next.id,
        actor,
        previousState: prev,
        newState: next,
        reason: updates.reason,
      });
      return next;
    });

    await bumpGeoCatalogVersion();
    return updated;
  }

  public async removeStoreAssignment(
    deliveryAreaId: string,
    merchantId: string,
    actor: GeoActorContext,
    reason?: string
  ) {
    // Soft-deactivate rather than hard DELETE to comply with qcom_app_runtime least-privilege grants
    return this.updateStoreAssignment(
      deliveryAreaId,
      merchantId,
      { status: 'INACTIVE', reason: reason || 'Store coverage assignment deactivated' },
      actor
    );
  }

  public async listAreaStores(deliveryAreaId: string, scopedMerchantIds?: string[]) {
    const pool = getPool();
    const params: any[] = [deliveryAreaId];
    let scopeFilter = '';
    if (scopedMerchantIds) {
      if (scopedMerchantIds.length === 0) return [];
      params.push(scopedMerchantIds);
      scopeFilter = `AND sdaa.merchant_id = ANY($${params.length}::uuid[])`;
    }

    const res = await pool.query(
      `SELECT sdaa.*, m.merchant_code, m.name AS merchant_name, m.status AS merchant_status,
              m.is_online, m.is_paused, m.latitude, m.longitude,
              ms.store_code, ms.store_name, ms.is_primary AS store_is_primary
         FROM store_delivery_area_assignments sdaa
         JOIN merchants m ON m.id = sdaa.merchant_id
         LEFT JOIN merchant_stores ms ON ms.id = sdaa.store_id
        WHERE sdaa.delivery_area_id = $1
          ${scopeFilter}
        ORDER BY sdaa.priority_rank ASC, sdaa.created_at ASC`,
      params
    );
    return res.rows;
  }

  public async getDeliveryAreaStats(filters?: { cityId?: string; deliveryAreaId?: string }) {
    const pool = getPool();
    const params: any[] = [];
    const where: string[] = [];
    if (filters?.cityId) {
      params.push(filters.cityId);
      where.push(`da.city_id = $${params.length}`);
    }
    if (filters?.deliveryAreaId) {
      params.push(filters.deliveryAreaId);
      where.push(`da.id = $${params.length}`);
    }

    const areasRes = await pool.query(
      `SELECT da.id, da.code, da.name, da.status, da.city_id, da.zone_id,
              da.max_concurrent_orders, da.max_orders_per_window, da.window_minutes,
              da.base_sla_minutes, da.version,
              c.code AS city_code, c.status AS city_status,
              z.code AS zone_code, z.status AS zone_status,
              gbv.version_number AS boundary_version_number
         FROM delivery_areas da
         JOIN cities c ON c.id = da.city_id
         JOIN operational_zones z ON z.id = da.zone_id
         LEFT JOIN geographic_boundary_versions gbv ON gbv.id = da.active_boundary_version_id
        ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY da.priority ASC, da.code ASC`,
      params
    );

    if (areasRes.rows.length === 0) {
      return [];
    }

    const areaIds = areasRes.rows.map((r) => r.id);
    const [ordersRes, storesRes] = await Promise.all([
      pool.query(
        `SELECT resolved_delivery_area_id, status
           FROM orders
          WHERE resolved_delivery_area_id = ANY($1::uuid[])`,
        [areaIds]
      ),
      pool.query(
        `SELECT delivery_area_id, status
           FROM store_delivery_area_assignments
          WHERE delivery_area_id = ANY($1::uuid[])`,
        [areaIds]
      ),
    ]);

    const activeOrdersByArea = new Map<string, number>();
    const totalOrdersByArea = new Map<string, number>();
    for (const o of ordersRes.rows) {
      const aid = o.resolved_delivery_area_id;
      totalOrdersByArea.set(aid, (totalOrdersByArea.get(aid) || 0) + 1);
      if (!['delivered', 'cancelled', 'returned', 'refunded'].includes(String(o.status))) {
        activeOrdersByArea.set(aid, (activeOrdersByArea.get(aid) || 0) + 1);
      }
    }

    const activeStoresByArea = new Map<string, number>();
    for (const s of storesRes.rows) {
      if (s.status === 'ACTIVE') {
        activeStoresByArea.set(s.delivery_area_id, (activeStoresByArea.get(s.delivery_area_id) || 0) + 1);
      }
    }

    return areasRes.rows.map((a) => ({
      deliveryAreaId: a.id,
      code: a.code,
      name: a.name,
      status: a.status,
      cityId: a.city_id,
      cityCode: a.city_code,
      cityStatus: a.city_status,
      zoneId: a.zone_id,
      zoneCode: a.zone_code,
      zoneStatus: a.zone_status,
      boundaryVersionNumber: a.boundary_version_number ? Number(a.boundary_version_number) : null,
      activeOrdersCount: activeOrdersByArea.get(a.id) || 0,
      totalHistoricalOrdersCount: totalOrdersByArea.get(a.id) || 0,
      maxConcurrentOrders: a.max_concurrent_orders !== null ? Number(a.max_concurrent_orders) : null,
      maxOrdersPerWindow: a.max_orders_per_window !== null ? Number(a.max_orders_per_window) : null,
      windowMinutes: Number(a.window_minutes),
      activeAssignedStoresCount: activeStoresByArea.get(a.id) || 0,
    }));
  }
}

export const geoAdminService = new GeoAdminService();
