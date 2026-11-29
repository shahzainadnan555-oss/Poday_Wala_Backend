/**
 * Admin dashboard - OWNER: WS2. GET /api/v1/admin/dashboard (any office staff). Contract: docs/api/admin.md §1.
 *
 * Every section is computed from stored records. A section the caller has no permission for is `null`.
 * Sales are single-vendor sales (captured payments minus refunds); development-simulator payments are reported
 * separately as `testMode`. Days follow Pakistan time.
 */
import type { AuthUser } from '../../lib/auth/guards';
import { hasAdminPermission } from '../../lib/auth/guards';
import { prisma, Prisma, type AdminPermission } from '../../lib/db';
import { findHouseUserId, getHouse, HOUSE_STORE_SLUG } from '../../lib/house';
import { getSetting } from '../../lib/settings';
import { SIMULATOR_MODEL } from '../ai/usage';
import { firstNameOf } from '../reviews/dto';
import { CAPTURED_STATUSES, pkDayStart } from './revenue';

const DAY_MS = 24 * 3_600_000;
const OPEN_COMPLAINT = ['OPEN', 'IN_REVIEW', 'AWAITING_USER'] as const;
const ACTIVE_QUOTATION = ['SUBMITTED', 'REVISED', 'ACCEPTED'] as const;
const OPEN_QUOTATION = ['SUBMITTED', 'REVISED'] as const;
const QUOTING_PROJECT = ['AWAITING_QUOTATIONS', 'QUOTATIONS_RECEIVED'] as const;
const TODAY_JOB = ['CONFIRMED', 'SCHEDULED', 'IN_PROGRESS', 'AWAITING_CUSTOMER_APPROVAL', 'COMPLETED'] as const;

export type AlertSeverity = 'CRITICAL' | 'WARNING' | 'INFO';

/** One dashboard alert; `route` is the admin app screen that handles it. */
export interface DashboardAlertDTO {
  code: string;
  severity: AlertSeverity;
  count: number;
  message: string;
  route: string;
}

export interface SalesWindowDTO {
  orders: number;
  services: number;
  ai: number;
  total: number;
  /** Development-simulator payments (never included in the other figures). */
  testMode: number;
}

export interface TodaysJobDTO {
  bookingId: string;
  ref: string;
  projectTitle: string;
  customerFirstName: string;
  scheduledStart: string | null;
  status: string;
  teamLead: string | null;
}

