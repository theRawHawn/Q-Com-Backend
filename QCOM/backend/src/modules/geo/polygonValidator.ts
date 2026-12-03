import crypto from 'node:crypto';
import {
  BoundingBox,
  GeoError,
  GeoJsonBoundary,
  GeoJsonLinearRing,
  GeoJsonMultiPolygon,
  GeoJsonPolygon,
  ValidatedGeometrySummary,
} from './geoTypes.js';

export const GEO_MAX_PAYLOAD_BYTES = 512 * 1024; // 512 KB cap on boundary payloads
export const GEO_MAX_POLYGONS_PER_MULTIPOLYGON = 25;
export const GEO_MAX_RINGS_PER_POLYGON = 50;
export const GEO_MAX_TOTAL_VERTICES = 5000;
const EPS = 1e-11;

export function assertValidCoordinatePair(lat: unknown, lng: unknown): { lat: number; lng: number } {
  if (typeof lat !== 'number' || typeof lng !== 'number' || !Number.isFinite(lat) || !Number.isFinite(lng)) {
    throw new GeoError(
      'INVALID_LOCATION',
      'Latitude and longitude must be finite numbers.',
      400,
      'INVALID_LOCATION'
    );
  }
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    throw new GeoError(
      'INVALID_LOCATION',
      `Coordinates out of WGS84 bounds: lat=${lat}, lng=${lng}.`,
      400,
      'INVALID_LOCATION'
    );
  }
  return { lat, lng };
}

function validatePosition(pos: unknown, contextLabel: string): [number, number] {
  if (!Array.isArray(pos) || pos.length < 2 || pos.length > 3) {
    throw new GeoError(
      'INVALID_GEOJSON',
      `${contextLabel} must be a [lng, lat] position array.`,
      400
    );
  }
  const lng = pos[0];
  const lat = pos[1];
  if (typeof lng !== 'number' || typeof lat !== 'number' || !Number.isFinite(lng) || !Number.isFinite(lat)) {
    throw new GeoError(
      'INVALID_GEOJSON',
      `${contextLabel} contains non-finite coordinates.`,
      400
    );
  }
  if (lng < -180 || lng > 180 || lat < -90 || lat > 90) {
    throw new GeoError(
      'INVALID_GEOJSON',
      `${contextLabel} coordinate [${lng}, ${lat}] is outside WGS84 bounds [-180..180, -90..90].`,
      400
    );
  }
  if (pos.length === 3 && (typeof pos[2] !== 'number' || !Number.isFinite(pos[2]))) {
    throw new GeoError('INVALID_GEOJSON', `${contextLabel} elevation must be finite.`, 400);
  }
  return [lng, lat];
}

function signedShoelaceArea(ring: [number, number][]): number {
  let sum = 0;
  for (let i = 0; i < ring.length - 1; i++) {
    const [x1, y1] = ring[i];
    const [x2, y2] = ring[i + 1];
    sum += x1 * y2 - x2 * y1;
  }
  return sum / 2;
}

function orient2d(ax: number, ay: number, bx: number, by: number, cx: number, cy: number): number {
  return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
}

export function isPointOnSegmentEdge(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  eps: number = EPS
): boolean {
  const minX = Math.min(ax, bx) - eps;
  const maxX = Math.max(ax, bx) + eps;
  const minY = Math.min(ay, by) - eps;
  const maxY = Math.max(ay, by) + eps;
  if (px < minX || px > maxX || py < minY || py > maxY) {
    return false;
  }
  const dx = bx - ax;
  const dy = by - ay;
  const segLen = Math.hypot(dx, dy);
  if (segLen <= eps) {
    return Math.hypot(px - ax, py - ay) <= eps;
  }
  const dist = Math.abs(orient2d(ax, ay, bx, by, px, py)) / segLen;
  return dist <= eps;
}

function segmentsProperlyIntersectOrTouch(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number
): boolean {
  if (
    Math.max(ax, bx) + EPS < Math.min(cx, dx) ||
    Math.max(cx, dx) + EPS < Math.min(ax, bx) ||
    Math.max(ay, by) + EPS < Math.min(cy, dy) ||
    Math.max(cy, dy) + EPS < Math.min(ay, by)
  ) {
    return false;
  }
  const o1 = orient2d(ax, ay, bx, by, cx, cy);
  const o2 = orient2d(ax, ay, bx, by, dx, dy);
  const o3 = orient2d(cx, cy, dx, dy, ax, ay);
  const o4 = orient2d(cx, cy, dx, dy, bx, by);

  if (((o1 > EPS && o2 < -EPS) || (o1 < -EPS && o2 > EPS)) &&
      ((o3 > EPS && o4 < -EPS) || (o3 < -EPS && o4 > EPS))) {
    return true;
  }
  if (Math.abs(o1) <= EPS && isPointOnSegmentEdge(cx, cy, ax, ay, bx, by)) return true;
  if (Math.abs(o2) <= EPS && isPointOnSegmentEdge(dx, dy, ax, ay, bx, by)) return true;
  if (Math.abs(o3) <= EPS && isPointOnSegmentEdge(ax, ay, cx, cy, dx, dy)) return true;
  if (Math.abs(o4) <= EPS && isPointOnSegmentEdge(bx, by, cx, cy, dx, dy)) return true;
  return false;
}

