/**
 * Admin - revenue report (permission FINANCE). OWNER: WS2. Contract: docs/api/admin.md §2, plan §1.8.
 *
 * GET /api/v1/admin/revenue?from=&to=&groupBy=day|week|month
 *
 * Single-vendor: Poday Wala sells every product and does every service itself, so captured sales ARE
 * revenue. Everything is computed from payments (never from the legacy commission records):
 *
 *   grossSales = Σ captured ORDER + BOOKING + MILESTONE payments (paidAt in range) + the platform discounts on them
 *   sales      = grossSales − refunds (completed in range) − platform discounts
 *                (= money actually kept: payment amounts are already net of the discount)
 *   aiSales    = Σ captured AI_PACKAGE payments − their completed refunds
 *   expenses   = recorded expenses (by calendar day) + metered AI API + metered SMS costs
 *   net        = sales + aiSales − expenses
 *
 * Development-simulator payments are excluded everywhere and reported separately as `testMode`.
 * Days, weeks (Monday start) and months follow Pakistan time (UTC+5, no DST).
 */
import { prisma, Prisma } from '../../lib/db';
import { SIMULATOR_MODEL } from '../ai/usage';

export type RevenueGroupBy = 'day' | 'week' | 'month';

/** Captured payment statuses (money was received; refunds are subtracted separately). */
export const CAPTURED_STATUSES = ['SUCCESSFUL', 'PARTIALLY_REFUNDED', 'REFUNDED'] as const;
const SALES_PURPOSES = ['ORDER', 'BOOKING', 'MILESTONE'] as const;
const DAY_MS = 24 * 3_600_000;
const PKT_OFFSET_MS = 5 * 3_600_000;

// ---------------------------------------------------------------------------------------------------
// Pakistan-time helpers (Asia/Karachi is a fixed UTC+5 offset)
// ---------------------------------------------------------------------------------------------------

/** "YYYY-MM-DD" - the Pakistan calendar date of `date`. */
export function pkDateKey(date: Date): string {
  return new Date(date.getTime() + PKT_OFFSET_MS).toISOString().slice(0, 10);
}

/** UTC instant of 00:00 Pakistan time on the given date key. */
export function pkStartOfDateKey(key: string): Date {
  return new Date(new Date(`${key}T00:00:00.000Z`).getTime() - PKT_OFFSET_MS);
}

/** UTC instant of 00:00 Pakistan time on the day of `date`. */
export function pkDayStart(date: Date): Date {
  return pkStartOfDateKey(pkDateKey(date));
}

/** Bucket key of a Pakistan calendar date: the day, the Monday of its week, or the first of its month. */
export function bucketOf(dateKey: string, groupBy: RevenueGroupBy): string {
  if (groupBy === 'month') return `${dateKey.slice(0, 7)}-01`;
  if (groupBy === 'week') {
    const day = new Date(`${dateKey}T00:00:00.000Z`);
    const back = (day.getUTCDay() + 6) % 7; // 0 = Monday
    return new Date(day.getTime() - back * DAY_MS).toISOString().slice(0, 10);
  }
  return dateKey;
}

/** All bucket keys covering [from, to). */
function bucketsBetween(from: Date, to: Date, groupBy: RevenueGroupBy): string[] {
  const keys: string[] = [];
  const seen = new Set<string>();
  for (let t = pkDayStart(from).getTime(); t < to.getTime(); t += DAY_MS) {
    const key = bucketOf(pkDateKey(new Date(t)), groupBy);
    if (!seen.has(key)) {
      seen.add(key);
      keys.push(key);
    }
  }
  return keys;
}

// ---------------------------------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------------------------------

