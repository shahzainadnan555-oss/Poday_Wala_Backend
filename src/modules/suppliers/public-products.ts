/**
 * Customer product detail - OWNER: COMMERCE. Prefix /api/v1/products (registered in src/app.ts).
 *
 *   GET /api/v1/products/:id?cityId=&areaId=     optionalAuth
 *
 * Only purchasable products are returned to customers (ARCHITECTURE.md §4): anything else answers 404
 * (an out-of-stock but listed product adds details.reason = "OUT_OF_STOCK" so the app can say so).
 * Quote-only ("Price on quotation") items are listed: customers see them with `purchasable: false`,
 * `availability.code = "QUOTE_ONLY"`, `quoteOnly: true` and `priceLabel: "Price on quotation"`.
 * Staff with the CATALOG permission (or SUPER_ADMIN) also see non-purchasable products, with
 * `purchasable: false` and the reason; `viewer.canEdit` then shows "Edit in admin".
 * Delivery is quoted for ?cityId (+ optional ?areaId), else the
 * signed-in user's default address, else the user's city.
 */
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';

import { hasAdminPermission, optionalAuth } from '../../lib/auth/guards';
import { prisma, type DeliveryChargeType, type Prisma, type ProductStatus } from '../../lib/db';
import { badRequest, notFound } from '../../lib/errors';
import { idParamsSchema, parseParams, parseQuery, zId } from '../../lib/http';
import { deliveryChargeLabel, quoteDelivery, type DeliveryLocation, type DeliveryQuoteDTO } from './delivery';
import {
  categoryRefSelect,
  parseSpecs,
  productCardInclude,
  productImagesInclude,
  subcategoryRefSelect,
  supplierSummarySelect,
  toProductImageDTO,
  toProductSummaryDTO,
  toQuantityRulesDTO,
  type ProductImageDTO,
  type ProductSpecDTO,
  type ProductSummaryDTO,
  type QuantityRulesDTO,
} from './dto';
import { maxPurchasableQuantity, productAvailability, purchasableProductWhere, quantityRulesOf, type AvailabilityCode } from './rules';
import { activeVariantsArgs, toProductVariantDTOs } from './variants';

const productDetailInclude = {
  unit: true,
  category: { select: categoryRefSelect },
  subcategory: { select: subcategoryRefSelect },
  images: productImagesInclude,
  variants: activeVariantsArgs,
  supplier: {
    select: {
      ...supplierSummarySelect,
      deliveryAreas: { include: { city: { select: { name: true, status: true } }, area: { select: { name: true } } } },
    },
  },
} satisfies Prisma.ProductInclude;

/** GET /api/v1/products/:id */
export interface ProductDetailDTO extends ProductSummaryDTO {
  description: string | null;
  specs: ProductSpecDTO[];
  images: ProductImageDTO[];
  quantity: QuantityRulesDTO;
  leadTimeDays: number;
  deliveryCharge: { type: DeliveryChargeType; amount: number; label: string };
  /** Delivery quote for the requested / the viewer's location (null when no location is known). */
  delivery: DeliveryQuoteDTO | null;
  /** Cities (ACTIVE) Poday Wala delivers to. */
  deliversTo: Array<{ cityId: string; cityName: string; wholeCity: boolean; areaCount: number }>;
  purchasable: boolean;
  availability: { code: AvailabilityCode; message: string };
  /** Only differs from ACTIVE for staff. */
  status: ProductStatus;
  /** First cart line of this product (any size / colour). */
  inCart: { itemId: string; quantity: number; variantId: string | null; color: string | null } | null;
  /** Every cart line of this product - one per size + colour (pick the one of the selected size and colour). */
  cartLines: Array<{ itemId: string; quantity: number; variantId: string | null; color: string | null }>;
  /** isAdmin / canEdit: staff with CATALOG (or SUPER_ADMIN) - show "Edit in admin" (/admin/products/:id). */
  viewer: { isAdmin: boolean; canEdit: boolean };
  similar: ProductSummaryDTO[];
}

const detailQuerySchema = z.object({ cityId: zId.optional(), areaId: zId.optional() });

async function sponsoredProductIds(productIds: readonly string[], now: Date): Promise<Set<string>> {
  if (productIds.length === 0) return new Set();
  const rows = await prisma.sponsoredListing.findMany({
    where: { targetType: 'PRODUCT', productId: { in: [...productIds] }, status: 'ACTIVE', startsAt: { lte: now }, endsAt: { gt: now } },
    select: { productId: true },
  });
  return new Set(rows.map((row) => row.productId).filter((id): id is string => id !== null));
}

