import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { optionalAuth, requireAdmin, requireAuth, requireRoles, requireVerifiedPhone } from '../../src/lib/auth/guards';
import { revokeSession, signAccessToken } from '../../src/lib/auth/tokens';
import { prisma } from '../../src/lib/db';
import { authHeaders, buildTestApp, createUser, resetDb, signIn } from '../helpers';

describe('auth guards', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    await resetDb();
    app = await buildTestApp((instance) => {
      instance.get('/__test/auth', { preHandler: requireAuth }, async (req) => ({ user: req.user }));
      instance.get('/__test/optional', { preHandler: optionalAuth }, async (req) => ({ user: req.user }));
      instance.get('/__test/supplier', { preHandler: requireRoles('SUPPLIER') }, async () => ({ ok: true }));
      instance.get('/__test/admin', { preHandler: requireAdmin() }, async () => ({ ok: true }));
      instance.get('/__test/admin-finance', { preHandler: requireAdmin('FINANCE') }, async () => ({ ok: true }));
      instance.post('/__test/checkout', { preHandler: [requireAuth, requireVerifiedPhone] }, async () => ({ ok: true }));
    });
  });

  afterAll(async () => {
    await app.close();
  });

  const get = (url: string, headers: Record<string, string> = {}) => app.inject({ method: 'GET', url, headers });

  describe('requireAuth', () => {
    it('rejects requests without a token (401)', async () => {
      const res = await get('/__test/auth');
      expect(res.statusCode).toBe(401);
      expect(res.json().error).toMatchObject({ code: 'UNAUTHORIZED', details: { reason: 'MISSING_TOKEN' } });
    });

    it('rejects malformed and forged tokens (401)', async () => {
      expect((await get('/__test/auth', { authorization: 'Token abc' })).statusCode).toBe(401);
      const forged = await get('/__test/auth', {
        authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4Iiwic2lkIjoieSIsInJvbGVzIjpbXSwidHlwIjoiYWNjZXNzIn0.c2lnbmF0dXJl',
      });
      expect(forged.statusCode).toBe(401);
      expect(forged.json().error.details.reason).toBe('INVALID_TOKEN');
    });

    it('rejects expired access tokens (401 TOKEN_EXPIRED)', async () => {
      const user = await createUser();
      const session = await signIn(user);
      const { token } = await signAccessToken({ userId: user.id, sessionId: session.sessionId, roles: user.roles }, new Date(Date.now() - 60 * 60 * 1000));
      const res = await get('/__test/auth', { authorization: `Bearer ${token}` });
      expect(res.statusCode).toBe(401);
      expect(res.json().error.details.reason).toBe('TOKEN_EXPIRED');
    });

    it('attaches req.user built from the database', async () => {
      const user = await createUser({ roles: ['CUSTOMER', 'SUPPLIER'], phoneVerified: true });
      const res = await get('/__test/auth', await authHeaders(user));
      expect(res.statusCode).toBe(200);
      expect(res.json().user).toMatchObject({
        id: user.id,
        roles: ['CUSTOMER', 'SUPPLIER'],
        activeRole: 'CUSTOMER',
        adminPermissions: [],
        phoneVerified: true,
        emailVerified: true,
        sessionId: expect.any(String),
      });
    });

    it('rejects tokens of a revoked session (401)', async () => {
      const user = await createUser();
      const session = await signIn(user);
      await revokeSession(session.sessionId, 'TEST');
      const res = await get('/__test/auth', { authorization: `Bearer ${session.tokens.accessToken}` });
      expect(res.statusCode).toBe(401);
      expect(res.json().error.details.reason).toBe('SESSION_REVOKED');
    });

    it('rejects suspended (403) and deleted (401) users even with a valid token', async () => {
      const suspended = await createUser();
      const suspendedHeaders = await authHeaders(suspended);
      await prisma.user.update({ where: { id: suspended.id }, data: { status: 'SUSPENDED', suspendedReason: 'test' } });
      const res = await get('/__test/auth', suspendedHeaders);
      expect(res.statusCode).toBe(403);
      expect(res.json().error).toMatchObject({ code: 'FORBIDDEN', details: { reason: 'ACCOUNT_SUSPENDED' } });

      const deleted = await createUser();
      const deletedHeaders = await authHeaders(deleted);
      await prisma.user.update({ where: { id: deleted.id }, data: { status: 'DELETED', deletedAt: new Date() } });
      expect((await get('/__test/auth', deletedHeaders)).statusCode).toBe(401);
    });
  });

  describe('requireRoles', () => {
    it('allows users holding the role and forbids others (403)', async () => {
      const customer = await createUser();
      const supplier = await createUser({ roles: ['SUPPLIER', 'CUSTOMER'] });
      expect((await get('/__test/supplier', await authHeaders(customer))).statusCode).toBe(403);
      expect((await get('/__test/supplier', await authHeaders(supplier))).statusCode).toBe(200);
    });

    it('re-reads roles from the database on every request', async () => {
      const supplier = await createUser({ roles: ['SUPPLIER', 'CUSTOMER'] });
      const headers = await authHeaders(supplier);
      expect((await get('/__test/supplier', headers)).statusCode).toBe(200);
      await prisma.user.update({ where: { id: supplier.id }, data: { roles: ['CUSTOMER'] } });
      expect((await get('/__test/supplier', headers)).statusCode).toBe(403);
    });

    it('requires authentication on its own (401 without a token)', async () => {
      expect((await get('/__test/supplier')).statusCode).toBe(401);
    });
  });

  describe('requireAdmin', () => {
    it('forbids non-admins', async () => {
      const customer = await createUser({ adminPermissions: ['SUPER_ADMIN'] });
      expect((await get('/__test/admin', await authHeaders(customer))).statusCode).toBe(403);
    });

    it('checks the specific permission; SUPER_ADMIN passes everything', async () => {
      const support = await createUser({ roles: ['ADMIN'], adminPermissions: ['SUPPORT'] });
      const finance = await createUser({ roles: ['ADMIN'], adminPermissions: ['FINANCE'] });
      const superAdmin = await createUser({ roles: ['ADMIN'], adminPermissions: ['SUPER_ADMIN'] });
      expect((await get('/__test/admin', await authHeaders(support))).statusCode).toBe(200);
      const denied = await get('/__test/admin-finance', await authHeaders(support));
      expect(denied.statusCode).toBe(403);
      expect(denied.json().error.details).toEqual({ requiredPermission: 'FINANCE' });
      expect((await get('/__test/admin-finance', await authHeaders(finance))).statusCode).toBe(200);
      expect((await get('/__test/admin-finance', await authHeaders(superAdmin))).statusCode).toBe(200);
    });
  });

  describe('requireVerifiedPhone', () => {
    it('answers 403 PHONE_VERIFICATION_REQUIRED for users without a verified phone', async () => {
      const unverified = await createUser({ phoneVerified: false });
      const res = await app.inject({ method: 'POST', url: '/__test/checkout', headers: await authHeaders(unverified) });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('PHONE_VERIFICATION_REQUIRED');
    });

    it('lets verified users through', async () => {
      const verified = await createUser({ phoneVerified: true });
      const res = await app.inject({ method: 'POST', url: '/__test/checkout', headers: await authHeaders(verified) });
      expect(res.statusCode).toBe(200);
    });
  });

  describe('optionalAuth', () => {
    it('passes anonymous requests with user null', async () => {
      const res = await get('/__test/optional');
      expect(res.statusCode).toBe(200);
      expect(res.json().user).toBeNull();
    });

    it('attaches the user when a valid token is sent', async () => {
      const user = await createUser();
      const res = await get('/__test/optional', await authHeaders(user));
      expect(res.json().user.id).toBe(user.id);
    });

    it('still rejects an invalid token so the app can refresh it (401)', async () => {
      expect((await get('/__test/optional', { authorization: 'Bearer not-a-jwt' })).statusCode).toBe(401);
    });
  });
});
