import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { validateOrderTransition } from '../src/modules/orders/stateMachine.js';
import { signToken } from '../src/plugins/auth.js';
import { AppError } from '../src/errors.js';

// In-memory mock for DB transactions so M2 route tests run without requiring a live Postgres instance
const mockUsers = new Map<
  string,
  { id: string; role: string; lat: number; lng: number; capacity: number }
>();
const mockOrders = new Map<string, Record<string, unknown>>();
const mockIdem = new Map<
  string,
  { request_hash: string; response_status: number; response_body: unknown }
>();

let idSeq = 1;
const nextUuid = () =>
  `00000000-0000-4000-8000-${String(idSeq++).padStart(12, '0')}`;

vi.mock('../src/db/index.js', () => {
  const execQuery = async (text: string, params: unknown[] = []) => {
    const sql = text.trim();

    if (sql.startsWith('INSERT INTO users')) {
      const names = (params[0] as string[]) ?? [];
      const lats = (params[1] as number[]) ?? [];
      const lngs = (params[2] as number[]) ?? [];
      const caps = (params[3] as number[] | undefined) ?? [];
      const roleMatch = sql.match(/SELECT '(\w+)'/);
      const role = roleMatch ? roleMatch[1] : 'customer';
      const rows = names.map((_n, idx) => {
        const id = nextUuid();
        const row = {
          id,
          role,
          lat: Number(lats[idx] ?? 12.97),
          lng: Number(lngs[idx] ?? 77.59),
          capacity: Number(caps[idx] ?? 1),
        };
        mockUsers.set(id, row);
        return row;
      });
      return { rows, rowCount: rows.length };
    }

    if (sql.startsWith('SELECT id, role, lat, lng FROM users')) {
      const user = mockUsers.get(String(params[0]));
      return { rows: user ? [user] : [], rowCount: user ? 1 : 0 };
    }

    if (sql.startsWith('SELECT request_hash, response_status, response_body')) {
      const key = `${params[0]}:${params[1]}`;
      const row = mockIdem.get(key);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }

    if (sql.startsWith('INSERT INTO idempotency_keys')) {
      const key = `${params[0]}:${params[1]}`;
      mockIdem.set(key, {
        request_hash: String(params[2]),
        response_status: 201,
        response_body: JSON.parse(String(params[3])),
      });
      return { rows: [], rowCount: 1 };
    }

    if (sql.startsWith('INSERT INTO orders')) {
      const id = nextUuid();
      const now = new Date().toISOString();
      const order = {
        id,
        customer_id: params[0],
        restaurant_id: params[1],
        rider_id: null,
        status: 'PLACED',
        items: JSON.parse(String(params[2])),
        total: String(params[3]),
        pickup_lat: params[4],
        pickup_lng: params[5],
        delivery_lat: params[6],
        delivery_lng: params[7],
        ready_at: null,
        picked_up_at: null,
        delivered_at: null,
        cancelled_at: null,
        created_at: now,
        updated_at: now,
      };
      mockOrders.set(id, order);
      return { rows: [order], rowCount: 1 };
    }

    if (sql.startsWith('INSERT INTO order_events')) {
      return { rows: [], rowCount: 1 };
    }

    if (sql.startsWith('SELECT * FROM orders WHERE id = $1')) {
      const order = mockOrders.get(String(params[0]));
      return { rows: order ? [order] : [], rowCount: order ? 1 : 0 };
    }

    if (sql.startsWith('UPDATE orders')) {
      const id = String(params[0]);
      const status = String(params[1]);
      const order = mockOrders.get(id)!;
      const updated = { ...order, status, updated_at: new Date().toISOString() };
      mockOrders.set(id, updated);
      return { rows: [updated], rowCount: 1 };
    }

    return { rows: [], rowCount: 0 };
  };

  return {
    pool: { query: execQuery, end: async () => {} },
    query: execQuery,
    withTransaction: async (fn: (client: { query: typeof execQuery }) => Promise<unknown>) =>
      fn({ query: execQuery }),
  };
});

vi.mock('../src/modules/dispatch/queue.js', () => ({
  enqueueDispatchOrder: async () => {},
  enqueueOfferTimeout: async () => {},
  closeDispatchQueue: async () => {},
}));

vi.mock('../src/modules/tracking/pubsub.js', () => ({
  publishOrderEvent: async () => {},
}));

vi.mock('../src/modules/riders/locationService.js', () => ({
  findNearestOnlineRiders: async () => [],
  updateRiderLocation: async () => ({}),
  getRiderLocation: async () => null,
  sweepOfflineRiders: async () => [],
  startOfflineSweepInterval: () => {},
  stopOfflineSweepInterval: () => {},
}));

import { buildApp } from '../src/app.js';

