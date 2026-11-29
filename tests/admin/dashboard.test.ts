/**
 * WS2-C: GET /api/v1/admin/dashboard (docs/api/admin.md §1).
 */
import { randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { House } from '../../src/lib/house';
import { invalidateHouseCache } from '../../src/lib/house';
import { buildTestApp, createHouse, createProduct, createUser, getCity, prisma, resetDb, uniqueSuffix } from '../helpers';
import { Api, createStaff, createSuperAdmin } from './helpers';

let app: FastifyInstance;
let api: Api;
let house: House;

const URL = '/api/v1/admin/dashboard';
const HOUR = 3_600_000;
const ref = (p: string) => `PW-${p}-${uniqueSuffix().toUpperCase().slice(-8)}`;

beforeAll(async () => {
  app = await buildTestApp();
  api = new Api(app);
});
afterAll(async () => {
  await app.close();
});
beforeEach(async () => {
  await resetDb();
  house = await createHouse();
});

async function project(customerId: string, data: Record<string, unknown> = {}) {
  const city = await getCity();
  return prisma.project.create({ data: { ref: ref('PRJ'), customerId, title: 'Front lawn', cityId: city.id, status: 'AWAITING_QUOTATIONS', submittedAt: new Date(Date.now() - 5 * HOUR), ...data } });
}

async function booking(customerId: string, data: Record<string, unknown> = {}) {
  const p = await project(customerId, { status: 'PAID' });
  return prisma.booking.create({ data: { ref: ref('BKG'), projectId: p.id, customerId, professionalId: house.teamProfileId, totalAmount: 10_000, commissionRateBps: 10_000, paymentPlan: 'FULL_UPFRONT', status: 'CONFIRMED', ...data } });
}

async function order(customerId: string, status: 'PAID' | 'CONFIRMED' | 'PROCESSING' | 'OUT_FOR_DELIVERY') {
  const city = await getCity();
  const group = await prisma.orderGroup.create({ data: { ref: ref('OGR'), customerId, addressSnapshot: {}, cityId: city.id, subtotal: 1000, deliveryTotal: 0, total: 1000, status: 'PAID' } });
  return prisma.order.create({ data: { ref: ref('ORD'), groupId: group.id, supplierId: house.storeId, customerId, subtotal: 1000, deliveryFee: 0, total: 1000, commissionRateBps: 10_000, status } });
}

async function payment(payerUserId: string, purpose: 'ORDER' | 'BOOKING' | 'MILESTONE' | 'AI_PACKAGE', amount: number, extra: Record<string, unknown> = {}) {
  return prisma.payment.create({
    data: { ref: ref('PAY'), payerUserId, purpose, referenceId: randomUUID(), amount, method: 'JAZZCASH', provider: 'jazzcash', status: 'SUCCESSFUL', paidAt: new Date(Date.now() - 60_000), ...extra },
  });
}

describe('GET /admin/dashboard - access', () => {
  it('401 without a session', async () => {
    expect((await api.call(null, 'GET', URL)).statusCode).toBe(401);
  });

  it('403 for a FIELD_TEAM-only staff user and for a non-admin', async () => {
    const crew = await createStaff(['FIELD_TEAM']);
    expect((await api.call(crew, 'GET', URL)).statusCode).toBe(403);
    const customer = await createUser();
    expect((await api.call(customer, 'GET', URL)).statusCode).toBe(403);
  });

  it('returns only the sections the caller may see', async () => {
    const orders = await createStaff(['ORDERS']);
    const body = await api.ok<Record<string, unknown>>(orders, 'GET', URL);
    expect(body.orders).toEqual({ toConfirm: 0, toDispatch: 0, outForDelivery: 0 });
    for (const key of ['sales', 'services', 'support', 'store', 'finance', 'ai', 'todaysJobs']) expect(body[key], key).toBeNull();
    expect(body.alerts).toEqual([]);

    const finance = await createStaff(['FINANCE', 'AI']);
    const fin = await api.ok<Record<string, unknown>>(finance, 'GET', URL);
    expect(fin.sales).not.toBeNull();
    expect(fin.finance).toEqual({ refundsPending: 0, refundsFailed: 0, paymentsNeedingReview: 0 });
    expect(fin.ai).toEqual({ spendTodayUsd: 0, budgetUsd: 50 });
    expect(fin.orders).toBeNull();

    const sup = await createSuperAdmin();
    const all = await api.ok<Record<string, unknown>>(sup, 'GET', URL);
    for (const key of ['sales', 'orders', 'services', 'support', 'store', 'finance', 'ai', 'todaysJobs']) expect(all[key], key).not.toBeNull();
  });
});

describe('GET /admin/dashboard - counts', () => {
  it('counts orders, services, store, support, finance and sales from stored records', async () => {
    const customer = await createUser({ name: 'Ayesha Khan' });
    // orders
    await order(customer.id, 'PAID');
    await order(customer.id, 'CONFIRMED');
    await order(customer.id, 'PROCESSING');
    await order(customer.id, 'OUT_FOR_DELIVERY');
    // services: a new request, one with an active house quotation, a site visit today
    const fresh = await project(customer.id);
    const quoted = await project(customer.id, { status: 'QUOTATIONS_RECEIVED' });
    await prisma.quotation.create({ data: { ref: ref('QTN'), projectId: quoted.id, professionalId: house.teamProfileId, serviceDescription: 'Lawn', total: 5000, validUntil: new Date(Date.now() + 24 * HOUR) } });
    const later = await project(customer.id, { status: 'QUOTATIONS_RECEIVED' });
    await prisma.quotation.create({ data: { ref: ref('QTN'), projectId: later.id, professionalId: house.teamProfileId, serviceDescription: 'Lawn', total: 5000, validUntil: new Date(Date.now() + 10 * 24 * HOUR) } });
    await project(customer.id, { status: 'SUBMITTED', siteVisitAt: new Date() });
    // jobs
    await booking(customer.id); // to schedule
    const today = await booking(customer.id, { status: 'SCHEDULED', scheduledStart: new Date() });
    const lead = await prisma.teamMember.create({ data: { name: 'Bilal Crew Lead' } });
    const helper = await prisma.teamMember.create({ data: { name: 'Helper' } });
    await prisma.jobAssignment.createMany({ data: [{ bookingId: today.id, teamMemberId: lead.id, isLead: true }, { bookingId: today.id, teamMemberId: helper.id }] });
    await booking(customer.id, { status: 'AWAITING_CUSTOMER_APPROVAL', scheduledStart: new Date(Date.now() - 72 * HOUR) });
    // unread messages: 2 customer messages unread, 1 read, 1 from staff
    const staffUser = await createStaff(['PROJECTS']);
    const conv = await prisma.conversation.create({ data: { projectId: fresh.id, customerId: customer.id, professionalId: house.teamProfileId } });
    await prisma.message.createMany({
      data: [
        { conversationId: conv.id, senderUserId: customer.id, body: 'Hello' },
        { conversationId: conv.id, senderUserId: customer.id, body: 'Anyone?' },
        { conversationId: conv.id, senderUserId: customer.id, body: 'Old', readAt: new Date() },
        { conversationId: conv.id, senderUserId: staffUser.id, body: 'Hi' },
      ],
    });
    // store
    await createProduct({ supplierId: house.storeId, stockQuantity: 2 }); // low, no photo
    await createProduct({ supplierId: house.storeId, stockQuantity: 100 }); // no photo
    await createProduct({ supplierId: house.storeId, stockQuantity: 0, trackInventory: false }); // no photo, not tracked
    await createProduct({ supplierId: house.storeId, stockQuantity: 0, status: 'ARCHIVED' }); // ignored
    // support
    for (const type of ['COMPLAINT', 'COMPLAINT', 'DISPUTE'] as const) {
      await prisma.complaint.create({ data: { ref: ref('CMP'), raisedByUserId: customer.id, type, category: 'OTHER', subject: 'Issue', description: 'Something' } });
    }
    // finance + sales
    const orderPay = await payment(customer.id, 'ORDER', 3000, { reviewRequired: true, reviewReason: 'AMOUNT_MISMATCH' });
    await payment(customer.id, 'BOOKING', 10_000, { refundedAmount: 1000, status: 'PARTIALLY_REFUNDED' });
    await payment(customer.id, 'MILESTONE', 5000);
    await payment(customer.id, 'AI_PACKAGE', 500);
    await payment(customer.id, 'ORDER', 7000, { isSimulated: true, provider: 'simulator' });
    await payment(customer.id, 'ORDER', 9999, { paidAt: new Date(Date.now() - 20 * 24 * HOUR) });
    await prisma.refund.create({ data: { ref: ref('RFD'), paymentId: orderPay.id, amount: 100, reason: 'x', requestedByUserId: customer.id, status: 'REQUESTED' } });
    await prisma.refund.create({ data: { ref: ref('RFD'), paymentId: orderPay.id, amount: 100, reason: 'x', requestedByUserId: customer.id, status: 'FAILED' } });

    const sup = await createSuperAdmin();
    const body = await api.ok<any>(sup, 'GET', URL);

    expect(body.orders).toEqual({ toConfirm: 1, toDispatch: 2, outForDelivery: 1 });
    expect(body.services).toMatchObject({ siteVisitsToday: 1, quotationsAwaitingCustomer: 2, quotationsExpiring48h: 1, jobsToSchedule: 1, jobsToday: 1, awaitingApproval: 1, unreadMessages: 2 });
    expect(body.services.newRequests.count).toBe(1);
    expect(body.services.newRequests.oldestAt).toBe(fresh.submittedAt!.toISOString());
    expect(body.todaysJobs).toHaveLength(1);
    expect(body.todaysJobs[0]).toMatchObject({ bookingId: today.id, ref: today.ref, projectTitle: 'Front lawn', customerFirstName: 'Ayesha', status: 'SCHEDULED', teamLead: 'Bilal Crew Lead' });
    expect(body.store).toEqual({ lowStock: 1, withoutPhotos: 3 });
    expect(body.support).toEqual({ openComplaints: 2, openDisputes: 1 });
    expect(body.finance).toEqual({ refundsPending: 1, refundsFailed: 1, paymentsNeedingReview: 1 });
    expect(body.sales.today).toEqual({ orders: 3000, services: 14_000, ai: 500, total: 17_500, testMode: 7000 });
    expect(body.sales.last30Days.orders).toBe(12_999);
    expect(body.sales.last7Days.orders).toBe(3000);

    const codes = body.alerts.map((a: { code: string }) => a.code);
    expect(codes).toEqual(expect.arrayContaining(['ORDERS_TO_CONFIRM', 'REQUESTS_NEW', 'JOBS_TO_SCHEDULE', 'QUOTATIONS_EXPIRING', 'MESSAGES_UNREAD', 'LOW_STOCK', 'PRODUCTS_WITHOUT_PHOTOS', 'DISPUTES_OPEN', 'COMPLAINTS_OPEN', 'PAYMENTS_NEED_REVIEW', 'REFUNDS_FAILED', 'REFUNDS_PENDING']));
    for (const removed of ['VERIFICATIONS_PENDING', 'PROJECTS_NO_MATCHES', 'SETTLEMENTS_ON_HOLD', 'PRODUCTS_PENDING_REVIEW', 'HOUSE_UNHEALTHY']) expect(codes).not.toContain(removed);
    for (const alert of body.alerts) {
      expect(alert.route).toMatch(/^\/admin\//);
      expect(['CRITICAL', 'WARNING', 'INFO']).toContain(alert.severity);
      expect(alert.message).not.toMatch(/commission|settlement|payout|seller|supplier|professional/i);
    }
    // critical first
    const severities = body.alerts.map((a: { severity: string }) => a.severity);
    expect(severities.indexOf('CRITICAL')).toBeLessThan(severities.lastIndexOf('INFO'));
  });

  it('raises HOUSE_UNHEALTHY when the house user is suspended or the store is not approved', async () => {
    const ops = await createStaff(['ORDERS']);
    await prisma.user.update({ where: { id: house.userId }, data: { status: 'SUSPENDED' } });
    invalidateHouseCache();
    let body = await api.ok<any>(ops, 'GET', URL);
    expect(body.alerts[0]).toMatchObject({ code: 'HOUSE_UNHEALTHY', severity: 'CRITICAL', count: 1, route: '/admin/settings' });

    await prisma.user.update({ where: { id: house.userId }, data: { status: 'ACTIVE' } });
    body = await api.ok<any>(ops, 'GET', URL);
    expect(body.alerts.map((a: { code: string }) => a.code)).not.toContain('HOUSE_UNHEALTHY');

    await prisma.supplierProfile.update({ where: { id: house.storeId }, data: { verificationStatus: 'PENDING' } });
    body = await api.ok<any>(ops, 'GET', URL);
    expect(body.alerts[0].code).toBe('HOUSE_UNHEALTHY');
  });
});
