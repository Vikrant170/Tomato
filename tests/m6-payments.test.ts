import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { signWebhookPayload } from '../src/modules/payments/service.js';

const mockOrders = new Map<
  string,
  {
    id: string;
    customer_id: string;
    restaurant_id: string;
    rider_id: string | null;
    status: string;
    pickup_lat: number;
    pickup_lng: number;
    delivery_lat: number;
    delivery_lng: number;
  }
>();
const mockPaymentEvents = new Set<string>();
const orderEventsLogged: string[] = [];

vi.mock('../src/modules/tracking/pubsub.js', () => ({
  publishOrderEvent: async () => {},
}));

vi.mock('../src/db/index.js', () => {
  const execQuery = async (text: string, params: unknown[] = []) => {
    const sql = text.trim();

    if (sql.startsWith('INSERT INTO payment_events')) {
      const eventId = String(params[0]);
      if (mockPaymentEvents.has(eventId)) {
        return { rows: [], rowCount: 0 };
      }
      mockPaymentEvents.add(eventId);
      return { rows: [{ id: eventId }], rowCount: 1 };
    }

    if (sql.startsWith('SELECT * FROM orders WHERE id = $1')) {
      const order = mockOrders.get(String(params[0]));
      return { rows: order ? [order] : [], rowCount: order ? 1 : 0 };
    }

    if (sql.startsWith('UPDATE orders') && sql.includes("SET status = 'ACCEPTED'")) {
      const order = mockOrders.get(String(params[0]))!;
      order.status = 'ACCEPTED';
      return { rows: [order], rowCount: 1 };
    }

    if (sql.startsWith('INSERT INTO order_events')) {
      orderEventsLogged.push(String(params[1] ?? 'PAYMENT_SUCCEEDED'));
      return { rows: [], rowCount: 1 };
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

import { buildApp } from '../src/app.js';

describe('M6: Payment Webhook Signature, Anti-Replay & Idempotency', () => {
  let app: FastifyInstance;
  const orderId = '55555555-5555-4555-8555-555555555555';

  beforeAll(async () => {
    process.env.PAYMENT_WEBHOOK_SECRET = 'whsec_aiopen_r2_test';
    app = await buildApp();
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    mockOrders.clear();
    mockPaymentEvents.clear();
    orderEventsLogged.length = 0;

    mockOrders.set(orderId, {
      id: orderId,
      customer_id: '11111111-1111-4111-8111-111111111111',
      restaurant_id: '22222222-2222-4222-8222-222222222222',
      rider_id: null,
      status: 'PLACED',
      pickup_lat: 12.9716,
      pickup_lng: 77.5946,
      delivery_lat: 12.9916,
      delivery_lng: 77.6146,
    });
  });

  it('accepts valid signed payment.succeeded webhook and transitions PLACED -> ACCEPTED', async () => {
    const rawBody = JSON.stringify({
      id: 'evt_1001',
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 250 },
    });
    const nowSec = Math.floor(Date.now() / 1000);
    const signature = signWebhookPayload(rawBody, nowSec, 'whsec_aiopen_r2_test');

    const res = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': signature,
      },
      payload: rawBody,
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      received: true,
      duplicate: false,
      order_status: 'ACCEPTED',
    });
    expect(mockOrders.get(orderId)?.status).toBe('ACCEPTED');
  });

  it('processes duplicate webhook idempotently without re-transitioning', async () => {
    const rawBody = JSON.stringify({
      id: 'evt_1002',
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 250 },
    });
    const nowSec = Math.floor(Date.now() / 1000);
    const signature = signWebhookPayload(rawBody, nowSec, 'whsec_aiopen_r2_test');

    const first = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': signature,
      },
      payload: rawBody,
    });
    expect(first.statusCode).toBe(200);
    expect(first.json().duplicate).toBe(false);

    const replay = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': signature,
      },
      payload: rawBody,
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual({ received: true, duplicate: true });
    expect(orderEventsLogged).toHaveLength(1);
  });

  it('rejects forged signature with 401 INVALID_SIGNATURE', async () => {
    const rawBody = JSON.stringify({
      id: 'evt_1003',
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 250 },
    });
    const nowSec = Math.floor(Date.now() / 1000);
    const forged = signWebhookPayload(rawBody, nowSec, 'wrong_secret');

    const res = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': forged,
      },
      payload: rawBody,
    });

    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('INVALID_SIGNATURE');
    expect(mockOrders.get(orderId)?.status).toBe('PLACED');
  });

  it('rejects replayed webhook with stale timestamp (>300s)', async () => {
    const rawBody = JSON.stringify({
      id: 'evt_1004',
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 250 },
    });
    const staleSec = Math.floor(Date.now() / 1000) - 600;
    const staleSig = signWebhookPayload(rawBody, staleSec, 'whsec_aiopen_r2_test');

    const res = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': staleSig,
      },
      payload: rawBody,
    });

    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('INVALID_SIGNATURE');
  });

  it('rejects missing X-Signature header with 401', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({
        id: 'evt_1005',
        type: 'payment.succeeded',
        data: { order_id: orderId, amount: 250 },
      }),
    });

    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('INVALID_SIGNATURE');
  });
});
