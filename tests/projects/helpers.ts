/**
 * PROJECTS test helpers (slice-local): HTTP shortcuts, media uploads, project/quotation builders and
 * payments through the real purpose-handler registry.
 */
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { expect } from 'vitest';

import { prisma, type MediaKind, type Payment, type PaymentPurpose, type User } from '../../src/lib/db';
import { generateRef } from '../../src/lib/refs';
import { flushAfterCommitTasks } from '../../src/modules/projects/deferred';
import { getPaymentPurposeHandler, resolvePayable } from '../../src/modules/payments/registry';
import { authHeaders, createCustomerWithAddress, createHouse, createUser, getArea, getCategory, getCity, makeJpeg, multipart, type CreateUserOptions } from '../helpers';

type Json = Record<string, unknown>;

/** Thin wrapper around app.inject with a user's real session. */
export class Api {
  private readonly headerCache = new Map<string, Record<string, string>>();
  constructor(private readonly app: FastifyInstance) {}

  async headers(user: Pick<User, 'id' | 'roles'>): Promise<Record<string, string>> {
    const cached = this.headerCache.get(user.id);
    if (cached) return cached;
    const headers = await authHeaders(user);
    this.headerCache.set(user.id, headers);
    return headers;
  }

  async call(user: Pick<User, 'id' | 'roles'> | null, method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, payload?: unknown): Promise<LightMyRequestResponse> {
    const headers = user ? await this.headers(user) : {};
    return this.app.inject({ method, url, headers, ...(payload === undefined ? {} : { payload: payload as Json }) });
  }

  async ok<T = Json>(user: Pick<User, 'id' | 'roles'> | null, method: 'GET' | 'POST' | 'PATCH' | 'PUT', url: string, payload?: unknown, status = 200): Promise<T> {
    const response = await this.call(user, method, url, payload ?? (method === 'GET' ? undefined : {}));
    if (response.statusCode !== status) {
      throw new Error(`${method} ${url} → ${response.statusCode} (expected ${status}): ${response.body}`);
    }
    return response.json() as T;
  }
}

/** Uploads a JPEG through the real media endpoint and returns its id. */
export async function uploadMedia(app: FastifyInstance, user: Pick<User, 'id' | 'roles'>, kind: MediaKind): Promise<string> {
  const { payload, headers } = multipart({ kind }, { filename: 'photo.jpg', contentType: 'image/jpeg', data: await makeJpeg() });
  const response = await app.inject({ method: 'POST', url: '/api/v1/media', payload, headers: { ...headers, ...(await authHeaders(user)) } });
  expect(response.statusCode, response.body).toBe(201);
  return (response.json() as { id: string }).id;
}

/** A customer with a verified phone and an Islamabad F-7 address. */
export async function customerWithAddress(options: { phoneVerified?: boolean } = {}) {
  const { user, address } = await createCustomerWithAddress({ user: { phoneVerified: options.phoneVerified ?? true } });
  return { user, address };
}

/**
 * SINGLE-VENDOR: the Poday Wala team. Creates the house records and a staff login with PROJECTS; returns
 * `{ user: staff, profile: house team profile, house }` (the shape the old `pro()` helper had).
 */
export async function houseTeam(options: CreateUserOptions = {}) {
  const house = await createHouse();
  const user = await createUser({ roles: ['ADMIN', 'CUSTOMER'], activeRole: 'ADMIN', adminPermissions: ['PROJECTS'], phoneVerified: true, ...options });
  return { user, profile: house.team, house };
}

/** Staff route helpers (admin API). */
export const adminUrl = {
  quote: (projectId: string) => `/api/v1/admin/projects/${projectId}/quotation`,
  quotation: (quotationId: string) => `/api/v1/admin/quotations/${quotationId}`,
  job: (bookingId: string) => `/api/v1/admin/bookings/${bookingId}`,
};

/** Body for POST /projects. */
export async function projectBody(overrides: Json = {}): Promise<Json> {
  const city = await getCity('islamabad');
  const area = await getArea('islamabad', 'f-7');
  const category = await getCategory('pavers-hard-landscaping');
  return {
    title: 'Front lawn paving',
    description: 'Interlocking pavers for the front lawn and driveway, about 600 sq ft.',
    categoryIds: [category.id],
    propertyType: 'HOUSE',
    plotSize: '10 Marla',
    areaSqft: 600,
    budgetMin: 100_000,
    budgetMax: 250_000,
    cityId: city.id,
    areaId: area.id,
    addressText: 'House 12, Street 4, F-7/2, Islamabad',
    siteVisitRequested: true,
    ...overrides,
  };
}

/** Creates and submits a project through the API; returns the detail payload. */
export async function submittedProject(api: Api, customer: User, overrides: Json = {}): Promise<{ id: string; status: string } & Json> {
  const created = await api.ok<{ project: { id: string; status: string } & Json; matching: Json }>(customer, 'POST', '/api/v1/projects', await projectBody({ ...overrides, submit: true }), 201);
  return created.project;
}

