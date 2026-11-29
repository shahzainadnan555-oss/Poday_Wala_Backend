/**
 * Finance routes - OWNER: PAYMENTS. Full reference: poday_wala_backend/docs/api/payments.md
 *
 * Single-vendor (docs/SINGLE_VENDOR_PLAN.md §2.1): seller statements, settlements and payouts were removed,
 * and the finance admin API moved to /api/v1/admin/finance/* (WS2, src/modules/admin/finance.ts).
 *
 * Default export → prefix /api/v1/finance: registers NOTHING (kept only because src/app.ts still mounts it;
 * the lead may drop that registration).
 * invoiceRoutes → prefix /api/v1/invoices: GET /, GET /:id, GET /:id/html (printable; issuer Poday Wala,
 * "Paid digitally via …").
 * Contracts used by other slices: ./commission.ts, ./ledger.ts, ./reconciliation.ts, ./invoices.ts.
 */
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';

import { authUser, hasAdminPermission, optionalAuth, requireAuth } from '../../lib/auth/guards';
import { prisma } from '../../lib/db';
import { notFound } from '../../lib/errors';
import { pageQuerySchema, paginate, parseParams, parseQuery, zId } from '../../lib/http';
import { apiUrl, signPageToken, verifyPageToken } from '../payments/config';
import { nonces, sendHtml } from '../payments/html-page';
import { getInvoiceIssuer, renderInvoiceHtml, toInvoiceDTO } from './invoices';

const idParams = z.object({ id: zId });

/** /api/v1/finance - intentionally empty (single-vendor). */
const financeRoutes: FastifyPluginAsync = async () => {};

export default financeRoutes;

// ------------------------------------------------------------------------ invoices ---------------------

async function loadInvoice(id: string) {
  return prisma.invoice.findUnique({ where: { id }, include: { payment: true, user: { select: { name: true, email: true, phone: true } } } });
}

/** Invoices under /api/v1/invoices. */
export const invoiceRoutes: FastifyPluginAsync = async (app) => {
  app.get('/', { preHandler: requireAuth }, async (req) => {
    const query = parseQuery(pageQuerySchema, req);
    const where = { userId: authUser(req).id };
    const issuer = await getInvoiceIssuer();
    return paginate(
      query,
      (args) => prisma.invoice.findMany({ where, orderBy: { issuedAt: 'desc' }, ...args, include: { payment: true } }),
      () => prisma.invoice.count({ where }),
      (row) => ({ ...toInvoiceDTO(row), issuer, htmlUrl: apiUrl(`/api/v1/invoices/${row.id}/html?t=${signPageToken('invoice', row.id)}`) }),
    );
  });

  app.get('/:id', { preHandler: requireAuth }, async (req) => {
    const { id } = parseParams(idParams, req);
    const me = authUser(req);
    const invoice = await loadInvoice(id);
    if (!invoice || (invoice.userId !== me.id && !hasAdminPermission(me, 'FINANCE'))) throw notFound('Invoice not found.');
    return { ...toInvoiceDTO(invoice), issuer: await getInvoiceIssuer(), htmlUrl: apiUrl(`/api/v1/invoices/${invoice.id}/html?t=${signPageToken('invoice', invoice.id)}`) };
  });

  app.get('/:id/html', { preHandler: optionalAuth, config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req: FastifyRequest, reply: FastifyReply) => {
    const { id } = parseParams(idParams, req);
    const token = (req.query as Record<string, unknown> | undefined)?.t;
    const invoice = await loadInvoice(id);
    const viewer = req.user;
    const allowed = invoice !== null && (verifyPageToken(token, 'invoice', id) || (viewer !== null && (invoice.userId === viewer.id || hasAdminPermission(viewer, 'FINANCE'))));
    if (!invoice || !allowed) throw notFound('Invoice not found.');
    return sendHtml(reply, renderInvoiceHtml({ invoice, payer: invoice.user, issuer: await getInvoiceIssuer(), nonce: nonces(reply) }));
  });
};
