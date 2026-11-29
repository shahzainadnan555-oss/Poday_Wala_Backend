/**
 * Admin - finance (permission FINANCE). OWNER: WS2 (admin); money services are WS1's (refunds, reconciliation,
 * ledger, invoices) - this module only exposes them under /api/v1/admin/finance with validation and audit,
 * plus expenses.
 *
 * SINGLE-VENDOR: commission rules / records, settlements, seller plans and subscriptions were removed
 * (docs/SINGLE_VENDOR_PLAN.md §2.1). Automatic costs (metered AI API calls, metered SMS, gateway fees imported from provider settlement reports)
 * are read-only; manual expenses are created / edited / deleted here.
 */
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';

import { authUser } from '../../lib/auth/guards';
import { ExpenseCategory, PaymentMethod, PaymentPurpose, PaymentStatus, prisma, RefundStatus, type Prisma } from '../../lib/db';
import { badRequest, conflict, notFound } from '../../lib/errors';
import { idParamsSchema, paginate, parseBody, parseParams, parseQuery, zDateTime, zId, zQueryBoolean, zRupees } from '../../lib/http';
import { SIMULATOR_MODEL } from '../ai/usage';
import { toInvoiceDTO } from '../finance/invoices';
import { getAccountBalances, getTrialBalance } from '../finance/ledger';
import { importSettlementReport, reconcile, SETTLEMENT_REPORT_PROVIDERS } from '../finance/reconciliation';
import { apiUrl, signPageToken } from '../payments/config';
import { toAdminPaymentDTO, toRefundDTO } from '../payments/dto';
import { inquireAndApply } from '../payments/inquiry';
import { approveRefund, completeManualRefund, getRefundableAmount, rejectRefund, requestRefund } from '../payments/refunds';
import { adminAudit, adminGuard, contains, dateRangeShape, isUuid, listQuery, orderBy, resolveRange, toUserRef, userRefSelect } from './common';
import { listNotes } from './operations';

/** User-facing names of the ledger accounts (single-vendor wording: Poday Wala's own sales). */
export const LEDGER_ACCOUNT_LABELS: Record<string, string> = {
  GATEWAY_CLEARING: 'Payment provider clearing',
  PLATFORM_COMMISSION_REVENUE: 'Sales revenue',
  PLATFORM_AI_REVENUE: 'AI design package sales',
  PLATFORM_SUBSCRIPTION_REVENUE: 'Legacy plan sales',
  PLATFORM_ADS_REVENUE: 'Legacy advertising sales',
  PROFESSIONAL_PAYABLE: 'Legacy service balance',
  SUPPLIER_PAYABLE: 'Legacy store balance',
  CUSTOMER_REFUNDS: 'Customer refunds',
  GATEWAY_FEES_EXPENSE: 'Payment provider fees',
};
const accountLabel = (account: string) => LEDGER_ACCOUNT_LABELS[account] ?? account;

// ---------------------------------------------------------------------------------------------------
// Expenses
// ---------------------------------------------------------------------------------------------------

const zDay = z.iso.date().transform((value) => new Date(`${value}T00:00:00.000Z`));

const expenseBody = z.object({
  category: z.enum(ExpenseCategory),
  amount: zRupees.min(1),
  incurredOn: zDay,
  description: z.string().trim().min(2).max(500),
  vendor: z.string().trim().max(120).nullable().optional(),
  reference: z.string().trim().max(120).nullable().optional(),
});

function expenseDTO(row: Prisma.ExpenseGetPayload<{ include: { recordedBy: { select: { id: true; name: true } } } }>) {
  return {
    id: row.id,
    category: row.category,
    amount: row.amount,
    incurredOn: row.incurredOn.toISOString().slice(0, 10),
    description: row.description,
    vendor: row.vendor,
    reference: row.reference,
    isAutomatic: row.isAutomatic,
    recordedBy: row.recordedBy,
    createdAt: row.createdAt.toISOString(),
  };
}