/** A quotation body (FULL_UPFRONT by default): material 50,000 + labour 30,000 + transport 5,000 - discount 5,000 = 80,000. */
export function quotationBody(overrides: Json = {}): Json {
  return {
    serviceDescription: 'Supply and install 60 mm grey interlocking pavers on a compacted base.',
    lineItems: [
      { type: 'MATERIAL', description: 'Interlocking pavers 60 mm', quantity: 625, unitLabel: 'sq ft', unitPrice: 80 },
      { type: 'LABOUR', description: 'Installation labour', quantity: 600, unitLabel: 'sq ft', unitPrice: 50 },
      { type: 'TRANSPORT', description: 'Truck delivery', quantity: 1, unitLabel: 'trip', unitPrice: 5000 },
    ],
    discount: 5000,
    estimatedDays: 6,
    paymentPlan: 'FULL_UPFRONT',
    terms: 'Six months workmanship warranty.',
    ...overrides,
  };
}

/** Pays through the real registry: server-side payable → Payment row (SUCCESSFUL) → handler.onSucceeded in a transaction. */
export async function payViaRegistry(
  purpose: Extract<PaymentPurpose, 'BOOKING' | 'MILESTONE'>,
  referenceId: string,
  payerUserId: string,
  options: { amount?: number } = {},
): Promise<Payment> {
  const payable = await resolvePayable(purpose, { referenceId, userId: payerUserId });
  const payment = await prisma.payment.create({
    data: {
      ref: generateRef('PAY'),
      payerUserId,
      purpose,
      referenceId,
      amount: options.amount ?? payable.amount,
      method: 'JAZZCASH',
      provider: 'jazzcash',
      status: 'SUCCESSFUL',
      paidAt: new Date(),
    },
  });
  await prisma.$transaction((tx) => getPaymentPurposeHandler(purpose).onSucceeded(tx, payment));
  await flushAfterCommitTasks();
  return payment;
}

/**
 * Refunds through the real PAYMENTS refunds service: requestRefund → approveRefund (no provider API in tests
 * → manual) → completeManualRefund, which posts the ledger reversal, adjusts commissions and calls onRefunded.
 */
export async function refundViaPayments(payment: Payment, amount: number, adminUserId: string) {
  const { approveRefund, completeManualRefund, requestRefund } = await import('../../src/modules/payments/refunds');
  const requested = await requestRefund({ paymentId: payment.id, amount, reason: 'Test refund', requestedByUserId: adminUserId });
  await approveRefund(requested.id, adminUserId);
  const completed = await completeManualRefund(requested.id, adminUserId, `BANK-${requested.ref}`);
  await flushAfterCommitTasks();
  return completed;
}

/** Completes an already requested refund (finance approval + manual bank refund). */
export async function completeRequestedRefund(refundId: string, adminUserId: string) {
  const { approveRefund, completeManualRefund } = await import('../../src/modules/payments/refunds');
  await approveRefund(refundId, adminUserId);
  return completeManualRefund(refundId, adminUserId, 'BANK-TEST-REF');
}

/** Every ledger transaction must balance. */
export async function expectLedgerBalanced(): Promise<void> {
  const txns = await prisma.ledgerTransaction.findMany({ include: { entries: true } });
  for (const txn of txns) {
    const debit = txn.entries.reduce((sum, e) => sum + e.debit, 0);
    const credit = txn.entries.reduce((sum, e) => sum + e.credit, 0);
    expect(debit, `ledger ${txn.type} ${txn.description}`).toBe(credit);
  }
}

/** Sum of an account (credit - debit) optionally for a party. */
export async function accountCredit(account: 'PROFESSIONAL_PAYABLE' | 'PLATFORM_COMMISSION_REVENUE' | 'GATEWAY_CLEARING' | 'CUSTOMER_REFUNDS', partyUserId?: string): Promise<number> {
  const result = await prisma.ledgerEntry.aggregate({ where: { account, ...(partyUserId ? { partyUserId } : {}) }, _sum: { debit: true, credit: true } });
  return (result._sum.credit ?? 0) - (result._sum.debit ?? 0);
}

/** Notifications of a type for a user. */
export async function noticesOf(userId: string, type: string) {
  return prisma.notification.findMany({ where: { userId, type }, orderBy: { createdAt: 'asc' } });
}

/** Booking DTO shortcut types used by tests. */
export interface BookingView {
  id: string;
  status: string;
  totalAmount: number;
  paidAmount: number;
  milestones: Array<{ id: string; sequence: number; status: string; amount: number; title: string }>;
  nextPayment: { purpose: string; referenceId: string; amount: number } | null;
  actions: Record<string, unknown>;
}

/** Accepts a quotation as the customer and returns the response. */
export async function accept(api: Api, customer: User, quotationId: string) {
  return api.ok<{ booking: BookingView; payment: { purpose: 'BOOKING' | 'MILESTONE'; referenceId: string; amount: number; route: string } }>(
    customer,
    'POST',
    `/api/v1/quotations/${quotationId}/accept`,
    {},
  );
}

/** Moves a paid booking to IN_PROGRESS through the staff (admin) endpoints. */
export async function scheduleAndStart(api: Api, staff: User, bookingId: string): Promise<void> {
  const start = new Date(Date.now() + 2 * 86_400_000);
  await api.ok(staff, 'POST', `/api/v1/admin/bookings/${bookingId}/schedule`, { scheduledStart: start.toISOString(), scheduledEnd: new Date(start.getTime() + 3 * 86_400_000).toISOString() });
  await api.ok(staff, 'POST', `/api/v1/admin/bookings/${bookingId}/start`, {});
}