/** One period of the report (and the shape of `totals`). */
export interface RevenueFigures {
  /** Product orders: captured − refunds (discounts are already deducted from what customers paid). */
  orders: number;
  /** Services (bookings + milestones): captured − refunds. */
  services: number;
  /** Captured sales + the platform discounts given on them. */
  grossSales: number;
  /** Discount codes funded by Poday Wala on orders and bookings. */
  discounts: number;
  /** Completed refunds of orders / bookings / milestones. */
  refunds: number;
  /** grossSales − refunds − discounts (= orders + services). */
  sales: number;
  /** AI design packages: captured − refunds. */
  aiSales: number;
  expenses: number;
  /** sales + aiSales − expenses. */
  net: number;
}

export interface RevenuePeriod extends RevenueFigures {
  /** Bucket start date (Pakistan time), "YYYY-MM-DD". */
  period: string;
}

export interface RevenueReport {
  from: string;
  to: string;
  groupBy: RevenueGroupBy;
  currency: 'PKR';
  totals: RevenueFigures;
  /** Breakdown of `totals.expenses`. */
  expenseBreakdown: { recorded: Record<string, number>; aiApiMetered: number; smsMetered: number };
  series: RevenuePeriod[];
  /** Development-simulator ("TEST MODE") payments in the range - excluded from every figure above. */
  testMode: { sales: number; aiSales: number; payments: number };
  labels: Record<keyof RevenueFigures, string>;
}

function emptyFigures(): RevenueFigures {
  return { orders: 0, services: 0, grossSales: 0, discounts: 0, refunds: 0, sales: 0, aiSales: 0, expenses: 0, net: 0 };
}

export const REVENUE_LABELS: Record<keyof RevenueFigures, string> = {
  orders: 'Product sales (after refunds)',
  services: 'Service sales (after refunds)',
  grossSales: 'Gross sales (before discounts and refunds)',
  discounts: 'Discount codes',
  refunds: 'Refunds',
  sales: 'Sales revenue',
  aiSales: 'AI design package sales',
  expenses: 'Expenses',
  net: 'Net (sales + AI sales − expenses)',
};

