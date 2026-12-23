import type { OrderStatus } from './orderState';

export const DEFAULT_DELIVERY_SPEED_KMH = 25;
export const DEFAULT_PREP_BUFFER_MINUTES = 10;

export interface Coordinates {
  lat: number;
  lng: number;
}

export function isValidCoordinates(c: Coordinates): boolean {
  return (
    Number.isFinite(c.lat) &&
    Number.isFinite(c.lng) &&
    c.lat >= -90 &&
    c.lat <= 90 &&
    c.lng >= -180 &&
    c.lng <= 180
  );
}

const EARTH_RADIUS_KM = 6371;
const toRad = (deg: number) => (deg * Math.PI) / 180;

/** Great-circle distance in kilometers using the Haversine formula. */
export function haversineKm(a: Coordinates, b: Coordinates): number {
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const sinLat = Math.sin(dLat / 2);
  const sinLng = Math.sin(dLng / 2);
  const h = sinLat * sinLat + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * sinLng * sinLng;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

export interface RouteMatch {
  matched: boolean;
  pickupGapKm: number;
  dropoffGapKm: number;
  headingCosine: number;
  scoreBonusKm: number;
}

/**
 * Evaluates whether a candidate order can be efficiently batched onto an active order's route.
 * Two orders match when their pickups are close AND either their drop-offs are close or they head
 * in a similar direction (cosine similarity >= minCosine).
 */
export function evaluateRouteBatch(
  activePickup: Coordinates,
  activeDropoff: Coordinates,
  newPickup: Coordinates,
  newDropoff: Coordinates,
  options: { maxPickupGapKm?: number; maxDropoffGapKm?: number; minHeadingCosine?: number } = {},
): RouteMatch {
  const maxPickup = options.maxPickupGapKm ?? 1.5;
  const maxDropoff = options.maxDropoffGapKm ?? 2.5;
  const minCosine = options.minHeadingCosine ?? 0.5;

  const pickupGapKm = haversineKm(activePickup, newPickup);
  const dropoffGapKm = haversineKm(activeDropoff, newDropoff);

  // Local planar direction vectors (accurate at city scale).
  const v1x = activeDropoff.lng - activePickup.lng;
  const v1y = activeDropoff.lat - activePickup.lat;
  const v2x = newDropoff.lng - newPickup.lng;
  const v2y = newDropoff.lat - newPickup.lat;
  const mag1 = Math.hypot(v1x, v1y);
  const mag2 = Math.hypot(v2x, v2y);
  const headingCosine = mag1 > 1e-6 && mag2 > 1e-6 ? (v1x * v2x + v1y * v2y) / (mag1 * mag2) : 1;

  const matched = pickupGapKm <= maxPickup && (dropoffGapKm <= maxDropoff || headingCosine >= minCosine);
  const scoreBonusKm = matched ? Math.max(0.5, 2.0 - dropoffGapKm * 0.4) : 0;

  return {
    matched,
    pickupGapKm: round2(pickupGapKm),
    dropoffGapKm: round2(dropoffGapKm),
    headingCosine: round2(headingCosine),
    scoreBonusKm: round2(scoreBonusKm),
  };
}

export interface EtaResult {
  distanceKm: number | null;
  etaSeconds: number | null;
  etaMinutes: number | null;
  estimatedArrivalAt: string | null;
  basis:
    | 'awaiting_payment'
    | 'prep_plus_route'
    | 'awaiting_rider'
    | 'rider_to_restaurant_plus_delivery'
    | 'rider_to_delivery'
    | 'rider_location_unavailable'
    | 'terminal';
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Computes delivery ETA strictly from real coordinates and order status.
 * Never fabricates a rider location or ETA when required data is missing.
 */
export function computeEta(params: {
  status: OrderStatus;
  restaurantLocation: Coordinates | null;
  deliveryLocation: Coordinates | null;
  riderLocation: Coordinates | null;
  riderAssigned: boolean;
  speedKmh?: number;
  prepBufferMinutes?: number;
  nowMs?: number;
}): EtaResult {
  const speed = params.speedKmh ?? DEFAULT_DELIVERY_SPEED_KMH;
  const prepBufferMin = params.prepBufferMinutes ?? DEFAULT_PREP_BUFFER_MINUTES;
  const nowMs = params.nowMs ?? Date.now();
  const none = (basis: EtaResult['basis'], distanceKm: number | null = null): EtaResult => ({
    distanceKm,
    etaSeconds: null,
    etaMinutes: null,
    estimatedArrivalAt: null,
    basis,
  });

  if (params.status === 'DELIVERED' || params.status === 'CANCELLED') return none('terminal', 0);
  if (params.status === 'PLACED') return none('awaiting_payment');

  const toSeconds = (km: number, extraMin = 0) => Math.max(60, Math.round((km / speed) * 3600 + extraMin * 60));
  const finish = (distanceKm: number, etaSeconds: number, basis: EtaResult['basis']): EtaResult => ({
    distanceKm: round2(distanceKm),
    etaSeconds,
    etaMinutes: Math.max(1, Math.round(etaSeconds / 60)),
    estimatedArrivalAt: new Date(nowMs + etaSeconds * 1000).toISOString(),
    basis,
  });

  if (params.status === 'PICKED_UP') {
    if (!params.riderLocation || !params.deliveryLocation) return none('rider_location_unavailable');
    const dist = haversineKm(params.riderLocation, params.deliveryLocation);
    return finish(dist, toSeconds(dist), 'rider_to_delivery');
  }

  if (params.status === 'READY') {
    if (!params.riderAssigned) {
      const routeDist =
        params.restaurantLocation && params.deliveryLocation
          ? round2(haversineKm(params.restaurantLocation, params.deliveryLocation))
          : null;
      return none('awaiting_rider', routeDist);
    }
    if (!params.riderLocation || !params.restaurantLocation || !params.deliveryLocation) {
      return none('rider_location_unavailable');
    }
    const leg1 = haversineKm(params.riderLocation, params.restaurantLocation);
    const leg2 = haversineKm(params.restaurantLocation, params.deliveryLocation);
    const total = leg1 + leg2;
    return finish(total, toSeconds(total), 'rider_to_restaurant_plus_delivery');
  }

  // ACCEPTED
  if (!params.restaurantLocation || !params.deliveryLocation) return none('rider_location_unavailable');
  const routeDist = haversineKm(params.restaurantLocation, params.deliveryLocation);
  return finish(routeDist, toSeconds(routeDist, prepBufferMin), 'prep_plus_route');
}
