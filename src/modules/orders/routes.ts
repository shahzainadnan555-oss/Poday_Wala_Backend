/**
 * Orders routes - OWNER: COMMERCE. Registered in src/app.ts.
 *
 * Default export → prefix /api/v1/orders (customer):
 *   POST /checkout/preview          { addressId, discountCode? }                       auth
 *   POST /checkout                  { addressId, discountCode?, notes?, expectedTotal? } auth + verified phone,
 *                                   optional Idempotency-Key (uuid) → 201 { orderGroup, payment, excludedItems }
 *   GET  /                          ?status=&groupStatus=&page=&pageSize=  checkouts with their orders
 *   GET  /groups/:id                one checkout (after paying, referenceId of the ORDER payment)
 *   GET  /:id                       order detail
 *   POST /:id/cancel                { reason }
 *   POST /:id/confirm-received
 * Staff fulfilment (confirm / dispatch / deliver) lives in the admin API: POST /api/v1/admin/orders/:id/status.
 * ORDER payment handler: ./register.ts. Contract: docs/api/commerce.md.
 */
import type { FastifyPluginAsync } from 'fastify';

import { authUser, requireAuth, requireVerifiedPhone } from '../../lib/auth/guards';
import { isUniqueViolation } from '../../lib/db';
import { idParamsSchema, parseBody, parseParams, parseQuery } from '../../lib/http';
import { placeOrder, previewCheckout } from './checkout';
import { CHECKOUT_SCOPE, findStoredResponse, readIdempotencyKey, requestHashOf } from './idempotency';
import { cancelOrderSchema, checkoutPreviewSchema, checkoutSchema, customerOrdersQuerySchema } from './schemas';
import { cancelCustomerOrder, confirmReceived, getCustomerOrder, getCustomerOrderGroup, listCustomerOrders } from './service';

const ordersRoutes: FastifyPluginAsync = async (app) => {
  app.post('/checkout/preview', { preHandler: requireAuth }, async (req) => {
    const me = authUser(req);
    return previewCheckout(me.id, parseBody(checkoutPreviewSchema, req), me.phoneVerified);
  });

  app.post(
    '/checkout',
    { preHandler: [requireAuth, requireVerifiedPhone], config: { rateLimit: { max: 20, timeWindow: '1 minute' } } },
    async (req, reply) => {
      const me = authUser(req);
      const body = parseBody(checkoutSchema, req);
      const key = readIdempotencyKey(req);
      const requestHash = requestHashOf(body);
      const ctx = key ? { userId: me.id, scope: CHECKOUT_SCOPE, key, requestHash } : null;
      if (ctx) {
        const stored = await findStoredResponse(ctx);
        if (stored) return reply.code(stored.statusCode).header('idempotent-replayed', 'true').send(stored.body);
      }
      try {
        const result = await placeOrder(me.id, body, key ? { key, requestHash } : null);
        return reply.code(201).send(result);
      } catch (error) {
        // A concurrent request with the same key finished first: replay its response.
        if (ctx && isUniqueViolation(error, 'key')) {
          const stored = await findStoredResponse(ctx);
          if (stored) return reply.code(stored.statusCode).header('idempotent-replayed', 'true').send(stored.body);
        }
        throw error;
      }
    },
  );

  app.get('/', { preHandler: requireAuth }, async (req) => {
    const me = authUser(req);
    return listCustomerOrders(me.id, parseQuery(customerOrdersQuerySchema, req));
  });

  app.get('/groups/:id', { preHandler: requireAuth }, async (req) => {
    const me = authUser(req);
    const { id } = parseParams(idParamsSchema, req);
    return getCustomerOrderGroup(me.id, id);
  });

  app.get('/:id', { preHandler: requireAuth }, async (req) => {
    const me = authUser(req);
    const { id } = parseParams(idParamsSchema, req);
    return getCustomerOrder(me.id, id);
  });

  app.post('/:id/cancel', { preHandler: requireAuth }, async (req) => {
    const me = authUser(req);
    const { id } = parseParams(idParamsSchema, req);
    const { reason } = parseBody(cancelOrderSchema, req);
    return cancelCustomerOrder(me.id, id, reason);
  });

  app.post('/:id/confirm-received', { preHandler: requireAuth }, async (req) => {
    const me = authUser(req);
    const { id } = parseParams(idParamsSchema, req);
    return confirmReceived(me.id, id);
  });
};

export default ordersRoutes;
