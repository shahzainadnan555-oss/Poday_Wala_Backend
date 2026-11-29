/**
 * Easypaisa (REST MA v5, RSA SHA256withRSA) end-to-end through the TEST MODE simulator: requests are signed with
 * our (simulator) merchant key and verified by the emulator; responses are signed by the emulated Easypaisa key
 * and verified by our adapter; IPNs are validated (SSRF-safe) and only trigger our own inquiry.
 */
import { generateKeyPairSync } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.PAYMENT_SIMULATOR_ENABLED = 'true';
});

import { prisma, type User } from '../../src/lib/db';
import { expireStalePayments } from '../../src/modules/payments/jobs';
import { createEasypaisaAdapter, validateEasypaisaIpnUrl } from '../../src/modules/payments/providers/easypaisa/adapter';
import { simulatorTransport } from '../../src/modules/payments/simulator/emulator';
import { simEasypaisaIpnUrl } from '../../src/modules/payments/simulator/actions';
import { simEasypaisaConfig } from '../../src/modules/payments/simulator/keys';
import { applyProviderResult } from '../../src/modules/payments/state';
import { buildTestApp, createUser, resetDb } from '../helpers';
import { clearInquiryThrottle, entities, expectLedgerBalanced, fakeEntity, getPayment, installFakeHandler, loadPayment, postPayment, simulate, waitForWalletSent } from './helpers';

