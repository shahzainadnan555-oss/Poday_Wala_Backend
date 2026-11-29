/**
 * Cart routes - OWNER: COMMERCE. Prefix /api/v1/cart (registered in src/app.ts).
 *
 *   GET    /api/v1/cart?addressId=|cityId=&areaId=     evaluated cart (lines, supplier groups, issues, totals)
 *   POST   /api/v1/cart/items      { productId, variantId?, color?, quantity }  adds to the cart (merges with the same product + size + colour)
 *   PATCH  /api/v1/cart/items/:id  { quantity?, color? }    sets a line's quantity / colour
 *   DELETE /api/v1/cart/items/:id                           removes a line
 *   DELETE /api/v1/cart                                     empties the cart
 * Every mutation accepts the same location query and returns the evaluated cart. Signed-in users only;
 * cart items are always looked up through the caller's own cart (no IDOR). Contract: docs/api/commerce.md.
 */
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';

import { authUser, requireAuth } from '../../lib/auth/guards';
import { idParamsSchema, parseBody, parseParams, parseQuery, zId } from '../../lib/http';
import { MAX_QUANTITY } from '../suppliers/rules';
import { addCartItem, clearCart, getCart, removeCartItem, updateCartItem } from './service';

const locationQuerySchema = z.object({
  addressId: zId.optional(),
  cityId: zId.optional(),
  areaId: zId.optional(),
});

const zQuantity = z.number({ error: 'Enter a quantity.' }).positive('Enter a quantity greater than zero.').max(MAX_QUANTITY, 'This quantity is too large.');

/** Colour name (e.g. "Pink", any case) - required when the product is sold in colours (else omit / null). */
const zColor = z.string({ error: 'Choose a colour.' }).trim().max(40, 'Choose a colour from the list.').nullable().optional();

/** variantId: the chosen size - required when the product is sold in sizes (else omit / null). */
const addItemSchema = z.object({ productId: zId, variantId: zId.nullable().optional(), color: zColor, quantity: zQuantity });
const updateItemSchema = z
  .object({ quantity: zQuantity.optional(), color: zColor })
  .refine((value) => value.quantity !== undefined || value.color !== undefined, { message: 'Send a quantity or a colour.', path: ['quantity'] });

const cartRoutes: FastifyPluginAsync = async (app) => {
  app.get('/', { preHandler: requireAuth }, async (req) => {
    const me = authUser(req);
    return getCart(me.id, parseQuery(locationQuerySchema, req));
  });

  app.post('/items', { preHandler: requireAuth, config: { rateLimit: { max: 120, timeWindow: '1 minute' } } }, async (req) => {
    const me = authUser(req);
    const query = parseQuery(locationQuerySchema, req);
    return addCartItem(me.id, parseBody(addItemSchema, req), query);
  });

  app.patch('/items/:id', { preHandler: requireAuth, config: { rateLimit: { max: 120, timeWindow: '1 minute' } } }, async (req) => {
    const me = authUser(req);
    const { id } = parseParams(idParamsSchema, req);
    const query = parseQuery(locationQuerySchema, req);
    return updateCartItem(me.id, id, parseBody(updateItemSchema, req), query);
  });

  app.delete('/items/:id', { preHandler: requireAuth }, async (req) => {
    const me = authUser(req);
    const { id } = parseParams(idParamsSchema, req);
    return removeCartItem(me.id, id, parseQuery(locationQuerySchema, req));
  });

  app.delete('/', { preHandler: requireAuth }, async (req) => {
    const me = authUser(req);
    return clearCart(me.id, parseQuery(locationQuerySchema, req));
  });
};

export default cartRoutes;
