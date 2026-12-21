import type { FastifyInstance } from 'fastify';
import { AppError } from '../../errors.js';
import { authenticate, requireRole } from '../../plugins/auth.js';
import { parseWithSchema, z } from '../../utils/validate.js';
import {
  createOrderIdempotent,
  getOrderForActor,
  transitionOrderStatus,
} from './service.js';
import { ORDER_STATUSES } from './stateMachine.js';

const createOrderBodySchema = z
  .object({
    restaurant_id: z.string().uuid(),
    items: z
      .array(
        z.object({
          name: z.string().min(1),
          quantity: z.number().int().min(1),
          price: z.number().min(0),
        })
      )
      .min(1),
    total: z.number().min(0).optional(),
    delivery_lat: z.number().min(-90).max(90).optional(),
    delivery_lng: z.number().min(-180).max(180).optional(),
    delivery: z
      .object({
        lat: z.number().min(-90).max(90),
        lng: z.number().min(-180).max(180),
      })
      .optional(),
    pickup_lat: z.number().min(-90).max(90).optional(),
    pickup_lng: z.number().min(-180).max(180).optional(),
  })
  .refine(
    (data) =>
      (data.delivery_lat !== undefined && data.delivery_lng !== undefined) ||
      data.delivery !== undefined,
    {
      message: 'Provide delivery_lat/delivery_lng or delivery.{lat,lng}',
    }
  );

const orderIdParamsSchema = z.object({
  id: z.string().uuid(),
});

const updateStatusBodySchema = z.object({
  status: z.enum(ORDER_STATUSES),
});

export async function registerOrderRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    '/api/orders',
    {
      preHandler: [requireRole('customer')],
      schema: {
        summary: 'Create an order idempotently (requires Idempotency-Key header)',
        tags: ['Orders'],
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const idempotencyKey = request.headers['idempotency-key'];
      if (typeof idempotencyKey !== 'string' || idempotencyKey.trim() === '') {
        throw new AppError(
          400,
          'VALIDATION_ERROR',
          'Missing required Idempotency-Key header'
        );
      }

      const parsed = parseWithSchema(createOrderBodySchema, request.body);
      const deliveryLat = parsed.delivery_lat ?? parsed.delivery!.lat;
      const deliveryLng = parsed.delivery_lng ?? parsed.delivery!.lng;

      const { statusCode, order } = await createOrderIdempotent({
        customerId: request.user!.id,
        idempotencyKey: idempotencyKey.trim(),
        input: {
          restaurant_id: parsed.restaurant_id,
          items: parsed.items,
          total: parsed.total,
          delivery_lat: deliveryLat,
          delivery_lng: deliveryLng,
          pickup_lat: parsed.pickup_lat,
          pickup_lng: parsed.pickup_lng,
        },
      });

      return reply.status(statusCode).send(order);
    }
  );

  app.get(
    '/api/orders/:id',
    {
      preHandler: [authenticate],
      schema: {
        summary: 'Get order details by ID',
        tags: ['Orders'],
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => {
      const { id } = parseWithSchema(orderIdParamsSchema, request.params);
      return getOrderForActor(id, request.user!);
    }
  );

  app.post(
    '/api/orders/:id/status',
    {
      preHandler: [authenticate],
      schema: {
        summary: 'Transition order status according to the order state machine',
        tags: ['Orders'],
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => {
      const { id } = parseWithSchema(orderIdParamsSchema, request.params);
      const { status } = parseWithSchema(updateStatusBodySchema, request.body);
      return transitionOrderStatus({
        orderId: id,
        toStatus: status,
        actor: request.user!,
      });
    }
  );
}