describe('M2: Order State Machine Unit Tests', () => {
  const ownership = {
    customer_id: 'cust-1',
    restaurant_id: 'rest-1',
    rider_id: 'rider-1',
  };

  it('allows legal transitions by authorized actors', () => {
    expect(() =>
      validateOrderTransition({
        from: 'PLACED',
        to: 'ACCEPTED',
        actor: { id: 'admin-1', role: 'admin' },
        order: ownership,
      })
    ).not.toThrow();

    expect(() =>
      validateOrderTransition({
        from: 'ACCEPTED',
        to: 'READY',
        actor: { id: 'rest-1', role: 'restaurant' },
        order: ownership,
      })
    ).not.toThrow();

    expect(() =>
      validateOrderTransition({
        from: 'READY',
        to: 'PICKED_UP',
        actor: { id: 'rider-1', role: 'rider' },
        order: ownership,
      })
    ).not.toThrow();

    expect(() =>
      validateOrderTransition({
        from: 'PICKED_UP',
        to: 'DELIVERED',
        actor: { id: 'rider-1', role: 'rider' },
        order: ownership,
      })
    ).not.toThrow();
  });

  it('rejects illegal state jumps with INVALID_TRANSITION', () => {
    expect(() =>
      validateOrderTransition({
        from: 'PLACED',
        to: 'READY',
        actor: { id: 'admin-1', role: 'admin' },
        order: ownership,
      })
    ).toThrowError(AppError);

    expect(() =>
      validateOrderTransition({
        from: 'DELIVERED',
        to: 'CANCELLED',
        actor: { id: 'admin-1', role: 'admin' },
        order: ownership,
      })
    ).toThrowError(AppError);

    expect(() =>
      validateOrderTransition({
        from: 'PICKED_UP',
        to: 'CANCELLED',
        actor: { id: 'cust-1', role: 'customer' },
        order: ownership,
      })
    ).toThrowError(AppError);
  });

  it('blocks non-admin from accepting order without payment webhook', () => {
    expect(() =>
      validateOrderTransition({
        from: 'PLACED',
        to: 'ACCEPTED',
        actor: { id: 'rest-1', role: 'restaurant' },
        order: ownership,
      })
    ).toThrowError(/payment succeeds/i);
  });

  it('blocks unassigned rider from picking up order', () => {
    expect(() =>
      validateOrderTransition({
        from: 'READY',
        to: 'PICKED_UP',
        actor: { id: 'rider-other', role: 'rider' },
        order: ownership,
      })
    ).toThrowError(/assigned rider/i);
  });
});

describe('M2: Orders API & Idempotency & Eval Hooks', () => {
  let app: FastifyInstance;
  let customerId: string;
  let customerToken: string;
  let restaurantId: string;
  let restaurantToken: string;

  beforeAll(async () => {
    process.env.ENABLE_EVAL_HOOKS = 'true';
    app = await buildApp();
    await app.ready();

    const evalRes = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: {
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 2,
      },
    });
    expect(evalRes.statusCode).toBe(200);
    const actors = evalRes.json();
    customerId = actors.customers[0].id;
    customerToken = actors.customers[0].token;
    restaurantId = actors.restaurants[0].id;
    restaurantToken = actors.restaurants[0].token;
  });

  afterAll(async () => {
    await app.close();
  });

  it('requires Idempotency-Key header on POST /api/orders', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { authorization: `Bearer ${customerToken}` },
      payload: {
        restaurant_id: restaurantId,
        items: [{ name: 'Biryani', quantity: 1, price: 250 }],
        delivery_lat: 12.98,
        delivery_lng: 77.6,
      },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
  });

  it('creates order idempotently and rejects conflicting payload with same key', async () => {
    const payload = {
      restaurant_id: restaurantId,
      items: [{ name: 'Dosa', quantity: 2, price: 120 }],
      delivery_lat: 12.98,
      delivery_lng: 77.6,
    };

    const first = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${customerToken}`,
        'idempotency-key': 'idem-key-1',
      },
      payload,
    });
    expect(first.statusCode).toBe(201);
    const order1 = first.json();
    expect(order1.status).toBe('PLACED');
    expect(order1.total).toBe(240);
    expect(order1.customer_id).toBe(customerId);

    const replay = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${customerToken}`,
        'idempotency-key': 'idem-key-1',
      },
      payload,
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.json().id).toBe(order1.id);

    const conflict = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${customerToken}`,
        'idempotency-key': 'idem-key-1',
      },
      payload: {
        ...payload,
        items: [{ name: 'Dosa', quantity: 5, price: 120 }],
      },
    });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().error.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('transitions order status and rejects illegal transitions', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${customerToken}`,
        'idempotency-key': 'idem-key-2',
      },
      payload: {
        restaurant_id: restaurantId,
        items: [{ name: 'Idli', quantity: 1, price: 80 }],
        delivery_lat: 12.98,
        delivery_lng: 77.6,
      },
    });
    const orderId = created.json().id;

    // Illegal jump PLACED -> READY
    const illegal = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${restaurantToken}` },
      payload: { status: 'READY' },
    });
    expect(illegal.statusCode).toBe(409);
    expect(illegal.json().error.code).toBe('INVALID_TRANSITION');

    // Admin accepts (simulating payment succeeded)
    const adminToken = signToken({ id: '00000000-0000-4000-8000-999999999999', role: 'admin' });
    const accepted = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { status: 'ACCEPTED' },
    });
    expect(accepted.statusCode).toBe(200);
    expect(accepted.json().status).toBe('ACCEPTED');

    // Restaurant marks READY
    const ready = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${restaurantToken}` },
      payload: { status: 'READY' },
    });
    expect(ready.statusCode).toBe(200);
    expect(ready.json().status).toBe('READY');

    // GET /api/orders/:id
    const fetched = await app.inject({
      method: 'GET',
      url: `/api/orders/${orderId}`,
      headers: { authorization: `Bearer ${customerToken}` },
    });
    expect(fetched.statusCode).toBe(200);
    expect(fetched.json().status).toBe('READY');
  });
});
