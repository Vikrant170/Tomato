import { query } from '../../db/index.js';
import { estimateOrderEtaSeconds } from '../../utils/geo.js';
import { getRiderLocation } from '../riders/locationService.js';

export type DelayReason =
  | 'ON_TIME'
  | 'PAYMENT_PENDING'
  | 'PREP_DELAY'
  | 'NO_RIDERS_AVAILABLE'
  | 'OFFER_TIMEOUT_RETRY'
  | 'TRANSIT_DELAY'
  | 'CANCELLED';

export interface OrderDetailsToolResult {
  id: string;
  status: string;
  total: number;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  pickup_lat: number;
  pickup_lng: number;
  delivery_lat: number;
  delivery_lng: number;
  ready_at: string | null;
  picked_up_at: string | null;
  delivered_at: string | null;
  cancelled_at: string | null;
  created_at: string;
}

export interface DispatchStatusToolResult {
  order_id: string;
  total_offers: number;
  pending_offers: number;
  expired_offers: number;
  accepted_offers: number;
  last_offer_at: string | null;
}

export interface RiderEtaToolResult {
  order_id: string;
  rider_id: string | null;
  rider_online: boolean;
  rider_location: { lat: number; lng: number } | null;
  eta_seconds: number;
}

export interface OrderTimelineEvent {
  event_type: string;
  from_status: string | null;
  to_status: string | null;
  created_at: string;
  metadata: Record<string, unknown>;
}

export async function getOrderDetailsTool(
  orderId: string
): Promise<OrderDetailsToolResult | null> {
  const res = await query<OrderDetailsToolResult & { total: string | number }>(
    `SELECT id, status, total, customer_id, restaurant_id, rider_id,
            pickup_lat, pickup_lng, delivery_lat, delivery_lng,
            ready_at, picked_up_at, delivered_at, cancelled_at, created_at
     FROM orders WHERE id = $1`,
    [orderId]
  );
  if (res.rows.length === 0) return null;
  return {
    ...res.rows[0],
    total: Number(res.rows[0].total),
  };
}

export async function getDispatchStatusTool(
  orderId: string
): Promise<DispatchStatusToolResult> {
  const res = await query<{
    status: string;
    created_at: string;
  }>(
    `SELECT status, created_at FROM dispatch_offers
     WHERE order_id = $1 ORDER BY created_at DESC`,
    [orderId]
  );

  let pending = 0;
  let expired = 0;
  let accepted = 0;
  for (const row of res.rows) {
    if (row.status === 'PENDING') pending += 1;
    else if (row.status === 'EXPIRED') expired += 1;
    else if (row.status === 'ACCEPTED') accepted += 1;
  }

  return {
    order_id: orderId,
    total_offers: res.rows.length,
    pending_offers: pending,
    expired_offers: expired,
    accepted_offers: accepted,
    last_offer_at: res.rows[0]?.created_at ?? null,
  };
}

export async function getRiderEtaTool(
  orderId: string
): Promise<RiderEtaToolResult | null> {
  const order = await getOrderDetailsTool(orderId);
  if (!order) return null;

  const riderLoc = order.rider_id
    ? await getRiderLocation(order.rider_id).catch(() => null)
    : null;

  const etaSeconds = estimateOrderEtaSeconds({
    status: order.status,
    riderLat: riderLoc?.lat ?? null,
    riderLng: riderLoc?.lng ?? null,
    pickupLat: order.pickup_lat,
    pickupLng: order.pickup_lng,
    deliveryLat: order.delivery_lat,
    deliveryLng: order.delivery_lng,
  });

  return {
    order_id: orderId,
    rider_id: order.rider_id,
    rider_online: riderLoc?.is_online ?? false,
    rider_location: riderLoc ? { lat: riderLoc.lat, lng: riderLoc.lng } : null,
    eta_seconds: etaSeconds,
  };
}

export async function getOrderTimelineTool(
  orderId: string
): Promise<OrderTimelineEvent[]> {
  const res = await query<OrderTimelineEvent>(
    `SELECT event_type, from_status, to_status, created_at, metadata
     FROM order_events
     WHERE order_id = $1
     ORDER BY created_at ASC`,
    [orderId]
  );
  return res.rows;
}

export function classifyDelayReason(params: {
  order: OrderDetailsToolResult;
  dispatch: DispatchStatusToolResult;
  nowMs?: number;
}): DelayReason {
  const { order, dispatch, nowMs = Date.now() } = params;

  if (order.status === 'CANCELLED') {
    return 'CANCELLED';
  }
  if (order.status === 'DELIVERED') {
    return 'ON_TIME';
  }
  if (order.status === 'PLACED') {
    return 'PAYMENT_PENDING';
  }

  const createdMs = new Date(order.created_at).getTime();
  if (order.status === 'ACCEPTED') {
    if (nowMs - createdMs > 15 * 60_000) {
      return 'PREP_DELAY';
    }
    return 'ON_TIME';
  }

  if (order.status === 'READY' && !order.rider_id) {
    if (dispatch.expired_offers > 0) {
      return 'OFFER_TIMEOUT_RETRY';
    }
    return 'NO_RIDERS_AVAILABLE';
  }

  if (order.status === 'PICKED_UP' && order.picked_up_at) {
    const pickedUpMs = new Date(order.picked_up_at).getTime();
    if (nowMs - pickedUpMs > 25 * 60_000) {
      return 'TRANSIT_DELAY';
    }
  }

  return 'ON_TIME';
}
