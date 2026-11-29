/**
 * Admin audit log (§20): SUPER_ADMIN only, filters, actor reference, before/after.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { buildTestApp, createHouse, createUser, prisma, resetDb } from '../helpers';
import { Api, createStaff, createSuperAdmin } from './helpers';

type Entry = { id: string; actor: { id: string; name: string | null } | null; action: string; entityType: string; entityId: string | null; before: unknown; after: unknown; ip: string | null; createdAt: string };
type Page = { items: Entry[]; total: number; page: number; pageSize: number; hasMore: boolean };

describe('admin audit log', () => {
  let app: FastifyInstance;
  let api: Api;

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

  it('guards: 401 without a session, 403 for non-super staff and FIELD_TEAM-only', async () => {
    expect((await api.call(null, 'GET', '/api/v1/admin/audit')).statusCode).toBe(401);
    for (const perms of [['SETTINGS', 'USERS', 'FINANCE'], ['FIELD_TEAM']] as const) {
      const staff = await createStaff([...perms]);
      expect((await api.call(staff, 'GET', '/api/v1/admin/audit')).statusCode).toBe(403);
    }
  });

  it('lists entries newest first with actor, before/after, and filters', async () => {
    const boss = await createSuperAdmin({ name: 'Boss Person' });
    const settings = await createStaff(['SETTINGS']);
    await api.ok(settings, 'PUT', '/api/v1/admin/settings/store.lowStockThreshold', { value: 9 });
    const city = await prisma.city.findFirstOrThrow({ where: { slug: 'islamabad' } });
    await api.ok(boss, 'PATCH', `/api/v1/admin/locations/cities/${city.id}`, { sortOrder: 3 });
    const customer = await createUser({ phoneVerified: true });
    await api.ok(boss, 'POST', `/api/v1/admin/users/${customer.id}/suspend`, { reason: 'Abusive messages' });

    const all = await api.ok<Page>(boss, 'GET', '/api/v1/admin/audit');
    expect(all.total).toBeGreaterThanOrEqual(3);
    const times = all.items.map((e) => e.createdAt);
    expect([...times].sort().reverse()).toEqual(times);
    const suspend = all.items.find((e) => e.action === 'admin.user.suspend')!;
    expect(suspend).toMatchObject({ actor: { id: boss.id, name: 'Boss Person' }, entityType: 'User', entityId: customer.id, before: { status: 'ACTIVE' }, after: { status: 'SUSPENDED' } });
    expect(Object.keys(suspend).sort()).toEqual(['action', 'actor', 'after', 'before', 'createdAt', 'entityId', 'entityType', 'id', 'ip']);

    const byActor = await api.ok<Page>(boss, 'GET', `/api/v1/admin/audit?actorUserId=${settings.id}`);
    expect(byActor.items.map((e) => e.action)).toEqual(['settings.update']);
    const byEntity = await api.ok<Page>(boss, 'GET', `/api/v1/admin/audit?entityType=City&entityId=${city.id}`);
    expect(byEntity.items.map((e) => e.action)).toEqual(['admin.location.city.update']);
    const byAction = await api.ok<Page>(boss, 'GET', '/api/v1/admin/audit?action=admin.user.suspend');
    expect(byAction.total).toBe(1);
    const byPrefix = await api.ok<Page>(boss, 'GET', '/api/v1/admin/audit?action=admin.*');
    expect(byPrefix.items.every((e) => e.action.startsWith('admin.'))).toBe(true);
    expect(byPrefix.total).toBe(2);

    const future = new Date(Date.now() + 86_400_000).toISOString();
    const empty = await api.ok<Page>(boss, 'GET', `/api/v1/admin/audit?from=${encodeURIComponent(future)}`);
    expect(empty.total).toBe(0);
    const paged = await api.ok<Page>(boss, 'GET', '/api/v1/admin/audit?pageSize=1&page=2');
    expect(paged).toMatchObject({ page: 2, pageSize: 1, hasMore: true });
    expect(paged.items).toHaveLength(1);
  });

  it('400 on invalid filters', async () => {
    const boss = await createSuperAdmin();
    for (const qs of ['actorUserId=nope', 'from=yesterday', 'pageSize=500', `from=${encodeURIComponent('2026-02-01T00:00:00Z')}&to=${encodeURIComponent('2026-01-01T00:00:00Z')}`]) {
      const res = await api.call(boss, 'GET', `/api/v1/admin/audit?${qs}`);
      expect(res.statusCode, qs).toBe(400);
    }
  });
});
