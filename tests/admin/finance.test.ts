/**
 * WS2-C: finance (docs/api/admin.md §13) - FINANCE. Payments, refunds, expenses; removed seller-era routes.
 */
import { randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { buildTestApp, createHouse, createUser, prisma, resetDb, uniqueSuffix } from '../helpers';
import { Api, createStaff } from './helpers';

let app: FastifyInstance;
let api: Api;

const ID = '00000000-0000-7000-8000-000000000000';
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
  await createHouse();
});

async function payment(amount = 5000, extra: Record<string, unknown> = {}) {
  const customer = await createUser();
  return prisma.payment.create({
    data: { ref: ref('PAY'), payerUserId: customer.id, purpose: 'ORDER', referenceId: randomUUID(), amount, method: 'JAZZCASH', provider: 'jazzcash', status: 'SUCCESSFUL', paidAt: new Date(), ...extra },
  });
}

describe('finance - access', () => {
  it('401 / 403 without FINANCE / 403 FIELD_TEAM-only', async () => {
    const routes: Array<['GET' | 'POST' | 'PATCH' | 'DELETE', string, unknown]> = [
      ['GET', '/api/v1/admin/finance/payments', undefined],
      ['GET', `/api/v1/admin/finance/payments/${ID}`, undefined],
      ['GET', '/api/v1/admin/finance/refunds', undefined],
      ['POST', '/api/v1/admin/finance/refunds', { paymentId: ID, amount: 10, reason: 'Test' }],
      ['POST', `/api/v1/admin/finance/refunds/${ID}/approve`, {}],
      ['POST', `/api/v1/admin/finance/refunds/${ID}/reject`, { reason: 'No' }],
      ['GET', '/api/v1/admin/finance/expenses', undefined],
      ['POST', '/api/v1/admin/finance/expenses', { category: 'OTHER', amount: 10, incurredOn: '2026-10-01', description: 'Tea' }],
      ['PATCH', `/api/v1/admin/finance/expenses/${ID}`, { amount: 5 }],
      ['DELETE', `/api/v1/admin/finance/expenses/${ID}`, undefined],
      ['GET', '/api/v1/admin/finance/ledger/balances', undefined],
      ['GET', '/api/v1/admin/finance/invoices', undefined],
    ];
    const other = await createStaff(['ORDERS', 'CATALOG', 'PROJECTS', 'AI']);
    const crew = await createStaff(['FIELD_TEAM']);
    for (const [method, url, payload] of routes) {
      expect((await api.call(null, method, url, payload)).statusCode, url).toBe(401);
      expect((await api.call(other, method, url, payload)).statusCode, url).toBe(403);
      expect((await api.call(crew, method, url, payload)).statusCode, url).toBe(403);
    }
  });

  it('removed seller-era finance routes are 404', async () => {
    const fin = await createStaff(['FINANCE']);
    const removed: Array<['GET' | 'POST', string]> = [
      ['GET', '/api/v1/admin/finance/commission-rules'],
      ['POST', '/api/v1/admin/finance/commission-rules'],
      ['GET', '/api/v1/admin/finance/commission-records'],
      ['GET', '/api/v1/admin/finance/settlements'],
      ['POST', '/api/v1/admin/finance/settlements/run'],
      ['GET', '/api/v1/admin/finance/plans'],
      ['POST', '/api/v1/admin/finance/plans'],
      ['GET', '/api/v1/admin/finance/subscriptions'],
    ];
    for (const [method, url] of removed) {
      expect((await api.call(fin, method, url, method === 'POST' ? {} : undefined)).statusCode, url).toBe(404);
    }
  });
});

