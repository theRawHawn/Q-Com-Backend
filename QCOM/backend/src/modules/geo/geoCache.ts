import { cacheGet, cacheSet, cacheIncr, getRedisClient } from '../../database/redis.js';
import { ServiceabilityCheckResult } from './geoTypes.js';

const GEO_CATALOG_VERSION_KEY = 'geo:catalog_version';
const GEO_CACHE_TTL_SECONDS = 30;
let localFallbackVersion = 1;
let pendingRedisBumpCount = 0;
let redisClientOverrideForTest: any | null = null;

function resolveActiveRedisClient() {
  return redisClientOverrideForTest ?? getRedisClient();
}

function getReadyRedisClient() {
  const client = resolveActiveRedisClient();
  if (!client) return null;
  if ((client as any).status && (client as any).status !== 'ready') {
    return null;
  }
  return client;
}

async function ensureLiveRedisCatalogVersion(): Promise<number | null> {
  const client = getReadyRedisClient();
  if (!client) return null;
  try {
    if (pendingRedisBumpCount > 0) {
      const existing = await client.get(GEO_CATALOG_VERSION_KEY);
      if (!existing) {
        const seed = Math.max(localFallbackVersion + 1, Date.now());
        await client.set(GEO_CATALOG_VERSION_KEY, String(seed), 'NX');
      }
      const flushed = await client.incr(GEO_CATALOG_VERSION_KEY);
      pendingRedisBumpCount = 0;
      localFallbackVersion = Math.max(localFallbackVersion, flushed);
      return flushed;
    }

    const raw = await client.get(GEO_CATALOG_VERSION_KEY);
    if (raw) {
      const parsed = parseInt(raw, 10);
      if (Number.isFinite(parsed) && parsed >= 1) {
        localFallbackVersion = Math.max(localFallbackVersion, parsed);
        return parsed;
      }
    }

    // Seed absent key on live Redis (fresh boot or post-restart wipe) with a monotonic epoch seed
    // via SET NX so regenerated versions cannot collide with any pre-restart cached keys.
    const seed = Math.max(localFallbackVersion + 1, Date.now());
    await client.set(GEO_CATALOG_VERSION_KEY, String(seed), 'NX');
    const resolvedRaw = await client.get(GEO_CATALOG_VERSION_KEY);
    const resolved = resolvedRaw ? parseInt(resolvedRaw, 10) : seed;
    if (Number.isFinite(resolved) && resolved >= 1) {
      localFallbackVersion = Math.max(localFallbackVersion, resolved);
      return resolved;
    }
    return seed;
  } catch {
    return null;
  }
}

export async function getGeoCatalogVersion(): Promise<number> {
  const liveVersion = await ensureLiveRedisCatalogVersion();
  if (liveVersion !== null) {
    return liveVersion;
  }
  try {
    const raw = await cacheGet(GEO_CATALOG_VERSION_KEY);
    if (raw) {
      const parsed = parseInt(raw, 10);
      if (Number.isFinite(parsed) && parsed >= 1) {
        localFallbackVersion = Math.max(localFallbackVersion, parsed);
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
  const client = getReadyRedisClient();
  if (client) {
    try {
      const existing = await client.get(GEO_CATALOG_VERSION_KEY);
      if (!existing) {
        const seed = Math.max(localFallbackVersion, Date.now());
        await client.set(GEO_CATALOG_VERSION_KEY, String(seed), 'NX');
      }
      const next = await client.incr(GEO_CATALOG_VERSION_KEY);
      pendingRedisBumpCount = 0;
      localFallbackVersion = Math.max(localFallbackVersion, next);
      return next;
    } catch {
      pendingRedisBumpCount += 1;
      return localFallbackVersion;
    }
  }

  let recordedPending = false;
  try {
    if (resolveActiveRedisClient() !== null) {
      // Redis client is configured but disconnected/reconnecting: remember missed bump for reconnect reconciliation
      pendingRedisBumpCount += 1;
      recordedPending = true;
    }
    const next = await cacheIncr(GEO_CATALOG_VERSION_KEY);
    localFallbackVersion = Math.max(localFallbackVersion, next);
    return next;
  } catch {
    if (!recordedPending) {
      pendingRedisBumpCount += 1;
    }
    return localFallbackVersion;
  }
}

export function buildGeoPointCacheKey(
  catalogVersion: number,
  lat: number,
  lng: number,
  merchantId?: string | null
): string {
  const latKey = lat.toFixed(6);
  const lngKey = lng.toFixed(6);
  const merchKey = merchantId ? merchantId : 'any';
  return `geo:svc:v${catalogVersion}:${latKey}:${lngKey}:${merchKey}`;
}

export async function getCachedServiceability(
  lat: number,
  lng: number,
  merchantId?: string | null,
  versionOverride?: number
): Promise<ServiceabilityCheckResult | null> {
  try {
    const version = versionOverride ?? (await getGeoCatalogVersion());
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
  result: ServiceabilityCheckResult,
  expectedVersion?: number
): Promise<void> {
  try {
    const version = await getGeoCatalogVersion();
    if (expectedVersion !== undefined && version !== expectedVersion) {
      // Concurrent admin catalog bump occurred during PG lookup; refuse to cache stale read under new version
      return;
    }
    const key = buildGeoPointCacheKey(version, lat, lng, merchantId);
    await cacheSet(key, JSON.stringify({ ...result, cacheHit: false }), GEO_CACHE_TTL_SECONDS);
  } catch {
    // Ephemeral cache write failures are always non-blocking
  }
}

export function resetLocalGeoCacheState(): void {
  localFallbackVersion = 1;
  pendingRedisBumpCount = 0;
}

export function setGeoCacheRedisClientOverrideForTest(client: any | null): void {
  redisClientOverrideForTest = client;
}

export function getPendingGeoCacheBumpCount(): number {
  return pendingRedisBumpCount;
}

export function isRealRedisActive(): boolean {
  return resolveActiveRedisClient() !== null;
}

export async function bumpGeoCacheIfCapacityCapped(
  runner: { query: (sql: string, params?: any[]) => Promise<{ rows: any[] }> },
  deliveryAreaId?: string | null,
  merchantId?: string | null
): Promise<boolean> {
  if (!deliveryAreaId && !merchantId) return false;
  try {
    if (deliveryAreaId) {
      const areaRes = await runner.query(
        `SELECT max_concurrent_orders, max_orders_per_window FROM delivery_areas WHERE id = $1 LIMIT 1`,
        [deliveryAreaId]
      );
      const area = areaRes.rows[0];
      if (area && (area.max_concurrent_orders !== null || area.max_orders_per_window !== null)) {
        await bumpGeoCatalogVersion();
        return true;
      }
    }
    if (merchantId) {
      const storeCapRes = await runner.query(
        `SELECT id FROM store_delivery_area_assignments
          WHERE merchant_id = $1 AND max_active_orders_override IS NOT NULL
          LIMIT 1`,
        [merchantId]
      );
      if (storeCapRes.rows.length > 0) {
        await bumpGeoCatalogVersion();
        return true;
      }
    }
  } catch {
    // Non-blocking best-effort cache bump
  }
  return false;
}

