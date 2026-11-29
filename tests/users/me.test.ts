import { randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma } from '../../src/lib/db';
import { getDevOutbox, lastDevMessageTo } from '../../src/modules/messaging/outbox';
import { saveUpload } from '../../src/modules/media/service';
import { buildAuthTestApp, clearDevOutbox, flushBackgroundTasks, lastEmailCode, uniqueIp } from '../auth/helpers';
import { authHeaders, signIn } from '../helpers/auth';
import { resetDb } from '../helpers/db';
import { createProduct, createProfessional, createSupplier, createUser, getCity } from '../helpers/factories';
import { makeJpeg } from '../helpers/files';

describe('/api/v1/me', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildAuthTestApp();
  });
  beforeEach(async () => {
    await resetDb();
    clearDevOutbox();
  });
  afterAll(async () => {
    await app.close();
  });

  const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, headers: Record<string, string>, payload?: unknown) =>
    app.inject({ method, url: `/api/v1/me${url}`, headers, remoteAddress: uniqueIp(), ...(payload === undefined ? {} : { payload: payload as object }) });

  describe('profile', () => {
    it('requires a session and returns the MeDTO', async () => {
      expect((await app.inject({ method: 'GET', url: '/api/v1/me' })).statusCode).toBe(401);
      const user = await createUser({ phoneVerified: true });
      const res = await call('GET', '', await authHeaders(user));
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ id: user.id, phoneVerified: true });
      expect(res.body).not.toContain('passwordHash');
    });

    it('updates name, city and avatar (owned AVATAR media only)', async () => {
      const user = await createUser({ name: 'Old Name' });
      const headers = await authHeaders(user);
      const rawalpindi = await getCity('rawalpindi');
      const avatar = await saveUpload({ ownerUserId: user.id, kind: 'AVATAR', buffer: await makeJpeg() });

      const res = await call('PATCH', '', headers, { name: '  Zainab   Ahmed ', cityId: rawalpindi.id, avatarMediaId: avatar.id });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ name: 'Zainab Ahmed', cityId: rawalpindi.id });
      expect(res.json().avatarUrl).toContain(avatar.storageKey);

      const stranger = await createUser();
      const strangersPhoto = await saveUpload({ ownerUserId: stranger.id, kind: 'AVATAR', buffer: await makeJpeg() });
      expect((await call('PATCH', '', headers, { avatarMediaId: strangersPhoto.id })).statusCode).toBe(400);
      const projectPhoto = await saveUpload({ ownerUserId: user.id, kind: 'PROJECT_PHOTO', buffer: await makeJpeg() });
      expect((await call('PATCH', '', headers, { avatarMediaId: projectPhoto.id })).statusCode).toBe(400);
      expect((await call('PATCH', '', headers, { cityId: randomUUID() })).statusCode).toBe(400);
      expect((await call('PATCH', '', headers, { name: 'A' })).statusCode).toBe(400);
      expect((await call('PATCH', '', headers, {})).statusCode).toBe(400);

      const removed = await call('PATCH', '', headers, { avatarMediaId: null });
      expect(removed.json().avatarUrl).toBeNull();
      await flushBackgroundTasks();
      expect(await prisma.mediaAsset.findUnique({ where: { id: avatar.id } })).toBeNull();
    });
  });

  describe('roles (single-vendor: CUSTOMER and ADMIN only)', () => {
    it('has no role self-service: POST /me/roles is 404', async () => {
      const user = await createUser();
      const headers = await authHeaders(user);
      for (const role of ['PROFESSIONAL', 'SUPPLIER', 'CUSTOMER']) {
        expect((await call('POST', '/roles', headers, { role })).statusCode).toBe(404);
      }
      expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).roles).toEqual(['CUSTOMER']);
      const me = await call('GET', '', headers);
      expect(me.json().onboarding.needsRoleSetup).toBe(false);
    });

    it('switches only to CUSTOMER or a held ADMIN; PROFESSIONAL / SUPPLIER are refused', async () => {
      const legacy = await createUser({ roles: ['CUSTOMER', 'PROFESSIONAL', 'SUPPLIER'] });
      const headers = await authHeaders(legacy);
      for (const role of ['PROFESSIONAL', 'SUPPLIER']) {
        const res = await call('POST', '/active-role', headers, { role });
        expect([400, 403]).toContain(res.statusCode);
      }
      expect((await call('GET', '', headers)).json().onboarding.needsRoleSetup).toBe(false);
      const notHeld = await call('POST', '/active-role', headers, { role: 'ADMIN' });
      expect(notHeld.statusCode).toBe(403);
      expect(notHeld.json().error.details.reason).toBe('ROLE_NOT_HELD');
      expect((await call('POST', '/active-role', headers, { role: 'CUSTOMER' })).json().activeRole).toBe('CUSTOMER');

      const staff = await createUser({ roles: ['ADMIN'], activeRole: 'ADMIN', adminPermissions: ['ORDERS'] });
      const staffHeaders = await authHeaders(staff);
      expect((await call('POST', '/active-role', staffHeaders, { role: 'ADMIN' })).json().activeRole).toBe('ADMIN');
      // Every account can shop: switching to CUSTOMER adds the role.
      const shop = await call('POST', '/active-role', staffHeaders, { role: 'CUSTOMER' });
      expect(shop.json()).toMatchObject({ activeRole: 'CUSTOMER', roles: ['ADMIN', 'CUSTOMER'] });
    });
  });

  describe('sessions', () => {
    it('lists active devices and signs one out', async () => {
      const user = await createUser();
      const phone = await signIn(user);
      const laptop = await signIn(user);
      const headers = { authorization: `Bearer ${laptop.tokens.accessToken}` };

      const list = await call('GET', '/sessions', headers);
      expect(list.statusCode).toBe(200);
      const body = list.json();
      expect(body).toMatchObject({ total: 2, page: 1, hasMore: false });
      expect(body.items.find((s: { id: string }) => s.id === laptop.sessionId)).toMatchObject({ current: true, platform: 'test' });
      expect(body.items.find((s: { id: string }) => s.id === phone.sessionId)).toMatchObject({ current: false });

      expect((await call('DELETE', `/sessions/${phone.sessionId}`, headers)).statusCode).toBe(204);
      expect((await call('GET', '', { authorization: `Bearer ${phone.tokens.accessToken}` })).statusCode).toBe(401);
      expect((await call('GET', '/sessions', headers)).json().total).toBe(1);

      const stranger = await createUser();
      const strangerSession = await signIn(stranger);
      expect((await call('DELETE', `/sessions/${strangerSession.sessionId}`, headers)).statusCode).toBe(404);
      expect((await call('DELETE', `/sessions/${randomUUID()}`, headers)).statusCode).toBe(404);
    });
  });

  describe('identities', () => {
    it('lists sign-in methods and refuses to remove the last verified one', async () => {
      const user = await createUser({ email: 'id@example.com', emailVerified: true, password: 'Garden2026', phoneVerified: true });
      const headers = await authHeaders(user);
      const list = (await call('GET', '/identities', headers)).json();
      expect(list.items.map((i: { provider: string }) => i.provider).sort()).toEqual(['EMAIL', 'PHONE']);
      expect(list.items.every((i: { canUnlink: boolean; verified: boolean }) => i.canUnlink && i.verified)).toBe(true);

      const removed = await call('DELETE', '/identities/email', headers);
      expect(removed.statusCode).toBe(200);
      expect(removed.json()).toMatchObject({ email: null, hasPassword: false, linkedProviders: ['PHONE'] });
      await flushBackgroundTasks();
      expect(lastDevMessageTo('email', 'id@example.com')?.subject).toContain('sign-in was removed');

      const last = await call('DELETE', '/identities/PHONE', headers);
      expect(last.statusCode).toBe(409);
      expect(last.json().error.details.reason).toBe('LAST_SIGN_IN_METHOD');
      const after = (await call('GET', '/identities', headers)).json();
      expect(after.items[0]).toMatchObject({ provider: 'PHONE', canUnlink: false });
      expect((await call('DELETE', '/identities/GOOGLE', headers)).statusCode).toBe(404);
      expect((await call('DELETE', '/identities/twitter', headers)).statusCode).toBe(400);
    });

    it('staff (ADMIN) must keep a verified mobile number; legacy professional accounts no longer must', async () => {
      const staff = await createUser({ roles: ['ADMIN', 'CUSTOMER'], adminPermissions: ['ORDERS'], email: 'staff@example.com', emailVerified: true, phoneVerified: true });
      const res = await call('DELETE', '/identities/PHONE', await authHeaders(staff));
      expect(res.statusCode).toBe(409);
      expect(res.json().error.details.reason).toBe('PHONE_REQUIRED');
      const { user: pro } = await createProfessional({ user: { email: 'pro@example.com', emailVerified: true } });
      expect((await call('DELETE', '/identities/PHONE', await authHeaders(pro))).statusCode).toBe(200);
    });
  });

  describe('email change', () => {
    it('confirms the new address with a code and alerts the old one', async () => {
      const user = await createUser({ email: 'old@example.com', emailVerified: true, password: 'Garden2026' });
      const headers = await authHeaders(user);
      const start = await call('POST', '/email/change', headers, { email: 'New@Example.com' });
      expect(start.statusCode).toBe(200);
      expect(start.json()).toMatchObject({ pendingEmail: 'new@example.com' });
      // Nothing changes before the code is confirmed.
      expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).email).toBe('old@example.com');

      const confirm = await call('POST', '/email/change/confirm', headers, { code: lastEmailCode('new@example.com') });
      expect(confirm.statusCode).toBe(200);
      expect(confirm.json()).toMatchObject({ email: 'new@example.com', emailVerified: true, hasPassword: true });
      expect(await prisma.authIdentity.count({ where: { userId: user.id, provider: 'EMAIL', providerUserId: 'new@example.com' } })).toBe(1);
      expect(await prisma.authIdentity.count({ where: { providerUserId: 'old@example.com' } })).toBe(0);
      await flushBackgroundTasks();
      expect(lastDevMessageTo('email', 'old@example.com')?.subject).toBe('The email address of your Poday Wala account was changed');
      const login = await app.inject({ method: 'POST', url: '/api/v1/auth/email/login', payload: { email: 'new@example.com', password: 'Garden2026' }, remoteAddress: uniqueIp() });
      expect(login.statusCode).toBe(200);
    });

    it('refuses addresses verified by another account but releases unproven claims', async () => {
      await createUser({ email: 'taken@example.com', emailVerified: true });
      const claimer = await createUser({ email: null, phoneVerified: true });
      const headers = await authHeaders(claimer);
      const taken = await call('POST', '/email/change', headers, { email: 'taken@example.com' });
      expect(taken.statusCode).toBe(409);
      expect(taken.json().error.details.reason).toBe('EMAIL_IN_USE');

      const squatter = await createUser({ email: 'mine@example.com', emailVerified: false, phoneVerified: true });
      expect((await call('POST', '/email/change', headers, { email: 'mine@example.com' })).statusCode).toBe(200);
      const confirm = await call('POST', '/email/change/confirm', headers, { code: lastEmailCode('mine@example.com') });
      expect(confirm.statusCode).toBe(200);
      expect(confirm.json().email).toBe('mine@example.com');
      expect((await prisma.user.findUniqueOrThrow({ where: { id: squatter.id } })).email).toBeNull();
      await flushBackgroundTasks();
      expect(await prisma.notification.count({ where: { userId: squatter.id, type: 'ACCOUNT_EMAIL_REMOVED' } })).toBe(1);
    });
  });

  describe('account deletion', () => {
    it('requires typing DELETE and is blocked while something is in progress', async () => {
      const user = await createUser({ phoneVerified: true });
      const headers = await authHeaders(user);
      expect((await call('DELETE', '', headers, { confirm: 'delete' })).statusCode).toBe(400);

      const city = await getCity();
      await prisma.project.create({ data: { ref: 'PW-PRJ-TEST01', customerId: user.id, title: 'Front lawn', cityId: city.id, status: 'SUBMITTED' } });
      await prisma.payment.create({
        data: { ref: 'PW-PAY-TEST01', payerUserId: user.id, purpose: 'ORDER', referenceId: randomUUID(), amount: 1500, method: 'JAZZCASH', provider: 'jazzcash', status: 'PENDING' },
      });
      const blocked = await call('DELETE', '', headers, { confirm: 'DELETE' });
      expect(blocked.statusCode).toBe(409);
      const codes = blocked.json().error.details.blockers.map((b: { code: string }) => b.code);
      expect(codes).toEqual(expect.arrayContaining(['OPEN_PROJECTS', 'PAYMENTS_IN_PROGRESS']));
      expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).status).toBe('ACTIVE');

      const admin = await createUser({ roles: ['ADMIN', 'CUSTOMER'], adminPermissions: ['SUPER_ADMIN'] });
      const adminRes = await call('DELETE', '', await authHeaders(admin), { confirm: 'DELETE' });
      expect(adminRes.json().error.details.blockers[0].code).toBe('ADMIN_ACCOUNT');
    });

    it('anonymises the account, removes identities and sessions and hides profiles', async () => {
      const { user, supplier } = await createSupplier({ user: { email: 'seller@example.com', emailVerified: true, password: 'Garden2026' } });
      const product = await createProduct({ supplierId: supplier.id });
      const avatar = await saveUpload({ ownerUserId: user.id, kind: 'AVATAR', buffer: await makeJpeg() });
      await prisma.user.update({ where: { id: user.id }, data: { avatarMediaId: avatar.id } });
      await prisma.pushToken.create({ data: { userId: user.id, token: `ExponentPushToken[${randomUUID()}]`, platform: 'android' } });
      const session = await signIn(user);
      const headers = { authorization: `Bearer ${session.tokens.accessToken}` };

      const res = await call('DELETE', '', headers, { confirm: 'DELETE', reason: 'Moving abroad' });
      expect(res.statusCode).toBe(204);

      const deleted = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
      expect(deleted).toMatchObject({ status: 'DELETED', name: 'Deleted user', email: null, phone: null, passwordHash: null, avatarMediaId: null });
      expect(deleted.deletedAt).not.toBeNull();
      expect(await prisma.authIdentity.count({ where: { userId: user.id } })).toBe(0);
      expect(await prisma.session.count({ where: { userId: user.id } })).toBe(0);
      expect(await prisma.pushToken.count({ where: { userId: user.id } })).toBe(0);
      expect((await prisma.supplierProfile.findUniqueOrThrow({ where: { id: supplier.id } })).businessName).toBe('Deleted store');
      expect((await prisma.product.findUniqueOrThrow({ where: { id: product.id } })).status).toBe('ARCHIVED');
      expect(await prisma.mediaAsset.findUnique({ where: { id: avatar.id } })).toBeNull();
      expect(await prisma.auditLog.count({ where: { action: 'account.delete', entityId: user.id } })).toBe(1);

      expect((await call('GET', '', headers)).statusCode).toBe(401);
      const login = await app.inject({ method: 'POST', url: '/api/v1/auth/email/login', payload: { email: 'seller@example.com', password: 'Garden2026' }, remoteAddress: uniqueIp() });
      expect(login.statusCode).toBe(401);
      await flushBackgroundTasks();
      expect(getDevOutbox().some((m) => m.to === 'seller@example.com' && m.subject === 'Your Poday Wala account was deleted')).toBe(true);

      // The phone and email can be used for a brand-new account.
      const again = await createUser({ email: 'seller@example.com', phone: user.phone, phoneVerified: true });
      expect(again.id).not.toBe(user.id);
    });
  });
});
