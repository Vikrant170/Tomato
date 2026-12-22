import fs from 'node:fs';
import path from 'node:path';
import Fastify, { type FastifyError, type FastifyInstance } from 'fastify';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { AppError, formatErrorResponse } from './errors.js';
import { registerDispatchRoutes } from './modules/dispatch/routes.js';
import { registerEvalRoutes } from './modules/eval/routes.js';
import { registerOrderRoutes } from './modules/orders/routes.js';
import { registerPaymentRoutes } from './modules/payments/routes.js';
import { registerRiderRoutes } from './modules/riders/routes.js';
import { registerSupportRoutes } from './modules/support/routes.js';
import { registerTrackingRoutes } from './modules/tracking/routes.js';
import { authenticate, requireRole, ROLES, signToken } from './plugins/auth.js';
import { parseWithSchema, z } from './utils/validate.js';

export async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({
    logger: process.env.NODE_ENV !== 'test',
  });

  await app.register(swagger, {
    openapi: {
      openapi: '3.0.3',
      info: {
        title: 'Tomato Live API',
        description: 'Order dispatch and live tracking backend',
        version: '1.0.0',
      },
      components: {
        securitySchemes: {
          bearerAuth: {
            type: 'http',
            scheme: 'bearer',
            bearerFormat: 'JWT',
          },
        },
      },
    },
  });

  await app.register(swaggerUi, {
    routePrefix: '/docs',
  });

  app.setErrorHandler((error: FastifyError | Error, _request, reply) => {
    if (error instanceof AppError) {
      return reply
        .status(error.statusCode)
        .send(formatErrorResponse(error.code, error.message, error.details));
    }

    const fastifyErr = error as FastifyError;
    if (fastifyErr.validation) {
      return reply.status(400).send(
        formatErrorResponse('VALIDATION_ERROR', 'Request validation failed', {
          issues: fastifyErr.validation.map((v) => ({
            path:
              v.instancePath.replace(/^\//, '').replace(/\//g, '.') ||
              String((v.params as Record<string, unknown>)?.missingProperty ?? ''),
            message: v.message ?? 'Invalid value',
            code: v.keyword,
          })),
        })
      );
    }

    if (fastifyErr.statusCode && fastifyErr.statusCode < 500) {
      return reply
        .status(fastifyErr.statusCode)
        .send(
          formatErrorResponse(
            fastifyErr.code ?? 'BAD_REQUEST',
            error.message
          )
        );
    }

    app.log.error(error);
    return reply
      .status(500)
      .send(formatErrorResponse('INTERNAL_ERROR', 'Internal server error'));
  });

  app.setNotFoundHandler((_request, reply) => {
    return reply
      .status(404)
      .send(formatErrorResponse('NOT_FOUND', 'Route not found'));
  });

  app.get(
    '/demo',
    {
      schema: {
        hide: true,
      },
    },
    async (_request, reply) => {
      const htmlPath = path.join(process.cwd(), 'public', 'index.html');
      const html = fs.readFileSync(htmlPath, 'utf8');
      return reply.type('text/html; charset=utf-8').send(html);
    }
  );

  app.get(
    '/health',
    {
      schema: {
        summary: 'Health check',
        tags: ['System'],
        response: {
          200: {
            type: 'object',
            properties: {
              status: { type: 'string' },
            },
          },
        },
      },
    },
    async () => ({ status: 'ok' })
  );

  app.get(
    '/api/auth/me',
    {
      preHandler: [authenticate],
      schema: {
        summary: 'Get authenticated actor identity and role',
        tags: ['Auth'],
        security: [{ bearerAuth: [] }],
        response: {
          200: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              role: { type: 'string' },
            },
          },
        },
      },
    },
    async (request) => {
      return request.user!;
    }
  );

  const tokenBodySchema = z.object({
    id: z.string().min(1),
    role: z.enum(ROLES),
  });

  app.post(
    '/api/auth/token',
    {
      schema: {
        summary: 'Issue a development JWT for a given actor id and role',
        tags: ['Auth'],
        body: {
          type: 'object',
          required: ['id', 'role'],
          properties: {
            id: { type: 'string' },
            role: { type: 'string', enum: [...ROLES] },
          },
        },
      },
    },
    async (request) => {
      const body = parseWithSchema(tokenBodySchema, request.body);
      const token = signToken({ id: body.id, role: body.role });
      return { token, user: body };
    }
  );

  app.get(
    '/api/admin/ping',
    {
      preHandler: [requireRole('admin')],
      schema: {
        summary: 'Admin-only role verification endpoint',
        tags: ['Auth'],
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => ({ ok: true, adminId: request.user!.id })
  );

  await registerEvalRoutes(app);
  await registerOrderRoutes(app);
  await registerRiderRoutes(app);
  await registerDispatchRoutes(app);
  await registerTrackingRoutes(app);
  await app.register(registerPaymentRoutes);
  await registerSupportRoutes(app);

  return app;
}
