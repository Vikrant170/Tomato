import type { FastifyInstance } from 'fastify';
import { authenticate } from '../../plugins/auth.js';
import { parseWithSchema, z } from '../../utils/validate.js';
import { askSupport } from './service.js';

const supportAskBodySchema = z.object({
  order_id: z.string().uuid(),
  question: z.string().min(1).max(1000),
});

export async function registerSupportRoutes(
  app: FastifyInstance
): Promise<void> {
  app.post(
    '/api/support/ask',
    {
      preHandler: [authenticate],
      schema: {
        summary: 'Answer order support questions using grounded tool calls and classify delay reason',
        tags: ['Support'],
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => {
      const { order_id, question } = parseWithSchema(
        supportAskBodySchema,
        request.body
      );
      return askSupport({
        orderId: order_id,
        question,
        actor: request.user!,
      });
    }
  );
}
