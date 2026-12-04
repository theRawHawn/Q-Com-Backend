import pg from 'pg';
import { getPool } from '../../database/connection.js';
import {
  geoAdminService,
  isPgMemRunner,
  parseGeoJsonValue,
  QueryRunner,
} from './geoAdminService.js';
import {
  getCachedServiceability,
  getGeoCatalogVersion,
  setCachedServiceability,
} from './geoCache.js';
import {
  CandidateStoreOption,
  GeoError,
  GeoLifecycleStatus,
  OperatingHoursConfig,
  ServiceabilityCheckResult,
  ServiceabilityReasonCode,
  ServiceabilitySnapshot,
} from './geoTypes.js';
import {
  assertValidCoordinatePair,
  haversineDistanceMeters,
  isPointInGeoJsonInclusive,
} from './polygonValidator.js';

export interface CheckServiceabilityInput {
  latitude: number;
  longitude: number;
  merchantId?: string;
  storeId?: string;
  items?: Array<{ productId: string; quantity: number }>;
  userId?: string;
  bypassCache?: boolean;
  isCheckout?: boolean;
}

export interface AssertCheckoutServiceableParams {
  client: pg.PoolClient;
  latitude: number;
  longitude: number;
  merchantId?: string;
  storeId?: string;
  userId?: string;
  items?: Array<{ productId: string; quantity: number }>;
  expectedDeliveryAreaId?: string | null;
  expectedBoundaryVersionId?: string | null;
  expectedMerchantId?: string | null;
}

