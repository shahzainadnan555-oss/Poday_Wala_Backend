/**
 * Support: complaints, disputes (involved parties only, booking + project DISPUTED, money held, payments
 * blocked), replies, internal notes, and resolution through the support service (used by /admin/support).
 * SINGLE-VENDOR: the booking is quoted and run by the house team (staff), never by a seller.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma, type User } from '../../src/lib/db';
import { postHouseProgress } from '../../src/modules/projects/bookings.service';
import { resolvePayable } from '../../src/modules/payments/registry';
import { addSupportReply, resolveComplaint } from '../../src/modules/support/service';
import { buildTestApp, createHouse, resetDb } from '../helpers';
import { createStaff } from '../admin/helpers';
import { Api, customerWithAddress, noticesOf, uploadMedia } from '../projects/helpers';
import { acceptedHouseBooking, payAndStart, projectsStaff } from './helpers';

type Complaint = {
  id: string;
  ref: string;
  type: string;
  status: string;
  myRole: string;
  payoutHold: boolean;
  subjectRef: { kind: string; route: string | null } | null;
  messages: Array<{ body: string; author: { role: string; name: string } }>;
  attachments: Array<{ url: string }>;
  canReply: boolean;
  resolutionType: string | null;
};

describe('support complaints & disputes', () => {
  let app: FastifyInstance;
  let api: Api;
  let customer: User;
  let stranger: User;
  let admin: User;
  let staff: User;
  let house: Awaited<ReturnType<typeof createHouse>>;
  let bookingId: string;
  let projectId: string;

  beforeAll(async () => {
    app = await buildTestApp();
    api = new Api(app);
  });

  beforeEach(async () => {
    await resetDb();
    house = await createHouse();
    customer = (await customerWithAddress()).user;
    stranger = (await customerWithAddress()).user;
    admin = await createStaff(['SUPPORT']);
    staff = await projectsStaff();
    ({ projectId, bookingId } = await acceptedHouseBooking(api, customer, staff));
  });

  afterAll(async () => {
    await app.close();
  });

  it('lists categories and accepts a general complaint with a photo', async () => {
    const categories = await api.ok<{ items: Array<{ key: string; label: string }> }>(customer, 'GET', '/api/v1/support/categories');
    expect(categories.items.map((c) => c.key)).toContain('OFF_PLATFORM_PAYMENT');
    const photo = await uploadMedia(app, customer, 'CHAT_ATTACHMENT');
    const complaint = await api.ok<Complaint>(
      customer,
      'POST',
      '/api/v1/support/complaints',
      { type: 'COMPLAINT', category: 'ACCOUNT', subject: 'Cannot change my email', description: 'The app shows an error when I save my email.', attachmentMediaIds: [photo] },
      201,
    );
    expect(complaint).toMatchObject({ type: 'COMPLAINT', status: 'OPEN', myRole: 'RAISED_BY_ME', payoutHold: false, subjectRef: null, canReply: true });
    expect(complaint.ref).toMatch(/^PW-CMP-/);
    expect(complaint.attachments[0]?.url).toContain('/media/p/');
    expect(await noticesOf(admin.id, 'COMPLAINT_CREATED')).toHaveLength(1);
  });

  it('refuses disputes from people who are not a party and on unpaid bookings', async () => {
    const outsider = await api.call(stranger, 'POST', '/api/v1/support/complaints', { type: 'DISPUTE', category: 'QUALITY', subject: 'Bad work', description: 'This is not my booking at all.', bookingId });
    expect(outsider.statusCode).toBe(404);
    const unpaid = await api.call(customer, 'POST', '/api/v1/support/complaints', { type: 'DISPUTE', category: 'QUALITY', subject: 'Bad work', description: 'Nothing paid yet but disputing.', bookingId });
    expect(unpaid.statusCode).toBe(409);
    expect(unpaid.json()).toMatchObject({ error: { code: 'NOT_DISPUTABLE' } });
    const noSubject = await api.call(customer, 'POST', '/api/v1/support/complaints', { type: 'DISPUTE', category: 'QUALITY', subject: 'Bad work', description: 'A dispute without anything to dispute.' });
    expect(noSubject.statusCode).toBe(400);
  });

  it('opens a booking dispute: booking + project DISPUTED, money held, payments and progress blocked', async () => {
    const payment = await payAndStart(bookingId, customer, staff);
    const dispute = await api.ok<Complaint>(
      customer,
      'POST',
      '/api/v1/support/complaints',
      { type: 'DISPUTE', category: 'QUALITY', subject: 'Plants are dying', description: 'Several new plants are dying and the edging is broken.', paymentId: payment.id },
      201,
    );
    expect(dispute).toMatchObject({ type: 'DISPUTE', payoutHold: true, subjectRef: { kind: 'BOOKING', route: `/booking/${bookingId}` } });
    const booking = await prisma.booking.findUniqueOrThrow({ where: { id: bookingId } });
    expect(booking).toMatchObject({ status: 'DISPUTED', statusBeforeDispute: 'IN_PROGRESS', payoutHold: true });
    expect((await prisma.project.findUniqueOrThrow({ where: { id: projectId } })).status).toBe('DISPUTED');
    expect(await noticesOf(admin.id, 'DISPUTE_OPENED')).toHaveLength(1);
    // The other party is the internal house account: nobody reads its notifications, so none is sent.
    expect(await noticesOf(house.userId, 'DISPUTE_OPENED')).toHaveLength(0);

    const second = await api.call(customer, 'POST', '/api/v1/support/complaints', { type: 'DISPUTE', category: 'PAYMENT', subject: 'Second dispute', description: 'Opening the same dispute again.', bookingId });
    expect(second.statusCode).toBe(409);
    expect((await api.call(stranger, 'GET', `/api/v1/support/complaints/${dispute.id}`)).statusCode).toBe(404);
    expect((await api.call(stranger, 'POST', `/api/v1/support/complaints/${dispute.id}/messages`, { body: 'hi' })).statusCode).toBe(404);

    // Internal notes stay internal.
    await addSupportReply({ complaintId: dispute.id, authorUserId: admin.id, body: 'Internal: check photos with the field team.', isInternal: true });
    await addSupportReply({ complaintId: dispute.id, authorUserId: admin.id, body: 'We are reviewing the photos.', awaitUser: true });
    const customerView = await api.ok<Complaint>(customer, 'GET', `/api/v1/support/complaints/${dispute.id}`);
    expect(customerView.messages.map((m) => m.author.role)).toEqual(['YOU', 'SUPPORT']);
    expect(customerView.messages[1]?.author.name).toBe('Poday Wala Support');
    expect(customerView.messages.some((m) => m.body.startsWith('Internal'))).toBe(false);
    expect(customerView.status).toBe('AWAITING_USER');
    await api.ok(customer, 'POST', `/api/v1/support/complaints/${dispute.id}/messages`, { body: 'Photos attached earlier show the problem.' }, 201);
    expect((await prisma.complaint.findUniqueOrThrow({ where: { id: dispute.id } })).status).toBe('IN_REVIEW');

    // While disputed, nothing can be paid or progressed.
    await expect(resolvePayable('BOOKING', { referenceId: bookingId, userId: customer.id })).rejects.toBeDefined();
    await expect(postHouseProgress({ id: staff.id, roles: staff.roles, adminPermissions: staff.adminPermissions }, bookingId, { title: 'More work', photoMediaIds: [] })).rejects.toMatchObject({ statusCode: 409 });

    // Resolution: rework → back to IN_PROGRESS, hold released.
    const resolved = await resolveComplaint({ complaintId: dispute.id, actorUserId: admin.id, outcome: 'RESOLVED', resolutionType: 'REWORK', resolution: 'Our team will replace the plants and fix the edging at no cost.' });
    expect(resolved).toMatchObject({ status: 'RESOLVED', resolutionType: 'REWORK', canReply: false });
    const after = await prisma.booking.findUniqueOrThrow({ where: { id: bookingId } });
    expect(after).toMatchObject({ status: 'IN_PROGRESS', payoutHold: false, statusBeforeDispute: null });
    expect((await prisma.project.findUniqueOrThrow({ where: { id: projectId } })).status).toBe('IN_PROGRESS');
    expect(await noticesOf(customer.id, 'COMPLAINT_RESOLVED')).toHaveLength(1);
    expect(await prisma.auditLog.count({ where: { action: 'admin.support.complaint.resolve', entityId: dispute.id } })).toBe(1);
    expect(await prisma.auditLog.count({ where: { action: 'admin.support.complaint.reply', entityId: dispute.id } })).toBe(2);
    const closed = await api.call(customer, 'POST', `/api/v1/support/complaints/${dispute.id}/messages`, { body: 'Thanks' });
    expect(closed.statusCode).toBe(409);
    await expect(resolveComplaint({ complaintId: dispute.id, actorUserId: admin.id, outcome: 'REJECTED', resolution: 'Again' })).rejects.toMatchObject({ statusCode: 409 });
  });

  it('can settle a dispute as completed or keep the money held for a full refund', async () => {
    await payAndStart(bookingId, customer, staff);
    const first = await api.ok<Complaint>(customer, 'POST', '/api/v1/support/complaints', { type: 'DISPUTE', category: 'DELAY', subject: 'Too slow', description: 'The work is taking longer than agreed.', bookingId }, 201);
    await resolveComplaint({ complaintId: first.id, actorUserId: admin.id, outcome: 'RESOLVED', resolutionType: 'NO_ACTION', resolution: 'The work was finished as agreed.', bookingOutcome: 'COMPLETED' });
    expect((await prisma.booking.findUniqueOrThrow({ where: { id: bookingId } })).status).toBe('COMPLETED');
    expect(await noticesOf(customer.id, 'REVIEW_PROMPT')).toHaveLength(1);

    const second = await api.ok<Complaint>(customer, 'POST', '/api/v1/support/complaints', { type: 'DISPUTE', category: 'QUALITY', subject: 'Cracks appeared', description: 'Cracks appeared two days after completion.', bookingId }, 201);
    expect((await prisma.booking.findUniqueOrThrow({ where: { id: bookingId } })).statusBeforeDispute).toBe('COMPLETED');
    await resolveComplaint({ complaintId: second.id, actorUserId: admin.id, outcome: 'RESOLVED', resolutionType: 'FULL_REFUND', resolution: 'A full refund will be issued.' });
    const booking = await prisma.booking.findUniqueOrThrow({ where: { id: bookingId } });
    expect(booking).toMatchObject({ status: 'REFUND_PENDING', payoutHold: true });
    const complaint = await prisma.complaint.findUniqueOrThrow({ where: { id: second.id } });
    expect(complaint.payoutHold).toBe(true);
    // A refund request for the full amount was opened through the payments refunds service and linked.
    const refund = await prisma.refund.findFirstOrThrow({ where: { complaintId: second.id } });
    expect(refund).toMatchObject({ status: 'REQUESTED', amount: 80_000 });
    expect(complaint.refundId).toBe(refund.id);
  });
});
