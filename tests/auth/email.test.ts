import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma } from '../../src/lib/db';
import { setSetting } from '../../src/lib/settings';
import { getDevOutbox, lastDevMessageTo } from '../../src/modules/messaging/outbox';
import { authHeaders, signIn } from '../helpers/auth';
import { resetDb } from '../helpers/db';
import { createUser, randomPkMobile } from '../helpers/factories';
import { buildAuthTestApp, clearDevOutbox, flushBackgroundTasks, lastEmailCode, uniqueIp, wrongCode } from './helpers';

const PASSWORD = 'Garden2026';

describe('email + password', () => {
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

  const post = (url: string, payload: unknown, options: { ip?: string; headers?: Record<string, string> } = {}) =>
    app.inject({ method: 'POST', url: `/api/v1/auth${url}`, payload: payload as object, remoteAddress: options.ip ?? uniqueIp(), headers: options.headers });
  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

  async function register(email = 'sana.test@example.com', password = PASSWORD) {
    const res = await post('/email/register', { name: 'Sana Malik', email, password });
    expect(res.statusCode).toBe(201);
    return res.json();
  }

  describe('register', () => {
    it('creates an unverified account, signs it in and emails a verification code', async () => {
      const body = await register('  Sana.Test@Example.com ');
      expect(body.isNewUser).toBe(true);
      expect(body.user).toMatchObject({ email: 'sana.test@example.com', emailVerified: false, hasPassword: true, linkedProviders: ['EMAIL'], roles: ['CUSTOMER'] });
      expect(body.emailVerification).toMatchObject({ email: 'sana.test@example.com', sent: true });
      const code = lastEmailCode('sana.test@example.com');
      expect(JSON.stringify(body)).not.toContain(code);
      const mail = lastDevMessageTo('email', 'sana.test@example.com');
      expect(mail?.subject).toBe('Verify your email for Poday Wala');
      expect(mail?.subject).not.toContain(code);
      expect(mail?.html).toContain('Poday Wala');
      const user = await prisma.user.findUniqueOrThrow({ where: { email: 'sana.test@example.com' } });
      expect(user.passwordHash).toMatch(/^\$argon2id\$/);
    });

    it('refuses duplicates, weak passwords and invalid emails', async () => {
      await register();
      const duplicate = await post('/email/register', { name: 'Other', email: 'SANA.test@example.com', password: PASSWORD });
      expect(duplicate.statusCode).toBe(409);
      expect(duplicate.json().error.details.reason).toBe('EMAIL_TAKEN');

      const weak = await post('/email/register', { name: 'Weak', email: 'weak@example.com', password: 'password' });
      expect(weak.statusCode).toBe(400);
      expect(weak.json().error.details.fields.password).toMatch(/letter and a number/);

      const badEmail = await post('/email/register', { name: 'Bad', email: 'not-an-email', password: PASSWORD });
      expect(badEmail.statusCode).toBe(400);
      expect(badEmail.json().error.details.fields.email).toBeTruthy();
    });
  });

  describe('login', () => {
    it('signs in with the right password and gives one generic error otherwise', async () => {
      await register();
      const ok = await post('/email/login', { email: 'SANA.TEST@example.com', password: PASSWORD });
      expect(ok.statusCode).toBe(200);
      expect(ok.json()).toMatchObject({ isNewUser: false, user: { email: 'sana.test@example.com' } });

      const wrong = await post('/email/login', { email: 'sana.test@example.com', password: 'Garden2027' });
      const unknown = await post('/email/login', { email: 'nobody@example.com', password: PASSWORD });
      expect(wrong.statusCode).toBe(401);
      expect(unknown.statusCode).toBe(401);
      expect(wrong.json().error.message).toBe('Incorrect email or password.');
      expect(unknown.json().error).toEqual(wrong.json().error);
    });

    it('pauses an IP after repeated failures, then locks the account temporarily', async () => {
      await register();
      const ip = uniqueIp();
      for (let i = 0; i < 5; i += 1) {
        expect((await post('/email/login', { email: 'sana.test@example.com', password: 'Wrong12345' }, { ip })).statusCode).toBe(401);
      }
      const paused = await post('/email/login', { email: 'sana.test@example.com', password: PASSWORD }, { ip });
      expect(paused.statusCode).toBe(429);
      expect(paused.json().error.message).toMatch(/reset your password/);
      // Another network can still sign in.
      expect((await post('/email/login', { email: 'sana.test@example.com', password: PASSWORD })).statusCode).toBe(200);

      // Account-wide lockout (owner-tunable threshold).
      await setSetting('auth.login.maxFailuresPerAccount', 3, null);
      for (let i = 0; i < 3; i += 1) {
        expect((await post('/email/login', { email: 'sana.test@example.com', password: 'Wrong12345' })).statusCode).toBe(401);
      }
      const locked = await post('/email/login', { email: 'sana.test@example.com', password: PASSWORD });
      expect(locked.statusCode).toBe(429);
      expect(Number(locked.headers['retry-after'])).toBeGreaterThan(0);
      // Unknown emails are throttled the same way (no enumeration).
      for (let i = 0; i < 3; i += 1) await post('/email/login', { email: 'ghost@example.com', password: 'Wrong12345' });
      expect((await post('/email/login', { email: 'ghost@example.com', password: 'Wrong12345' })).statusCode).toBe(429);
    });

    it('tells people with an invalidated password to reset it (only after the password matched)', async () => {
      const user = await createUser({ email: 'hijacked@example.com', emailVerified: true, password: PASSWORD });
      await prisma.user.update({ where: { id: user.id }, data: { passwordInvalidatedAt: new Date() } });
      const right = await post('/email/login', { email: 'hijacked@example.com', password: PASSWORD });
      expect(right.statusCode).toBe(403);
      expect(right.json().error.details.reason).toBe('PASSWORD_RESET_REQUIRED');
      const wrong = await post('/email/login', { email: 'hijacked@example.com', password: 'Wrong12345' });
      expect(wrong.statusCode).toBe(401);
    });

    it('rejects suspended accounts with a clear message', async () => {
      await createUser({ email: 'suspended@example.com', password: PASSWORD, status: 'SUSPENDED' });
      const res = await post('/email/login', { email: 'suspended@example.com', password: PASSWORD });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.details.reason).toBe('ACCOUNT_SUSPENDED');
    });
  });

  describe('email verification', () => {
    it('verifies with the emailed code (attempts limited, idempotent afterwards)', async () => {
      const { tokens } = await register();
      const code = lastEmailCode('sana.test@example.com');
      const wrong = await post('/email/verify/confirm', { code: wrongCode(code) }, { headers: bearer(tokens.accessToken) });
      expect(wrong.statusCode).toBe(400);
      expect(wrong.json().error.details).toMatchObject({ reason: 'CODE_INVALID', attemptsLeft: 4 });

      const ok = await post('/email/verify/confirm', { code }, { headers: bearer(tokens.accessToken) });
      expect(ok.statusCode).toBe(200);
      expect(ok.json()).toMatchObject({ emailVerified: true });
      const identity = await prisma.authIdentity.findFirstOrThrow({ where: { providerUserId: 'sana.test@example.com' } });
      expect(identity.verifiedAt).not.toBeNull();
      await flushBackgroundTasks();
      expect(getDevOutbox().some((m) => m.subject === 'Welcome to Poday Wala')).toBe(true);

      const again = await post('/email/verify/request', {}, { headers: bearer(tokens.accessToken) });
      expect(again.statusCode).toBe(409);
      expect(again.json().error.details.reason).toBe('EMAIL_ALREADY_VERIFIED');
    });

    it('blocks a code after 5 wrong attempts and enforces the resend cooldown', async () => {
      const { tokens } = await register();
      const code = lastEmailCode('sana.test@example.com');
      const cooldown = await post('/email/verify/request', {}, { headers: bearer(tokens.accessToken) });
      expect(cooldown.statusCode).toBe(429);
      for (let i = 0; i < 4; i += 1) await post('/email/verify/confirm', { code: wrongCode(code) }, { headers: bearer(tokens.accessToken) });
      const fifth = await post('/email/verify/confirm', { code: wrongCode(code) }, { headers: bearer(tokens.accessToken) });
      expect(fifth.json().error.details.reason).toBe('CODE_BLOCKED');
      const right = await post('/email/verify/confirm', { code }, { headers: bearer(tokens.accessToken) });
      expect(right.statusCode).toBe(400);

      await prisma.emailToken.updateMany({ data: { sentAt: new Date(Date.now() - 120_000) } });
      const fresh = await post('/email/verify/request', {}, { headers: bearer(tokens.accessToken) });
      expect(fresh.statusCode).toBe(200);
      expect(fresh.json()).toMatchObject({ email: 'sana.test@example.com', sent: true });
      const ok = await post('/email/verify/confirm', { code: lastEmailCode('sana.test@example.com') }, { headers: bearer(tokens.accessToken) });
      expect(ok.statusCode).toBe(200);
    });

    it('rejects expired codes', async () => {
      const { tokens } = await register();
      await prisma.emailToken.updateMany({ data: { expiresAt: new Date(Date.now() - 1000) } });
      const res = await post('/email/verify/confirm', { code: lastEmailCode('sana.test@example.com') }, { headers: bearer(tokens.accessToken) });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.details.reason).toBe('CODE_EXPIRED');
    });
  });

  describe('forgot / reset password', () => {
    it('answers the same for known and unknown emails and only emails real accounts', async () => {
      await createUser({ email: 'known@example.com', password: PASSWORD });
      const known = await post('/password/forgot', { email: 'known@example.com' });
      const unknown = await post('/password/forgot', { email: 'unknown@example.com' });
      expect(known.statusCode).toBe(200);
      expect(unknown.statusCode).toBe(200);
      expect(known.json()).toEqual(unknown.json());
      await flushBackgroundTasks();
      expect(lastDevMessageTo('email', 'known@example.com')?.subject).toBe('Reset your Poday Wala password');
      expect(lastDevMessageTo('email', 'unknown@example.com')).toBeUndefined();
    });

    it('resets the password with the code, revokes every session and signs in', async () => {
      const user = await createUser({ email: 'reset@example.com', password: PASSWORD, phoneVerified: true });
      const old = await signIn(user);
      await post('/password/forgot', { email: 'reset@example.com' });
      await flushBackgroundTasks();
      const code = lastEmailCode('reset@example.com');

      const wrong = await post('/password/reset', { email: 'reset@example.com', code: wrongCode(code), newPassword: 'NewGarden2027' });
      expect(wrong.statusCode).toBe(400);
      expect(wrong.json().error.message).toBe('The code is incorrect or has expired.');

      const res = await post('/password/reset', { email: 'reset@example.com', code, newPassword: 'NewGarden2027' });
      expect(res.statusCode).toBe(200);
      const auth = res.json();
      expect(auth).toMatchObject({ isNewUser: false, user: { id: user.id, hasPassword: true } });

      const oldMe = await app.inject({ method: 'GET', url: '/api/v1/me', headers: bearer(old.tokens.accessToken) });
      expect(oldMe.statusCode).toBe(401);
      const oldRefresh = await post('/refresh', { refreshToken: old.tokens.refreshToken });
      expect(oldRefresh.statusCode).toBe(401);
      expect((await app.inject({ method: 'GET', url: '/api/v1/me', headers: bearer(auth.tokens.accessToken) })).statusCode).toBe(200);

      expect((await post('/email/login', { email: 'reset@example.com', password: PASSWORD })).statusCode).toBe(401);
      expect((await post('/email/login', { email: 'reset@example.com', password: 'NewGarden2027' })).statusCode).toBe(200);
      expect(await prisma.auditLog.count({ where: { action: 'auth.password.reset', entityId: user.id } })).toBe(1);
      // The code is single use.
      expect((await post('/password/reset', { email: 'reset@example.com', code, newPassword: 'Another2028' })).statusCode).toBe(400);
      await flushBackgroundTasks();
      expect(getDevOutbox().some((m) => m.to === 'reset@example.com' && m.subject === 'Your Poday Wala password was reset')).toBe(true);
    });

    it('a reset verifies an unverified email that is the only way into the account', async () => {
      await createUser({ email: 'lonely@example.com', emailVerified: false, password: PASSWORD });
      await post('/password/forgot', { email: 'lonely@example.com' });
      await flushBackgroundTasks();
      const res = await post('/password/reset', { email: 'lonely@example.com', code: lastEmailCode('lonely@example.com'), newPassword: 'NewGarden2027' });
      expect(res.statusCode).toBe(200);
      expect(res.json().user.emailVerified).toBe(true);
    });

    it('never sends a reset code to an unverified email on an account protected by another verified method', async () => {
      await createUser({ email: 'typo@example.com', emailVerified: false, password: PASSWORD, phoneVerified: true });
      const res = await post('/password/forgot', { email: 'typo@example.com' });
      expect(res.statusCode).toBe(200);
      await flushBackgroundTasks();
      const mail = lastDevMessageTo('email', 'typo@example.com');
      expect(mail?.subject).toBe('About your Poday Wala password reset request');
      expect(mail?.body).not.toMatch(/\b\d{6}\b/);
      expect(await prisma.emailToken.count({ where: { email: 'typo@example.com' } })).toBe(0);
    });
  });

  describe('change password', () => {
    it('requires the current password, revokes other sessions and keeps this one', async () => {
      const user = await createUser({ email: 'change@example.com', password: PASSWORD });
      const other = await signIn(user);
      const current = await signIn(user);

      const missing = await post('/password/change', { newPassword: 'NewGarden2027' }, { headers: bearer(current.tokens.accessToken) });
      expect(missing.json().error.details.reason).toBe('CURRENT_PASSWORD_REQUIRED');
      const wrong = await post('/password/change', { currentPassword: 'Wrong12345', newPassword: 'NewGarden2027' }, { headers: bearer(current.tokens.accessToken) });
      expect(wrong.statusCode).toBe(400);
      expect(wrong.json().error.details.reason).toBe('CURRENT_PASSWORD_INCORRECT');
      const same = await post('/password/change', { currentPassword: PASSWORD, newPassword: PASSWORD }, { headers: bearer(current.tokens.accessToken) });
      expect(same.json().error.details.reason).toBe('PASSWORD_UNCHANGED');

      const ok = await post('/password/change', { currentPassword: PASSWORD, newPassword: 'NewGarden2027' }, { headers: bearer(current.tokens.accessToken) });
      expect(ok.statusCode).toBe(200);
      expect(ok.json()).toMatchObject({ id: user.id, hasPassword: true });
      expect((await app.inject({ method: 'GET', url: '/api/v1/me', headers: bearer(current.tokens.accessToken) })).statusCode).toBe(200);
      expect((await app.inject({ method: 'GET', url: '/api/v1/me', headers: bearer(other.tokens.accessToken) })).statusCode).toBe(401);
      expect((await post('/email/login', { email: 'change@example.com', password: 'NewGarden2027' })).statusCode).toBe(200);
    });

    it('setting a first password requires a verified email', async () => {
      const phoneOnly = await createUser({ email: null, phoneVerified: true });
      const denied = await post('/password/change', { newPassword: 'NewGarden2027' }, { headers: await authHeaders(phoneOnly) });
      expect(denied.statusCode).toBe(403);
      expect(denied.json().error.details.reason).toBe('EMAIL_VERIFICATION_REQUIRED');

      const verified = await createUser({ email: 'nopass@example.com', emailVerified: true, phone: randomPkMobile(), phoneVerified: true });
      const set = await post('/password/change', { newPassword: 'NewGarden2027' }, { headers: await authHeaders(verified) });
      expect(set.statusCode).toBe(200);
      expect(set.json().hasPassword).toBe(true);
      expect((await post('/email/login', { email: 'nopass@example.com', password: 'NewGarden2027' })).statusCode).toBe(200);
    });
  });
});
