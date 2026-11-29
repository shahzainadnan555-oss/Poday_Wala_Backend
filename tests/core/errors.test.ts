import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { prisma } from '../../src/lib/db';
import { notFound } from '../../src/lib/errors';
import { parseBody } from '../../src/lib/http';
import { toErrorResponse } from '../../src/plugins/error-handler';
import { buildTestApp, createUser, resetDb } from '../helpers';

describe('central error handling', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    await resetDb();
    app = await buildTestApp((instance) => {
      instance.post('/__test/validate', async (req) => parseBody(z.object({ email: z.email(), quantity: z.number().int().min(1) }), req));
      instance.get('/__test/app-error', async () => {
        throw notFound('Order not found.');
      });
      instance.get('/__test/crash', async () => {
        throw new Error('database password is hunter2');
      });
      instance.get('/__test/limited', { config: { rateLimit: { max: 2, timeWindow: '1 minute' } } }, async () => ({ ok: true }));
    });
  });

  afterAll(async () => {
    await app.close();
  });

  it('maps zod validation failures to 400 VALIDATION_ERROR with field details', async () => {
    const res = await app.inject({ method: 'POST', url: '/__test/validate', payload: { email: 'nope', quantity: 0, extra: true } });
    expect(res.statusCode).toBe(400);
    const body = res.json();
    expect(body.error.code).toBe('VALIDATION_ERROR');
    expect(body.error.details.source).toBe('body');
    expect(body.error.details.fields).toEqual({ email: 'Enter a valid email address.', quantity: 'Must be at least 1.' });
  });

  it('strips unknown fields from validated bodies', async () => {
    const res = await app.inject({ method: 'POST', url: '/__test/validate', payload: { email: 'a@b.pk', quantity: 2, isAdmin: true } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ email: 'a@b.pk', quantity: 2 });
  });

  it('returns AppErrors with their status, code and message', async () => {
    const res = await app.inject({ method: 'GET', url: '/__test/app-error' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'Order not found.' } });
  });

  it('hides unexpected errors behind 500 INTERNAL without stacks', async () => {
    const res = await app.inject({ method: 'GET', url: '/__test/crash' });
    expect(res.statusCode).toBe(500);
    const body = res.json();
    expect(body.error.code).toBe('INTERNAL');
    expect(body.error.message).toBe('Something went wrong on our side. Please try again.');
    expect(res.body).not.toContain('"stack"');
    expect(res.body).not.toMatch(/\bat .+\.ts:\d+/);
  });

  it('answers malformed JSON with 400', async () => {
    const res = await app.inject({ method: 'POST', url: '/__test/validate', headers: { 'content-type': 'application/json' }, payload: '{"email":' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
  });

  it('answers rate-limit overruns with 429 RATE_LIMITED and Retry-After', async () => {
    await app.inject({ method: 'GET', url: '/__test/limited' });
    await app.inject({ method: 'GET', url: '/__test/limited' });
    const res = await app.inject({ method: 'GET', url: '/__test/limited' });
    expect(res.statusCode).toBe(429);
    expect(res.json().error.code).toBe('RATE_LIMITED');
    expect(res.json().error.details.retryAfterSeconds).toBeGreaterThan(0);
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('maps a real Prisma unique violation (P2002) to 409 CONFLICT with the field', async () => {
    const user = await createUser();
    const error = await prisma.user.create({ data: { email: user.email } }).catch((e: unknown) => e);
    const response = toErrorResponse(error);
    expect(response.statusCode).toBe(409);
    expect(response.body.error.code).toBe('CONFLICT');
    expect(response.body.error.details).toEqual({ fields: ['email'] });
  });

  it('maps a real Prisma "record not found" (P2025) to 404 NOT_FOUND', async () => {
    const error = await prisma.user.update({ where: { id: '0190f0f0-0000-7000-8000-000000000000' }, data: { name: 'x' } }).catch((e: unknown) => e);
    const response = toErrorResponse(error);
    expect(response.statusCode).toBe(404);
    expect(response.body.error.code).toBe('NOT_FOUND');
  });
});
