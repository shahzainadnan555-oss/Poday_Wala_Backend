import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { revokeAllSessions, revokeSession } from '../../src/lib/auth/tokens';
import { prisma } from '../../src/lib/db';
import { deactivateTokensForSession, deactivateTokensForUser, MAX_ACTIVE_TOKENS_PER_USER } from '../../src/modules/devices/service';
import { buildTestApp, createUser, resetDb, signIn } from '../helpers';
import { expoToken } from './helpers';

const URL = '/api/v1/me/push-tokens';

describe('/api/v1/me/push-tokens', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildTestApp();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetDb();
  });

  async function session(user: { id: string; roles: Array<'CUSTOMER' | 'PROFESSIONAL' | 'SUPPLIER' | 'ADMIN'> }) {
    const issued = await signIn(user);
    return { headers: { authorization: `Bearer ${issued.tokens.accessToken}` }, sessionId: issued.sessionId };
  }

  async function waitForEvents() {
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  it('requires authentication', async () => {
    expect((await app.inject({ method: 'POST', url: URL, payload: { token: expoToken(), platform: 'android' } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'DELETE', url: `${URL}/${encodeURIComponent(expoToken())}` })).statusCode).toBe(401);
  });

  it('registers (201), refreshes (200) and never echoes the full token', async () => {
    const user = await createUser();
    const { headers, sessionId } = await session(user);
    const token = expoToken();
    const created = await app.inject({ method: 'POST', url: URL, headers, payload: { token, platform: 'Android', deviceId: 'pixel-7' } });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ platform: 'android', deviceId: 'pixel-7', active: true, tokenPreview: expect.stringMatching(/^ExponentPushToken\[.{4}….{4}\]$/) });
    expect(JSON.stringify(created.json())).not.toContain(token);

    const row = await prisma.pushToken.findUniqueOrThrow({ where: { token } });
    const family = await prisma.session.findUniqueOrThrow({ where: { id: sessionId } });
    expect(row).toMatchObject({ userId: user.id, active: true, sessionFamilyId: family.familyId });

    const refreshed = await app.inject({ method: 'POST', url: URL, headers, payload: { token, platform: 'android', deviceId: 'pixel-7' } });
    expect(refreshed.statusCode).toBe(200);
    expect(await prisma.pushToken.count()).toBe(1);
  });

  it('validates the Expo token format and the platform', async () => {
    const user = await createUser();
    const { headers } = await session(user);
    for (const token of ['abc', 'ExponentPushToken[]', 'ExponentPushToken[short]', 'https://example.com/ExponentPushToken[xxxxxxxxxx]', 'ExponentPushToken[bad chars!!]']) {
      const res = await app.inject({ method: 'POST', url: URL, headers, payload: { token, platform: 'android' } });
      expect(res.statusCode, token).toBe(400);
      expect(res.json().error.details.fields.token).toBe('This is not a valid Expo push token.');
    }
    const web = await app.inject({ method: 'POST', url: URL, headers, payload: { token: expoToken(), platform: 'web' } });
    expect(web.statusCode).toBe(400);
    expect(web.json().error.details.fields.platform).toMatch(/Android and iOS/);
    const ok = await app.inject({ method: 'POST', url: URL, headers, payload: { token: `ExpoPushToken[${'a'.repeat(22)}]`, platform: 'ios' } });
    expect(ok.statusCode).toBe(201);
  });

  it('reassigns a token to the account now signed in on the device', async () => {
    const first = await createUser();
    const second = await createUser();
    const token = expoToken();
    await app.inject({ method: 'POST', url: URL, headers: (await session(first)).headers, payload: { token, platform: 'android' } });
    await prisma.pushToken.update({ where: { token }, data: { active: false, deactivatedReason: 'SIGNED_OUT' } });
    const res = await app.inject({ method: 'POST', url: URL, headers: (await session(second)).headers, payload: { token, platform: 'android' } });
    expect(res.statusCode).toBe(200);
    expect(await prisma.pushToken.findUniqueOrThrow({ where: { token } })).toMatchObject({ userId: second.id, active: true, deactivatedReason: null });
    expect(await prisma.pushToken.count({ where: { userId: first.id } })).toBe(0);
  });

  it('replaces older tokens of the same device and caps active devices per user', async () => {
    const user = await createUser();
    const { headers } = await session(user);
    const old = expoToken();
    await app.inject({ method: 'POST', url: URL, headers, payload: { token: old, platform: 'android', deviceId: 'device-1' } });
    await app.inject({ method: 'POST', url: URL, headers, payload: { token: expoToken(), platform: 'android', deviceId: 'device-1' } });
    expect(await prisma.pushToken.findUniqueOrThrow({ where: { token: old } })).toMatchObject({ active: false, deactivatedReason: 'REPLACED' });

    for (let i = 0; i < MAX_ACTIVE_TOKENS_PER_USER + 2; i += 1) {
      await app.inject({ method: 'POST', url: URL, headers, payload: { token: expoToken(), platform: 'ios' } });
    }
    expect(await prisma.pushToken.count({ where: { userId: user.id, active: true } })).toBe(MAX_ACTIVE_TOKENS_PER_USER);
  });

  it('deletes only the caller\'s own token (idempotent 204)', async () => {
    const owner = await createUser();
    const other = await createUser();
    const token = expoToken();
    await app.inject({ method: 'POST', url: URL, headers: (await session(owner)).headers, payload: { token, platform: 'android' } });

    const foreign = await app.inject({ method: 'DELETE', url: `${URL}/${encodeURIComponent(token)}`, headers: (await session(other)).headers });
    expect(foreign.statusCode).toBe(204);
    expect(await prisma.pushToken.count({ where: { token } })).toBe(1);

    const ownerHeaders = (await session(owner)).headers;
    expect((await app.inject({ method: 'DELETE', url: `${URL}/${encodeURIComponent(token)}`, headers: ownerHeaders })).statusCode).toBe(204);
    expect(await prisma.pushToken.count({ where: { token } })).toBe(0);
    expect((await app.inject({ method: 'DELETE', url: `${URL}/${encodeURIComponent(token)}`, headers: ownerHeaders })).statusCode).toBe(204);
  });

  it('stops pushes to a device when it signs out (auth.sessionRevoked) and on logout everywhere', async () => {
    const user = await createUser();
    const phone = await session(user);
    const laptop = await session(user);
    const phoneToken = expoToken();
    const tabletToken = expoToken();
    await app.inject({ method: 'POST', url: URL, headers: phone.headers, payload: { token: phoneToken, platform: 'android' } });
    await app.inject({ method: 'POST', url: URL, headers: laptop.headers, payload: { token: tabletToken, platform: 'ios' } });

    await revokeSession(phone.sessionId, 'LOGOUT');
    await waitForEvents();
    expect(await prisma.pushToken.findUniqueOrThrow({ where: { token: phoneToken } })).toMatchObject({ active: false, deactivatedReason: 'SIGNED_OUT:LOGOUT' });
    expect((await prisma.pushToken.findUniqueOrThrow({ where: { token: tabletToken } })).active).toBe(true);

    // "Sign out other devices" keeps the current device's token.
    const current = await session(user);
    const currentToken = expoToken();
    await app.inject({ method: 'POST', url: URL, headers: current.headers, payload: { token: currentToken, platform: 'android' } });
    await revokeAllSessions(user.id, 'LOGOUT_ALL', { exceptSessionId: current.sessionId });
    await waitForEvents();
    expect((await prisma.pushToken.findUniqueOrThrow({ where: { token: tabletToken } })).active).toBe(false);
    expect((await prisma.pushToken.findUniqueOrThrow({ where: { token: currentToken } })).active).toBe(true);
  });

  it('exports logout helpers for the AUTH slice', async () => {
    const user = await createUser();
    const a = await session(user);
    const b = await session(user);
    const tokenA = expoToken();
    const tokenB = expoToken();
    await app.inject({ method: 'POST', url: URL, headers: a.headers, payload: { token: tokenA, platform: 'android' } });
    await app.inject({ method: 'POST', url: URL, headers: b.headers, payload: { token: tokenB, platform: 'android' } });

    expect(await deactivateTokensForSession(a.sessionId)).toBe(1);
    expect(await deactivateTokensForSession(a.sessionId)).toBe(0);
    expect((await prisma.pushToken.findUniqueOrThrow({ where: { token: tokenB } })).active).toBe(true);
    expect(await deactivateTokensForUser(user.id)).toBe(1);
    expect(await prisma.pushToken.count({ where: { userId: user.id, active: true } })).toBe(0);
    expect(await deactivateTokensForSession('0190f0f0-0000-7000-8000-000000000000')).toBe(0);
  });
});
