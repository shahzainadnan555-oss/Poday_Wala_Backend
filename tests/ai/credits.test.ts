/**
 * AI packages & credits: free intro once (verified phone, race-safe), paid purchase through the real PAYMENTS
 * state machine (AI_PACKAGE handler: credits, purchase COMPLETED, balanced ledger Cr PLATFORM_AI_REVENUE,
 * idempotent), refund claw-back, 503 when the designer is not configured.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma, type User } from '../../src/lib/db';
import { generateRef } from '../../src/lib/refs';
import { aiPackagePaymentHandler } from '../../src/modules/ai/register';
import { getPaymentPurposeHandler, resolvePayable } from '../../src/modules/payments/registry';
import { approveRefund, completeManualRefund, requestRefund } from '../../src/modules/payments/refunds';
import { applyProviderResult } from '../../src/modules/payments/state';
import { authHeaders, buildTestApp, createUser, resetDb } from '../helpers';
import { getPackage, resetAiMode, useDisabledMode, useSimulatorMode, walletOf } from './helpers';

describe('AI packages & credits', { timeout: 120_000 }, () => {
  let app: FastifyInstance;
  let customer: User;

  beforeAll(async () => {
    app = await buildTestApp();
  });
  beforeEach(async () => {
    await resetDb();
    useSimulatorMode();
    customer = await createUser({ phoneVerified: true });
  });
  afterEach(() => resetAiMode());
  afterAll(async () => {
    await app.close();
  });

  const purchase = async (user: User, packageId: string, headers: Record<string, string> = {}) =>
    app.inject({ method: 'POST', url: `/api/v1/ai/packages/${packageId}/purchase`, headers: { ...(await authHeaders(user)), ...headers } });

  it('registers the AI_PACKAGE purpose handler', () => {
    expect(getPaymentPurposeHandler('AI_PACKAGE')).toBe(aiPackagePaymentHandler);
  });

  it('lists active packages with the wallet and service status', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/ai/packages', headers: await authHeaders(customer) });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.items.map((p: { code: string }) => p.code)).toEqual(['INTRO', 'BASIC', 'MULTI', 'PREMIUM']);
    expect(body.items[0]).toMatchObject({ code: 'INTRO', price: 0, isFree: true, perUserLimit: 1, canPurchase: true });
    expect(body.wallet).toEqual({ generationCredits: 0, editCredits: 0, reportCredits: 0, introClaimed: false });
    expect(body.service).toMatchObject({ available: true, mode: 'TEST_MODE' });
    const anonymous = await app.inject({ method: 'GET', url: '/api/v1/ai/packages' });
    expect(anonymous.statusCode).toBe(401);
  });

  it('grants the free intro exactly once (GRANT_INTRO) and only with a verified phone', async () => {
    const intro = await getPackage('INTRO');
    const unverified = await createUser({ phoneVerified: false });
    const blocked = await purchase(unverified, intro.id);
    expect(blocked.statusCode).toBe(403);
    expect(blocked.json().error.code).toBe('PHONE_VERIFICATION_REQUIRED');

    const first = await purchase(customer, intro.id);
    expect(first.statusCode).toBe(201);
    expect(first.json()).toMatchObject({ status: 'GRANTED', purpose: null, referenceId: null, payment: null, wallet: { generationCredits: 1, editCredits: 1, introClaimed: true } });
    const second = await purchase(customer, intro.id);
    expect(second.statusCode).toBe(409);
    expect(second.json().error.code).toBe('ALREADY_CLAIMED');

    const txns = await prisma.aiCreditTxn.findMany({ where: { userId: customer.id } });
    expect(txns).toHaveLength(1);
    expect(txns[0]).toMatchObject({ kind: 'GRANT_INTRO', generationDelta: 1, editDelta: 1, aiPackageId: intro.id });
    const packages = (await app.inject({ method: 'GET', url: '/api/v1/ai/packages', headers: await authHeaders(customer) })).json();
    expect(packages.items[0]).toMatchObject({ code: 'INTRO', canPurchase: false, purchasedCount: 1 });
  });

  it('concurrent intro claims grant the credits only once', async () => {
    const intro = await getPackage('INTRO');
    const headers = await authHeaders(customer);
    const results = await Promise.all(Array.from({ length: 5 }, () => app.inject({ method: 'POST', url: `/api/v1/ai/packages/${intro.id}/purchase`, headers })));
    expect(results.filter((r) => r.statusCode === 201)).toHaveLength(1);
    expect(results.filter((r) => r.statusCode === 409)).toHaveLength(4);
    expect(await walletOf(customer.id)).toMatchObject({ generationCredits: 1, editCredits: 1 });
    expect(await prisma.aiPurchase.count({ where: { userId: customer.id } })).toBe(1);
  });

  it('a paid package creates one PENDING_PAYMENT purchase (reused on repeat) with the server price', async () => {
    const basic = await getPackage('BASIC');
    const first = await purchase(customer, basic.id);
    expect(first.statusCode).toBe(201);
    const body = first.json();
    expect(body).toMatchObject({ status: 'PENDING_PAYMENT', purpose: 'AI_PACKAGE', referenceId: body.purchase.id, purchase: { status: 'PENDING_PAYMENT', price: basic.price, packageCode: 'BASIC' } });
    expect(body.payment).toEqual({
      purpose: 'AI_PACKAGE',
      referenceId: body.purchase.id,
      amount: basic.price,
      route: `/pay?purpose=AI_PACKAGE&referenceId=${body.purchase.id}&returnTo=%2Fdesign%2Fpackages`,
    });
    const again = await purchase(customer, basic.id);
    expect(again.json().purchase.id).toBe(body.purchase.id);
    expect(await walletOf(customer.id)).toMatchObject({ generationCredits: 0 });

    const payable = await resolvePayable('AI_PACKAGE', { referenceId: body.purchase.id, userId: customer.id });
    expect(payable).toMatchObject({ amount: basic.price, currency: 'PKR' });
    expect(payable.description).toContain('Basic');
    const other = await createUser();
    await expect(resolvePayable('AI_PACKAGE', { referenceId: body.purchase.id, userId: other.id })).rejects.toMatchObject({ statusCode: 404 });
    const otherView = await app.inject({ method: 'GET', url: `/api/v1/ai/purchases/${body.purchase.id}`, headers: await authHeaders(other) });
    expect(otherView.statusCode).toBe(404);
  });

  it('a verified AI_PACKAGE payment grants credits once, completes the purchase and books AI revenue', async () => {
    const premium = await getPackage('PREMIUM');
    const { purchase: started } = (await purchase(customer, premium.id)).json();
    const payable = await resolvePayable('AI_PACKAGE', { referenceId: started.id, userId: customer.id });
    const ref = generateRef('PAY');
    const payment = await prisma.payment.create({
      data: { ref, payerUserId: customer.id, purpose: 'AI_PACKAGE', referenceId: started.id, amount: payable.amount, method: 'CARD', provider: 'safepay', status: 'PENDING' },
    });
    const success = { status: 'SUCCEEDED' as const, verified: true, amountMinor: payable.amount * 100, currency: 'PKR', reportedRef: ref, event: { kind: 'WEBHOOK' as const, dedupeKey: `ai-test:${payment.id}`, payload: {} } };
    const outcome = await applyProviderResult(payment.id, success, null);
    expect(outcome).toMatchObject({ changed: true, status: 'SUCCESSFUL' });
    // Replay of the same event and a direct second handler call change nothing.
    expect((await applyProviderResult(payment.id, success, null)).changed).toBe(false);
    const paid = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
    await prisma.$transaction((tx) => aiPackagePaymentHandler.onSucceeded(tx, paid));

    expect(await walletOf(customer.id)).toMatchObject({ generationCredits: 6, editCredits: 10, reportCredits: 1 });
    const done = await prisma.aiPurchase.findUniqueOrThrow({ where: { id: started.id } });
    expect(done).toMatchObject({ status: 'COMPLETED', paymentId: payment.id });
    expect(await prisma.aiCreditTxn.count({ where: { userId: customer.id, kind: 'PURCHASE', paymentId: payment.id } })).toBe(1);

    const ledger = await prisma.ledgerTransaction.findMany({ where: { paymentId: payment.id }, include: { entries: true } });
    expect(ledger).toHaveLength(1);
    const entries = ledger[0]?.entries ?? [];
    expect(entries.find((e) => e.account === 'GATEWAY_CLEARING')?.debit).toBe(premium.price);
    expect(entries.find((e) => e.account === 'PLATFORM_AI_REVENUE')?.credit).toBe(premium.price);
    expect(entries.reduce((s, e) => s + e.debit, 0)).toBe(entries.reduce((s, e) => s + e.credit, 0));
    expect(await prisma.invoice.count({ where: { paymentId: payment.id } })).toBe(1);

    const view = await app.inject({ method: 'GET', url: `/api/v1/ai/purchases/${started.id}`, headers: await authHeaders(customer) });
    expect(view.json()).toMatchObject({ status: 'COMPLETED', paymentId: payment.id, wallet: { generationCredits: 6 } });
    await expect(resolvePayable('AI_PACKAGE', { referenceId: started.id, userId: customer.id })).rejects.toMatchObject({ code: 'ALREADY_PAID' });

    // A refund (PAYMENTS refunds service) removes the unused credits; the ledger reversal is posted by PAYMENTS.
    const admin = await createUser({ roles: ['ADMIN'], adminPermissions: ['FINANCE'] });
    const refund = await requestRefund({ paymentId: payment.id, amount: premium.price, reason: 'Test refund', requestedByUserId: admin.id });
    await approveRefund(refund.id, admin.id);
    await completeManualRefund(refund.id, admin.id, 'BANK-REF-1');
    expect(await walletOf(customer.id)).toMatchObject({ generationCredits: 0, editCredits: 0, reportCredits: 0 });
    const clawback = await prisma.aiCreditTxn.findFirst({ where: { userId: customer.id, kind: 'ADMIN_ADJUST', paymentId: payment.id } });
    expect(clawback).toMatchObject({ generationDelta: -6, editDelta: -10 });
    const all = await prisma.ledgerEntry.aggregate({ _sum: { debit: true, credit: true } });
    expect(all._sum.debit).toBe(all._sum.credit);
  });

  it('a failed payment leaves the purchase payable (retry with another method)', async () => {
    const basic = await getPackage('BASIC');
    const { purchase: started } = (await purchase(customer, basic.id)).json();
    const payment = await prisma.payment.create({
      data: { ref: generateRef('PAY'), payerUserId: customer.id, purpose: 'AI_PACKAGE', referenceId: started.id, amount: basic.price, method: 'JAZZCASH', provider: 'jazzcash', status: 'PENDING' },
    });
    await applyProviderResult(payment.id, { status: 'FAILED', verified: true, failureCode: 'DECLINED', failureMessage: 'Declined', event: { kind: 'CALLBACK', dedupeKey: `ai-fail:${payment.id}`, payload: {} } }, null);
    expect((await prisma.aiPurchase.findUniqueOrThrow({ where: { id: started.id } })).status).toBe('PENDING_PAYMENT');
    expect((await resolvePayable('AI_PACKAGE', { referenceId: started.id, userId: customer.id })).amount).toBe(basic.price);
    expect(await walletOf(customer.id)).toMatchObject({ generationCredits: 0 });
  });

  it('wallet and credit history', async () => {
    const intro = await getPackage('INTRO');
    await purchase(customer, intro.id);
    const wallet = await app.inject({ method: 'GET', url: '/api/v1/ai/wallet', headers: await authHeaders(customer) });
    expect(wallet.json()).toMatchObject({ generationCredits: 1, editCredits: 1, introClaimed: true, usage: { generationsToday: 0, dailyGenerationLimit: 20, inProgress: 0, maxInProgress: 2 } });
    const history = await app.inject({ method: 'GET', url: '/api/v1/ai/wallet/transactions', headers: await authHeaders(customer) });
    expect(history.json()).toMatchObject({ total: 1, items: [{ kind: 'GRANT_INTRO', generationDelta: 1, editDelta: 1, packageName: intro.name }] });
  });

  it('refuses purchases (503) when the designer is not configured', async () => {
    useDisabledMode();
    const intro = await getPackage('INTRO');
    const res = await purchase(customer, intro.id);
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe('PROVIDER_NOT_CONFIGURED');
    const packages = (await app.inject({ method: 'GET', url: '/api/v1/ai/packages', headers: await authHeaders(customer) })).json();
    expect(packages.service).toMatchObject({ available: false, mode: 'UNAVAILABLE' });
    expect(packages.items.every((p: { canPurchase: boolean }) => !p.canPurchase)).toBe(true);
    const config = (await app.inject({ method: 'GET', url: '/api/v1/ai/config' })).json();
    expect(config.service.mode).toBe('UNAVAILABLE');
  });

  it('unknown or inactive packages answer 404', async () => {
    const basic = await getPackage('BASIC');
    await prisma.aiPackage.update({ where: { id: basic.id }, data: { active: false } });
    expect((await purchase(customer, basic.id)).statusCode).toBe(404);
    expect((await purchase(customer, '01a1ff22-e2b2-711b-ae6f-000000000000')).statusCode).toBe(404);
  });
});
