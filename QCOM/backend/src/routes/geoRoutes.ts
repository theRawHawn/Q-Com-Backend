import { Router, Request, Response, NextFunction } from 'express';
import { authenticate, optionalAuthenticate } from '../middleware/auth.js';
import { requireRole } from '../middleware/rbac.js';
import {
  geoAdminMutationRateLimiter,
  serviceabilityCheckRateLimiter,
} from '../middleware/rateLimiter.js';
import { geoAdminService } from '../modules/geo/geoAdminService.js';
import { GeoError } from '../modules/geo/geoTypes.js';
import {
  GEO_MAX_PAYLOAD_BYTES,
  validateAndNormalizeBoundaryGeoJson,
} from '../modules/geo/polygonValidator.js';
import { serviceabilityService } from '../modules/geo/serviceabilityService.js';

export const serviceabilityRouter = Router();
export const geoAdminRouter = Router();

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isStoreScopedActor(req: Request): boolean {
  if (!req.auth || req.auth.isSuperAdmin) return false;
  const roles = req.auth.roles || [];
  if (roles.some((r) => ['SUPER_ADMIN', 'OPERATIONS', 'ADMIN', 'DISPATCHER'].includes(r))) {
    return false;
  }
  return roles.some((r) => ['STORE_OWNER', 'STORE_MANAGER'].includes(r));
}

function getAllowedCityScope(req: Request): string[] | null {
  const scope = (req.auth as any)?.allowedCityIds;
  if (Array.isArray(scope) && !req.auth?.isSuperAdmin && !req.auth?.roles?.includes('SUPER_ADMIN')) {
    return scope.map(String);
  }
  return null;
}

function assertUuidParam(res: Response, value: unknown, fieldName: string): value is string {
  if (typeof value !== 'string' || !UUID_REGEX.test(value)) {
    res.status(400).json({
      success: false,
      error: 'INVALID_ID',
      message: `${fieldName} must be a valid UUID.`,
    });
    return false;
  }
  return true;
}

async function enforceZoneCityScope(req: Request, res: Response, zoneId: string): Promise<boolean> {
  if (!assertUuidParam(res, zoneId, 'zoneId')) return false;
  const cityScope = getAllowedCityScope(req);
  if (!cityScope) return true;
  const zoneCityId = await geoAdminService.getZoneCityId(zoneId);
  if (!zoneCityId) {
    res.status(404).json({ success: false, error: 'ZONE_NOT_FOUND', message: `Operational zone '${zoneId}' not found.` });
    return false;
  }
  if (!cityScope.includes(zoneCityId)) {
    res.status(403).json({ success: false, error: 'FORBIDDEN_CITY_ACCESS', message: 'Cross-city access forbidden.' });
    return false;
  }
  return true;
}

async function enforceAreaCityScope(req: Request, res: Response, areaId: string): Promise<boolean> {
  if (!assertUuidParam(res, areaId, 'areaId')) return false;
  const cityScope = getAllowedCityScope(req);
  if (!cityScope) return true;
  const areaCityId = await geoAdminService.getDeliveryAreaCityId(areaId);
  if (!areaCityId) {
    res.status(404).json({
      success: false,
      error: 'DELIVERY_AREA_NOT_FOUND',
      message: `Delivery area '${areaId}' not found.`,
    });
    return false;
  }
  if (!cityScope.includes(areaCityId)) {
    res.status(403).json({ success: false, error: 'FORBIDDEN_CITY_ACCESS', message: 'Cross-city access forbidden.' });
    return false;
  }
  return true;
}

function enforceGeoPayloadLimit(req: Request, res: Response, next: NextFunction): void {
  const rawLen = (req as any).rawBody ? Buffer.byteLength((req as any).rawBody) : 0;
  const bodyLen = req.body ? Buffer.byteLength(JSON.stringify(req.body), 'utf8') : 0;
  if (rawLen > GEO_MAX_PAYLOAD_BYTES || bodyLen > GEO_MAX_PAYLOAD_BYTES) {
    res.status(413).json({
      success: false,
      error: 'PAYLOAD_TOO_LARGE',
      message: `Geographic payload exceeds maximum limit of ${GEO_MAX_PAYLOAD_BYTES} bytes.`,
    });
    return;
  }
  next();
}

