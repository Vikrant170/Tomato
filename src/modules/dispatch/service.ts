import { config } from '../../config.js';
import { query, withTransaction } from '../../db/index.js';
import { AppError } from '../../errors.js';
import { estimateOrderEtaSeconds, evaluateRouteBatch } from '../../utils/geo.js';
import {
  findNearestOnlineRiders,
  getRiderLocation,
} from '../riders/locationService.js';
import { publishOrderEvent } from '../tracking/pubsub.js';
import { enqueueDispatchOrder, enqueueOfferTimeout } from './queue.js';

const SEARCH_RADII_KM = [3, 7, 15, 50] as const;

export interface PendingOfferDTO {
  offer_id: string;
  order_id: string;
}

export async function processDispatchOrder(
  orderId: string
): Promise<{ status: string; offerId?: string; riderId?: string; batched?: boolean }> {
  const orderRes = await query<{
    id: string;
    status: string;
    rider_id: string | null;
    pickup_lat: number;
    pickup_lng: number;
    delivery_lat: number;
    delivery_lng: number;
  }>(
    `SELECT id, status, rider_id, pickup_lat, pickup_lng, delivery_lat, delivery_lng
     FROM orders WHERE id = $1`,
    [orderId]
  );

  if (orderRes.rows.length === 0) {
    return { status: 'ORDER_NOT_FOUND' };
  }

  const order = orderRes.rows[0];
  if (order.status !== 'READY' || order.rider_id !== null) {
    return { status: 'ORDER_NOT_ELIGIBLE' };
  }

  const existingPending = await query<{ id: string }>(
    `SELECT id FROM dispatch_offers
     WHERE order_id = $1 AND status = 'PENDING' AND expires_at > NOW()
     LIMIT 1`,
    [orderId]
  );
  if (existingPending.rows.length > 0) {
    return { status: 'OFFER_ALREADY_PENDING', offerId: existingPending.rows[0].id };
  }

  const priorOffersRes = await query<{ rider_id: string }>(
    `SELECT DISTINCT rider_id FROM dispatch_offers WHERE order_id = $1`,
    [orderId]
  );
  const excludedRiderIds = new Set(priorOffersRes.rows.map((r) => r.rider_id));

  let selectedRiderId: string | null = null;
  let selectedBatched = false;
  let selectedDetourKm: number | null = null;

  for (const radiusKm of SEARCH_RADII_KM) {
    const nearby = await findNearestOnlineRiders({
      lat: order.pickup_lat,
      lng: order.pickup_lng,
      radiusKm,
      limit: 30,
    });

    const candidateIds = nearby
      .map((r) => r.rider_id)
      .filter((id) => !excludedRiderIds.has(id));

    if (candidateIds.length === 0) continue;

    const eligibleRes = await query<{
      id: string;
      active_order_count: number;
    }>(
      `SELECT id, active_order_count FROM users
       WHERE id = ANY($1::uuid[])
         AND role = 'rider'
         AND active_order_count < capacity`,
      [candidateIds]
    );
    const eligibleMap = new Map(
      eligibleRes.rows.map((r) => [r.id, r.active_order_count])
    );

    const busyIds = eligibleRes.rows
      .filter((r) => r.active_order_count > 0)
      .map((r) => r.id);

    const activeOrderMap = new Map<
      string,
      {
        pickup_lat: number;
        pickup_lng: number;
        delivery_lat: number;
        delivery_lng: number;
      }
    >();

    if (busyIds.length > 0) {
      const activeRes = await query<{
        rider_id: string;
        pickup_lat: number;
        pickup_lng: number;
        delivery_lat: number;
        delivery_lng: number;
      }>(
        `SELECT rider_id, pickup_lat, pickup_lng, delivery_lat, delivery_lng
         FROM orders
         WHERE rider_id = ANY($1::uuid[])
           AND status IN ('READY', 'PICKED_UP')`,
        [busyIds]
      );
      for (const row of activeRes.rows) {
        if (!activeOrderMap.has(row.rider_id)) {
          activeOrderMap.set(row.rider_id, row);
        }
      }
    }

    for (const id of candidateIds) {
      const activeCount = eligibleMap.get(id);
      if (activeCount === undefined) continue;

      if (activeCount === 0) {
        selectedRiderId = id;
        selectedBatched = false;
        break;
      }

      const existingOrder = activeOrderMap.get(id);
      if (existingOrder) {
        const { batchable, detourKm } = evaluateRouteBatch(existingOrder, order);
        if (batchable) {
          selectedRiderId = id;
          selectedBatched = true;
          selectedDetourKm = detourKm;
          break;
        }
      }
    }

    if (selectedRiderId) break;
  }

  if (!selectedRiderId) {
    await enqueueDispatchOrder(orderId, 5_000);
    return { status: 'NO_RIDERS_RETRY' };
  }

  const expiresAt = new Date(Date.now() + config.offerTtlMs);

  const offer = await withTransaction(async (client) => {
    const offerRes = await client.query<{ id: string }>(
      `INSERT INTO dispatch_offers (order_id, rider_id, status, expires_at)
       VALUES ($1, $2, 'PENDING', $3)
       RETURNING id`,
      [orderId, selectedRiderId, expiresAt.toISOString()]
    );

    await client.query(
      `INSERT INTO order_events (order_id, event_type, actor_id, actor_role, metadata)
       VALUES ($1, 'OFFER_CREATED', $2, 'rider', $3::jsonb)`,
      [
        orderId,
        selectedRiderId,
        JSON.stringify({
          offer_id: offerRes.rows[0].id,
          expires_at: expiresAt.toISOString(),
          batched: selectedBatched,
          detour_km: selectedDetourKm,
        }),
      ]
    );

    return offerRes.rows[0];
  });

  await enqueueOfferTimeout(offer.id, orderId, config.offerTtlMs);
  return {
    status: 'OFFER_CREATED',
    offerId: offer.id,
    riderId: selectedRiderId,
    batched: selectedBatched,
  };
}

