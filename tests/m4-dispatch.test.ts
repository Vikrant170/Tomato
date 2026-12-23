import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { signToken } from '../src/plugins/auth.js';

interface MockOffer {
  id: string;
  order_id: string;
  rider_id: string;
  status: string;
  expires_at: string;
  created_at: string;
  responded_at: string | null;
}

interface MockOrder {
  id: string;
  status: string;
  rider_id: string | null;
  pickup_lat: number;
  pickup_lng: number;
  delivery_lat: number;
  delivery_lng: number;
  total: number;
}

interface MockRider {
  id: string;
  role: string;
  capacity: number;
  active_order_count: number;
}

const mockOffers = new Map<string, MockOffer>();
const mockOrders = new Map<string, MockOrder>();
const mockRiders = new Map<string, MockRider>();
const enqueuedDispatches: Array<{ orderId: string; delayMs: number }> = [];
const enqueuedTimeouts: Array<{ offerId: string; orderId: string }> = [];
let nearbyRidersList: Array<{ rider_id: string; distance_km: number }> = [];

// Async mutex to simulate Postgres row-level FOR UPDATE locking in concurrent tests
let txLock: Promise<void> = Promise.resolve();
async function runSerialized<T>(fn: () => Promise<T>): Promise<T> {
  const prev = txLock;
  let release!: () => void;
  txLock = new Promise<void>((res) => {
    release = res;
  });
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

vi.mock('../src/modules/dispatch/queue.js', () => ({
  enqueueDispatchOrder: async (orderId: string, delayMs = 0) => {
    enqueuedDispatches.push({ orderId, delayMs });
  },
  enqueueOfferTimeout: async (offerId: string, orderId: string) => {
    enqueuedTimeouts.push({ offerId, orderId });
  },
  closeDispatchQueue: async () => {},
}));

vi.mock('../src/modules/tracking/pubsub.js', () => ({
  publishOrderEvent: async () => {},
}));

vi.mock('../src/modules/riders/locationService.js', () => ({
  findNearestOnlineRiders: async () => nearbyRidersList,
  updateRiderLocation: async () => ({}),
  getRiderLocation: async () => null,
  sweepOfflineRiders: async () => [],
  startOfflineSweepInterval: () => {},
  stopOfflineSweepInterval: () => {},
}));

let offerSeq = 1;
const nextOfferId = () =>
  `aaaaaaaa-aaaa-4aaa-8aaa-${String(offerSeq++).padStart(12, '0')}`;

vi.mock('../src/db/index.js', () => {
  const execQuery = async (text: string, params: unknown[] = []) => {
    const sql = text.trim();

    if (sql.startsWith('SELECT id, status, rider_id, pickup_lat, pickup_lng')) {
      const order = mockOrders.get(String(params[0]));
      return { rows: order ? [order] : [], rowCount: order ? 1 : 0 };
    }

    if (sql.startsWith('SELECT rider_id, pickup_lat, pickup_lng, delivery_lat, delivery_lng')) {
      const riderIds = new Set(params[0] as string[]);
      const rows = [...mockOrders.values()]
        .filter(
          (o) =>
            o.rider_id &&
            riderIds.has(o.rider_id) &&
            (o.status === 'READY' || o.status === 'PICKED_UP')
        )
        .map((o) => ({
          rider_id: o.rider_id!,
          pickup_lat: o.pickup_lat,
          pickup_lng: o.pickup_lng,
          delivery_lat: o.delivery_lat,
          delivery_lng: o.delivery_lng,
        }));
      return { rows, rowCount: rows.length };
    }

    if (sql.startsWith('SELECT id FROM dispatch_offers')) {
      const orderId = String(params[0]);
      const active = [...mockOffers.values()].filter(
        (o) =>
          o.order_id === orderId &&
          o.status === 'PENDING' &&
          new Date(o.expires_at).getTime() > Date.now()
      );
      return { rows: active.map((o) => ({ id: o.id })), rowCount: active.length };
    }

    if (sql.startsWith('SELECT DISTINCT rider_id FROM dispatch_offers')) {
      const orderId = String(params[0]);
      const ids = [
        ...new Set(
          [...mockOffers.values()]
            .filter((o) => o.order_id === orderId)
            .map((o) => o.rider_id)
        ),
      ];
      return { rows: ids.map((rider_id) => ({ rider_id })), rowCount: ids.length };
    }

    if (sql.startsWith('SELECT id, active_order_count FROM users')) {
      const ids = params[0] as string[];
      const eligible = ids
        .map((id) => mockRiders.get(id))
        .filter((r): r is MockRider => Boolean(r && r.active_order_count < r.capacity))
        .map((r) => ({ id: r.id, active_order_count: r.active_order_count }));
      return { rows: eligible, rowCount: eligible.length };
    }

    if (sql.startsWith('INSERT INTO dispatch_offers')) {
      const id = nextOfferId();
      const offer: MockOffer = {
        id,
        order_id: String(params[0]),
        rider_id: String(params[1]),
        status: 'PENDING',
        expires_at: String(params[2]),
        created_at: new Date().toISOString(),
        responded_at: null,
      };
      mockOffers.set(id, offer);
      return { rows: [{ id }], rowCount: 1 };
    }

    if (sql.startsWith('SELECT id AS offer_id, order_id')) {
      const riderId = String(params[0]);
      const rows = [...mockOffers.values()]
        .filter(
          (o) =>
            o.rider_id === riderId &&
            o.status === 'PENDING' &&
            new Date(o.expires_at).getTime() > Date.now()
        )
        .map((o) => ({ offer_id: o.id, order_id: o.order_id }));
      return { rows, rowCount: rows.length };
    }

    if (sql.startsWith('SELECT * FROM dispatch_offers WHERE id = $1')) {
      const offer = mockOffers.get(String(params[0]));
      return { rows: offer ? [offer] : [], rowCount: offer ? 1 : 0 };
    }

    if (sql.startsWith('SELECT * FROM orders WHERE id = $1')) {
      const order = mockOrders.get(String(params[0]));
      return { rows: order ? [order] : [], rowCount: order ? 1 : 0 };
    }

    if (sql.startsWith('UPDATE users') && sql.includes('active_order_count + 1')) {
      const rider = mockRiders.get(String(params[0]));
      if (!rider || rider.active_order_count >= rider.capacity) {
        return { rows: [], rowCount: 0 };
      }
      rider.active_order_count += 1;
      return { rows: [rider], rowCount: 1 };
    }

    if (sql.startsWith('UPDATE orders') && sql.includes('SET rider_id = $1')) {
      const riderId = String(params[0]);
      const orderId = String(params[1]);
      const order = mockOrders.get(orderId)!;
      order.rider_id = riderId;
      return { rows: [order], rowCount: 1 };
    }

    if (sql.includes("SET status = 'EXPIRED'")) {
      const offer = mockOffers.get(String(params[0]));
      if (offer && offer.status === 'PENDING') {
        offer.status = 'EXPIRED';
        offer.responded_at = new Date().toISOString();
        return { rows: [{ id: offer.id, rider_id: offer.rider_id }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }

    if (sql.includes("SET status = 'ACCEPTED'")) {
      const offer = mockOffers.get(String(params[0]));
      if (offer) {
        offer.status = 'ACCEPTED';
        offer.responded_at = new Date().toISOString();
      }
      return { rows: [], rowCount: 1 };
    }

    if (sql.includes("SET status = 'CANCELLED'")) {
      const orderId = String(params[0]);
      const acceptedId = String(params[1]);
      for (const o of mockOffers.values()) {
        if (o.order_id === orderId && o.id !== acceptedId && o.status === 'PENDING') {
          o.status = 'CANCELLED';
        }
      }
      return { rows: [], rowCount: 1 };
    }

    return { rows: [], rowCount: 0 };
  };

  return {
    pool: { query: execQuery, end: async () => {} },
    query: execQuery,
    withTransaction: async (fn: (client: { query: typeof execQuery }) => Promise<unknown>) =>
      runSerialized(() => fn({ query: execQuery })),
  };
});

import { buildApp } from '../src/app.js';
import {
  processDispatchOrder,
  processOfferTimeout,
} from '../src/modules/dispatch/service.js';

describe('M4: Async Dispatch, Offer Timeout & Concurrency Safety', () => {
  let app: FastifyInstance;
  const rider1Id = '11111111-1111-4111-8111-111111111111';
  const rider2Id = '22222222-2222-4222-8222-222222222222';
  const order1Id = '33333333-3333-4333-8333-333333333331';
  const order2Id = '33333333-3333-4333-8333-333333333332';
  const order3Id = '33333333-3333-4333-8333-333333333333';

  beforeAll(async () => {
    app = await buildApp();
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    mockOffers.clear();
    mockOrders.clear();
    mockRiders.clear();
    enqueuedDispatches.length = 0;
    enqueuedTimeouts.length = 0;
    nearbyRidersList = [];
  });

  it('offers READY order to nearest online rider and exposes GET /api/riders/:id/offers', async () => {
    mockRiders.set(rider1Id, { id: rider1Id, role: 'rider', capacity: 2, active_order_count: 0 });
    mockOrders.set(order1Id, {
      id: order1Id,
      status: 'READY',
      rider_id: null,
      pickup_lat: 12.9716,
      pickup_lng: 77.5946,
      delivery_lat: 12.9816,
      delivery_lng: 77.6046,
      total: 200,
    });
    nearbyRidersList = [{ rider_id: rider1Id, distance_km: 0.4 }];

    const res = await processDispatchOrder(order1Id);
    expect(res.status).toBe('OFFER_CREATED');
    expect(res.riderId).toBe(rider1Id);
    expect(enqueuedTimeouts).toHaveLength(1);

    const rider1Token = signToken({ id: rider1Id, role: 'rider' });
    const offersRes = await app.inject({
      method: 'GET',
      url: `/api/riders/${rider1Id}/offers`,
      headers: { authorization: `Bearer ${rider1Token}` },
    });
    expect(offersRes.statusCode).toBe(200);
    expect(offersRes.json()).toEqual({
      offers: [{ offer_id: res.offerId, order_id: order1Id }],
    });
  });

  it('prevents double assignment under parallel accept requests', async () => {
    mockRiders.set(rider1Id, { id: rider1Id, role: 'rider', capacity: 2, active_order_count: 0 });
    mockRiders.set(rider2Id, { id: rider2Id, role: 'rider', capacity: 2, active_order_count: 0 });
    mockOrders.set(order1Id, {
      id: order1Id,
      status: 'READY',
      rider_id: null,
      pickup_lat: 12.9716,
      pickup_lng: 77.5946,
      delivery_lat: 12.9816,
      delivery_lng: 77.6046,
      total: 250,
    });

    const offer1Id = 'aaaaaaaa-aaaa-4aaa-8aaa-000000000101';
    const offer2Id = 'aaaaaaaa-aaaa-4aaa-8aaa-000000000102';
    const future = new Date(Date.now() + 30_000).toISOString();

    mockOffers.set(offer1Id, {
      id: offer1Id,
      order_id: order1Id,
      rider_id: rider1Id,
      status: 'PENDING',
      expires_at: future,
      created_at: new Date().toISOString(),
      responded_at: null,
    });
    mockOffers.set(offer2Id, {
      id: offer2Id,
      order_id: order1Id,
      rider_id: rider2Id,
      status: 'PENDING',
      expires_at: future,
      created_at: new Date().toISOString(),
      responded_at: null,
    });

    const token1 = signToken({ id: rider1Id, role: 'rider' });
    const token2 = signToken({ id: rider2Id, role: 'rider' });

    const [r1, r2] = await Promise.all([
      app.inject({
        method: 'POST',
        url: `/api/riders/${rider1Id}/offers/${offer1Id}/accept`,
        headers: { authorization: `Bearer ${token1}` },
      }),
      app.inject({
        method: 'POST',
        url: `/api/riders/${rider2Id}/offers/${offer2Id}/accept`,
        headers: { authorization: `Bearer ${token2}` },
      }),
    ]);

    const statuses = [r1.statusCode, r2.statusCode].sort();
    expect(statuses).toEqual([200, 409]);
    expect(mockOrders.get(order1Id)?.rider_id).toBe(rider1Id);
  });

  it('enforces rider capacity under concurrent offer accepts', async () => {
    mockRiders.set(rider1Id, { id: rider1Id, role: 'rider', capacity: 2, active_order_count: 0 });
    for (const oid of [order1Id, order2Id, order3Id]) {
      mockOrders.set(oid, {
        id: oid,
        status: 'READY',
        rider_id: null,
        pickup_lat: 12.97,
        pickup_lng: 77.59,
        delivery_lat: 12.98,
        delivery_lng: 77.6,
        total: 100,
      });
    }

    const future = new Date(Date.now() + 30_000).toISOString();
    const offerIds = [
      'aaaaaaaa-aaaa-4aaa-8aaa-000000000201',
      'aaaaaaaa-aaaa-4aaa-8aaa-000000000202',
      'aaaaaaaa-aaaa-4aaa-8aaa-000000000203',
    ];
    [order1Id, order2Id, order3Id].forEach((oid, idx) => {
      mockOffers.set(offerIds[idx], {
        id: offerIds[idx],
        order_id: oid,
        rider_id: rider1Id,
        status: 'PENDING',
        expires_at: future,
        created_at: new Date().toISOString(),
        responded_at: null,
      });
    });

    const token1 = signToken({ id: rider1Id, role: 'rider' });
    const results = await Promise.all(
      offerIds.map((offerId) =>
        app.inject({
          method: 'POST',
          url: `/api/riders/${rider1Id}/offers/${offerId}/accept`,
          headers: { authorization: `Bearer ${token1}` },
        })
      )
    );

    const successes = results.filter((r) => r.statusCode === 200);
    const rejections = results.filter((r) => r.statusCode === 409);
    expect(successes).toHaveLength(2);
    expect(rejections).toHaveLength(1);
    expect(rejections[0].json().error.code).toBe('RIDER_AT_CAPACITY');
    expect(mockRiders.get(rider1Id)?.active_order_count).toBe(2);
  });

  it('rejects post-timeout accept and re-dispatches to next rider', async () => {
    mockRiders.set(rider1Id, { id: rider1Id, role: 'rider', capacity: 2, active_order_count: 0 });
    mockRiders.set(rider2Id, { id: rider2Id, role: 'rider', capacity: 2, active_order_count: 0 });
    mockOrders.set(order1Id, {
      id: order1Id,
      status: 'READY',
      rider_id: null,
      pickup_lat: 12.97,
      pickup_lng: 77.59,
      delivery_lat: 12.98,
      delivery_lng: 77.6,
      total: 150,
    });

    const expiredOfferId = 'aaaaaaaa-aaaa-4aaa-8aaa-000000000301';
    mockOffers.set(expiredOfferId, {
      id: expiredOfferId,
      order_id: order1Id,
      rider_id: rider1Id,
      status: 'PENDING',
      expires_at: new Date(Date.now() - 1_000).toISOString(),
      created_at: new Date().toISOString(),
      responded_at: null,
    });

    // Timeout job fires and moves to next rider
    const timeoutRes = await processOfferTimeout(expiredOfferId, order1Id);
    expect(timeoutRes.expired).toBe(true);
    expect(enqueuedDispatches).toContainEqual({ orderId: order1Id, delayMs: 0 });

    // Rider 1 tries to accept after timeout
    const token1 = signToken({ id: rider1Id, role: 'rider' });
    const lateAccept = await app.inject({
      method: 'POST',
      url: `/api/riders/${rider1Id}/offers/${expiredOfferId}/accept`,
      headers: { authorization: `Bearer ${token1}` },
    });
    expect(lateAccept.statusCode).toBe(409);
    expect(lateAccept.json().error.code).toBe('OFFER_EXPIRED');

    // Next dispatch skips rider1 and offers to rider2
    nearbyRidersList = [
      { rider_id: rider1Id, distance_km: 0.2 },
      { rider_id: rider2Id, distance_km: 0.8 },
    ];
    const nextDispatch = await processDispatchOrder(order1Id);
    expect(nextDispatch.status).toBe('OFFER_CREATED');
    expect(nextDispatch.riderId).toBe(rider2Id);
  });

  it('batches 2 orders on the same route onto one rider, and skips opposite-route riders', async () => {
    mockRiders.set(rider1Id, { id: rider1Id, role: 'rider', capacity: 2, active_order_count: 1 });
    mockRiders.set(rider2Id, { id: rider2Id, role: 'rider', capacity: 2, active_order_count: 0 });

    // Rider 1 is carrying order1 going to (12.98, 77.60)
    mockOrders.set(order1Id, {
      id: order1Id,
      status: 'PICKED_UP',
      rider_id: rider1Id,
      pickup_lat: 12.9716,
      pickup_lng: 77.5946,
      delivery_lat: 12.98,
      delivery_lng: 77.6,
      total: 200,
    });

    // Order 2 is on the SAME route -> should batch onto closer Rider 1
    mockOrders.set(order2Id, {
      id: order2Id,
      status: 'READY',
      rider_id: null,
      pickup_lat: 12.972,
      pickup_lng: 77.595,
      delivery_lat: 12.981,
      delivery_lng: 77.601,
      total: 220,
    });

    nearbyRidersList = [
      { rider_id: rider1Id, distance_km: 0.2 },
      { rider_id: rider2Id, distance_km: 1.0 },
    ];

    const batchedRes = await processDispatchOrder(order2Id);
    expect(batchedRes.status).toBe('OFFER_CREATED');
    expect(batchedRes.riderId).toBe(rider1Id);
    expect(batchedRes.batched).toBe(true);

    // Order 3 goes 8km in the opposite direction -> should skip Rider 1 and pick free Rider 2
    mockOrders.set(order3Id, {
      id: order3Id,
      status: 'READY',
      rider_id: null,
      pickup_lat: 12.972,
      pickup_lng: 77.595,
      delivery_lat: 12.91,
      delivery_lng: 77.53,
      total: 180,
    });

    const oppositeRes = await processDispatchOrder(order3Id);
    expect(oppositeRes.status).toBe('OFFER_CREATED');
    expect(oppositeRes.riderId).toBe(rider2Id);
    expect(oppositeRes.batched).toBe(false);
  });
});
