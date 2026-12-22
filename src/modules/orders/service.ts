import crypto from 'node:crypto';
import { query, withTransaction } from '../../db/index.js';
import { AppError } from '../../errors.js';
import type { AuthUser } from '../../plugins/auth.js';
import { estimateOrderEtaSeconds } from '../../utils/geo.js';
import { enqueueDispatchOrder } from '../dispatch/queue.js';
import { getRiderLocation } from '../riders/locationService.js';
import { publishOrderEvent } from '../tracking/pubsub.js';
import { validateOrderTransition, type OrderStatus } from './stateMachine.js';

export interface OrderItem {
  name: string;
  quantity: number;
  price: number;
}

export interface OrderDTO {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: OrderStatus;
  items: OrderItem[];
  total: number;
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

interface OrderRow extends Omit<OrderDTO, 'total'> {
  total: string | number;
}

function toOrderDTO(row: OrderRow): OrderDTO {
  return {
    ...row,
    total: Number(row.total),
  };
}

function hashRequestPayload(payload: unknown): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(payload))
    .digest('hex');
}

export interface CreateOrderInput {
  restaurant_id: string;
  items: OrderItem[];
  total?: number;
  delivery_lat: number;
  delivery_lng: number;
  pickup_lat?: number;
  pickup_lng?: number;
}

export async function createOrderIdempotent(params: {
  customerId: string;
  idempotencyKey: string;
  input: CreateOrderInput;
}): Promise<{ statusCode: number; order: OrderDTO }> {
  const { customerId, idempotencyKey, input } = params;
  const requestHash = hashRequestPayload(input);

  const computedTotal =
    input.total ??
    Number(
      input.items
        .reduce((sum, item) => sum + item.price * item.quantity, 0)
        .toFixed(2)
    );

  return withTransaction(async (client) => {
    const existingIdem = await client.query<{
      request_hash: string;
      response_status: number;
      response_body: OrderDTO;
    }>(
      `SELECT request_hash, response_status, response_body
       FROM idempotency_keys
       WHERE customer_id = $1 AND idempotency_key = $2
       FOR UPDATE`,
      [customerId, idempotencyKey]
    );

    if (existingIdem.rows.length > 0) {
      const cached = existingIdem.rows[0];
      if (cached.request_hash !== requestHash) {
        throw new AppError(
          409,
          'IDEMPOTENCY_CONFLICT',
          'Idempotency-Key already used with a different request payload'
        );
      }
      return {
        statusCode: 200,
        order: cached.response_body,
      };
    }

    const restRes = await client.query<{
      id: string;
      role: string;
      lat: number | null;
      lng: number | null;
    }>(`SELECT id, role, lat, lng FROM users WHERE id = $1`, [
      input.restaurant_id,
    ]);

    if (restRes.rows.length === 0 || restRes.rows[0].role !== 'restaurant') {
      throw new AppError(404, 'NOT_FOUND', 'Restaurant not found');
    }

    const restaurant = restRes.rows[0];
    const pickupLat = input.pickup_lat ?? restaurant.lat;
    const pickupLng = input.pickup_lng ?? restaurant.lng;

    if (pickupLat === null || pickupLng === null) {
      throw new AppError(
        400,
        'VALIDATION_ERROR',
        'Restaurant location is missing; provide pickup_lat and pickup_lng'
      );
    }

    const orderRes = await client.query<OrderRow>(
      `INSERT INTO orders (
         customer_id, restaurant_id, status, items, total,
         pickup_lat, pickup_lng, delivery_lat, delivery_lng
       )
       VALUES ($1, $2, 'PLACED', $3::jsonb, $4, $5, $6, $7, $8)
       RETURNING *`,
      [
        customerId,
        input.restaurant_id,
        JSON.stringify(input.items),
        computedTotal,
        pickupLat,
        pickupLng,
        input.delivery_lat,
        input.delivery_lng,
      ]
    );

    const order = toOrderDTO(orderRes.rows[0]);

    await client.query(
      `INSERT INTO order_events (order_id, event_type, from_status, to_status, actor_id, actor_role)
       VALUES ($1, 'ORDER_PLACED', NULL, 'PLACED', $2, 'customer')`,
      [order.id, customerId]
    );

    await client.query(
      `INSERT INTO idempotency_keys (customer_id, idempotency_key, request_hash, response_status, response_body)
       VALUES ($1, $2, $3, 201, $4::jsonb)`,
      [customerId, idempotencyKey, requestHash, JSON.stringify(order)]
    );

    return { statusCode: 201, order };
  });
}

