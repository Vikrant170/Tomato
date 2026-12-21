import { AppError } from '../../errors.js';
import type { AuthUser } from '../../plugins/auth.js';

export const ORDER_STATUSES = [
  'PLACED',
  'ACCEPTED',
  'READY',
  'PICKED_UP',
  'DELIVERED',
  'CANCELLED',
] as const;

export type OrderStatus = (typeof ORDER_STATUSES)[number];

const ALLOWED_TRANSITIONS: Record<OrderStatus, readonly OrderStatus[]> = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};

export interface OrderOwnership {
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
}

export function validateOrderTransition(params: {
  from: OrderStatus;
  to: OrderStatus;
  actor: AuthUser;
  order: OrderOwnership;
  viaPaymentWebhook?: boolean;
}): void {
  const { from, to, actor, order, viaPaymentWebhook = false } = params;

  const allowedTargets = ALLOWED_TRANSITIONS[from];
  if (!allowedTargets.includes(to)) {
    throw new AppError(
      409,
      'INVALID_TRANSITION',
      `Cannot transition order from ${from} to ${to}`,
      { from, to }
    );
  }

  if (actor.role === 'admin') {
    return;
  }

  if (to === 'ACCEPTED') {
    if (!viaPaymentWebhook) {
      throw new AppError(
        403,
        'FORBIDDEN',
        'Order can only be accepted after payment succeeds'
      );
    }
    return;
  }

  if (to === 'READY') {
    if (actor.role !== 'restaurant' || order.restaurant_id !== actor.id) {
      throw new AppError(
        403,
        'FORBIDDEN',
        'Only the owning restaurant or admin can mark order READY'
      );
    }
    return;
  }

  if (to === 'PICKED_UP' || to === 'DELIVERED') {
    if (actor.role !== 'rider' || order.rider_id !== actor.id) {
      throw new AppError(
        403,
        'FORBIDDEN',
        `Only the assigned rider or admin can mark order ${to}`
      );
    }
    return;
  }

  if (to === 'CANCELLED') {
    const isCustomerOwner =
      actor.role === 'customer' && order.customer_id === actor.id;
    const isRestaurantOwner =
      actor.role === 'restaurant' && order.restaurant_id === actor.id;

    if (!isCustomerOwner && !isRestaurantOwner) {
      throw new AppError(
        403,
        'FORBIDDEN',
        'Only the customer, restaurant, or admin can cancel this order'
      );
    }
  }
}
