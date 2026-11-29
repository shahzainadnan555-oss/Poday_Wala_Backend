/**
 * Admin staff accounts (§19): list (+ TeamMember), create / attach by email with a set-password email through
 * the reset-code flow, house account 409, remove (sessions revoked, last super admin protected).
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { assertNotLastSuperAdmin } from '../../src/modules/admin/users';
import { clearDevOutbox, lastDevMessageTo } from '../../src/modules/messaging/outbox';
import { authHeaders, buildTestApp, createHouse, createUser, prisma, resetDb, signIn } from '../helpers';
import { Api, createStaff, createSuperAdmin } from './helpers';

type Staff = {
  id: string;
  name: string | null;
  email: string | null;
  phoneMasked: string | null;
  roles: string[];
  adminPermissions: string[];
  isStaff: boolean;
  isSuperAdmin: boolean;
  hasPassword: boolean;
  teamMember: { id: string; name: string } | null;
};
type CreateResult = { staff: Staff; created: boolean; setPasswordEmail: { sent: boolean; reason: string | null; expiresAt: string | null } };

describe('admin staff', () => {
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
    clearDevOutbox();
  });

  it('guards: 401 without a session, 403 for every non-super staff member and FIELD_TEAM-only', async () => {
    const target = await createStaff(['ORDERS']);
    const routes: Array<['GET' | 'POST', string, unknown]> = [
      ['GET', '/api/v1/admin/staff', undefined],
      ['POST', '/api/v1/admin/staff', { name: 'New Person', email: 'new@test.podaywala.local', permissions: ['ORDERS'] }],
      ['POST', `/api/v1/admin/staff/${target.id}/remove`, {}],
    ];
    const settings = await createStaff(['SETTINGS', 'USERS', 'SUPPORT']);
    const crew = await createStaff(['FIELD_TEAM']);
    for (const [method, url, body] of routes) {
      expect((await api.call(null, method, url, body)).statusCode).toBe(401);
      expect((await api.call(settings, method, url, body)).statusCode).toBe(403);
      expect((await api.call(crew, method, url, body)).statusCode).toBe(403);
    }
    expect(await prisma.user.count({ where: { email: 'new@test.podaywala.local' } })).toBe(0);
  });

  it('lists staff with linked team members, masked phones and no secrets; filters by permission and q', async () => {
    const boss = await createSuperAdmin({ name: 'Owner Boss' });
    const crewLead = await createStaff(['FIELD_TEAM'], { name: 'Crew Lead', password: 'Sup3r-secret-pass' });
    await createUser({ phoneVerified: true, name: 'Just A Customer' });
    await prisma.teamMember.create({ data: { name: 'Crew Lead', userId: crewLead.id, roleTitle: 'Gardener' } });

    const list = await api.ok<{ items: Staff[]; total: number }>(boss, 'GET', '/api/v1/admin/staff');
    expect(list.total).toBe(2);
    const lead = list.items.find((s) => s.id === crewLead.id)!;
    expect(lead).toMatchObject({ name: 'Crew Lead', isStaff: true, hasPassword: true, adminPermissions: ['FIELD_TEAM'], teamMember: { name: 'Crew Lead', roleTitle: 'Gardener' } });
    expect(lead.phoneMasked).toMatch(/\*/);
    expect(JSON.stringify(list)).not.toMatch(/passwordHash|argon2|Sup3r/);
    expect(list.items.find((s) => s.id === boss.id)).toMatchObject({ isSuperAdmin: true, teamMember: null });

    const filtered = await api.ok<{ items: Staff[] }>(boss, 'GET', '/api/v1/admin/staff?permission=FIELD_TEAM');
    expect(filtered.items.map((s) => s.id)).toEqual([crewLead.id]);
    const searched = await api.ok<{ items: Staff[] }>(boss, 'GET', '/api/v1/admin/staff?q=boss');
    expect(searched.items.map((s) => s.id)).toEqual([boss.id]);
    expect((await api.call(boss, 'GET', '/api/v1/admin/staff?permission=BOSS')).statusCode).toBe(400);
  });

  it('creates a new staff account and emails a set-password code that works on /auth/password/reset', async () => {
    const boss = await createSuperAdmin();
    const result = await api.ok<CreateResult>(boss, 'POST', '/api/v1/admin/staff', { name: 'Sana Khan', email: 'Sana.Khan@Test.PodayWala.local', phone: '0300 1234567', permissions: ['ORDERS', 'SUPPORT'] }, 201);
    expect(result.created).toBe(true);
    expect(result.setPasswordEmail).toMatchObject({ sent: true, reason: null });
    expect(result.staff).toMatchObject({ name: 'Sana Khan', email: 'sana.khan@test.podaywala.local', roles: expect.arrayContaining(['CUSTOMER', 'ADMIN']), adminPermissions: ['ORDERS', 'SUPPORT'], hasPassword: false, phoneMasked: expect.stringContaining('*') });

    const token = await prisma.emailToken.findFirstOrThrow({ where: { email: 'sana.khan@test.podaywala.local', purpose: 'RESET_PASSWORD' } });
    expect(token.userId).toBe(result.staff.id);
    const mail = lastDevMessageTo('email', 'sana.khan@test.podaywala.local');
    expect(mail).toBeDefined();
    const code = /Your code: (\d{6})/.exec(mail!.body)?.[1];
    expect(code).toMatch(/^\d{6}$/);
    expect(mail!.body).not.toMatch(/professional|supplier|seller/i);

    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: 'admin.staff.create', entityId: result.staff.id } });
    expect(audit).toMatchObject({ actorUserId: boss.id, entityType: 'User' });

    // The staff member sets a password with the code and can then sign in to the admin app.
    const reset = await app.inject({ method: 'POST', url: '/api/v1/auth/password/reset', payload: { email: 'sana.khan@test.podaywala.local', code, newPassword: 'Garden-Staff-2026!' } });
    expect(reset.statusCode, reset.body).toBe(200);
    const login = await app.inject({ method: 'POST', url: '/api/v1/auth/email/login', payload: { email: 'sana.khan@test.podaywala.local', password: 'Garden-Staff-2026!' } });
    expect(login.statusCode, login.body).toBe(200);
    const token2 = (login.json() as { tokens: { accessToken: string } }).tokens.accessToken;
    const orders = await app.inject({ method: 'GET', url: '/api/v1/admin/support/complaints', headers: { authorization: `Bearer ${token2}` } });
    expect(orders.statusCode).toBe(200);
  });

  it('attaches to an existing customer account by email (keeps CUSTOMER, no email when they already have a password)', async () => {
    const boss = await createSuperAdmin();
    const customer = await createUser({ phoneVerified: true, name: 'Existing Customer', password: 'Customer-pass-123' });
    const result = await api.ok<CreateResult>(boss, 'POST', '/api/v1/admin/staff', { name: 'Ignored Name', email: customer.email, permissions: ['PROJECTS'] }, 201);
    expect(result.created).toBe(false);
    expect(result.staff).toMatchObject({ id: customer.id, name: 'Existing Customer', roles: ['CUSTOMER', 'ADMIN'], adminPermissions: ['PROJECTS'] });
    expect(result.setPasswordEmail).toMatchObject({ sent: false, reason: 'HAS_PASSWORD' });
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: 'admin.staff.create', entityId: customer.id } });
    expect(audit.before).toMatchObject({ roles: ['CUSTOMER'] });

    // Already staff → 409 (permissions are changed with PUT /users/:id/admin-permissions).
    const again = await api.call(boss, 'POST', '/api/v1/admin/staff', { name: 'Again', email: customer.email, permissions: ['ORDERS'] });
    expect(again.statusCode).toBe(409);
    expect(again.json()).toMatchObject({ error: { details: { reason: 'ALREADY_STAFF' } } });
  });

  it('400 on invalid bodies; 409 HOUSE_ACCOUNT for the house user', async () => {
    const boss = await createSuperAdmin();
    const bad = [
      {},
      { name: 'A', email: 'a@b.pk', permissions: ['ORDERS'] },
      { name: 'Valid Name', email: 'nope', permissions: ['ORDERS'] },
      { name: 'Valid Name', email: 'ok@test.podaywala.local', permissions: [] },
      { name: 'Valid Name', email: 'ok@test.podaywala.local', permissions: ['SELLER'] },
      { name: 'Valid Name', email: 'ok@test.podaywala.local', permissions: ['ORDERS', 'ORDERS'] },
      { name: 'Valid Name', email: 'ok@test.podaywala.local', phone: '12345', permissions: ['ORDERS'] },
    ];
    for (const body of bad) {
      const res = await api.call(boss, 'POST', '/api/v1/admin/staff', body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      expect(res.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
    }
    const houseRes = await api.call(boss, 'POST', '/api/v1/admin/staff', { name: 'House', email: house.user.email, permissions: ['ORDERS'] });
    expect(houseRes.statusCode).toBe(409);
    expect(houseRes.json()).toMatchObject({ error: { code: 'HOUSE_ACCOUNT' } });
    expect((await prisma.user.findUniqueOrThrow({ where: { id: house.userId } })).roles).not.toContain('ADMIN');
    expect((await api.call(boss, 'POST', `/api/v1/admin/staff/${house.userId}/remove`, {})).json()).toMatchObject({ error: { code: 'HOUSE_ACCOUNT' } });
  });

  it('removes a staff member: ADMIN + permissions removed, sessions revoked, audited', async () => {
    const boss = await createSuperAdmin();
    const member = await createStaff(['ORDERS', 'SUPPORT']);
    const session = await signIn(member);
    const headers = await authHeaders(member);
    expect((await app.inject({ method: 'GET', url: '/api/v1/admin/support/complaints', headers })).statusCode).toBe(200);

    const res = await api.ok<{ staff: Staff; sessionsRevoked: number }>(boss, 'POST', `/api/v1/admin/staff/${member.id}/remove`, {});
    expect(res.sessionsRevoked).toBeGreaterThanOrEqual(2);
    expect(res.staff).toMatchObject({ id: member.id, roles: ['CUSTOMER'], adminPermissions: [], isStaff: false });
    const db = await prisma.user.findUniqueOrThrow({ where: { id: member.id } });
    expect(db).toMatchObject({ roles: ['CUSTOMER'], activeRole: 'CUSTOMER', adminPermissions: [] });
    expect(await prisma.session.count({ where: { userId: member.id, revokedAt: null } })).toBe(0);
    expect((await prisma.session.findUniqueOrThrow({ where: { id: session.sessionId } })).revokedAt).not.toBeNull();
    expect((await app.inject({ method: 'GET', url: '/api/v1/admin/support/complaints', headers })).statusCode).toBe(401);
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: 'admin.staff.remove', entityId: member.id } });
    expect(audit).toMatchObject({ actorUserId: boss.id, before: { adminPermissions: ['ORDERS', 'SUPPORT'] }, after: { adminPermissions: [] } });

    // Not staff any more → 409; unknown → 404; bad id → 400.
    expect((await api.call(boss, 'POST', `/api/v1/admin/staff/${member.id}/remove`, {})).statusCode).toBe(409);
    expect((await api.call(boss, 'POST', '/api/v1/admin/staff/01900000-0000-7000-8000-000000000000/remove', {})).statusCode).toBe(404);
    expect((await api.call(boss, 'POST', '/api/v1/admin/staff/abc/remove', {})).statusCode).toBe(400);
  });

  it('never removes yourself or the last active super admin (409 LAST_SUPER_ADMIN)', async () => {
    const boss = await createSuperAdmin();
    expect((await api.call(boss, 'POST', `/api/v1/admin/staff/${boss.id}/remove`, {})).statusCode).toBe(403);

    // The guard used by /staff/:id/remove: the only ACTIVE super admin (a suspended one does not count) → 409.
    await createSuperAdmin({ status: 'SUSPENDED' });
    await expect(prisma.$transaction((tx) => assertNotLastSuperAdmin(tx, boss.id))).rejects.toMatchObject({ code: 'LAST_SUPER_ADMIN', statusCode: 409 });

    // Two super admins removing each other at the same time: the advisory lock lets only one through.
    const other = await createSuperAdmin();
    const [a, b] = await Promise.all([
      api.call(boss, 'POST', `/api/v1/admin/staff/${other.id}/remove`, {}),
      api.call(other, 'POST', `/api/v1/admin/staff/${boss.id}/remove`, {}),
    ]);
    const codes = [a.statusCode, b.statusCode].sort();
    expect(codes.filter((c) => c === 200)).toHaveLength(1);
    expect([401, 403, 409]).toContain(codes.find((c) => c !== 200));
    expect(await prisma.user.count({ where: { status: 'ACTIVE', roles: { has: 'ADMIN' }, adminPermissions: { has: 'SUPER_ADMIN' } } })).toBe(1);
  });
});
