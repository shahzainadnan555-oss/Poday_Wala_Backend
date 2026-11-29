/**
 * Full single-vendor service lifecycle through the admin API (WS2):
 * request → routed to the Poday Wala team → assign → site visit → quotation (server totals) → revise →
 * customer accept → pay (registry) → schedule → team → start → progress with photos (uploaded by a crew login)
 * → milestone → complete → customer approve → review prompt. Also staff notifications and the audit trail.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { prisma, type User } from '../../src/lib/db';
import { buildTestApp, resetDb } from '../helpers';
import { accept, accountCredit, customerWithAddress, expectLedgerBalanced, noticesOf, payViaRegistry, projectBody, quotationBody, type BookingView } from '../projects/helpers';
import { Api, createStaff, uploadMedia } from './helpers';
import { createHouse } from '../helpers';

const milestoneQuote = quotationBody({
  lineItems: [
    { type: 'MATERIAL', description: 'Interlocking pavers 60 mm', quantity: 600.5, unitLabel: 'sq ft', unitPrice: 220 },
    { type: 'LABOUR', description: 'Laying and compacting', quantity: 600.5, unitLabel: 'sq ft', unitPrice: 60 },
  ],
  discount: 140,
  paymentPlan: 'MILESTONES',
  milestones: [
    { title: 'Advance', amount: 100_000, dueAfterDays: 0 },
    { title: 'Handover', amount: 68_000, dueAfterDays: 5 },
  ],
});

describe('admin service lifecycle', () => {
  let app: FastifyInstance;
  let api: Api;
  let customer: User;
  let ops: User;
  let ops2: User;
  let crew: User;
  let projectId: string;
  let quotationId: string;
  let bookingId: string;
  let leadId: string;
  let helperId: string;

  beforeAll(async () => {
    await resetDb();
    app = await buildTestApp();
    api = new Api(app);
    await createHouse();
    customer = (await customerWithAddress()).user;
    ops = await createStaff(['PROJECTS'], { name: 'Ayesha Malik' });
    ops2 = await createStaff(['PROJECTS'], { name: 'Bilal Ahmed' });
    crew = await createStaff(['FIELD_TEAM'], { name: 'Imran Khan' });
  });

  afterAll(async () => {
    await app.close();
  });

  it('routes a submitted request to the Poday Wala team and notifies the customer and staff', async () => {
    const created = await api.ok<{ project: { id: string; status: string; quotation: null; siteVisitAt: null }; matching: unknown }>(
      customer,
      'POST',
      '/api/v1/projects',
      await projectBody({ submit: true }),
      201,
    );
    projectId = created.project.id;
    expect(created.project.status).toBe('AWAITING_QUOTATIONS');
    expect(created.matching).toEqual({ invitedCount: 1, noMatches: false, requestedProfessionalNote: null });
    const invites = await prisma.projectInvite.findMany({ where: { projectId } });
    expect(invites).toHaveLength(1);
    expect(invites[0]?.matchedReason).toBe('Poday Wala team');
    expect(await noticesOf(customer.id, 'SERVICE_REQUEST_RECEIVED')).toHaveLength(1);
    const staffNotice = await noticesOf(ops.id, 'NEW_SERVICE_REQUEST');
    expect(staffNotice).toHaveLength(1);
    expect((staffNotice[0]?.data as { route: string }).route).toBe(`/admin/requests/${projectId}`);
    expect(await noticesOf(crew.id, 'NEW_SERVICE_REQUEST')).toHaveLength(0);

    const inbox = await api.ok<{ items: Array<{ id: string; stage: string; ageHours: number }> }>(ops, 'GET', '/api/v1/admin/projects?stage=NEW');
    expect(inbox.items.map((i) => i.id)).toEqual([projectId]);
    expect(inbox.items[0]?.stage).toBe('NEW');
  });

  it('assigns the request, schedules a site visit and keeps an audit trail', async () => {
    const bad = await api.call(ops, 'POST', `/api/v1/admin/projects/${projectId}/assign`, { staffUserId: crew.id });
    expect(bad.statusCode).toBe(400);
    const assigned = await api.ok<{ assignedStaff: { id: string; name: string } }>(ops, 'POST', `/api/v1/admin/projects/${projectId}/assign`, { staffUserId: ops2.id });
    expect(assigned.assignedStaff).toEqual({ id: ops2.id, name: 'Bilal Ahmed' });
    expect(await noticesOf(ops2.id, 'REQUEST_ASSIGNED')).toHaveLength(1);
    const mine = await api.ok<{ items: Array<{ id: string }> }>(ops2, 'GET', '/api/v1/admin/projects?assignedTo=me');
    expect(mine.items.map((i) => i.id)).toEqual([projectId]);

    const at = new Date(Date.now() + 3 * 3_600_000).toISOString();
    const visit = await api.ok<{ siteVisitAt: string; siteVisitNote: string }>(ops, 'POST', `/api/v1/admin/projects/${projectId}/site-visit`, { at, note: 'Bring the measuring wheel.' });
    expect(visit.siteVisitAt).toBe(at);
    expect(visit.siteVisitNote).toBe('Bring the measuring wheel.');
    expect(await noticesOf(customer.id, 'SITE_VISIT_SCHEDULED')).toHaveLength(1);
    const past = await api.call(ops, 'POST', `/api/v1/admin/projects/${projectId}/site-visit`, { at: new Date(Date.now() - 3 * 86_400_000).toISOString() });
    expect(past.statusCode).toBe(400);
    const customerView = await api.ok<{ siteVisitAt: string | null }>(customer, 'GET', `/api/v1/projects/${projectId}`);
    expect(customerView.siteVisitAt).toBe(at);

    const audit = await prisma.auditLog.findMany({ where: { entityId: projectId }, orderBy: { createdAt: 'asc' } });
    expect(audit.map((a) => a.action)).toEqual(['admin.project.assign', 'admin.project.site_visit']);
    expect(audit[0]?.actorUserId).toBe(ops.id);
  });

  it('sends one quotation with server totals (decimal sq ft quantities) and refuses a second one', async () => {
    const quote = await api.ok<{ id: string; total: number; breakdown: Record<string, number>; label: string; professional: { displayName: string } }>(
      ops,
      'POST',
      `/api/v1/admin/projects/${projectId}/quotation`,
      { ...milestoneQuote, total: 1 },
      201,
    );
    quotationId = quote.id;
    // 600.5 × 220 = 132,110 ; 600.5 × 60 = 36,030 ; − 140 = 168,000
    expect(quote.breakdown).toMatchObject({ materialCost: 132_110, labourCost: 36_030, subtotal: 168_140, discount: 140, total: 168_000 });
    expect(quote.label).toBe('Poday Wala quotation');
    expect(quote.professional.displayName).toBe('Poday Wala');
    const again = await api.call(ops, 'POST', `/api/v1/admin/projects/${projectId}/quotation`, milestoneQuote);
    expect(again.statusCode).toBe(409);
    expect(again.json().error.code).toBe('QUOTATION_EXISTS');

    const notice = await noticesOf(customer.id, 'QUOTATION_RECEIVED');
    expect(notice[0]?.body).toContain('Poday Wala sent your quotation of Rs 168,000');
    expect((notice[0]?.data as { route: string }).route).toBe(`/quotation/${quotationId}`);

    const project = await api.ok<{ status: string; quotation: { id: string; total: number; route: string }; nextAction: { code: string; route: string } }>(customer, 'GET', `/api/v1/projects/${projectId}`);
    expect(project.status).toBe('QUOTATIONS_RECEIVED');
    expect(project.quotation).toMatchObject({ id: quotationId, total: 168_000, route: `/quotation/${quotationId}` });
    expect(project.nextAction).toMatchObject({ code: 'REVIEW_QUOTATIONS', route: `/quotation/${quotationId}` });
    const compare = await api.ok<{ items: unknown[]; summary: Record<string, number> }>(customer, 'GET', `/api/v1/projects/${projectId}/quotations`);
    expect(compare.items).toHaveLength(1);
    expect(compare.summary).toEqual({ totalCount: 1, activeCount: 1 });
  });

  it('revises the quotation after the customer declines it', async () => {
    await api.ok(customer, 'POST', `/api/v1/quotations/${quotationId}/reject`, { reason: 'The price is higher than my budget' });
    expect(await noticesOf(ops.id, 'QUOTATION_REJECTED')).toHaveLength(1);
    const revised = await api.ok<{ revision: number; status: string; total: number }>(
      ops,
      'PUT',
      `/api/v1/admin/quotations/${quotationId}`,
      { ...milestoneQuote, discount: 8140, milestones: [{ title: 'Advance', amount: 100_000, dueAfterDays: 0 }, { title: 'Handover', amount: 60_000, dueAfterDays: 5 }] },
    );
    expect(revised).toMatchObject({ revision: 2, status: 'REVISED', total: 160_000 });
    expect(await prisma.quotationRevision.count({ where: { quotationId } })).toBe(2);
    const detail = await api.ok<{ quotationHistory: Array<{ revisions: unknown[] }>; actions: { canRevise: boolean } }>(ops, 'GET', `/api/v1/admin/projects/${projectId}`);
    expect(detail.quotationHistory[0]?.revisions).toHaveLength(2);
    expect(detail.actions.canRevise).toBe(true);
  });

  it('customer accepts and pays the first milestone; staff are told; all of it is sales revenue', async () => {
    const result = await accept(api, customer, quotationId);
    bookingId = result.booking.id;
    expect(result.payment.purpose).toBe('MILESTONE');
    const staffNotice = await noticesOf(ops.id, 'QUOTATION_ACCEPTED');
    expect((staffNotice[0]?.data as { route: string }).route).toBe(`/admin/jobs/${bookingId}`);
    await payViaRegistry('MILESTONE', result.payment.referenceId, customer.id);
    expect((await prisma.booking.findUniqueOrThrow({ where: { id: bookingId } })).status).toBe('CONFIRMED');
    expect(await noticesOf(ops.id, 'BOOKING_PAYMENT_RECEIVED')).toHaveLength(1);
    await expectLedgerBalanced();
    expect(await accountCredit('PLATFORM_COMMISSION_REVENUE')).toBe(100_000);
    expect(await accountCredit('PROFESSIONAL_PAYABLE')).toBe(0);
    const board = await api.ok<{ items: Array<{ id: string; stage: string }> }>(ops, 'GET', '/api/v1/admin/bookings?stage=TO_SCHEDULE');
    expect(board.items.map((b) => b.id)).toEqual([bookingId]);
  });

  it('creates the crew, schedules the job and assigns the team', async () => {
    const lead = await api.ok<{ id: string }>(ops, 'POST', '/api/v1/admin/team', { name: 'Imran Khan', phone: '03001234567', roleTitle: 'Crew lead', categoryIds: [], userId: crew.id }, 201);
    const helper = await api.ok<{ id: string }>(ops, 'POST', '/api/v1/admin/team', { name: 'Asif Gardener', roleTitle: 'Gardener', categoryIds: [] }, 201);
    leadId = lead.id;
    helperId = helper.id;
    // The crew member cannot work on it before being assigned.
    expect((await api.call(crew, 'POST', `/api/v1/admin/bookings/${bookingId}/start`, {})).statusCode).toBe(403);
    expect((await api.call(crew, 'GET', `/api/v1/admin/bookings/${bookingId}`)).statusCode).toBe(403);

    const start = new Date(Date.now() + 86_400_000);
    const scheduled = await api.ok<{ status: string; scheduledStart: string }>(ops, 'POST', `/api/v1/admin/bookings/${bookingId}/schedule`, {
      scheduledStart: start.toISOString(),
      scheduledEnd: new Date(start.getTime() + 2 * 86_400_000).toISOString(),
    });
    expect(scheduled.status).toBe('SCHEDULED');
    const team = await api.ok<{ team: { lead: { id: string; firstName: string }; members: unknown[] } }>(ops, 'PUT', `/api/v1/admin/bookings/${bookingId}/team`, { leadTeamMemberId: leadId, memberIds: [helperId, leadId] });
    expect(team.team.lead).toMatchObject({ id: leadId, firstName: 'Imran' });
    expect(team.team.members).toHaveLength(2);
    const teamNotice = await noticesOf(customer.id, 'TEAM_ASSIGNED');
    expect(teamNotice[0]?.body).toContain('Imran');
    expect(await noticesOf(crew.id, 'JOB_ASSIGNED')).toHaveLength(1);

    const view = await api.ok<{ team: { lead: { firstName: string } | null; memberCount: number } }>(customer, 'GET', `/api/v1/bookings/${bookingId}`);
    expect(view.team).toEqual({ lead: { firstName: 'Imran', photoUrl: null }, memberCount: 2 });
    const project = await api.ok<{ assignedTeamLead: { firstName: string } | null }>(customer, 'GET', `/api/v1/projects/${projectId}`);
    expect(project.assignedTeamLead).toEqual({ firstName: 'Imran' });

    const calendar = await api.ok<{ items: Array<{ bookingId: string }>; siteVisits: Array<{ projectId: string }> }>(ops, 'GET', '/api/v1/admin/calendar');
    expect(calendar.items.map((i) => i.bookingId)).toContain(bookingId);
    expect(calendar.siteVisits.map((v) => v.projectId)).toContain(projectId);
    const byMember = await api.ok<{ items: Array<{ bookingId: string }> }>(ops, 'GET', `/api/v1/admin/calendar?teamMemberId=${helperId}`);
    expect(byMember.items.map((i) => i.bookingId)).toEqual([bookingId]);
  });

  it('lets the assigned crew login start, post progress with its own photos and submit the milestone', async () => {
    const myJobs = await api.ok<{ items: Array<{ id: string }>; linkedTeamMember: boolean }>(crew, 'GET', '/api/v1/admin/my-jobs');
    expect(myJobs.items.map((j) => j.id)).toEqual([bookingId]);
    expect(myJobs.linkedTeamMember).toBe(true);
    // Crew logins cannot use office routes.
    expect((await api.call(crew, 'GET', '/api/v1/admin/projects')).statusCode).toBe(403);
    expect((await api.call(crew, 'POST', `/api/v1/admin/bookings/${bookingId}/schedule`, {})).statusCode).toBe(403);

    const crewView = await api.ok<{ actions: { canSchedule: boolean; canCancel: boolean }; notes: unknown[]; paymentRecords: unknown[] }>(crew, 'GET', `/api/v1/admin/bookings/${bookingId}`);
    expect(crewView.actions.canSchedule).toBe(false);
    expect(crewView.actions.canCancel).toBe(false);
    expect(crewView.paymentRecords).toEqual([]);

    const started = await api.ok<{ status: string }>(crew, 'POST', `/api/v1/admin/bookings/${bookingId}/start`, {});
    expect(started.status).toBe('IN_PROGRESS');
    expect(await noticesOf(customer.id, 'JOB_STARTED')).toHaveLength(1);

    const photo = await uploadMedia(app, crew, 'PROGRESS_PHOTO');
    const foreign = await uploadMedia(app, ops, 'PROGRESS_PHOTO');
    expect((await api.call(crew, 'POST', `/api/v1/admin/bookings/${bookingId}/progress`, { title: 'Base ready', photoMediaIds: [foreign] })).statusCode).toBe(400);
    const progressed = await api.ok<{ progressUpdates: Array<{ title: string; photos: unknown[] }> }>(crew, 'POST', `/api/v1/admin/bookings/${bookingId}/progress`, { title: 'Base ready', body: 'Compacted.', percentComplete: 40, photoMediaIds: [photo] }, 201);
    expect(progressed.progressUpdates[0]).toMatchObject({ title: 'Base ready' });
    expect(progressed.progressUpdates[0]?.photos).toHaveLength(1);
    const update = await prisma.progressUpdate.findFirstOrThrow({ where: { bookingId, title: 'Base ready' } });
    expect(update.authorUserId).toBe(crew.id);

    const milestones = await prisma.milestone.findMany({ where: { bookingId }, orderBy: { sequence: 'asc' } });
    await api.ok(crew, 'POST', `/api/v1/admin/bookings/${bookingId}/milestones/${milestones[0]!.id}/submit`, { note: 'Advance work done' });
    expect(await noticesOf(customer.id, 'MILESTONE_SUBMITTED')).toHaveLength(1);
    const view = await api.ok<BookingView>(customer, 'POST', `/api/v1/milestones/${milestones[0]!.id}/approve`, {});
    expect(view.milestones.map((m) => m.status)).toEqual(['APPROVED', 'AWAITING_PAYMENT']);
    await payViaRegistry('MILESTONE', milestones[1]!.id, customer.id);
  });

  it('completes with photos; the customer approves; the review prompt goes out', async () => {
    const photo = await uploadMedia(app, crew, 'COMPLETION_PHOTO');
    expect((await api.call(crew, 'POST', `/api/v1/admin/bookings/${bookingId}/complete`, { summary: 'Done', photoMediaIds: [] })).statusCode).toBe(400);
    const done = await api.ok<{ status: string }>(crew, 'POST', `/api/v1/admin/bookings/${bookingId}/complete`, { summary: 'Driveway finished.', photoMediaIds: [photo] });
    expect(done.status).toBe('AWAITING_CUSTOMER_APPROVAL');
    const approved = await api.ok<BookingView>(customer, 'POST', `/api/v1/bookings/${bookingId}/approve-completion`, {});
    expect(approved.status).toBe('COMPLETED');
    const prompt = await noticesOf(customer.id, 'REVIEW_PROMPT');
    expect(prompt[0]?.body).toContain("Poday Wala's service");
    expect(await noticesOf(ops.id, 'COMPLETION_APPROVED')).toHaveLength(1);
    await expectLedgerBalanced();
    expect(await accountCredit('PLATFORM_COMMISSION_REVENUE')).toBe(160_000);

    const actions = (await prisma.auditLog.findMany({ where: { entityId: bookingId }, orderBy: { createdAt: 'asc' } })).map((a) => a.action);
    expect(actions).toEqual(expect.arrayContaining(['admin.booking.schedule', 'admin.booking.team', 'admin.booking.start', 'admin.booking.progress', 'admin.booking.milestone_submit', 'admin.booking.complete']));
    const board = await api.ok<{ items: Array<{ id: string; stage: string }> }>(ops, 'GET', '/api/v1/admin/bookings?stage=DONE');
    expect(board.items[0]).toMatchObject({ id: bookingId, stage: 'DONE' });
  });

  it('declines a request Poday Wala cannot serve', async () => {
    const other = await api.ok<{ project: { id: string } }>(customer, 'POST', '/api/v1/projects', await projectBody({ submit: true, title: 'Rooftop pool' }), 201);
    const id = other.project.id;
    expect((await api.call(ops, 'POST', `/api/v1/admin/projects/${id}/decline`, { reason: 'x' })).statusCode).toBe(400);
    const declined = await api.ok<{ status: string; cancelledReason: string }>(ops, 'POST', `/api/v1/admin/projects/${id}/decline`, { reason: 'We do not build pools.' });
    expect(declined).toMatchObject({ status: 'CANCELLED', cancelledReason: 'We do not build pools.' });
    expect(await noticesOf(customer.id, 'REQUEST_DECLINED')).toHaveLength(1);
    const again = await api.call(ops, 'POST', `/api/v1/admin/projects/${id}/decline`, { reason: 'We do not build pools.' });
    expect(again.statusCode).toBe(409);
    expect(again.json().error.code).toBe('INVALID_TRANSITION');
    expect((await api.call(ops, 'POST', `/api/v1/admin/projects/${id}/quotation`, quotationBody())).statusCode).toBe(409);
  });
});
