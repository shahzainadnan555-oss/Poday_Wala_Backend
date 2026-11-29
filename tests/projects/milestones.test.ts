/**
 * Milestone payment plans, sequential milestone payments, the fixed house rate (single-vendor: all of it is
 * Poday Wala sales revenue), platform-funded discounts and refunds through the payment purpose registry.
 * Staff (PROJECTS) quote and run the job through the admin API.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma, type User } from '../../src/lib/db';
import { flushAfterCommitTasks } from '../../src/modules/projects/deferred';
import { resolvePayable } from '../../src/modules/payments/registry';
import { buildTestApp, createUser, resetDb } from '../helpers';
import {
  accept,
  accountCredit,
  Api,
  customerWithAddress,
  expectLedgerBalanced,
  noticesOf,
  payViaRegistry,
  houseTeam,
  quotationBody,
  refundViaPayments,
  scheduleAndStart,
  submittedProject,
  uploadMedia,
  type BookingView,
} from './helpers';

const milestoneQuote = quotationBody({
  lineItems: [{ type: 'LABOUR', description: 'Garden makeover', quantity: 1, unitPrice: 100_000 }],
  discount: 0,
  paymentPlan: 'MILESTONES',
  milestones: [
    { title: 'Advance', amount: 30_000, dueAfterDays: 0 },
    { title: 'Mid-way', amount: 40_000, dueAfterDays: 3 },
    { title: 'Handover', amount: 30_000, dueAfterDays: 6 },
  ],
});

describe('milestone bookings', () => {
  let app: FastifyInstance;
  let api: Api;
  let customer: User;
  let proUser: User;
  let proId: string;

  beforeAll(async () => {
    app = await buildTestApp();
    api = new Api(app);
  });

  beforeEach(async () => {
    await resetDb();
    customer = (await customerWithAddress()).user;
    const created = await houseTeam();
    proUser = created.user;
    proId = created.profile.id;
  });

  afterAll(async () => {
    await app.close();
  });

  async function bookedMilestoneJob(): Promise<{ bookingId: string; firstMilestoneId: string }> {
    const project = await submittedProject(api, customer);
    const quote = await api.ok<{ id: string }>(proUser, 'POST', `/api/v1/admin/projects/${project.id}/quotation`, milestoneQuote, 201);
    const result = await accept(api, customer, quote.id);
    expect(result.payment.purpose).toBe('MILESTONE');
    return { bookingId: result.booking.id, firstMilestoneId: result.payment.referenceId };
  }

  it('pays milestones in sequence and completes with every revenue record EARNED', async () => {
    const { bookingId, firstMilestoneId } = await bookedMilestoneJob();
    const booking = await prisma.booking.findUniqueOrThrow({ where: { id: bookingId }, include: { milestones: { orderBy: { sequence: 'asc' } } } });
    expect(booking.milestones.map((m) => [m.sequence, m.amount, m.status])).toEqual([
      [1, 30_000, 'AWAITING_PAYMENT'],
      [2, 40_000, 'PENDING'],
      [3, 30_000, 'PENDING'],
    ]);
    expect(booking.milestones[0]?.id).toBe(firstMilestoneId);
    const [m1, m2, m3] = booking.milestones;

    // The BOOKING purpose is refused for milestone plans; later milestones are not payable yet.
    await expect(resolvePayable('BOOKING', { referenceId: bookingId, userId: customer.id })).rejects.toMatchObject({ code: 'USE_MILESTONE_PAYMENT' });
    await expect(resolvePayable('MILESTONE', { referenceId: m2!.id, userId: customer.id })).rejects.toMatchObject({ code: 'CONFLICT' });
    await prisma.milestone.update({ where: { id: m2!.id }, data: { status: 'AWAITING_PAYMENT' } });
    await expect(resolvePayable('MILESTONE', { referenceId: m2!.id, userId: customer.id })).rejects.toMatchObject({ code: 'MILESTONE_SEQUENCE' });
    await prisma.milestone.update({ where: { id: m2!.id }, data: { status: 'PENDING' } });

    await payViaRegistry('MILESTONE', m1!.id, customer.id);
    expect((await prisma.booking.findUniqueOrThrow({ where: { id: bookingId } })).status).toBe('CONFIRMED');
    await scheduleAndStart(api, proUser, bookingId);

    let job = await api.ok<{ milestones: Array<{ id: string; status: string }>; actions: { submittableMilestoneIds: string[] } }>(proUser, 'GET', `/api/v1/admin/bookings/${bookingId}`);
    expect(job.milestones[0]?.status).toBe('IN_PROGRESS');
    expect(job.actions.submittableMilestoneIds).toEqual([m1!.id]);
    expect((job.milestones as unknown as Array<{ canSubmit: boolean }>).map((m) => m.canSubmit)).toEqual([true, false, false]);
    const notPaid = await api.call(proUser, 'POST', `/api/v1/admin/bookings/${bookingId}/milestones/${m2!.id}/submit`, {});
    expect(notPaid.statusCode).toBe(409);

    await api.ok(proUser, 'POST', `/api/v1/admin/bookings/${bookingId}/milestones/${m1!.id}/submit`, { note: 'Advance work done' });
    expect(await noticesOf(customer.id, 'MILESTONE_SUBMITTED')).toHaveLength(1);
    let view = await api.ok<BookingView>(customer, 'POST', `/api/v1/milestones/${m1!.id}/approve`, {});
    expect(view.milestones.map((m) => m.status)).toEqual(['APPROVED', 'AWAITING_PAYMENT', 'PENDING']);
    expect(view.nextPayment).toMatchObject({ purpose: 'MILESTONE', referenceId: m2!.id, amount: 40_000 });
    const perMilestone = view.milestones as unknown as Array<{ canPay: boolean; canApprove: boolean; payment: { referenceId: string } | null }>;
    expect(perMilestone.map((m) => m.canPay)).toEqual([false, true, false]);
    expect(perMilestone[1]?.payment?.referenceId).toBe(m2!.id);
    expect(await noticesOf(customer.id, 'MILESTONE_PAYMENT_DUE')).toHaveLength(1);

    await payViaRegistry('MILESTONE', m2!.id, customer.id);
    job = await api.ok(proUser, 'GET', `/api/v1/admin/bookings/${bookingId}`);
    expect(job.milestones.map((m) => m.status)).toEqual(['APPROVED', 'IN_PROGRESS', 'PENDING']);

    const photo = await uploadMedia(app, proUser, 'COMPLETION_PHOTO');
    await api.ok(proUser, 'POST', `/api/v1/admin/bookings/${bookingId}/complete`, { summary: 'Garden finished.', photoMediaIds: [photo] });
    view = await api.ok<BookingView>(customer, 'GET', `/api/v1/bookings/${bookingId}`);
    expect(view.milestones.map((m) => m.status)).toEqual(['APPROVED', 'SUBMITTED', 'AWAITING_PAYMENT']);
    expect(view.actions.canApproveCompletion).toBe(false);

    const early = await api.call(customer, 'POST', `/api/v1/bookings/${bookingId}/approve-completion`, {});
    expect(early.statusCode).toBe(409);
    expect(early.json()).toMatchObject({ error: { code: 'MILESTONE_PAYMENT_DUE' } });

    await payViaRegistry('MILESTONE', m3!.id, customer.id);
    view = await api.ok<BookingView>(customer, 'POST', `/api/v1/bookings/${bookingId}/approve-completion`, {});
    expect(view.status).toBe('COMPLETED');
    expect(view.paidAmount).toBe(100_000);
    expect(view.milestones.every((m) => m.status === 'APPROVED')).toBe(true);

    const records = await prisma.commissionRecord.findMany({ where: { bookingId }, orderBy: { createdAt: 'asc' } });
    expect(records.map((r) => [r.grossAmount, r.commissionAmount, r.netAmount, r.status])).toEqual([
      [30_000, 30_000, 0, 'EARNED'],
      [40_000, 40_000, 0, 'EARNED'],
      [30_000, 30_000, 0, 'EARNED'],
    ]);
    await expectLedgerBalanced();
    expect(await accountCredit('PROFESSIONAL_PAYABLE')).toBe(0);
    expect(await accountCredit('PLATFORM_COMMISSION_REVENUE')).toBe(100_000);
  });

  it('snapshots the fixed house rate at acceptance whatever commission rules exist', async () => {
    await prisma.commissionRule.create({ data: { name: 'Old rule', scope: 'DEFAULT_SERVICE', rateBps: 500 } });
    const { bookingId, firstMilestoneId } = await bookedMilestoneJob();
    expect((await prisma.booking.findUniqueOrThrow({ where: { id: bookingId } })).commissionRateBps).toBe(10_000);
    await payViaRegistry('MILESTONE', firstMilestoneId, customer.id);
    const record = await prisma.commissionRecord.findFirstOrThrow({ where: { bookingId } });
    expect(record).toMatchObject({ rateBps: 10_000, commissionAmount: 30_000, netAmount: 0 });
    await expectLedgerBalanced();
    expect(proId).toBeTruthy();
  });

  it('books a platform-funded discount, and closes the booking after full refunds', async () => {
    const finance = await createUser({ roles: ['ADMIN'], adminPermissions: ['FINANCE'] });
    const project = await submittedProject(api, customer);
    const quote = await api.ok<{ id: string; total: number }>(proUser, 'POST', `/api/v1/admin/projects/${project.id}/quotation`, quotationBody(), 201);
    const { booking } = await accept(api, customer, quote.id);
    // A 2,000 discount code applied by the payments module: 78,000 collected for an 80,000 booking.
    const payment = await payViaRegistry('BOOKING', booking.id, customer.id, { amount: 78_000 });
    await expectLedgerBalanced();
    expect(await accountCredit('PROFESSIONAL_PAYABLE')).toBe(0);
    expect(await accountCredit('PLATFORM_COMMISSION_REVENUE')).toBe(78_000);
    expect(await accountCredit('GATEWAY_CLEARING')).toBe(-78_000);

    // Partial refund (payments module): ledger unwinds pro rata, the booking stays active.
    await refundViaPayments(payment, 7800, finance.id);
    await expectLedgerBalanced();
    expect(await accountCredit('PLATFORM_COMMISSION_REVENUE')).toBe(78_000 - 7800);
    expect((await prisma.booking.findUniqueOrThrow({ where: { id: booking.id } })).status).toBe('CONFIRMED');
    const notes = await prisma.projectStatusEvent.findMany({ where: { projectId: project.id, note: { contains: 'refunded to the customer' } } });
    expect(notes).toHaveLength(1);

    // Refunding the rest reverses everything and closes the booking and project as REFUNDED.
    await refundViaPayments(await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } }), 78_000 - 7800, finance.id);
    await expectLedgerBalanced();
    const record = await prisma.commissionRecord.findFirstOrThrow({ where: { paymentId: payment.id } });
    expect(record.status).toBe('REVERSED');
    expect(await accountCredit('PROFESSIONAL_PAYABLE')).toBe(0);
    expect(await accountCredit('PLATFORM_COMMISSION_REVENUE')).toBe(0);
    expect(await accountCredit('GATEWAY_CLEARING')).toBe(0);
    expect((await prisma.booking.findUniqueOrThrow({ where: { id: booking.id } })).status).toBe('REFUNDED');
    expect((await prisma.project.findUniqueOrThrow({ where: { id: project.id } })).status).toBe('REFUNDED');
  });

  it('records a late payment for a cancelled booking as owed back to the customer', async () => {
    const project = await submittedProject(api, customer);
    const quote = await api.ok<{ id: string }>(proUser, 'POST', `/api/v1/admin/projects/${project.id}/quotation`, quotationBody(), 201);
    const { booking } = await accept(api, customer, quote.id);
    const payable = await resolvePayable('BOOKING', { referenceId: booking.id, userId: customer.id });
    await api.ok(customer, 'POST', `/api/v1/bookings/${booking.id}/cancel`, { reason: 'Changed my plans' });
    // The provider confirms a payment that was started before the cancellation.
    const { getPaymentPurposeHandler } = await import('../../src/modules/payments/registry');
    const { generateRef } = await import('../../src/lib/refs');
    const late = await prisma.payment.create({
      data: { ref: generateRef('PAY'), payerUserId: customer.id, purpose: 'BOOKING', referenceId: booking.id, amount: payable.amount, method: 'JAZZCASH', provider: 'jazzcash', status: 'SUCCESSFUL', paidAt: new Date() },
    });
    await prisma.$transaction((tx) => getPaymentPurposeHandler('BOOKING').onSucceeded(tx, late));
    await flushAfterCommitTasks();
    await expectLedgerBalanced();
    expect(await accountCredit('CUSTOMER_REFUNDS')).toBe(payable.amount);
    expect(await prisma.commissionRecord.count()).toBe(0);
    expect((await prisma.booking.findUniqueOrThrow({ where: { id: booking.id } })).status).toBe('CANCELLED');
    // A refund request was opened automatically (payments refunds service).
    expect(await prisma.refund.findFirstOrThrow({ where: { paymentId: late.id } })).toMatchObject({ status: 'REQUESTED', amount: payable.amount });
  });
});