/** Automatic (metered) costs in a range - read-only, from stored usage records. */
export async function automaticCosts(from: Date, to: Date) {
  const [ai, aiSimulated, sms, gateway] = await Promise.all([
    prisma.aiRequest.aggregate({ where: { createdAt: { gte: from, lt: to }, model: { not: SIMULATOR_MODEL } }, _sum: { costPkr: true, costUsdMicros: true }, _count: { _all: true } }),
    prisma.aiRequest.count({ where: { createdAt: { gte: from, lt: to }, model: SIMULATOR_MODEL } }),
    prisma.otpRequest.aggregate({ where: { sentAt: { gte: from, lt: to }, costPkr: { not: null } }, _sum: { costPkr: true }, _count: { _all: true } }),
    prisma.expense.aggregate({ where: { isAutomatic: true, category: 'PAYMENT_GATEWAY_FEES', incurredOn: { gte: from, lt: to } }, _sum: { amount: true }, _count: { _all: true } }),
  ]);
  const smsUnpriced = await prisma.otpRequest.count({ where: { sentAt: { gte: from, lt: to }, costPkr: null, smsProvider: { not: 'console' } } });
  return {
    from: from.toISOString(),
    to: to.toISOString(),
    aiApi: { pkr: ai._sum.costPkr ?? 0, usdMicros: ai._sum.costUsdMicros ?? 0, requests: ai._count._all, simulatedRequestsExcluded: aiSimulated, source: 'Metered OpenAI calls (AiRequest), converted at the ai.usdToPkr rate.' },
    sms: { pkr: Math.round(sms._sum.costPkr ?? 0), messages: sms._count._all, unpricedMessages: smsUnpriced, source: 'Verification SMS (OtpRequest.costPkr) priced with sms.costPerMessagePkr; messages sent before a price was set are not counted.' },
    paymentGatewayFees: { pkr: gateway._sum.amount ?? 0, entries: gateway._count._all, source: 'Fees imported from the payment providers\' fee reports (Finance > Reconciliation).' },
  };
}

// ---------------------------------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------------------------------

