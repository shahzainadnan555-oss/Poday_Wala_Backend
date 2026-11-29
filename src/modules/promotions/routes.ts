/**
 * Promotions routes - OWNER: PAYMENTS. Prefix /api/v1/promotions. Reference: docs/api/payments.md
 *
 *   POST /discounts/validate          { code, appliesTo, amount } → { valid, discount, message, code, finalAmount }
 *
 * Single-vendor: sponsored listings (paid placements for sellers) were removed; discount codes apply to
 * ORDERS, BOOKINGS and AI_PACKAGES (seller SUBSCRIPTIONS no longer exist).
 */
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';

import { authUser, requireAuth } from '../../lib/auth/guards';
import { parseBody, zRupees } from '../../lib/http';
import { evaluateDiscountCode } from './discounts';

/** Purposes a customer discount code can apply to. */
export const CUSTOMER_DISCOUNT_TARGETS = ['ORDERS', 'BOOKINGS', 'AI_PACKAGES'] as const;

const promotionsRoutes: FastifyPluginAsync = async (app) => {
  app.post('/discounts/validate', { preHandler: requireAuth, config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req) => {
    const body = parseBody(z.object({ code: z.string().trim().min(1).max(40), appliesTo: z.enum(CUSTOMER_DISCOUNT_TARGETS), amount: zRupees.min(1) }), req);
    const result = await evaluateDiscountCode({ code: body.code, appliesTo: body.appliesTo, amount: body.amount, userId: authUser(req).id });
    return { valid: result.valid, discount: result.discount, message: result.message, code: result.code, finalAmount: result.finalAmount, reason: result.reason ?? null };
  });
};

export default promotionsRoutes;
