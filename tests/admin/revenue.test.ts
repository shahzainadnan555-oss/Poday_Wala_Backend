/**
 * WS2-C: GET /api/v1/admin/revenue (docs/api/admin.md §2, plan §1.8) - computed from payments.
 */
import { randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { buildTestApp, createHouse, createUser, prisma, resetDb, uniqueSuffix } from '../helpers';
import { Api, createStaff } from './helpers';

let app: FastifyInstance;
let api: Api;

const ref = (p: string) => `PW-${p}-${uniqueSuffix().toUpperCase().slice(-8)}`;
const at = (iso: string) => new Date(iso);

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

async function pay(payerUserId: string, purpose: 'ORDER' | 'BOOKING' | 'MILESTONE' | 'AI_PACKAGE', amount: number, paidAt: string, extra: Record<string, unknown> = {}) {
  return prisma.payment.create({
    data: { ref: ref('PAY'), payerUserId, purpose, referenceId: randomUUID(), amount, method: 'JAZZCASH', provider: 'jazzcash', status: 'SUCCESSFUL', paidAt: at(paidAt), ...extra },
  });
}

async function seed() {
  const customer = await createUser();
  // Week of Mon 2026-10-05 (Pakistan time)
  const orderPay = await pay(customer.id, 'ORDER', 4000, '2026-10-05T10:00:00+05:00', { status: 'PARTIALLY_REFUNDED', refundedAmount: 500 });
  await pay(customer.id, 'BOOKING', 20_000, '2026-10-06T00:30:00+05:00'); // just after midnight PKT (= Oct 5 UTC)
  // Week of Mon 2026-10-12
  await pay(customer.id, 'MILESTONE', 6000, '2026-10-13T12:00:00+05:00');
  await pay(customer.id, 'AI_PACKAGE', 1500, '2026-10-14T12:00:00+05:00');
  // excluded: simulator payment, failed payment, out of range
  await pay(customer.id, 'ORDER', 9000, '2026-10-07T12:00:00+05:00', { isSimulated: true, provider: 'simulator' });
  await pay(customer.id, 'ORDER', 8000, '2026-10-07T12:00:00+05:00', { status: 'FAILED', paidAt: null });
  await pay(customer.id, 'ORDER', 7777, '2026-09-20T12:00:00+05:00');
  // refund completed in range on the order payment
  await prisma.refund.create({ data: { ref: ref('RFD'), paymentId: orderPay.id, amount: 500, reason: 'Damaged plant', requestedByUserId: customer.id, status: 'COMPLETED', processedAt: at('2026-10-08T12:00:00+05:00') } });
  // platform discount on the order payment (payment amount is already net of it)
  const code = await prisma.discountCode.create({ data: { code: 'SAVE300', type: 'FIXED', value: 300, appliesTo: 'ORDERS' } });
  await prisma.discountRedemption.create({ data: { codeId: code.id, userId: customer.id, paymentId: orderPay.id, amount: 300 } });
  // expenses
  await prisma.expense.create({ data: { category: 'MARKETING', amount: 2000, incurredOn: at('2026-10-12T00:00:00.000Z'), description: 'Flyers' } });
  return customer;
}

describe('GET /admin/revenue', () => {
  it('401 / 403 / FIELD_TEAM 403', async () => {
    expect((await api.call(null, 'GET', '/api/v1/admin/revenue')).statusCode).toBe(401);
    expect((await api.call(await createStaff(['ORDERS', 'CATALOG']), 'GET', '/api/v1/admin/revenue')).statusCode).toBe(403);
    expect((await api.call(await createStaff(['FIELD_TEAM']), 'GET', '/api/v1/admin/revenue')).statusCode).toBe(403);
  });

  it('400 on bad input', async () => {
    const fin = await createStaff(['FINANCE']);
    for (const qs of ['groupBy=year', 'from=yesterday', 'from=2026-10-10&to=2026-10-01', 'from=2024-01-01&to=2026-10-01']) {
      const res = await api.call(fin, 'GET', `/api/v1/admin/revenue?${qs}`);
      expect(res.statusCode, qs).toBe(400);
      expect(res.json().error.code).toBe('VALIDATION_ERROR');
    }
  });

  it('computes sales from captured payments minus refunds and discounts, AI sales, expenses and net (test mode separate)', async () => {
    await seed();
    const fin = await createStaff(['FINANCE']);
    const body = await api.ok<any>(fin, 'GET', '/api/v1/admin/revenue?from=2026-10-01&to=2026-10-31&groupBy=week');
    expect(body.currency).toBe('PKR');
    expect(body.groupBy).toBe('week');
    expect(body.from).toBe('2026-09-30T19:00:00.000Z');
    expect(body.to).toBe('2026-10-31T19:00:00.000Z');
    // orders 4000 - 500 refund = 3500; services 20000 + 6000 = 26000
    expect(body.totals).toEqual({ orders: 3500, services: 26_000, grossSales: 30_300, discounts: 300, refunds: 500, sales: 29_500, aiSales: 1500, expenses: 2000, net: 29_000 });
    expect(body.testMode).toEqual({ sales: 9000, aiSales: 0, payments: 1 });
    expect(body.expenseBreakdown).toEqual({ recorded: { MARKETING: 2000 }, aiApiMetered: 0, smsMetered: 0 });
    expect(body.labels.sales).toBe('Sales revenue');
    expect(JSON.stringify(body)).not.toMatch(/commission|settlement|payout|seller|supplier|professional/i);

    const periods = body.series.map((s: { period: string }) => s.period);
    expect(periods).toEqual(['2026-09-28', '2026-10-05', '2026-10-12', '2026-10-19', '2026-10-26']);
    const week = (p: string) => body.series.find((s: { period: string }) => s.period === p);
    expect(week('2026-10-05')).toMatchObject({ orders: 3500, services: 20_000, refunds: 500, discounts: 300, sales: 23_500, aiSales: 0, expenses: 0, net: 23_500 });
    expect(week('2026-10-12')).toMatchObject({ services: 6000, sales: 6000, aiSales: 1500, expenses: 2000, net: 5500 });
    const sum = body.series.reduce((s: number, p: { net: number }) => s + p.net, 0);
    expect(sum).toBe(body.totals.net);
  });

  it('groups by day and month in Pakistan time', async () => {
    await seed();
    const fin = await createStaff(['FINANCE']);
    const daily = await api.ok<any>(fin, 'GET', '/api/v1/admin/revenue?from=2026-10-05&to=2026-10-06&groupBy=day');
    expect(daily.series.map((s: { period: string }) => s.period)).toEqual(['2026-10-05', '2026-10-06']);
    expect(daily.series[0].orders).toBe(4000);
    expect(daily.series[1].services).toBe(20_000); // 00:30 PKT on the 6th belongs to the 6th
    const monthly = await api.ok<any>(fin, 'GET', '/api/v1/admin/revenue?from=2026-09-01&to=2026-10-31&groupBy=month');
    expect(monthly.series.map((s: { period: string }) => s.period)).toEqual(['2026-09-01', '2026-10-01']);
    expect(monthly.series[0].orders).toBe(7777);
    expect(monthly.totals.orders).toBe(7777 + 3500);
  });
});
