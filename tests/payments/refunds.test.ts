/**
 * Refunds: full and partial refunds reverse the capture ledger pro rata (balanced, remainder to the largest
 * line), reduce/reverse commission records, update payment statuses, call onRefunded, never exceed the
 * refundable remainder; manual (bank-side) refunds; admin endpoints and permissions.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.PAYMENT_SIMULATOR_ENABLED = 'true';
});

import { prisma, type User } from '../../src/lib/db';
import { allocateCapped, approveRefund, completeManualRefund, getRefundableAmount, rejectRefund, requestRefund } from '../../src/modules/payments/refunds';
import { authHeaders, buildTestApp, createProfessional, createUser, resetDb } from '../helpers';
import { entities, expectLedgerBalanced, fakeEntity, installFakeHandler, loadPayment, postPayment, simulate } from './helpers';

describe('refunds', () => {
  let app: FastifyInstance;
  let customer: User;
  let admin: User;
  let proUserId: string;

  beforeAll(async () => {
    app = await buildTestApp();
    installFakeHandler();
  });
  beforeEach(async () => {
    await resetDb();
    entities.clear();
    customer = await createUser({ phoneVerified: true });
    admin = await createUser({ roles: ['ADMIN'], adminPermissions: ['FINANCE'] });
    proUserId = (await createProfessional()).user.id;
  });
  afterAll(async () => {
    await app.close();
  });

  /** A paid marketplace payment (Raast) with a 10% commission record for the professional. */
  async function paidPayment(amount: number, method: 'RAAST' | 'CARD' = 'RAAST') {
    const entity = fakeEntity(customer.id, amount, { professionalUserId: proUserId });
    const { payment } = (await postPayment(app, customer, { referenceId: entity.id, method })).json();
    if (method === 'CARD') {
      const { nextAction } = (await postPayment(app, customer, { referenceId: entity.id, method })).json();
      await app.inject({ method: 'GET', url: new URL(nextAction.url).pathname + new URL(nextAction.url).search });
    }
    await simulate(app, payment.id, 'approve');
    expect((await loadPayment(payment.id)).status).toBe('SUCCESSFUL');
    return { entity, paymentId: payment.id as string };
  }

  async function ledgerFor(paymentId: string) {
    return prisma.ledgerEntry.findMany({ where: { transaction: { paymentId } }, include: { transaction: true } });
  }

  it('allocateCapped: proportional, remainder to the largest line, never above a cap', () => {
    expect(allocateCapped(1000, [9000, 1000])).toEqual([900, 100]);
    expect(allocateCapped(7, [5, 3, 2])).toEqual([4, 2, 1]);
    expect(allocateCapped(2, [1, 1, 1])).toEqual([1, 1, 0]);
    expect(allocateCapped(10, [5, 3, 2])).toEqual([5, 3, 2]);
    expect(allocateCapped(50, [5, 3, 2])).toEqual([5, 3, 2]);
  });

  it('partial refund: ledger reversal pro rata (balanced), commission reduced, PARTIALLY_REFUNDED, onRefunded', async () => {
    const { entity, paymentId } = await paidPayment(10_000);
    const refund = await requestRefund({ paymentId, amount: 2_501, reason: 'Part of the work was not done', requestedByUserId: admin.id });
    expect(refund.status).toBe('REQUESTED');
    const approved = await approveRefund(refund.id, admin.id);
    // Raast refunds are bank-side (manual) → record the transfer.
    expect(approved).toMatchObject({ status: 'APPROVED', isManual: true });
    const done = await completeManualRefund(refund.id, admin.id, 'IBFT-1001');
    expect(done.status).toBe('COMPLETED');

    const payment = await loadPayment(paymentId);
    expect(payment).toMatchObject({ status: 'PARTIALLY_REFUNDED', refundedAmount: 2_501 });
    expect(entity.refunded).toBe(1);
    const reversal = (await ledgerFor(paymentId)).filter((e) => e.transaction.type === 'REFUND');
    const byAccount = Object.fromEntries(reversal.map((e) => [e.account, { debit: e.debit, credit: e.credit }]));
    expect(byAccount.GATEWAY_CLEARING).toEqual({ debit: 0, credit: 2_501 });
    // 9,000 / 1,000 split → 2,250.9 / 250.1 → floors 2,250 / 250, remainder 1 to the largest line.
    expect(byAccount.PROFESSIONAL_PAYABLE).toEqual({ debit: 2_251, credit: 0 });
    expect(byAccount.PLATFORM_COMMISSION_REVENUE).toEqual({ debit: 250, credit: 0 });
    const record = await prisma.commissionRecord.findFirstOrThrow({ where: { paymentId } });
    expect(record).toMatchObject({ grossAmount: 7_499, commissionAmount: 750, netAmount: 6_749, status: 'PENDING' });
    expect(await getRefundableAmount(paymentId)).toBe(7_499);
    await expectLedgerBalanced();
    expect(await prisma.notification.count({ where: { userId: customer.id, type: 'REFUND_COMPLETED' } })).toBe(1);
    // Single-vendor: there are no payees to tell about refunds.
    expect(await prisma.notification.count({ where: { userId: proUserId, type: 'REFUND_ISSUED' } })).toBe(0);
  });

  it('full refund reverses every capture line exactly and REVERSES the commission record', async () => {
    const { paymentId } = await paidPayment(10_000);
    const first = await requestRefund({ paymentId, amount: 3_333, reason: 'A', requestedByUserId: admin.id });
    await approveRefund(first.id, admin.id);
    await completeManualRefund(first.id, admin.id, 'REF-1');
    const rest = await requestRefund({ paymentId, amount: 6_667, reason: 'B', requestedByUserId: admin.id });
    await approveRefund(rest.id, admin.id);
    await completeManualRefund(rest.id, admin.id, 'REF-2');
    expect(await loadPayment(paymentId)).toMatchObject({ status: 'REFUNDED', refundedAmount: 10_000 });
    const entries = await ledgerFor(paymentId);
    const net = (account: string) => entries.filter((e) => e.account === account).reduce((s, e) => s + e.debit - e.credit, 0);
    expect(net('GATEWAY_CLEARING')).toBe(0);
    expect(net('PROFESSIONAL_PAYABLE')).toBe(0);
    expect(net('PLATFORM_COMMISSION_REVENUE')).toBe(0);
    expect(await prisma.commissionRecord.findFirstOrThrow({ where: { paymentId } })).toMatchObject({ status: 'REVERSED', grossAmount: 0, netAmount: 0 });
    await expectLedgerBalanced();
  });

  it('a refund can never exceed the refundable remainder (open requests count too)', async () => {
    const { paymentId } = await paidPayment(5_000);
    await expect(requestRefund({ paymentId, amount: 5_001, reason: 'too much', requestedByUserId: admin.id })).rejects.toMatchObject({ code: 'REFUND_EXCEEDS_REMAINDER', statusCode: 409 });
    await requestRefund({ paymentId, amount: 4_000, reason: 'first', requestedByUserId: admin.id });
    await expect(requestRefund({ paymentId, amount: 1_001, reason: 'second', requestedByUserId: admin.id })).rejects.toMatchObject({ code: 'REFUND_EXCEEDS_REMAINDER' });
    await expect(requestRefund({ paymentId, amount: 0, reason: 'zero', requestedByUserId: admin.id })).rejects.toMatchObject({ statusCode: 400 });
    const ok = await requestRefund({ paymentId, amount: 1_000, reason: 'second', requestedByUserId: admin.id });
    const rejected = await rejectRefund(ok.id, admin.id, 'Not eligible');
    expect(rejected.status).toBe('REJECTED');
    expect(await getRefundableAmount(paymentId)).toBe(1_000);
  });

  it('refunds only successful payments', async () => {
    const entity = fakeEntity(customer.id, 1000);
    const { payment } = (await postPayment(app, customer, { referenceId: entity.id, method: 'RAAST' })).json();
    await expect(requestRefund({ paymentId: payment.id, amount: 100, reason: 'x', requestedByUserId: admin.id })).rejects.toMatchObject({ statusCode: 409 });
  });

  it('JazzCash wallet refund through the refund API (simulator merchant MPIN)', async () => {
    const entity = fakeEntity(customer.id, 3_000);
    const res = await postPayment(app, customer, { referenceId: entity.id, method: 'JAZZCASH', wallet: { mobileNumber: '03001234567', cnicLast6: '345678' } });
    const id = res.json().payment.id as string;
    const { waitForWalletSent } = await import('./helpers');
    await waitForWalletSent(id);
    await simulate(app, id, 'approve');
    const refund = await requestRefund({ paymentId: id, amount: 3_000, reason: 'Cancelled', requestedByUserId: admin.id });
    expect(await approveRefund(refund.id, admin.id)).toMatchObject({ status: 'COMPLETED', isManual: false });
    expect(await loadPayment(id)).toMatchObject({ status: 'REFUNDED' });
    expect(await prisma.paymentEvent.count({ where: { paymentId: id, kind: { in: ['REFUND_REQUEST', 'REFUND_RESPONSE'] } } })).toBe(2);
  });

  it('admin endpoints: FINANCE permission required; request → approve → complete', async () => {
    const { paymentId } = await paidPayment(4_000);
    const customerHeaders = await authHeaders(customer);
    expect((await app.inject({ method: 'POST', url: '/api/v1/admin/finance/refunds', headers: customerHeaders, payload: { paymentId, amount: 100, reason: 'x' } })).statusCode).toBe(403);
    const marketing = await createUser({ roles: ['ADMIN'], adminPermissions: ['MARKETING'] });
    expect((await app.inject({ method: 'GET', url: '/api/v1/admin/finance/refunds', headers: await authHeaders(marketing) })).statusCode).toBe(403);
    const headers = await authHeaders(admin);
    const created = await app.inject({ method: 'POST', url: '/api/v1/admin/finance/refunds', headers, payload: { paymentId, amount: 1_000, reason: 'Goodwill' } });
    expect(created.statusCode).toBe(201);
    const refundId = created.json().id as string;
    const approved = await app.inject({ method: 'POST', url: `/api/v1/admin/finance/refunds/${refundId}/approve`, headers });
    expect(approved.json()).toMatchObject({ status: 'APPROVED', isManual: true });
    const completed = await app.inject({ method: 'POST', url: `/api/v1/admin/finance/refunds/${refundId}/complete`, headers, payload: { reference: 'IBFT-9' } });
    expect(completed.json()).toMatchObject({ status: 'COMPLETED', manualReference: 'IBFT-9' });
    const detail = await app.inject({ method: 'GET', url: `/api/v1/admin/finance/payments/${paymentId}`, headers });
    expect(detail.json().refundable).toBe(3_000);
    expect(detail.json().ledger.length).toBe(2);
    expect(JSON.stringify(detail.json().events)).not.toMatch(/pp_Password|SIMULATOR-JAZZCASH-SALT/);
  });
});
