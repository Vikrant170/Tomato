import crypto from 'node:crypto';
import { config } from '../../config.js';
import { withTransaction } from '../../db/index.js';
import { AppError } from '../../errors.js';
import { estimateOrderEtaSeconds } from '../../utils/geo.js';
import { validateOrderTransition, type OrderStatus } from '../orders/stateMachine.js';
import { publishOrderEvent } from '../tracking/pubsub.js';

export interface PaymentWebhookPayload {
  id: string;
  type: string;
  data: {
    order_id: string;
    amount: number;
  };
}

export function signWebhookPayload(
  rawBody: string,
  timestampSec: number,
  secret: string = process.env.PAYMENT_WEBHOOK_SECRET ?? config.paymentWebhookSecret
): string {
  const hmac = crypto
    .createHmac('sha256', secret)
    .update(`${timestampSec}.${rawBody}`)
    .digest('hex');
  return `t=${timestampSec},v1=${hmac}`;
}

export function verifyWebhookSignature(params: {
  signatureHeader: string | undefined;
  rawBody: string;
  nowSec?: number;
  secret?: string;
}): void {
  const {
    signatureHeader,
    rawBody,
    nowSec = Math.floor(Date.now() / 1000),
    secret = process.env.PAYMENT_WEBHOOK_SECRET ?? config.paymentWebhookSecret,
  } = params;

  if (!signatureHeader) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Missing X-Signature header');
  }

  const parts = new Map<string, string>();
  for (const segment of signatureHeader.split(',')) {
    const [k, v] = segment.trim().split('=');
    if (k && v) {
      parts.set(k.trim(), v.trim());
    }
  }

  const tRaw = parts.get('t');
  const v1 = parts.get('v1');
  if (!tRaw || !v1) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Malformed X-Signature header');
  }

  const timestampSec = Number(tRaw);
  if (!Number.isFinite(timestampSec) || !Number.isInteger(timestampSec)) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Invalid signature timestamp');
  }

  if (Math.abs(nowSec - timestampSec) > config.webhookMaxSkewSeconds) {
    throw new AppError(
      401,
      'INVALID_SIGNATURE',
      'Webhook signature timestamp is outside allowed tolerance'
    );
  }

  const expectedHex = crypto
    .createHmac('sha256', secret)
    .update(`${timestampSec}.${rawBody}`)
    .digest('hex');

  const actualBuf = Buffer.from(v1, 'utf8');
  const expectedBuf = Buffer.from(expectedHex, 'utf8');

  if (
    actualBuf.length !== expectedBuf.length ||
    !crypto.timingSafeEqual(actualBuf, expectedBuf)
  ) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Invalid webhook signature');
  }
}

export async function processPaymentWebhook(
  payload: PaymentWebhookPayload
): Promise<{ received: boolean; duplicate: boolean; order_status?: string }> {
  const { id: eventId, type, data } = payload;

  const result = await withTransaction(async (client) => {
    const insertRes = await client.query<{ id: string }>(
      `INSERT INTO payment_events (id, order_id, event_type, amount, raw_payload)
       VALUES ($1, $2, $3, $4, $5::jsonb)
       ON CONFLICT (id) DO NOTHING
       RETURNING id`,
      [eventId, data.order_id, type, data.amount, JSON.stringify(payload)]
    );

    if (insertRes.rows.length === 0) {
      return { received: true, duplicate: true, order: null };
    }

    if (type !== 'payment.succeeded') {
      return { received: true, duplicate: false, order: null };
    }

    const orderRes = await client.query<{
      id: string;
      customer_id: string;
      restaurant_id: string;
      rider_id: string | null;
      status: OrderStatus;
      pickup_lat: number;
      pickup_lng: number;
      delivery_lat: number;
      delivery_lng: number;
    }>(`SELECT * FROM orders WHERE id = $1 FOR UPDATE`, [data.order_id]);

    if (orderRes.rows.length === 0) {
      throw new AppError(404, 'NOT_FOUND', 'Order not found');
    }

    const current = orderRes.rows[0];
    validateOrderTransition({
      from: current.status,
      to: 'ACCEPTED',
      actor: { id: current.customer_id, role: 'customer' },
      order: current,
      viaPaymentWebhook: true,
    });

    const updatedRes = await client.query<{
      id: string;
      status: OrderStatus;
      rider_id: string | null;
      pickup_lat: number;
      pickup_lng: number;
      delivery_lat: number;
      delivery_lng: number;
    }>(
      `UPDATE orders
       SET status = 'ACCEPTED', updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [data.order_id]
    );

    await client.query(
      `INSERT INTO order_events (order_id, event_type, from_status, to_status, actor_id, actor_role, metadata)
       VALUES ($1, 'PAYMENT_SUCCEEDED', $2, 'ACCEPTED', $3, 'system', $4::jsonb)`,
      [
        data.order_id,
        current.status,
        current.customer_id,
        JSON.stringify({ payment_event_id: eventId, amount: data.amount }),
      ]
    );

    return { received: true, duplicate: false, order: updatedRes.rows[0] };
  });

  if (result.order) {
    await publishOrderEvent(result.order.id, {
      type: 'status',
      status: result.order.status,
      rider_id: result.order.rider_id,
      rider_location: null,
      eta_seconds: estimateOrderEtaSeconds({
        status: result.order.status,
        riderLat: null,
        riderLng: null,
        pickupLat: result.order.pickup_lat,
        pickupLng: result.order.pickup_lng,
        deliveryLat: result.order.delivery_lat,
        deliveryLng: result.order.delivery_lng,
      }),
    }).catch(() => {});

    return {
      received: true,
      duplicate: false,
      order_status: result.order.status,
    };
  }

  return { received: result.received, duplicate: result.duplicate };
}