export async function processOfferTimeout(
  offerId: string,
  orderId: string
): Promise<{ expired: boolean }> {
  const updated = await withTransaction(async (client) => {
    const res = await client.query<{ id: string; rider_id: string }>(
      `UPDATE dispatch_offers
       SET status = 'EXPIRED', responded_at = NOW()
       WHERE id = $1 AND status = 'PENDING'
       RETURNING id, rider_id`,
      [offerId]
    );

    if (res.rows.length === 0) {
      return false;
    }

    await client.query(
      `INSERT INTO order_events (order_id, event_type, actor_id, actor_role, metadata)
       VALUES ($1, 'OFFER_EXPIRED', $2, 'rider', $3::jsonb)`,
      [orderId, res.rows[0].rider_id, JSON.stringify({ offer_id: offerId })]
    );

    return true;
  });

  if (updated) {
    await enqueueDispatchOrder(orderId, 0);
  }

  return { expired: updated };
}

export async function getPendingOffersForRider(
  riderId: string
): Promise<{ offers: PendingOfferDTO[] }> {
  const res = await query<PendingOfferDTO>(
    `SELECT id AS offer_id, order_id
     FROM dispatch_offers
     WHERE rider_id = $1 AND status = 'PENDING' AND expires_at > NOW()
     ORDER BY created_at ASC`,
    [riderId]
  );
  return { offers: res.rows };
}

