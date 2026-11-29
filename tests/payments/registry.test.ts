import { afterEach, describe, expect, it } from 'vitest';

import { AppError } from '../../src/lib/errors';
import {
  getPaymentPurposeHandler,
  isPaymentPurposeRegistered,
  listRegisteredPaymentPurposes,
  registerPaymentPurpose,
  resolvePayable,
  unregisterPaymentPurposeForTests,
  type PaymentPurposeHandler,
} from '../../src/modules/payments/registry';

function handler(amount: number, description = 'Pro Plus subscription (1 month)'): PaymentPurposeHandler {
  return {
    resolvePayable: async () => ({ amount, description }),
    onSucceeded: async () => undefined,
  };
}

describe('payment purpose registry', () => {
  afterEach(() => {
    unregisterPaymentPurposeForTests('SUBSCRIPTION');
  });

  it('throws 503 PAYMENT_PURPOSE_UNAVAILABLE for unregistered purposes', () => {
    expect(isPaymentPurposeRegistered('SPONSORED_LISTING')).toBe(false);
    try {
      getPaymentPurposeHandler('SPONSORED_LISTING');
      expect.unreachable('should throw');
    } catch (error) {
      expect(error).toBeInstanceOf(AppError);
      expect(error).toMatchObject({ code: 'PAYMENT_PURPOSE_UNAVAILABLE', statusCode: 503 });
    }
  });

  it('registers a handler and resolves the server-side payable amount', async () => {
    registerPaymentPurpose('SUBSCRIPTION', handler(2499));
    expect(listRegisteredPaymentPurposes()).toContain('SUBSCRIPTION');
    await expect(resolvePayable('SUBSCRIPTION', { referenceId: 'ref', userId: 'user' })).resolves.toEqual({
      amount: 2499,
      description: 'Pro Plus subscription (1 month)',
      currency: 'PKR',
    });
  });

  it('refuses a second, different handler for the same purpose (re-registering the same one is fine)', () => {
    const first = handler(100);
    registerPaymentPurpose('SUBSCRIPTION', first);
    expect(() => registerPaymentPurpose('SUBSCRIPTION', first)).not.toThrow();
    expect(() => registerPaymentPurpose('SUBSCRIPTION', handler(200))).toThrow('already registered');
  });

  it('validates what handlers return: whole positive rupees, PKR, a description', async () => {
    const ctx = { referenceId: 'ref', userId: 'user' };
    registerPaymentPurpose('SUBSCRIPTION', handler(12.5));
    await expect(resolvePayable('SUBSCRIPTION', ctx)).rejects.toThrow(RangeError);
    unregisterPaymentPurposeForTests('SUBSCRIPTION');

    registerPaymentPurpose('SUBSCRIPTION', handler(0));
    await expect(resolvePayable('SUBSCRIPTION', ctx)).rejects.toMatchObject({ code: 'NOTHING_TO_PAY', statusCode: 409 });
    unregisterPaymentPurposeForTests('SUBSCRIPTION');

    registerPaymentPurpose('SUBSCRIPTION', handler(100, '   '));
    await expect(resolvePayable('SUBSCRIPTION', ctx)).rejects.toThrow('empty description');
  });
});

describe('single-vendor: seller purposes are unregistered', () => {
  it('SUBSCRIPTION and SPONSORED_LISTING have no handler, so initiating them answers 503 PAYMENT_PURPOSE_UNAVAILABLE', async () => {
    const { buildTestApp, createUser, resetDb } = await import('../helpers');
    const { postPayment } = await import('./helpers');
    // Importing the app runs every module's register.ts (payments/register.ts no longer registers these).
    const app = await buildTestApp();
    try {
      await resetDb();
      expect(isPaymentPurposeRegistered('SUBSCRIPTION')).toBe(false);
      expect(isPaymentPurposeRegistered('SPONSORED_LISTING')).toBe(false);
      expect(listRegisteredPaymentPurposes()).toEqual(expect.arrayContaining(['ORDER', 'BOOKING', 'MILESTONE', 'AI_PACKAGE']));
      const user = await createUser({ phoneVerified: true });
      for (const purpose of ['SUBSCRIPTION', 'SPONSORED_LISTING'] as const) {
        const res = await postPayment(app, user, { purpose, referenceId: '01900000-0000-7000-8000-000000000000', method: 'JAZZCASH' });
        expect(res.statusCode, purpose).toBe(503);
        expect(res.json().error.code).toBe('PAYMENT_PURPOSE_UNAVAILABLE');
      }
    } finally {
      await app.close();
    }
  });
});
