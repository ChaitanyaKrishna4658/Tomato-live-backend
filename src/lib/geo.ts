const EARTH_RADIUS_KM = 6371;
// ~1.1 km grid cell size at equator for O(1) spatial bucketing
const GRID_CELL_DEG = 0.01;
const AVG_CITY_SPEED_KMH = 22;
const AVG_CITY_SPEED_MPS = (AVG_CITY_SPEED_KMH * 1000) / 3600; // ~6.11 m/s

export interface GeoPoint {
  lat: number;
  lng: number;
}

export function toRadians(deg: number): number {
  return (deg * Math.PI) / 180;
}

export function toDegrees(rad: number): number {
  return (rad * 180) / Math.PI;
}

/**
 * Great-circle Haversine distance in kilometers.
 */
export function haversineKm(a: GeoPoint, b: GeoPoint): number {
  const dLat = toRadians(b.lat - a.lat);
  const dLng = toRadians(b.lng - a.lng);
  const lat1 = toRadians(a.lat);
  const lat2 = toRadians(b.lat);

  const sinDLat = Math.sin(dLat / 2);
  const sinDLng = Math.sin(dLng / 2);
  const h = sinDLat * sinDLat + Math.cos(lat1) * Math.cos(lat2) * sinDLng * sinDLng;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * Initial compass bearing (0-360 deg) from point a to point b.
 */
export function bearingDegrees(a: GeoPoint, b: GeoPoint): number {
  const lat1 = toRadians(a.lat);
  const lat2 = toRadians(b.lat);
  const dLng = toRadians(b.lng - a.lng);
  const y = Math.sin(dLng) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLng);
  return (toDegrees(Math.atan2(y, x)) + 360) % 360;
}

/**
 * Smallest angle difference between two bearings in degrees (0-180).
 */
export function angleDiffDegrees(b1: number, b2: number): number {
  const diff = Math.abs(b1 - b2) % 360;
  return diff > 180 ? 360 - diff : diff;
}

/**
 * Convert lat/lng to integer spatial grid cell key.
 */
export function toGridCell(lat: number, lng: number): { x: number; y: number; key: string } {
  const y = Math.floor(lat / GRID_CELL_DEG);
  const x = Math.floor(lng / GRID_CELL_DEG);
  return { x, y, key: `${y}:${x}` };
}

/**
 * Return all grid cell keys covering a circle of radiusKm around (lat, lng).
 */
export function getNearbyGridCells(lat: number, lng: number, radiusKm: number): string[] {
  const latDelta = radiusKm / 111.0;
  const cosLat = Math.max(0.1, Math.cos(toRadians(lat)));
  const lngDelta = radiusKm / (111.0 * cosLat);

  const minY = Math.floor((lat - latDelta) / GRID_CELL_DEG);
  const maxY = Math.floor((lat + latDelta) / GRID_CELL_DEG);
  const minX = Math.floor((lng - lngDelta) / GRID_CELL_DEG);
  const maxX = Math.floor((lng + lngDelta) / GRID_CELL_DEG);

  const cells: string[] = [];
  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      cells.push(`${y}:${x}`);
    }
  }
  return cells;
}

/**
 * Estimate travel time in seconds, clamping rider speed to sane city bounds.
 * Applies a 1.25x urban road winding factor over straight-line distance.
 */
export function estimateTravelSeconds(from: GeoPoint, to: GeoPoint, speedMps?: number | null): number {
  const straightKm = haversineKm(from, to);
  const roadMeters = straightKm * 1000 * 1.25;
  const effectiveSpeed =
    speedMps && speedMps >= 1.5 && speedMps <= 25 ? speedMps : AVG_CITY_SPEED_MPS;
  return Math.max(30, Math.round(roadMeters / effectiveSpeed));
}

/**
 * Compute full ETA in seconds for an order depending on its lifecycle stage.
 */
export function computeOrderEtaSeconds(params: {
  status: string;
  restaurant: GeoPoint;
  dropoff: GeoPoint;
  riderLocation?: GeoPoint | null;
  riderSpeedMps?: number | null;
  estimatedPrepMinutes?: number;
  acceptedAt?: Date | null;
  now?: Date;
}): number | null {
  const {
    status,
    restaurant,
    dropoff,
    riderLocation,
    riderSpeedMps,
    estimatedPrepMinutes = 15,
    acceptedAt,
    now = new Date(),
  } = params;

  if (status === "DELIVERED" || status === "CANCELLED") {
    return 0;
  }

  const restaurantToDropoff = estimateTravelSeconds(restaurant, dropoff, riderSpeedMps);

  if (status === "PICKED_UP") {
    const origin = riderLocation ?? restaurant;
    return estimateTravelSeconds(origin, dropoff, riderSpeedMps);
  }

  if (status === "READY") {
    const pickupBuffer = 120; // 2 min handoff buffer
    if (riderLocation) {
      return estimateTravelSeconds(riderLocation, restaurant, riderSpeedMps) + pickupBuffer + restaurantToDropoff;
    }
    // No rider yet: assume ~4 min dispatch+approach
    return 240 + pickupBuffer + restaurantToDropoff;
  }

  if (status === "ACCEPTED") {
    const elapsedSec = acceptedAt ? Math.max(0, Math.floor((now.getTime() - acceptedAt.getTime()) / 1000)) : 0;
    const remainingPrep = Math.max(120, estimatedPrepMinutes * 60 - elapsedSec);
    return remainingPrep + restaurantToDropoff;
  }

  // PLACED
  return estimatedPrepMinutes * 60 + restaurantToDropoff;
}

export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}
