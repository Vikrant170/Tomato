import type { FastifyInstance } from 'fastify';
import { parseWithSchema, z } from '../../utils/validate.js';
import { processPaymentWebhook, verifyWebhookSignature } from './service.js';

declare module 'fastify' {
  interface FastifyRequest {
    rawBody?: string;
  }
}

const webhookBodySchema = z.object({
  id: z.string().min(1),
  type: z.string().min(1),
  data: z.object({
    order_id: z.string().uuid(),
    amount: z.number().min(0),
  }),
});

export async function registerPaymentRoutes(
  app: FastifyInstance
): Promise<void> {
  app.addContentTypeParser(
    'application/json',
    { parseAs: 'buffer' },
    (request, body, done) => {
      const raw = body.toString('utf8');
      request.rawBody = raw;
      try {
        done(null, JSON.parse(raw));
      } catch (err) {
        done(err as Error);
      }
    }
  );

  app.post(
    '/api/payments/webhook',
    {
      schema: {
        summary: 'Process signed payment provider webhook idempotently',
        tags: ['Payments'],
      },
    },
    async (request) => {
      const rawBody = request.rawBody ?? JSON.stringify(request.body ?? {});
      const sigHeader = request.headers['x-signature'];

      verifyWebhookSignature({
        signatureHeader: typeof sigHeader === 'string' ? sigHeader : undefined,
        rawBody,
      });

      const payload = parseWithSchema(webhookBodySchema, request.body);
      return processPaymentWebhook(payload);
    }
  );
}