function extractActor(req: Request) {
  return {
    actorId: req.auth?.userId || 'unknown',
    actorRole: req.auth?.roles?.join(',') || undefined,
    ipAddress: req.ip,
  };
}

function handleGeoError(res: Response, err: any, fallbackCode: string): void {
  if (err instanceof GeoError) {
    res.status(err.statusCode).json({
      success: false,
      error: err.code,
      ...(err.reasonCode ? { reasonCode: err.reasonCode } : {}),
      message: err.message,
      ...(err.details ? { details: err.details } : {}),
    });
    return;
  }
  // Never expose raw PostgreSQL/SQL internals
  res.status(500).json({
    success: false,
    error: fallbackCode,
    message: 'Geographic service operation could not be completed.',
  });
}

function parseStrictFiniteCoordinate(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return null;
  }
  return raw;
}

// ============================================================================
// 1. CUSTOMER SERVICEABILITY ENDPOINT (Server-Authoritative, Zero-Trust)
// ============================================================================
const handleServiceabilityCheck = async (req: Request, res: Response): Promise<void> => {
  try {
    const body = req.body || {};
    const lat = parseStrictFiniteCoordinate(
      body.latitude ?? body.lat ?? body.coordinates?.latitude ?? body.coordinates?.lat
    );
    const lng = parseStrictFiniteCoordinate(
      body.longitude ?? body.lng ?? body.coordinates?.longitude ?? body.coordinates?.lng
    );

    if (lat === null || lng === null) {
      res.status(400).json({
        success: false,
        error: 'INVALID_LOCATION',
        reasonCode: 'INVALID_LOCATION',
        message: 'Valid finite numeric latitude and longitude are required.',
      });
      return;
    }

    const items = Array.isArray(body.items)
      ? body.items.map((i: any) => ({
          productId: String(i.productId || i.id || ''),
          quantity: Number(i.quantity || 1),
        }))
      : undefined;

    // Zero-trust rule: Ignore any client-supplied cityId, zoneId, deliveryAreaId, areaId, or storeId.
    // All geographic hierarchy & store eligibility are derived strictly server-side from coordinates.
    const result = await serviceabilityService.checkServiceability({
      latitude: lat,
      longitude: lng,
      merchantId: typeof body.merchantId === 'string' && UUID_REGEX.test(body.merchantId) ? body.merchantId : undefined,
      items,
      userId: req.auth?.userId,
    });

    res.status(200).json({
      success: true,
      ...result,
    });
  } catch (err: any) {
    handleGeoError(res, err, 'SERVICEABILITY_CHECK_FAILED');
  }
};

serviceabilityRouter.post('/check', optionalAuthenticate, serviceabilityCheckRateLimiter, handleServiceabilityCheck);
serviceabilityRouter.post('/', optionalAuthenticate, serviceabilityCheckRateLimiter, handleServiceabilityCheck);

// ============================================================================
// 2. GEOGRAPHIC ADMINISTRATION ROUTER (/api/v1/admin/geo & /api/v1/geo)
// ============================================================================

// --- CITIES (Level 1 — Mutations strictly restricted to SUPER_ADMIN) ---
geoAdminRouter.get(
  '/cities',
  authenticate,
  requireRole(['SUPER_ADMIN', 'OPERATIONS', 'ADMIN', 'DISPATCHER']),
  async (req: Request, res: Response): Promise<void> => {
    try {
      const cities = await geoAdminService.listCities({
        status: req.query.status ? String(req.query.status) : undefined,
      });
      const cityScope = getAllowedCityScope(req);
      const filtered = cityScope ? cities.filter((c: any) => cityScope.includes(c.id)) : cities;
      res.status(200).json({ success: true, cities: filtered });
    } catch (err: any) {
      handleGeoError(res, err, 'CITY_LIST_FAILED');
    }
  }
);

