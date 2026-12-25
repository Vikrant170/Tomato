import 'dotenv/config';
import crypto from 'node:crypto';
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';

dns.setDefaultResultOrder('ipv4first');

const BASE_URL = (process.env.BASE_URL ?? 'https://tomato-sgeh.onrender.com').replace(/\/$/, '');
const RIDER_COUNT = Number(process.env.RIDER_COUNT ?? 100);
const ORDER_COUNT = Number(process.env.ORDER_COUNT ?? 200);
const RESTAURANT_COUNT = Number(process.env.RESTAURANT_COUNT ?? 10);
const CUSTOMER_COUNT = Number(process.env.CUSTOMER_COUNT ?? 50);
const RIDER_CAPACITY = Number(process.env.RIDER_CAPACITY ?? 2);
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';

const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 12 });
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 12 });

interface Actor {
  id: string;
  token: string;
  capacity?: number;
}

function signWebhook(rawBody: string, timestampSec: number): string {
  const v1 = crypto
    .createHmac('sha256', WEBHOOK_SECRET)
    .update(`${timestampSec}.${rawBody}`)
    .digest('hex');
  return `t=${timestampSec},v1=${v1}`;
}

function requestOnce<T>(
  path: string,
  opts: RequestInit = {}
): Promise<{ status: number; data: T }> {
  return new Promise((resolve, reject) => {
    const url = new URL(`${BASE_URL}${path}`);
    const isHttps = url.protocol === 'https:';
    const lib = isHttps ? https : http;
    const body = typeof opts.body === 'string' ? opts.body : undefined;
    const headers: Record<string, string> = {};

    if (opts.headers) {
      for (const [k, v] of Object.entries(opts.headers as Record<string, string>)) {
        headers[k] = v;
      }
    }
    if (body !== undefined && !headers['content-length']) {
      headers['content-length'] = String(Buffer.byteLength(body));
    }

    const req = lib.request(
      {
        hostname: url.hostname,
        port: url.port || (isHttps ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method: opts.method ?? 'GET',
        headers,
        agent: isHttps ? httpsAgent : httpAgent,
        family: 4,
        timeout: 30_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let data: T;
          try {
            data = JSON.parse(text) as T;
          } catch {
            data = text as unknown as T;
          }
          resolve({ status: res.statusCode ?? 0, data });
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error(`Request timeout after 30000ms for ${path}`));
    });
    req.on('error', reject);
    if (body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

async function api<T>(path: string, opts: RequestInit = {}): Promise<{ status: number; data: T }> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      return await requestOnce<T>(path, opts);
    } catch (err) {
      if (attempt === 3) throw err;
      await sleep(500 * attempt);
    }
  }
  throw new Error(`Unreachable retry failure for ${path}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function mapWithConcurrency<T>(
  items: T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<void>
): Promise<void> {
  let nextIdx = 0;
  const workers = Array.from(
    { length: Math.min(concurrency, items.length) },
    async () => {
      while (nextIdx < items.length) {
        const idx = nextIdx++;
        await fn(items[idx], idx);
      }
    }
  );
  await Promise.all(workers);
}

async function main() {
  console.log(`Starting Tomato Live Render Simulator against ${BASE_URL}`);
  console.log(`Riders: ${RIDER_COUNT} (capacity ${RIDER_CAPACITY}), Orders: ${ORDER_COUNT}`);

  // Warm up /health (handles Render cold starts or transient connect timeouts)
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const h = await api<{ status: string }>('/health');
      if (h.status === 200) break;
    } catch (err) {
      if (attempt === 3) throw err;
      console.log(`Warm-up attempt ${attempt} timed out, retrying in 3s...`);
      await sleep(3_000);
    }
  }

  // 1. Seed actors
  const seedRes = await api<{
    riders: Actor[];
    restaurants: Actor[];
    customers: Actor[];
  }>('/api/eval/actors', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      riders: RIDER_COUNT,
      restaurants: RESTAURANT_COUNT,
      customers: CUSTOMER_COUNT,
      rider_capacity: RIDER_CAPACITY,
      near: { lat: 12.9716, lng: 77.5946 },
    }),
  });

  if (seedRes.status !== 200) {
    throw new Error(`Failed to seed actors: ${seedRes.status} ${JSON.stringify(seedRes.data)}`);
  }

  const { riders, restaurants, customers } = seedRes.data;
  const riderPositions = riders.map(() => ({
    lat: 12.9716 + (Math.random() - 0.5) * 0.04,
    lng: 77.5946 + (Math.random() - 0.5) * 0.04,
  }));

  const orderAssignMap = new Map<string, string>();
  const riderActiveOrders = new Map<string, Set<string>>();
  const ridersWithTwoOrders = new Set<string>();
  let doubleAssignments = 0;
  let capacityBreaches = 0;
  let acceptedOffersCount = 0;
  let deliveredCount = 0;
  let running = true;

  // 2. Rider movement + offer polling + delivery loop (capped concurrency for Render)
  const riderLoop = async () => {
    while (running) {
      await mapWithConcurrency(riders, 10, async (rider, idx) => {
        if (!running) return;
        const pos = riderPositions[idx];
        pos.lat += (Math.random() - 0.5) * 0.001;
        pos.lng += (Math.random() - 0.5) * 0.001;

        await api(`/api/riders/${rider.id}/location`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${rider.token}`,
          },
          body: JSON.stringify(pos),
        });

        const offersRes = await api<{
          offers: Array<{ offer_id: string; order_id: string }>;
        }>(`/api/riders/${rider.id}/offers`, {
          headers: { authorization: `Bearer ${rider.token}` },
        });

        if (offersRes.status === 200 && offersRes.data.offers?.length > 0) {
          const acceptedOrderIds: string[] = [];
          for (const offer of offersRes.data.offers) {
            const acceptRes = await api<{ order_id?: string }>(
              `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`,
              {
                method: 'POST',
                headers: { authorization: `Bearer ${rider.token}` },
              }
            );

            if (acceptRes.status === 200) {
              acceptedOffersCount++;
              const existingRider = orderAssignMap.get(offer.order_id);
              if (existingRider && existingRider !== rider.id) {
                doubleAssignments++;
              }
              orderAssignMap.set(offer.order_id, rider.id);

              if (!riderActiveOrders.has(rider.id)) {
                riderActiveOrders.set(rider.id, new Set());
              }
              const activeSet = riderActiveOrders.get(rider.id)!;
              activeSet.add(offer.order_id);
              if (activeSet.size === 2) {
                ridersWithTwoOrders.add(rider.id);
              }
              if (activeSet.size > RIDER_CAPACITY) {
                capacityBreaches++;
              }
              acceptedOrderIds.push(offer.order_id);
            }
          }

          for (const orderId of acceptedOrderIds) {
            await api(`/api/orders/${orderId}/status`, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                authorization: `Bearer ${rider.token}`,
              },
              body: JSON.stringify({ status: 'PICKED_UP' }),
            });
            await sleep(300);

            const delivered = await api(`/api/orders/${orderId}/status`, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                authorization: `Bearer ${rider.token}`,
              },
              body: JSON.stringify({ status: 'DELIVERED' }),
            });
            if (delivered.status === 200) {
              deliveredCount++;
              riderActiveOrders.get(rider.id)?.delete(orderId);
            }
          }
        }
      });
      await sleep(2_000);
    }
  };

  // Initial location ping so all riders are online in Redis GEO before orders become READY
  await mapWithConcurrency(riders, 10, async (rider, idx) => {
    await api(`/api/riders/${rider.id}/location`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${rider.token}`,
      },
      body: JSON.stringify(riderPositions[idx]),
    });
  });

  const riderTask = riderLoop();

  // 3. Create 200 orders, pay via signed webhook, and mark READY in batches
  const startMs = Date.now();
  const createdOrderIds: string[] = [];
  const batchSize = 10;

  for (let i = 0; i < ORDER_COUNT; i += batchSize) {
    const batch = Array.from({ length: Math.min(batchSize, ORDER_COUNT - i) }, (_, j) => i + j);
    await Promise.all(
      batch.map(async (orderIdx) => {
        const customer = customers[orderIdx % customers.length];
        const restaurant = restaurants[orderIdx % restaurants.length];

        const createRes = await api<{ id: string }>('/api/orders', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${customer.token}`,
            'idempotency-key': `sim-${startMs}-${orderIdx}`,
          },
          body: JSON.stringify({
            restaurant_id: restaurant.id,
            items: [{ name: 'Simulator Meal', quantity: 1, price: 199 }],
            delivery_lat: 12.9716 + (Math.random() - 0.5) * 0.03,
            delivery_lng: 77.5946 + (Math.random() - 0.5) * 0.03,
          }),
        });

        if (createRes.status !== 201 && createRes.status !== 200) {
          throw new Error(`Order create failed: ${createRes.status} ${JSON.stringify(createRes.data)}`);
        }

        const orderId = createRes.data.id;
        createdOrderIds.push(orderId);

        const rawWebhook = JSON.stringify({
          id: `sim_evt_${startMs}_${orderIdx}`,
          type: 'payment.succeeded',
          data: { order_id: orderId, amount: 199 },
        });
        const sig = signWebhook(rawWebhook, Math.floor(Date.now() / 1000));

        await api('/api/payments/webhook', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-signature': sig,
          },
          body: rawWebhook,
        });

        await api(`/api/orders/${orderId}/status`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${restaurant.token}`,
          },
          body: JSON.stringify({ status: 'READY' }),
        });
      })
    );
  }

  // Wait up to 90s for dispatch + deliveries to settle
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline && deliveredCount < ORDER_COUNT) {
    await sleep(1_000);
  }

  running = false;
  await riderTask;

  const elapsedSec = ((Date.now() - startMs) / 1000).toFixed(1);
  console.log('\n--- Render Simulator Summary ---');
  console.log(`Elapsed:            ${elapsedSec}s`);
  console.log(`Orders Created:     ${createdOrderIds.length}`);
  console.log(`Offers Accepted:    ${acceptedOffersCount}`);
  console.log(`Orders Delivered:   ${deliveredCount}`);
  console.log(`Riders w/ 2 Orders: ${ridersWithTwoOrders.size}`);
  console.log(`Double Assignments: ${doubleAssignments}`);
  console.log(`Capacity Breaches:  ${capacityBreaches}`);

  if (doubleAssignments > 0 || capacityBreaches > 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('Render Simulator failed:', err);
  process.exit(1);
});
