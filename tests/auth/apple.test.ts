import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { sha256 } from '../../src/lib/crypto';
import { prisma } from '../../src/lib/db';
import { resetAppleKeyCache } from '../../src/modules/auth/apple';
import { authHeaders } from '../helpers/auth';
import { resetDb } from '../helpers/db';
import { createUser } from '../helpers/factories';
import { buildAuthTestApp, clearDevOutbox, createAppleSigner, uniqueIp } from './helpers';

describe('Sign in with Apple', () => {
  let app: FastifyInstance;
  let apple: Awaited<ReturnType<typeof createAppleSigner>>;

  beforeAll(async () => {
    app = await buildAuthTestApp();
    apple = await createAppleSigner();
  });
  beforeEach(async () => {
    await resetDb();
    clearDevOutbox();
    resetAppleKeyCache();
    apple.stubFetch();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    await app.close();
  });

  const signInWithApple = (payload: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: '/api/v1/auth/apple', payload, remoteAddress: uniqueIp() });

  it('creates an account from a valid token with a private-relay email and the first-time name', async () => {
    const res = await signInWithApple({ identityToken: await apple.sign({}), fullName: { givenName: 'Hina', familyName: 'Raza' } });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.isNewUser).toBe(true);
    expect(body.user).toMatchObject({ name: 'Hina Raza', email: 'xyz123@privaterelay.appleid.com', emailVerified: true, linkedProviders: ['EMAIL', 'APPLE'] });
    // Later sign-ins: Apple sends no name; the identity (sub) finds the account.
    const again = await signInWithApple({ identityToken: await apple.sign({ email: undefined, email_verified: undefined, is_private_email: undefined }) });
    expect(again.json()).toMatchObject({ isNewUser: false, user: { id: body.user.id, name: 'Hina Raza' } });
    // Keys are fetched once and cached.
    expect(vi.mocked(globalThis.fetch).mock.calls.filter(([url]) => String(url).includes('appleid.apple.com')).length).toBe(1);
  });

  it('rejects wrong audience, wrong issuer, expired and foreign-signed tokens', async () => {
    const wrongAud = await signInWithApple({ identityToken: await apple.sign({ aud: 'com.someone.else' }) });
    expect(wrongAud.statusCode).toBe(401);
    expect(wrongAud.json().error.details.reason).toBe('APPLE_TOKEN_INVALID');

    const wrongIss = await signInWithApple({ identityToken: await apple.sign({ iss: 'https://evil.example' }) });
    expect(wrongIss.statusCode).toBe(401);

    const now = Math.floor(Date.now() / 1000);
    const expired = await signInWithApple({ identityToken: await apple.sign({ iat: now - 3600, exp: now - 600 }) });
    expect(expired.statusCode).toBe(401);

    const other = await createAppleSigner();
    const forged = await signInWithApple({ identityToken: await other.sign({}, { kid: 'test-apple-kid' }) });
    expect(forged.statusCode).toBe(401);
    expect(await prisma.user.count()).toBe(0);
  });

  it('checks the nonce when one was used', async () => {
    const nonce = 'raw-nonce-1234567890';
    const token = await apple.sign({ nonce: sha256(nonce) });
    expect((await signInWithApple({ identityToken: token, nonce: 'another-nonce-123' })).json().error.details.reason).toBe('APPLE_NONCE_MISMATCH');
    expect((await signInWithApple({ identityToken: token })).json().error.details.reason).toBe('APPLE_NONCE_REQUIRED');
    expect((await signInWithApple({ identityToken: token, nonce })).statusCode).toBe(200);
  });

  it('links to an existing account only when Apple is authoritative for the email', async () => {
    const icloud = await createUser({ email: 'hina@icloud.com', emailVerified: true });
    const linked = await signInWithApple({ identityToken: await apple.sign({ email: 'hina@icloud.com', is_private_email: 'false' }) });
    expect(linked.statusCode).toBe(200);
    expect(linked.json()).toMatchObject({ isNewUser: false, user: { id: icloud.id, linkedProviders: ['EMAIL', 'APPLE'] } });

    await createUser({ email: 'hina@gmail.com', emailVerified: true });
    const conflict = await signInWithApple({ identityToken: await apple.sign({ sub: '001234.other.0001', email: 'hina@gmail.com', is_private_email: false, email_verified: true }) });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().error.details.reason).toBe('APPLE_LINK_REQUIRES_SIGN_IN');
  });

  it('pre-hijack protection also applies to Apple (relay address of an unverified account)', async () => {
    const attacker = await createUser({ email: 'xyz123@privaterelay.appleid.com', emailVerified: false, password: 'Attacker123' });
    const res = await signInWithApple({ identityToken: await apple.sign({}) });
    expect(res.statusCode).toBe(200);
    expect(res.json().user).toMatchObject({ id: attacker.id, emailVerified: true, hasPassword: false });
    expect((await prisma.user.findUniqueOrThrow({ where: { id: attacker.id } })).passwordInvalidatedAt).not.toBeNull();
  });

  it('links Apple from Account → Security', async () => {
    const user = await createUser({ phoneVerified: true });
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/me/identities/apple',
      headers: await authHeaders(user),
      payload: { identityToken: await apple.sign({}) },
      remoteAddress: uniqueIp(),
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().linkedProviders).toContain('APPLE');
    const identities = await app.inject({ method: 'GET', url: '/api/v1/me/identities', headers: await authHeaders(user) });
    expect(identities.json().items.find((i: { provider: string }) => i.provider === 'APPLE')).toMatchObject({ label: 'Apple · Hidden email', verified: true });
  });

  it('answers 502 when Apple keys cannot be fetched', async () => {
    vi.restoreAllMocks();
    resetAppleKeyCache();
    apple.stubFetch({ fail: true });
    const res = await signInWithApple({ identityToken: await apple.sign({}) });
    expect(res.statusCode).toBe(502);
    expect(res.json().error.details.reason).toBe('APPLE_KEYS_UNAVAILABLE');
  });
});
