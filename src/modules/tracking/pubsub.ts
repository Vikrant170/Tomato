import { redis, REDIS_KEYS } from '../../redis/index.js';

export interface OrderTrackEvent {
  type: 'snapshot' | 'status' | 'rider_assigned' | 'location';
  order_id: string;
  status?: string;
  rider_id?: string | null;
  rider_location?: { lat: number; lng: number } | null;
  eta_seconds?: number;
  timestamp: string;
}

export async function publishOrderEvent(
  orderId: string,
  event: Omit<OrderTrackEvent, 'order_id' | 'timestamp'>
): Promise<void> {
  const payload: OrderTrackEvent = {
    ...event,
    order_id: orderId,
    timestamp: new Date().toISOString(),
  };
  await redis.publish(REDIS_KEYS.orderChannel(orderId), JSON.stringify(payload));
}
