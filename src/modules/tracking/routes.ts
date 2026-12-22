import type { FastifyInstance } from 'fastify';
import { authenticate } from '../../plugins/auth.js';
import { createRedisSubscriber, REDIS_KEYS } from '../../redis/index.js';
import { estimateOrderEtaSeconds } from '../../utils/geo.js';
import { parseWithSchema, z } from '../../utils/validate.js';
import { getOrderForActor } from '../orders/service.js';
import { getRiderLocation } from '../riders/locationService.js';

const orderIdParamsSchema = z.object({
  id: z.string().uuid(),
});

function formatSse(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

export async function registerTrackingRoutes(
  app: FastifyInstance
): Promise<void> {
  app.get(
    '/api/orders/:id/track',
    {
      preHandler: [authenticate],
      schema: {
        summary: 'Subscribe to live order status, rider location, and ETA via SSE',
        tags: ['Tracking'],
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const { id } = parseWithSchema(orderIdParamsSchema, request.params);
      const order = await getOrderForActor(id, request.user!);

      const riderLoc = order.rider_id
        ? await getRiderLocation(order.rider_id)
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

      reply.hijack();
      reply.raw.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });

      reply.raw.write(
        formatSse('snapshot', {
          type: 'snapshot',
          order_id: order.id,
          status: order.status,
          rider_id: order.rider_id,
          rider_location: riderLoc
            ? { lat: riderLoc.lat, lng: riderLoc.lng }
            : null,
          eta_seconds: etaSeconds,
          timestamp: new Date().toISOString(),
        })
      );

      const subscriber = createRedisSubscriber();
      const channel = REDIS_KEYS.orderChannel(order.id);

      const onMessage = (_ch: string, message: string) => {
        try {
          const parsed = JSON.parse(message) as { type?: string };
          reply.raw.write(formatSse(parsed.type ?? 'update', parsed));
        } catch {
          reply.raw.write(formatSse('update', message));
        }
      };

      subscriber.on('message', onMessage);
      await subscriber.subscribe(channel);

      const heartbeat = setInterval(() => {
        reply.raw.write(': heartbeat\n\n');
      }, 15_000);
      heartbeat.unref();

      const cleanup = () => {
        clearInterval(heartbeat);
        subscriber.off('message', onMessage);
        subscriber.unsubscribe(channel).catch(() => {});
        subscriber.quit().catch(() => {});
      };

      request.raw.on('close', cleanup);
    }
  );
}