geoAdminRouter.get(
  '/cities/:cityId',
  authenticate,
  requireRole(['SUPER_ADMIN', 'OPERATIONS', 'ADMIN', 'DISPATCHER']),
  async (req: Request, res: Response): Promise<void> => {
    try {
      if (!assertUuidParam(res, req.params.cityId, 'cityId')) return;
      const cityScope = getAllowedCityScope(req);
      if (cityScope && !cityScope.includes(req.params.cityId)) {
        res.status(403).json({
          success: false,
          error: 'FORBIDDEN_CITY_ACCESS',
          message: 'Access denied for this city scope.',
        });
        return;
      }
      const city = await geoAdminService.getCityById(req.params.cityId);
      if (!city) {
        res.status(404).json({ success: false, error: 'CITY_NOT_FOUND', message: 'City not found.' });
        return;
      }
      res.status(200).json({ success: true, city });
    } catch (err: any) {
      handleGeoError(res, err, 'CITY_FETCH_FAILED');
    }
  }
);

geoAdminRouter.post(
  '/cities',
  authenticate,
  geoAdminMutationRateLimiter,
  requireRole(['SUPER_ADMIN']),
  async (req: Request, res: Response): Promise<void> => {
    try {
      const city = await geoAdminService.createCity(req.body || {}, extractActor(req));
      res.status(201).json({ success: true, city });
    } catch (err: any) {
      handleGeoError(res, err, 'CITY_CREATE_FAILED');
    }
  }
);

geoAdminRouter.patch(
  '/cities/:cityId',
  authenticate,
  geoAdminMutationRateLimiter,
  requireRole(['SUPER_ADMIN']),
  async (req: Request, res: Response): Promise<void> => {
    try {
      if (!assertUuidParam(res, req.params.cityId, 'cityId')) return;
      const city = await geoAdminService.updateCity(req.params.cityId, req.body || {}, extractActor(req));
      res.status(200).json({ success: true, city });
    } catch (err: any) {
      handleGeoError(res, err, 'CITY_UPDATE_FAILED');
    }
  }
);

geoAdminRouter.post(
  '/cities/:cityId/status',
  authenticate,
  geoAdminMutationRateLimiter,
  requireRole(['SUPER_ADMIN']),
  async (req: Request, res: Response): Promise<void> => {
    try {
      if (!assertUuidParam(res, req.params.cityId, 'cityId')) return;
      const city = await geoAdminService.transitionCityStatus(
        req.params.cityId,
        req.body || {},
        extractActor(req)
      );
      res.status(200).json({ success: true, city });
    } catch (err: any) {
      handleGeoError(res, err, 'CITY_STATUS_UPDATE_FAILED');
    }
  }
);

// --- OPERATIONAL ZONES (Level 2 — Managed by SUPER_ADMIN & OPERATIONS) ---
geoAdminRouter.get(
  '/zones',
  authenticate,
  requireRole(['SUPER_ADMIN', 'OPERATIONS', 'ADMIN', 'DISPATCHER']),
  async (req: Request, res: Response): Promise<void> => {
    try {
      const requestedCityId = req.query.cityId ? String(req.query.cityId) : undefined;
      if (requestedCityId && !assertUuidParam(res, requestedCityId, 'cityId')) return;
      const cityScope = getAllowedCityScope(req);
      if (cityScope && requestedCityId && !cityScope.includes(requestedCityId)) {
        res.status(403).json({ success: false, error: 'FORBIDDEN_CITY_ACCESS', message: 'Cross-city access forbidden.' });
        return;
      }
      const zones = await geoAdminService.listZones({
        cityId: requestedCityId,
        status: req.query.status ? String(req.query.status) : undefined,
      });
      const filtered = cityScope ? zones.filter((z: any) => cityScope.includes(z.city_id)) : zones;
      res.status(200).json({ success: true, zones: filtered });
    } catch (err: any) {
      handleGeoError(res, err, 'ZONE_LIST_FAILED');
    }
  }
);