export async function acceptOfferForRider(params: {
  riderId: string;
  offerId: string;
}) {
  const { riderId, offerId } = params;

  const result = await withTransaction(async (client) => {
    const offerRes = await client.query<{
      id: string;
      order_id: string;
      rider_id: string;
      status: string;
      expires_at: string;
    }>(`SELECT * FROM dispatch_offers WHERE id = $1 FOR UPDATE`, [offerId]);

    if (offerRes.rows.length === 0) {
      throw new AppError(404, 'NOT_FOUND', 'Offer not found');
    }

    const offer = offerRes.rows[0];
    if (offer.rider_id !== riderId) {
      throw new AppError(403, 'FORBIDDEN', 'Offer belongs to a different rider');
    }

    if (offer.status === 'EXPIRED') {
      throw new AppError(409, 'OFFER_EXPIRED', 'Offer has expired');
    }

    if (new Date(offer.expires_at).getTime() <= Date.now()) {
      await client.query(
        `UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = NOW() WHERE id = $1 AND status = 'PENDING'`,
        [offerId]
      );
      throw new AppError(409, 'OFFER_EXPIRED', 'Offer has expired');
    }

    if (offer.status !== 'PENDING') {
      throw new AppError(
        409,
        'OFFER_NOT_PENDING',
        `Offer is already ${offer.status}`
      );
    }

    const orderRes = await client.query<{
      id: string;
      status: string;
      rider_id: string | null;
      total: string | number;
    }>(`SELECT * FROM orders WHERE id = $1 FOR UPDATE`, [offer.order_id]);

    if (orderRes.rows.length === 0) {
      throw new AppError(404, 'NOT_FOUND', 'Order not found');
    }

    const order = orderRes.rows[0];
    if (order.status !== 'READY' || order.rider_id !== null) {
      throw new AppError(
        409,
        'ORDER_ALREADY_ASSIGNED',
        'Order is no longer available for assignment'
      );
    }

    const riderUpdate = await client.query<{
      id: string;
      active_order_count: number;
      capacity: number;
    }>(
      `UPDATE users
       SET active_order_count = active_order_count + 1
       WHERE id = $1 AND role = 'rider' AND active_order_count < capacity
       RETURNING id, active_order_count, capacity`,
      [riderId]
    );

    if (riderUpdate.rows.length === 0) {
      throw new AppError(
        409,
        'RIDER_AT_CAPACITY',
        'Rider has reached maximum order capacity'
      );
    }

    const updatedOrderRes = await client.query<Record<string, unknown>>(
      `UPDATE orders
       SET rider_id = $1, updated_at = NOW()
       WHERE id = $2
       RETURNING *`,
      [riderId, order.id]
    );

    await client.query(
      `UPDATE dispatch_offers
       SET status = 'ACCEPTED', responded_at = NOW()
       WHERE id = $1`,
      [offerId]
    );

    await client.query(
      `UPDATE dispatch_offers
       SET status = 'CANCELLED', responded_at = NOW()
       WHERE order_id = $1 AND id <> $2 AND status = 'PENDING'`,
      [order.id, offerId]
    );

    await client.query(
      `INSERT INTO order_events (order_id, event_type, actor_id, actor_role, metadata)
       VALUES ($1, 'RIDER_ASSIGNED', $2, 'rider', $3::jsonb)`,
      [order.id, riderId, JSON.stringify({ offer_id: offerId })]
    );

    const updatedOrder = updatedOrderRes.rows[0];
    return {
      offer_id: offerId,
      order_id: order.id,
      rider_id: riderId,
      status: 'ACCEPTED',
      order: {
        ...updatedOrder,
        total: Number(updatedOrder.total),
      },
    };
  });

  const riderLoc = await getRiderLocation(riderId).catch(() => null);
  const ord = result.order as unknown as {
    status: string;
    pickup_lat: number;
    pickup_lng: number;
    delivery_lat: number;
    delivery_lng: number;
  };
  await publishOrderEvent(result.order_id, {
    type: 'rider_assigned',
    status: ord.status,
    rider_id: riderId,
    rider_location: riderLoc ? { lat: riderLoc.lat, lng: riderLoc.lng } : null,
    eta_seconds: estimateOrderEtaSeconds({
      status: ord.status,
      riderLat: riderLoc?.lat ?? null,
      riderLng: riderLoc?.lng ?? null,
      pickupLat: ord.pickup_lat,
      pickupLng: ord.pickup_lng,
      deliveryLat: ord.delivery_lat,
      deliveryLng: ord.delivery_lng,
    }),
  }).catch(() => {});

  return result;
}
