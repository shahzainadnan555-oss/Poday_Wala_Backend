/**
 * JazzCash (REST wallet v2.0) end-to-end through the TEST MODE simulator: every callback is signed with the
 * real pp_SecureHash algorithm (simulator salt) and goes through the real IPN route, hash check, status
 * inquiry (emulated JazzCash API, signed responses) and applyProviderResult().
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.PAYMENT_SIMULATOR_ENABLED = 'true';
});

import { prisma, type User } from '../../src/lib/db';
import { readMeta } from '../../src/modules/payments/meta';
import { computeJazzcashHash } from '../../src/modules/payments/providers/jazzcash/hash';
import { simJazzcashResultFields } from '../../src/modules/payments/simulator/actions';
import { SIM_JAZZCASH } from '../../src/modules/payments/simulator/keys';
import { expireStalePayments } from '../../src/modules/payments/jobs';
import { buildTestApp, createUser, resetDb } from '../helpers';
import { clearInquiryThrottle, entities, expectLedgerBalanced, fakeEntity, getPayment, installFakeHandler, loadPayment, postPayment, simulate, waitFor, waitForWalletSent } from './helpers';

const WALLET = { mobileNumber: '03001234567', cnicLast6: '345678' };

describe('JazzCash wallet payments (simulator)', () => {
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

  async function startPayment(amount = 1500) {
    const entity = fakeEntity(customer.id, amount);
    const res = await postPayment(app, customer, { referenceId: entity.id, method: 'JAZZCASH', wallet: WALLET });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.nextAction.type).toBe('WALLET_APPROVAL');
    expect(body.nextAction.simulatorUrl).toContain('/pay/simulator/');
    expect(body.payment.isSimulated).toBe(true);
    expect(body.payment.amount).toBe(amount);
    const payment = await waitForWalletSent(body.payment.id);
    return { entity, payment };
  }

  it('successful payment: wallet request → approval → signed IPN → inquiry → SUCCESSFUL once, invoice + ledger', async () => {
    const { entity, payment } = await startPayment();
    expect(payment.status).toBe('PROCESSING');
    expect(payment.providerRef).toBe(payment.ref.replace(/-/g, ''));
    // The wallet secret is never kept after the request was sent.
    expect(readMeta(payment).wallet?.enc).toBeUndefined();
    expect(JSON.stringify(payment.metadata)).not.toContain('345678');

    const res = await simulate(app, payment.id, 'approve');
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('TEST MODE');
    const paid = await loadPayment(payment.id);
    expect(paid.status).toBe('SUCCESSFUL');
    expect(paid.providerTxnId).toMatch(/^\d{12}$/);
    expect(entity.succeeded).toBe(1);
    const dto = await getPayment(app, customer, payment.id);
    expect(dto.invoiceId).toBeTruthy();
    expect(await prisma.invoice.count({ where: { paymentId: payment.id } })).toBe(1);
    const events = await prisma.paymentEvent.findMany({ where: { paymentId: payment.id } });
    expect(events.some((e) => e.kind === 'IPN' && e.signatureValid === true)).toBe(true);
    // Secrets never stored in events.
    expect(JSON.stringify(events.map((e) => e.payload))).not.toContain(SIM_JAZZCASH.password);
    expect(await prisma.notification.count({ where: { userId: customer.id, type: 'PAYMENT_SUCCEEDED' } })).toBe(1);
    await expectLedgerBalanced();
  });

  it('duplicate IPN is processed once', async () => {
    const { entity, payment } = await startPayment();
    await prisma.payment.update({ where: { id: payment.id }, data: { metadata: { ...(payment.metadata as object), sim: { state: 'PAID' } } } });
    const fields = simJazzcashResultFields(await loadPayment(payment.id), { state: 'PAID' }, true);
    for (let i = 0; i < 2; i += 1) {
      const res = await app.inject({ method: 'POST', url: '/api/v1/payments/callbacks/jazzcash/ipn', headers: { 'content-type': 'application/json' }, payload: JSON.stringify(fields) });
      expect(res.statusCode).toBe(200);
      expect(res.json().pp_ResponseCode).toBe('000');
    }
    expect((await loadPayment(payment.id)).status).toBe('SUCCESSFUL');
    expect(entity.succeeded).toBe(1);
    const ipnEvents = await prisma.paymentEvent.count({ where: { paymentId: payment.id, kind: 'IPN' } });
    expect(ipnEvents).toBe(1);
  });

  it('invalid signature is rejected without any state change', async () => {
    const { entity, payment } = await startPayment();
    const fields = simJazzcashResultFields(payment, { state: 'PAID' }, true);
    const tampered = { ...fields, pp_ResponseCode: '000', pp_Amount: '1' };
    const res = await app.inject({ method: 'POST', url: '/api/v1/payments/callbacks/jazzcash/ipn', headers: { 'content-type': 'application/json' }, payload: JSON.stringify(tampered) });
    expect(res.statusCode).toBe(400);
    const wrongPassword: Record<string, string> = { ...fields, pp_Password: 'nope' };
    wrongPassword.pp_SecureHash = computeJazzcashHash(SIM_JAZZCASH.integritySalt, wrongPassword);
    expect((await app.inject({ method: 'POST', url: '/api/v1/payments/callbacks/jazzcash/ipn', payload: wrongPassword })).statusCode).toBe(400);
    const after = await loadPayment(payment.id);
    expect(after.status).toBe('PROCESSING');
    expect(entity.succeeded).toBe(0);
    expect(await prisma.paymentEvent.count({ where: { paymentId: payment.id, signatureValid: false, processingError: 'INVALID_SIGNATURE' } })).toBe(2);
  });

  it('failed payment (low balance) → FAILED with a friendly message, onFailed called', async () => {
    const { entity, payment } = await startPayment();
    await simulate(app, payment.id, 'decline');
    const failed = await loadPayment(payment.id);
    expect(failed.status).toBe('FAILED');
    expect(failed.failureCode).toBe('INSUFFICIENT_BALANCE');
    expect(failed.failureMessage).toMatch(/balance/i);
    expect(entity.failed).toBe(1);
    expect(entity.succeeded).toBe(0);
  });

  it('customer rejects the prompt (code 112) → FAILED CANCELLED_BY_USER', async () => {
    const { payment } = await startPayment();
    await simulate(app, payment.id, 'cancel');
    const failed = await loadPayment(payment.id);
    expect(failed.status).toBe('FAILED');
    expect(failed.failureCode).toBe('CANCELLED_BY_USER');
  });

  it('payer cancels in the app → FAILED CANCELLED_BY_USER; other users cannot cancel it', async () => {
    const { entity, payment } = await startPayment();
    const other = await createUser();
    const { authHeaders } = await import('../helpers');
    expect((await app.inject({ method: 'POST', url: `/api/v1/payments/${payment.id}/cancel`, headers: await authHeaders(other) })).statusCode).toBe(404);
    const res = await app.inject({ method: 'POST', url: `/api/v1/payments/${payment.id}/cancel`, headers: await authHeaders(customer) });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'FAILED', failureCode: 'CANCELLED_BY_USER' });
    expect(entity.failed).toBe(1);
    expect((await app.inject({ method: 'POST', url: `/api/v1/payments/${payment.id}/cancel`, headers: await authHeaders(customer) })).statusCode).toBe(409);
  });

  it('delayed confirmation: approved without notification → GET /payments/:id inquires → SUCCESSFUL', async () => {
    const { entity, payment } = await startPayment();
    await simulate(app, payment.id, 'delay');
    expect((await loadPayment(payment.id)).status).toBe('PROCESSING');
    await clearInquiryThrottle(payment.id);
    const dto = await getPayment(app, customer, payment.id);
    expect(dto.status).toBe('SUCCESSFUL');
    expect(entity.succeeded).toBe(1);
  });

  it('incorrect amount reported → rejected and flagged for finance (never SUCCESSFUL)', async () => {
    const admin = await createUser({ roles: ['ADMIN'], adminPermissions: ['FINANCE'] });
    const { entity, payment } = await startPayment();
    await simulate(app, payment.id, 'approve', 'WRONG_AMOUNT');
    const flagged = await loadPayment(payment.id);
    expect(flagged.status).toBe('FAILED');
    expect(flagged.failureCode).toBe('VERIFICATION_MISMATCH');
    expect(flagged.reviewRequired).toBe(true);
    expect(flagged.reviewReason).toBe('AMOUNT_MISMATCH');
    expect(entity.succeeded).toBe(0);
    expect(await prisma.notification.count({ where: { userId: admin.id, type: 'PAYMENT_REVIEW_REQUIRED' } })).toBe(1);
    // A later contradicting success report is never auto-applied.
    await clearInquiryThrottle(payment.id);
    await getPayment(app, customer, payment.id);
    expect((await loadPayment(payment.id)).status).toBe('FAILED');
  });

  it('wrong currency reported → rejected and flagged', async () => {
    const { entity, payment } = await startPayment();
    await simulate(app, payment.id, 'approve', 'WRONG_CURRENCY');
    const flagged = await loadPayment(payment.id);
    expect(flagged.status).toBe('FAILED');
    expect(flagged.reviewReason).toBe('CURRENCY_MISMATCH');
    expect(entity.succeeded).toBe(0);
  });

  it('OTC / cash report (code 124, pp_TxnType OTC) → rejected as CASH_METHOD_REJECTED and logged', async () => {
    const { entity, payment } = await startPayment();
    await simulate(app, payment.id, 'approve', 'CASH');
    const rejected = await loadPayment(payment.id);
    expect(rejected.status).toBe('FAILED');
    expect(rejected.failureCode).toBe('CASH_METHOD_REJECTED');
    expect(rejected.reviewRequired).toBe(true);
    expect(entity.succeeded).toBe(0);
    expect(await prisma.paymentEvent.count({ where: { paymentId: payment.id, processingError: 'CASH_METHOD_REJECTED' } })).toBeGreaterThanOrEqual(1);
  });

  it('expired payment → EXPIRED + onFailed; a late success while still payable is applied and flagged', async () => {
    const { entity, payment } = await startPayment();
    await prisma.payment.update({ where: { id: payment.id }, data: { expiresAt: new Date(Date.now() - 60 * 60_000) } });
    await expireStalePayments();
    const expired = await loadPayment(payment.id);
    expect(expired.status).toBe('EXPIRED');
    expect(entity.failed).toBe(1);
    expect(expired.nextInquiryAt).not.toBeNull(); // late checks keep running
    await simulate(app, payment.id, 'approve');
    const late = await loadPayment(payment.id);
    expect(late.status).toBe('SUCCESSFUL');
    expect(late.reviewRequired).toBe(true);
    expect(late.reviewReason).toBe('LATE_SUCCESS_APPLIED');
    expect(entity.succeeded).toBe(1);
  });

  it('late success when the item is no longer payable → booked as unapplied, refund requested, flagged', async () => {
    const { entity, payment } = await startPayment();
    await prisma.payment.update({ where: { id: payment.id }, data: { expiresAt: new Date(Date.now() - 60 * 60_000) } });
    await expireStalePayments();
    entity.payable = false;
    await simulate(app, payment.id, 'approve');
    const late = await loadPayment(payment.id);
    expect(late.status).toBe('SUCCESSFUL');
    expect(late.reviewReason).toBe('LATE_SUCCESS_UNAPPLIED');
    expect(entity.succeeded).toBe(0);
    const refund = await prisma.refund.findFirstOrThrow({ where: { paymentId: payment.id } });
    expect(refund).toMatchObject({ status: 'REQUESTED', amount: late.amount });
    const entries = await prisma.ledgerEntry.findMany({ where: { transaction: { paymentId: payment.id } } });
    expect(entries.find((e) => e.account === 'CUSTOMER_REFUNDS')?.credit).toBe(late.amount);
    expect(await prisma.invoice.count({ where: { paymentId: payment.id } })).toBe(0);
    await expectLedgerBalanced();
  });

  it('expiry without provider contact: PENDING payment past its deadline is EXPIRED', async () => {
    const entity = fakeEntity(customer.id, 900);
    const res = await postPayment(app, customer, { referenceId: entity.id, method: 'CARD' });
    const id = res.json().payment.id as string;
    await prisma.payment.update({ where: { id }, data: { expiresAt: new Date(Date.now() - 60_000) } });
    await expireStalePayments();
    await waitFor(() => loadPayment(id), (p) => p.status === 'EXPIRED');
    expect(entity.failed).toBe(1);
  });
});