export interface DashboardDTO {
  generatedAt: string;
  sales: { today: SalesWindowDTO; last7Days: SalesWindowDTO; last30Days: SalesWindowDTO } | null;
  orders: { toConfirm: number; toDispatch: number; outForDelivery: number } | null;
  services: {
    newRequests: { count: number; oldestAt: string | null };
    siteVisitsToday: number;
    quotationsAwaitingCustomer: number;
    quotationsExpiring48h: number;
    jobsToSchedule: number;
    jobsToday: number;
    awaitingApproval: number;
    unreadMessages: number;
  } | null;
  support: { openComplaints: number; openDisputes: number } | null;
  store: { lowStock: number; withoutPhotos: number } | null;
  finance: { refundsPending: number; refundsFailed: number; paymentsNeedingReview: number } | null;
  ai: { spendTodayUsd: number; budgetUsd: number } | null;
  todaysJobs: TodaysJobDTO[] | null;
  alerts: DashboardAlertDTO[];
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

async function salesWindow(since: Date, now: Date): Promise<SalesWindowDTO> {
  const groups = await prisma.payment.groupBy({
    by: ['purpose', 'isSimulated'],
    where: { status: { in: [...CAPTURED_STATUSES] }, paidAt: { gte: since, lte: now }, purpose: { in: ['ORDER', 'BOOKING', 'MILESTONE', 'AI_PACKAGE'] } },
    _sum: { amount: true, refundedAmount: true },
  });
  const out: SalesWindowDTO = { orders: 0, services: 0, ai: 0, total: 0, testMode: 0 };
  for (const g of groups) {
    const net = (g._sum.amount ?? 0) - (g._sum.refundedAmount ?? 0);
    if (g.isSimulated) out.testMode += net;
    else if (g.purpose === 'ORDER') out.orders += net;
    else if (g.purpose === 'AI_PACKAGE') out.ai += net;
    else out.services += net;
  }
  out.total = out.orders + out.services + out.ai;
  return out;
}

/** House store + house user health (read-only: never creates the house). */
async function houseHealth(): Promise<{ storeId: string | null; healthy: boolean; problems: string[] }> {
  const [store, houseUserId] = await Promise.all([
    prisma.supplierProfile.findUnique({ where: { slug: HOUSE_STORE_SLUG }, select: { id: true, verificationStatus: true } }),
    findHouseUserId(),
  ]);
  const user = houseUserId ? await prisma.user.findUnique({ where: { id: houseUserId }, select: { status: true } }) : null;
  const problems: string[] = [];
  if (!store) problems.push('the Poday Wala store record is missing');
  else if (store.verificationStatus !== 'APPROVED') problems.push('the Poday Wala store is not approved');
  if (!user) problems.push('the internal store account is missing');
  else if (user.status !== 'ACTIVE') problems.push('the internal store account is not active');
  return { storeId: store?.id ?? null, healthy: problems.length === 0, problems };
}

/** Builds the dashboard for `admin`. */
export async function buildDashboard(admin: Pick<AuthUser, 'roles' | 'adminPermissions'>, now = new Date()): Promise<DashboardDTO> {
  const can = (permission: AdminPermission) => hasAdminPermission(admin, permission);
  const todayStart = pkDayStart(now);
  const tomorrowStart = new Date(todayStart.getTime() + DAY_MS);
  const alerts: DashboardAlertDTO[] = [];
  const health = await houseHealth();

  if (!health.healthy) {
    alerts.push({
      code: 'HOUSE_UNHEALTHY',
      severity: 'CRITICAL',
      count: 1,
      message: `The shop is hidden from customers: ${health.problems.join(' and ')}. Contact the technical team.`,
      route: '/admin/settings',
    });
  }

  const sales = can('FINANCE')
    ? {
        today: await salesWindow(todayStart, now),
        last7Days: await salesWindow(new Date(now.getTime() - 7 * DAY_MS), now),
        last30Days: await salesWindow(new Date(now.getTime() - 30 * DAY_MS), now),
      }
    : null;

  const orders = can('ORDERS')
    ? await (async () => {
        const [toConfirm, toDispatch, outForDelivery] = await Promise.all([
          prisma.order.count({ where: { status: 'PAID' } }),
          prisma.order.count({ where: { status: { in: ['CONFIRMED', 'PROCESSING'] } } }),
          prisma.order.count({ where: { status: 'OUT_FOR_DELIVERY' } }),
        ]);
        if (toConfirm > 0) alerts.push({ code: 'ORDERS_TO_CONFIRM', severity: 'WARNING', count: toConfirm, message: `${plural(toConfirm, 'paid order')} waiting to be confirmed.`, route: '/admin/orders' });
        return { toConfirm, toDispatch, outForDelivery };
      })()
    : null;

  let todaysJobs: TodaysJobDTO[] | null = null;
  const services = can('PROJECTS')
    ? await (async () => {
        const { teamProfileId } = await getHouse();
        const newRequestWhere: Prisma.ProjectWhereInput = {
          status: 'AWAITING_QUOTATIONS',
          quotations: { none: { professionalId: teamProfileId, status: { in: [...ACTIVE_QUOTATION] } } },
        };
        const openQuotation: Prisma.QuotationWhereInput = {
          professionalId: teamProfileId,
          status: { in: [...OPEN_QUOTATION] },
          validUntil: { gt: now },
          project: { status: { in: [...QUOTING_PROJECT] } },
        };
        const todayRange = { gte: todayStart, lt: tomorrowStart };
        const [newCount, oldest, siteVisitsToday, quotationsAwaitingCustomer, quotationsExpiring48h, jobsToSchedule, awaitingApproval, jobs, unread] = await Promise.all([
          prisma.project.count({ where: newRequestWhere }),
          prisma.project.findFirst({ where: newRequestWhere, orderBy: [{ submittedAt: { sort: 'asc', nulls: 'last' } }, { createdAt: 'asc' }], select: { submittedAt: true, createdAt: true } }),
          prisma.project.count({ where: { siteVisitAt: todayRange, status: { notIn: ['CANCELLED', 'DRAFT'] } } }),
          prisma.quotation.count({ where: openQuotation }),
          prisma.quotation.count({ where: { ...openQuotation, validUntil: { gt: now, lte: new Date(now.getTime() + 48 * 3_600_000) } } }),
          prisma.booking.count({ where: { status: 'CONFIRMED', scheduledStart: null } }),
          prisma.booking.count({ where: { status: 'AWAITING_CUSTOMER_APPROVAL' } }),
          prisma.booking.findMany({
            where: { scheduledStart: todayRange, status: { in: [...TODAY_JOB] } },
            orderBy: [{ scheduledStart: 'asc' }, { id: 'asc' }],
            take: 100,
            select: {
              id: true,
              ref: true,
              status: true,
              scheduledStart: true,
              project: { select: { title: true } },
              customer: { select: { name: true } },
              assignments: { where: { isLead: true }, take: 1, select: { teamMember: { select: { name: true } } } },
            },
          }),
          // Customer messages in house conversations not yet read by staff.
          prisma.$queryRaw<Array<{ count: bigint }>>(Prisma.sql`
            SELECT COUNT(*)::bigint AS count FROM "Message" m JOIN "Conversation" c ON c."id" = m."conversationId"
            WHERE c."professionalId" = ${teamProfileId}::uuid AND m."senderUserId" = c."customerId" AND m."readAt" IS NULL`),
        ]);
        todaysJobs = jobs.map((b) => ({
          bookingId: b.id,
          ref: b.ref,
          projectTitle: b.project.title,
          customerFirstName: firstNameOf(b.customer.name),
          scheduledStart: b.scheduledStart?.toISOString() ?? null,
          status: b.status,
          teamLead: b.assignments[0]?.teamMember.name ?? null,
        }));
        const unreadMessages = Number(unread[0]?.count ?? 0);
        if (newCount > 0) alerts.push({ code: 'REQUESTS_NEW', severity: 'WARNING', count: newCount, message: `${plural(newCount, 'new service request')} waiting for a quotation.`, route: '/admin/requests' });
        if (jobsToSchedule > 0) alerts.push({ code: 'JOBS_TO_SCHEDULE', severity: 'WARNING', count: jobsToSchedule, message: `${plural(jobsToSchedule, 'paid job')} without dates.`, route: '/admin/jobs' });
        if (quotationsExpiring48h > 0) alerts.push({ code: 'QUOTATIONS_EXPIRING', severity: 'INFO', count: quotationsExpiring48h, message: `${plural(quotationsExpiring48h, 'quotation')} expire within 48 hours.`, route: '/admin/requests' });
        if (unreadMessages > 0) alerts.push({ code: 'MESSAGES_UNREAD', severity: 'INFO', count: unreadMessages, message: `${plural(unreadMessages, 'unread customer message')}.`, route: '/admin/messages' });
        return {
          newRequests: { count: newCount, oldestAt: oldest ? (oldest.submittedAt ?? oldest.createdAt).toISOString() : null },
          siteVisitsToday,
          quotationsAwaitingCustomer,
          quotationsExpiring48h,
          jobsToSchedule,
          jobsToday: jobs.length,
          awaitingApproval,
          unreadMessages,
        };
      })()
    : null;

  const support = can('SUPPORT')
    ? await (async () => {
        const groups = await prisma.complaint.groupBy({ by: ['type'], where: { status: { in: [...OPEN_COMPLAINT] } }, _count: { _all: true } });
        const openComplaints = groups.find((g) => g.type === 'COMPLAINT')?._count._all ?? 0;
        const openDisputes = groups.find((g) => g.type === 'DISPUTE')?._count._all ?? 0;
        if (openDisputes > 0) alerts.push({ code: 'DISPUTES_OPEN', severity: 'CRITICAL', count: openDisputes, message: `${plural(openDisputes, 'open dispute')}.`, route: '/admin/support' });
        if (openComplaints > 0) alerts.push({ code: 'COMPLAINTS_OPEN', severity: 'WARNING', count: openComplaints, message: `${plural(openComplaints, 'open complaint')}.`, route: '/admin/support' });
        return { openComplaints, openDisputes };
      })()
    : null;

  const store = can('CATALOG')
    ? await (async () => {
        const threshold = await getSetting('store.lowStockThreshold');
        const storeId = health.storeId;
        const [lowStock, withoutPhotos, flaggedReviews] = await Promise.all([
          storeId ? prisma.product.count({ where: { supplierId: storeId, status: { not: 'ARCHIVED' }, quoteOnly: false, trackInventory: true, stockQuantity: { lte: threshold } } }) : 0,
          storeId ? prisma.product.count({ where: { supplierId: storeId, status: { not: 'ARCHIVED' }, images: { none: {} } } }) : 0,
          prisma.review.count({ where: { status: 'FLAGGED' } }),
        ]);
        if (lowStock > 0) alerts.push({ code: 'LOW_STOCK', severity: 'WARNING', count: lowStock, message: `${plural(lowStock, 'product')} low on stock.`, route: '/admin/products' });
        if (withoutPhotos > 0) alerts.push({ code: 'PRODUCTS_WITHOUT_PHOTOS', severity: 'INFO', count: withoutPhotos, message: `${plural(withoutPhotos, 'product')} without photos.`, route: '/admin/products' });
        if (flaggedReviews > 0) alerts.push({ code: 'REVIEWS_FLAGGED', severity: 'INFO', count: flaggedReviews, message: `${plural(flaggedReviews, 'reported review')} to moderate.`, route: '/admin/reviews' });
        return { lowStock, withoutPhotos };
      })()
    : null;

  const finance = can('FINANCE')
    ? await (async () => {
        const [refundsPending, refundsFailed, paymentsNeedingReview] = await Promise.all([
          prisma.refund.count({ where: { status: { in: ['REQUESTED', 'APPROVED', 'PROCESSING'] } } }),
          prisma.refund.count({ where: { status: 'FAILED' } }),
          prisma.payment.count({ where: { reviewRequired: true } }),
        ]);
        if (paymentsNeedingReview > 0) alerts.push({ code: 'PAYMENTS_NEED_REVIEW', severity: 'CRITICAL', count: paymentsNeedingReview, message: `${plural(paymentsNeedingReview, 'payment')} need finance review.`, route: '/admin/payments' });
        if (refundsFailed > 0) alerts.push({ code: 'REFUNDS_FAILED', severity: 'CRITICAL', count: refundsFailed, message: `${plural(refundsFailed, 'refund')} failed at the payment provider.`, route: '/admin/refunds' });
        if (refundsPending > 0) alerts.push({ code: 'REFUNDS_PENDING', severity: 'WARNING', count: refundsPending, message: `${plural(refundsPending, 'refund')} waiting for finance.`, route: '/admin/refunds' });
        return { refundsPending, refundsFailed, paymentsNeedingReview };
      })()
    : null;

  const ai = can('AI')
    ? await (async () => {
        const [cost, budgetUsd] = await Promise.all([
          prisma.aiRequest.aggregate({ where: { createdAt: { gte: todayStart }, model: { not: SIMULATOR_MODEL } }, _sum: { costUsdMicros: true } }),
          getSetting('ai.globalDailyBudgetUsd'),
        ]);
        const micros = cost._sum.costUsdMicros ?? 0;
        const spendTodayUsd = Math.round(micros / 10_000) / 100;
        const usedPercent = budgetUsd > 0 ? Math.round((micros / (budgetUsd * 1_000_000)) * 100) : null;
        if (usedPercent !== null && usedPercent >= 80) {
          alerts.push({ code: 'AI_BUDGET_HIGH', severity: usedPercent >= 100 ? 'CRITICAL' : 'WARNING', count: 1, message: `AI spend today is at ${usedPercent}% of the daily budget.`, route: '/admin/ai' });
        }
        return { spendTodayUsd, budgetUsd };
      })()
    : null;

  const rank: Record<AlertSeverity, number> = { CRITICAL: 0, WARNING: 1, INFO: 2 };
  alerts.sort((a, b) => rank[a.severity] - rank[b.severity]);
  return { generatedAt: now.toISOString(), sales, orders, services, support, store, finance, ai, todaysJobs, alerts };
}
