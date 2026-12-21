import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { signToken } from '../src/plugins/auth.js';

describe('M1: Auth, Roles, Validation, Error Format & Docs', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildApp();
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it('returns health ok', async () => {
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok' });
  });

  it('serves OpenAPI docs at /docs', async () => {
    const res = await app.inject({ method: 'GET', url: '/docs/json' });
    expect(res.statusCode).toBe(200);
    const spec = res.json();
    expect(spec.openapi).toBe('3.0.3');
    expect(spec.info.title).toBe('Tomato Live API');
  });

  it('rejects missing bearer token with consistent error format', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/auth/me' });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({
      error: {
        code: 'UNAUTHORIZED',
        message: 'Missing or malformed Authorization Bearer header',
        details: {},
      },
    });
  });

  it('rejects invalid bearer token with 401', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: 'Bearer invalid.jwt.token' },
    });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('UNAUTHORIZED');
  });

  it('authenticates all 4 roles via JWT', async () => {
    for (const role of ['customer', 'restaurant', 'rider', 'admin'] as const) {
      const token = signToken({ id: `${role}-1`, role });
      const res = await app.inject({
        method: 'GET',
        url: '/api/auth/me',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ id: `${role}-1`, role });
    }
  });

  it('enforces role-based access control (403 for non-admin on admin route)', async () => {
    const customerToken = signToken({ id: 'cust-1', role: 'customer' });
    const denied = await app.inject({
      method: 'GET',
      url: '/api/admin/ping',
      headers: { authorization: `Bearer ${customerToken}` },
    });
    expect(denied.statusCode).toBe(403);
    expect(denied.json().error.code).toBe('FORBIDDEN');

    const adminToken = signToken({ id: 'admin-1', role: 'admin' });
    const allowed = await app.inject({
      method: 'GET',
      url: '/api/admin/ping',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(allowed.statusCode).toBe(200);
    expect(allowed.json()).toEqual({ ok: true, adminId: 'admin-1' });
  });

  it('returns consistent VALIDATION_ERROR on invalid Zod input', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/token',
      payload: { id: '', role: 'superuser' },
    });
    expect(res.statusCode).toBe(400);
    const body = res.json();
    expect(body.error.code).toBe('VALIDATION_ERROR');
    expect(Array.isArray(body.error.details.issues)).toBe(true);
  });

  it('returns consistent NOT_FOUND error on unknown routes', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/does-not-exist' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({
      error: {
        code: 'NOT_FOUND',
        message: 'Route not found',
        details: {},
      },
    });
  });
});
