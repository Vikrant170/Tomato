import { EventEmitter } from 'node:events';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { estimateOrderEtaSeconds } from '../src/utils/geo.js';
import { signToken } from '../src/plugins/auth.js';

const bus = new EventEmitter();

const mockOrder = {
  id: '44444444-4444-4444-8444-444444444444',
  customer_id: '11111111-1111-4111-8111-111111111111',
  restaurant_id: '22222222-2222-4222-8222-222222222222',
  rider_id: '33333333-3333-4333-8333-333333333333',
  status: 'PICKED_UP',
  items: [{ name: 'Biryani', quantity: 1, price: 250 }],
  total: '250',
  pickup_lat: 12.9716,
  pickup_lng: 77.5946,
  delivery_lat: 12.9916,
  delivery_lng: 77.6146,
  ready_at: null,
  picked_up_at: null,
  delivered_at: null,
  cancelled_at: null,
  created_at: new Date().toISOString(),
  updated_at: new Date().toISOString(),
};

vi.mock('../src/db/index.js', () => ({
  pool: { query: async () => ({ rows: [], rowCount: 0 }), end: async () => {} },
  query: async (text: string, params: unknown[] = []) => {
    if (text.includes('FROM orders WHERE id = $1')) {
      return params[0] === mockOrder.id
        ? { rows: [mockOrder], rowCount: 1 }
        : { rows: [], rowCount: 0 };
    }
    if (text.includes('WHERE rider_id = $1 AND status IN')) {
      return { rows: [mockOrder], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  },
  withTransaction: async () => ({}),
}));

vi.mock('../src/redis/index.js', () => {
  const hashStore = new Map<string, Record<string, string>>();
  const lastSeen = new Map<string, string>();
  const makePipe = () => {
    const ops: Array<() => unknown> = [];
    const pipe = {
      geoadd: () => {
        ops.push(() => 1);
        return pipe;
      },
      zadd: (_k: string, score: number, id: string) => {
        ops.push(() => {
          lastSeen.set(id, String(score));
          return 1;
        });
        return pipe;
      },
      hset: (k: string, obj: Record<string, string>) => {
        ops.push(() => {
          hashStore.set(k, obj);
          return 1;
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
      pipeline: makePipe,
      hgetall: async (k: string) =>
        hashStore.get(k) ?? { lat: '12.975', lng: '77.598', updated_at: String(Date.now()) },
      zscore: async (_k: string, id: string) =>
        lastSeen.get(id) ?? String(Date.now()),
      publish: async (channel: string, message: string) => {
        bus.emit(channel, channel, message);
        return 1;
      },
    },
    createRedisSubscriber: () => {
      const sub = new EventEmitter() as EventEmitter & {
        subscribe: (ch: string) => Promise<number>;
        unsubscribe: (ch: string) => Promise<number>;
        quit: () => Promise<string>;
      };
      const listeners = new Map<string, (ch: string, msg: string) => void>();
      sub.subscribe = async (ch: string) => {
        const fn = (channel: string, msg: string) => sub.emit('message', channel, msg);
        listeners.set(ch, fn);
        bus.on(ch, fn);
        return 1;
      };
      sub.unsubscribe = async (ch: string) => {
        const fn = listeners.get(ch);
        if (fn) bus.off(ch, fn);
        return 1;
      };
      sub.quit = async () => 'OK';
      return sub;
    },
  };
});

import { buildApp } from '../src/app.js';

describe('M5: ETA Calculation & Live SSE Tracking', () => {
  let app: FastifyInstance;
  let baseUrl: string;

  beforeAll(async () => {
    app = await buildApp();
    await app.listen({ port: 0, host: '127.0.0.1' });
    const addr = app.server.address();
    if (typeof addr === 'object' && addr) {
      baseUrl = `http://127.0.0.1:${addr.port}`;
    }
  });

  afterAll(async () => {
    await app.close();
  });

  it('computes sensible ETA before PICKED_UP, after PICKED_UP, and at DELIVERED', () => {
    const etaReady = estimateOrderEtaSeconds({
      status: 'READY',
      riderLat: 12.96,
      riderLng: 77.58,
      pickupLat: 12.9716,
      pickupLng: 77.5946,
      deliveryLat: 12.9916,
      deliveryLng: 77.6146,
    });
    const etaPickedUp = estimateOrderEtaSeconds({
      status: 'PICKED_UP',
      riderLat: 12.985,
      riderLng: 77.608,
      pickupLat: 12.9716,
      pickupLng: 77.5946,
      deliveryLat: 12.9916,
      deliveryLng: 77.6146,
    });
    const etaDelivered = estimateOrderEtaSeconds({
      status: 'DELIVERED',
      riderLat: 12.9916,
      riderLng: 77.6146,
      pickupLat: 12.9716,
      pickupLng: 77.5946,
      deliveryLat: 12.9916,
      deliveryLng: 77.6146,
    });

    expect(etaReady).toBeGreaterThan(etaPickedUp);
    expect(etaPickedUp).toBeGreaterThan(0);
    expect(etaDelivered).toBe(0);
  });

  it('forbids unrelated customer from subscribing to SSE track', async () => {
    const otherToken = signToken({
      id: '99999999-9999-4999-8999-999999999999',
      role: 'customer',
    });
    const res = await app.inject({
      method: 'GET',
      url: `/api/orders/${mockOrder.id}/track`,
      headers: { authorization: `Bearer ${otherToken}` },
    });
    expect(res.statusCode).toBe(403);
  });

  it('streams initial snapshot and live location ETA updates over SSE', async () => {
    const customerToken = signToken({ id: mockOrder.customer_id, role: 'customer' });
    const riderToken = signToken({ id: mockOrder.rider_id, role: 'rider' });

    const controller = new AbortController();
    const res = await fetch(`${baseUrl}/api/orders/${mockOrder.id}/track`, {
      headers: { authorization: `Bearer ${customerToken}` },
      signal: controller.signal,
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();

    // Read initial snapshot
    const firstChunk = await reader.read();
    const snapshotText = decoder.decode(firstChunk.value);
    expect(snapshotText).toContain('event: snapshot');
    expect(snapshotText).toContain('"eta_seconds"');

    // Trigger rider location ping which publishes to order channel
    const pingRes = await fetch(
      `${baseUrl}/api/riders/${mockOrder.rider_id}/location`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${riderToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ lat: 12.988, lng: 77.611 }),
      }
    );
    expect(pingRes.status).toBe(200);

    const secondChunk = await reader.read();
    const locationText = decoder.decode(secondChunk.value);
    expect(locationText).toContain('event: location');
    expect(locationText).toContain('12.988');

    controller.abort();
  });
});
