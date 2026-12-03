import { cacheGet, cacheSet, cacheIncr, getRedisClient } from '../../database/redis.js';
import { ServiceabilityCheckResult } from './geoTypes.js';

const GEO_CATALOG_VERSION_KEY = 'geo:catalog_version';
const GEO_CACHE_TTL_SECONDS = 30;
let localFallbackVersion = 1;

export async function getGeoCatalogVersion(): Promise<number> {
  try {
    const raw = await cacheGet(GEO_CATALOG_VERSION_KEY);
    if (raw) {
      const parsed = parseInt(raw, 10);
      if (Number.isFinite(parsed) && parsed >= 1) {
        return parsed;
      }
    }
  } catch {
    // Fail open to local version / PostgreSQL
  }
  return localFallbackVersion;
}

export async function bumpGeoCatalogVersion(): Promise<number> {
  localFallbackVersion += 1;
  try {
    const next = await cacheIncr(GEO_CATALOG_VERSION_KEY);
    localFallbackVersion = Math.max(localFallbackVersion, next);
    return next;
  } catch {
    // Redis unavailable in production/dev should not crash catalog updates;
    // TTL expiration + checkout authoritative DB checks guarantee safety.
    return localFallbackVersion;
  }
}

export function buildGeoPointCacheKey(
  catalogVersion: number,
  lat: number,
  lng: number,
  merchantId?: string | null
): string {
  const latKey = lat.toFixed(5);
  const lngKey = lng.toFixed(5);
  const merchKey = merchantId ? merchantId : 'any';
  return `geo:svc:v${catalogVersion}:${latKey}:${lngKey}:${merchKey}`;
}

export async function getCachedServiceability(
  lat: number,
  lng: number,
  merchantId?: string | null
): Promise<ServiceabilityCheckResult | null> {
  try {
    const version = await getGeoCatalogVersion();
    const key = buildGeoPointCacheKey(version, lat, lng, merchantId);
    const raw = await cacheGet(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as ServiceabilityCheckResult;
    return {
      ...parsed,
      cacheHit: true,
    };
  } catch {
    return null;
  }
}

export async function setCachedServiceability(
  lat: number,
  lng: number,
  merchantId: string | null | undefined,
  result: ServiceabilityCheckResult
): Promise<void> {
  try {
    const version = await getGeoCatalogVersion();
    const key = buildGeoPointCacheKey(version, lat, lng, merchantId);
    await cacheSet(key, JSON.stringify({ ...result, cacheHit: false }), GEO_CACHE_TTL_SECONDS);
  } catch {
    // Ephemeral cache write failures are always non-blocking
  }
}

export function resetLocalGeoCacheState(): void {
  localFallbackVersion = 1;
}

export function isRealRedisActive(): boolean {
  return getRedisClient() !== null;
}