function segmentsStrictlyCross(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number
): boolean {
  const o1 = orient2d(ax, ay, bx, by, cx, cy);
  const o2 = orient2d(ax, ay, bx, by, dx, dy);
  const o3 = orient2d(cx, cy, dx, dy, ax, ay);
  const o4 = orient2d(cx, cy, dx, dy, bx, by);
  return (
    ((o1 > EPS && o2 < -EPS) || (o1 < -EPS && o2 > EPS)) &&
    ((o3 > EPS && o4 < -EPS) || (o3 < -EPS && o4 > EPS))
  );
}

function validateSimpleRing(ringRaw: unknown, contextLabel: string): [number, number][] {
  if (!Array.isArray(ringRaw) || ringRaw.length < 4) {
    throw new GeoError(
      'INVALID_GEOJSON',
      `${contextLabel} must contain at least 4 positions to form a closed linear ring.`,
      400
    );
  }
  const ring: [number, number][] = ringRaw.map((pos, idx) =>
    validatePosition(pos, `${contextLabel}[${idx}]`)
  );

  const first = ring[0];
  const last = ring[ring.length - 1];
  if (first[0] !== last[0] || first[1] !== last[1]) {
    throw new GeoError(
      'INVALID_GEOJSON',
      `${contextLabel} must be explicitly closed (first coordinate must equal last coordinate).`,
      400
    );
  }

  for (let i = 0; i < ring.length - 1; i++) {
    if (ring[i][0] === ring[i + 1][0] && ring[i][1] === ring[i + 1][1]) {
      throw new GeoError(
        'INVALID_GEOJSON',
        `${contextLabel} contains duplicate consecutive vertex at index ${i}.`,
        400
      );
    }
  }

  const area = Math.abs(signedShoelaceArea(ring));
  if (area <= 1e-11) {
    throw new GeoError(
      'DEGENERATE_POLYGON',
      `${contextLabel} has zero or degenerate planar area.`,
      400
    );
  }

  // Self-intersection check across non-adjacent ring segments
  const edgeCount = ring.length - 1;
  for (let i = 0; i < edgeCount; i++) {
    const [ax, ay] = ring[i];
    const [bx, by] = ring[i + 1];
    for (let j = i + 2; j < edgeCount; j++) {
      if (i === 0 && j === edgeCount - 1) continue; // adjacent across ring closure
      const [cx, cy] = ring[j];
      const [dx, dy] = ring[j + 1];
      if (segmentsProperlyIntersectOrTouch(ax, ay, bx, by, cx, cy, dx, dy)) {
        throw new GeoError(
          'SELF_INTERSECTING_POLYGON',
          `${contextLabel} self-intersects between edge ${i} and edge ${j}.`,
          400
        );
      }
    }
  }

  return ring;
}

