import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { signToken } from '../src/plugins/auth.js';

function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number) {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

const geoStore = new Map<string, { lat: number; lng: number }>();
const lastSeenStore = new Map<string, number>();
const hashStore = new Map<string, Record<string, string>>();
const dbOfflineUpdates: string[][] = [];

vi.mock('../src/db/index.js', () => ({
  pool: { query: async () => ({ rows: [], rowCount: 0 }), end: async () => {} },
  query: async (text: string, params: unknown[] = []) => {
    if (text.includes('SET is_online = FALSE')) {
      dbOfflineUpdates.push(params[0] as string[]);
    }
    return { rows: [], rowCount: 0 };
  },
  withTransaction: async () => ({}),
}));

vi.mock('../src/redis/index.js', () => {
  const makePipeline = () => {
    const ops: Array<() => unknown> = [];
    const pipe = {
      geoadd: (_key: string, lng: number, lat: number, member: string) => {
        ops.push(() => {
          geoStore.set(member, { lat, lng });
          return 1;
        });
        return pipe;
      },
      zadd: (_key: string, score: number, member: string) => {
        ops.push(() => {
          lastSeenStore.set(member, score);
          return 1;
        });
        return pipe;
      },
      hset: (_key: string, obj: Record<string, string>) => {
        ops.push(() => {
          hashStore.set(_key, obj);
          return 1;
        });
        return pipe;
      },
      zscore: (_key: string, member: string) => {
        ops.push(() => {
          const val = lastSeenStore.get(member);
          return val !== undefined ? String(val) : null;
        });
        return pipe;
      },
      zrem: (key: string, ...members: string[]) => {
        ops.push(() => {
          for (const m of members) {
            if (key === 'riders:geo') geoStore.delete(m);
            if (key === 'riders:last_seen') lastSeenStore.delete(m);
          }
          return members.length;
        });
        return pipe;
      },
      exec: async () => ops.map((fn) => [null, fn()]),
    };
    return pipe;
  };

  return {
    REDIS_KEYS: {
      ridersGeo: 'riders:geo',
      ridersLastSeen: 'riders:last_seen',
      riderMeta: (id: string) => `rider:meta:${id}`,
      orderChannel: (id: string) => `order:${id}:events`,
    },
    redis: {
      pipeline: makePipeline,
      hgetall: async (key: string) => hashStore.get(key) ?? {},
      zscore: async (_key: string, member: string) => {
        const val = lastSeenStore.get(member);
        return val !== undefined ? String(val) : null;
      },
      zrangebyscore: async (_key: string, _min: string, max: number) => {
        const res: string[] = [];
        for (const [id, score] of lastSeenStore.entries()) {
          if (score <= max) res.push(id);
        }
        return res;
      },
      geosearch: async (
        _key: string,
        _from: string,
        lng: number,
        lat: number,
        _by: string,
        radiusKm: number,
        _unit: string,
        _asc: string,
        _count: string,
        limit: number
      ) => {
        const results: Array<[string, string, number]> = [];
        for (const [id, pos] of geoStore.entries()) {
          const dist = haversineKm(lat, lng, pos.lat, pos.lng);
          if (dist <= radiusKm) {
            results.push([id, dist.toFixed(4), dist]);
          }
        }
        results.sort((a, b) => a[2] - b[2]);
        return results.slice(0, limit).map(([id, d]) => [id, d]);
      },
    },
    createRedisSubscriber: () => ({}),
  };
});

import { buildApp } from '../src/app.js';
import {
  findNearestOnlineRiders,
  sweepOfflineRiders,
  updateRiderLocation,
} from '../src/modules/riders/locationService.js';

describe('M3: Rider Locations & 60s Offline Detection', () => {
  let app: FastifyInstance;
  const rider1Id = '11111111-1111-4111-8111-111111111111';
  const rider2Id = '22222222-2222-4222-8222-222222222222';
  const customerId = '33333333-3333-4333-8333-333333333333';

  beforeAll(async () => {
    app = await buildApp();
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    geoStore.clear();
    lastSeenStore.clear();
    hashStore.clear();
    dbOfflineUpdates.length = 0;
  });

  it('allows rider to ping own location and rejects other riders / customers', async () => {
    const rider1Token = signToken({ id: rider1Id, role: 'rider' });
    const customerToken = signToken({ id: customerId, role: 'customer' });

    const ok = await app.inject({
      method: 'POST',
      url: `/api/riders/${rider1Id}/location`,
      headers: { authorization: `Bearer ${rider1Token}` },
      payload: { lat: 12.9716, lng: 77.5946 },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().is_online).toBe(true);

    const otherRider = await app.inject({
      method: 'POST',
      url: `/api/riders/${rider2Id}/location`,
      headers: { authorization: `Bearer ${rider1Token}` },
      payload: { lat: 12.9716, lng: 77.5946 },
    });
    expect(otherRider.statusCode).toBe(403);

    const cust = await app.inject({
      method: 'POST',
      url: `/api/riders/${rider1Id}/location`,
      headers: { authorization: `Bearer ${customerToken}` },
      payload: { lat: 12.9716, lng: 77.5946 },
    });
    expect(cust.statusCode).toBe(403);
  });

  it('validates lat/lng bounds', async () => {
    const rider1Token = signToken({ id: rider1Id, role: 'rider' });
    const bad = await app.inject({
      method: 'POST',
      url: `/api/riders/${rider1Id}/location`,
      headers: { authorization: `Bearer ${rider1Token}` },
      payload: { lat: 200, lng: 77.59 },
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe('VALIDATION_ERROR');
  });

  it('returns nearest online riders sorted by distance and filters out >60s silent riders', async () => {
    const now = 1_700_000_000_000;

    // Rider 1 is closer (0 km) but silent for 65 seconds (offline)
    await updateRiderLocation({
      riderId: rider1Id,
      lat: 12.9716,
      lng: 77.5946,
      nowMs: now - 65_000,
    });

    // Rider 2 is ~1.1 km away and active 5s ago (online)
    await updateRiderLocation({
      riderId: rider2Id,
      lat: 12.9816,
      lng: 77.5946,
      nowMs: now - 5_000,
    });

    const nearby = await findNearestOnlineRiders({
      lat: 12.9716,
      lng: 77.5946,
      radiusKm: 5,
      nowMs: now,
    });

    expect(nearby).toHaveLength(1);
    expect(nearby[0].rider_id).toBe(rider2Id);
    expect(geoStore.has(rider1Id)).toBe(false);
  });

  it('sweeps offline riders from Redis and marks them offline in Postgres', async () => {
    const now = 1_700_000_000_000;
    await updateRiderLocation({
      riderId: rider1Id,
      lat: 12.9716,
      lng: 77.5946,
      nowMs: now - 70_000,
    });
    await updateRiderLocation({
      riderId: rider2Id,
      lat: 12.975,
      lng: 77.595,
      nowMs: now - 10_000,
    });

    const swept = await sweepOfflineRiders(now);
    expect(swept).toEqual([rider1Id]);
    expect(geoStore.has(rider1Id)).toBe(false);
    expect(geoStore.has(rider2Id)).toBe(true);
    expect(dbOfflineUpdates).toEqual([[rider1Id]]);
  });
});
