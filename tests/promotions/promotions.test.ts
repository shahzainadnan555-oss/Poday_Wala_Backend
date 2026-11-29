/**
 * Promotions: discount code validation (windows, usage and per-user limits, minimum amount, max discount,
 * scope), payment-time eligibility. (Sponsored listings were removed with the single-vendor conversion.)
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.PAYMENT_SIMULATOR_ENABLED = 'true';
});

import { prisma, type User } from '../../src/lib/db';
import { computeDiscountAmount, evaluateDiscountCode, recordDiscountRedemption } from '../../src/modules/promotions/discounts';
import { authHeaders, buildTestApp, createUser, resetDb } from '../helpers';
import { entities, fakeEntity, installFakeHandler, postPayment } from '../payments/helpers';

const DAY = 24 * 3_600_000;

describe('discount codes', () => {
  let app: FastifyInstance;
  let user: User;

  beforeAll(async () => {
    app = await buildTestApp();
    installFakeHandler();
  });
  beforeEach(async () => {
    await resetDb();
    entities.clear();
    user = await createUser();
  });
  afterAll(async () => {
    await app.close();
  });

  const code = (data: Partial<Parameters<typeof prisma.discountCode.create>[0]['data']> & { code: string }) =>
    prisma.discountCode.create({ data: { type: 'PERCENT', value: 1000, appliesTo: 'ORDERS', ...data } });

  async function validate(body: { code: string; appliesTo: string; amount: number }, who = user) {
    const res = await app.inject({ method: 'POST', url: '/api/v1/promotions/discounts/validate', headers: await authHeaders(who), payload: body });
    expect(res.statusCode).toBe(200);
    return res.json() as { valid: boolean; discount: number; message: string; reason: string | null; finalAmount: number | null };
  }

  it('computes percent (bps) and fixed discounts with caps, keeping at least Rs 1 to pay', () => {
    expect(computeDiscountAmount({ type: 'PERCENT', value: 1000, maxDiscount: null }, 5_000)).toBe(500);
    expect(computeDiscountAmount({ type: 'PERCENT', value: 1000, maxDiscount: 300 }, 5_000)).toBe(300);
    expect(computeDiscountAmount({ type: 'FIXED', value: 750, maxDiscount: null }, 5_000)).toBe(750);
    expect(computeDiscountAmount({ type: 'FIXED', value: 750, maxDiscount: null }, 600)).toBe(599);
  });

  it('validates scope, windows, minimum amount, usage limits and per-user limits', async () => {
    await code({ code: 'SAVE10', maxDiscount: 400, minOrderAmount: 1_000 });
    expect(await validate({ code: ' save10 ', appliesTo: 'ORDERS', amount: 2_000 })).toMatchObject({ valid: true, discount: 200, finalAmount: 1_800 });
    expect(await validate({ code: 'SAVE10', appliesTo: 'ORDERS', amount: 9_000 })).toMatchObject({ valid: true, discount: 400 });
    expect(await validate({ code: 'SAVE10', appliesTo: 'ORDERS', amount: 900 })).toMatchObject({ valid: false, reason: 'MIN_AMOUNT' });
    expect(await validate({ code: 'SAVE10', appliesTo: 'BOOKINGS', amount: 2_000 })).toMatchObject({ valid: false, reason: 'SCOPE' });
    expect(await validate({ code: 'NOPE', appliesTo: 'ORDERS', amount: 2_000 })).toMatchObject({ valid: false, reason: 'NOT_FOUND' });
    expect(await validate({ code: 'bad code!', appliesTo: 'ORDERS', amount: 2_000 })).toMatchObject({ valid: false, reason: 'FORMAT' });

    await code({ code: 'SOON', startsAt: new Date(Date.now() + DAY) });
    await code({ code: 'OLD', endsAt: new Date(Date.now() - DAY) });
    await code({ code: 'OFF', active: false });
    expect(await validate({ code: 'SOON', appliesTo: 'ORDERS', amount: 2_000 })).toMatchObject({ valid: false, reason: 'NOT_STARTED' });
    expect(await validate({ code: 'OLD', appliesTo: 'ORDERS', amount: 2_000 })).toMatchObject({ valid: false, reason: 'EXPIRED' });
    expect(await validate({ code: 'OFF', appliesTo: 'ORDERS', amount: 2_000 })).toMatchObject({ valid: false, reason: 'NOT_FOUND' });

    const limited = await code({ code: 'TWICE', usageLimit: 2, perUserLimit: 1 });
    await prisma.$transaction((tx) => recordDiscountRedemption(tx, { codeId: limited.id, userId: user.id, amount: 100 }));
    expect(await validate({ code: 'TWICE', appliesTo: 'ORDERS', amount: 2_000 })).toMatchObject({ valid: false, reason: 'USER_LIMIT' });
    const other = await createUser();
    expect(await validate({ code: 'TWICE', appliesTo: 'ORDERS', amount: 2_000 }, other)).toMatchObject({ valid: true });
    await prisma.$transaction((tx) => recordDiscountRedemption(tx, { codeId: limited.id, userId: other.id, amount: 100 }));
    const third = await createUser();
    expect(await validate({ code: 'TWICE', appliesTo: 'ORDERS', amount: 2_000 }, third)).toMatchObject({ valid: false, reason: 'USAGE_LIMIT' });
    expect((await evaluateDiscountCode({ code: 'TWICE', appliesTo: 'ORDERS', amount: 2_000, userId: third.id })).valid).toBe(false);
  });

  it('marketplace purposes do not accept payment-time codes (they apply codes at checkout/booking)', async () => {
    await code({ code: 'BOOK10', appliesTo: 'BOOKINGS' });
    const entity = fakeEntity(user.id, 5_000);
    const res = await postPayment(app, user, { referenceId: entity.id, method: 'RAAST', discountCode: 'BOOK10' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatchObject({ code: 'DISCOUNT_INVALID' });
    expect(res.json().error.details.fields.discountCode).toBeTruthy();
  });
});
