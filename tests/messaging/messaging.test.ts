import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { prisma } from '../../src/lib/db';
import { setSetting } from '../../src/lib/settings';
import { parseMessagingConfig } from '../../src/modules/messaging/config';
import { computeTwilioSignature, isValidTwilioSignature, mapVeevoStatus } from '../../src/modules/messaging/delivery';
import { sendEmail } from '../../src/modules/messaging/email';
import { sendSms, SmsSendError, smsSegments } from '../../src/modules/messaging/sms';
import { otpSmsText, passwordResetCodeEmail, securityAlertEmail, verifyEmailCodeEmail } from '../../src/modules/messaging/templates';
import { buildAuthTestApp, uniqueIp, withEnv } from '../auth/helpers';
import { resetDb } from '../helpers/db';

const TWILIO_SID = `AC${'a'.repeat(32)}`;
const TWILIO_ENV = {
  SMS_PROVIDER: 'veevo',
  VEEVO_API_KEY: 'test-veevo-api-key-0001',
  VEEVO_WEBHOOK_TOKEN: 'veevo_webhook_token_0123456789_abcdefghijklmnop',
  SMS_FALLBACK_PROVIDER: 'twilio',
  TWILIO_ACCOUNT_SID: TWILIO_SID,
  TWILIO_AUTH_TOKEN: 'twilio-auth-token-test',
  TWILIO_MESSAGING_SERVICE_SID: `MG${'b'.repeat(32)}`,
};

type FetchCall = { url: string; init: RequestInit | undefined };

function mockFetch(handler: (url: string, init: RequestInit | undefined) => Response | Promise<Response>): FetchCall[] {
  const calls: FetchCall[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    calls.push({ url, init });
    return handler(url, init);
  });
  return calls;
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const veevoOk = (id = '4d6a6b31') => json({ STATUS: 'SUCCESSFUL', MESSAGE_ID: id, ERROR_FILTER: '', ERROR_CODE: '', NETWORK_NAME: 'Mobilink-PK' });
const veevoError = (filter: string) => json({ STATUS: 'ERROR', MESSAGE_ID: '', ERROR_FILTER: filter, ERROR_CODE: 'TAPI-1' });
const twilioOk = (sid = `SM${'1'.repeat(32)}`) => json({ sid, status: 'accepted' }, 201);