describe('Easypaisa MA payments (simulator)', () => {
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

  async function startPayment(amount = 2500) {
    const entity = fakeEntity(customer.id, amount);
    const res = await postPayment(app, customer, { referenceId: entity.id, method: 'EASYPAISA', wallet: { mobileNumber: '0345 1234567' } });
    expect(res.statusCode).toBe(201);
    expect(res.json().nextAction).toMatchObject({ type: 'WALLET_APPROVAL', provider: 'Easypaisa' });
    expect(res.json().nextAction.message).toMatch(/Easypaisa/);
    const payment = await waitForWalletSent(res.json().payment.id);
    return { entity, payment };
  }

  it('requires the Easypaisa mobile number', async () => {
    const entity = fakeEntity(customer.id, 1000);
    const res = await postPayment(app, customer, { referenceId: entity.id, method: 'EASYPAISA' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.details.fields['wallet.mobileNumber']).toBeTruthy();
  });

  it('successful payment: signed initiate → PIN approval → IPN trigger → signed inquiry PAID/MA → SUCCESSFUL', async () => {
    const { entity, payment } = await startPayment();
    expect(payment.status).toBe('PROCESSING');
    const events = await prisma.paymentEvent.findMany({ where: { paymentId: payment.id }, orderBy: { createdAt: 'asc' } });
    expect(events.some((e) => e.kind === 'INITIATE_RESPONSE' && e.signatureValid === true)).toBe(true);
    expect(events.some((e) => e.kind === 'INQUIRY' && e.signatureValid === true)).toBe(true);
    await simulate(app, payment.id, 'approve');
    const paid = await loadPayment(payment.id);
    expect(paid.status).toBe('SUCCESSFUL');
    expect(entity.succeeded).toBe(1);
    expect(await prisma.paymentEvent.count({ where: { paymentId: payment.id, kind: 'IPN' } })).toBe(1);
    await expectLedgerBalanced();
  });

  it('duplicate IPN is processed once', async () => {
    const { entity, payment } = await startPayment();
    await simulate(app, payment.id, 'delay');
    const url = `/api/v1/payments/callbacks/easypaisa/ipn?url=${encodeURIComponent(simEasypaisaIpnUrl(payment))}`;
    expect((await app.inject({ method: 'GET', url })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url })).statusCode).toBe(200);
    expect((await loadPayment(payment.id)).status).toBe('SUCCESSFUL');
    expect(entity.succeeded).toBe(1);
    expect(await prisma.paymentEvent.count({ where: { paymentId: payment.id, kind: 'IPN' } })).toBe(1);
  });

  it('IPN URLs on other hosts / paths / accounts are rejected (SSRF-safe) without state change', async () => {
    const { payment } = await startPayment();
    for (const bad of [
      'https://evil.example.com/easypay-service/rest/v1/order-status/SIM-EWP-0001/' + payment.ref,
      'http://169.254.169.254/latest/meta-data',
      simEasypaisaIpnUrl(payment).replace('SIM-EWP-0001', 'OTHER-ACCOUNT'),
      simEasypaisaIpnUrl(payment).replace('/easypay-service/rest/', '/admin/'),
      'not a url',
    ]) {
      const res = await app.inject({ method: 'GET', url: `/api/v1/payments/callbacks/easypaisa/ipn?url=${encodeURIComponent(bad)}` });
      expect(res.statusCode).toBe(400);
    }
    expect((await loadPayment(payment.id)).status).toBe('PROCESSING');
    const cfg = simEasypaisaConfig();
    expect(validateEasypaisaIpnUrl(`https://user:pw@${cfg.ipnHost}${cfg.ipnPathPrefix}v1/order-status/${cfg.accountNum}/X1`, { ...cfg, ipnAllowHttp: false })).toMatchObject({ ok: false });
  });

  it('a response signed with the wrong key is not trusted (no state change)', async () => {
    const { entity, payment } = await startPayment();
    await prisma.payment.update({ where: { id: payment.id }, data: { metadata: { ...(payment.metadata as object), sim: { state: 'PAID' } } } });
    const impostor = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const adapter = createEasypaisaAdapter({ config: { ...simEasypaisaConfig(), easypaisaPublicKey: impostor.publicKey }, transport: simulatorTransport, simulated: true });
    const result = await adapter.inquire(await loadPayment(payment.id));
    expect(result.verified).toBe(false);
    expect(result.event.signatureValid).toBe(false);
    const outcome = await applyProviderResult(payment.id, result, adapter);
    expect(outcome.changed).toBe(false);
    expect((await loadPayment(payment.id)).status).toBe('PROCESSING');
    expect(entity.succeeded).toBe(0);
  });

  it('failed payment (low balance, no IPN) → detected by inquiry → FAILED', async () => {
    const { entity, payment } = await startPayment();
    await simulate(app, payment.id, 'decline');
    const failed = await loadPayment(payment.id);
    expect(failed.status).toBe('FAILED');
    expect(failed.failureCode).toBe('INSUFFICIENT_BALANCE');
    expect(entity.failed).toBe(1);
  });

  it('customer does not approve → FAILED; payer cancel in app → CANCELLED_BY_USER', async () => {
    const first = await startPayment();
    await simulate(app, first.payment.id, 'cancel');
    expect((await loadPayment(first.payment.id)).status).toBe('FAILED');
    const second = await startPayment(1200);
    const { authHeaders } = await import('../helpers');
    const res = await app.inject({ method: 'POST', url: `/api/v1/payments/${second.payment.id}/cancel`, headers: await authHeaders(customer) });
    expect(res.json()).toMatchObject({ status: 'FAILED', failureCode: 'CANCELLED_BY_USER' });
  });

  it('delayed confirmation via GET /payments/:id', async () => {
    const { entity, payment } = await startPayment();
    await simulate(app, payment.id, 'delay');
    await clearInquiryThrottle(payment.id);
    expect((await getPayment(app, customer, payment.id)).status).toBe('SUCCESSFUL');
    expect(entity.succeeded).toBe(1);
  });

  it('wrong amount → rejected + flagged; currency is implicit PKR (a non-PKR result is rejected)', async () => {
    const { entity, payment } = await startPayment();
    await simulate(app, payment.id, 'approve', 'WRONG_AMOUNT');
    const flagged = await loadPayment(payment.id);
    expect(flagged).toMatchObject({ status: 'FAILED', failureCode: 'VERIFICATION_MISMATCH', reviewReason: 'AMOUNT_MISMATCH', reviewRequired: true });
    expect(entity.succeeded).toBe(0);

    const second = await startPayment(700);
    const outcome = await applyProviderResult(second.payment.id, {
      status: 'SUCCEEDED',
      verified: true,
      amountMinor: 70_000,
      currency: 'USD',
      reportedRef: second.payment.ref,
      event: { kind: 'INQUIRY', dedupeKey: `test:usd:${second.payment.id}`, payload: {} },
    });
    expect(outcome.flagged).toBe('CURRENCY_MISMATCH');
    expect((await loadPayment(second.payment.id)).status).toBe('FAILED');
  });

  it('PAID with a paymentMode other than MA is never SUCCESSFUL (flagged INSTRUMENT_MISMATCH)', async () => {
    const { entity, payment } = await startPayment();
    const outcome = await applyProviderResult(payment.id, {
      status: 'SUCCEEDED',
      verified: true,
      amountMinor: payment.amount * 100,
      currency: 'PKR',
      reportedRef: payment.ref,
      instrument: 'CC',
      instrumentRejected: true,
      event: { kind: 'INQUIRY', dedupeKey: `test:cc:${payment.id}`, payload: {} },
    });
    expect(outcome.flagged).toBe('INSTRUMENT_MISMATCH');
    expect(await loadPayment(payment.id)).toMatchObject({ status: 'FAILED', failureCode: 'VERIFICATION_MISMATCH', reviewRequired: true });
    expect(entity.succeeded).toBe(0);
  });

  it('OTC (paymentMode OTC + paymentToken) is rejected as cash', async () => {
    const { entity, payment } = await startPayment();
    await simulate(app, payment.id, 'approve', 'CASH');
    const rejected = await loadPayment(payment.id);
    expect(rejected).toMatchObject({ status: 'FAILED', failureCode: 'CASH_METHOD_REJECTED', reviewRequired: true });
    expect(entity.succeeded).toBe(0);
  });

  it('expired payment, then a late PAID IPN → applied while payable, flagged', async () => {
    const { entity, payment } = await startPayment();
    await prisma.payment.update({ where: { id: payment.id }, data: { expiresAt: new Date(Date.now() - 10 * 60_000) } });
    await expireStalePayments();
    expect((await loadPayment(payment.id)).status).toBe('EXPIRED');
    await simulate(app, payment.id, 'approve');
    const late = await loadPayment(payment.id);
    expect(late).toMatchObject({ status: 'SUCCESSFUL', reviewRequired: true, reviewReason: 'LATE_SUCCESS_APPLIED' });
    expect(entity.succeeded).toBe(1);
  });
});
