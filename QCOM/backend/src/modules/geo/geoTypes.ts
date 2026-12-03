export type GeoLifecycleStatus = 'DRAFT' | 'ACTIVE' | 'SUSPENDED' | 'INACTIVE';
export type StoreAssignmentStatus = 'ACTIVE' | 'PAUSED' | 'INACTIVE';

export type ServiceabilityReasonCode =
  | 'SERVICEABLE'
  | 'OUTSIDE_SERVICE_AREA'
  | 'CITY_NOT_ACTIVE'
  | 'ZONE_INACTIVE'
  | 'DELIVERY_AREA_INACTIVE'
  | 'STORE_UNAVAILABLE'
  | 'DELIVERY_CAPACITY_EXHAUSTED'
  | 'TEMPORARILY_UNAVAILABLE'
  | 'INVALID_LOCATION';

export class GeoError extends Error {
  public readonly code: string;
  public readonly statusCode: number;
  public readonly reasonCode?: ServiceabilityReasonCode;
  public readonly details?: Record<string, any>;

  constructor(
    code: string,
    message: string,
    statusCode: number = 400,
    reasonCode?: ServiceabilityReasonCode,
    details?: Record<string, any>
  ) {
    super(message);
    this.name = 'GeoError';
    this.code = code;
    this.statusCode = statusCode;
    this.reasonCode = reasonCode;
    this.details = details;
  }
}

export type GeoJsonPosition = [number, number] | [number, number, number];
export type GeoJsonLinearRing = GeoJsonPosition[];

export interface GeoJsonPolygon {
  type: 'Polygon';
  coordinates: GeoJsonLinearRing[];
}

export interface GeoJsonMultiPolygon {
  type: 'MultiPolygon';
  coordinates: GeoJsonLinearRing[][];
}

export type GeoJsonBoundary = GeoJsonPolygon | GeoJsonMultiPolygon;

export interface BoundingBox {
  minLng: number;
  minLat: number;
  maxLng: number;
  maxLat: number;
}

export interface ValidatedGeometrySummary {
  geometryType: 'Polygon' | 'MultiPolygon';
  geojson: GeoJsonBoundary;
  normalizedMultiPolygon: GeoJsonMultiPolygon;
  geojsonSha256: string;
  bbox: BoundingBox;
  centroid: { lat: number; lng: number };
  vertexCount: number;
  polygonCount: number;
  holeCount: number;
  areaSqMeters: number;
  srid: 4326;
}

export interface OperatingHoursConfig {
  alwaysOpen?: boolean;
  start?: string; // HH:mm in timezone
  end?: string;   // HH:mm in timezone
  timezone?: string;
}

export interface CandidateStoreOption {
  merchantId: string;
  merchantCode: string;
  merchantName: string;
  storeId: string | null;
  storeCode: string | null;
  storeName: string | null;
  priorityRank: number;
  distanceMeters: number;
  estimatedEtaMinutes: number;
  activeOrdersCount: number;
  maxActiveOrdersLimit: number | null;
  inventoryEligible: boolean;
  capacityAvailable: boolean;
}

export interface ServiceabilitySnapshot {
  checkedAt: string;
  latitude: number;
  longitude: number;
  serviceable: boolean;
  reasonCode: ServiceabilityReasonCode;
  cityId: string | null;
  cityCode: string | null;
  cityName: string | null;
  cityStatus: GeoLifecycleStatus | null;
  zoneId: string | null;
  zoneCode: string | null;
  zoneName: string | null;
  zoneStatus: GeoLifecycleStatus | null;
  deliveryAreaId: string | null;
  deliveryAreaCode: string | null;
  deliveryAreaName: string | null;
  deliveryAreaStatus: GeoLifecycleStatus | null;
  deliveryAreaVersion: number | null;
  boundaryVersionId: string | null;
  boundaryVersionNumber: number | null;
  selectedMerchantId: string | null;
  selectedStoreId: string | null;
  distanceMeters: number | null;
  estimatedEtaMinutes: number | null;
  postgisVerified: boolean;
}

export interface ServiceabilityCheckResult {
  serviceable: boolean;
  reasonCode: ServiceabilityReasonCode;
  message: string;
  city: {
    id: string;
    code: string;
    name: string;
    stateCode: string;
    status: GeoLifecycleStatus;
  } | null;
  operationalZone: {
    id: string;
    code: string;
    name: string;
    status: GeoLifecycleStatus;
  } | null;
  deliveryArea: {
    id: string;
    code: string;
    name: string;
    status: GeoLifecycleStatus;
    version: number;
    boundaryVersionId: string;
    boundaryVersionNumber: number;
    baseSlaMinutes: number;
  } | null;
  selectedStore: CandidateStoreOption | null;
  candidateStores: CandidateStoreOption[];
  snapshot: ServiceabilitySnapshot;
  cacheHit: boolean;
}