export function isPointInRingStrictlyInside(lng: number, lat: number, ring: [number, number][]): boolean {
  for (let i = 0; i < ring.length - 1; i++) {
    if (isPointOnSegmentEdge(lng, lat, ring[i][0], ring[i][1], ring[i + 1][0], ring[i + 1][1])) {
      return false;
    }
  }
  let inside = false;
  for (let i = 0; i < ring.length - 1; i++) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[i + 1][0];
    const yj = ring[i + 1][1];
    const intersects = (yi > lat) !== (yj > lat) &&
      lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

export function isPointInRingInclusive(lng: number, lat: number, ring: [number, number][]): boolean {
  for (let i = 0; i < ring.length - 1; i++) {
    if (isPointOnSegmentEdge(lng, lat, ring[i][0], ring[i][1], ring[i + 1][0], ring[i + 1][1])) {
      return true;
    }
  }
  let inside = false;
  for (let i = 0; i < ring.length - 1; i++) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[i + 1][0];
    const yj = ring[i + 1][1];
    const intersects = (yi > lat) !== (yj > lat) &&
      lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

function ringsCrossOrOverlap(ringA: [number, number][], ringB: [number, number][]): boolean {
  for (let i = 0; i < ringA.length - 1; i++) {
    for (let j = 0; j < ringB.length - 1; j++) {
      if (
        segmentsStrictlyCross(
          ringA[i][0],
          ringA[i][1],
          ringA[i + 1][0],
          ringA[i + 1][1],
          ringB[j][0],
          ringB[j][1],
          ringB[j + 1][0],
          ringB[j + 1][1]
        )
      ) {
        return true;
      }
    }
  }
  return false;
}

function validatePolygonRings(polyRaw: unknown, label: string): [number, number][][] {
  if (!Array.isArray(polyRaw) || polyRaw.length === 0) {
    throw new GeoError('INVALID_GEOJSON', `${label} must contain an exterior linear ring.`, 400);
  }
  if (polyRaw.length > GEO_MAX_RINGS_PER_POLYGON) {
    throw new GeoError(
      'POLYGON_TOO_COMPLEX',
      `${label} exceeds maximum of ${GEO_MAX_RINGS_PER_POLYGON} rings.`,
      400
    );
  }

  const rings = polyRaw.map((ringRaw, idx) =>
    validateSimpleRing(ringRaw, idx === 0 ? `${label}.exterior` : `${label}.hole[${idx - 1}]`)
  );
  const outer = rings[0];

  for (let h = 1; h < rings.length; h++) {
    const hole = rings[h];
    if (ringsCrossOrOverlap(outer, hole)) {
      throw new GeoError(
        'INVALID_POLYGON_HOLE',
        `${label}.hole[${h - 1}] crosses the exterior polygon boundary.`,
        400
      );
    }
    // Every vertex + edge midpoint of the hole must be covered by the exterior ring
    for (let v = 0; v < hole.length - 1; v++) {
      if (!isPointInRingInclusive(hole[v][0], hole[v][1], outer)) {
        throw new GeoError(
          'INVALID_POLYGON_HOLE',
          `${label}.hole[${h - 1}] extends outside the exterior polygon boundary.`,
          400
        );
      }
      const midLng = (hole[v][0] + hole[v + 1][0]) / 2;
      const midLat = (hole[v][1] + hole[v + 1][1]) / 2;
      if (!isPointInRingInclusive(midLng, midLat, outer)) {
        throw new GeoError(
          'INVALID_POLYGON_HOLE',
          `${label}.hole[${h - 1}] midpoint falls outside the exterior polygon boundary.`,
          400
        );
      }
    }
    // Sibling holes cannot overlap each other's interior
    for (let h2 = h + 1; h2 < rings.length; h2++) {
      const otherHole = rings[h2];
      if (ringsCrossOrOverlap(hole, otherHole)) {
        throw new GeoError(
          'INVALID_POLYGON_HOLE',
          `${label}.hole[${h - 1}] intersects hole[${h2 - 1}].`,
          400
        );
      }
      if (isPointInRingStrictlyInside(hole[0][0], hole[0][1], otherHole) ||
          isPointInRingStrictlyInside(otherHole[0][0], otherHole[0][1], hole)) {
        throw new GeoError(
          'INVALID_POLYGON_HOLE',
          `${label}.hole[${h - 1}] is nested inside hole[${h2 - 1}].`,
          400
        );
      }
    }
  }

  return rings;
}

function estimatePolygonSqMeters(rings: [number, number][][]): number {
  const EARTH_RADIUS = 6371008.8;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const ringAreaMeters = (ring: [number, number][]): number => {
    let refLat = 0;
    for (let i = 0; i < ring.length - 1; i++) refLat += ring[i][1];
    refLat /= ring.length - 1;
    const cosLat = Math.cos(toRad(refLat));
    let sum = 0;
    for (let i = 0; i < ring.length - 1; i++) {
      const x1 = toRad(ring[i][0]) * EARTH_RADIUS * cosLat;
      const y1 = toRad(ring[i][1]) * EARTH_RADIUS;
      const x2 = toRad(ring[i + 1][0]) * EARTH_RADIUS * cosLat;
      const y2 = toRad(ring[i + 1][1]) * EARTH_RADIUS;
      sum += x1 * y2 - x2 * y1;
    }
    return Math.abs(sum) / 2;
  };
  let area = ringAreaMeters(rings[0]);
  for (let i = 1; i < rings.length; i++) {
    area = Math.max(0, area - ringAreaMeters(rings[i]));
  }
  return area;
}

export function validateAndNormalizeBoundaryGeoJson(rawBoundary: unknown): ValidatedGeometrySummary {
  if (!rawBoundary || typeof rawBoundary !== 'object') {
    throw new GeoError('INVALID_GEOJSON', 'Boundary payload must be a valid GeoJSON geometry object.', 400);
  }

  const serializedBytes = Buffer.byteLength(JSON.stringify(rawBoundary), 'utf8');
  if (serializedBytes > GEO_MAX_PAYLOAD_BYTES) {
    throw new GeoError(
      'PAYLOAD_TOO_LARGE',
      `Boundary GeoJSON payload (${serializedBytes} bytes) exceeds maximum limit of ${GEO_MAX_PAYLOAD_BYTES} bytes.`,
      413
    );
  }

  const input = rawBoundary as Record<string, unknown>;
  if (input.type !== 'Polygon' && input.type !== 'MultiPolygon') {
    throw new GeoError(
      'UNSUPPORTED_GEOMETRY_TYPE',
      `Boundary type must be 'Polygon' or 'MultiPolygon', received '${String(input.type)}'.`,
      400
    );
  }

  let validatedPolygons: [number, number][][][];
  if (input.type === 'Polygon') {
    validatedPolygons = [validatePolygonRings(input.coordinates, 'Polygon')];
  } else {
    if (!Array.isArray(input.coordinates) || input.coordinates.length === 0) {
      throw new GeoError('INVALID_GEOJSON', 'MultiPolygon must contain at least one Polygon.', 400);
    }
    if (input.coordinates.length > GEO_MAX_POLYGONS_PER_MULTIPOLYGON) {
      throw new GeoError(
        'POLYGON_TOO_COMPLEX',
        `MultiPolygon exceeds maximum of ${GEO_MAX_POLYGONS_PER_MULTIPOLYGON} member polygons.`,
        400
      );
    }
    validatedPolygons = input.coordinates.map((poly, idx) =>
      validatePolygonRings(poly, `MultiPolygon[${idx}]`)
    );
    // Reject overlapping member polygons inside the same MultiPolygon
    for (let i = 0; i < validatedPolygons.length; i++) {
      for (let j = i + 1; j < validatedPolygons.length; j++) {
        if (singlePolygonInteriorOverlap(validatedPolygons[i], validatedPolygons[j])) {
          throw new GeoError(
            'INVALID_MULTIPOLYGON',
            `MultiPolygon member[${i}] and member[${j}] interiors overlap.`,
            400
          );
        }
      }
    }
  }

  let vertexCount = 0;
  let holeCount = 0;
  let minLng = Infinity;
  let minLat = Infinity;
  let maxLng = -Infinity;
  let maxLat = -Infinity;
  let sumLng = 0;
  let sumLat = 0;
  let outerUniqueCount = 0;
  let areaSqMeters = 0;

  for (const poly of validatedPolygons) {
    holeCount += Math.max(0, poly.length - 1);
    areaSqMeters += estimatePolygonSqMeters(poly);
    for (let rIdx = 0; rIdx < poly.length; rIdx++) {
      const ring = poly[rIdx];
      vertexCount += ring.length;
      for (let vIdx = 0; vIdx < ring.length - 1; vIdx++) {
        const [lng, lat] = ring[vIdx];
        if (lng < minLng) minLng = lng;
        if (lat < minLat) minLat = lat;
        if (lng > maxLng) maxLng = lng;
        if (lat > maxLat) maxLat = lat;
        if (rIdx === 0) {
          sumLng += lng;
          sumLat += lat;
          outerUniqueCount++;
        }
      }
    }
  }

  if (vertexCount > GEO_MAX_TOTAL_VERTICES) {
    throw new GeoError(
      'POLYGON_TOO_COMPLEX',
      `Boundary total vertex count (${vertexCount}) exceeds maximum of ${GEO_MAX_TOTAL_VERTICES}.`,
      400
    );
  }
  if (areaSqMeters <= 1) {
    throw new GeoError('DEGENERATE_POLYGON', 'Boundary area must be strictly positive (> 1 sq meter).', 400);
  }

  const normalizedMultiPolygon: GeoJsonMultiPolygon = {
    type: 'MultiPolygon',
    coordinates: validatedPolygons as unknown as GeoJsonLinearRing[][],
  };

  const geojson: GeoJsonBoundary =
    input.type === 'Polygon'
      ? ({ type: 'Polygon', coordinates: validatedPolygons[0] } as GeoJsonPolygon)
      : normalizedMultiPolygon;

  const bbox: BoundingBox = {
    minLng: Number(minLng.toFixed(7)),
    minLat: Number(minLat.toFixed(7)),
    maxLng: Number(maxLng.toFixed(7)),
    maxLat: Number(maxLat.toFixed(7)),
  };

  const centroid = {
    lat: Number((sumLat / Math.max(1, outerUniqueCount)).toFixed(7)),
    lng: Number((sumLng / Math.max(1, outerUniqueCount)).toFixed(7)),
  };

  const geojsonSha256 = crypto
    .createHash('sha256')
    .update(JSON.stringify(normalizedMultiPolygon))
    .digest('hex');

  return {
    geometryType: input.type,
    geojson,
    normalizedMultiPolygon,
    geojsonSha256,
    bbox,
    centroid,
    vertexCount,
    polygonCount: validatedPolygons.length,
    holeCount,
    areaSqMeters: Number(areaSqMeters.toFixed(2)),
    srid: 4326,
  };
}

/**
 * Edge-inclusive OGC ST_Covers semantics for a single Polygon in TS (used ONLY by pg-mem adapter).
 */
export function isPointInPolygonInclusive(
  lng: number,
  lat: number,
  polygonRings: [number, number][][]
): boolean {
  if (!polygonRings || polygonRings.length === 0) return false;
  if (!isPointInRingInclusive(lng, lat, polygonRings[0])) {
    return false;
  }
  for (let h = 1; h < polygonRings.length; h++) {
    if (isPointInRingStrictlyInside(lng, lat, polygonRings[h])) {
      return false;
    }
  }
  return true;
}

export function isPointInGeoJsonInclusive(
  lng: number,
  lat: number,
  geojson: GeoJsonBoundary
): boolean {
  if (geojson.type === 'Polygon') {
    return isPointInPolygonInclusive(lng, lat, geojson.coordinates as [number, number][][]);
  }
  for (const poly of geojson.coordinates) {
    if (isPointInPolygonInclusive(lng, lat, poly as [number, number][][])) {
      return true;
    }
  }
  return false;
}

function isPointStrictlyInsidePolygon(
  lng: number,
  lat: number,
  polygonRings: [number, number][][]
): boolean {
  if (!polygonRings || polygonRings.length === 0) return false;
  if (!isPointInRingStrictlyInside(lng, lat, polygonRings[0])) {
    return false;
  }
  for (let h = 1; h < polygonRings.length; h++) {
    if (isPointInRingInclusive(lng, lat, polygonRings[h])) {
      return false;
    }
  }
  return true;
}

function singlePolygonInteriorOverlap(
  polyA: [number, number][][],
  polyB: [number, number][][]
): boolean {
  const outerA = polyA[0];
  const outerB = polyB[0];
  if (ringsCrossOrOverlap(outerA, outerB)) {
    return true;
  }
  // Sample edge midpoints and vertices to detect strict containment without crossing
  const samplePoints = (rings: [number, number][][]): [number, number][] => {
    const pts: [number, number][] = [];
    for (const v of rings[0]) pts.push(v);
    for (let i = 0; i < rings[0].length - 1; i++) {
      pts.push([(rings[0][i][0] + rings[0][i + 1][0]) / 2, (rings[0][i][1] + rings[0][i + 1][1]) / 2]);
    }
    return pts;
  };
  for (const [x, y] of samplePoints(polyA)) {
    if (isPointStrictlyInsidePolygon(x, y, polyB)) return true;
  }
  for (const [x, y] of samplePoints(polyB)) {
    if (isPointStrictlyInsidePolygon(x, y, polyA)) return true;
  }
  // Check identical outer polygon overlap (same vertices / edges, non-zero shared interior)
  const centerA: [number, number] = [
    outerA.slice(0, -1).reduce((s, p) => s + p[0], 0) / (outerA.length - 1),
    outerA.slice(0, -1).reduce((s, p) => s + p[1], 0) / (outerA.length - 1),
  ];
  if (isPointStrictlyInsidePolygon(centerA[0], centerA[1], polyA) &&
      isPointStrictlyInsidePolygon(centerA[0], centerA[1], polyB)) {
    return true;
  }
  return false;
}

export function boundariesInteriorOverlap(a: GeoJsonBoundary, b: GeoJsonBoundary): boolean {
  const polysA = a.type === 'Polygon' ? [a.coordinates] : a.coordinates;
  const polysB = b.type === 'Polygon' ? [b.coordinates] : b.coordinates;
  for (const pA of polysA) {
    for (const pB of polysB) {
      if (singlePolygonInteriorOverlap(pA as [number, number][][], pB as [number, number][][])) {
        return true;
      }
    }
  }
  return false;
}

export function haversineDistanceMeters(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number
): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const R = 6371008.8;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
    Math.sin(dLng / 2) * Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(R * c);
}
