import type { FastifyInstance } from 'fastify';
import { AppError } from '../../errors.js';
import { requireRole } from '../../plugins/auth.js';
import { parseWithSchema, z } from '../../utils/validate.js';
import { acceptOfferForRider, getPendingOffersForRider } from './service.js';

const riderIdParamsSchema = z.object({
  id: z.string().uuid(),
});

const acceptOfferParamsSchema = z.object({
  id: z.string().uuid(),
  offerId: z.string().uuid(),
});

export async function registerDispatchRoutes(
  app: FastifyInstance
): Promise<void> {
  app.get(
    '/api/riders/:id/offers',
    {
      preHandler: [requireRole('rider', 'admin')],
      schema: {
        summary: 'List active pending dispatch offers for a rider',
        tags: ['Dispatch'],
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => {
      const { id } = parseWithSchema(riderIdParamsSchema, request.params);
      if (request.user!.role === 'rider' && request.user!.id !== id) {
        throw new AppError(
          403,
          'FORBIDDEN',
          'Riders can only view their own offers'
        );
      }
      return getPendingOffersForRider(id);
    }
  );

  app.post(
    '/api/riders/:id/offers/:offerId/accept',
    {
      preHandler: [requireRole('rider', 'admin')],
      schema: {
        summary: 'Accept a pending dispatch offer (concurrency-safe)',
        tags: ['Dispatch'],
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => {
      const { id, offerId } = parseWithSchema(
        acceptOfferParamsSchema,
        request.params
      );
      if (request.user!.role === 'rider' && request.user!.id !== id) {
        throw new AppError(
          403,
          'FORBIDDEN',
          'Riders can only accept their own offers'
        );
      }
      return acceptOfferForRider({ riderId: id, offerId });
    }
  );
}
