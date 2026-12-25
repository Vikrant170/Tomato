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

        if (input.riders > 0) {
          const names: string[] = [];
          const lats: number[] = [];
          const lngs: number[] = [];
          const caps: number[] = [];
          for (let i = 0; i < input.riders; i++) {
            names.push(`Eval Rider ${i + 1}`);
            lats.push(jitter(input.near.lat));
            lngs.push(jitter(input.near.lng));
            caps.push(input.rider_capacity);
          }
          const res = await client.query<{ id: string; capacity: number }>(
            `INSERT INTO users (role, name, lat, lng, capacity)
             SELECT 'rider', u.name, u.lat, u.lng, u.capacity
             FROM UNNEST($1::text[], $2::double precision[], $3::double precision[], $4::int[])
               AS u(name, lat, lng, capacity)
             RETURNING id, capacity`,
            [names, lats, lngs, caps]
          );
          for (const row of res.rows) {
            riders.push({
              id: row.id,
              token: signToken({ id: row.id, role: 'rider' }),
              capacity: row.capacity,
            });
          }
        }

        if (input.restaurants > 0) {
          const names: string[] = [];
          const lats: number[] = [];
          const lngs: number[] = [];
          for (let i = 0; i < input.restaurants; i++) {
            names.push(`Eval Restaurant ${i + 1}`);
            lats.push(jitter(input.near.lat));
            lngs.push(jitter(input.near.lng));
          }
          const res = await client.query<{ id: string }>(
            `INSERT INTO users (role, name, lat, lng)
             SELECT 'restaurant', u.name, u.lat, u.lng
             FROM UNNEST($1::text[], $2::double precision[], $3::double precision[])
               AS u(name, lat, lng)
             RETURNING id`,
            [names, lats, lngs]
          );
          for (const row of res.rows) {
            restaurants.push({
              id: row.id,
              token: signToken({ id: row.id, role: 'restaurant' }),
            });
          }
        }

        if (input.customers > 0) {
          const names: string[] = [];
          const lats: number[] = [];
          const lngs: number[] = [];
          for (let i = 0; i < input.customers; i++) {
            names.push(`Eval Customer ${i + 1}`);
            lats.push(jitter(input.near.lat));
            lngs.push(jitter(input.near.lng));
          }
          const res = await client.query<{ id: string }>(
            `INSERT INTO users (role, name, lat, lng)
             SELECT 'customer', u.name, u.lat, u.lng
             FROM UNNEST($1::text[], $2::double precision[], $3::double precision[])
               AS u(name, lat, lng)
             RETURNING id`,
            [names, lats, lngs]
          );
          for (const row of res.rows) {
            customers.push({
              id: row.id,
              token: signToken({ id: row.id, role: 'customer' }),
            });
          }
        }

        return { riders, restaurants, customers };
      });

      return reply.status(200).send(result);
    }
  );
}
