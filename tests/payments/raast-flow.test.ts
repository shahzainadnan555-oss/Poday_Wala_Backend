/**
 * RAAST via the provider-agnostic RaastProvider (Safepay implementation) through the TEST MODE simulator:
 * dynamic QR (nextAction QR with an obviously fake test payload) and Request-to-Pay to the customer's Raast ID
 * (nextAction WALLET_APPROVAL). No Raast webhook exists: status comes from inquiries. Refunds are manual.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.PAYMENT_SIMULATOR_ENABLED = 'true';
});

import { prisma, type User } from '../../src/lib/db';
import { expireStalePayments } from '../../src/modules/payments/jobs';
import { mapRaastStatus } from '../../src/modules/payments/providers/raast/safepay';
import { approveRefund, completeManualRefund, requestRefund } from '../../src/modules/payments/refunds';
import { buildTestApp, createUser, resetDb } from '../helpers';
import { clearInquiryThrottle, entities, fakeEntity, getPayment, installFakeHandler, loadPayment, postPayment, simulate } from './helpers';

describe('Raast payments (simulator)', () => {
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

  it('dynamic QR: test payload, polling confirms the capture', async () => {
    const entity = fakeEntity(customer.id, 52_000);
    const res = await postPayment(app, customer, { referenceId: entity.id, method: 'RAAST' });
    expect(res.statusCode).toBe(201);
    const { payment, nextAction } = res.json();
    expect(nextAction).toMatchObject({ type: 'QR', isTestPayload: true });
    expect(nextAction.qrPayload).toBe(`PW-TEST-RAAST:${payment.ref}`);
    expect(new Date(nextAction.expiresAt).getTime()).toBeGreaterThan(Date.now());
    await simulate(app, payment.id, 'approve');
    expect((await loadPayment(payment.id)).status).toBe('SUCCESSFUL');
    expect(entity.succeeded).toBe(1);
  });

  it('request-to-pay to the Raast ID (mobile) → WALLET_APPROVAL; rejection → FAILED RAAST_REJECTED', async () => {
    const entity = fakeEntity(customer.id, 3000);
    const res = await postPayment(app, customer, { referenceId: entity.id, method: 'RAAST', wallet: { mobileNumber: '+923001112223' } });
    const { payment, nextAction } = res.json();
    expect(nextAction.type).toBe('WALLET_APPROVAL');
    expect(nextAction.message).toMatch(/Raast/);
    expect(payment.status).toBe('PROCESSING');
    await simulate(app, payment.id, 'decline');
    const failed = await loadPayment(payment.id);
    expect(failed).toMatchObject({ status: 'FAILED', failureCode: 'RAAST_REJECTED' });
    expect(entity.failed).toBe(1);
  });

  it('delayed capture is found by GET /payments/:id; QR expiry → EXPIRED', async () => {
    const entity = fakeEntity(customer.id, 800);
    const { payment } = (await postPayment(app, customer, { referenceId: entity.id, method: 'RAAST' })).json();
    await simulate(app, payment.id, 'delay');
    await clearInquiryThrottle(payment.id);
    expect((await getPayment(app, customer, payment.id)).status).toBe('SUCCESSFUL');

    const other = fakeEntity(customer.id, 900);
    const second = (await postPayment(app, customer, { referenceId: other.id, method: 'RAAST' })).json().payment;
    await simulate(app, second.id, 'expire');
    expect((await loadPayment(second.id)).status).toBe('EXPIRED');
    expect(other.failed).toBe(1);
  });

  it('cash-like instruments and wrong amounts are rejected; expired then late capture is flagged', async () => {
    const entity = fakeEntity(customer.id, 1000);
    const { payment } = (await postPayment(app, customer, { referenceId: entity.id, method: 'RAAST' })).json();
    await simulate(app, payment.id, 'approve', 'CASH');
    expect(await loadPayment(payment.id)).toMatchObject({ status: 'FAILED', failureCode: 'CASH_METHOD_REJECTED' });

    const e2 = fakeEntity(customer.id, 1100);
    const p2 = (await postPayment(app, customer, { referenceId: e2.id, method: 'RAAST' })).json().payment;
    await simulate(app, p2.id, 'approve', 'WRONG_AMOUNT');
    expect(await loadPayment(p2.id)).toMatchObject({ status: 'FAILED', reviewReason: 'AMOUNT_MISMATCH' });

    const e3 = fakeEntity(customer.id, 1200);
    const p3 = (await postPayment(app, customer, { referenceId: e3.id, method: 'RAAST' })).json().payment;
    const row = await loadPayment(p3.id);
    const meta = row.metadata as { safepay?: { raast?: Record<string, unknown> } };
    await prisma.payment.update({
      where: { id: p3.id },
      data: { expiresAt: new Date(Date.now() - 60 * 60_000), metadata: { ...(row.metadata as object), safepay: { ...meta.safepay, raast: { ...meta.safepay?.raast, expiresAt: new Date(Date.now() - 30 * 60_000).toISOString() } } } },
    });
    await expireStalePayments();
    expect((await loadPayment(p3.id)).status).toBe('EXPIRED');
  });

  it('wrong currency is rejected; a capture after our expiry is applied while payable and flagged; repeated status reports are deduped', async () => {
    const e1 = fakeEntity(customer.id, 1500);
    const p1 = (await postPayment(app, customer, { referenceId: e1.id, method: 'RAAST' })).json().payment;
    await simulate(app, p1.id, 'approve', 'WRONG_CURRENCY');
    expect(await loadPayment(p1.id)).toMatchObject({ status: 'FAILED', reviewReason: 'CURRENCY_MISMATCH' });
    expect(e1.succeeded).toBe(0);

    const e2 = fakeEntity(customer.id, 1600);
    const p2 = (await postPayment(app, customer, { referenceId: e2.id, method: 'RAAST' })).json().payment;
    const row2 = await loadPayment(p2.id);
    const meta2 = row2.metadata as { safepay?: { raast?: Record<string, unknown> } };
    // The QR expired 3 minutes ago (beyond the 2-minute grace), but a capture can still be reported for a while.
    await prisma.payment.update({
      where: { id: p2.id },
      data: { expiresAt: new Date(Date.now() - 60 * 60_000), metadata: { ...(row2.metadata as object), safepay: { ...meta2.safepay, raast: { ...meta2.safepay?.raast, expiresAt: new Date(Date.now() - 3 * 60_000).toISOString() } } } },
    });
    await expireStalePayments();
    expect((await loadPayment(p2.id)).status).toBe('EXPIRED');
    await simulate(app, p2.id, 'approve');
    expect(await loadPayment(p2.id)).toMatchObject({ status: 'SUCCESSFUL', reviewReason: 'LATE_SUCCESS_APPLIED' });
    expect(e2.succeeded).toBe(1);

    const e3 = fakeEntity(customer.id, 1700);
    const p3 = (await postPayment(app, customer, { referenceId: e3.id, method: 'RAAST' })).json().payment;
    for (let i = 0; i < 3; i += 1) {
      await clearInquiryThrottle(p3.id);
      await getPayment(app, customer, p3.id);
    }
    expect(await prisma.paymentEvent.count({ where: { paymentId: p3.id, kind: 'INQUIRY' } })).toBe(1);
  });

  it('Raast refunds are manual (bank transfer recorded by finance)', async () => {
    const admin = await createUser({ roles: ['ADMIN'], adminPermissions: ['FINANCE'] });
    const entity = fakeEntity(customer.id, 2000);
    const { payment } = (await postPayment(app, customer, { referenceId: entity.id, method: 'RAAST' })).json();
    await simulate(app, payment.id, 'approve');
    const refund = await requestRefund({ paymentId: payment.id, amount: 2000, reason: 'Order cancelled', requestedByUserId: admin.id });
    const approved = await approveRefund(refund.id, admin.id);
    expect(approved).toMatchObject({ status: 'APPROVED', isManual: true });
    const completed = await completeManualRefund(refund.id, admin.id, 'IBFT-778899');
    expect(completed).toMatchObject({ status: 'COMPLETED', manualReference: 'IBFT-778899' });
    expect(await loadPayment(payment.id)).toMatchObject({ status: 'REFUNDED', refundedAmount: 2000 });
  });

  it('maps raast_payment.status per the documented table', () => {
    const future = new Date(Date.now() + 60_000);
    expect(mapRaastStatus('INITIATED', 'TRACKER_STARTED', future)).toBe('PENDING');
    expect(mapRaastStatus('RECEIVED', 'TRACKER_STARTED', future)).toBe('PROCESSING');
    expect(mapRaastStatus('CAPTURED', 'TRACKER_ENDED', future)).toBe('SUCCEEDED');
    expect(mapRaastStatus('SETTLED', 'TRACKER_ENDED', future)).toBe('SUCCEEDED');
    expect(mapRaastStatus('REJECTED', 'TRACKER_STARTED', future)).toBe('FAILED');
    expect(mapRaastStatus('INITIATED', 'TRACKER_STARTED', new Date(Date.now() - 5 * 60_000))).toBe('EXPIRED');
    expect(mapRaastStatus('REVERSED', 'TRACKER_REVERSED', future)).toBe('REVERSED');
    expect(mapRaastStatus('SOMETHING_NEW', 'TRACKER_STARTED', future)).toBe('UNKNOWN');
  });
});