export const adminFinanceRoutes: FastifyPluginAsync = async (app) => {
  const FINANCE = adminGuard('FINANCE');

  // ---- payments
  const paymentQuery = listQuery(['createdAt', 'amount', 'paidAt'] as const).extend({
    status: z.enum(PaymentStatus).optional(),
    method: z.enum(PaymentMethod).optional(),
    purpose: z.enum(PaymentPurpose).optional(),
    payerUserId: zId.optional(),
    reviewRequired: zQueryBoolean.optional(),
    isSimulated: zQueryBoolean.optional(),
    ...dateRangeShape,
  });
  app.get('/finance/payments', { preHandler: FINANCE }, async (req) => {
    const query = parseQuery(paymentQuery, req);
    const where: Prisma.PaymentWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.method ? { method: query.method } : {}),
      ...(query.purpose ? { purpose: query.purpose } : {}),
      ...(query.payerUserId ? { payerUserId: query.payerUserId } : {}),
      ...(query.reviewRequired !== undefined ? { reviewRequired: query.reviewRequired } : {}),
      ...(query.isSimulated !== undefined ? { isSimulated: query.isSimulated } : {}),
      ...(query.from || query.to ? { createdAt: { ...(query.from ? { gte: query.from } : {}), ...(query.to ? { lt: query.to } : {}) } } : {}),
      ...(query.q ? { OR: [...(isUuid(query.q) ? [{ id: query.q }, { referenceId: query.q }] : []), { ref: contains(query.q) }, { providerTxnId: query.q }, { providerRef: query.q.toUpperCase() }] } : {}),
    };
    const sort = query.sort === 'paidAt' ? [{ paidAt: { sort: query.order, nulls: 'last' } }, { id: query.order }] : orderBy(query.sort, query.order);
    return paginate(
      query,
      (args) => prisma.payment.findMany({ where, orderBy: sort as Prisma.PaymentOrderByWithRelationInput[], ...args, include: { invoice: { select: { id: true } }, payer: { select: userRefSelect } } }),
      () => prisma.payment.count({ where }),
      (row) => ({ ...toAdminPaymentDTO(row, { invoiceId: row.invoice?.id ?? null }), payer: toUserRef(row.payer) }),
    );
  });

  app.get('/finance/payments/:id', { preHandler: FINANCE }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const payment = await prisma.payment.findUnique({
      where: { id },
      include: {
        payer: { select: userRefSelect },
        invoice: { select: { id: true, number: true } },
        refunds: { orderBy: { createdAt: 'desc' } },
        events: { orderBy: { createdAt: 'desc' }, take: 100, select: { id: true, kind: true, signatureValid: true, processed: true, processingError: true, payload: true, createdAt: true } },
        ledgerTransactions: { include: { entries: { select: { account: true, partyUserId: true, debit: true, credit: true } } }, orderBy: { occurredAt: 'asc' } },
      },
    });
    if (!payment) throw notFound('Payment not found.');
    return {
      payment: toAdminPaymentDTO(payment, { invoiceId: payment.invoice?.id ?? null }),
      payer: toUserRef(payment.payer),
      invoice: payment.invoice,
      refundable: await getRefundableAmount(payment.id),
      refunds: payment.refunds.map(toRefundDTO),
      // Payloads are sanitised when stored (no secrets, hashes or card data; numbers masked).
      events: payment.events.map((e) => ({ ...e, createdAt: e.createdAt.toISOString() })),
      ledger: payment.ledgerTransactions.map((t) => ({ id: t.id, type: t.type, description: t.description, occurredAt: t.occurredAt.toISOString(), entries: t.entries.map((e) => ({ ...e, accountLabel: accountLabel(e.account) })) })),
      notes: await listNotes('Payment', payment.id),
    };
  });

  app.post('/finance/payments/:id/inquire', { preHandler: FINANCE, config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const before = await prisma.payment.findUnique({ where: { id }, select: { status: true } });
    if (!before) throw notFound('Payment not found.');
    const outcome = await inquireAndApply(id, { reason: 'JOB', force: true });
    const payment = await prisma.payment.findUniqueOrThrow({ where: { id } });
    await adminAudit(req, { action: 'admin.payment.inquire', entityType: 'Payment', entityId: id, before: { status: before.status }, after: { status: payment.status, inquired: outcome !== null } });
    return { inquired: outcome !== null, payment: toAdminPaymentDTO(payment) };
  });

  app.post('/finance/payments/:id/resolve-review', { preHandler: FINANCE }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const { note } = parseBody(z.object({ note: z.string().trim().min(3).max(1000) }), req);
    const updated = await prisma.$transaction(async (tx) => {
      const payment = await tx.payment.findUnique({ where: { id } });
      if (!payment) throw notFound('Payment not found.');
      const moved = await tx.payment.updateMany({ where: { id, reviewRequired: true }, data: { reviewRequired: false, reviewedAt: new Date(), reviewedByUserId: authUser(req).id, reviewNote: note } });
      if (moved.count !== 1) throw badRequest('This payment is not waiting for review.');
      await adminAudit(req, { action: 'admin.payment.resolve_review', entityType: 'Payment', entityId: id, before: { reviewReason: payment.reviewReason }, after: { note } }, tx);
      return tx.payment.findUniqueOrThrow({ where: { id } });
    });
    return toAdminPaymentDTO(updated);
  });

  // ---- refunds
  const refundQuery = listQuery(['createdAt', 'amount'] as const).extend({ status: z.enum(RefundStatus).optional(), paymentId: zId.optional(), isManual: zQueryBoolean.optional() });
  app.get('/finance/refunds', { preHandler: FINANCE }, async (req) => {
    const query = parseQuery(refundQuery, req);
    const where: Prisma.RefundWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.paymentId ? { paymentId: query.paymentId } : {}),
      ...(query.isManual !== undefined ? { isManual: query.isManual } : {}),
      ...(query.q ? { OR: [...(isUuid(query.q) ? [{ id: query.q }] : []), { ref: contains(query.q) }, { payment: { ref: contains(query.q) } }, { reason: contains(query.q) }] } : {}),
    };
    return paginate(
      query,
      (args) => prisma.refund.findMany({ where, orderBy: orderBy(query.sort, query.order), ...args, include: { payment: { select: { ref: true, method: true, purpose: true, amount: true, payer: { select: userRefSelect } } } } }),
      () => prisma.refund.count({ where }),
      (row) => ({ ...toRefundDTO(row), payment: { ref: row.payment.ref, method: row.payment.method, purpose: row.payment.purpose, amount: row.payment.amount }, payer: toUserRef(row.payment.payer) }),
    );
  });

  app.post('/finance/refunds', { preHandler: FINANCE }, async (req, reply) => {
    const body = parseBody(z.object({ paymentId: zId, amount: zRupees.min(1), reason: z.string().trim().min(3).max(1000), complaintId: zId.optional() }), req);
    const refund = await requestRefund({ ...body, requestedByUserId: authUser(req).id });
    // The refund service writes its own audit row inside its transaction; this adds the admin action.
    await adminAudit(req, { action: 'admin.refund.request', entityType: 'Refund', entityId: refund.id, after: { ...body, status: refund.status } });
    return reply.code(201).send(toRefundDTO(refund));
  });
  app.post('/finance/refunds/:id/approve', { preHandler: FINANCE }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const refund = await approveRefund(id, authUser(req).id);
    await adminAudit(req, { action: 'admin.refund.approve', entityType: 'Refund', entityId: id, after: { status: refund.status } });
    return toRefundDTO(refund);
  });
  app.post('/finance/refunds/:id/reject', { preHandler: FINANCE }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const { reason } = parseBody(z.object({ reason: z.string().trim().min(3).max(1000) }), req);
    const refund = await rejectRefund(id, authUser(req).id, reason);
    await adminAudit(req, { action: 'admin.refund.reject', entityType: 'Refund', entityId: id, after: { status: refund.status, reason } });
    return toRefundDTO(refund);
  });
  app.post('/finance/refunds/:id/complete', { preHandler: FINANCE }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const { reference } = parseBody(z.object({ reference: z.string().trim().min(3).max(200) }), req);
    const refund = await completeManualRefund(id, authUser(req).id, reference);
    await adminAudit(req, { action: 'admin.refund.complete', entityType: 'Refund', entityId: id, after: { status: refund.status, reference } });
    return toRefundDTO(refund);
  });

  // ---- reconciliation & ledger
  app.get('/finance/reconciliation', { preHandler: FINANCE }, async (req) => {
    const query = parseQuery(z.object({ from: zDateTime, to: zDateTime }), req);
    const range = resolveRange(query, 30, 400);
    return reconcile(range.from, range.to);
  });
  app.post('/finance/reconciliation/settlement-reports', { preHandler: FINANCE, bodyLimit: 6 * 1024 * 1024 }, async (req) => {
    const body = parseBody(z.object({ provider: z.enum(SETTLEMENT_REPORT_PROVIDERS), csv: z.string().min(1).max(5_000_000) }), req);
    const result = await importSettlementReport(body.provider, body.csv, { importedByUserId: authUser(req).id });
    await adminAudit(req, { action: 'admin.reconciliation.import', entityType: 'ProviderReport', entityId: null, after: { provider: body.provider, bytes: body.csv.length } });
    return result;
  });
  app.get('/finance/ledger/balances', { preHandler: FINANCE }, async (req) => {
    const query = parseQuery(z.object({ ...dateRangeShape, partyUserId: zId.optional() }), req);
    const [balances, trial] = await Promise.all([getAccountBalances({ from: query.from, to: query.to, partyUserId: query.partyUserId, byParty: Boolean(query.partyUserId) }), getTrialBalance()]);
    return { balances: balances.map((b) => ({ ...b, accountLabel: accountLabel(b.account) })), trialBalance: trial };
  });

  // ---- invoices
  const invoiceQuery = listQuery(['issuedAt', 'total'] as const).extend({ userId: zId.optional(), purpose: z.enum(PaymentPurpose).optional(), ...dateRangeShape });
  const invoiceLink = (id: string) => apiUrl(`/api/v1/invoices/${id}/html?t=${signPageToken('invoice', id)}`);
  app.get('/finance/invoices', { preHandler: FINANCE }, async (req) => {
    const query = parseQuery(invoiceQuery, req);
    const where: Prisma.InvoiceWhereInput = {
      ...(query.userId ? { userId: query.userId } : {}),
      ...(query.purpose ? { purpose: query.purpose } : {}),
      ...(query.from || query.to ? { issuedAt: { ...(query.from ? { gte: query.from } : {}), ...(query.to ? { lt: query.to } : {}) } } : {}),
      ...(query.q ? { OR: [{ number: contains(query.q) }, { payment: { ref: contains(query.q) } }, ...(isUuid(query.q) ? [{ id: query.q }, { paymentId: query.q }] : [])] } : {}),
    };
    return paginate(
      query,
      (args) => prisma.invoice.findMany({ where, orderBy: orderBy(query.sort, query.order), ...args, include: { payment: true, user: { select: userRefSelect } } }),
      () => prisma.invoice.count({ where }),
      (row) => ({ ...toInvoiceDTO(row), customer: toUserRef(row.user), htmlUrl: invoiceLink(row.id) }),
    );
  });
  app.get('/finance/invoices/:id', { preHandler: FINANCE }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const invoice = await prisma.invoice.findUnique({ where: { id }, include: { payment: true, user: { select: userRefSelect } } });
    if (!invoice) throw notFound('Invoice not found.');
    return { ...toInvoiceDTO(invoice), customer: toUserRef(invoice.user), htmlUrl: invoiceLink(invoice.id) };
  });

  // ---- expenses
  const expenseQuery = listQuery(['incurredOn', 'amount', 'createdAt'] as const).extend({ category: z.enum(ExpenseCategory).optional(), isAutomatic: zQueryBoolean.optional(), ...dateRangeShape });
  const expenseInclude = { recordedBy: { select: { id: true, name: true } } } as const;
  app.get('/finance/expenses', { preHandler: FINANCE }, async (req) => {
    const query = parseQuery(expenseQuery, req);
    const where: Prisma.ExpenseWhereInput = {
      ...(query.category ? { category: query.category } : {}),
      ...(query.isAutomatic !== undefined ? { isAutomatic: query.isAutomatic } : {}),
      ...(query.from || query.to ? { incurredOn: { ...(query.from ? { gte: query.from } : {}), ...(query.to ? { lt: query.to } : {}) } } : {}),
      ...(query.q ? { OR: [{ description: contains(query.q) }, { vendor: contains(query.q) }, { reference: contains(query.q) }] } : {}),
    };
    const [page, sum] = await Promise.all([
      paginate(query, (args) => prisma.expense.findMany({ where, include: expenseInclude, orderBy: orderBy(query.sort, query.order), ...args }), () => prisma.expense.count({ where }), expenseDTO),
      prisma.expense.aggregate({ where, _sum: { amount: true } }),
    ]);
    return { ...page, totalAmount: sum._sum.amount ?? 0 };
  });

  app.get('/finance/expenses/automatic-costs', { preHandler: FINANCE }, async (req) => {
    const range = resolveRange(parseQuery(z.object(dateRangeShape), req), 30, 400);
    return automaticCosts(range.from, range.to);
  });

  app.post('/finance/expenses', { preHandler: FINANCE }, async (req, reply) => {
    const body = parseBody(expenseBody, req);
    const row = await prisma.$transaction(async (tx) => {
      const created = await tx.expense.create({ data: { ...body, vendor: body.vendor ?? null, reference: body.reference ?? null, recordedByUserId: authUser(req).id, isAutomatic: false }, include: expenseInclude });
      await adminAudit(req, { action: 'admin.expense.create', entityType: 'Expense', entityId: created.id, after: body }, tx);
      return created;
    });
    return reply.code(201).send(expenseDTO(row));
  });

  app.patch('/finance/expenses/:id', { preHandler: FINANCE }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const body = parseBody(expenseBody.partial(), req);
    const row = await prisma.$transaction(async (tx) => {
      const before = await tx.expense.findUnique({ where: { id } });
      if (!before) throw notFound('Expense not found.');
      if (before.isAutomatic) throw conflict('Automatic costs are recorded by the system and cannot be edited.', { reason: 'AUTOMATIC_EXPENSE' });
      const updated = await tx.expense.update({ where: { id }, data: body, include: expenseInclude });
      await adminAudit(req, { action: 'admin.expense.update', entityType: 'Expense', entityId: id, before, after: body }, tx);
      return updated;
    });
    return expenseDTO(row);
  });

  app.delete('/finance/expenses/:id', { preHandler: FINANCE }, async (req, reply) => {
    const { id } = parseParams(idParamsSchema, req);
    await prisma.$transaction(async (tx) => {
      const before = await tx.expense.findUnique({ where: { id } });
      if (!before) throw notFound('Expense not found.');
      if (before.isAutomatic) throw conflict('Automatic costs are recorded by the system and cannot be deleted.', { reason: 'AUTOMATIC_EXPENSE' });
      await tx.expense.delete({ where: { id } });
      await adminAudit(req, { action: 'admin.expense.delete', entityType: 'Expense', entityId: id, before }, tx);
    });
    return reply.code(204).send();
  });
};
