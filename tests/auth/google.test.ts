import type { FastifyInstance } from 'fastify';
import { OAuth2Client } from 'google-auth-library';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { prisma } from '../../src/lib/db';
import { getDevOutbox } from '../../src/modules/messaging/outbox';
import { authHeaders, signIn } from '../helpers/auth';
import { resetDb } from '../helpers/db';
import { createUser } from '../helpers/factories';
import { buildAuthTestApp, clearDevOutbox, createGoogleSigner, flushBackgroundTasks, GOOGLE_IOS_CLIENT_ID, GOOGLE_WEB_CLIENT_ID, uniqueIp } from './helpers';

describe('Google sign-in', () => {
  let app: FastifyInstance;
  let google: Awaited<ReturnType<typeof createGoogleSigner>>;
  const savedEnv = { web: process.env.GOOGLE_WEB_CLIENT_ID, ios: process.env.GOOGLE_IOS_CLIENT_ID };

  beforeAll(async () => {
    process.env.GOOGLE_WEB_CLIENT_ID = GOOGLE_WEB_CLIENT_ID;
    process.env.GOOGLE_IOS_CLIENT_ID = GOOGLE_IOS_CLIENT_ID;
    app = await buildAuthTestApp();
    google = await createGoogleSigner();
  });
  beforeEach(async () => {
    await resetDb();
    clearDevOutbox();
    google.stub();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    await app.close();
    if (savedEnv.web === undefined) delete process.env.GOOGLE_WEB_CLIENT_ID;
    else process.env.GOOGLE_WEB_CLIENT_ID = savedEnv.web;
    if (savedEnv.ios === undefined) delete process.env.GOOGLE_IOS_CLIENT_ID;
    else process.env.GOOGLE_IOS_CLIENT_ID = savedEnv.ios;
  });

  const signInWithGoogle = (idToken: string) =>
    app.inject({ method: 'POST', url: '/api/v1/auth/google', payload: { idToken }, remoteAddress: uniqueIp() });

  it('creates a new verified account from a valid token (library verification with a real RSA signature)', async () => {
    const res = await signInWithGoogle(await google.sign({}));
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.isNewUser).toBe(true);
    expect(body.user).toMatchObject({ email: 'ali.test@gmail.com', emailVerified: true, name: 'Ali Test', hasPassword: false, linkedProviders: ['EMAIL', 'GOOGLE'] });
    const identity = await prisma.authIdentity.findFirstOrThrow({ where: { provider: 'GOOGLE' } });
    expect(identity.providerUserId).toBe('100000000000000000001');

    // Second sign-in finds the same account through the identity.
    const again = await signInWithGoogle(await google.sign({ email: 'Ali.Test@gmail.com' }));
    expect(again.json()).toMatchObject({ isNewUser: false, user: { id: body.user.id } });
    await flushBackgroundTasks();
    expect(getDevOutbox().some((m) => m.subject === 'Welcome to Poday Wala')).toBe(true);
  });

  it('accepts the iOS client id as audience but rejects other audiences, expired tokens and foreign signatures', async () => {
    expect((await signInWithGoogle(await google.sign({ aud: GOOGLE_IOS_CLIENT_ID }))).statusCode).toBe(200);

    const wrongAud = await signInWithGoogle(await google.sign({ aud: '999999999999-someoneelse000000000000000000.apps.googleusercontent.com' }));
    expect(wrongAud.statusCode).toBe(401);
    expect(wrongAud.json().error.details.reason).toBe('GOOGLE_TOKEN_INVALID');

    const now = Math.floor(Date.now() / 1000);
    const expired = await signInWithGoogle(await google.sign({ iat: now - 7200, exp: now - 3600 }));
    expect(expired.statusCode).toBe(401);
    expect(expired.body).not.toContain('ali.test@gmail.com');

    const wrongIssuer = await signInWithGoogle(await google.sign({ iss: 'googleapis.com' }));
    expect(wrongIssuer.statusCode).toBe(401);

    const other = await createGoogleSigner();
    const forged = await signInWithGoogle(await other.sign({}));
    expect(forged.statusCode).toBe(401);
  });

  it('requires email_verified', async () => {
    const res = await signInWithGoogle(await google.sign({ email_verified: false }));
    expect(res.statusCode).toBe(401);
    expect(res.json().error.details.reason).toBe('GOOGLE_EMAIL_NOT_VERIFIED');
    expect(await prisma.user.count()).toBe(0);
  });

  it('links to an existing account with the same verified email', async () => {
    const user = await createUser({ email: 'ali.test@gmail.com', emailVerified: true, password: 'Garden2026' });
    const session = await signIn(user);
    const res = await signInWithGoogle(await google.sign({}));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ isNewUser: false, user: { id: user.id, hasPassword: true, linkedProviders: ['EMAIL', 'GOOGLE'] } });
    // Verified account: the existing password and sessions stay valid.
    const me = await app.inject({ method: 'GET', url: '/api/v1/me', headers: { authorization: `Bearer ${session.tokens.accessToken}` } });
    expect(me.statusCode).toBe(200);
    expect(await prisma.auditLog.count({ where: { action: 'auth.identity.link', entityId: user.id } })).toBe(1);
    await flushBackgroundTasks();
    expect(getDevOutbox().some((m) => m.to === 'ali.test@gmail.com' && Boolean(m.subject?.includes('Google sign-in was added')))).toBe(true);
  });

  it('pre-hijack protection: unverified email account → link, verify, invalidate password, revoke sessions', async () => {
    const attacker = await createUser({ email: 'ali.test@gmail.com', emailVerified: false, password: 'Attacker123' });
    const attackerSession = await signIn(attacker);

    const res = await signInWithGoogle(await google.sign({}));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ isNewUser: false, user: { id: attacker.id, emailVerified: true, hasPassword: false } });

    const user = await prisma.user.findUniqueOrThrow({ where: { id: attacker.id } });
    expect(user.passwordInvalidatedAt).not.toBeNull();
    const stale = await app.inject({ method: 'GET', url: '/api/v1/me', headers: { authorization: `Bearer ${attackerSession.tokens.accessToken}` } });
    expect(stale.statusCode).toBe(401);
    const login = await app.inject({ method: 'POST', url: '/api/v1/auth/email/login', payload: { email: 'ali.test@gmail.com', password: 'Attacker123' }, remoteAddress: uniqueIp() });
    expect(login.statusCode).toBe(403);
    expect(login.json().error.details.reason).toBe('PASSWORD_RESET_REQUIRED');
    expect(await prisma.auditLog.count({ where: { action: 'auth.prehijack_protection', entityId: attacker.id } })).toBe(1);
    // The new session issued to the Google user works.
    const fresh = await app.inject({ method: 'GET', url: '/api/v1/me', headers: { authorization: `Bearer ${res.json().tokens.accessToken}` } });
    expect(fresh.statusCode).toBe(200);
  });

  it('never hands an account with another verified sign-in method to an email proof', async () => {
    await createUser({ email: 'ali.test@gmail.com', emailVerified: false, password: 'Garden2026', phoneVerified: true });
    const res = await signInWithGoogle(await google.sign({}));
    expect(res.statusCode).toBe(409);
    expect(res.json().error.details.reason).toBe('ACCOUNT_EXISTS_SIGN_IN_REQUIRED');
    expect(await prisma.authIdentity.count({ where: { provider: 'GOOGLE' } })).toBe(0);
  });

  it('does not auto-link when Google is not authoritative for the email', async () => {
    await createUser({ email: 'owner@yahoo.com', emailVerified: true });
    const res = await signInWithGoogle(await google.sign({ email: 'owner@yahoo.com' }));
    expect(res.statusCode).toBe(409);
    expect(res.json().error.details.reason).toBe('GOOGLE_LINK_REQUIRES_SIGN_IN');

    // Workspace accounts (hd) are authoritative.
    await createUser({ email: 'staff@company.pk', emailVerified: true });
    const workspace = await signInWithGoogle(await google.sign({ sub: '100000000000000000099', email: 'staff@company.pk', hd: 'company.pk' }));
    expect(workspace.statusCode).toBe(200);
    expect(workspace.json().isNewUser).toBe(false);
  });

  it('new accounts with a non-authoritative email keep it unverified', async () => {
    const res = await signInWithGoogle(await google.sign({ email: 'someone@hotmail.com' }));
    expect(res.statusCode).toBe(200);
    expect(res.json().user).toMatchObject({ email: 'someone@hotmail.com', emailVerified: false, linkedProviders: ['EMAIL', 'GOOGLE'] });
  });

  it('suspended accounts cannot sign in with Google', async () => {
    const res1 = await signInWithGoogle(await google.sign({}));
    await prisma.user.update({ where: { id: res1.json().user.id }, data: { status: 'SUSPENDED' } });
    const res2 = await signInWithGoogle(await google.sign({}));
    expect(res2.statusCode).toBe(403);
    expect(res2.json().error.details.reason).toBe('ACCOUNT_SUSPENDED');
  });

  it('answers 502 when Google certificates cannot be fetched and 503 when Google is not configured', async () => {
    vi.restoreAllMocks();
    vi.spyOn(OAuth2Client.prototype, 'getFederatedSignonCertsAsync').mockRejectedValue(new Error('network down'));
    const unreachable = await signInWithGoogle(await google.sign({}));
    expect(unreachable.statusCode).toBe(502);
    expect(unreachable.json().error.details.reason).toBe('GOOGLE_CERTS_UNAVAILABLE');

    const web = process.env.GOOGLE_WEB_CLIENT_ID;
    delete process.env.GOOGLE_WEB_CLIENT_ID;
    try {
      const unconfigured = await signInWithGoogle(await google.sign({}));
      expect(unconfigured.statusCode).toBe(503);
      expect(unconfigured.json().error.code).toBe('PROVIDER_NOT_CONFIGURED');
    } finally {
      process.env.GOOGLE_WEB_CLIENT_ID = web;
    }
  });

  it('links Google from Account → Security and refuses a Google account linked elsewhere', async () => {
    const user = await createUser({ email: 'me@example.com', phoneVerified: true });
    const headers = await authHeaders(user);
    const link = await app.inject({ method: 'POST', url: '/api/v1/me/identities/google', headers, payload: { idToken: await google.sign({}) }, remoteAddress: uniqueIp() });
    expect(link.statusCode).toBe(200);
    expect(link.json().linkedProviders).toContain('GOOGLE');
    // Idempotent for the same account.
    const again = await app.inject({ method: 'POST', url: '/api/v1/me/identities/google', headers, payload: { idToken: await google.sign({}) }, remoteAddress: uniqueIp() });
    expect(again.statusCode).toBe(200);

    const other = await createUser({ phoneVerified: true });
    const conflict = await app.inject({
      method: 'POST',
      url: '/api/v1/me/identities/google',
      headers: await authHeaders(other),
      payload: { idToken: await google.sign({}) },
      remoteAddress: uniqueIp(),
    });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().error.details.reason).toBe('GOOGLE_ALREADY_LINKED');

    // A rejected token on the link route is a 400 (not 401, which would look like an expired session).
    const bad = await app.inject({
      method: 'POST',
      url: '/api/v1/me/identities/google',
      headers: await authHeaders(other),
      payload: { idToken: await google.sign({ aud: '999999999999-x00000000000000000000000000000.apps.googleusercontent.com' }) },
      remoteAddress: uniqueIp(),
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.details.reason).toBe('GOOGLE_TOKEN_INVALID');
  });
});
