/**
 * Payments routes - OWNER: PAYMENTS. Full reference: poday_wala_backend/docs/api/payments.md
 *
 * Default export → prefix /api/v1/payments:
 *   GET  /payable?purpose=&referenceId=   server truth { amount, description, discountEligible, methods }
 *   POST /                                { purpose, referenceId, method, wallet?, discountCode? } + Idempotency-Key
 *   GET  /                                my payments (paginated)
 *   GET  /:id                             payer or finance admin; triggers a throttled provider inquiry while open
 *   POST /:id/cancel                      payer cancels an open payment (FAILED, CANCELLED_BY_USER)
 *   /callbacks/<provider>/…               provider return / IPN / webhook (./callbacks.ts)
 * payPageRoutes → prefix /pay: HTML pages (./pages.ts).
 */
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';

import { authUser, requireAuth } from '../../lib/auth/guards';
import { PaymentMethod, PaymentPurpose, PaymentStatus, prisma } from '../../lib/db';
import { pageQuerySchema, parseBody, parseParams, parseQuery, zId } from '../../lib/http';
import { zPkMobile } from '../../lib/phone';
import { callbackRoutes } from './callbacks';
import { idempotencyKeyFrom, withIdempotency } from './idempotency';
import { cancelPayment, createPayment, getPayable, getPaymentWithRefresh, listMyPayments, paymentDTO } from './service';

const payableQuery = z.object({ purpose: z.enum(PaymentPurpose), referenceId: zId });

const createBody = z.object({
  purpose: z.enum(PaymentPurpose),
  referenceId: zId,
  method: z.enum(PaymentMethod, { error: 'Choose JazzCash, Easypaisa, Raast or a debit/credit card. Poday Wala is 100% cashless.' }),
  wallet: z
    .object({
      mobileNumber: zPkMobile,
      cnicLast6: z
        .string()
        .trim()
        .regex(/^\d{6}$/, 'Enter the last 6 digits of your CNIC.')
        .optional(),
    })
    .optional(),
  discountCode: z
    .string()
    .trim()
    .max(40)
    .optional()
    .transform((value) => (value ? value : undefined)),
});

const listQuery = pageQuerySchema.extend({ status: z.enum(PaymentStatus).optional(), purpose: z.enum(PaymentPurpose).optional() });
const idParams = z.object({ id: zId });

const paymentsRoutes: FastifyPluginAsync = async (app) => {
  await app.register(callbackRoutes, { prefix: '/callbacks' });

  app.get('/payable', { preHandler: requireAuth }, async (req) => {
    const me = authUser(req);
    const query = parseQuery(payableQuery, req);
    return getPayable(me.id, query.purpose, query.referenceId);
  });

  app.post('/', { preHandler: requireAuth, config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req, reply) => {
    const me = authUser(req);
    const body = parseBody(createBody, req);
    const key = idempotencyKeyFrom(req);
    const result = await withIdempotency({ key, userId: me.id, scope: 'payments.create', request: body }, async () => {
      const { payment, reused } = await createPayment({
        userId: me.id,
        purpose: body.purpose,
        referenceId: body.referenceId,
        method: body.method,
        wallet: body.wallet ? { mobileNumber: body.wallet.mobileNumber, cnicLast6: body.wallet.cnicLast6 ?? null } : null,
        discountCode: body.discountCode ?? null,
        idempotencyKey: key,
        client: { ip: req.ip ?? null, userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null },
      });
      return { statusCode: reused ? 200 : 201, body: { paymentId: payment.id, reused } };
    });
    // Rebuilt from the current row every time, so replays carry the current status and fresh page tokens.
    const payment = await prisma.payment.findUniqueOrThrow({ where: { id: result.body.paymentId } });
    const dto = await paymentDTO(payment);
    if (result.replayed) void reply.header('idempotent-replayed', 'true');
    return reply.code(result.statusCode).send({ payment: dto, nextAction: dto.nextAction, reused: result.body.reused });
  });

  app.get('/', { preHandler: requireAuth }, async (req) => {
    const me = authUser(req);
    return listMyPayments(me.id, parseQuery(listQuery, req));
  });

  app.get('/:id', { preHandler: requireAuth }, async (req) => {
    const { id } = parseParams(idParams, req);
    return getPaymentWithRefresh(id, authUser(req));
  });

  app.post('/:id/cancel', { preHandler: requireAuth }, async (req) => {
    const { id } = parseParams(idParams, req);
    return cancelPayment(id, authUser(req));
  });
};

export default paymentsRoutes;

export { payPageRoutes } from './pages';
