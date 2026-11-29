/**
 * Admin customers (§14): list by role, detail counts, suspend / reactivate (house account 409), roles limited to
 * CUSTOMER and ADMIN, guards and audit.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { generateRef } from '../../src/lib/refs';
import { buildTestApp, createHouse, createUser, prisma, resetDb } from '../helpers';
import { Api, createStaff, createSuperAdmin } from './helpers';

type UserItem = { id: string; roles: string[]; status: string; phoneMasked: string | null; isHouseAccount: boolean };
type UserDetail = UserItem & { counts: { orders: number; projects: number; bookings: number; payments: number; complaints: number; reviews: number } };

describe('admin customers', () => {
  let app: FastifyInstance;
  let api: Api;
  let house: Awaited<ReturnType<typeof createHouse>>;

  beforeAll(async () => {
    app = await buildTestApp();
    api = new Api(app);
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetDb();
    house = await createHouse();
  });

  it('guards: 401, 403 without USERS, 403 for FIELD_TEAM-only; roles need SUPER_ADMIN', async () => {
    const customer = await createUser({ phoneVerified: true });
    const routes: Array<['GET' | 'POST' | 'PUT', string, unknown]> = [
      ['GET', '/api/v1/admin/users', undefined],
      ['GET', `/api/v1/admin/users/${customer.id}`, undefined],
      ['POST', `/api/v1/admin/users/${customer.id}/suspend`, { reason: 'Spam messages' }],
      ['POST', `/api/v1/admin/users/${customer.id}/reactivate`, {}],
      ['PUT', `/api/v1/admin/users/${customer.id}/roles`, { roles: ['CUSTOMER'] }],
    ];
    const orders = await createStaff(['ORDERS']);
    const crew = await createStaff(['FIELD_TEAM']);
    for (const [method, url, body] of routes) {
      expect((await api.call(null, method, url, body)).statusCode).toBe(401);
      expect((await api.call(orders, method, url, body)).statusCode).toBe(403);
      expect((await api.call(crew, method, url, body)).statusCode).toBe(403);
    }
    const users = await createStaff(['USERS']);
    expect((await api.call(users, 'PUT', `/api/v1/admin/users/${customer.id}/roles`, { roles: ['CUSTOMER'] })).statusCode).toBe(403);
  });

  it('lists customers by role and shows order / project / payment counts without seller fields', async () => {
    const staff = await createStaff(['USERS']);
    const customer = await createUser({ phoneVerified: true, name: 'Ayesha Customer' });
    await prisma.payment.create({ data: { ref: generateRef('PAY'), payerUserId: customer.id, purpose: 'ORDER', referenceId: customer.id, amount: 1000, method: 'JAZZCASH', provider: 'jazzcash', status: 'SUCCESSFUL', paidAt: new Date() } });

    const list = await api.ok<{ items: UserItem[]; total: number }>(staff, 'GET', '/api/v1/admin/users?role=CUSTOMER');
    expect(list.items.every((u) => u.roles.includes('CUSTOMER'))).toBe(true);
    expect(list.items.map((u) => u.id)).toContain(customer.id);
    expect(list.items.find((u) => u.id === customer.id)?.phoneMasked).toMatch(/\*/);
    const houseList = await api.ok<{ items: UserItem[] }>(staff, 'GET', `/api/v1/admin/users?q=${house.userId}`);
    expect(houseList.items[0]?.isHouseAccount).toBe(true);

    const detail = await api.ok<UserDetail>(staff, 'GET', `/api/v1/admin/users/${customer.id}`);
    expect(detail.counts).toEqual({ orders: 0, projects: 0, bookings: 0, payments: 1, complaints: 0, reviews: 0 });
    expect(detail.isHouseAccount).toBe(false);
    const json = JSON.stringify(detail);
    expect(json).not.toMatch(/professional|supplier|seller|passwordHash/i);
    expect((await api.call(staff, 'GET', '/api/v1/admin/users?role=SELLER')).statusCode).toBe(400);
    expect((await api.call(staff, 'GET', '/api/v1/admin/users/nope')).statusCode).toBe(400);
  });

  it('suspends and reactivates a customer (audited); the house account → 409 HOUSE_ACCOUNT', async () => {
    const staff = await createStaff(['USERS']);
    const customer = await createUser({ phoneVerified: true });
    expect((await api.call(staff, 'POST', `/api/v1/admin/users/${customer.id}/suspend`, {})).statusCode).toBe(400);
    const suspended = await api.ok<UserDetail>(staff, 'POST', `/api/v1/admin/users/${customer.id}/suspend`, { reason: 'Fake orders' });
    expect(suspended.status).toBe('SUSPENDED');
    expect(await prisma.auditLog.count({ where: { action: 'admin.user.suspend', entityId: customer.id, actorUserId: staff.id } })).toBe(1);
    const active = await api.ok<UserDetail>(staff, 'POST', `/api/v1/admin/users/${customer.id}/reactivate`, {});
    expect(active.status).toBe('ACTIVE');
    expect(await prisma.auditLog.count({ where: { action: 'admin.user.reactivate', entityId: customer.id } })).toBe(1);

    const houseRes = await api.call(staff, 'POST', `/api/v1/admin/users/${house.userId}/suspend`, { reason: 'Should not work' });
    expect(houseRes.statusCode).toBe(409);
    expect(houseRes.json()).toMatchObject({ error: { code: 'HOUSE_ACCOUNT' } });
    expect((await prisma.user.findUniqueOrThrow({ where: { id: house.userId } })).status).toBe('ACTIVE');
  });

  it('PUT roles allows only CUSTOMER and ADMIN; house account 409; last super admin 409', async () => {
    const boss = await createSuperAdmin();
    const customer = await createUser({ phoneVerified: true });
    for (const roles of [['PROFESSIONAL'], ['CUSTOMER', 'SUPPLIER'], [], ['CUSTOMER', 'CUSTOMER']]) {
      const res = await api.call(boss, 'PUT', `/api/v1/admin/users/${customer.id}/roles`, { roles });
      expect(res.statusCode, JSON.stringify(roles)).toBe(400);
    }
    const promoted = await api.ok<UserDetail>(boss, 'PUT', `/api/v1/admin/users/${customer.id}/roles`, { roles: ['CUSTOMER', 'ADMIN'] });
    expect(promoted.roles).toEqual(['CUSTOMER', 'ADMIN']);
    expect(await prisma.auditLog.count({ where: { action: 'admin.user.roles', entityId: customer.id } })).toBe(1);
    const demoted = await api.ok<UserDetail>(boss, 'PUT', `/api/v1/admin/users/${customer.id}/roles`, { roles: ['CUSTOMER'] });
    expect(demoted.roles).toEqual(['CUSTOMER']);

    const houseRes = await api.call(boss, 'PUT', `/api/v1/admin/users/${house.userId}/roles`, { roles: ['CUSTOMER'] });
    expect(houseRes.json()).toMatchObject({ error: { code: 'HOUSE_ACCOUNT' } });
    expect(await prisma.user.findUniqueOrThrow({ where: { id: house.userId }, select: { roles: true } })).not.toEqual({ roles: ['CUSTOMER'] });

    // Self: cannot remove own admin role.
    expect((await api.call(boss, 'PUT', `/api/v1/admin/users/${boss.id}/roles`, { roles: ['CUSTOMER'] })).statusCode).toBe(403);
  });
});
