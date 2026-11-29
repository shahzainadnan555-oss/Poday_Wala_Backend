/**
 * Account → linked Google / Apple accounts (GET /api/v1/me/identities): the provider's account name is kept on
 * the identity and only ever shown to its owner.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { prisma } from '../../src/lib/db';
import { createGoogleSigner, GOOGLE_IOS_CLIENT_ID, GOOGLE_WEB_CLIENT_ID, uniqueIp } from '../auth/helpers';
import { authHeaders, buildTestApp, createUser, resetDb } from '../helpers';

type Identity = { provider: string; email: string | null; displayName: string | null; label: string };

describe('linked accounts (GET /api/v1/me/identities)', () => {
  let app: FastifyInstance;
  let google: Awaited<ReturnType<typeof createGoogleSigner>>;
  const savedEnv = { web: process.env.GOOGLE_WEB_CLIENT_ID, ios: process.env.GOOGLE_IOS_CLIENT_ID };

  beforeAll(async () => {
    process.env.GOOGLE_WEB_CLIENT_ID = GOOGLE_WEB_CLIENT_ID;
    process.env.GOOGLE_IOS_CLIENT_ID = GOOGLE_IOS_CLIENT_ID;
    app = await buildTestApp();
    google = await createGoogleSigner();
  });
  beforeEach(async () => {
    await resetDb();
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

  const signInWithGoogle = async (claims: Record<string, unknown> = {}) =>
    app.inject({ method: 'POST', url: '/api/v1/auth/google', payload: { idToken: await google.sign(claims) }, remoteAddress: uniqueIp() });

  async function identitiesOf(accessToken: string): Promise<Identity[]> {
    const response = await app.inject({ method: 'GET', url: '/api/v1/me/identities', headers: { authorization: `Bearer ${accessToken}` } });
    expect(response.statusCode, response.body).toBe(200);
    return response.json().items;
  }

  it('shows the Google account name and email after a Google sign-in and keeps them up to date', async () => {
    const first = await signInWithGoogle();
    expect(first.statusCode, first.body).toBe(200);
    let googleIdentity = (await identitiesOf(first.json().tokens.accessToken)).find((item) => item.provider === 'GOOGLE');
    expect(googleIdentity).toMatchObject({ provider: 'GOOGLE', email: 'ali.test@gmail.com', displayName: 'Ali Test', label: 'Google · ali.test@gmail.com' });

    // The name changed on Google's side → refreshed on the next sign-in; a token without a name keeps it.
    const second = await signInWithGoogle({ name: 'Ali Raza Test' });
    googleIdentity = (await identitiesOf(second.json().tokens.accessToken)).find((item) => item.provider === 'GOOGLE');
    expect(googleIdentity?.displayName).toBe('Ali Raza Test');
    const third = await signInWithGoogle({ name: undefined, given_name: undefined, family_name: undefined });
    googleIdentity = (await identitiesOf(third.json().tokens.accessToken)).find((item) => item.provider === 'GOOGLE');
    expect(googleIdentity?.displayName).toBe('Ali Raza Test');
  });

  it('stores the name when Google is linked from Account → Security, and never shows it for other methods', async () => {
    const user = await createUser({ email: 'sara@example.com', phoneVerified: true });
    const link = await app.inject({
      method: 'POST',
      url: '/api/v1/me/identities/google',
      headers: await authHeaders(user),
      payload: { idToken: await google.sign({ sub: '100000000000000000777', email: 'sara.k@gmail.com', name: 'Sara Khan' }) },
      remoteAddress: uniqueIp(),
    });
    expect(link.statusCode, link.body).toBe(200);
    expect(link.json().linkedProviders).toContain('GOOGLE');
    const response = await app.inject({ method: 'GET', url: '/api/v1/me/identities', headers: await authHeaders(user) });
    const items: Identity[] = response.json().items;
    expect(items.find((item) => item.provider === 'GOOGLE')).toMatchObject({ email: 'sara.k@gmail.com', displayName: 'Sara Khan' });
    for (const item of items.filter((i) => i.provider === 'PHONE' || i.provider === 'EMAIL')) expect(item.displayName).toBeNull();
  });

  it('only ever lists the caller’s own linked accounts and requires a session', async () => {
    const owner = await signInWithGoogle();
    const other = await createUser({ phoneVerified: true });
    const response = await app.inject({ method: 'GET', url: '/api/v1/me/identities', headers: await authHeaders(other) });
    const items: Identity[] = response.json().items;
    expect(items.some((item) => item.provider === 'GOOGLE' || item.email === 'ali.test@gmail.com')).toBe(false);
    expect(owner.statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/v1/me/identities' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/v1/me/identities', headers: { authorization: 'Bearer not-a-token' } })).statusCode).toBe(401);
    expect(await prisma.authIdentity.count({ where: { provider: 'GOOGLE', displayName: 'Ali Test' } })).toBe(1);
  });
});