describe('finance - payments', () => {
  it('lists and shows payments with "Sales revenue" ledger labels', async () => {
    const fin = await createStaff(['FINANCE']);
    const p = await payment(5000, { reviewRequired: true, reviewReason: 'AMOUNT_MISMATCH' });
    await payment(100, { isSimulated: true, provider: 'simulator' });

    const list = await api.ok<any>(fin, 'GET', '/api/v1/admin/finance/payments');
    expect(list.total).toBe(2);
    expect((await api.ok<any>(fin, 'GET', '/api/v1/admin/finance/payments?reviewRequired=true')).items.map((x: { id: string }) => x.id)).toEqual([p.id]);
    expect((await api.ok<any>(fin, 'GET', '/api/v1/admin/finance/payments?isSimulated=true')).total).toBe(1);
    expect((await api.call(fin, 'GET', '/api/v1/admin/finance/payments?status=NOPE')).statusCode).toBe(400);

    const detail = await api.ok<any>(fin, 'GET', `/api/v1/admin/finance/payments/${p.id}`);
    expect(detail.payment.id).toBe(p.id);
    expect(detail.refundable).toBeDefined();
    expect((await api.call(fin, 'GET', `/api/v1/admin/finance/payments/${ID}`)).statusCode).toBe(404);

    await prisma.ledgerTransaction.create({
      data: {
        type: 'PAYMENT_CAPTURE',
        paymentId: p.id,
        description: 'Order',
        entries: { create: [{ account: 'GATEWAY_CLEARING', debit: 5000, credit: 0 }, { account: 'PLATFORM_COMMISSION_REVENUE', debit: 0, credit: 5000 }] },
      },
    });
    const balances = await api.ok<any>(fin, 'GET', '/api/v1/admin/finance/ledger/balances');
    const sales = balances.balances.find((b: { account: string }) => b.account === 'PLATFORM_COMMISSION_REVENUE');
    expect(sales.accountLabel).toBe('Sales revenue');
    const withLedger = await api.ok<any>(fin, 'GET', `/api/v1/admin/finance/payments/${p.id}`);
    expect(withLedger.ledger[0].entries.map((e: { accountLabel: string }) => e.accountLabel)).toContain('Sales revenue');

    await api.ok<any>(fin, 'POST', `/api/v1/admin/finance/payments/${p.id}/resolve-review`, { note: 'Checked with the bank' });
    expect((await prisma.payment.findUniqueOrThrow({ where: { id: p.id } })).reviewRequired).toBe(false);
    expect((await api.call(fin, 'POST', `/api/v1/admin/finance/payments/${p.id}/resolve-review`, { note: 'Again' })).statusCode).toBe(400);
    expect(await prisma.auditLog.count({ where: { action: 'admin.payment.resolve_review', entityId: p.id } })).toBe(1);
  });
});

describe('finance - refunds', () => {
  it('request → approve (manual) and request → reject, each audited', async () => {
    const fin = await createStaff(['FINANCE']);
    const p = await payment(5000);

    for (const payload of [{}, { paymentId: p.id, amount: 0, reason: 'Broken' }, { paymentId: p.id, amount: 10.5, reason: 'Broken' }, { paymentId: p.id, amount: 10, reason: '' }]) {
      expect((await api.call(fin, 'POST', '/api/v1/admin/finance/refunds', payload)).statusCode, JSON.stringify(payload)).toBe(400);
    }
    expect((await api.call(fin, 'POST', '/api/v1/admin/finance/refunds', { paymentId: p.id, amount: 6000, reason: 'Too much' })).statusCode).toBe(409);

    const r1 = await api.ok<any>(fin, 'POST', '/api/v1/admin/finance/refunds', { paymentId: p.id, amount: 1000, reason: 'Damaged plant' }, 201);
    expect(r1.status).toBe('REQUESTED');
    expect(await prisma.auditLog.count({ where: { action: 'admin.refund.request', entityId: r1.id, actorUserId: fin.id } })).toBe(1);

    const approved = await api.ok<any>(fin, 'POST', `/api/v1/admin/finance/refunds/${r1.id}/approve`, {});
    expect(['APPROVED', 'PROCESSING']).toContain(approved.status);
    expect(await prisma.auditLog.count({ where: { action: 'admin.refund.approve', entityId: r1.id } })).toBe(1);
    expect((await api.call(fin, 'POST', `/api/v1/admin/finance/refunds/${r1.id}/approve`, {})).statusCode).toBe(409);

    const r2 = await api.ok<any>(fin, 'POST', '/api/v1/admin/finance/refunds', { paymentId: p.id, amount: 500, reason: 'Late delivery' }, 201);
    expect((await api.call(fin, 'POST', `/api/v1/admin/finance/refunds/${r2.id}/reject`, {})).statusCode).toBe(400);
    const rejected = await api.ok<any>(fin, 'POST', `/api/v1/admin/finance/refunds/${r2.id}/reject`, { reason: 'Delivered on time' });
    expect(rejected.status).toBe('REJECTED');
    expect(await prisma.auditLog.count({ where: { action: 'admin.refund.reject', entityId: r2.id } })).toBe(1);

    const list = await api.ok<any>(fin, 'GET', `/api/v1/admin/finance/refunds?paymentId=${p.id}`);
    expect(list.total).toBe(2);
    expect((await api.ok<any>(fin, 'GET', '/api/v1/admin/finance/refunds?status=REJECTED')).total).toBe(1);
  });
});

