import type { FastifyInstance } from 'fastify';
import { config } from '../../config.js';
import { withTransaction } from '../../db/index.js';
import { AppError } from '../../errors.js';
import { signToken } from '../../plugins/auth.js';
import { parseWithSchema, z } from '../../utils/validate.js';

const evalActorsSchema = z.object({
  riders: z.number().int().min(0).max(500).default(0),
  restaurants: z.number().int().min(0).max(200).default(0),
  customers: z.number().int().min(0).max(500).default(0),
  near: z
    .object({
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180),
    })
    .default({ lat: 12.9716, lng: 77.5946 }),
  rider_capacity: z.number().int().min(1).max(20).default(1),
});

function jitter(base: number, maxDelta = 0.01): number {
  return base + (Math.random() * 2 - 1) * maxDelta;
}

export async function registerEvalRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    '/api/eval/actors',
    {
      schema: {
        summary: 'Seed test actors (riders, restaurants, customers) for evaluation',
        tags: ['Eval'],
      },
    },
    async (request, reply) => {
      if (!config.enableEvalHooks && process.env.ENABLE_EVAL_HOOKS !== 'true') {
        throw new AppError(404, 'NOT_FOUND', 'Eval hooks are disabled');
      }

      const input = parseWithSchema(evalActorsSchema, request.body ?? {});

      const result = await withTransaction(async (client) => {
        const riders: Array<{ id: string; token: string; capacity: number }> = [];
        const restaurants: Array<{ id: string; token: string }> = [];
        const customers: Array<{ id: string; token: string }> = [];

        for (let i = 0; i < input.riders; i++) {
          const lat = jitter(input.near.lat);
          const lng = jitter(input.near.lng);
          const res = await client.query<{ id: string; capacity: number }>(
            `INSERT INTO users (role, name, lat, lng, capacity)
             VALUES ('rider', $1, $2, $3, $4)
             RETURNING id, capacity`,
            [`Eval Rider ${i + 1}`, lat, lng, input.rider_capacity]
          );
          const row = res.rows[0];
          riders.push({
            id: row.id,
            token: signToken({ id: row.id, role: 'rider' }),
            capacity: row.capacity,
          });
        }

        for (let i = 0; i < input.restaurants; i++) {
          const lat = jitter(input.near.lat);
          const lng = jitter(input.near.lng);
          const res = await client.query<{ id: string }>(
            `INSERT INTO users (role, name, lat, lng)
             VALUES ('restaurant', $1, $2, $3)
             RETURNING id`,
            [`Eval Restaurant ${i + 1}`, lat, lng]
          );
          const row = res.rows[0];
          restaurants.push({
            id: row.id,
            token: signToken({ id: row.id, role: 'restaurant' }),
          });
        }

        for (let i = 0; i < input.customers; i++) {
          const lat = jitter(input.near.lat);
          const lng = jitter(input.near.lng);
          const res = await client.query<{ id: string }>(
            `INSERT INTO users (role, name, lat, lng)
             VALUES ('customer', $1, $2, $3)
             RETURNING id`,
            [`Eval Customer ${i + 1}`, lat, lng]
          );
          const row = res.rows[0];
          customers.push({
            id: row.id,
            token: signToken({ id: row.id, role: 'customer' }),
          });
        }

        return { riders, restaurants, customers };
      });

      return reply.status(200).send(result);
    }
  );
}