geoAdminRouter.post(
  '/zones',
  authenticate,
  geoAdminMutationRateLimiter,
  requireRole(['SUPER_ADMIN', 'OPERATIONS', 'ADMIN']),
  async (req: Request, res: Response): Promise<void> => {
    try {
      if (req.body?.cityId !== undefined && !assertUuidParam(res, req.body.cityId, 'cityId')) return;
      const cityScope = getAllowedCityScope(req);
      if (cityScope) {
        if (!req.body?.cityId || !cityScope.includes(String(req.body.cityId))) {
          res.status(403).json({ success: false, error: 'FORBIDDEN_CITY_ACCESS', message: 'Cross-city creation forbidden.' });
          return;
        }
      }
      const zone = await geoAdminService.createZone(req.body || {}, extractActor(req));
      res.status(201).json({ success: true, zone });
    } catch (err: any) {
      handleGeoError(res, err, 'ZONE_CREATE_FAILED');
    }
  }
);

geoAdminRouter.patch(
  '/zones/:zoneId',
  authenticate,
  geoAdminMutationRateLimiter,
  requireRole(['SUPER_ADMIN', 'OPERATIONS', 'ADMIN']),
  async (req: Request, res: Response): Promise<void> => {
    try {
      if (!(await enforceZoneCityScope(req, res, req.params.zoneId))) return;
      const zone = await geoAdminService.updateZone(req.params.zoneId, req.body || {}, extractActor(req));
      res.status(200).json({ success: true, zone });
    } catch (err: any) {
      handleGeoError(res, err, 'ZONE_UPDATE_FAILED');
    }
  }
);

geoAdminRouter.post(
  '/zones/:zoneId/status',
  authenticate,
  geoAdminMutationRateLimiter,
  requireRole(['SUPER_ADMIN', 'OPERATIONS', 'ADMIN']),
  async (req: Request, res: Response): Promise<void> => {
    try {
      if (!(await enforceZoneCityScope(req, res, req.params.zoneId))) return;
      const zone = await geoAdminService.transitionZoneStatus(
        req.params.zoneId,
        req.body || {},
        extractActor(req)
      );
      res.status(200).json({ success: true, zone });
    } catch (err: any) {
      handleGeoError(res, err, 'ZONE_STATUS_UPDATE_FAILED');
    }
  }
);

// --- DELIVERY AREAS & BOUNDARIES (Level 3 — Reads include strictly scoped Store Owner/Manager) ---
geoAdminRouter.get(
  '/delivery-areas',
  authenticate,
  requireRole(['SUPER_ADMIN', 'OPERATIONS', 'ADMIN', 'DISPATCHER', 'STORE_OWNER', 'STORE_MANAGER']),
  async (req: Request, res: Response): Promise<void> => {
    try {
      const scopedMerchantIds = isStoreScopedActor(req) ? (req.auth!.merchantIds || []) : undefined;
      const requestedCityId = req.query.cityId ? String(req.query.cityId) : undefined;
      const requestedZoneId = req.query.zoneId ? String(req.query.zoneId) : undefined;
      if (requestedCityId && !assertUuidParam(res, requestedCityId, 'cityId')) return;
      if (requestedZoneId && !(await enforceZoneCityScope(req, res, requestedZoneId))) return;
      const cityScope = getAllowedCityScope(req);
      if (cityScope && requestedCityId && !cityScope.includes(requestedCityId)) {
        res.status(403).json({ success: false, error: 'FORBIDDEN_CITY_ACCESS', message: 'Cross-city access forbidden.' });
        return;
      }
      const deliveryAreas = await geoAdminService.listDeliveryAreas({
        cityId: requestedCityId,
        zoneId: requestedZoneId,
        status: req.query.status ? String(req.query.status) : undefined,
        scopedMerchantIds,
      });
      const filtered = cityScope
        ? deliveryAreas.filter((da: any) => cityScope.includes(da.city_id))
        : deliveryAreas;
      res.status(200).json({ success: true, deliveryAreas: filtered });
    } catch (err: any) {
      handleGeoError(res, err, 'DELIVERY_AREA_LIST_FAILED');
    }
  }
);

geoAdminRouter.get(
  '/delivery-areas/:areaId',
  authenticate,
  requireRole(['SUPER_ADMIN', 'OPERATIONS', 'ADMIN', 'DISPATCHER', 'STORE_OWNER', 'STORE_MANAGER']),
  async (req: Request, res: Response): Promise<void> => {
    try {
      if (!(await enforceAreaCityScope(req, res, req.params.areaId))) return;
      const scopedMerchantIds = isStoreScopedActor(req) ? (req.auth!.merchantIds || []) : undefined;
      const details = await geoAdminService.getDeliveryAreaDetails(req.params.areaId, scopedMerchantIds);
      res.status(200).json({ success: true, ...details });
    } catch (err: any) {
      handleGeoError(res, err, 'DELIVERY_AREA_FETCH_FAILED');
    }
  }
);