describe('finance - expenses', () => {
  it('creates, lists, updates and deletes manual expenses with audit; automatic ones are read-only', async () => {
    const fin = await createStaff(['FINANCE']);
    for (const payload of [{}, { category: 'RENT', amount: 10, incurredOn: '2026-10-01', description: 'Rent' }, { category: 'OTHER', amount: 10.5, incurredOn: '2026-10-01', description: 'Tea' }, { category: 'OTHER', amount: 10, incurredOn: '01/10/2026', description: 'Tea' }]) {
      expect((await api.call(fin, 'POST', '/api/v1/admin/finance/expenses', payload)).statusCode, JSON.stringify(payload)).toBe(400);
    }
    const created = await api.ok<any>(fin, 'POST', '/api/v1/admin/finance/expenses', { category: 'MARKETING', amount: 2500, incurredOn: '2026-10-01', description: 'Flyers', vendor: 'Printer' }, 201);
    expect(created).toMatchObject({ category: 'MARKETING', amount: 2500, incurredOn: '2026-10-01', isAutomatic: false, recordedBy: { id: fin.id } });
    expect(await prisma.auditLog.count({ where: { action: 'admin.expense.create', entityId: created.id } })).toBe(1);

    const list = await api.ok<any>(fin, 'GET', '/api/v1/admin/finance/expenses');
    expect(list).toMatchObject({ total: 1, totalAmount: 2500 });

    const updated = await api.ok<any>(fin, 'PATCH', `/api/v1/admin/finance/expenses/${created.id}`, { amount: 3000 });
    expect(updated.amount).toBe(3000);
    expect(await prisma.auditLog.count({ where: { action: 'admin.expense.update', entityId: created.id } })).toBe(1);
    expect((await api.call(fin, 'PATCH', `/api/v1/admin/finance/expenses/${created.id}`, { amount: -1 })).statusCode).toBe(400);

    const auto = await prisma.expense.create({ data: { category: 'PAYMENT_GATEWAY_FEES', amount: 50, incurredOn: new Date('2026-10-02T00:00:00Z'), description: 'Fee', isAutomatic: true } });
    expect((await api.call(fin, 'PATCH', `/api/v1/admin/finance/expenses/${auto.id}`, { amount: 1 })).statusCode).toBe(409);
    expect((await api.call(fin, 'DELETE', `/api/v1/admin/finance/expenses/${auto.id}`)).statusCode).toBe(409);

    expect((await api.call(fin, 'DELETE', `/api/v1/admin/finance/expenses/${created.id}`)).statusCode).toBe(204);
    expect(await prisma.expense.count({ where: { id: created.id } })).toBe(0);
    expect(await prisma.auditLog.count({ where: { action: 'admin.expense.delete', entityId: created.id } })).toBe(1);
    expect((await api.call(fin, 'DELETE', `/api/v1/admin/finance/expenses/${created.id}`)).statusCode).toBe(404);

    const costs = await api.ok<any>(fin, 'GET', '/api/v1/admin/finance/expenses/automatic-costs');
    expect(JSON.stringify(costs)).not.toMatch(/settlement|commission|seller|supplier|professional|payout/i);
  });
});