describe('messaging', () => {
  beforeEach(async () => {
    await resetDb();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('templates & helpers', () => {
    it('renders the OTP SMS as one GSM-7 segment', () => {
      const text = otpSmsText('123456', 5);
      expect(text).toBe('Poday Wala: your verification code is 123456. It expires in 5 minutes. Never share this code with anyone.');
      expect(smsSegments(text)).toBe(1);
      expect(smsSegments('a'.repeat(161))).toBe(2);
      expect(smsSegments('آپ کا کوڈ')).toBe(1);
      expect(smsSegments('آ'.repeat(71))).toBe(2);
    });

    it('renders branded, escaped emails without codes in the subject', () => {
      const mail = verifyEmailCodeEmail({ name: '<script>alert(1)</script> Ali', code: '482913', expiresInMinutes: 15 });
      expect(mail.subject).not.toContain('482913');
      expect(mail.html).toContain('482913');
      expect(mail.text).toContain('Your code: 482913');
      expect(mail.html).not.toContain('<script>');
      expect(mail.html).toContain('&lt;script&gt;');
      expect(mail.html).toContain('#F6F1E7');
      expect(mail.html).toContain('#1F3A2C');
      expect(mail.html).toContain('Poday Wala');
      expect(passwordResetCodeEmail({ code: '111222', expiresInMinutes: 15 }).subject).toBe('Reset your Poday Wala password');
      const alert = securityAlertEmail({ event: 'SIGN_IN_METHOD_LINKED', method: 'GOOGLE', at: new Date('2026-11-21T16:41:00Z') });
      expect(alert.subject).toBe('Google sign-in was added to your Poday Wala account');
      expect(alert.text).toContain('21 Nov 2026, 9:41 pm PKT');
    });

    it('computes Twilio signatures exactly as documented', () => {
      // Twilio's published example (docs/integrations/messaging.md §2.5.8).
      const params = { Digits: '1234', To: '+18005551212', From: '+14158675310', Caller: '+14158675310', CallSid: 'CA1234567890ABCDE' };
      expect(computeTwilioSignature('12345', 'https://example.com/myapp.php?foo=1&bar=2', params)).toBe('L/OH5YylLD5NRKLltdqwSvS0BnU=');
      // Vector for our own route (computed in the research notes).
      const dlr = {
        AccountSid: 'ACXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
        ApiVersion: '2010-04-01',
        From: 'PodayWala',
        MessageSid: 'SM1342fe1b2c904d1ab04f0fc7a58abca9',
        MessageStatus: 'delivered',
        RawDlrDoneDate: '2611211530',
        SmsSid: 'SM1342fe1b2c904d1ab04f0fc7a58abca9',
        SmsStatus: 'delivered',
        To: '+923001234567',
      };
      const url = 'https://api.example.pk/api/v1/auth/sms/status/twilio';
      expect(computeTwilioSignature('12345', url, dlr)).toBe('y9g6bc9IkEC0C9jAnxICrpIthXs=');
      expect(isValidTwilioSignature({ authToken: '12345', signature: 'y9g6bc9IkEC0C9jAnxICrpIthXs=', url: 'https://api.example.pk:443/api/v1/auth/sms/status/twilio', params: dlr })).toBe(true);
      expect(isValidTwilioSignature({ authToken: '12345', signature: 'y9g6bc9IkEC0C9jAnxICrpIthXs=', url, params: { ...dlr, MessageStatus: 'failed' } })).toBe(false);
      expect(mapVeevoStatus('DELIVRD')).toBe('DELIVERED');
      expect(mapVeevoStatus('UNDELIV')).toBe('UNDELIVERED');
    });

    it('parses provider configuration and reports problems', () => {
      const ok = parseMessagingConfig({ ...TWILIO_ENV, EMAIL_PROVIDER: 'resend', EMAIL_FROM: 'Poday Wala <no-reply@mail.podaywala.pk>', RESEND_API_KEY: 're_test_123456' }, true);
      expect(ok.problems).toEqual([]);
      expect(ok.sms).toMatchObject({ primary: 'veevo', fallback: 'twilio' });
      expect(ok.email.provider).toBe('resend');

      const broken = parseMessagingConfig({ SMS_PROVIDER: 'veevo', EMAIL_PROVIDER: 'smtp' }, true);
      expect(broken.sms.primary).toBeNull();
      expect(broken.problems.join(' ')).toMatch(/VEEVO_API_KEY/);
      expect(broken.problems.join(' ')).toMatch(/EMAIL_FROM/);
      expect(broken.problems.join(' ')).toMatch(/SMTP_HOST/);

      const consoleInProd = parseMessagingConfig({ SMS_PROVIDER: 'console', EMAIL_PROVIDER: 'console' }, true);
      expect(consoleInProd.sms.primary).toBeNull();
      expect(consoleInProd.email.provider).toBeNull();
      expect(parseMessagingConfig({ SMS_PROVIDER: 'console', EMAIL_PROVIDER: 'console' }, false).sms.primary).toBe('console');
      expect(parseMessagingConfig({ SMS_PROVIDER: 'carrier-pigeon' }, false).problems[0]).toMatch(/SMS_PROVIDER/);
    });
  });

  describe('sendSms', () => {
    it('sends through Veevo (POST JSON, key never in the URL)', async () => {
      const calls = mockFetch(() => veevoOk('abc123'));
      const result = await withEnv(TWILIO_ENV, () => sendSms({ to: '03001234567', body: 'Hello from Poday Wala', purpose: 'TRANSACTIONAL' }));
      expect(result).toMatchObject({ provider: 'veevo', providerMessageId: 'abc123', status: 'QUEUED', usedFallback: false });
      expect(calls).toHaveLength(1);
      expect(calls[0]?.url).toBe('https://api.veevotech.com/v3/sendsms');
      expect(calls[0]?.url).not.toContain('test-veevo-api-key');
      expect(JSON.parse(String(calls[0]?.init?.body))).toMatchObject({ apikey: 'test-veevo-api-key-0001', receivernum: '+923001234567', textmessage: 'Hello from Poday Wala' });
    });

    it('falls back to Twilio when Veevo fails on its side, with the cost from settings', async () => {
      await setSetting('sms.costPerMessagePkr', 3, null);
      await setSetting('sms.fallbackCostPerMessagePkr', 135, null);
      const calls = mockFetch((url) => (url.includes('veevotech') ? veevoError('INSUFFICIENT_BALANCE') : twilioOk()));
      const result = await withEnv(TWILIO_ENV, () => sendSms({ to: '+923001234567', body: 'Poday Wala: test', purpose: 'OTP', validitySeconds: 300 }));
      expect(result).toMatchObject({ provider: 'twilio', usedFallback: true, costPkr: 135 });
      expect(result.attempts.map((a) => a.errorCode)).toEqual(['VEEVO_INSUFFICIENT_BALANCE', null]);
      const twilioCall = calls[1];
      expect(twilioCall?.url).toBe(`https://api.twilio.com/2010-04-01/Accounts/${TWILIO_SID}/Messages.json`);
      const form = new URLSearchParams(String(twilioCall?.init?.body));
      expect(form.get('To')).toBe('+923001234567');
      expect(form.get('MessagingServiceSid')).toBe(TWILIO_ENV.TWILIO_MESSAGING_SERVICE_SID);
      expect(form.get('ValidityPeriod')).toBe('300');
      expect(form.get('Attempt')).toBe('2');
      expect((twilioCall?.init?.headers as Record<string, string>).authorization).toBe(`Basic ${Buffer.from(`${TWILIO_SID}:twilio-auth-token-test`).toString('base64')}`);

      const primary = await withEnv(TWILIO_ENV, async () => {
        mockFetch(() => veevoOk('xyz'));
        return sendSms({ to: '+923001234567', body: 'Poday Wala: test' });
      });
      expect(primary.costPkr).toBe(3);
    });

    it('does not fall back on input errors and throws a 502 when every provider failed', async () => {
      const calls = mockFetch(() => veevoError('INVALID_NUMBER'));
      const error = await withEnv(TWILIO_ENV, () => sendSms({ to: '+923001234567', body: 'x' })).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(SmsSendError);
      expect((error as SmsSendError).statusCode).toBe(502);
      expect(calls).toHaveLength(1);

      mockFetch(() => {
        throw new TypeError('fetch failed');
      });
      const both = await withEnv(TWILIO_ENV, () => sendSms({ to: '+923001234567', body: 'x' })).catch((e: unknown) => e);
      expect((both as SmsSendError).attempts.map((a) => a.errorCode)).toEqual(['TRANSPORT_ERROR', 'TRANSPORT_ERROR']);
    });

    it('respects the fallback daily limit (0 disables the fallback)', async () => {
      await setSetting('sms.fallbackDailyLimit', 0, null);
      const calls = mockFetch((url) => (url.includes('veevotech') ? veevoError('TECHNICAL_ISSUE') : twilioOk()));
      const error = await withEnv(TWILIO_ENV, () => sendSms({ to: '+923001234567', body: 'x' })).catch((e: unknown) => e);
      expect((error as SmsSendError).attempts.map((a) => a.errorCode)).toEqual(['VEEVO_TECHNICAL_ISSUE', 'FALLBACK_DAILY_LIMIT']);
      expect(calls).toHaveLength(1);
    });

    it('rejects non-Pakistani numbers and is 503 without a provider', async () => {
      await expect(sendSms({ to: '+14155550100', body: 'x' })).rejects.toMatchObject({ statusCode: 400 });
      await expect(withEnv({ SMS_PROVIDER: 'veevo', VEEVO_API_KEY: undefined }, () => sendSms({ to: '+923001234567', body: 'x' }))).rejects.toMatchObject({
        statusCode: 503,
        code: 'PROVIDER_NOT_CONFIGURED',
      });
    });
  });

  describe('sendEmail', () => {
    const RESEND_ENV = { EMAIL_PROVIDER: 'resend', EMAIL_FROM: 'Poday Wala <no-reply@mail.podaywala.pk>', RESEND_API_KEY: 're_test_123456', EMAIL_REPLY_TO: 'support@podaywala.pk' };

    it('sends through the Resend API with User-Agent and an idempotency key', async () => {
      const calls = mockFetch(() => json({ id: '49a3999c-0ce1-4ea6-ab68-afcd6dc2e794' }));
      const result = await withEnv(RESEND_ENV, () =>
        sendEmail({ to: 'Ali@Example.com', subject: 'Hello', html: '<p>Hi</p>', text: 'Hi', tags: { purpose: 'test' }, idempotencyKey: 'email-token/1' }),
      );
      expect(result).toEqual({ provider: 'resend', messageId: '49a3999c-0ce1-4ea6-ab68-afcd6dc2e794' });
      const headers = calls[0]?.init?.headers as Record<string, string>;
      expect(headers['user-agent']).toBe('poday-wala-api/1.0');
      expect(headers['idempotency-key']).toBe('email-token/1');
      expect(headers.authorization).toBe('Bearer re_test_123456');
      expect(JSON.parse(String(calls[0]?.init?.body))).toMatchObject({
        from: 'Poday Wala <no-reply@mail.podaywala.pk>',
        to: ['ali@example.com'],
        reply_to: 'support@podaywala.pk',
        tags: [{ name: 'purpose', value: 'test' }],
      });
    });

    it('retries once on 5xx, never on 4xx, and reports 502', async () => {
      let attempts = 0;
      mockFetch(() => {
        attempts += 1;
        return attempts === 1 ? json({ name: 'application_error', message: 'x' }, 500) : json({ id: 'second-try' });
      });
      expect((await withEnv(RESEND_ENV, () => sendEmail({ to: 'a@example.com', subject: 'S', html: '<p>x</p>', text: 'x' }))).messageId).toBe('second-try');

      const calls = mockFetch(() => json({ name: 'validation_error', message: 'bad from' }, 403));
      await expect(withEnv(RESEND_ENV, () => sendEmail({ to: 'a@example.com', subject: 'S', html: '<p>x</p>', text: 'x' }))).rejects.toMatchObject({
        statusCode: 502,
        code: 'PROVIDER_ERROR',
      });
      expect(calls).toHaveLength(1);
    });
  });

  describe('delivery-report webhooks', () => {
    let app: FastifyInstance;
    beforeAll(async () => {
      app = await buildAuthTestApp();
    });
    afterAll(async () => {
      await app.close();
    });

    async function otpRequest(provider: string, providerMessageId: string, phone = '+923001234567') {
      return prisma.otpRequest.create({
        data: { phone, purpose: 'LOGIN', codeHash: 'x', expiresAt: new Date(Date.now() + 300_000), smsProvider: provider, providerMessageId, sentAt: new Date(), deliveryStatus: 'QUEUED' },
      });
    }

    function twilioCallback(params: Record<string, string>, signature?: string) {
      const url = 'http://localhost:4000/api/v1/auth/sms/status/twilio';
      return app.inject({
        method: 'POST',
        url: '/api/v1/auth/sms/status/twilio',
        payload: new URLSearchParams(params).toString(),
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          'x-twilio-signature': signature ?? computeTwilioSignature(TWILIO_ENV.TWILIO_AUTH_TOKEN, url, params),
        },
        remoteAddress: uniqueIp(),
      });
    }

    it('applies signed Twilio status callbacks forward-only', async () => {
      const sid = `SM${'c'.repeat(32)}`;
      const request = await otpRequest('twilio', sid);
      await withEnv(TWILIO_ENV, async () => {
        const base = { AccountSid: TWILIO_SID, MessageSid: sid, SmsSid: sid, To: '+923001234567', ApiVersion: '2010-04-01' };
        expect((await twilioCallback({ ...base, MessageStatus: 'delivered', SmsStatus: 'delivered' })).statusCode).toBe(200);
        let stored = await prisma.otpRequest.findUniqueOrThrow({ where: { id: request.id } });
        expect(stored.deliveryStatus).toBe('DELIVERED');
        expect(stored.deliveredAt).not.toBeNull();

        // A late "sent" callback never downgrades DELIVERED.
        expect((await twilioCallback({ ...base, MessageStatus: 'sent', SmsStatus: 'sent' })).statusCode).toBe(200);
        stored = await prisma.otpRequest.findUniqueOrThrow({ where: { id: request.id } });
        expect(stored.deliveryStatus).toBe('DELIVERED');

        expect((await twilioCallback({ ...base, MessageStatus: 'failed' }, 'invalid-signature')).statusCode).toBe(403);
        expect((await twilioCallback({ ...base, AccountSid: `AC${'f'.repeat(32)}`, MessageStatus: 'failed' })).statusCode).toBe(403);
      });
      // Not configured → the endpoint does not exist.
      expect((await twilioCallback({ AccountSid: TWILIO_SID, MessageSid: sid, MessageStatus: 'delivered' }, 'x')).statusCode).toBe(404);
    });

    it('accepts Veevo reports only with the secret path token and matching recipient', async () => {
      const undelivered = await otpRequest('veevo', '4e7a45354e7a6735');
      const delivered = await otpRequest('veevo', '4e7a45354e7a6736', '+923331234567');
      await withEnv(TWILIO_ENV, async () => {
        const url = `/api/v1/auth/sms/status/veevo/${TWILIO_ENV.VEEVO_WEBHOOK_TOKEN}`;
        const wrongToken = await app.inject({ method: 'POST', url: '/api/v1/auth/sms/status/veevo/not-the-token', payload: {}, remoteAddress: uniqueIp() });
        expect(wrongToken.statusCode).toBe(404);

        const report = { ACCOUNT_ID: 7463, RECEIPENT: '+923001234567', SENDER_ID: '8333', MESSAGE_ID: '4e7a45354e7a6735', MEDIUM: 'SMS', TIME: '281123041233', DELIVERY_STATUS: 'UNDELIV', DLR_SMS: 'id:1 sub:001 dlvrd:000 stat:UNDELIV err:011' };
        expect((await app.inject({ method: 'POST', url, payload: report, remoteAddress: uniqueIp() })).statusCode).toBe(200);
        const stored = await prisma.otpRequest.findUniqueOrThrow({ where: { id: undelivered.id } });
        expect(stored).toMatchObject({ deliveryStatus: 'UNDELIVERED', deliveryError: 'VEEVO_UNDELIV:011' });

        // Recipient mismatch is ignored.
        await app.inject({ method: 'POST', url, payload: { ...report, MESSAGE_ID: '4e7a45354e7a6736', DELIVERY_STATUS: 'DELIVRD' }, remoteAddress: uniqueIp() });
        expect((await prisma.otpRequest.findUniqueOrThrow({ where: { id: delivered.id } })).deliveryStatus).toBe('QUEUED');

        // GET with query parameters and text/plain bodies are accepted too.
        const get = await app.inject({ method: 'GET', url: `${url}?MESSAGE_ID=4e7a45354e7a6736&DELIVERY_STATUS=DELIVRD&RECEIPENT=%2B923331234567`, remoteAddress: uniqueIp() });
        expect(get.statusCode).toBe(200);
        expect((await prisma.otpRequest.findUniqueOrThrow({ where: { id: delivered.id } })).deliveryStatus).toBe('DELIVERED');
        const text = await app.inject({
          method: 'POST',
          url,
          payload: JSON.stringify({ MESSAGE_ID: '4e7a45354e7a6735', DELIVERY_STATUS: 'DELIVRD', RECEIPENT: '+923001234567' }),
          headers: { 'content-type': 'text/plain' },
          remoteAddress: uniqueIp(),
        });
        expect(text.statusCode).toBe(200);
        expect((await prisma.otpRequest.findUniqueOrThrow({ where: { id: undelivered.id } })).deliveryStatus).toBe('DELIVERED');
      });
    });
  });
});