function getTimeHHMMInTimezone(timezone: string, now: Date): string {
  try {
    const formatter = new Intl.DateTimeFormat('en-GB', {
      timeZone: timezone || 'Asia/Kolkata',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
    const parts = formatter.formatToParts(now);
    const hour = parts.find((p) => p.type === 'hour')?.value || '00';
    const minute = parts.find((p) => p.type === 'minute')?.value || '00';
    return `${hour === '24' ? '00' : hour}:${minute}`;
  } catch {
    return '12:00';
  }
}

export function isWithinOperatingHours(
  rawHours: unknown,
  defaultTimezone: string,
  now: Date = new Date()
): boolean {
  if (!rawHours || typeof rawHours !== 'object') return true;
  const hours = rawHours as OperatingHoursConfig;
  if (hours.alwaysOpen === true) return true;
  if (!hours.start || !hours.end) return true;

  const currentHHMM = getTimeHHMMInTimezone(hours.timezone || defaultTimezone, now);
  if (hours.start <= hours.end) {
    return currentHHMM >= hours.start && currentHHMM <= hours.end;
  }
  // Overnight window (e.g., 22:00 - 06:00)
  return currentHHMM >= hours.start || currentHHMM <= hours.end;
}

export class ServiceabilityService {
  private buildFailureResult(params: {
    lat: number;
    lng: number;
    reasonCode: ServiceabilityReasonCode;
    message: string;
    postgisVerified: boolean;
    areaRow?: any;
    candidateStores?: CandidateStoreOption[];
  }): ServiceabilityCheckResult {
    const a = params.areaRow;
    const nowIso = new Date().toISOString();
    const snapshot: ServiceabilitySnapshot = {
      checkedAt: nowIso,
      latitude: params.lat,
      longitude: params.lng,
      serviceable: false,
      reasonCode: params.reasonCode,
      cityId: a?.city_id || null,
      cityCode: a?.city_code || null,
      cityName: a?.city_name || null,
      cityStatus: (a?.city_status as GeoLifecycleStatus) || null,
      zoneId: a?.zone_id || null,
      zoneCode: a?.zone_code || null,
      zoneName: a?.zone_name || null,
      zoneStatus: (a?.zone_status as GeoLifecycleStatus) || null,
      deliveryAreaId: a?.id || null,
      deliveryAreaCode: a?.code || null,
      deliveryAreaName: a?.name || null,
      deliveryAreaStatus: (a?.status as GeoLifecycleStatus) || null,
      deliveryAreaVersion: a?.version ? Number(a.version) : null,
      boundaryVersionId: a?.active_boundary_version_id || null,
      boundaryVersionNumber: a?.boundary_version_number ? Number(a.boundary_version_number) : null,
      selectedMerchantId: null,
      selectedStoreId: null,
      distanceMeters: null,
      estimatedEtaMinutes: null,
      postgisVerified: params.postgisVerified,
    };

    return {
      serviceable: false,
      reasonCode: params.reasonCode,
      message: params.message,
      city: a?.city_id
        ? {
            id: a.city_id,
            code: a.city_code,
            name: a.city_name,
            stateCode: a.city_state_code,
            status: a.city_status,
          }
        : null,
      operationalZone: a?.zone_id
        ? {
            id: a.zone_id,
            code: a.zone_code,
            name: a.zone_name,
            status: a.zone_status,
          }
        : null,
      deliveryArea: a?.id
        ? {
            id: a.id,
            code: a.code,
            name: a.name,
            status: a.status,
            version: Number(a.version),
            boundaryVersionId: a.active_boundary_version_id,
            boundaryVersionNumber: Number(a.boundary_version_number),
            baseSlaMinutes: Number(a.base_sla_minutes || 20),
          }
        : null,
      selectedStore: null,
      candidateStores: params.candidateStores || [],
      snapshot,
      cacheHit: false,
    };
  }

  private async findMatchingAreasForPoint(
    runner: QueryRunner,
    lat: number,
    lng: number,
    hasPostGis: boolean
  ): Promise<any[]> {
    if (hasPostGis) {
      const res = await runner.query(
        `SELECT da.id, da.city_id, da.zone_id, da.code, da.name, da.status,
                da.priority, da.allow_overlap, da.active_boundary_version_id,
                da.max_concurrent_orders, da.max_orders_per_window, da.window_minutes,
                da.base_sla_minutes, da.operating_hours AS area_operating_hours, da.version,
                c.code AS city_code, c.name AS city_name, c.state_code AS city_state_code,
                c.status AS city_status, c.timezone AS city_timezone,
                c.max_delivery_distance_meters AS city_max_distance_meters,
                c.operating_hours AS city_operating_hours,
                z.code AS zone_code, z.name AS zone_name, z.status AS zone_status,
                z.operating_hours AS zone_operating_hours,
                gbv.version_number AS boundary_version_number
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
        [lat, lng]
      );
      return res.rows;
    }

    // pg-mem test adapter only (blocked on PostgreSQL if PostGIS is missing)
    const res = await runner.query(
      `SELECT da.id, da.city_id, da.zone_id, da.code, da.name, da.status,
              da.priority, da.allow_overlap, da.active_boundary_version_id,
              da.max_concurrent_orders, da.max_orders_per_window, da.window_minutes,
              da.base_sla_minutes, da.operating_hours AS area_operating_hours, da.version,
              da.bbox_min_lat, da.bbox_max_lat, da.bbox_min_lng, da.bbox_max_lng,
              c.code AS city_code, c.name AS city_name, c.state_code AS city_state_code,
              c.status AS city_status, c.timezone AS city_timezone,
              c.max_delivery_distance_meters AS city_max_distance_meters,
              c.operating_hours AS city_operating_hours,
              z.code AS zone_code, z.name AS zone_name, z.status AS zone_status,
              z.operating_hours AS zone_operating_hours,
              gbv.version_number AS boundary_version_number,
              gbv.geojson
         FROM delivery_areas da
         JOIN cities c ON c.id = da.city_id
         JOIN operational_zones z ON z.id = da.zone_id
         JOIN geographic_boundary_versions gbv ON gbv.id = da.active_boundary_version_id
        WHERE (da.bbox_min_lat IS NULL OR ($1 >= da.bbox_min_lat AND $1 <= da.bbox_max_lat AND $2 >= da.bbox_min_lng AND $2 <= da.bbox_max_lng))`,
      [lat, lng]
    );

    const matched: any[] = [];
    for (const row of res.rows) {
      const geojson = parseGeoJsonValue(row.geojson);
      if (geojson && isPointInGeoJsonInclusive(lng, lat, geojson)) {
        matched.push(row);
      }
    }

    matched.sort((a, b) => {
      const aActive = a.city_status === 'ACTIVE' && a.zone_status === 'ACTIVE' && a.status === 'ACTIVE' ? 0 : 1;
      const bActive = b.city_status === 'ACTIVE' && b.zone_status === 'ACTIVE' && b.status === 'ACTIVE' ? 0 : 1;
      if (aActive !== bActive) return aActive - bActive;
      const prioDiff = Number(a.priority) - Number(b.priority);
      if (prioDiff !== 0) return prioDiff;
      return String(a.id).localeCompare(String(b.id));
    });

    return matched.slice(0, 10);
  }

  private async evaluateCapacityForArea(runner: QueryRunner, areaRow: any): Promise<{ ok: boolean; reason?: string }> {
    if (areaRow.max_concurrent_orders !== null && areaRow.max_concurrent_orders !== undefined) {
      const maxConc = Number(areaRow.max_concurrent_orders);
      const activeRes = await runner.query(
        `SELECT COUNT(*)::int AS cnt
           FROM orders
          WHERE resolved_delivery_area_id = $1
            AND status <> 'delivered'
            AND status <> 'cancelled'
            AND status <> 'returned'
            AND status <> 'refunded'`,
        [areaRow.id]
      );
      const activeCnt = Number(activeRes.rows[0]?.cnt || 0);
      if (activeCnt >= maxConc) {
        return {
          ok: false,
          reason: `Delivery area '${areaRow.name}' has reached its active concurrent order limit (${activeCnt}/${maxConc}).`,
        };
      }
    }

    if (areaRow.max_orders_per_window !== null && areaRow.max_orders_per_window !== undefined) {
      const maxWin = Number(areaRow.max_orders_per_window);
      const windowMin = Number(areaRow.window_minutes || 60);
      const windowStart = new Date(Date.now() - windowMin * 60_000);
      const winRes = await runner.query(
        `SELECT COUNT(*)::int AS cnt
           FROM orders
          WHERE resolved_delivery_area_id = $1
            AND status <> 'cancelled'
            AND created_at >= $2`,
        [areaRow.id, windowStart]
      );
      const winCnt = Number(winRes.rows[0]?.cnt || 0);
      if (winCnt >= maxWin) {
        return {
          ok: false,
          reason: `Delivery area '${areaRow.name}' has reached its ${windowMin}-minute order intake limit (${winCnt}/${maxWin}).`,
        };
      }
    }

    return { ok: true };
  }

  private async evaluateCandidateStores(params: {
    runner: QueryRunner;
    areaRow: any;
    lat: number;
    lng: number;
    hasPostGis: boolean;
    requestedMerchantId?: string;
    requestedStoreId?: string;
    items?: Array<{ productId: string; quantity: number }>;
    lockRows?: boolean;
  }): Promise<{
    selectedStore: CandidateStoreOption | null;
    candidateStores: CandidateStoreOption[];
    rejectionReason?: string;
    hasTransientCapacityRejection?: boolean;
  }> {
    const { runner, areaRow, lat, lng, hasPostGis } = params;

    if (params.lockRows) {
      // Deterministic lock order: store_delivery_area_assignments (FOR SHARE) -> merchants (FOR SHARE / FOR NO KEY UPDATE)
      const sdaaLockRes = await runner.query(
        `SELECT merchant_id, max_active_orders_override
           FROM store_delivery_area_assignments
          WHERE delivery_area_id = $1
            AND status = 'ACTIVE'
          ORDER BY merchant_id ASC
          FOR SHARE`,
        [areaRow.id]
      );
      if (sdaaLockRes.rows.length > 0) {
        const distinctMerchantIds = Array.from(
          new Set(sdaaLockRes.rows.map((r: any) => String(r.merchant_id)))
        ).sort();
        const needsCapSerialize = sdaaLockRes.rows.some(
          (r: any) => r.max_active_orders_override !== null && r.max_active_orders_override !== undefined
        );
        const merchantLockMode = needsCapSerialize ? 'FOR NO KEY UPDATE' : 'FOR SHARE';
        await runner.query(
          `SELECT id
             FROM merchants
            WHERE id = ANY($1::uuid[])
            ORDER BY id ASC
            ${merchantLockMode}`,
          [distinctMerchantIds]
        );
      }
    }

    const distanceExpr = hasPostGis
      ? `CASE
           WHEN m.latitude IS NOT NULL AND m.longitude IS NOT NULL THEN
             ROUND(ST_Distance(
               COALESCE(m.geog, ST_SetSRID(ST_MakePoint(m.longitude::double precision, m.latitude::double precision), 4326)::geography),
               ST_SetSRID(ST_MakePoint($3, $2), 4326)::geography
             ))::int
           ELSE 0
         END`
      : `0`;

    const queryParams = hasPostGis ? [areaRow.id, lat, lng] : [areaRow.id];
    const storeRes = await runner.query(
      `SELECT sdaa.id AS assignment_id, sdaa.merchant_id, sdaa.store_id, sdaa.status AS assignment_status,
              sdaa.priority_rank, sdaa.max_active_orders_override, sdaa.max_delivery_distance_meters,
              sdaa.eta_adjustment_minutes,
              m.merchant_code, m.name AS merchant_name, m.status AS merchant_status,
              m.is_online, m.is_paused, m.latitude, m.longitude, m.service_radius_meters,
              ms.store_code, ms.store_name, ms.is_primary AS store_is_primary,
              ${distanceExpr} AS postgis_distance_meters
         FROM store_delivery_area_assignments sdaa
         JOIN merchants m ON m.id = sdaa.merchant_id
         LEFT JOIN merchant_stores ms ON ms.id = sdaa.store_id
        WHERE sdaa.delivery_area_id = $1
          AND sdaa.status = 'ACTIVE'
        ORDER BY sdaa.priority_rank ASC, sdaa.merchant_id ASC`,
      queryParams
    );

    if (storeRes.rows.length === 0) {
      return {
        selectedStore: null,
        candidateStores: [],
        rejectionReason: `No active stores are currently assigned to delivery area '${areaRow.name}'.`,
      };
    }

    const candidateMerchantIds = storeRes.rows.map((r: any) => r.merchant_id);

    // Preload active orders count for candidates with max_active_orders_override
    const activeOrdersByMerchant = new Map<string, number>();
    const cappedMerchantIds = Array.from(
      new Set(
        storeRes.rows
          .filter((r: any) => r.max_active_orders_override !== null && r.max_active_orders_override !== undefined)
          .map((r: any) => String(r.merchant_id))
      )
    );
    if (cappedMerchantIds.length > 0) {
      if (isPgMemRunner(runner)) {
        for (const merchantId of cappedMerchantIds) {
          const ordRes = await runner.query(
            `SELECT COUNT(*)::int AS cnt
               FROM orders
              WHERE merchant_id = $1
                AND status <> 'delivered'
                AND status <> 'cancelled'
                AND status <> 'returned'
                AND status <> 'refunded'`,
            [merchantId]
          );
          activeOrdersByMerchant.set(merchantId, Number(ordRes.rows[0]?.cnt || 0));
        }
      } else {
        const ordRes = await runner.query(
          `SELECT merchant_id, COUNT(*)::int AS cnt
             FROM orders
            WHERE merchant_id = ANY($1::uuid[])
              AND status <> 'delivered'
              AND status <> 'cancelled'
              AND status <> 'returned'
              AND status <> 'refunded'
            GROUP BY merchant_id`,
          [cappedMerchantIds]
        );
        for (const r of ordRes.rows) {
          activeOrdersByMerchant.set(r.merchant_id, Number(r.cnt || 0));
        }
      }
    }

    // Preload inventory eligibility if items array is supplied
    const requiredItems = (params.items || []).filter((i) => i.productId && Number(i.quantity) > 0);
    const inventoryByMerchant = new Map<string, Map<string, { available: number; isAvailable: boolean }>>();
    if (requiredItems.length > 0) {
      const productIds = Array.from(new Set(requiredItems.map((i) => i.productId)));
      const invRes = await runner.query(
        `SELECT merchant_id, product_id, stock_count, COALESCE(reserved_count, 0) AS reserved_count, is_available
           FROM store_inventory
          WHERE merchant_id = ANY($1::uuid[])
            AND product_id = ANY($2::uuid[])`,
        [candidateMerchantIds, productIds]
      );
      for (const row of invRes.rows) {
        if (!inventoryByMerchant.has(row.merchant_id)) {
          inventoryByMerchant.set(row.merchant_id, new Map());
        }
        inventoryByMerchant.get(row.merchant_id)!.set(row.product_id, {
          available: Number(row.stock_count) - Number(row.reserved_count || 0),
          isAvailable: Boolean(row.is_available),
        });
      }
    }

    const candidateStores: Array<CandidateStoreOption & { _eligible: boolean; _ineligibleReason?: string }> = [];

    for (const r of storeRes.rows) {
      const distanceMeters = hasPostGis
        ? Number(r.postgis_distance_meters || 0)
        : r.latitude !== null && r.longitude !== null
          ? haversineDistanceMeters(lat, lng, Number(r.latitude), Number(r.longitude))
          : 0;

      const maxAllowedDist = Number(
        r.max_delivery_distance_meters ?? areaRow.city_max_distance_meters ?? 15000
      );

      const activeCnt = activeOrdersByMerchant.get(r.merchant_id) || 0;
      const maxStoreOrders =
        r.max_active_orders_override !== null && r.max_active_orders_override !== undefined
          ? Number(r.max_active_orders_override)
          : null;
      const capacityAvailable = maxStoreOrders === null ? true : activeCnt < maxStoreOrders;

      let inventoryEligible = true;
      if (requiredItems.length > 0) {
        const mInv = inventoryByMerchant.get(r.merchant_id);
        for (const reqItem of requiredItems) {
          const entry = mInv?.get(reqItem.productId);
          if (!entry || !entry.isAvailable || entry.available < reqItem.quantity) {
            inventoryEligible = false;
            break;
          }
        }
      }

      const merchantOperational =
        r.merchant_status === 'ACTIVE' &&
        r.is_online !== false &&
        r.is_paused !== true;

      const storeMatch = !params.requestedStoreId || r.store_id === params.requestedStoreId;
      const distanceOk = distanceMeters <= maxAllowedDist;
      const eligible = merchantOperational && distanceOk && capacityAvailable && inventoryEligible && storeMatch;

      let ineligibleReason: string | undefined;
      if (!merchantOperational) ineligibleReason = 'Assigned store is currently offline, paused, or inactive.';
      else if (!storeMatch) ineligibleReason = 'Requested store does not match assigned store coverage.';
      else if (!distanceOk) ineligibleReason = `Address exceeds store maximum delivery distance (${distanceMeters}m > ${maxAllowedDist}m).`;
      else if (!capacityAvailable) ineligibleReason = 'Assigned store has reached its active order capacity.';
      else if (!inventoryEligible) ineligibleReason = 'Assigned store lacks sufficient stock for requested cart items.';

      const baseSla = Number(areaRow.base_sla_minutes || 20);
      const etaAdj = Number(r.eta_adjustment_minutes || 0);
      const estimatedEtaMinutes = Math.max(5, baseSla + etaAdj + Math.round(distanceMeters / 500));

      candidateStores.push({
        merchantId: r.merchant_id,
        merchantCode: r.merchant_code,
        merchantName: r.merchant_name,
        storeId: r.store_id || null,
        storeCode: r.store_code || null,
        storeName: r.store_name || null,
        priorityRank: Number(r.priority_rank),
        distanceMeters,
        estimatedEtaMinutes,
        activeOrdersCount: activeCnt,
        maxActiveOrdersLimit: maxStoreOrders,
        inventoryEligible,
        capacityAvailable,
        _eligible: eligible,
        _ineligibleReason: ineligibleReason,
      });
    }

    // Deterministic store ranking: eligible first, inventory, capacity, priority_rank ASC, distance ASC, merchantId ASC
    candidateStores.sort((a, b) => {
      if (a._eligible !== b._eligible) return a._eligible ? -1 : 1;
      if (a.inventoryEligible !== b.inventoryEligible) return a.inventoryEligible ? -1 : 1;
      if (a.capacityAvailable !== b.capacityAvailable) return a.capacityAvailable ? -1 : 1;
      if (a.priorityRank !== b.priorityRank) return a.priorityRank - b.priorityRank;
      if (a.distanceMeters !== b.distanceMeters) return a.distanceMeters - b.distanceMeters;
      return a.merchantId.localeCompare(b.merchantId);
    });

    const sanitized: CandidateStoreOption[] = candidateStores.map(({ _eligible, _ineligibleReason, ...rest }) => rest);

    if (params.requestedMerchantId) {
      const matchedReq = candidateStores.find((c) => c.merchantId === params.requestedMerchantId);
      if (!matchedReq) {
        return {
          selectedStore: null,
          candidateStores: sanitized,
          rejectionReason: `Requested merchant is not assigned to serve delivery area '${areaRow.name}'.`,
        };
      }
      if (!matchedReq._eligible) {
        return {
          selectedStore: null,
          candidateStores: sanitized,
          rejectionReason: matchedReq._ineligibleReason || 'Requested store is unavailable for this delivery area.',
        };
      }
      const { _eligible, _ineligibleReason, ...cleanSelected } = matchedReq;
      return {
        selectedStore: cleanSelected,
        candidateStores: sanitized,
      };
    }

    const firstEligible = candidateStores.find((c) => c._eligible);
    if (!firstEligible) {
      return {
        selectedStore: null,
        candidateStores: sanitized,
        rejectionReason:
          candidateStores[0]?._ineligibleReason ||
          `No eligible store is currently available to fulfil this order in '${areaRow.name}'.`,
        hasTransientCapacityRejection: candidateStores.some((c) => !c.capacityAvailable),
      };
    }

    const { _eligible, _ineligibleReason, ...cleanSelected } = firstEligible;
    return {
      selectedStore: cleanSelected,
      candidateStores: sanitized,
    };
  }

  public async checkServiceability(
    input: CheckServiceabilityInput,
    runnerOverride?: QueryRunner
  ): Promise<ServiceabilityCheckResult> {
    const { lat, lng } = assertValidCoordinatePair(input.latitude, input.longitude);
    const runner = runnerOverride || getPool();
    const hasPostGis = await geoAdminService.checkPostGisAvailable(runner);

    const canUseCache =
      !input.bypassCache &&
      !input.isCheckout &&
      !input.storeId &&
      (!input.items || input.items.length === 0);

    const readVersion = canUseCache ? await getGeoCatalogVersion() : undefined;
    if (canUseCache) {
      const cached = await getCachedServiceability(lat, lng, input.merchantId || null, readVersion);
      if (cached) {
        return cached;
      }
    }

    const matchingAreas = await this.findMatchingAreasForPoint(runner, lat, lng, hasPostGis);

    if (matchingAreas.length === 0) {
      const outResult = this.buildFailureResult({
        lat,
        lng,
        reasonCode: 'OUTSIDE_SERVICE_AREA',
        message: 'Delivery is not available at this location yet.',
        postgisVerified: hasPostGis,
      });
      if (canUseCache) {
        await setCachedServiceability(lat, lng, input.merchantId || null, outResult, readVersion);
      }
      return outResult;
    }

    const primary = matchingAreas[0];

    if (primary.city_status !== 'ACTIVE') {
      const res = this.buildFailureResult({
        lat,
        lng,
        reasonCode: 'CITY_NOT_ACTIVE',
        message: `Service in city '${primary.city_name}' is currently ${primary.city_status.toLowerCase()}.`,
        postgisVerified: hasPostGis,
        areaRow: primary,
      });
      if (canUseCache) await setCachedServiceability(lat, lng, input.merchantId || null, res, readVersion);
      return res;
    }

    if (primary.zone_status !== 'ACTIVE') {
      const res = this.buildFailureResult({
        lat,
        lng,
        reasonCode: 'ZONE_INACTIVE',
        message: `Operational zone '${primary.zone_name}' is currently ${primary.zone_status.toLowerCase()}.`,
        postgisVerified: hasPostGis,
        areaRow: primary,
      });
      if (canUseCache) await setCachedServiceability(lat, lng, input.merchantId || null, res, readVersion);
      return res;
    }

    if (primary.status !== 'ACTIVE') {
      const res = this.buildFailureResult({
        lat,
        lng,
        reasonCode: 'DELIVERY_AREA_INACTIVE',
        message: `Delivery area '${primary.name}' is currently ${primary.status.toLowerCase()}.`,
        postgisVerified: hasPostGis,
        areaRow: primary,
      });
      if (canUseCache) await setCachedServiceability(lat, lng, input.merchantId || null, res, readVersion);
      return res;
    }

    const tz = primary.city_timezone || 'Asia/Kolkata';
    if (
      !isWithinOperatingHours(primary.city_operating_hours, tz) ||
      !isWithinOperatingHours(primary.zone_operating_hours, tz) ||
      !isWithinOperatingHours(primary.area_operating_hours, tz)
    ) {
      const res = this.buildFailureResult({
        lat,
        lng,
        reasonCode: 'TEMPORARILY_UNAVAILABLE',
        message: `Delivery area '${primary.name}' is currently outside operating hours.`,
        postgisVerified: hasPostGis,
        areaRow: primary,
      });
      return res;
    }

    const capacityCheck = await this.evaluateCapacityForArea(runner, primary);
    if (!capacityCheck.ok) {
      return this.buildFailureResult({
        lat,
        lng,
        reasonCode: 'DELIVERY_CAPACITY_EXHAUSTED',
        message: capacityCheck.reason || 'Delivery capacity is currently exhausted for this area.',
        postgisVerified: hasPostGis,
        areaRow: primary,
      });
    }

    const storeEval = await this.evaluateCandidateStores({
      runner,
      areaRow: primary,
      lat,
      lng,
      hasPostGis,
      requestedMerchantId: input.merchantId,
      requestedStoreId: input.storeId,
      items: input.items,
    });

    if (!storeEval.selectedStore) {
      const res = this.buildFailureResult({
        lat,
        lng,
        reasonCode: 'STORE_UNAVAILABLE',
        message: storeEval.rejectionReason || 'No eligible store is currently available for this address.',
        postgisVerified: hasPostGis,
        areaRow: primary,
        candidateStores: storeEval.candidateStores,
      });
      if (canUseCache && !storeEval.hasTransientCapacityRejection) {
        await setCachedServiceability(lat, lng, input.merchantId || null, res, readVersion);
      }
      return res;
    }

    const sel = storeEval.selectedStore;
    const nowIso = new Date().toISOString();
    const snapshot: ServiceabilitySnapshot = {
      checkedAt: nowIso,
      latitude: lat,
      longitude: lng,
      serviceable: true,
      reasonCode: 'SERVICEABLE',
      cityId: primary.city_id,
      cityCode: primary.city_code,
      cityName: primary.city_name,
      cityStatus: primary.city_status,
      zoneId: primary.zone_id,
      zoneCode: primary.zone_code,
      zoneName: primary.zone_name,
      zoneStatus: primary.zone_status,
      deliveryAreaId: primary.id,
      deliveryAreaCode: primary.code,
      deliveryAreaName: primary.name,
      deliveryAreaStatus: primary.status,
      deliveryAreaVersion: Number(primary.version),
      boundaryVersionId: primary.active_boundary_version_id,
      boundaryVersionNumber: Number(primary.boundary_version_number),
      selectedMerchantId: sel.merchantId,
      selectedStoreId: sel.storeId,
      distanceMeters: sel.distanceMeters,
      estimatedEtaMinutes: sel.estimatedEtaMinutes,
      postgisVerified: hasPostGis,
    };

    const okResult: ServiceabilityCheckResult = {
      serviceable: true,
      reasonCode: 'SERVICEABLE',
      message: `Address is serviceable under '${primary.name}' via '${sel.merchantName}'.`,
      city: {
        id: primary.city_id,
        code: primary.city_code,
        name: primary.city_name,
        stateCode: primary.city_state_code,
        status: primary.city_status,
      },
      operationalZone: {
        id: primary.zone_id,
        code: primary.zone_code,
        name: primary.zone_name,
        status: primary.zone_status,
      },
      deliveryArea: {
        id: primary.id,
        code: primary.code,
        name: primary.name,
        status: primary.status,
        version: Number(primary.version),
        boundaryVersionId: primary.active_boundary_version_id,
        boundaryVersionNumber: Number(primary.boundary_version_number),
        baseSlaMinutes: Number(primary.base_sla_minutes || 20),
      },
      selectedStore: sel,
      candidateStores: storeEval.candidateStores,
      snapshot,
      cacheHit: false,
    };

    if (canUseCache) {
      await setCachedServiceability(lat, lng, input.merchantId || null, okResult, readVersion);
    }

    return okResult;
  }

  /**
   * Authoritative anti-TOCTOU checkout verification executed inside the order creation transaction.
   * Locks the resolved delivery_area row (single-table FOR UPDATE), re-verifies PostGIS ST_Covers,
   * re-verifies active city/zone/area hierarchy, checks capacity & boundary drift, and verifies store assignment.
   */
  public async assertCheckoutServiceable(
    params: AssertCheckoutServiceableParams
  ): Promise<ServiceabilityCheckResult> {
    const { client, latitude, longitude } = params;
    const { lat, lng } = assertValidCoordinatePair(latitude, longitude);
    const hasPostGis = await geoAdminService.checkPostGisAvailable(client);

    // 1. Initial uncached lookup inside transaction to identify candidate area
    const initial = await this.checkServiceability(
      {
        latitude: lat,
        longitude: lng,
        merchantId: params.merchantId,
        storeId: params.storeId,
        items: params.items,
        userId: params.userId,
        bypassCache: true,
        isCheckout: true,
      },
      client
    );

    if (!initial.deliveryArea) {
      throw new GeoError(
        initial.reasonCode,
        initial.message,
        422,
        initial.reasonCode
      );
    }

    // 2. Top-down parent-child deterministic lock order:
    // cities (FOR SHARE) -> operational_zones (FOR SHARE) -> delivery_areas (FOR UPDATE)
    if (initial.city?.id) {
      await client.query(`SELECT id FROM cities WHERE id = $1 FOR SHARE`, [initial.city.id]);
    }
    if (initial.operationalZone?.id) {
      await client.query(`SELECT id FROM operational_zones WHERE id = $1 FOR SHARE`, [initial.operationalZone.id]);
    }
    const lockAreaRes = await client.query(
      `SELECT * FROM delivery_areas WHERE id = $1 FOR UPDATE`,
      [initial.deliveryArea.id]
    );
    if (lockAreaRes.rows.length === 0) {
      throw new GeoError('DELIVERY_AREA_INACTIVE', 'Delivery area no longer exists.', 422, 'DELIVERY_AREA_INACTIVE');
    }
    const lockedArea = lockAreaRes.rows[0];

    // 3. Verify quote consistency / boundary drift before committing checkout
    if (params.expectedDeliveryAreaId && params.expectedDeliveryAreaId !== lockedArea.id) {
      throw new GeoError(
        'SERVICEABILITY_CHANGED_REQUOTE_REQUIRED',
        'Delivery area assignment changed after quote generation. Please refresh checkout calculation.',
        409,
        'OUTSIDE_SERVICE_AREA'
      );
    }
    if (
      params.expectedBoundaryVersionId &&
      params.expectedBoundaryVersionId !== lockedArea.active_boundary_version_id
    ) {
      throw new GeoError(
        'SERVICEABILITY_CHANGED_REQUOTE_REQUIRED',
        'Delivery boundary version changed after quote generation. Please recalculate checkout.',
        409,
        'OUTSIDE_SERVICE_AREA'
      );
    }
    if (
      params.expectedMerchantId &&
      initial.selectedStore &&
      params.expectedMerchantId !== initial.selectedStore.merchantId
    ) {
      throw new GeoError(
        'SERVICEABILITY_CHANGED_REQUOTE_REQUIRED',
        'Selected fulfilling store changed after quote generation. Please recalculate checkout.',
        409,
        'STORE_UNAVAILABLE'
      );
    }

    // 4. Re-read parent city, zone & active boundary under lock and re-verify PostGIS ST_Covers
    const hierRes = await client.query(
      `SELECT c.status AS city_status, c.name AS city_name, c.timezone AS city_timezone,
              c.operating_hours AS city_operating_hours, c.max_delivery_distance_meters AS city_max_distance_meters,
              c.code AS city_code, c.state_code AS city_state_code,
              z.status AS zone_status, z.name AS zone_name, z.code AS zone_code,
              z.operating_hours AS zone_operating_hours,
              gbv.id AS boundary_id, gbv.version_number AS boundary_version_number, gbv.geojson
         FROM cities c
         JOIN operational_zones z ON z.id = $2
         LEFT JOIN geographic_boundary_versions gbv ON gbv.id = $3
        WHERE c.id = $1`,
      [lockedArea.city_id, lockedArea.zone_id, lockedArea.active_boundary_version_id]
    );
    const hier = hierRes.rows[0];
    if (!hier || hier.city_status !== 'ACTIVE') {
      throw new GeoError('CITY_NOT_ACTIVE', 'City is not active for checkout.', 422, 'CITY_NOT_ACTIVE');
    }
    if (hier.zone_status !== 'ACTIVE') {
      throw new GeoError('ZONE_INACTIVE', 'Operational zone is not active for checkout.', 422, 'ZONE_INACTIVE');
    }
    if (lockedArea.status !== 'ACTIVE') {
      throw new GeoError(
        'DELIVERY_AREA_INACTIVE',
        `Delivery area '${lockedArea.name}' is currently ${lockedArea.status.toLowerCase()}.`,
        422,
        'DELIVERY_AREA_INACTIVE'
      );
    }
    if (!hier.boundary_id) {
      throw new GeoError('DELIVERY_AREA_INACTIVE', 'Delivery area has no active boundary.', 422, 'DELIVERY_AREA_INACTIVE');
    }

    const lockedTz = hier.city_timezone || 'Asia/Kolkata';
    if (
      !isWithinOperatingHours(hier.city_operating_hours, lockedTz) ||
      !isWithinOperatingHours(hier.zone_operating_hours, lockedTz) ||
      !isWithinOperatingHours(lockedArea.operating_hours, lockedTz)
    ) {
      throw new GeoError(
        'TEMPORARILY_UNAVAILABLE',
        `Delivery area '${lockedArea.name}' is currently outside operating hours.`,
        422,
        'TEMPORARILY_UNAVAILABLE'
      );
    }

    if (hasPostGis) {
      const covRes = await client.query(
        `SELECT ST_Covers(geom, ST_SetSRID(ST_MakePoint($3, $2), 4326)) AS covered
           FROM geographic_boundary_versions
          WHERE id = $1 AND geom IS NOT NULL`,
        [hier.boundary_id, lat, lng]
      );
      if (!covRes.rows[0]?.covered) {
        throw new GeoError(
          'OUTSIDE_SERVICE_AREA',
          'Delivery coordinates are outside the current active boundary for this area.',
          422,
          'OUTSIDE_SERVICE_AREA'
        );
      }
    } else if (!isPgMemRunner(client)) {
      throw new GeoError('POSTGIS_UNAVAILABLE', 'PostGIS extension required.', 503, 'TEMPORARILY_UNAVAILABLE');
    } else {
      const gj = parseGeoJsonValue(hier.geojson);
      if (!gj || !isPointInGeoJsonInclusive(lng, lat, gj)) {
        throw new GeoError(
          'OUTSIDE_SERVICE_AREA',
          'Delivery coordinates are outside the current active boundary for this area.',
          422,
          'OUTSIDE_SERVICE_AREA'
        );
      }
    }

    if (!initial.serviceable || !initial.selectedStore) {
      throw new GeoError(
        initial.reasonCode,
        initial.message,
        422,
        initial.reasonCode
      );
    }

    // 5. Re-check capacity strictly under delivery_areas FOR UPDATE lock
    const lockedCap = await this.evaluateCapacityForArea(client, lockedArea);
    if (!lockedCap.ok) {
      throw new GeoError(
        'DELIVERY_CAPACITY_EXHAUSTED',
        lockedCap.reason || 'Delivery capacity limit reached.',
        422,
        'DELIVERY_CAPACITY_EXHAUSTED'
      );
    }

    // 6. Re-evaluate candidate stores under lock (sdaa FOR SHARE -> merchants FOR SHARE / FOR NO KEY UPDATE)
    const mergedAreaRow = {
      ...lockedArea,
      ...hier,
      area_operating_hours: lockedArea.operating_hours,
    };
    const finalStores = await this.evaluateCandidateStores({
      runner: client,
      areaRow: mergedAreaRow,
      lat,
      lng,
      hasPostGis,
      requestedMerchantId: params.merchantId || initial.selectedStore.merchantId,
      requestedStoreId: params.storeId,
      items: params.items,
      lockRows: true,
    });

    if (!finalStores.selectedStore) {
      throw new GeoError(
        'STORE_UNAVAILABLE',
        finalStores.rejectionReason || 'Selected store is no longer available.',
        422,
        'STORE_UNAVAILABLE'
      );
    }

    if (params.expectedMerchantId && params.expectedMerchantId !== finalStores.selectedStore.merchantId) {
      throw new GeoError(
        'SERVICEABILITY_CHANGED_REQUOTE_REQUIRED',
        'Selected fulfilling store changed after quote generation. Please recalculate checkout.',
        409,
        'STORE_UNAVAILABLE'
      );
    }

    const sel = finalStores.selectedStore;
    const lockedBoundaryVersionNumber = Number(hier.boundary_version_number || initial.deliveryArea.boundaryVersionNumber);
    const syncedSnapshot: ServiceabilitySnapshot = {
      ...initial.snapshot,
      checkedAt: new Date().toISOString(),
      deliveryAreaVersion: Number(lockedArea.version),
      boundaryVersionId: hier.boundary_id,
      boundaryVersionNumber: lockedBoundaryVersionNumber,
      selectedMerchantId: sel.merchantId,
      selectedStoreId: sel.storeId,
      distanceMeters: sel.distanceMeters,
      estimatedEtaMinutes: sel.estimatedEtaMinutes,
      postgisVerified: hasPostGis,
    };

    return {
      ...initial,
      deliveryArea: {
        ...initial.deliveryArea,
        status: lockedArea.status,
        version: Number(lockedArea.version),
        boundaryVersionId: hier.boundary_id,
        boundaryVersionNumber: lockedBoundaryVersionNumber,
        baseSlaMinutes: Number(lockedArea.base_sla_minutes || initial.deliveryArea.baseSlaMinutes),
      },
      selectedStore: sel,
      candidateStores: finalStores.candidateStores,
      snapshot: syncedSnapshot,
    };
  }
}

export const serviceabilityService = new ServiceabilityService();
