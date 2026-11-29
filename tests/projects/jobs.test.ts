/**
 * Background jobs: quotation expiry, invite expiry, recurring maintenance cycles, completion-approval
 * reminders (never auto-approve). The Poday Wala team invite never expires; staff act through /api/v1/admin.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma, type User } from '../../src/lib/db';
import { runJobOnce, stopJobs } from '../../src/lib/jobs';
import { PROJECT_JOBS } from '../../src/modules/projects/background-jobs';
import { createDueRecurringCycles, expireStaleInvites, sendApprovalReminders } from '../../src/modules/projects/maintenance.service';
import { expireDueQuotations } from '../../src/modules/projects/quotations.service';
import { buildTestApp, createUser, resetDb } from '../helpers';
import { accept, Api, customerWithAddress, houseTeam, noticesOf, payViaRegistry, projectBody, quotationBody, scheduleAndStart, submittedProject, uploadMedia, type BookingView } from './helpers';

const DAY = 86_400_000;

describe('projects background jobs', () => {
  let app: FastifyInstance;
  let api: Api;
  let customer: User;
  let proUser: User;

  beforeAll(async () => {
    app = await buildTestApp();
    api = new Api(app);
  });

  beforeEach(async () => {
    await resetDb();
    customer = (await customerWithAddress()).user;
    proUser = (await houseTeam()).user;
  });

  afterAll(async () => {
    await stopJobs();
    await app.close();
  });

  it('registers its jobs with the job runner', async () => {
    await expect(runJobOnce(PROJECT_JOBS.expireQuotations)).resolves.toBe(true);
    await expect(runJobOnce(PROJECT_JOBS.expireInvites)).resolves.toBe(true);
    await expect(runJobOnce(PROJECT_JOBS.recurringCycles)).resolves.toBe(true);
    await expect(runJobOnce(PROJECT_JOBS.approvalReminders)).resolves.toBe(true);
  });

  it('expires quotations past their validity and reopens the project for quotations', async () => {
    const project = await submittedProject(api, customer);
    const quote = await api.ok<{ id: string }>(proUser, 'POST', `/api/v1/admin/projects/${project.id}/quotation`, quotationBody(), 201);
    await prisma.quotation.update({ where: { id: quote.id }, data: { validUntil: new Date(Date.now() - 60_000) } });
    const accepted = await api.call(customer, 'POST', `/api/v1/quotations/${quote.id}/accept`, {});
    expect(accepted.statusCode).toBe(409);
    expect(accepted.json()).toMatchObject({ error: { code: 'QUOTATION_EXPIRED' } });

    expect(await expireDueQuotations()).toBe(1);
    expect((await prisma.quotation.findUniqueOrThrow({ where: { id: quote.id } })).status).toBe('EXPIRED');
    expect((await prisma.project.findUniqueOrThrow({ where: { id: project.id } })).status).toBe('AWAITING_QUOTATIONS');
    expect(await noticesOf(proUser.id, 'QUOTATION_EXPIRED')).toHaveLength(1); // staff are told
    expect(await expireDueQuotations()).toBe(0);

    // Revising an expired quotation renews it.
    const renewed = await api.ok<{ status: string; isExpired: boolean }>(proUser, 'PUT', `/api/v1/admin/quotations/${quote.id}`, quotationBody());
    expect(renewed).toMatchObject({ status: 'REVISED', isExpired: false });
    expect((await prisma.project.findUniqueOrThrow({ where: { id: project.id } })).status).toBe('QUOTATIONS_RECEIVED');
  });

  it('never expires the Poday Wala team invite, but closes it when the project closes', async () => {
    const project = await submittedProject(api, customer);
    await prisma.projectInvite.updateMany({ where: { projectId: project.id }, data: { createdAt: new Date(Date.now() - 30 * DAY) } });
    expect(await expireStaleInvites()).toBe(0);
    expect((await prisma.projectInvite.findFirstOrThrow({ where: { projectId: project.id } })).status).toBe('INVITED');
    await prisma.project.update({ where: { id: project.id }, data: { status: 'CANCELLED' } });
    expect(await expireStaleInvites()).toBe(1);
  });

  it('creates monthly cycles for recurring maintenance and stops them on request', async () => {
    const maintenance = await prisma.category.findUniqueOrThrow({ where: { slug: 'garden-maintenance' } });
    const gardener = { user: proUser };
    const created = await api.ok<{ project: { id: string } }>(
      customer,
      'POST',
      '/api/v1/projects',
      await projectBody({ title: 'Monthly lawn care', categoryIds: [maintenance.id], submit: true }),
      201,
    );
    const quote = await api.ok<{ id: string; recurring: { visitsPerCycle: number; amountPerCycle: number } }>(
      gardener.user,
      'POST',
      `/api/v1/admin/projects/${created.project.id}/quotation`,
      quotationBody({
        serviceDescription: 'Weekly mowing, edging, weeding and watering checks.',
        lineItems: [{ type: 'LABOUR', description: 'Four visits per month', quantity: 4, unitLabel: 'visit', unitPrice: 3000 }],
        discount: 0,
        isRecurring: true,
        recurrenceInterval: 'MONTHLY',
        visitsPerCycle: 4,
      }),
      201,
    );
    expect(quote.recurring).toMatchObject({ visitsPerCycle: 4, amountPerCycle: 12_000 });
    const { booking, payment } = await accept(api, customer, quote.id);
    expect(payment.purpose).toBe('MILESTONE');
    const stored = await prisma.booking.findUniqueOrThrow({ where: { id: booking.id } });
    expect(stored).toMatchObject({ isRecurring: true, recurrenceInterval: 'MONTHLY', visitsPerCycle: 4, cycleAmount: 12_000, totalAmount: 12_000 });

    await payViaRegistry('MILESTONE', payment.referenceId, customer.id);
    let current = await prisma.booking.findUniqueOrThrow({ where: { id: booking.id } });
    expect(current.status).toBe('CONFIRMED');
    expect(current.nextCycleAt).not.toBeNull();
    expect(await createDueRecurringCycles()).toBe(0); // not due yet

    await prisma.booking.update({ where: { id: booking.id }, data: { nextCycleAt: new Date(Date.now() - 60_000) } });
    expect(await createDueRecurringCycles()).toBe(1);
    current = await prisma.booking.findUniqueOrThrow({ where: { id: booking.id }, include: { milestones: { orderBy: { sequence: 'asc' } } } });
    expect(current.totalAmount).toBe(24_000);
    expect(current.nextCycleAt!.getTime()).toBeGreaterThan(Date.now());
    const month2 = (current as typeof current & { milestones: Array<{ id: string; sequence: number; status: string; title: string; amount: number; cycleStart: Date | null }> }).milestones[1];
    expect(month2).toMatchObject({ sequence: 2, title: 'Month 2', status: 'AWAITING_PAYMENT', amount: 12_000 });
    expect(await noticesOf(customer.id, 'RECURRING_CYCLE_DUE')).toHaveLength(1);

    // Unpaid months do not pile up.
    await prisma.booking.update({ where: { id: booking.id }, data: { nextCycleAt: new Date(Date.now() - 60_000) } });
    expect(await createDueRecurringCycles()).toBe(0);

    const view = await api.ok<BookingView & { recurring: { stoppedAt: string | null; nextCycleAt: string | null } }>(customer, 'POST', `/api/v1/bookings/${booking.id}/stop-recurring`, {});
    expect(view.recurring.stoppedAt).not.toBeNull();
    expect(view.recurring.nextCycleAt).toBeNull();
    expect(view.milestones).toHaveLength(1); // the unpaid future month was removed
    expect(view.totalAmount).toBe(12_000);
    expect(await noticesOf(gardener.user.id, 'RECURRING_STOPPED')).toHaveLength(1); // staff (PROJECTS) are told
    expect(await createDueRecurringCycles()).toBe(0);
  });

  it('reminds the customer to approve completed work, escalates to admins and never auto-approves', async () => {
    const admin = await createUser({ roles: ['ADMIN'], adminPermissions: ['SUPPORT'] });
    const project = await submittedProject(api, customer);
    const quote = await api.ok<{ id: string }>(proUser, 'POST', `/api/v1/admin/projects/${project.id}/quotation`, quotationBody(), 201);
    const { booking } = await accept(api, customer, quote.id);
    await payViaRegistry('BOOKING', booking.id, customer.id);
    await scheduleAndStart(api, proUser, booking.id);
    const photo = await uploadMedia(app, proUser, 'COMPLETION_PHOTO');
    await api.ok(proUser, 'POST', `/api/v1/admin/bookings/${booking.id}/complete`, { summary: 'Done.', photoMediaIds: [photo] });

    expect(await sendApprovalReminders()).toBe(0); // too early
    for (let round = 1; round <= 4; round += 1) {
      await prisma.booking.update({
        where: { id: booking.id },
        data: { completedAt: new Date(Date.now() - 30 * DAY), ...(round > 1 ? { lastApprovalReminderAt: new Date(Date.now() - 10 * DAY) } : {}) },
      });
      expect(await sendApprovalReminders()).toBe(1);
      expect(await sendApprovalReminders()).toBe(0); // not twice in a row
    }
    expect(await noticesOf(customer.id, 'APPROVAL_REMINDER')).toHaveLength(3);
    expect(await noticesOf(admin.id, 'APPROVAL_OVERDUE')).toHaveLength(1);
    await prisma.booking.update({ where: { id: booking.id }, data: { lastApprovalReminderAt: new Date(Date.now() - 10 * DAY) } });
    expect(await sendApprovalReminders()).toBe(0); // reminders stop after escalation
    expect((await prisma.booking.findUniqueOrThrow({ where: { id: booking.id } })).status).toBe('AWAITING_CUSTOMER_APPROVAL');
  });
});
