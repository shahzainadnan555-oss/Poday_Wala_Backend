/**
 * CARD via Safepay Express Checkout through the TEST MODE simulator: tracker creation, /pay/launch minting a
 * fresh time-based token and redirecting to the (simulated) hosted checkout, X-SFPY-SIGNATURE webhooks
 * (HMAC-SHA512 over the raw body) that only trigger the status inquiry, refunds via the refund API.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.PAYMENT_SIMULATOR_ENABLED = 'true';
});

import { prisma, type User } from '../../src/lib/db';
import { signPageToken } from '../../src/modules/payments/config';
import { expireStalePayments } from '../../src/modules/payments/jobs';
import { readMeta } from '../../src/modules/payments/meta';
import { approveRefund, requestRefund } from '../../src/modules/payments/refunds';
import { simSafepayWebhook } from '../../src/modules/payments/simulator/actions';
import { buildTestApp, createUser, resetDb } from '../helpers';
import { clearInquiryThrottle, entities, expectLedgerBalanced, fakeEntity, getPayment, installFakeHandler, loadPayment, postPayment, simulate } from './helpers';

describe('Card payments via Safepay hosted checkout (simulator)', () => {
  let app: FastifyInstance;
  let customer: User;

  beforeAll(async () => {
    app = await buildTestApp();
    installFakeHandler();
  });
  beforeEach(async () => {
    await resetDb();
    entities.clear();
    customer = await createUser({ phoneVerified: true });
  });
  afterAll(async () => {
    await app.close();
  });

  async function startPayment(amount = 4500) {
    const entity = fakeEntity(customer.id, amount);
    const res = await postPayment(app, customer, { referenceId: entity.id, method: 'CARD' });
    expect(res.statusCode).toBe(201);
    const { payment, nextAction } = res.json();
    expect(nextAction.type).toBe('REDIRECT');
    expect(nextAction.url).toMatch(new RegExp(`/pay/launch/${payment.id}\\?t=`));
    // Launch: fresh TBT → 302 to the hosted checkout (the simulated one) with tracker + tbt + return URLs.
    const launch = await app.inject({ method: 'GET', url: new URL(nextAction.url).pathname + new URL(nextAction.url).search });
    expect(launch.statusCode).toBe(302);
    expect(launch.headers['cache-control']).toBe('no-store');
    const location = new URL(String(launch.headers.location));
    expect(location.pathname).toBe('/pay/simulator/safepay/checkout');
    expect(location.searchParams.get('tracker')).toMatch(/^track_/);
    expect(location.searchParams.get('tbt')).toBeTruthy();
    expect(location.searchParams.get('redirect_url')).toBe(`http://localhost:4000/pay/return/${payment.id}`);
    const checkout = await app.inject({ method: 'GET', url: location.pathname + location.search });
    expect(checkout.statusCode).toBe(200);
    expect(checkout.body).toContain('TEST MODE');
    const row = await loadPayment(payment.id);
    expect(row.providerTxnId).toBe(location.searchParams.get('tracker'));
    expect(readMeta(row).lastLaunchAt).toBeTruthy();
    return { entity, payment: row };
  }

  it('rejects an invalid or missing launch token', async () => {
    const entity = fakeEntity(customer.id, 1000);
    const { payment } = (await postPayment(app, customer, { referenceId: entity.id, method: 'CARD' })).json();
    expect((await app.inject({ method: 'GET', url: `/pay/launch/${payment.id}?t=123.abc` })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: `/pay/launch/${payment.id}` })).statusCode).toBe(403);
  });

  it('successful payment: signed webhook → status inquiry → SUCCESSFUL with the gateway fee', async () => {
    const { entity, payment } = await startPayment();
    const res = await simulate(app, payment.id, 'approve');
    expect(res.statusCode).toBe(303);
    expect(String(res.headers.location)).toContain(`/pay/return/${payment.id}?tracker=`);
    const paid = await loadPayment(payment.id);
    expect(paid.status).toBe('SUCCESSFUL');
    expect(paid.gatewayFee).toBe(Math.round((4500 * 100 * 0.029 + 3000) / 100));
    expect(entity.succeeded).toBe(1);
    const webhook = await prisma.paymentEvent.findFirstOrThrow({ where: { paymentId: payment.id, kind: 'WEBHOOK' } });
    expect(webhook.signatureValid).toBe(true);
    // The return page never shows payment details without a token, and never confirms anything itself.
    const page = await app.inject({ method: 'GET', url: `/pay/return/${payment.id}` });
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain('Returning to Poday Wala');
    expect(page.body).toContain(`podaywala://pay/${payment.id}`);
    expect(page.body).not.toContain('4,500');
    expect(page.headers['content-security-policy']).toContain("default-src 'none'");
    await expectLedgerBalanced();
  });

  it('a declined attempt keeps the payment open (the customer can retry on the hosted page)', async () => {
    const { entity, payment } = await startPayment();
    await simulate(app, payment.id, 'decline');
    const open = await loadPayment(payment.id);
    expect(open.status).toBe('PENDING');
    expect(readMeta(open).lastAttemptFailure?.code).toMatch(/^CARD_/);
    const dto = await getPayment(app, customer, payment.id);
    expect(dto.lastAttemptFailure).toBeTruthy();
    await simulate(app, payment.id, 'approve');
    expect((await loadPayment(payment.id)).status).toBe('SUCCESSFUL');
    expect(entity.succeeded).toBe(1);
  });

  it('cancelled checkout → TRACKER_CANCELLED → FAILED CANCELLED_BY_USER', async () => {
    const { entity, payment } = await startPayment();
    const res = await simulate(app, payment.id, 'cancel');
    expect(String(res.headers.location)).toContain(`/pay/return/${payment.id}/cancelled`);
    const page = await app.inject({ method: 'GET', url: `/pay/return/${payment.id}/cancelled` });
    expect(page.statusCode).toBe(200);
    const failed = await loadPayment(payment.id);
    expect(failed).toMatchObject({ status: 'FAILED', failureCode: 'CANCELLED_BY_USER' });
    expect(entity.failed).toBe(1);
  });

  it('delayed confirmation (webhook lost) → GET /payments/:id inquiry → SUCCESSFUL', async () => {
    const { entity, payment } = await startPayment();
    await simulate(app, payment.id, 'delay');
    expect((await loadPayment(payment.id)).status).toBe('PENDING');
    await clearInquiryThrottle(payment.id);
    expect((await getPayment(app, customer, payment.id)).status).toBe('SUCCESSFUL');
    expect(entity.succeeded).toBe(1);
  });

  it('duplicate webhook delivery is processed once; invalid signatures are rejected with 400', async () => {
    const { entity, payment } = await startPayment();
    await prisma.payment.update({ where: { id: payment.id }, data: { metadata: { ...(payment.metadata as object), sim: { ...readMeta(payment).sim, state: 'PAID' } } } });
    const { body, signature } = simSafepayWebhook(await loadPayment(payment.id), 'payment.succeeded');
    const send = (sig: string, payload = body) =>
      app.inject({ method: 'POST', url: '/api/v1/payments/callbacks/safepay/webhook', headers: { 'content-type': 'application/json', 'x-sfpy-signature': sig }, payload });
    const bad = await send('0'.repeat(128));
    expect(bad.statusCode).toBe(400);
    expect((await loadPayment(payment.id)).status).toBe('PENDING');
    expect((await send(signature, body.replace('"amount":450000', '"amount":1'))).statusCode).toBe(400);
    expect((await send(signature)).statusCode).toBe(200);
    const again = await send(signature);
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ duplicate: true });
    expect(entity.succeeded).toBe(1);
    expect(await prisma.paymentEvent.count({ where: { kind: 'WEBHOOK', signatureValid: false } })).toBe(2);
  });

  it('wrong amount, wrong currency and cash-like instruments are rejected and flagged', async () => {
    for (const scenario of ['WRONG_AMOUNT', 'WRONG_CURRENCY', 'CASH'] as const) {
      const { entity, payment } = await startPayment();
      await simulate(app, payment.id, 'approve', scenario);
      const row = await loadPayment(payment.id);
      expect(row.status).toBe('FAILED');
      expect(row.reviewRequired).toBe(true);
      expect(row.reviewReason).toBe({ WRONG_AMOUNT: 'AMOUNT_MISMATCH', WRONG_CURRENCY: 'CURRENCY_MISMATCH', CASH: 'CASH_METHOD_REJECTED' }[scenario]);
      expect(entity.succeeded).toBe(0);
    }
  });

  it('expired payment and late success after expiry (no longer payable → unapplied + refund requested)', async () => {
    const { entity, payment } = await startPayment();
    await prisma.payment.update({
      where: { id: payment.id },
      data: { expiresAt: new Date(Date.now() - 60 * 60_000), metadata: { ...(payment.metadata as object), lastLaunchAt: new Date(Date.now() - 60 * 60_000).toISOString() } },
    });
    await expireStalePayments();
    expect((await loadPayment(payment.id)).status).toBe('EXPIRED');
    entity.payable = false;
    await simulate(app, payment.id, 'approve');
    const late = await loadPayment(payment.id);
    expect(late).toMatchObject({ status: 'SUCCESSFUL', reviewRequired: true, reviewReason: 'LATE_SUCCESS_UNAPPLIED' });
    expect(await prisma.refund.count({ where: { paymentId: payment.id, status: 'REQUESTED' } })).toBe(1);
  });

  it('refund through the Safepay refund API (partial, then the rest)', async () => {
    const admin = await createUser({ roles: ['ADMIN'], adminPermissions: ['FINANCE'] });
    const { payment } = await startPayment(4000);
    await simulate(app, payment.id, 'approve');
    const partial = await requestRefund({ paymentId: payment.id, amount: 1000, reason: 'Customer asked', requestedByUserId: admin.id });
    const done = await approveRefund(partial.id, admin.id);
    expect(done).toMatchObject({ status: 'COMPLETED', isManual: false });
    expect(await loadPayment(payment.id)).toMatchObject({ status: 'PARTIALLY_REFUNDED', refundedAmount: 1000 });
    const rest = await requestRefund({ paymentId: payment.id, amount: 3000, reason: 'Rest', requestedByUserId: admin.id });
    await approveRefund(rest.id, admin.id);
    expect(await loadPayment(payment.id)).toMatchObject({ status: 'REFUNDED', refundedAmount: 4000 });
    await expectLedgerBalanced();
  });

  it('the simulator pages are 404 when the token is wrong', async () => {
    const { payment } = await startPayment();
    const res = await app.inject({ method: 'GET', url: `/pay/simulator/${payment.id}?t=${signPageToken('launch', payment.id)}` });
    expect(res.statusCode).toBe(403);
  });
});