geoAdminRouter.get(
  '/delivery-areas/:areaId/boundaries',
  authenticate,
  requireRole(['SUPER_ADMIN', 'OPERATIONS', 'ADMIN', 'DISPATCHER', 'STORE_OWNER', 'STORE_MANAGER']),
  async (req: Request, res: Response): Promise<void> => {
    try {
      if (!(await enforceAreaCityScope(req, res, req.params.areaId))) return;
      const scopedMerchantIds = isStoreScopedActor(req) ? (req.auth!.merchantIds || []) : undefined;
      const versions = await geoAdminService.listBoundaryVersions(req.params.areaId, scopedMerchantIds);
      res.status(200).json({ success: true, boundaryVersions: versions });
    } catch (err: any) {
      handleGeoError(res, err, 'BOUNDARY_HISTORY_FAILED');
    }
  }
);

geoAdminRouter.post(
  '/delivery-areas',
  authenticate,
  geoAdminMutationRateLimiter,
  requireRole(['SUPER_ADMIN', 'OPERATIONS', 'ADMIN']),
  enforceGeoPayloadLimit,
  async (req: Request, res: Response): Promise<void> => {
    try {
      if (req.body?.cityId !== undefined && !assertUuidParam(res, req.body.cityId, 'cityId')) return;
      if (req.body?.zoneId !== undefined && !assertUuidParam(res, req.body.zoneId, 'zoneId')) return;
      const cityScope = getAllowedCityScope(req);
      if (cityScope) {
        if (!req.body?.cityId || !cityScope.includes(String(req.body.cityId))) {
          res.status(403).json({ success: false, error: 'FORBIDDEN_CITY_ACCESS', message: 'Cross-city creation forbidden.' });
          return;
        }
      }
      const created = await geoAdminService.createDeliveryArea(req.body || {}, extractActor(req));
      res.status(201).json({ success: true, ...created });
    } catch (err: any) {
      handleGeoError(res, err, 'DELIVERY_AREA_CREATE_FAILED');
    }
  }
);

geoAdminRouter.patch(
  '/delivery-areas/:areaId',
  authenticate,
  geoAdminMutationRateLimiter,
  requireRole(['SUPER_ADMIN', 'OPERATIONS', 'ADMIN']),
  async (req: Request, res: Response): Promise<void> => {
    try {
      if (!(await enforceAreaCityScope(req, res, req.params.areaId))) return;
      const deliveryArea = await geoAdminService.updateDeliveryArea(
        req.params.areaId,
        req.body || {},
        extractActor(req)
      );
      res.status(200).json({ success: true, deliveryArea });
    } catch (err: any) {
      handleGeoError(res, err, 'DELIVERY_AREA_UPDATE_FAILED');
    }
  }
);

geoAdminRouter.post(
  '/delivery-areas/:areaId/status',
  authenticate,
  geoAdminMutationRateLimiter,
  requireRole(['SUPER_ADMIN', 'OPERATIONS', 'ADMIN']),
  async (req: Request, res: Response): Promise<void> => {
    try {
      if (!(await enforceAreaCityScope(req, res, req.params.areaId))) return;
      const deliveryArea = await geoAdminService.transitionDeliveryAreaStatus(
        req.params.areaId,
        req.body || {},
        extractActor(req)
      );
      res.status(200).json({ success: true, deliveryArea });
    } catch (err: any) {
      handleGeoError(res, err, 'DELIVERY_AREA_STATUS_FAILED');
    }
  }
);

