/**
 * getAiUsageSummary (for ADMIN): requests, failures, generations, cost (micro-USD + PKR), revenue from
 * verified AI package payments (net of refunds, dev-simulator payments excluded), margin, credit totals;
 * and cost accounting with an `ai.pricing` override.
 */
import { beforeEach, describe, expect, it } from 'vitest';

import { prisma, type User } from '../../src/lib/db';
import { generateRef } from '../../src/lib/refs';
import { setSetting } from '../../src/lib/settings';
import { computeCallCost, getAiUsageSummary } from '../../src/modules/ai/usage';
import { createUser, resetDb } from '../helpers';
import { createReadySession, getPackage } from './helpers';

describe('AI usage summary', () => {
  let customer: User;

  beforeEach(async () => {
    await resetDb();
    customer = await createUser({ phoneVerified: true });
  });

  async function paidPurchase(code: 'BASIC' | 'PREMIUM', options: { refunded?: number; simulated?: boolean } = {}) {
    const pkg = await getPackage(code);
    const purchase = await prisma.aiPurchase.create({ data: { userId: customer.id, aiPackageId: pkg.id, status: 'PENDING_PAYMENT', price: pkg.price } });
    const payment = await prisma.payment.create({
      data: {
        ref: generateRef('PAY'),
        payerUserId: customer.id,
        purpose: 'AI_PACKAGE',
        referenceId: purchase.id,
        amount: pkg.price,
        method: 'CARD',
        provider: 'safepay',
        status: options.refunded ? 'PARTIALLY_REFUNDED' : 'SUCCESSFUL',
        refundedAmount: options.refunded ?? 0,
        isSimulated: options.simulated ?? false,
        paidAt: new Date(),
      },
    });
    await prisma.aiPurchase.update({ where: { id: purchase.id }, data: { status: 'COMPLETED', paymentId: payment.id, completedAt: new Date() } });
    return { pkg, payment };
  }

  it('summarises usage, cost, revenue and margin for a period', async () => {
    const session = await createReadySession(customer);
    const g1 = await prisma.aiGeneration.create({ data: { sessionId: session.id, kind: 'INITIAL', prompt: 'p', model: 'gpt-image-2.6-sunburst', status: 'SUCCEEDED' } });
    await prisma.aiGeneration.create({ data: { sessionId: session.id, kind: 'EDIT', prompt: 'p', model: 'gpt-image-2.6-sunburst', status: 'FAILED' } });
    const request = (operation: 'IMAGE_EDIT' | 'RECOMMENDATION' | 'VISION_ANALYSIS', status: 'SUCCEEDED' | 'FAILED', costUsdMicros: number, costPkr: number, model = 'gpt-image-2.6-sunburst') =>
      prisma.aiRequest.create({ data: { userId: customer.id, sessionId: session.id, generationId: g1.id, operation, model, endpoint: '/v1/x', status, costUsdMicros, costPkr } });
    await request('VISION_ANALYSIS', 'SUCCEEDED', 18_000, 5, 'gpt-6.1-terra');
    await request('IMAGE_EDIT', 'SUCCEEDED', 66_158, 19);
    await request('IMAGE_EDIT', 'FAILED', 0, 0);
    await request('RECOMMENDATION', 'SUCCEEDED', 30_000, 8, 'gpt-6.1-terra');
    await request('IMAGE_EDIT', 'SUCCEEDED', 0, 0, 'poday-wala-simulator');

    const intro = await getPackage('INTRO');
    await prisma.aiPurchase.create({ data: { userId: customer.id, aiPackageId: intro.id, status: 'COMPLETED', price: 0, completedAt: new Date() } });
    await paidPurchase('PREMIUM');
    await paidPurchase('BASIC', { refunded: 200 });
    await paidPurchase('BASIC', { simulated: true });
    await prisma.aiCreditTxn.createMany({
      data: [
        { userId: customer.id, kind: 'PURCHASE', generationDelta: 6, editDelta: 10 },
        { userId: customer.id, kind: 'CONSUME', generationDelta: -1 },
        { userId: customer.id, kind: 'CONSUME', editDelta: -1 },
        { userId: customer.id, kind: 'REFUND', editDelta: 1 },
      ],
    });

    const from = new Date(Date.now() - 60 * 60_000);
    const to = new Date(Date.now() + 60_000);
    const summary = await getAiUsageSummary(from, to);
    expect(summary.requests).toMatchObject({ total: 5, succeeded: 4, failed: 1, simulated: 1 });
    expect(summary.requests.byOperation.IMAGE_EDIT).toMatchObject({ count: 3, failed: 1, costUsdMicros: 66_158, costPkr: 19 });
    expect(summary.generations).toMatchObject({ total: 2, succeeded: 1, failed: 1, byKind: { INITIAL: 1, EDIT: 1 } });
    expect(summary.sessions).toMatchObject({ total: 1, ready: 1 });
    expect(summary.failures).toEqual({ requests: 1, generations: 1, sessions: 0 });
    expect(summary.cost).toEqual({ usdMicros: 114_158, usd: 0.11, pkr: 32 });
    expect(summary.revenue).toEqual({ grossPkr: 1999 + 499, refundedPkr: 200, netPkr: 1999 + 499 - 200, paidPurchases: 2, freeGrants: 1, simulatedPaymentsPkr: 499 });
    expect(summary.marginPkr).toBe(1999 + 499 - 200 - 32);
    expect(summary.credits).toEqual({ granted: { generation: 6, edit: 10 }, consumed: { generation: 1, edit: 1 }, refunded: { generation: 0, edit: 1 } });

    const empty = await getAiUsageSummary(new Date('2020-01-01'), new Date('2020-01-02'));
    expect(empty).toMatchObject({ requests: { total: 0 }, cost: { usdMicros: 0 }, revenue: { netPkr: 0 }, marginPkr: 0 });
    await expect(getAiUsageSummary(to, from)).rejects.toMatchObject({ statusCode: 400 });
  });

  it('prices calls from the table, overridable through the ai.pricing setting', async () => {
    const usage = { kind: 'image' as const, value: { input_tokens: 2536, input_tokens_details: { image_tokens: 1536, text_tokens: 1000 }, output_tokens: 1629, output_tokens_details: { image_tokens: 1629, text_tokens: 0 } } };
    expect((await computeCallCost({ model: 'gpt-image-2.6-sunburst', usage })).costUsdMicros).toBe(66_158);
    expect((await computeCallCost({ model: 'gpt-image-2.6-sunburst', usage, simulated: true })).costUsdMicros).toBe(0);
    await setSetting('ai.pricing', { 'gpt-image-2.6-sunburst': { imageOutput: 40 } }, null);
    expect((await computeCallCost({ model: 'gpt-image-2.6-sunburst', usage })).costUsdMicros).toBe(66_158 + 1629 * 10);
    await setSetting('ai.pricing', { 'gpt-image-2.6-sunburst': { imageOutput: 'free' } }, null);
    expect((await computeCallCost({ model: 'gpt-image-2.6-sunburst', usage })).costUsdMicros).toBe(66_158);
  });
});
