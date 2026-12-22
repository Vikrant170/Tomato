import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { signToken } from '../src/plugins/auth.js';

interface MockOrderRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: string;
  items: unknown[];
  total: string;
  pickup_lat: number;
  pickup_lng: number;
  delivery_lat: number;
  delivery_lng: number;
  ready_at: string | null;
  picked_up_at: string | null;
  delivered_at: string | null;
  cancelled_at: string | null;
  created_at: string;
  updated_at: string;
}

const mockOrders = new Map<string, MockOrderRow>();
const mockOffers: Array<{ order_id: string; status: string; created_at: string }> = [];
const mockEvents: Array<{
  order_id: string;
  event_type: string;
  from_status: string | null;
  to_status: string | null;
  created_at: string;
  metadata: Record<string, unknown>;
}> = [];

vi.mock('../src/modules/riders/locationService.js', () => ({
  getRiderLocation: async (riderId: string) => ({
    rider_id: riderId,
    lat: 12.98,
    lng: 77.6,
    updated_at: Date.now(),
    is_online: true,
  }),
  findNearestOnlineRiders: async () => [],
  updateRiderLocation: async () => ({}),
  sweepOfflineRiders: async () => [],
  startOfflineSweepInterval: () => {},
  stopOfflineSweepInterval: () => {},
}));

vi.mock('../src/db/index.js', () => {
  const execQuery = async (text: string, params: unknown[] = []) => {
    const sql = text.trim();

    if (sql.includes('FROM orders WHERE id = $1')) {
      const order = mockOrders.get(String(params[0]));
      return { rows: order ? [order] : [], rowCount: order ? 1 : 0 };
    }

    if (sql.includes('FROM dispatch_offers')) {
      const orderId = String(params[0]);
      const rows = mockOffers.filter((o) => o.order_id === orderId);
      return { rows, rowCount: rows.length };
    }

    if (sql.includes('FROM order_events')) {
      const orderId = String(params[0]);
      const rows = mockEvents.filter((e) => e.order_id === orderId);
      return { rows, rowCount: rows.length };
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

describe('M7: Grounded AI Support & Delay Classification', () => {
  let app: FastifyInstance;
  const customerId = '11111111-1111-4111-8111-111111111111';
  const restaurantId = '22222222-2222-4222-8222-222222222222';
  const riderId = '33333333-3333-4333-8333-333333333333';
  const orderId = '66666666-6666-4666-8666-666666666666';

  beforeAll(async () => {
    delete process.env.GEMINI_API_KEY;
    delete process.env.OPENAI_API_KEY;
    app = await buildApp();
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    mockOrders.clear();
    mockOffers.length = 0;
    mockEvents.length = 0;
  });

  it('answers "why is it late?" with OFFER_TIMEOUT_RETRY when offers expired', async () => {
    mockOrders.set(orderId, {
      id: orderId,
      customer_id: customerId,
      restaurant_id: restaurantId,
      rider_id: null,
      status: 'READY',
      items: [],
      total: '200',
      pickup_lat: 12.9716,
      pickup_lng: 77.5946,
      delivery_lat: 12.9916,
      delivery_lng: 77.6146,
      ready_at: new Date().toISOString(),
      picked_up_at: null,
      delivered_at: null,
      cancelled_at: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    mockOffers.push({
      order_id: orderId,
      status: 'EXPIRED',
      created_at: new Date().toISOString(),
    });

    const token = signToken({ id: customerId, role: 'customer' });
    const res = await app.inject({
      method: 'POST',
      url: '/api/support/ask',
      headers: { authorization: `Bearer ${token}` },
      payload: { order_id: orderId, question: 'why is it late?' },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.status).toBe('READY');
    expect(body.delay_reason).toBe('OFFER_TIMEOUT_RETRY');
    expect(body.answer).toContain('READY');
    expect(body.answer).toContain('timed out');
    expect(body.tools_called).toEqual(
      expect.arrayContaining([
        'get_order_details',
        'get_dispatch_status',
        'get_rider_eta',
        'get_order_timeline',
      ])
    );
  });

  it('answers "where is my order?" with PICKED_UP and live ETA', async () => {
    mockOrders.set(orderId, {
      id: orderId,
      customer_id: customerId,
      restaurant_id: restaurantId,
      rider_id: riderId,
      status: 'PICKED_UP',
      items: [],
      total: '320',
      pickup_lat: 12.9716,
      pickup_lng: 77.5946,
      delivery_lat: 12.9916,
      delivery_lng: 77.6146,
      ready_at: new Date().toISOString(),
      picked_up_at: new Date().toISOString(),
      delivered_at: null,
      cancelled_at: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });

    const token = signToken({ id: customerId, role: 'customer' });
    const res = await app.inject({
      method: 'POST',
      url: '/api/support/ask',
      headers: { authorization: `Bearer ${token}` },
      payload: { order_id: orderId, question: 'where is my order?' },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.status).toBe('PICKED_UP');
    expect(body.delay_reason).toBe('ON_TIME');
    expect(body.answer).toContain('PICKED_UP');
    expect(body.grounded_data.eta.eta_seconds).toBeGreaterThan(0);
  });

  it('rejects unrelated customer from asking about another customer order', async () => {
    mockOrders.set(orderId, {
      id: orderId,
      customer_id: customerId,
      restaurant_id: restaurantId,
      rider_id: null,
      status: 'PLACED',
      items: [],
      total: '100',
      pickup_lat: 12.97,
      pickup_lng: 77.59,
      delivery_lat: 12.99,
      delivery_lng: 77.61,
      ready_at: null,
      picked_up_at: null,
      delivered_at: null,
      cancelled_at: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });

    const otherToken = signToken({
      id: '99999999-9999-4999-8999-999999999999',
      role: 'customer',
    });
    const res = await app.inject({
      method: 'POST',
      url: '/api/support/ask',
      headers: { authorization: `Bearer ${otherToken}` },
      payload: { order_id: orderId, question: 'where is my order?' },
    });
    expect(res.statusCode).toBe(403);
  });

  it('executes Gemini tool-calling loop when GEMINI_API_KEY is configured', async () => {
    mockOrders.set(orderId, {
      id: orderId,
      customer_id: customerId,
      restaurant_id: restaurantId,
      rider_id: null,
      status: 'PLACED',
      items: [],
      total: '150',
      pickup_lat: 12.97,
      pickup_lng: 77.59,
      delivery_lat: 12.99,
      delivery_lng: 77.61,
      ready_at: null,
      picked_up_at: null,
      delivered_at: null,
      cancelled_at: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });

    process.env.GEMINI_API_KEY = 'test-gemini-key';
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      functionCall: {
                        name: 'get_order_details',
                        args: { order_id: orderId },
                      },
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: `Order ${orderId} is currently PLACED awaiting payment confirmation.`,
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200 }
        )
      );

    try {
      const token = signToken({ id: customerId, role: 'customer' });
      const res = await app.inject({
        method: 'POST',
        url: '/api/support/ask',
        headers: { authorization: `Bearer ${token}` },
        payload: { order_id: orderId, question: 'where is my order?' },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json().delay_reason).toBe('PAYMENT_PENDING');
      expect(res.json().answer).toContain('PLACED');
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    } finally {
      delete process.env.GEMINI_API_KEY;
      fetchSpy.mockRestore();
    }
  });
});
