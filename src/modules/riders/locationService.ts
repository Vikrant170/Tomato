import { config } from '../../config.js';
import { query } from '../../db/index.js';
import { redis, REDIS_KEYS } from '../../redis/index.js';
import { estimateOrderEtaSeconds } from '../../utils/geo.js';
import { publishOrderEvent } from '../tracking/pubsub.js';

export interface RiderLocation {
  rider_id: string;
  lat: number;
  lng: number;
  updated_at: number;
  is_online: boolean;
}

export interface NearbyRider {
  rider_id: string;
  distance_km: number;
}

export async function updateRiderLocation(params: {
  riderId: string;
  lat: number;
  lng: number;
  nowMs?: number;
}): Promise<RiderLocation> {
  const { riderId, lat, lng, nowMs = Date.now() } = params;

  const pipeline = redis.pipeline();
  pipeline.geoadd(REDIS_KEYS.ridersGeo, lng, lat, riderId);
  pipeline.zadd(REDIS_KEYS.ridersLastSeen, nowMs, riderId);
  pipeline.hset(REDIS_KEYS.riderMeta(riderId), {
    lat: String(lat),
    lng: String(lng),
    updated_at: String(nowMs),
  });
  await pipeline.exec();

  const activeOrders = await query<{
    id: string;
    status: string;
    pickup_lat: number;
    pickup_lng: number;
    delivery_lat: number;
    delivery_lng: number;
  }>(
    `SELECT id, status, pickup_lat, pickup_lng, delivery_lat, delivery_lng
     FROM orders
     WHERE rider_id = $1 AND status IN ('READY', 'PICKED_UP')`,
    [riderId]
  ).catch(() => ({ rows: [] }));

  for (const order of activeOrders.rows) {
    await publishOrderEvent(order.id, {
      type: 'location',
      status: order.status,
      rider_id: riderId,
      rider_location: { lat, lng },
      eta_seconds: estimateOrderEtaSeconds({
        status: order.status,
        riderLat: lat,
        riderLng: lng,
        pickupLat: order.pickup_lat,
        pickupLng: order.pickup_lng,
        deliveryLat: order.delivery_lat,
        deliveryLng: order.delivery_lng,
      }),
    }).catch(() => {});
  }

  return {
    rider_id: riderId,
    lat,
    lng,
    updated_at: nowMs,
    is_online: true,
  };
}

export async function getRiderLocation(
  riderId: string,
  nowMs: number = Date.now()
): Promise<RiderLocation | null> {
  const [meta, lastSeenStr] = await Promise.all([
    redis.hgetall(REDIS_KEYS.riderMeta(riderId)),
    redis.zscore(REDIS_KEYS.ridersLastSeen, riderId),
  ]);

  if (!meta || !meta.lat || !meta.lng) {
    return null;
  }

  const updatedAt = lastSeenStr
    ? Number(lastSeenStr)
    : Number(meta.updated_at ?? 0);
  const isOnline = nowMs - updatedAt <= config.riderOfflineThresholdMs;

  return {
    rider_id: riderId,
    lat: Number(meta.lat),
    lng: Number(meta.lng),
    updated_at: updatedAt,
    is_online: isOnline,
  };
}

export async function findNearestOnlineRiders(params: {
  lat: number;
  lng: number;
  radiusKm: number;
  limit?: number;
  nowMs?: number;
}): Promise<NearbyRider[]> {
  const { lat, lng, radiusKm, limit = 25, nowMs = Date.now() } = params;
  const cutoffMs = nowMs - config.riderOfflineThresholdMs;

  const raw = (await redis.geosearch(
    REDIS_KEYS.ridersGeo,
    'FROMLONLAT',
    lng,
    lat,
    'BYRADIUS',
    radiusKm,
    'km',
    'ASC',
    'COUNT',
    limit,
    'WITHDIST'
  )) as Array<[string, string]>;

  if (!raw || raw.length === 0) {
    return [];
  }

  const scorePipeline = redis.pipeline();
  for (const [riderId] of raw) {
    scorePipeline.zscore(REDIS_KEYS.ridersLastSeen, riderId);
  }
  const scores = await scorePipeline.exec();

  const online: NearbyRider[] = [];
  const staleIds: string[] = [];

  raw.forEach(([riderId, distStr], idx) => {
    const scoreVal = scores?.[idx]?.[1];
    const lastSeen = scoreVal ? Number(scoreVal) : 0;
    if (lastSeen >= cutoffMs) {
      online.push({
        rider_id: riderId,
        distance_km: Number(distStr),
      });
    } else {
      staleIds.push(riderId);
    }
  });

  if (staleIds.length > 0) {
    const cleanup = redis.pipeline();
    cleanup.zrem(REDIS_KEYS.ridersGeo, ...staleIds);
    cleanup.zrem(REDIS_KEYS.ridersLastSeen, ...staleIds);
    await cleanup.exec();
  }

  return online;
}

export async function sweepOfflineRiders(
  nowMs: number = Date.now()
): Promise<string[]> {
  const cutoffMs = nowMs - config.riderOfflineThresholdMs;
  const staleIds = await redis.zrangebyscore(
    REDIS_KEYS.ridersLastSeen,
    '-inf',
    cutoffMs
  );

  if (staleIds.length === 0) {
    return [];
  }

  const pipeline = redis.pipeline();
  pipeline.zrem(REDIS_KEYS.ridersGeo, ...staleIds);
  pipeline.zrem(REDIS_KEYS.ridersLastSeen, ...staleIds);
  await pipeline.exec();

  await query(
    `UPDATE users SET is_online = FALSE WHERE id = ANY($1::uuid[]) AND role = 'rider'`,
    [staleIds]
  );

  return staleIds;
}

let sweepTimer: NodeJS.Timeout | null = null;

export function startOfflineSweepInterval(intervalMs = 10_000): void {
  if (sweepTimer) return;
  sweepTimer = setInterval(() => {
    sweepOfflineRiders().catch((err) => {
      console.error('Offline rider sweep failed:', err);
    });
  }, intervalMs);
  sweepTimer.unref();
}

export function stopOfflineSweepInterval(): void {
  if (sweepTimer) {
    clearInterval(sweepTimer);
    sweepTimer = null;
  }
}
