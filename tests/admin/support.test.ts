/**
 * Admin support (§16): list / detail (incl. internal notes), status, reply (public + internal), resolve.
 * Guards, validation and audit rows for every mutation.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { User } from '../../src/lib/db';
import { buildTestApp, createHouse, createUser, prisma, resetDb } from '../helpers';
import { customerWithAddress, noticesOf } from '../projects/helpers';
import { acceptedHouseBooking, payAndStart, projectsStaff } from '../support/helpers';
import { Api, createStaff, uploadMedia } from './helpers';

type Party = { id: string; name: string | null; phoneMasked: string | null; isHouse: boolean };
type Summary = {
  id: string;
  ref: string;
  type: string;
  status: string;
  statusLabel: string;
  raisedBy: Party;
  against: Party | null;
  assignedTo: { id: string; name: string | null } | null;
  subjectRef: { kind: string; id: string; ref: string; status: string | null } | null;
  onHold: boolean;
  messageCount: number;
};
type Detail = Summary & {
  description: string;
  resolutionType: string | null;
  messages: Array<{ id: string; body: string; isInternal: boolean; author: { id: string; role: string }; attachments: Array<{ url: string }> }>;
  canReply: boolean;
  canResolve: boolean;
};

describe('admin support', () => {
  let app: FastifyInstance;
  let api: Api;
  let customer: User;
  let support: User;
  let complaintId: string;

  beforeAll(async () => {
    app = await buildTestApp();
    api = new Api(app);
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetDb();
    await createHouse();
    customer = (await customerWithAddress()).user;
    support = await createStaff(['SUPPORT'], { name: 'Support Sana' });
    const created = await api.ok<{ id: string }>(
      customer,
      'POST',
      '/api/v1/support/complaints',
      { type: 'COMPLAINT', category: 'DELIVERY', subject: 'Late delivery', description: 'My plants arrived three days late and some were damaged.' },
      201,
    );
    complaintId = created.id;
  });

  it('guards every route: 401, 403 without SUPPORT, 403 for FIELD_TEAM-only and customers', async () => {
    const routes: Array<['GET' | 'POST', string, unknown]> = [
      ['GET', '/api/v1/admin/support/complaints', undefined],
      ['GET', `/api/v1/admin/support/complaints/${complaintId}`, undefined],
      ['POST', `/api/v1/admin/support/complaints/${complaintId}/status`, { status: 'IN_REVIEW' }],
      ['POST', `/api/v1/admin/support/complaints/${complaintId}/reply`, { body: 'Hello' }],
      ['POST', `/api/v1/admin/support/complaints/${complaintId}/resolve`, { outcome: 'REJECTED', resolution: 'Closing this.' }],
    ];
    const orders = await createStaff(['ORDERS', 'PROJECTS']);
    const crew = await createStaff(['FIELD_TEAM']);
    for (const [method, url, body] of routes) {
      expect((await api.call(null, method, url, body)).statusCode, `${method} ${url}`).toBe(401);
      for (const user of [orders, crew, customer]) expect((await api.call(user, method, url, body)).statusCode, `${method} ${url}`).toBe(403);
    }
    expect(await prisma.auditLog.count({ where: { entityType: 'Complaint' } })).toBe(0);
    expect((await prisma.complaint.findUniqueOrThrow({ where: { id: complaintId } })).status).toBe('OPEN');
  });

  it('lists cases with filters and shows the detail with masked parties', async () => {
    const other = await createUser({ phoneVerified: true });
    await api.ok(other, 'POST', '/api/v1/support/complaints', { type: 'COMPLAINT', category: 'ACCOUNT', subject: 'Login problem', description: 'I cannot sign in with my phone number.' }, 201);

    const all = await api.ok<{ items: Summary[]; total: number }>(support, 'GET', '/api/v1/admin/support/complaints');
    expect(all.total).toBe(2);
    const mine = all.items.find((c) => c.id === complaintId)!;
    expect(mine).toMatchObject({ type: 'COMPLAINT', status: 'OPEN', raisedBy: { id: customer.id, isHouse: false }, assignedTo: null, messageCount: 1, onHold: false });
    expect(mine.raisedBy.phoneMasked).toMatch(/\*/);

    expect((await api.ok<{ total: number }>(support, 'GET', '/api/v1/admin/support/complaints?type=DISPUTE')).total).toBe(0);
    expect((await api.ok<{ total: number }>(support, 'GET', '/api/v1/admin/support/complaints?status=OPEN,IN_REVIEW')).total).toBe(2);
    expect((await api.ok<{ total: number }>(support, 'GET', '/api/v1/admin/support/complaints?assigned=none')).total).toBe(2);
    expect((await api.ok<{ total: number }>(support, 'GET', '/api/v1/admin/support/complaints?assigned=me')).total).toBe(0);
    expect((await api.ok<{ items: Summary[] }>(support, 'GET', '/api/v1/admin/support/complaints?q=late')).items.map((c) => c.id)).toEqual([complaintId]);
    for (const qs of ['status=WAITING', 'type=OTHER', 'assigned=someone', 'pageSize=1000']) {
      expect((await api.call(support, 'GET', `/api/v1/admin/support/complaints?${qs}`)).statusCode, qs).toBe(400);
    }

    const detail = await api.ok<Detail>(support, 'GET', `/api/v1/admin/support/complaints/${complaintId}`);
    expect(detail).toMatchObject({ id: complaintId, description: expect.stringContaining('three days late'), canReply: true, canResolve: true });
    expect(detail.messages).toHaveLength(1);
    expect(detail.messages[0]?.author).toMatchObject({ id: customer.id, role: 'CUSTOMER' });
    expect(JSON.stringify(detail)).not.toMatch(/professional|supplier|seller|commission|payout|passwordHash/i);
    expect((await api.call(support, 'GET', '/api/v1/admin/support/complaints/01900000-0000-7000-8000-000000000000')).statusCode).toBe(404);
    expect((await api.call(support, 'GET', '/api/v1/admin/support/complaints/nope')).statusCode).toBe(400);
  });

  it('sets the status (assign to self) with an audit row', async () => {
    for (const body of [{}, { status: 'RESOLVED' }, { status: 'IN_REVIEW', assignToSelf: 'yes' }]) {
      expect((await api.call(support, 'POST', `/api/v1/admin/support/complaints/${complaintId}/status`, body)).statusCode, JSON.stringify(body)).toBe(400);
    }
    const detail = await api.ok<Detail>(support, 'POST', `/api/v1/admin/support/complaints/${complaintId}/status`, { status: 'IN_REVIEW', assignToSelf: true });
    expect(detail).toMatchObject({ status: 'IN_REVIEW', assignedTo: { id: support.id, name: 'Support Sana' } });
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: 'admin.support.complaint.status', entityId: complaintId } });
    expect(audit).toMatchObject({ actorUserId: support.id, entityType: 'Complaint', before: { status: 'OPEN' }, after: { status: 'IN_REVIEW', assignedAdminId: support.id } });
    expect((await api.ok<{ total: number }>(support, 'GET', '/api/v1/admin/support/complaints?assigned=me')).total).toBe(1);
    expect((await api.ok<{ total: number }>(support, 'GET', `/api/v1/admin/support/complaints?assigned=${support.id}`)).total).toBe(1);
  });

  it('replies publicly (customer notified, sees it) and internally (hidden from the customer), with audit rows', async () => {
    for (const body of [{}, { body: '' }, { body: 'x'.repeat(4001) }, { body: 'Hi', attachmentMediaIds: ['nope'] }]) {
      expect((await api.call(support, 'POST', `/api/v1/admin/support/complaints/${complaintId}/reply`, body)).statusCode).toBe(400);
    }
    const internal = await api.ok<Detail>(support, 'POST', `/api/v1/admin/support/complaints/${complaintId}/reply`, { body: 'Internal: courier confirmed a delay.', isInternal: true });
    expect(internal.status).toBe('OPEN');
    expect(internal.messages.at(-1)).toMatchObject({ isInternal: true, author: { id: support.id, role: 'STAFF' } });
    expect(await noticesOf(customer.id, 'COMPLAINT_REPLY')).toHaveLength(0);

    const photo = await uploadMedia(app, support, 'CHAT_ATTACHMENT');
    const pub = await api.ok<Detail>(support, 'POST', `/api/v1/admin/support/complaints/${complaintId}/reply`, { body: 'Sorry about this. Could you send a photo of the damaged plants?', attachmentMediaIds: [photo], awaitUser: true });
    expect(pub).toMatchObject({ status: 'AWAITING_USER', statusLabel: 'Waiting for the customer', assignedTo: { id: support.id } });
    expect(pub.messages.at(-1)).toMatchObject({ isInternal: false, attachments: [{ url: expect.any(String) }] });
    expect(await noticesOf(customer.id, 'COMPLAINT_REPLY')).toHaveLength(1);

    const customerView = await api.ok<{ messages: Array<{ body: string; author: { role: string } }> }>(customer, 'GET', `/api/v1/support/complaints/${complaintId}`);
    expect(customerView.messages.map((m) => m.author.role)).toEqual(['YOU', 'SUPPORT']);
    expect(customerView.messages.some((m) => m.body.startsWith('Internal'))).toBe(false);

    const audits = await prisma.auditLog.findMany({ where: { action: 'admin.support.complaint.reply', entityId: complaintId }, orderBy: { createdAt: 'asc' } });
    expect(audits.map((a) => (a.after as { isInternal: boolean }).isInternal)).toEqual([true, false]);
    expect(audits.every((a) => a.actorUserId === support.id)).toBe(true);
  });

  it('resolves a case (validation, audit, closed afterwards)', async () => {
    const url = `/api/v1/admin/support/complaints/${complaintId}/resolve`;
    for (const body of [{}, { outcome: 'RESOLVED', resolution: 'Refund sent.' }, { outcome: 'DONE', resolution: 'x' }, { outcome: 'REJECTED', resolution: '' }, { outcome: 'RESOLVED', resolutionType: 'CASHBACK', resolution: 'ok then' }]) {
      expect((await api.call(support, 'POST', url, body)).statusCode, JSON.stringify(body)).toBe(400);
    }
    const resolved = await api.ok<Detail>(support, 'POST', url, { outcome: 'RESOLVED', resolutionType: 'OTHER', resolution: 'We replaced the damaged plants free of charge.' });
    expect(resolved).toMatchObject({ status: 'RESOLVED', resolutionType: 'OTHER', canReply: false, canResolve: false });
    expect(await prisma.auditLog.count({ where: { action: 'admin.support.complaint.resolve', entityId: complaintId, actorUserId: support.id } })).toBe(1);
    expect(await noticesOf(customer.id, 'COMPLAINT_RESOLVED')).toHaveLength(1);
    expect((await api.call(support, 'POST', url, { outcome: 'REJECTED', resolution: 'Again' })).statusCode).toBe(409);
    expect((await api.call(support, 'POST', `/api/v1/admin/support/complaints/${complaintId}/status`, { status: 'IN_REVIEW' })).statusCode).toBe(409);
  });

  it('resolves a booking dispute with a full refund through the admin endpoint', async () => {
    const staff = await projectsStaff();
    const { bookingId } = await acceptedHouseBooking(api, customer, staff);
    await payAndStart(bookingId, customer, staff);
    const dispute = await api.ok<{ id: string }>(customer, 'POST', '/api/v1/support/complaints', { type: 'DISPUTE', category: 'QUALITY', subject: 'Poor work', description: 'The lawn was laid badly and is dying.', bookingId }, 201);

    const detail = await api.ok<Detail>(support, 'GET', `/api/v1/admin/support/complaints/${dispute.id}`);
    expect(detail).toMatchObject({ type: 'DISPUTE', onHold: true, subjectRef: { kind: 'BOOKING', id: bookingId, status: 'DISPUTED' }, against: { isHouse: true, name: 'Poday Wala' } });

    const resolved = await api.ok<Detail>(support, 'POST', `/api/v1/admin/support/complaints/${dispute.id}/resolve`, { outcome: 'RESOLVED', resolutionType: 'FULL_REFUND', resolution: 'We will refund the full amount.' });
    expect(resolved.status).toBe('RESOLVED');
    expect((await prisma.booking.findUniqueOrThrow({ where: { id: bookingId } })).status).toBe('REFUND_PENDING');
    expect(await prisma.refund.count({ where: { complaintId: dispute.id } })).toBeGreaterThan(0);
  }, 180_000);
});
