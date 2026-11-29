import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { prisma } from '../../src/lib/db';
import { setSetting } from '../../src/lib/settings';
import { authHeaders } from '../helpers/auth';
import { resetDb } from '../helpers/db';
import { createUser, randomPkMobile } from '../helpers/factories';
import { buildAuthTestApp, clearDevOutbox, lastSmsCode, uniqueIp, withEnv, wrongCode } from './helpers';

describe('phone OTP', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildAuthTestApp();
  });
  beforeEach(async () => {
    await resetDb();
    clearDevOutbox();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    await app.close();
  });

  const post = (url: string, payload: unknown, options: { ip?: string; headers?: Record<string, string> } = {}) =>
    app.inject({ method: 'POST', url: `/api/v1/auth${url}`, payload: payload as object, remoteAddress: options.ip ?? uniqueIp(), headers: options.headers });

  /** Lets the next OTP for `phone` skip the resend cooldown. */
  async function skipCooldown(phone: string) {
    await prisma.otpRequest.updateMany({ where: { phone }, data: { sentAt: new Date(Date.now() - 10 * 60 * 1000), createdAt: new Date(Date.now() - 10 * 60 * 1000) } });
  }

  it('signs up a new user with LOGIN (code never returned, phone normalised)', async () => {
    const res = await post('/otp/request', { phone: '0300 1234567', purpose: 'LOGIN' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({ purpose: 'LOGIN', maskedPhone: '+92 300 ****567' });
    expect(Date.parse(body.expiresAt) - Date.now()).toBeGreaterThan(4 * 60 * 1000);
    expect(Date.parse(body.resendAvailableAt)).toBeGreaterThan(Date.now() + 50_000);
    const code = lastSmsCode('+923001234567');
    expect(res.body).not.toContain(code);

    const stored = await prisma.otpRequest.findUniqueOrThrow({ where: { id: body.otpRequestId } });
    expect(stored.phone).toBe('+923001234567');
    expect(stored.codeHash).not.toContain(code);
    expect(stored).toMatchObject({ status: 'PENDING', smsProvider: 'console', deliveryStatus: 'QUEUED', costPkr: null });
    expect(stored.sentAt).not.toBeNull();

    const verify = await post('/otp/verify', { otpRequestId: body.otpRequestId, code, name: 'Ayesha Khan' });
    expect(verify.statusCode).toBe(200);
    const auth = verify.json();
    expect(auth.isNewUser).toBe(true);
    expect(auth.user).toMatchObject({ phone: '+923001234567', phoneVerified: true, name: 'Ayesha Khan', roles: ['CUSTOMER'], linkedProviders: ['PHONE'] });
    expect(auth.tokens.accessToken).toBeTruthy();
    expect(auth.tokens.refreshToken).toBeTruthy();
    expect(verify.body).not.toContain(code);

    const me = await app.inject({ method: 'GET', url: '/api/v1/me', headers: { authorization: `Bearer ${auth.tokens.accessToken}` } });
    expect(me.json().id).toBe(auth.user.id);
  });

  it('signs in an existing user with LOGIN (isNewUser false)', async () => {
    const user = await createUser({ phoneVerified: true });
    const res = await post('/otp/request', { phone: user.phone, purpose: 'LOGIN' });
    const { otpRequestId } = res.json();
    const verify = await post('/otp/verify', { otpRequestId, code: lastSmsCode(user.phone ?? '') });
    expect(verify.statusCode).toBe(200);
    expect(verify.json()).toMatchObject({ isNewUser: false, user: { id: user.id } });
    expect(await prisma.user.count({ where: { phone: user.phone } })).toBe(1);
  });

  it('accepts every documented phone format and rejects landlines and foreign numbers', async () => {
    for (const phone of ['03001234568', '3001234568', '+923001234568', '923001234568']) {
      await prisma.otpRequest.deleteMany();
      const res = await post('/otp/request', { phone, purpose: 'LOGIN' });
      expect(res.statusCode, phone).toBe(200);
      const stored = await prisma.otpRequest.findUniqueOrThrow({ where: { id: res.json().otpRequestId } });
      expect(stored.phone).toBe('+923001234568');
    }
    for (const phone of ['0512345678', '+92512345678', '+14155550100', '12345']) {
      const res = await post('/otp/request', { phone, purpose: 'LOGIN' });
      expect(res.statusCode, phone).toBe(400);
      expect(res.json().error.code).toBe('VALIDATION_ERROR');
    }
  });

  it('blocks the request after the maximum number of wrong codes', async () => {
    const phone = randomPkMobile();
    const { otpRequestId } = (await post('/otp/request', { phone, purpose: 'LOGIN' })).json();
    const code = lastSmsCode(phone);
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      const res = await post('/otp/verify', { otpRequestId, code: wrongCode(code) });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.details).toMatchObject({ reason: 'OTP_INVALID', attemptsLeft: 5 - attempt });
    }
    const fifth = await post('/otp/verify', { otpRequestId, code: wrongCode(code) });
    expect(fifth.json().error.details.reason).toBe('OTP_BLOCKED');
    expect((await prisma.otpRequest.findUniqueOrThrow({ where: { id: otpRequestId } })).status).toBe('BLOCKED');
    // Even the right code no longer works.
    const right = await post('/otp/verify', { otpRequestId, code });
    expect(right.statusCode).toBe(400);
    expect(right.json().error.details.reason).toBe('OTP_BLOCKED');
  });

  it('rejects expired codes', async () => {
    const phone = randomPkMobile();
    const { otpRequestId } = (await post('/otp/request', { phone, purpose: 'LOGIN' })).json();
    await prisma.otpRequest.update({ where: { id: otpRequestId }, data: { expiresAt: new Date(Date.now() - 1000) } });
    const res = await post('/otp/verify', { otpRequestId, code: lastSmsCode(phone) });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.details.reason).toBe('OTP_EXPIRED');
    expect((await prisma.otpRequest.findUniqueOrThrow({ where: { id: otpRequestId } })).status).toBe('EXPIRED');
  });

  it('codes are single use', async () => {
    const phone = randomPkMobile();
    const { otpRequestId } = (await post('/otp/request', { phone, purpose: 'LOGIN' })).json();
    const code = lastSmsCode(phone);
    expect((await post('/otp/verify', { otpRequestId, code })).statusCode).toBe(200);
    const again = await post('/otp/verify', { otpRequestId, code });
    expect(again.statusCode).toBe(400);
    expect(again.json().error.details.reason).toBe('OTP_ALREADY_USED');
  });

  it('enforces the resend cooldown and supersedes the previous code on resend', async () => {
    const phone = randomPkMobile();
    const first = (await post('/otp/request', { phone, purpose: 'LOGIN' })).json();
    const firstCode = lastSmsCode(phone);

    const tooSoon = await post('/otp/resend', { otpRequestId: first.otpRequestId });
    expect(tooSoon.statusCode).toBe(429);
    expect(tooSoon.json().error.details.retryAfterSeconds).toBeGreaterThan(0);
    expect(tooSoon.headers['retry-after']).toBeTruthy();
    const anotherRequest = await post('/otp/request', { phone, purpose: 'LOGIN' });
    expect(anotherRequest.statusCode).toBe(429);

    await skipCooldown(phone);
    const resent = await post('/otp/resend', { otpRequestId: first.otpRequestId });
    expect(resent.statusCode).toBe(200);
    const second = resent.json();
    expect(second.otpRequestId).not.toBe(first.otpRequestId);
    expect((await prisma.otpRequest.findUniqueOrThrow({ where: { id: second.otpRequestId } })).resendCount).toBe(1);

    const old = await post('/otp/verify', { otpRequestId: first.otpRequestId, code: firstCode });
    expect(old.json().error.details.reason).toBe('OTP_SUPERSEDED');
    const ok = await post('/otp/verify', { otpRequestId: second.otpRequestId, code: lastSmsCode(phone) });
    expect(ok.statusCode).toBe(200);
  });

  it('limits codes per phone per hour', async () => {
    await setSetting('otp.maxPerPhonePerHour', 2, null);
    const phone = randomPkMobile();
    expect((await post('/otp/request', { phone, purpose: 'LOGIN' })).statusCode).toBe(200);
    await prisma.otpRequest.updateMany({ where: { phone }, data: { sentAt: new Date(Date.now() - 5 * 60 * 1000) } });
    expect((await post('/otp/request', { phone, purpose: 'LOGIN' })).statusCode).toBe(200);
    await prisma.otpRequest.updateMany({ where: { phone }, data: { sentAt: new Date(Date.now() - 5 * 60 * 1000) } });
    const third = await post('/otp/request', { phone, purpose: 'LOGIN' });
    expect(third.statusCode).toBe(429);
    expect(third.json().error.code).toBe('RATE_LIMITED');
    expect(await prisma.otpRequest.count({ where: { phone } })).toBe(2);
  });

  it('limits codes per IP per hour', async () => {
    await setSetting('otp.maxPerIpPerHour', 3, null);
    const ip = uniqueIp();
    for (let i = 0; i < 3; i += 1) {
      expect((await post('/otp/request', { phone: randomPkMobile(), purpose: 'LOGIN' }, { ip })).statusCode).toBe(200);
    }
    const blocked = await post('/otp/request', { phone: randomPkMobile(), purpose: 'LOGIN' }, { ip });
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().error.message).toMatch(/network/);
    // Another IP is not affected.
    expect((await post('/otp/request', { phone: randomPkMobile(), purpose: 'LOGIN' })).statusCode).toBe(200);
  });

  it('verifies a phone for a signed-in user (VERIFY_PHONE) and refuses a phone owned by someone else', async () => {
    const user = await createUser({ name: 'Bilal' });
    const headers = await authHeaders(user);
    const phone = randomPkMobile();

    const anonymous = await post('/otp/request', { phone, purpose: 'VERIFY_PHONE' });
    expect(anonymous.statusCode).toBe(401);

    const res = await post('/otp/request', { phone, purpose: 'VERIFY_PHONE' }, { headers });
    expect(res.statusCode).toBe(200);
    const { otpRequestId } = res.json();
    // Someone else cannot use this request.
    const stranger = await createUser();
    const strangerTry = await post('/otp/verify', { otpRequestId, code: lastSmsCode(phone) }, { headers: await authHeaders(stranger) });
    expect(strangerTry.statusCode).toBe(404);

    const verify = await post('/otp/verify', { otpRequestId, code: lastSmsCode(phone) }, { headers });
    expect(verify.statusCode).toBe(200);
    expect(verify.json()).toMatchObject({ id: user.id, phone, phoneVerified: true });
    expect(verify.json().linkedProviders).toContain('PHONE');
    expect(await prisma.auditLog.count({ where: { action: 'auth.phone.verify', entityId: user.id } })).toBe(1);

    const owner = await createUser({ phoneVerified: true });
    const taken = await post('/otp/request', { phone: owner.phone, purpose: 'VERIFY_PHONE' }, { headers });
    expect(taken.statusCode).toBe(409);
    expect(taken.json().error.details.reason).toBe('PHONE_IN_USE');
  });

  it('returns 409 at verification when the phone was attached to another account meanwhile', async () => {
    const user = await createUser();
    const headers = await authHeaders(user);
    const phone = randomPkMobile();
    const { otpRequestId } = (await post('/otp/request', { phone, purpose: 'VERIFY_PHONE' }, { headers })).json();
    await createUser({ phone, phoneVerified: true });
    const res = await post('/otp/verify', { otpRequestId, code: lastSmsCode(phone) }, { headers });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.details.reason).toBe('PHONE_IN_USE');
  });

  it('marks the request FAILED and answers 502 when the SMS provider rejects the message', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ STATUS: 'ERROR', MESSAGE_ID: '', ERROR_FILTER: 'INSUFFICIENT_BALANCE', ERROR_CODE: 'TAPI-1' }), { status: 200 }),
    );
    const phone = randomPkMobile();
    const stored = await withEnv({ SMS_PROVIDER: 'veevo', VEEVO_API_KEY: 'test-veevo-api-key-0001' }, async () => {
      const res = await post('/otp/request', { phone, purpose: 'LOGIN' });
      expect(res.statusCode).toBe(502);
      expect(res.json().error).toMatchObject({ code: 'PROVIDER_ERROR', details: { reason: 'SMS_NOT_SENT' } });
      expect(res.json().error.message).not.toMatch(/sent to/i);
      return prisma.otpRequest.findFirstOrThrow({ where: { phone } });
    });
    expect(stored).toMatchObject({ status: 'FAILED', deliveryStatus: 'FAILED', smsProvider: 'veevo', sentAt: null });
    expect(stored.deliveryError).toContain('VEEVO_INSUFFICIENT_BALANCE');

    // A FAILED request can never be verified, and it does not start the resend cooldown.
    const retry = await post('/otp/request', { phone, purpose: 'LOGIN' });
    expect(retry.statusCode).toBe(200);
    const failedVerify = await post('/otp/verify', { otpRequestId: stored.id, code: lastSmsCode(phone) });
    expect(failedVerify.json().error.details.reason).toBe('OTP_NOT_SENT');
  });

  it('reports delivery status without revealing the code', async () => {
    const phone = randomPkMobile();
    const { otpRequestId } = (await post('/otp/request', { phone, purpose: 'LOGIN' })).json();
    const res = await app.inject({ method: 'GET', url: `/api/v1/auth/otp/${otpRequestId}`, remoteAddress: uniqueIp() });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ otpRequestId, status: 'PENDING', deliveryStatus: 'QUEUED', attemptsLeft: 5 });
    expect(res.body).not.toContain(lastSmsCode(phone));
  });

  it('suspended accounts cannot sign in with a code', async () => {
    const user = await createUser({ phoneVerified: true, status: 'SUSPENDED' });
    const { otpRequestId } = (await post('/otp/request', { phone: user.phone, purpose: 'LOGIN' })).json();
    const res = await post('/otp/verify', { otpRequestId, code: lastSmsCode(user.phone ?? '') });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.details.reason).toBe('ACCOUNT_SUSPENDED');
  });
});
