import { Redis, type RedisOptions } from 'ioredis';
import { config } from '../config.js';

function buildRedisOptions(): RedisOptions {
  const isTls = config.redisUrl.startsWith('rediss://');
  return {
    maxRetriesPerRequest: null,
    lazyConnect: true,
    tls: isTls ? { rejectUnauthorized: false } : undefined,
  };
}

export const redis = new Redis(config.redisUrl, buildRedisOptions());

export function createRedisSubscriber(): Redis {
  return new Redis(config.redisUrl, buildRedisOptions());
}

export const REDIS_KEYS = {
  ridersGeo: 'riders:geo',
  ridersLastSeen: 'riders:last_seen',
  riderMeta: (riderId: string) => `rider:meta:${riderId}`,
  orderChannel: (orderId: string) => `order:${orderId}:events`,
} as const;
