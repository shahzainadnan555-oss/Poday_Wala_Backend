/**
 * Admin team members (PROJECTS): CRUD, validation, staff-login link (unique), deactivate, audit, permissions.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma, type User } from '../../src/lib/db';
import { buildTestApp, createHouse, createUser, getCategory, getCity, resetDb } from '../helpers';
import { Api, createStaff } from './helpers';

type Member = { id: string; name: string; phone: string | null; roleTitle: string | null; active: boolean; user: { id: string } | null; activeJobCount: number };

describe('admin team members', () => {
  let app: FastifyInstance;
  let api: Api;
  let ops: User;

  beforeAll(async () => {
    app = await buildTestApp();
    api = new Api(app);
  });
  beforeEach(async () => {
    await resetDb();
    const house = await createHouse();
    expect(house.storeId).toBeTruthy();
    ops = await createStaff(['PROJECTS']);
  });
  afterAll(async () => {
    await app.close();
  });

  it('creates, lists, updates and deactivates crew members with an audit trail', async () => {
    const city = await getCity('islamabad');
    const category = await getCategory('pavers-hard-landscaping');
    const crewLogin = await createStaff(['FIELD_TEAM']);
    const created = await api.ok<Member>(ops, 'POST', '/api/v1/admin/team', { name: 'Imran Khan', phone: '0300 1234567', roleTitle: 'Crew lead', categoryIds: [category.id], cityId: city.id, userId: crewLogin.id }, 201);
    expect(created).toMatchObject({ name: 'Imran Khan', phone: '+923001234567', roleTitle: 'Crew lead', active: true, user: { id: crewLogin.id }, activeJobCount: 0 });
    const dup = await api.call(ops, 'POST', '/api/v1/admin/team', { name: 'Someone', userId: crewLogin.id });
    expect(dup.statusCode).toBe(409);
    await api.ok(ops, 'POST', '/api/v1/admin/team', { name: 'Asif Gardener', roleTitle: 'Gardener' }, 201);

    const list = await api.ok<{ items: Member[]; total: number }>(ops, 'GET', '/api/v1/admin/team?q=imran');
    expect(list.total).toBe(1);
    const all = await api.ok<{ items: Member[] }>(ops, 'GET', `/api/v1/admin/team?cityId=${city.id}`);
    expect(all.items.map((m) => m.name)).toEqual(['Imran Khan']);

    const patched = await api.ok<Member>(ops, 'PATCH', `/api/v1/admin/team/${created.id}`, { roleTitle: 'Senior crew lead', phone: null });
    expect(patched).toMatchObject({ roleTitle: 'Senior crew lead', phone: null });
    const off = await api.ok<Member>(ops, 'POST', `/api/v1/admin/team/${created.id}/deactivate`, {});
    expect(off.active).toBe(false);
    expect((await api.ok<{ items: Member[] }>(ops, 'GET', '/api/v1/admin/team?active=true')).items.map((m) => m.name)).toEqual(['Asif Gardener']);
    const detail = await api.ok<Member & { jobs: unknown[] }>(ops, 'GET', `/api/v1/admin/team/${created.id}`);
    expect(detail.jobs).toEqual([]);

    const actions = (await prisma.auditLog.findMany({ where: { entityId: created.id }, orderBy: { createdAt: 'asc' } })).map((a) => a.action);
    expect(actions).toEqual(['admin.team.create', 'admin.team.update', 'admin.team.deactivate']);
  });

  it('validates input', async () => {
    const customer = await createUser();
    for (const [body, field] of [
      [{ name: 'A' }, 'name'],
      [{ name: 'Valid Name', phone: '12345' }, 'phone'],
      [{ name: 'Valid Name', userId: customer.id }, 'userId'],
      [{ name: 'Valid Name', categoryIds: ['0199a1b2-0000-7000-8000-000000000000'] }, 'categoryIds'],
    ] as const) {
      const response = await api.call(ops, 'POST', '/api/v1/admin/team', body);
      expect(response.statusCode, JSON.stringify(body)).toBe(400);
      expect(response.json().error.details.fields).toHaveProperty(field);
    }
    expect((await api.call(ops, 'PATCH', '/api/v1/admin/team/0199a1b2-0000-7000-8000-000000000000', { name: 'Nobody' })).statusCode).toBe(404);
  });

  it('requires PROJECTS', async () => {
    const orders = await createStaff(['ORDERS']);
    const crew = await createStaff(['FIELD_TEAM']);
    for (const user of [orders, crew]) {
      expect((await api.call(user, 'GET', '/api/v1/admin/team')).statusCode).toBe(403);
      expect((await api.call(user, 'POST', '/api/v1/admin/team', { name: 'X Y' })).statusCode).toBe(403);
    }
    expect((await api.call(null, 'GET', '/api/v1/admin/team')).statusCode).toBe(401);
    const superAdmin = await createStaff(['SUPER_ADMIN']);
    expect((await api.call(superAdmin, 'GET', '/api/v1/admin/team')).statusCode).toBe(200);
  });
});