export async function getOrderForActor(
  orderId: string,
  actor: AuthUser
): Promise<OrderDTO> {
  const res = await query<OrderRow>(`SELECT * FROM orders WHERE id = $1`, [
    orderId,
  ]);
  if (res.rows.length === 0) {
    throw new AppError(404, 'NOT_FOUND', 'Order not found');
  }
  const order = toOrderDTO(res.rows[0]);

  if (actor.role !== 'admin') {
    const isOwner =
      order.customer_id === actor.id ||
      order.restaurant_id === actor.id ||
      order.rider_id === actor.id;
    if (!isOwner) {
      throw new AppError(403, 'FORBIDDEN', 'Not authorized to view this order');
    }
  }

  return order;
}

export async function transitionOrderStatus(params: {
  orderId: string;
  toStatus: OrderStatus;
  actor: AuthUser;
  viaPaymentWebhook?: boolean;
}): Promise<OrderDTO> {
  const { orderId, toStatus, actor, viaPaymentWebhook = false } = params;

  const updatedOrder = await withTransaction(async (client) => {
    const res = await client.query<OrderRow>(
      `SELECT * FROM orders WHERE id = $1 FOR UPDATE`,
      [orderId]
    );
    if (res.rows.length === 0) {
      throw new AppError(404, 'NOT_FOUND', 'Order not found');
    }

    const current = toOrderDTO(res.rows[0]);

    validateOrderTransition({
      from: current.status,
      to: toStatus,
      actor,
      order: current,
      viaPaymentWebhook,
    });

    const timestampColumn =
      toStatus === 'READY'
        ? ', ready_at = NOW()'
        : toStatus === 'PICKED_UP'
          ? ', picked_up_at = NOW()'
          : toStatus === 'DELIVERED'
            ? ', delivered_at = NOW()'
            : toStatus === 'CANCELLED'
              ? ', cancelled_at = NOW()'
              : '';

    const updatedRes = await client.query<OrderRow>(
      `UPDATE orders
       SET status = $2, updated_at = NOW() ${timestampColumn}
       WHERE id = $1
       RETURNING *`,
      [orderId, toStatus]
    );

    if (
      (toStatus === 'DELIVERED' || toStatus === 'CANCELLED') &&
      current.rider_id
    ) {
      await client.query(
        `UPDATE users
         SET active_order_count = GREATEST(0, active_order_count - 1)
         WHERE id = $1`,
        [current.rider_id]
      );
    }

    await client.query(
      `INSERT INTO order_events (order_id, event_type, from_status, to_status, actor_id, actor_role)
       VALUES ($1, 'STATUS_CHANGED', $2, $3, $4, $5)`,
      [orderId, current.status, toStatus, actor.id, actor.role]
    );

    return toOrderDTO(updatedRes.rows[0]);
  });

  if (toStatus === 'READY') {
    await enqueueDispatchOrder(orderId);
  }

  const riderLoc = updatedOrder.rider_id
    ? await getRiderLocation(updatedOrder.rider_id).catch(() => null)
    : null;

  await publishOrderEvent(orderId, {
    type: 'status',
    status: updatedOrder.status,
    rider_id: updatedOrder.rider_id,
    rider_location: riderLoc ? { lat: riderLoc.lat, lng: riderLoc.lng } : null,
    eta_seconds: estimateOrderEtaSeconds({
      status: updatedOrder.status,
      riderLat: riderLoc?.lat ?? null,
      riderLng: riderLoc?.lng ?? null,
      pickupLat: updatedOrder.pickup_lat,
      pickupLng: updatedOrder.pickup_lng,
      deliveryLat: updatedOrder.delivery_lat,
      deliveryLng: updatedOrder.delivery_lng,
    }),
  }).catch(() => {});

  return updatedOrder;
}
