const EARTH_RADIUS_KM = 6371;
const ROAD_DETOUR_FACTOR = 1.3;
const AVG_CITY_SPEED_KMH = 25;
const DEFAULT_PREP_SECONDS = 180;

export function haversineKm(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number
): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_KM * c;
}

export function travelSeconds(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number
): number {
  const km = haversineKm(lat1, lng1, lat2, lng2) * ROAD_DETOUR_FACTOR;
  return Math.max(30, Math.round((km / AVG_CITY_SPEED_KMH) * 3600));
}

export function estimateOrderEtaSeconds(params: {
  status: string;
  riderLat: number | null;
  riderLng: number | null;
  pickupLat: number;
  pickupLng: number;
  deliveryLat: number;
  deliveryLng: number;
}): number {
  const {
    status,
    riderLat,
    riderLng,
    pickupLat,
    pickupLng,
    deliveryLat,
    deliveryLng,
  } = params;

  if (status === 'DELIVERED' || status === 'CANCELLED') {
    return 0;
  }

  const legRestaurantToCustomer = travelSeconds(
    pickupLat,
    pickupLng,
    deliveryLat,
    deliveryLng
  );

  if (status === 'PICKED_UP') {
    if (riderLat !== null && riderLng !== null) {
      return travelSeconds(riderLat, riderLng, deliveryLat, deliveryLng);
    }
    return legRestaurantToCustomer;
  }

  if (riderLat !== null && riderLng !== null) {
    const legRiderToRestaurant = travelSeconds(
      riderLat,
      riderLng,
      pickupLat,
      pickupLng
    );
    const prepBuffer = status === 'READY' ? 60 : DEFAULT_PREP_SECONDS;
    return legRiderToRestaurant + prepBuffer + legRestaurantToCustomer;
  }

  return DEFAULT_PREP_SECONDS + legRestaurantToCustomer;
}

export interface RouteEndpoints {
  pickup_lat: number;
  pickup_lng: number;
  delivery_lat: number;
  delivery_lng: number;
}

export function evaluateRouteBatch(
  existingOrder: RouteEndpoints,
  newOrder: RouteEndpoints,
  maxDetourKm = 2.5
): { batchable: boolean; detourKm: number } {
  const pickupGapKm = haversineKm(
    existingOrder.pickup_lat,
    existingOrder.pickup_lng,
    newOrder.pickup_lat,
    newOrder.pickup_lng
  );
  const dropoffGapKm = haversineKm(
    existingOrder.delivery_lat,
    existingOrder.delivery_lng,
    newOrder.delivery_lat,
    newOrder.delivery_lng
  );
  const detourKm = Number((pickupGapKm + dropoffGapKm).toFixed(3));
  return {
    batchable: detourKm <= maxDetourKm,
    detourKm,
  };
}
