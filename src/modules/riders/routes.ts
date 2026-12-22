import type { FastifyInstance } from 'fastify';
import { AppError } from '../../errors.js';
import { requireRole } from '../../plugins/auth.js';
import { parseWithSchema, z } from '../../utils/validate.js';
import { getRiderLocation, updateRiderLocation } from './locationService.js';

const riderIdParamsSchema = z.object({
  id: z.string().uuid(),
});

const locationBodySchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});

export async function registerRiderRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    '/api/riders/:id/location',
    {
      preHandler: [requireRole('rider', 'admin')],
      schema: {
        summary: 'Ingest rider GPS location ping (expected every ~5s)',
        tags: ['Riders'],
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => {
      const { id } = parseWithSchema(riderIdParamsSchema, request.params);
      if (request.user!.role === 'rider' && request.user!.id !== id) {
        throw new AppError(
          403,
          'FORBIDDEN',
          'Riders can only update their own location'
        );
      }

      const { lat, lng } = parseWithSchema(locationBodySchema, request.body);
      return updateRiderLocation({ riderId: id, lat, lng });
    }
  );

  app.get(
    '/api/riders/:id/location',
    {
      preHandler: [requireRole('rider', 'admin')],
      schema: {
        summary: 'Get current rider location and online status',
        tags: ['Riders'],
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => {
      const { id } = parseWithSchema(riderIdParamsSchema, request.params);
      if (request.user!.role === 'rider' && request.user!.id !== id) {
        throw new AppError(
          403,
          'FORBIDDEN',
          'Riders can only view their own location'
        );
      }

      const loc = await getRiderLocation(id);
      if (!loc) {
        throw new AppError(404, 'NOT_FOUND', 'Rider location not found');
      }
      return loc;
    }
  );
}