/** Builds the revenue report for [from, to). */
export async function buildRevenueReport(input: { from: Date; to: Date; groupBy: RevenueGroupBy }): Promise<RevenueReport> {
  const { from, to, groupBy } = input;
  const range = { gte: from, lt: to };
  // Expenses are dated by calendar day: every Pakistan day touched by the range.
  const firstDay = new Date(`${pkDateKey(from)}T00:00:00.000Z`);
  const lastDay = new Date(`${pkDateKey(new Date(to.getTime() - 1))}T00:00:00.000Z`);

  const [payments, refunds, discounts, expenses, aiDaily, smsDaily, test] = await Promise.all([
    prisma.payment.findMany({
      where: { status: { in: [...CAPTURED_STATUSES] }, paidAt: range, isSimulated: false, purpose: { in: [...SALES_PURPOSES, 'AI_PACKAGE'] } },
      select: { purpose: true, amount: true, paidAt: true },
    }),
    prisma.refund.findMany({
      where: { status: 'COMPLETED', processedAt: range, payment: { isSimulated: false, purpose: { in: [...SALES_PURPOSES, 'AI_PACKAGE'] } } },
      select: { amount: true, processedAt: true, payment: { select: { purpose: true } } },
    }),
    prisma.discountRedemption.findMany({
      where: { payment: { purpose: { in: [...SALES_PURPOSES] }, status: { in: [...CAPTURED_STATUSES] }, paidAt: range, isSimulated: false } },
      select: { amount: true, payment: { select: { paidAt: true } } },
    }),
    prisma.expense.findMany({ where: { incurredOn: { gte: firstDay, lte: lastDay } }, select: { category: true, amount: true, incurredOn: true } }),
    prisma.$queryRaw<Array<{ day: string; pkr: bigint | null }>>(Prisma.sql`
      SELECT to_char(("createdAt" AT TIME ZONE 'Asia/Karachi')::date, 'YYYY-MM-DD') AS day, SUM("costPkr")::bigint AS pkr
      FROM "AiRequest" WHERE "createdAt" >= ${from} AND "createdAt" < ${to} AND "model" <> ${SIMULATOR_MODEL} GROUP BY 1`),
    prisma.$queryRaw<Array<{ day: string; pkr: bigint | null }>>(Prisma.sql`
      SELECT to_char(("sentAt" AT TIME ZONE 'Asia/Karachi')::date, 'YYYY-MM-DD') AS day, SUM("costPkr")::bigint AS pkr
      FROM "OtpRequest" WHERE "sentAt" >= ${from} AND "sentAt" < ${to} AND "costPkr" IS NOT NULL GROUP BY 1`),
    prisma.payment.findMany({
      where: { status: { in: [...CAPTURED_STATUSES] }, paidAt: range, isSimulated: true, purpose: { in: [...SALES_PURPOSES, 'AI_PACKAGE'] } },
      select: { purpose: true, amount: true, refundedAmount: true },
    }),
  ]);

  const series = new Map<string, RevenuePeriod>(bucketsBetween(from, to, groupBy).map((period) => [period, { period, ...emptyFigures() }]));
  const totals = emptyFigures();
  const at = (date: Date | null): RevenueFigures[] => {
    const point = series.get(bucketOf(pkDateKey(date ?? from), groupBy));
    return point ? [totals, point] : [totals];
  };
  const atDay = (dayKey: string): RevenueFigures[] => {
    const point = series.get(bucketOf(dayKey, groupBy));
    return point ? [totals, point] : [totals];
  };

  for (const p of payments) {
    for (const f of at(p.paidAt)) {
      if (p.purpose === 'AI_PACKAGE') f.aiSales += p.amount;
      else if (p.purpose === 'ORDER') f.orders += p.amount;
      else f.services += p.amount;
    }
  }
  for (const r of refunds) {
    for (const f of at(r.processedAt)) {
      if (r.payment.purpose === 'AI_PACKAGE') f.aiSales -= r.amount;
      else {
        f.refunds += r.amount;
        if (r.payment.purpose === 'ORDER') f.orders -= r.amount;
        else f.services -= r.amount;
      }
    }
  }
  for (const d of discounts) {
    for (const f of at(d.payment?.paidAt ?? null)) f.discounts += d.amount;
  }

  const recorded: Record<string, number> = {};
  for (const e of expenses) {
    recorded[e.category] = (recorded[e.category] ?? 0) + e.amount;
    for (const f of atDay(e.incurredOn.toISOString().slice(0, 10))) f.expenses += e.amount;
  }
  let aiApiMetered = 0;
  for (const row of aiDaily) {
    const value = Number(row.pkr ?? 0);
    aiApiMetered += value;
    for (const f of atDay(row.day)) f.expenses += value;
  }
  let smsMetered = 0;
  for (const row of smsDaily) {
    const value = Math.round(Number(row.pkr ?? 0));
    smsMetered += value;
    for (const f of atDay(row.day)) f.expenses += value;
  }

  for (const f of [totals, ...series.values()]) {
    // Captured amounts are already net of the discount: gross adds it back so sales = gross − refunds − discounts.
    f.sales = f.orders + f.services;
    f.grossSales = f.sales + f.refunds + f.discounts;
    f.net = f.sales + f.aiSales - f.expenses;
  }

  const testSales = test.filter((p) => p.purpose !== 'AI_PACKAGE').reduce((sum, p) => sum + p.amount - p.refundedAmount, 0);
  const testAi = test.filter((p) => p.purpose === 'AI_PACKAGE').reduce((sum, p) => sum + p.amount - p.refundedAmount, 0);

  return {
    from: from.toISOString(),
    to: to.toISOString(),
    groupBy,
    currency: 'PKR',
    totals,
    expenseBreakdown: { recorded, aiApiMetered, smsMetered },
    series: [...series.values()],
    testMode: { sales: testSales, aiSales: testAi, payments: test.length },
    labels: REVENUE_LABELS,
  };
}
