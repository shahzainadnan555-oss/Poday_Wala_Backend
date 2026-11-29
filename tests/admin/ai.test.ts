/**
 * WS2-C: AI designer admin (docs/api/admin.md §21) - AI. Light coverage: packages CRUD + permissions.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { buildTestApp, createHouse, prisma, resetDb } from '../helpers';
import { Api, createStaff } from './helpers';

let app: FastifyInstance;
let api: Api;

const ID = '00000000-0000-7000-8000-000000000000';

beforeAll(async () => {
  app = await buildTestApp();
  api = new Api(app);
});
afterAll(async () => {
  await app.close();
});
beforeEach(async () => {
  await resetDb();
  await createHouse();
});

const pkg = { code: 'garden_pro', name: 'Garden Pro', price: 1500, generationCredits: 10, editCredits: 20 };

describe('admin AI', () => {
  it('401 / 403 without AI / 403 FIELD_TEAM-only', async () => {
    const routes: Array<['GET' | 'POST' | 'PATCH' | 'DELETE', string, unknown]> = [
      ['GET', '/api/v1/admin/ai/packages', undefined],
      ['POST', '/api/v1/admin/ai/packages', pkg],
      ['PATCH', `/api/v1/admin/ai/packages/${ID}`, { name: 'X' }],
      ['DELETE', `/api/v1/admin/ai/packages/${ID}`, undefined],
      ['GET', '/api/v1/admin/ai/usage', undefined],
      ['GET', '/api/v1/admin/ai/generations', undefined],
      ['GET', '/api/v1/admin/ai/top-users', undefined],
      ['GET', '/api/v1/admin/ai/credit-adjustments', undefined],
      ['POST', '/api/v1/admin/ai/credit-adjustments', { userId: ID, generationDelta: 1, note: 'Gift' }],
    ];
    const other = await createStaff(['FINANCE', 'MARKETING', 'CATALOG']);
    const crew = await createStaff(['FIELD_TEAM']);
    for (const [method, url, payload] of routes) {
      expect((await api.call(null, method, url, payload)).statusCode, url).toBe(401);
      expect((await api.call(other, method, url, payload)).statusCode, url).toBe(403);
      expect((await api.call(crew, method, url, payload)).statusCode, url).toBe(403);
    }
  });

  it('packages: create, list, update, delete with audit and validation', async () => {
    const ai = await createStaff(['AI']);
    for (const payload of [{}, { ...pkg, price: 10.5 }, { ...pkg, code: 'bad code!' }, { ...pkg, generationCredits: -1 }]) {
      expect((await api.call(ai, 'POST', '/api/v1/admin/ai/packages', payload)).statusCode, JSON.stringify(payload)).toBe(400);
    }
    const created = await api.ok<any>(ai, 'POST', '/api/v1/admin/ai/packages', pkg, 201);
    expect(created).toMatchObject({ code: 'GARDEN_PRO', price: 1500, isFree: false, active: true, completedPurchases: 0 });
    expect(await prisma.auditLog.count({ where: { action: 'admin.ai.package.create', entityId: created.id, actorUserId: ai.id } })).toBe(1);

    const list = await api.ok<any>(ai, 'GET', '/api/v1/admin/ai/packages');
    expect(list.items.map((p: { id: string }) => p.id)).toContain(created.id);

    const updated = await api.ok<any>(ai, 'PATCH', `/api/v1/admin/ai/packages/${created.id}`, { price: 0, active: false });
    expect(updated).toMatchObject({ price: 0, isFree: true, active: false });
    expect(await prisma.auditLog.count({ where: { action: 'admin.ai.package.update', entityId: created.id } })).toBe(1);
    expect((await api.call(ai, 'PATCH', `/api/v1/admin/ai/packages/${ID}`, { price: 1 })).statusCode).toBe(404);

    expect((await api.call(ai, 'DELETE', `/api/v1/admin/ai/packages/${created.id}`)).statusCode).toBe(204);
    expect(await prisma.aiPackage.count({ where: { id: created.id } })).toBe(0);
    expect(await prisma.auditLog.count({ where: { action: 'admin.ai.package.delete', entityId: created.id } })).toBe(1);
  });

  it('usage and generations respond for AI staff', async () => {
    const ai = await createStaff(['AI']);
    await api.ok(ai, 'GET', '/api/v1/admin/ai/usage');
    const gens = await api.ok<any>(ai, 'GET', '/api/v1/admin/ai/generations');
    expect(gens).toMatchObject({ items: [], page: 1 });
    expect((await api.call(ai, 'GET', '/api/v1/admin/ai/generations?status=NOPE')).statusCode).toBe(400);
  });
});