async function resolveLocation(query: { cityId?: string; areaId?: string }, viewerId: string | null): Promise<DeliveryLocation | null> {
  if (query.cityId) {
    const city = await prisma.city.findUnique({ where: { id: query.cityId }, select: { id: true, name: true } });
    if (!city) throw badRequest('Choose a city from the list.', { fields: { cityId: 'Unknown city.' } });
    let area: { id: string; name: string } | null = null;
    if (query.areaId) {
      area = await prisma.area.findFirst({ where: { id: query.areaId, cityId: city.id }, select: { id: true, name: true } });
      if (!area) throw badRequest('Choose an area of the selected city.', { fields: { areaId: 'Unknown area.' } });
    }
    return { cityId: city.id, cityName: city.name, areaId: area?.id ?? null, areaName: area?.name ?? null };
  }
  if (!viewerId) return null;
  const address = await prisma.address.findFirst({
    where: { userId: viewerId },
    orderBy: [{ isDefault: 'desc' }, { updatedAt: 'desc' }],
    select: { cityId: true, areaId: true, city: { select: { name: true } }, area: { select: { name: true } } },
  });
  if (address) return { cityId: address.cityId, cityName: address.city.name, areaId: address.areaId, areaName: address.area?.name ?? null };
  const user = await prisma.user.findUnique({ where: { id: viewerId }, select: { city: { select: { id: true, name: true } } } });
  return user?.city ? { cityId: user.city.id, cityName: user.city.name, areaId: null, areaName: null } : null;
}

/** Builds the product detail for a viewer (throws 404 when the viewer may not see it). */
export async function getProductDetail(productId: string, viewer: { id: string; isAdmin: boolean } | null, query: { cityId?: string; areaId?: string }): Promise<ProductDetailDTO> {
  const product = await prisma.product.findUnique({ where: { id: productId }, include: productDetailInclude });
  if (!product) throw notFound('This product is not available.');
  const availability = productAvailability(product);
  const isAdmin = viewer?.isAdmin ?? false;
  if (!availability.purchasable && availability.code !== 'QUOTE_ONLY' && !isAdmin) {
    const listed = availability.code === 'OUT_OF_STOCK';
    throw notFound(listed ? 'This product is out of stock right now.' : 'This product is not available.', listed ? { reason: 'OUT_OF_STOCK' } : undefined);
  }

  const now = new Date();
  const location = await resolveLocation(query, viewer?.id ?? null);
  const rules = quantityRulesOf(product, product.unit);
  const similarWhere: Prisma.ProductWhereInput = {
    ...purchasableProductWhere(),
    id: { not: product.id },
    ...(product.subcategoryId ? { subcategoryId: product.subcategoryId } : { categoryId: product.categoryId }),
  };
  const [similarRows, inCart] = await Promise.all([
    prisma.product.findMany({
      where: similarWhere,
      include: productCardInclude,
      orderBy: [{ isFeatured: 'desc' }, { ratingAvg: 'desc' }, { soldCount: 'desc' }, { createdAt: 'desc' }],
      take: 8,
    }),
    viewer
      ? prisma.cartItem.findMany({
          where: { productId: product.id, cart: { userId: viewer.id } },
          select: { id: true, quantity: true, variantId: true, color: true },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        })
      : Promise.resolve([]),
  ]);
  const sponsored = await sponsoredProductIds([product.id, ...similarRows.map((row) => row.id)], now);

  const activeAreas = product.supplier.deliveryAreas.filter((row) => row.city.status === 'ACTIVE');
  const citySummary = new Map<string, { cityId: string; cityName: string; wholeCity: boolean; areaCount: number }>();
  for (const row of activeAreas) {
    const entry = citySummary.get(row.cityId) ?? { cityId: row.cityId, cityName: row.city.name, wholeCity: false, areaCount: 0 };
    if (row.areaId === null) entry.wholeCity = true;
    else entry.areaCount += 1;
    citySummary.set(row.cityId, entry);
  }

  const summary = toProductSummaryDTO({ ...product, images: product.images.slice(0, 1) }, { isSponsored: sponsored.has(product.id), now });
  const cartLines = inCart.map((line) => ({ itemId: line.id, quantity: line.quantity, variantId: line.variantId, color: line.color }));
  return {
    ...summary,
    variants: toProductVariantDTOs(product.variants, product, rules),
    description: product.description,
    specs: parseSpecs(product.specs),
    images: product.images.map(toProductImageDTO),
    quantity: toQuantityRulesDTO(rules, availability.purchasable ? maxPurchasableQuantity(product, rules) : 0),
    leadTimeDays: product.leadTimeDays,
    deliveryCharge: {
      type: product.deliveryChargeType,
      amount: product.deliveryCharge,
      label: deliveryChargeLabel(product.deliveryChargeType, product.deliveryCharge, product.unit.shortLabel),
    },
    delivery: location ? quoteDelivery(product.supplier.businessName, activeAreas, location) : null,
    deliversTo: [...citySummary.values()].sort((a, b) => a.cityName.localeCompare(b.cityName)),
    purchasable: availability.purchasable,
    availability: { code: availability.code, message: availability.message },
    status: product.status,
    inCart: cartLines[0] ?? null,
    cartLines,
    viewer: { isAdmin, canEdit: isAdmin },
    similar: similarRows.map((row) => toProductSummaryDTO(row, { isSponsored: sponsored.has(row.id), now })),
  };
}

/** Routes under /api/v1/products. */
export const productRoutes: FastifyPluginAsync = async (app) => {
  app.get('/:id', { preHandler: optionalAuth }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const query = parseQuery(detailQuerySchema, req);
    const viewer = req.user ? { id: req.user.id, isAdmin: hasAdminPermission(req.user, 'CATALOG') } : null;
    return getProductDetail(id, viewer, query);
  });
};