geoAdminRouter.post(
  '/delivery-areas/:areaId/boundary',
  authenticate,
  geoAdminMutationRateLimiter,
  requireRole(['SUPER_ADMIN', 'OPERATIONS', 'ADMIN']),
  enforceGeoPayloadLimit,
  async (req: Request, res: Response): Promise<void> => {
    try {
      if (!(await enforceAreaCityScope(req, res, req.params.areaId))) return;
      const boundary = req.body?.boundary ?? req.body;
      const result = await geoAdminService.publishBoundaryVersion(
        req.params.areaId,
        {
          boundary,
          reason: req.body?.reason,
          expectedAreaVersion: req.body?.expectedAreaVersion,
        },
        extractActor(req)
      );
      res.status(200).json({ success: true, ...result });
    } catch (err: any) {
      handleGeoError(res, err, 'BOUNDARY_PUBLISH_FAILED');
    }
  }
);

geoAdminRouter.post(
  '/boundaries/validate',
  authenticate,
  requireRole(['SUPER_ADMIN', 'OPERATIONS', 'ADMIN']),
  enforceGeoPayloadLimit,
  async (req: Request, res: Response): Promise<void> => {
    try {
      const boundary = req.body?.boundary ?? req.body;
      const summary = validateAndNormalizeBoundaryGeoJson(boundary);
      res.status(200).json({ success: true, valid: true, summary });
    } catch (err: any) {
      handleGeoError(res, err, 'BOUNDARY_VALIDATION_FAILED');
    }
  }
);

// --- STORE COVERAGE ASSIGNMENTS ---
geoAdminRouter.get(
  '/delivery-areas/:areaId/stores',
  authenticate,
  requireRole(['SUPER_ADMIN', 'OPERATIONS', 'ADMIN', 'DISPATCHER', 'STORE_OWNER', 'STORE_MANAGER']),
  async (req: Request, res: Response): Promise<void> => {
    try {
      if (!(await enforceAreaCityScope(req, res, req.params.areaId))) return;
      const scopedMerchantIds = isStoreScopedActor(req) ? (req.auth!.merchantIds || []) : undefined;
      if (scopedMerchantIds) {
        // Ensures store user is actually assigned to this area (IDOR check -> 403)
        await geoAdminService.getDeliveryAreaDetails(req.params.areaId, scopedMerchantIds);
      }
      const stores = await geoAdminService.listAreaStores(req.params.areaId, scopedMerchantIds);
      res.status(200).json({ success: true, stores });
    } catch (err: any) {
      handleGeoError(res, err, 'AREA_STORES_LIST_FAILED');
    }
  }
);

geoAdminRouter.post(
  '/delivery-areas/:areaId/stores',
  authenticate,
  geoAdminMutationRateLimiter,
  requireRole(['SUPER_ADMIN', 'OPERATIONS', 'ADMIN']),
  async (req: Request, res: Response): Promise<void> => {
    try {
      if (!(await enforceAreaCityScope(req, res, req.params.areaId))) return;
      if (!assertUuidParam(res, req.body?.merchantId, 'merchantId')) return;
      if (req.body?.storeId !== undefined && !assertUuidParam(res, req.body.storeId, 'storeId')) return;
      const assignment = await geoAdminService.assignStoreToDeliveryArea(
        {
          deliveryAreaId: req.params.areaId,
          merchantId: req.body?.merchantId,
          storeId: req.body?.storeId,
          priorityRank: req.body?.priorityRank,
          maxActiveOrdersOverride: req.body?.maxActiveOrdersOverride,
          maxDeliveryDistanceMeters: req.body?.maxDeliveryDistanceMeters,
          etaAdjustmentMinutes: req.body?.etaAdjustmentMinutes,
          status: req.body?.status,
        },
        extractActor(req)
      );
      res.status(201).json({ success: true, assignment });
    } catch (err: any) {
      handleGeoError(res, err, 'STORE_ASSIGNMENT_FAILED');
    }
  }
);

geoAdminRouter.patch(
  '/delivery-areas/:areaId/stores/:merchantId',
  authenticate,
  geoAdminMutationRateLimiter,
  requireRole(['SUPER_ADMIN', 'OPERATIONS', 'ADMIN']),
  async (req: Request, res: Response): Promise<void> => {
    try {
      if (!(await enforceAreaCityScope(req, res, req.params.areaId))) return;
      if (!assertUuidParam(res, req.params.merchantId, 'merchantId')) return;
      const assignment = await geoAdminService.updateStoreAssignment(
        req.params.areaId,
        req.params.merchantId,
        req.body || {},
        extractActor(req)
      );
      res.status(200).json({ success: true, assignment });
    } catch (err: any) {
      handleGeoError(res, err, 'STORE_ASSIGNMENT_UPDATE_FAILED');
    }
  }
);

