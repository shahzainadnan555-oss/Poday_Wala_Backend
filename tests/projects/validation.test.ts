/**
 * Validation and state rules: quotation maths, milestone sums, recurring rules, edit scope, submit
 * completeness, cancellation rules (before/after payment, after start, payment in flight).
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma, type User } from '../../src/lib/db';
import { generateRef } from '../../src/lib/refs';
import { computeQuotationTotals, lineTotal } from '../../src/modules/projects/quotations.service';
import { buildTestApp, createUser, getCategory, getCity, resetDb } from '../helpers';
import { accept, Api, completeRequestedRefund, customerWithAddress, houseTeam, noticesOf, payViaRegistry, projectBody, quotationBody, scheduleAndStart, submittedProject } from './helpers';

describe('quotation maths', () => {
  it('rounds line totals half-up with exact integer arithmetic', () => {
    expect(lineTotal(2.5, 45)).toBe(113);
    expect(lineTotal(0.1, 3)).toBe(0);
    expect(lineTotal(0.5, 3)).toBe(2);
    expect(lineTotal(333.333, 3)).toBe(1000);
    expect(lineTotal(1_000_000, 1000)).toBe(1_000_000_000);
  });

  it('splits totals by line type and rejects impossible discounts and zero totals', () => {
    const totals = computeQuotationTotals(
      [
        { type: 'MATERIAL', description: 'Sand', quantity: 2, unitPrice: 18_000 },
        { type: 'OTHER', description: 'Cleanup', quantity: 1, unitPrice: 2000 },
      ],
      1000,
    );
    expect(totals).toMatchObject({ materialCost: 36_000, otherCharges: 2000, subtotal: 38_000, discount: 1000, total: 37_000 });
    expect(() => computeQuotationTotals([{ type: 'LABOUR', description: 'x', quantity: 1, unitPrice: 100 }], 200)).toThrow(/discount/i);
    expect(() => computeQuotationTotals([{ type: 'LABOUR', description: 'x', quantity: 1, unitPrice: 100 }], 100)).toThrow(/more than Rs 0/);
  });
});

describe('projects validation & state rules', () => {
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
    await app.close();
  });

  it('validates quotation input (milestone sums, plan rules, dates)', async () => {
    const project = await submittedProject(api, customer);
    const url = `/api/v1/admin/projects/${project.id}/quotation`;
    const bad = async (body: Record<string, unknown>, field: string) => {
      const response = await api.call(proUser, 'POST', url, quotationBody(body));
      expect(response.statusCode, response.body).toBe(400);
      expect((response.json() as { error: { details: { fields: Record<string, string> } } }).error.details.fields).toHaveProperty(field);
    };
    await bad({ paymentPlan: 'MILESTONES', milestones: [{ title: 'A', amount: 40_000 }, { title: 'B', amount: 30_000 }] }, 'milestones');
    await bad({ paymentPlan: 'MILESTONES', milestones: [{ title: 'Only one', amount: 80_000 }] }, 'milestones');
    await bad({ paymentPlan: 'FULL_UPFRONT', milestones: [{ title: 'A', amount: 40_000 }, { title: 'B', amount: 40_000 }] }, 'milestones');
    await bad({ discount: 100_000 }, 'discount');
    await bad({ isRecurring: true, visitsPerCycle: 4, paymentPlan: 'MILESTONES', milestones: [{ title: 'A', amount: 40_000 }, { title: 'B', amount: 40_000 }] }, 'paymentPlan');
    await bad({ isRecurring: true }, 'visitsPerCycle');
    await bad({ validUntil: '2020-01-01' }, 'validUntil');
    await bad({ proposedStartDate: '2020-01-01' }, 'proposedStartDate');
    await bad({ lineItems: [] }, 'lineItems');
    await bad({ lineItems: [{ type: 'LABOUR', description: 'x', quantity: 1.23456, unitPrice: 100 }] }, 'lineItems.0.quantity');
    const ok = await api.ok<{ total: number; milestones: unknown[] }>(
      proUser,
      'POST',
      url,
      quotationBody({ paymentPlan: 'MILESTONES', milestones: [{ title: 'A', amount: 40_000 }, { title: 'B', amount: 40_000 }] }),
      201,
    );
    expect(ok.total).toBe(80_000);
    const duplicate = await api.call(proUser, 'POST', url, quotationBody());
    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.json()).toMatchObject({ error: { code: 'QUOTATION_EXISTS' } });
  });

  it('validates the project request and requires completeness before submitting', async () => {
    const lahore = await getCity('lahore');
    await prisma.city.update({ where: { id: lahore.id }, data: { status: 'COMING_SOON' } }); // every city is open in the seed
    const comingSoon = await api.ok<{ project: { id: string } }>(customer, 'POST', '/api/v1/projects', await projectBody({ cityId: lahore.id, areaId: undefined }), 201);
    const notAvailable = await api.call(customer, 'POST', `/api/v1/projects/${comingSoon.project.id}/submit`, {});
    expect(notAvailable.statusCode).toBe(400);
    expect(notAvailable.json()).toMatchObject({ error: { code: 'CITY_NOT_AVAILABLE' } });

    const incomplete = await api.ok<{ project: { id: string } }>(customer, 'POST', '/api/v1/projects', await projectBody({ description: 'short', addressText: undefined }), 201);
    const missing = await api.call(customer, 'POST', `/api/v1/projects/${incomplete.project.id}/submit`, {});
    expect(missing.statusCode).toBe(400);
    expect(Object.keys((missing.json() as { error: { details: { fields: object } } }).error.details.fields).sort()).toEqual(['addressText', 'description']);

    const rawalpindi = await getCity('rawalpindi');
    const wrongArea = await api.call(customer, 'POST', '/api/v1/projects', await projectBody({ cityId: rawalpindi.id }));
    expect(wrongArea.statusCode).toBe(400);
    const badBudget = await api.call(customer, 'POST', '/api/v1/projects', await projectBody({ budgetMin: 500_000, budgetMax: 100_000 }));
    expect(badBudget.statusCode).toBe(400);
    const outsidePakistan = await api.call(customer, 'POST', '/api/v1/projects', await projectBody({ lat: 51.5, lng: -0.12 }));
    expect(outsidePakistan.statusCode).toBe(400);
    const maintenance = await getCategory('garden-maintenance');
    const unknownService = await api.call(customer, 'POST', '/api/v1/projects', await projectBody({ serviceIds: [(await prisma.service.findFirstOrThrow({ where: { categoryId: maintenance.id } })).id] }));
    expect(unknownService.statusCode).toBe(400);
  });

  it('allows edits before quotations, locks scope after submission and everything after a quotation', async () => {
    const draft = await api.ok<{ project: { id: string } }>(customer, 'POST', '/api/v1/projects', await projectBody(), 201);
    const maintenance = await getCategory('garden-maintenance');
    const edited = await api.ok<{ categories: Array<{ slug: string }>; title: string }>(customer, 'PATCH', `/api/v1/projects/${draft.project.id}`, {
      title: 'Paving and lawn care',
      categoryIds: [(await getCategory('pavers-hard-landscaping')).id, maintenance.id],
    });
    expect(edited.title).toBe('Paving and lawn care');
    expect(edited.categories.map((c) => c.slug).sort()).toEqual(['garden-maintenance', 'pavers-hard-landscaping']);

    const project = await submittedProject(api, customer);
    const scope = await api.call(customer, 'PATCH', `/api/v1/projects/${project.id}`, { categoryIds: [maintenance.id] });
    expect(scope.statusCode).toBe(409);
    expect(scope.json()).toMatchObject({ error: { code: 'SCOPE_LOCKED' } });
    const description = await api.ok<{ description: string; timeline: Array<{ label: string }> }>(customer, 'PATCH', `/api/v1/projects/${project.id}`, {
      description: 'Interlocking pavers for the front lawn, driveway and side passage.',
      budgetMax: 300_000,
    });
    expect(description.description).toContain('side passage');
    expect(description.timeline.at(-1)?.label).toBe('Update');

    await api.ok(proUser, 'POST', `/api/v1/admin/projects/${project.id}/quotation`, quotationBody(), 201);
    const locked = await api.call(customer, 'PATCH', `/api/v1/projects/${project.id}`, { title: 'Too late' });
    expect(locked.statusCode).toBe(409);
  });

  it('cancels before payment (closing quotations and invites) and refuses after payment', async () => {
    const project = await submittedProject(api, customer);
    const quote = await api.ok<{ id: string }>(proUser, 'POST', `/api/v1/admin/projects/${project.id}/quotation`, quotationBody(), 201);
    const cancelled = await api.ok<{ status: string; cancelledReason: string; actions: { canCancel: boolean } }>(customer, 'POST', `/api/v1/projects/${project.id}/cancel`, { reason: 'Postponed to next year' });
    expect(cancelled).toMatchObject({ status: 'CANCELLED', cancelledReason: 'Postponed to next year', actions: { canCancel: false } });
    expect((await prisma.quotation.findUniqueOrThrow({ where: { id: quote.id } })).status).toBe('REJECTED');
    expect(await noticesOf(proUser.id, 'PROJECT_CANCELLED')).toHaveLength(1); // staff are told
    const again = await api.ok<{ status: string }>(customer, 'POST', `/api/v1/projects/${project.id}/cancel`, { reason: 'Again' });
    expect(again.status).toBe('CANCELLED');
    expect((await api.call(proUser, 'POST', `/api/v1/admin/projects/${project.id}/quotation`, quotationBody())).statusCode).toBe(409);

    const paidProject = await submittedProject(api, customer);
    const paidQuote = await api.ok<{ id: string }>(proUser, 'POST', `/api/v1/admin/projects/${paidProject.id}/quotation`, quotationBody(), 201);
    const { booking } = await accept(api, customer, paidQuote.id);
    await payViaRegistry('BOOKING', booking.id, customer.id);
    const refused = await api.call(customer, 'POST', `/api/v1/projects/${paidProject.id}/cancel`, { reason: 'Changed my mind' });
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ error: { code: 'PROJECT_ALREADY_PAID', details: { bookingId: booking.id } } });
  });

  it('cancels an unpaid booking, turns a paid cancellation into a held refund request, and refuses after work starts', async () => {
    const finance = await createUser({ roles: ['ADMIN'], adminPermissions: ['FINANCE'] });
    const p1 = await submittedProject(api, customer);
    const q1 = await api.ok<{ id: string }>(proUser, 'POST', `/api/v1/admin/projects/${p1.id}/quotation`, quotationBody(), 201);
    const b1 = (await accept(api, customer, q1.id)).booking;
    // A payment in flight blocks cancellation.
    const pending = await prisma.payment.create({
      data: { ref: generateRef('PAY'), payerUserId: customer.id, purpose: 'BOOKING', referenceId: b1.id, amount: 80_000, method: 'EASYPAISA', provider: 'test', status: 'PENDING', expiresAt: new Date(Date.now() + 600_000) },
    });
    const inFlight = await api.call(customer, 'POST', `/api/v1/bookings/${b1.id}/cancel`, { reason: 'Not now' });
    expect(inFlight.json()).toMatchObject({ error: { code: 'PAYMENT_IN_PROGRESS' } });
    await prisma.payment.update({ where: { id: pending.id }, data: { status: 'FAILED' } });
    const unpaid = await api.ok<{ status: string }>(customer, 'POST', `/api/v1/bookings/${b1.id}/cancel`, { reason: 'Not now' });
    expect(unpaid.status).toBe('CANCELLED');
    expect((await prisma.project.findUniqueOrThrow({ where: { id: p1.id } })).status).toBe('CANCELLED');

    const p2 = await submittedProject(api, customer);
    const q2 = await api.ok<{ id: string }>(proUser, 'POST', `/api/v1/admin/projects/${p2.id}/quotation`, quotationBody(), 201);
    const b2 = (await accept(api, customer, q2.id)).booking;
    const paid = await payViaRegistry('BOOKING', b2.id, customer.id);
    const refund = await api.ok<{ status: string; actions: { canCancel: boolean } }>(customer, 'POST', `/api/v1/bookings/${b2.id}/cancel`, { reason: 'Moving house' });
    expect(refund.status).toBe('REFUND_PENDING');
    const held = await prisma.booking.findUniqueOrThrow({ where: { id: b2.id } });
    expect(held.payoutHold).toBe(true);
    expect((await prisma.project.findUniqueOrThrow({ where: { id: p2.id } })).status).toBe('REFUND_PENDING');
    // A real refund request was opened through the payments refunds service (finance notified there).
    const requested = await prisma.refund.findFirstOrThrow({ where: { paymentId: paid.id } });
    expect(requested).toMatchObject({ status: 'REQUESTED', amount: 80_000, requestedByUserId: customer.id });
    expect(await noticesOf(finance.id, 'REFUND_REQUESTED')).toHaveLength(1);
    // Finance completes it → booking and project REFUNDED, commission reversed, payout hold released.
    await completeRequestedRefund(requested.id, finance.id);
    const refunded = await prisma.booking.findUniqueOrThrow({ where: { id: b2.id } });
    expect(refunded).toMatchObject({ status: 'REFUNDED', payoutHold: false });
    expect((await prisma.project.findUniqueOrThrow({ where: { id: p2.id } })).status).toBe('REFUNDED');
    expect((await prisma.commissionRecord.findFirstOrThrow({ where: { bookingId: b2.id } })).status).toBe('REVERSED');

    const p3 = await submittedProject(api, customer);
    const q3 = await api.ok<{ id: string }>(proUser, 'POST', `/api/v1/admin/projects/${p3.id}/quotation`, quotationBody(), 201);
    const b3 = (await accept(api, customer, q3.id)).booking;
    await payViaRegistry('BOOKING', b3.id, customer.id);
    await scheduleAndStart(api, proUser, b3.id);
    const started = await api.call(customer, 'POST', `/api/v1/bookings/${b3.id}/cancel`, { reason: 'Too slow' });
    expect(started.statusCode).toBe(409);
    expect(started.json()).toMatchObject({ error: { code: 'BOOKING_NOT_CANCELLABLE' } });
  });

  it('handles withdraw, re-quote, reject and revise after a decline', async () => {
    const project = await submittedProject(api, customer);
    const quote = await api.ok<{ id: string }>(proUser, 'POST', `/api/v1/admin/projects/${project.id}/quotation`, quotationBody(), 201);
    const withdrawn = await api.ok<{ status: string }>(proUser, 'POST', `/api/v1/admin/quotations/${quote.id}/withdraw`, {});
    expect(withdrawn.status).toBe('WITHDRAWN');
    expect((await prisma.project.findUniqueOrThrow({ where: { id: project.id } })).status).toBe('AWAITING_QUOTATIONS');
    const comparison = await api.ok<{ items: unknown[] }>(customer, 'GET', `/api/v1/projects/${project.id}/quotations`);
    expect(comparison.items).toHaveLength(0);
    const requote = await api.ok<{ id: string; status: string; revision: number }>(proUser, 'POST', `/api/v1/admin/projects/${project.id}/quotation`, quotationBody({ discount: 0 }), 201);
    expect(requote).toMatchObject({ id: quote.id, status: 'REVISED', revision: 2 });
    const rejected = await api.ok<{ status: string; rejectionReason: string }>(customer, 'POST', `/api/v1/quotations/${quote.id}/reject`, { reason: 'Over budget' });
    expect(rejected).toMatchObject({ status: 'REJECTED', rejectionReason: 'Over budget' });
    expect((await api.call(customer, 'POST', `/api/v1/quotations/${quote.id}/accept`, {})).statusCode).toBe(409);
    // The customer declined it: staff send a revision (REJECTED → REVISED).
    const revised = await api.ok<{ status: string; revision: number }>(proUser, 'PUT', `/api/v1/admin/quotations/${quote.id}`, quotationBody());
    expect(revised).toMatchObject({ status: 'REVISED', revision: 3 });

  });

  it('ignores a requested professional and always routes to the Poday Wala team', async () => {
    const created = await api.ok<{ project: { id: string; source: string; targetProfessional: null; actions: { canInvite: boolean } }; matching: { invitedCount: number } }>(
      customer,
      'POST',
      '/api/v1/projects',
      await projectBody({ targetProfessionalId: '0199a1b2-0000-7000-8000-000000000000', submit: true }),
      201,
    );
    expect(created.project).toMatchObject({ source: 'MANUAL', targetProfessional: null, actions: { canInvite: false } });
    expect(created.matching.invitedCount).toBe(1);
    expect((await api.call(customer, 'POST', `/api/v1/projects/${created.project.id}/invite`, { professionalId: '0199a1b2-0000-7000-8000-000000000000' })).statusCode).toBe(404);
  });
});
