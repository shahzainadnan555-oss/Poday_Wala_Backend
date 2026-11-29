/**
 * Admin - store products and the delivery fee table. OWNER: WS2. Contract: docs/api/admin.md §3 and §12.
 *
 *   GET   /store/products                    CATALOG  ?q&status&categoryId&subcategoryId&lowStock&noPhoto&quoteOnly&page&pageSize&sort
 *   POST  /store/products                    CATALOG  createProductSchema (suppliers/schemas.ts) → 201 product
 *   GET   /store/products/:id                CATALOG
 *   PATCH /store/products/:id                CATALOG  updateProductSchema
 *   POST  /store/products/:id/status         CATALOG  { status: ACTIVE | INACTIVE | ARCHIVED | DRAFT }
 *   POST  /store/products/:id/stock          CATALOG  { delta } | { set }, variantId?, note? → { movement, product }
 *   GET   /store/products/:id/inventory      CATALOG  ?page&pageSize
 *   GET   /store/delivery-areas              ORDERS or SETTINGS → DeliveryAreaDTO[] (bare array, as in the contract)
 *   PUT   /store/delivery-areas              ORDERS or SETTINGS { areas: [...] } → DeliveryAreaDTO[]
 *
 * Thin wrappers around the store library (src/modules/suppliers/products.ts, service.ts) called with the house
 * store (getHouse().storeId) and the staff user as actor; audit actions admin.store.product.* and
 * admin.store.delivery_areas.replace are written inside each mutation's transaction. Staff products skip
 * moderation (status ACTIVE publishes directly).
 */
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import { authUser } from '../../lib/auth/guards';
import { getHouse } from '../../lib/house';
import { idParamsSchema, parseBody, parseParams, parseQuery } from '../../lib/http';
import type { SupplierProductDTO } from '../suppliers/dto';
import {
  changeOwnProductStatus,
  changeOwnProductStock,
  createOwnProduct,
  getOwnProduct,
  listOwnProductInventory,
  listOwnProducts,
  updateOwnProduct,
} from '../suppliers/products';
import {
  createProductSchema,
  deliveryAreasSchema,
  inventoryQuerySchema,
  productListQuerySchema,
  productStatusSchema,
  stockChangeSchema,
  updateProductSchema,
} from '../suppliers/schemas';
import { listDeliveryAreas, replaceDeliveryAreas } from '../suppliers/service';
import { adminGuard } from './common';

const PRODUCT_AUDIT = { auditPrefix: 'admin.store.product' } as const;

/** A store product row of GET /store/products (the full product + counts for the table). */
export type StoreProductListItemDTO = SupplierProductDTO & { variantCount: number; photoCount: number };

function withCounts(product: SupplierProductDTO): StoreProductListItemDTO {
  return { ...product, variantCount: product.variants.filter((variant) => variant.active).length, photoCount: product.images.length };
}

async function houseStore(): Promise<{ id: string }> {
  return { id: (await getHouse()).storeId };
}

function staffId(req: FastifyRequest): string {
  return authUser(req).id;
}

export const adminStoreRoutes: FastifyPluginAsync = async (app) => {
  const CATALOG = adminGuard('CATALOG');
  const DELIVERY = adminGuard('ORDERS', 'SETTINGS');

  // ------------------------------------------------------------------ products ------------------------
  app.get('/store/products', { preHandler: CATALOG }, async (req) => {
    const query = parseQuery(productListQuerySchema, req);
    const page = await listOwnProducts(await houseStore(), query);
    return { ...page, items: page.items.map(withCounts) };
  });

  app.post('/store/products', { preHandler: CATALOG }, async (req, reply) => {
    const body = parseBody(createProductSchema, req);
    return reply.code(201).send(await createOwnProduct(await houseStore(), staffId(req), body, req, PRODUCT_AUDIT));
  });

  app.get('/store/products/:id', { preHandler: CATALOG }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    return getOwnProduct(await houseStore(), id);
  });

  app.patch('/store/products/:id', { preHandler: CATALOG }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const body = parseBody(updateProductSchema, req);
    return updateOwnProduct(await houseStore(), staffId(req), id, body, req, PRODUCT_AUDIT);
  });

  app.post('/store/products/:id/status', { preHandler: CATALOG }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const { status } = parseBody(productStatusSchema, req);
    return changeOwnProductStatus(await houseStore(), staffId(req), id, status, req, PRODUCT_AUDIT);
  });

  app.post('/store/products/:id/stock', { preHandler: CATALOG }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const body = parseBody(stockChangeSchema, req);
    return changeOwnProductStock(await houseStore(), staffId(req), id, body, req, PRODUCT_AUDIT);
  });

  app.get('/store/products/:id/inventory', { preHandler: CATALOG }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    return listOwnProductInventory(await houseStore(), id, parseQuery(inventoryQuerySchema, req));
  });

  // ------------------------------------------------------------------ delivery fees -------------------
  app.get('/store/delivery-areas', { preHandler: DELIVERY }, async () => listDeliveryAreas((await houseStore()).id));

  app.put('/store/delivery-areas', { preHandler: DELIVERY }, async (req) => {
    const body = parseBody(deliveryAreasSchema, req);
    return replaceDeliveryAreas((await houseStore()).id, staffId(req), body, req, { auditAction: 'admin.store.delivery_areas.replace' });
  });
};
