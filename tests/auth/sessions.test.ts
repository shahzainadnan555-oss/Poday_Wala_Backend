import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma } from '../../src/lib/db';
import { runAuthCleanup } from '../../src/modules/auth/jobs';
import { signIn } from '../helpers/auth';
import { resetDb } from '../helpers/db';
import { createUser } from '../helpers/factories';
import { buildAuthTestApp, uniqueIp } from './helpers';

describe('sessions: refresh, logout, logout-all', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildAuthTestApp();
  });
  beforeEach(async () => {
    await resetDb();
  });
  afterAll(async () => {
    await app.close();
  });

  const post = (url: string, payload: unknown, headers: Record<string, string> = {}) =>
    app.inject({ method: 'POST', url: `/api/v1/auth${url}`, payload: payload as object, headers, remoteAddress: uniqueIp() });
  const me = (accessToken: string) => app.inject({ method: 'GET', url: '/api/v1/me', headers: { authorization: `Bearer ${accessToken}` } });

  it('rotates the refresh token and returns a full AuthResult', async () => {
    const user = await createUser({ phoneVerified: true });
    const first = await signIn(user);
    const res = await post('/refresh', { refreshToken: first.tokens.refreshToken });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({ isNewUser: false, user: { id: user.id } });
    expect(body.tokens.refreshToken).not.toBe(first.tokens.refreshToken);
    expect((await me(body.tokens.accessToken)).statusCode).toBe(200);
  });

  it('detects reuse of a rotated refresh token and revokes the whole device family', async () => {
    const user = await createUser();
    const first = await signIn(user);
    const rotated = (await post('/refresh', { refreshToken: first.tokens.refreshToken })).json();
    const reuse = await post('/refresh', { refreshToken: first.tokens.refreshToken });
    expect(reuse.statusCode).toBe(401);
    expect(reuse.json().error.details.reason).toBe('REFRESH_TOKEN_REUSED');
    const latest = await post('/refresh', { refreshToken: rotated.tokens.refreshToken });
    expect(latest.statusCode).toBe(401);
    expect((await me(rotated.tokens.accessToken)).statusCode).toBe(401);
  });

  it('rejects unknown and malformed refresh tokens', async () => {
    expect((await post('/refresh', { refreshToken: 'x'.repeat(43) })).json().error.details.reason).toBe('INVALID_REFRESH_TOKEN');
    expect((await post('/refresh', {})).statusCode).toBe(400);
  });

  it('logout revokes the current device (bearer token, refresh token, or both) and is idempotent', async () => {
    const user = await createUser();
    const a = await signIn(user);
    const b = await signIn(user);

    const res = await post('/logout', { refreshToken: a.tokens.refreshToken }, { authorization: `Bearer ${a.tokens.accessToken}` });
    expect(res.statusCode).toBe(204);
    expect((await me(a.tokens.accessToken)).statusCode).toBe(401);
    expect((await post('/refresh', { refreshToken: a.tokens.refreshToken })).statusCode).toBe(401);
    expect((await me(b.tokens.accessToken)).statusCode).toBe(200);

    // Works with only the refresh token (expired access token) and again (idempotent).
    expect((await post('/logout', { refreshToken: b.tokens.refreshToken }, { authorization: 'Bearer not-a-valid-token' })).statusCode).toBe(204);
    expect((await me(b.tokens.accessToken)).statusCode).toBe(401);
    expect((await post('/logout', { refreshToken: b.tokens.refreshToken })).statusCode).toBe(204);
  });

  it('logout-all signs out every device (or keeps the current one when asked)', async () => {
    const user = await createUser();
    const a = await signIn(user);
    const b = await signIn(user);
    const c = await signIn(user);

    const keep = await post('/logout-all', { keepCurrent: true }, { authorization: `Bearer ${a.tokens.accessToken}` });
    expect(keep.statusCode).toBe(200);
    expect(keep.json().revokedSessions).toBe(2);
    expect((await me(a.tokens.accessToken)).statusCode).toBe(200);
    expect((await me(b.tokens.accessToken)).statusCode).toBe(401);
    expect((await me(c.tokens.accessToken)).statusCode).toBe(401);

    const all = await post('/logout-all', {}, { authorization: `Bearer ${a.tokens.accessToken}` });
    expect(all.statusCode).toBe(200);
    expect((await me(a.tokens.accessToken)).statusCode).toBe(401);
    expect(await prisma.auditLog.count({ where: { action: 'auth.logout_all', entityId: user.id } })).toBe(2);
    expect((await post('/logout-all', {})).statusCode).toBe(401);
  });

  it('exposes the available sign-in methods', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/auth/providers' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      phone: { enabled: true, testMode: true, codeLength: 6, expirySeconds: 300, resendCooldownSeconds: 60 },
      email: { enabled: true, testMode: true },
      apple: { enabled: true, platforms: ['ios'] },
      passwordPolicy: { minLength: 8 },
    });
    expect(typeof res.json().google.enabled).toBe('boolean');
  });

  it('the clean-up job expires stale codes and removes long-expired sessions', async () => {
    const user = await createUser();
    const old = await signIn(user);
    await prisma.session.update({ where: { id: old.sessionId }, data: { expiresAt: new Date(Date.now() - 8 * 24 * 3600 * 1000) } });
    await prisma.otpRequest.create({
      data: { phone: '+923001234567', purpose: 'LOGIN', codeHash: 'x', expiresAt: new Date(Date.now() - 1000), status: 'PENDING' },
    });
    const summary = await runAuthCleanup();
    expect(summary.sessions).toBe(1);
    expect(summary.expiredOtps).toBe(1);
    expect(await prisma.otpRequest.count({ where: { status: 'EXPIRED' } })).toBe(1);
  });
});