geoAdminRouter.delete(
  '/delivery-areas/:areaId/stores/:merchantId',
  authenticate,
  geoAdminMutationRateLimiter,
  requireRole(['SUPER_ADMIN', 'OPERATIONS', 'ADMIN']),
  async (req: Request, res: Response): Promise<void> => {
    try {
      if (!(await enforceAreaCityScope(req, res, req.params.areaId))) return;
      if (!assertUuidParam(res, req.params.merchantId, 'merchantId')) return;
      const assignment = await geoAdminService.removeStoreAssignment(
        req.params.areaId,
        req.params.merchantId,
        extractActor(req),
        typeof req.body?.reason === 'string' ? req.body.reason : undefined
      );
      res.status(200).json({ success: true, assignment });
    } catch (err: any) {
      handleGeoError(res, err, 'STORE_ASSIGNMENT_REMOVE_FAILED');
    }
  }
);

// --- OPERATIONAL STATISTICS & COORDINATE PREVIEW ---
geoAdminRouter.get(
  '/stats',
  authenticate,
  requireRole(['SUPER_ADMIN', 'OPERATIONS', 'ADMIN']),
  async (req: Request, res: Response): Promise<void> => {
    try {
      const requestedCityId = req.query.cityId ? String(req.query.cityId) : undefined;
      const requestedAreaId = req.query.deliveryAreaId ? String(req.query.deliveryAreaId) : undefined;
      if (requestedCityId && !assertUuidParam(res, requestedCityId, 'cityId')) return;
      if (requestedAreaId && !assertUuidParam(res, requestedAreaId, 'deliveryAreaId')) return;

      const cityScope = getAllowedCityScope(req);
      if (cityScope && requestedCityId && !cityScope.includes(requestedCityId)) {
        res.status(403).json({ success: false, error: 'FORBIDDEN_CITY_ACCESS', message: 'Cross-city access forbidden.' });
        return;
      }
      if (cityScope && requestedAreaId && !(await enforceAreaCityScope(req, res, requestedAreaId))) {
        return;
      }

      const stats = await geoAdminService.getDeliveryAreaStats({
        cityId: requestedCityId,
        deliveryAreaId: requestedAreaId,
      });
      const filtered = cityScope ? stats.filter((s: any) => cityScope.includes(s.cityId)) : stats;
      res.status(200).json({ success: true, stats: filtered });
    } catch (err: any) {
      handleGeoError(res, err, 'GEO_STATS_FAILED');
    }
  }
);

geoAdminRouter.post(
  '/preview',
  authenticate,
  requireRole(['SUPER_ADMIN', 'OPERATIONS', 'ADMIN']),
  async (req: Request, res: Response): Promise<void> => {
    try {
      const lat = parseStrictFiniteCoordinate(req.body?.latitude ?? req.body?.lat);
      const lng = parseStrictFiniteCoordinate(req.body?.longitude ?? req.body?.lng);
      if (lat === null || lng === null) {
        res.status(400).json({
          success: false,
          error: 'INVALID_LOCATION',
          message: 'Valid finite numeric latitude and longitude are required.',
        });
        return;
      }

      const preview = await serviceabilityService.checkServiceability({
        latitude: lat,
        longitude: lng,
        merchantId: req.body?.merchantId,
        items: Array.isArray(req.body?.items) ? req.body.items : undefined,
        bypassCache: true,
      });

      const cityScope = getAllowedCityScope(req);
      if (cityScope && preview.city?.id && !cityScope.includes(preview.city.id)) {
        res.status(403).json({
          success: false,
          error: 'FORBIDDEN_CITY_ACCESS',
          message: 'Preview location belongs to a city outside your allowed scope.',
        });
        return;
      }

      res.status(200).json({ success: true, preview });
    } catch (err: any) {
      handleGeoError(res, err, 'GEO_PREVIEW_FAILED');
    }
  }
);
