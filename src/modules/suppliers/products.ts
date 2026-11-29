/**
 * Store product management (the store library) - called by the admin store API (src/modules/admin/store.ts,
 * docs/api/admin.md §3) with the house store (getHouse().storeId) and the staff user as actor.
 *
 * Status rules (what staff may request with POST …/status):
 *   DRAFT          → ACTIVE*, INACTIVE, ARCHIVED        (new products start as DRAFT unless created ACTIVE)
 *   ACTIVE         → INACTIVE, ARCHIVED, DRAFT
 *   INACTIVE       → ACTIVE*, ARCHIVED, DRAFT
 *   ARCHIVED       → INACTIVE, DRAFT                    (restore)
 *   PENDING_REVIEW / REJECTED (legacy moderation states) → ACTIVE*, INACTIVE, ARCHIVED, DRAFT
 *   (*) ACTIVE needs a price of at least Rs 1 (or the item is quote-only) and an active category. Staff
 *       products skip moderation: ACTIVE publishes directly (never PENDING_REVIEW).
 * Requesting the current status is a no-op. Stock changes only through changeOwnProductStock (audited
 * InventoryMovements); price changes are written to the audit log.
 *
 * Photos: PRODUCT_IMAGE media. For the house store any staff member with CATALOG (or SUPER_ADMIN) may attach
 * a photo uploaded by another such staff member; photos already on the product always stay usable.
 *
 * Audit: every mutation writes its AuditLog row inside its transaction; `options.auditPrefix` names the
 * actions (`<prefix>.create`, `.update`, `.price.update`, `.status`, `.stock`), e.g. 'admin.store.product'.
 */
import type { FastifyRequest } from 'fastify';

import { audit } from '../../lib/audit';
import { isUniqueViolation, prisma, type Prisma, type ProductStatus, type SupplierProfile, type Unit } from '../../lib/db';
import { AppError, badRequest, conflict, notFound } from '../../lib/errors';
import { paginated, type Paginated } from '../../lib/http';
import { isHouseStore } from '../../lib/house';
import { getSetting } from '../../lib/settings';
import { assertMediaListOwnedBy } from '../media/service';
import {
  supplierProductInclude,
  toInventoryMovementDTO,
  toSupplierProductDTO,
  type ActivationDTO,
  type InventoryMovementDTO,
  type SupplierProductDTO,
  type SupplierProductRow,
} from './dto';
import { changeStock } from './inventory';
import { hasAtMostDecimals, QTY_EPSILON, unitAllowsDecimals } from './rules';
import type { CreateProductInput, ProductListQuery, RequestableProductStatus, StockChangeInput, UpdateProductInput } from './schemas';
import { normalizeColorOptions } from './colors';
import { firstFreeSlug, slugify } from './validation';
import { applyVariantInputs, syncProductFromVariants, validateVariantInputs, type VariantChangeSummary, type VariantInput } from './variants';

/** InventoryMovement.refType of stock changes made by staff. */
export const STAFF_STOCK_REF_TYPE = 'Staff';

/** Options of the product mutations. */
export interface ProductWriteOptions {
  /** Audit action prefix (default 'product'). */
  auditPrefix?: string;
}

/** Allowed status changes (see module doc). */
export const PRODUCT_STATUS_TRANSITIONS: Readonly<Record<ProductStatus, readonly RequestableProductStatus[]>> = {
  DRAFT: ['ACTIVE', 'INACTIVE', 'ARCHIVED'],
  PENDING_REVIEW: ['ACTIVE', 'INACTIVE', 'ARCHIVED', 'DRAFT'],
  ACTIVE: ['INACTIVE', 'ARCHIVED', 'DRAFT'],
  INACTIVE: ['ACTIVE', 'ARCHIVED', 'DRAFT'],
  REJECTED: ['ACTIVE', 'INACTIVE', 'ARCHIVED', 'DRAFT'],
  ARCHIVED: ['INACTIVE', 'DRAFT'],
};

const STATUS_LABEL: Record<ProductStatus, string> = {
  DRAFT: 'draft',
  PENDING_REVIEW: 'pending review',
  ACTIVE: 'live',
  INACTIVE: 'inactive',
  REJECTED: 'rejected',
  ARCHIVED: 'archived',
};

/** Explains whether (and how) a product can go live. */
export function activationOf(product: Pick<SupplierProductRow, 'status' | 'price' | 'quoteOnly' | 'category'>): ActivationDTO {
  if (!PRODUCT_STATUS_TRANSITIONS[product.status].includes('ACTIVE')) {
    return { canRequestActive: false, resultingStatus: null, problems: [] };
  }
  const problems: string[] = [];
  if (product.price < 1 && !product.quoteOnly) problems.push('Set a price, or mark the item as price on quotation.');
  if (!product.category.active) problems.push('This category is no longer available. Choose another category.');
  return { canRequestActive: problems.length === 0, resultingStatus: 'ACTIVE', problems };
}

/** Loads one product of the store (404 for any other store's product). */
export async function loadOwnProduct(supplierId: string, productId: string): Promise<SupplierProductRow> {
  const product = await prisma.product.findFirst({ where: { id: productId, supplierId }, include: supplierProductInclude });
  if (!product) throw notFound('Product not found.');
  return product;
}

/** GET …/products/:id */
export async function getOwnProduct(supplier: Pick<SupplierProfile, 'id'>, productId: string): Promise<SupplierProductDTO> {
  const product = await loadOwnProduct(supplier.id, productId);
  return toSupplierProductDTO(product, activationOf(product));
}

/**
 * GET …/products - filters: status (default: everything except ARCHIVED), q (name), categoryId, subcategoryId
 * (a section matches its sub-sections too), lowStock (tracked and stock <= setting store.lowStockThreshold),
 * noPhoto, quoteOnly.
 */
export async function listOwnProducts(supplier: Pick<SupplierProfile, 'id'>, query: ProductListQuery): Promise<Paginated<SupplierProductDTO>> {
  const and: Prisma.ProductWhereInput[] = [
    { supplierId: supplier.id },
    { status: query.status && query.status.length > 0 ? { in: query.status } : { not: 'ARCHIVED' } },
  ];
  if (query.q) and.push({ name: { contains: query.q, mode: 'insensitive' } });
  if (query.categoryId) and.push({ categoryId: query.categoryId });
  if (query.subcategoryId) and.push({ OR: [{ subcategoryId: query.subcategoryId }, { subcategory: { parentId: query.subcategoryId } }] });
  if (query.lowStock === 'true') {
    const threshold = await getSetting('store.lowStockThreshold');
    and.push({ trackInventory: true, stockQuantity: { lte: threshold } });
  } else if (query.lowStock === 'false') {
    const threshold = await getSetting('store.lowStockThreshold');
    and.push({ OR: [{ trackInventory: false }, { stockQuantity: { gt: threshold } }] });
  }
  if (query.noPhoto === 'true') and.push({ images: { none: {} } });
  else if (query.noPhoto === 'false') and.push({ images: { some: {} } });
  if (query.quoteOnly) and.push({ quoteOnly: query.quoteOnly === 'true' });
  const where: Prisma.ProductWhereInput = { AND: and };
  const orderBy: Prisma.ProductOrderByWithRelationInput[] =
    query.sort === 'name'
      ? [{ name: 'asc' }]
      : query.sort === 'price_asc'
        ? [{ price: 'asc' }]
        : query.sort === 'price_desc'
          ? [{ price: 'desc' }]
          : query.sort === 'stock_asc'
            ? [{ stockQuantity: 'asc' }]
            : [{ updatedAt: 'desc' }];
  const [rows, total] = await Promise.all([
    prisma.product.findMany({
      where,
      include: supplierProductInclude,
      orderBy: [...orderBy, { id: 'asc' }],
      skip: (query.page - 1) * query.pageSize,
      take: query.pageSize,
    }),
    prisma.product.count({ where }),
  ]);
  return paginated(
    rows.map((row) => toSupplierProductDTO(row, activationOf(row))),
    total,
    query,
  );
}

// ---------------------------------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------------------------------

async function resolveCatalogRefs(categoryId: string, subcategoryId: string | null, unitId: string): Promise<{ unit: Unit }> {
  const [category, subcategory, unit] = await Promise.all([
    prisma.category.findUnique({ where: { id: categoryId }, select: { id: true, active: true } }),
    subcategoryId ? prisma.subcategory.findUnique({ where: { id: subcategoryId }, select: { id: true, categoryId: true, active: true, kind: true } }) : null,
    prisma.unit.findUnique({ where: { id: unitId } }),
  ]);
  if (!category || !category.active) throw badRequest('Choose a category from the list.', { fields: { categoryId: 'Choose a category from the list.' } });
  if (subcategoryId) {
    if (!subcategory || subcategory.categoryId !== categoryId || !subcategory.active || subcategory.kind === 'SERVICE') {
      throw badRequest('Choose a section of the selected category.', { fields: { subcategoryId: 'Choose a section of the selected category.' } });
    }
  }
  if (!unit || !unit.active) throw badRequest('Choose a unit from the list.', { fields: { unitId: 'Choose a unit from the list.' } });
  return { unit };
}

function validateQuantityConfig(values: { minOrderQty: number; stepQty: number; maxOrderQty: number | null; stockQuantity?: number }, unit: Unit): void {
  const fields: Record<string, string> = {};
  const decimals = unitAllowsDecimals(unit.dimension);
  const check = (field: string, value: number | null | undefined) => {
    if (value === null || value === undefined) return;
    if (!decimals && !Number.isInteger(value)) fields[field] = `Products sold ${unit.label.toLowerCase()} use whole numbers.`;
    else if (!hasAtMostDecimals(value)) fields[field] = 'Use at most 3 decimal places.';
  };
  check('minOrderQty', values.minOrderQty);
  check('stepQty', values.stepQty);
  check('maxOrderQty', values.maxOrderQty);
  check('stockQuantity', values.stockQuantity);
  if (values.maxOrderQty !== null && values.maxOrderQty + QTY_EPSILON < values.minOrderQty) {
    fields.maxOrderQty = 'The maximum order must be at least the minimum order.';
  }
  const first = Object.values(fields)[0];
  if (first) throw badRequest(first, { fields });
}

/** Price checks: at least Rs 1 unless quote-only; compare-at above the price. */
function validatePricing(price: number, compareAtPrice: number | null, quoteOnly: boolean): void {
  if (price < 1 && !quoteOnly) {
    const message = 'Enter a price of at least Rs 1 (or mark the item as price on quotation).';
    throw badRequest(message, { fields: { price: message } });
  }
  if (compareAtPrice !== null && compareAtPrice <= price) {
    const message = 'The original price must be higher than the selling price (or leave it empty).';
    throw badRequest(message, { fields: { compareAtPrice: message } });
  }
}

function normalizeDeliveryCharge(type: CreateProductInput['deliveryChargeType'], charge: number): number {
  if (type === 'FIXED_PER_LINE' || type === 'PER_UNIT') {
    if (charge < 1) {
      const message = 'Enter the delivery charge for this product.';
      throw badRequest(message, { fields: { deliveryCharge: message } });
    }
    return charge;
  }
  return 0;
}

const UNUSABLE_PHOTO = 'This photo cannot be used. Please upload it again.';

/**
 * Photo check. House store: PRODUCT_IMAGE media uploaded by the actor or by any ADMIN with CATALOG or
 * SUPER_ADMIN, or already attached to this product. Any other store: only the actor's own uploads.
 */
async function validateImages(supplierId: string, images: ReadonlyArray<{ mediaId: string }>, userId: string, productId?: string): Promise<void> {
  const ids = images.map((image) => image.mediaId);
  if (!(await isHouseStore(supplierId))) {
    await assertMediaListOwnedBy(ids, userId, { kinds: ['PRODUCT_IMAGE'], field: 'images' });
    return;
  }
  if (new Set(ids).size !== ids.length) throw badRequest('The same photo was added twice.', { fields: { images: 'Duplicate photo.' } });
  if (ids.length === 0) return;
  const [rows, attached] = await Promise.all([
    prisma.mediaAsset.findMany({
      where: { id: { in: ids } },
      select: { id: true, kind: true, ownerUserId: true, owner: { select: { roles: true, adminPermissions: true } } },
    }),
    productId ? prisma.productImage.findMany({ where: { productId, mediaId: { in: ids } }, select: { mediaId: true } }) : Promise.resolve([]),
  ]);
  const byId = new Map(rows.map((row) => [row.id, row]));
  const onProduct = new Set(attached.map((row) => row.mediaId));
  ids.forEach((id, index) => {
    if (onProduct.has(id)) return;
    const media = byId.get(id);
    const staffUpload =
      media !== undefined &&
      (media.ownerUserId === userId ||
        (media.owner.roles.includes('ADMIN') && (media.owner.adminPermissions.includes('CATALOG') || media.owner.adminPermissions.includes('SUPER_ADMIN'))));
    if (!media || media.kind !== 'PRODUCT_IMAGE' || !staffUpload) {
      throw badRequest(UNUSABLE_PHOTO, { fields: { images: UNUSABLE_PHOTO, [`images.${index}.mediaId`]: UNUSABLE_PHOTO } });
    }
  });
}

async function uniqueProductSlug(supplierId: string, name: string, excludeId?: string): Promise<string> {
  const base = slugify(name) || 'product';
  const taken = await prisma.product.findMany({
    where: { supplierId, slug: { startsWith: base }, ...(excludeId ? { id: { not: excludeId } } : {}) },
    select: { slug: true },
  });
  return firstFreeSlug(base, new Set(taken.map((row) => row.slug)));
}

/** Price / compare-at of the cheapest size (what Product.price will become). */
function cheapestVariant(variants: readonly VariantInput[]): VariantInput | undefined {
  return [...variants].sort((a, b) => a.price - b.price)[0];
}

/** Writes sizes and their opening-stock RESTOCK movements (inside the product transaction). */
async function writeVariants(tx: Prisma.TransactionClient, productId: string, variants: readonly VariantInput[], trackInventory: boolean, userId: string): Promise<VariantChangeSummary> {
  const before = await tx.product.findUniqueOrThrow({ where: { id: productId }, select: { stockQuantity: true, _count: { select: { variants: { where: { active: true } } } } } });
  if (trackInventory && variants.length > 0 && before._count.variants === 0 && before.stockQuantity > 0) {
    // Switching a stocked product to sizes: its product-level stock is replaced by each size's own stock.
    await tx.inventoryMovement.create({
      data: {
        productId,
        delta: -before.stockQuantity,
        balanceAfter: 0,
        reason: 'ADJUSTMENT',
        refType: STAFF_STOCK_REF_TYPE,
        refId: userId,
        actorUserId: userId,
        note: 'Stock is now kept per size',
      },
    });
  }
  const summary = await applyVariantInputs(tx, productId, variants.map((variant) => ({ ...variant, stockQuantity: trackInventory ? variant.stockQuantity : 0 })));
  for (const opening of summary.openingStock) {
    await tx.inventoryMovement.create({
      data: {
        productId,
        variantId: opening.variantId,
        delta: opening.quantity,
        balanceAfter: opening.quantity,
        reason: 'RESTOCK',
        refType: STAFF_STOCK_REF_TYPE,
        refId: userId,
        actorUserId: userId,
        note: 'Opening stock',
      },
    });
  }
  return summary;
}

// ---------------------------------------------------------------------------------------------------
// Mutations
// ---------------------------------------------------------------------------------------------------

/** POST …/products - creates a DRAFT (or, with status ACTIVE, a live) product; opening stock recorded as RESTOCK. */
export async function createOwnProduct(
  supplier: Pick<SupplierProfile, 'id'>,
  userId: string,
  input: CreateProductInput,
  req: FastifyRequest,
  options: ProductWriteOptions = {},
): Promise<SupplierProductDTO> {
  const prefix = options.auditPrefix ?? 'product';
  const subcategoryId = input.subcategoryId ?? null;
  const { unit } = await resolveCatalogRefs(input.categoryId, subcategoryId, input.unitId);
  const maxOrderQty = input.maxOrderQty ?? null;
  validateQuantityConfig({ minOrderQty: input.minOrderQty, stepQty: input.stepQty, maxOrderQty, stockQuantity: input.stockQuantity }, unit);
  const variants = input.variants;
  if (variants.length > 0) validateVariantInputs(variants, { allowsDecimals: unitAllowsDecimals(unit.dimension) });
  // With sizes the product price is the lowest size price ("from Rs X"); the server keeps it in sync.
  const cheapest = cheapestVariant(variants);
  const price = cheapest ? cheapest.price : (input.price ?? 0);
  const compareAtPrice = cheapest ? (cheapest.compareAtPrice ?? null) : (input.compareAtPrice ?? null);
  if (!cheapest) validatePricing(price, compareAtPrice, input.quoteOnly);
  const openingStock = variants.length > 0 ? 0 : input.stockQuantity;
  const deliveryCharge = normalizeDeliveryCharge(input.deliveryChargeType, input.deliveryCharge);
  const colorOptions = normalizeColorOptions(input.colorOptions);
  await validateImages(supplier.id, input.images, userId);

  let productId: string | null = null;
  for (let attempt = 0; attempt < 3 && !productId; attempt += 1) {
    const slug = await uniqueProductSlug(supplier.id, input.name);
    try {
      productId = await prisma.$transaction(async (tx) => {
        const product = await tx.product.create({
          data: {
            supplierId: supplier.id,
            categoryId: input.categoryId,
            subcategoryId,
            name: input.name,
            slug,
            description: input.description ?? null,
            specs: input.specs,
            unitId: input.unitId,
            price,
            compareAtPrice,
            minOrderQty: input.minOrderQty,
            stepQty: input.stepQty,
            maxOrderQty,
            stockQuantity: openingStock,
            trackInventory: input.trackInventory,
            quoteOnly: input.quoteOnly,
            status: input.status,
            deliveryChargeType: input.deliveryChargeType,
            deliveryCharge,
            leadTimeDays: input.leadTimeDays,
            colorOptions: colorOptions.map((color) => ({ name: color.name, hex: color.hex })),
            images: { create: input.images.map((image, index) => ({ mediaId: image.mediaId, alt: image.alt ?? null, sortOrder: index })) },
          },
        });
        if (variants.length > 0) await writeVariants(tx, product.id, variants, input.trackInventory, userId);
        if (openingStock > 0) {
          await tx.inventoryMovement.create({
            data: {
              productId: product.id,
              delta: openingStock,
              balanceAfter: openingStock,
              reason: 'RESTOCK',
              refType: STAFF_STOCK_REF_TYPE,
              refId: userId,
              actorUserId: userId,
              note: 'Opening stock',
            },
          });
        }
        await audit(
          {
            actorUserId: userId,
            action: `${prefix}.create`,
            entityType: 'Product',
            entityId: product.id,
            after: {
              name: product.name,
              price: product.price,
              unitId: product.unitId,
              stockQuantity: product.stockQuantity,
              status: product.status,
              quoteOnly: product.quoteOnly,
              ...(variants.length > 0 ? { variants: variants.map((variant) => ({ label: variant.label, price: variant.price })) } : {}),
              ...(colorOptions.length > 0 ? { colors: colorOptions.map((color) => color.name) } : {}),
            },
            req,
          },
          tx,
        );
        return product.id;
      });
    } catch (error) {
      if (isUniqueViolation(error, 'slug')) continue;
      throw error;
    }
  }
  if (!productId) throw conflict('Please try again in a moment.');
  return getOwnProduct(supplier, productId);
}

/** PATCH …/products/:id */
export async function updateOwnProduct(
  supplier: Pick<SupplierProfile, 'id'>,
  userId: string,
  productId: string,
  input: UpdateProductInput,
  req: FastifyRequest,
  options: ProductWriteOptions = {},
): Promise<SupplierProductDTO> {
  const prefix = options.auditPrefix ?? 'product';
  const current = await loadOwnProduct(supplier.id, productId);
  if (current.status === 'ARCHIVED') throw conflict('Restore this product before editing it.');

  const categoryId = input.categoryId ?? current.categoryId;
  const subcategoryId = input.subcategoryId !== undefined ? input.subcategoryId : input.categoryId && input.categoryId !== current.categoryId ? null : current.subcategoryId;
  const unitId = input.unitId ?? current.unitId;
  const { unit } = await resolveCatalogRefs(categoryId, subcategoryId, unitId);

  const minOrderQty = input.minOrderQty ?? current.minOrderQty;
  const stepQty = input.stepQty ?? current.stepQty;
  const maxOrderQty = input.maxOrderQty !== undefined ? input.maxOrderQty : current.maxOrderQty;
  validateQuantityConfig({ minOrderQty, stepQty, maxOrderQty, stockQuantity: unitId !== current.unitId ? current.stockQuantity : undefined }, unit);

  // Sizes: a new list replaces the current one; the product price then follows the cheapest size.
  if (input.variants && input.variants.length > 0) validateVariantInputs(input.variants, { allowsDecimals: unitAllowsDecimals(unit.dimension) });
  const willHaveVariants = input.variants !== undefined ? input.variants.length > 0 : current.variants.some((variant) => variant.active);
  const quoteOnly = input.quoteOnly ?? current.quoteOnly;
  const price = input.price ?? current.price;
  const compareAtPrice = input.compareAtPrice !== undefined ? input.compareAtPrice : current.compareAtPrice;
  if (!willHaveVariants) validatePricing(price, compareAtPrice, quoteOnly);

  const deliveryChargeType = input.deliveryChargeType ?? current.deliveryChargeType;
  const deliveryCharge = normalizeDeliveryCharge(deliveryChargeType, input.deliveryCharge ?? (input.deliveryChargeType && input.deliveryChargeType !== current.deliveryChargeType ? 0 : current.deliveryCharge));

  if (input.images) await validateImages(supplier.id, input.images, userId, current.id);

  const data: Prisma.ProductUncheckedUpdateInput = {
    categoryId,
    subcategoryId,
    unitId,
    minOrderQty,
    stepQty,
    maxOrderQty,
    price,
    compareAtPrice,
    quoteOnly,
    deliveryChargeType,
    deliveryCharge,
  };
  if (input.name !== undefined && input.name !== current.name) {
    data.name = input.name;
    data.slug = await uniqueProductSlug(supplier.id, input.name, current.id);
  }
  if (input.description !== undefined) data.description = input.description || null;
  if (input.trackInventory !== undefined) data.trackInventory = input.trackInventory;
  if (input.leadTimeDays !== undefined) data.leadTimeDays = input.leadTimeDays;
  if (input.specs !== undefined) data.specs = input.specs;
  if (input.colorOptions !== undefined) data.colorOptions = normalizeColorOptions(input.colorOptions).map((color) => ({ name: color.name, hex: color.hex }));

  const beforeVariants = current.variants.filter((variant) => variant.active).map((variant) => ({ label: variant.label, price: variant.price }));
  try {
    await prisma.$transaction(async (tx) => {
      await tx.product.update({ where: { id: current.id }, data });
      let variantChanges: VariantChangeSummary | null = null;
      if (input.variants !== undefined) {
        variantChanges = await writeVariants(tx, current.id, input.variants, input.trackInventory ?? current.trackInventory, userId);
      } else if (willHaveVariants) {
        // Keep the "from" price / stock total derived from the sizes even if price fields were sent.
        await syncProductFromVariants(tx, current.id);
      }
      const saved = await tx.product.findUniqueOrThrow({ where: { id: current.id }, select: { price: true, compareAtPrice: true } });
      const priceChanged = saved.price !== current.price || saved.compareAtPrice !== current.compareAtPrice || variantChanges !== null;
      if (input.images) {
        await tx.productImage.deleteMany({ where: { productId: current.id } });
        if (input.images.length > 0) {
          await tx.productImage.createMany({
            data: input.images.map((image, index) => ({ productId: current.id, mediaId: image.mediaId, alt: image.alt ?? null, sortOrder: index })),
          });
        }
      }
      const changed = Object.fromEntries(Object.entries(input).filter(([key, value]) => value !== undefined && key !== 'imageMediaIds'));
      const before = Object.fromEntries(
        Object.keys(changed).map((key) => [key, (current as unknown as Record<string, unknown>)[key] ?? null]).filter(([key]) => key !== 'images' && key !== 'variants'),
      );
      await audit({ actorUserId: userId, action: `${prefix}.update`, entityType: 'Product', entityId: current.id, before, after: changed, req }, tx);
      if (priceChanged) {
        await audit(
          {
            actorUserId: userId,
            action: `${prefix}.price.update`,
            entityType: 'Product',
            entityId: current.id,
            before: { price: current.price, compareAtPrice: current.compareAtPrice, ...(beforeVariants.length > 0 ? { variants: beforeVariants } : {}) },
            after: {
              price: saved.price,
              compareAtPrice: saved.compareAtPrice,
              ...(variantChanges ? { variants: input.variants?.map((variant) => ({ label: variant.label, price: variant.price })), sizeChanges: variantChanges } : {}),
            },
            req,
          },
          tx,
        );
      }
    });
  } catch (error) {
    if (isUniqueViolation(error, 'slug')) throw conflict('Another product has a very similar name. Please adjust the name.');
    throw error;
  }
  return getOwnProduct(supplier, current.id);
}

/** POST …/products/:id/status */
export async function changeOwnProductStatus(
  supplier: Pick<SupplierProfile, 'id'>,
  userId: string,
  productId: string,
  requested: RequestableProductStatus,
  req: FastifyRequest,
  options: ProductWriteOptions = {},
): Promise<SupplierProductDTO> {
  const prefix = options.auditPrefix ?? 'product';
  const product = await loadOwnProduct(supplier.id, productId);
  if (product.status === requested) return getOwnProduct(supplier, product.id);
  if (!PRODUCT_STATUS_TRANSITIONS[product.status].includes(requested)) {
    throw new AppError('INVALID_TRANSITION', `A ${STATUS_LABEL[product.status]} product can't be made ${STATUS_LABEL[requested]}.`, {
      statusCode: 409,
      details: { from: product.status, to: requested, allowed: PRODUCT_STATUS_TRANSITIONS[product.status] },
    });
  }
  if (requested === 'ACTIVE') {
    const activation = activationOf(product);
    if (!activation.canRequestActive) {
      throw new AppError('PRODUCT_NOT_READY', activation.problems[0] ?? "This product can't go live yet.", {
        statusCode: 409,
        details: { problems: activation.problems },
      });
    }
  }
  const target: ProductStatus = requested;
  await prisma.$transaction(async (tx) => {
    const moved = await tx.product.updateMany({
      where: { id: product.id, supplierId: supplier.id, status: product.status },
      data: { status: target, ...(target === 'ACTIVE' ? { rejectionReason: null } : {}), ...(target !== 'ACTIVE' ? { isFeatured: false, featuredUntil: null } : {}) },
    });
    if (moved.count === 0) throw conflict('This product was changed in the meantime. Please refresh and try again.');
    await audit(
      { actorUserId: userId, action: `${prefix}.status`, entityType: 'Product', entityId: product.id, before: { status: product.status }, after: { status: target }, req },
      tx,
    );
  });
  return getOwnProduct(supplier, product.id);
}

/** POST …/products/:id/stock - "set" an absolute level or "adjust" by a delta (never below 0). */
export async function changeOwnProductStock(
  supplier: Pick<SupplierProfile, 'id'>,
  userId: string,
  productId: string,
  input: StockChangeInput,
  req: FastifyRequest,
  options: ProductWriteOptions = {},
): Promise<{ movement: InventoryMovementDTO; product: SupplierProductDTO }> {
  const prefix = options.auditPrefix ?? 'product';
  const product = await loadOwnProduct(supplier.id, productId);
  if (product.status === 'ARCHIVED') throw conflict('Restore this product before changing its stock.');
  const field = input.mode === 'set' ? 'set' : 'delta';
  const decimals = unitAllowsDecimals(product.unit.dimension);
  if (!decimals && !Number.isInteger(input.quantity)) {
    const message = `Products sold ${product.unit.label.toLowerCase()} use whole numbers.`;
    throw badRequest(message, { fields: { [field]: message } });
  }
  if (!hasAtMostDecimals(input.quantity)) throw badRequest('Use at most 3 decimal places.', { fields: { [field]: 'Use at most 3 decimal places.' } });

  const activeVariants = product.variants.filter((variant) => variant.active);
  let variantLabel: string | null = null;
  if (activeVariants.length > 0) {
    const variant = input.variantId ? activeVariants.find((candidate) => candidate.id === input.variantId) : undefined;
    if (!variant) {
      const message = input.variantId ? 'Choose one of the sizes of this product.' : 'This product is sold in sizes. Choose the size whose stock changed.';
      throw badRequest(message, { fields: { variantId: message } });
    }
    variantLabel = variant.label;
  } else if (input.variantId) {
    throw badRequest('This product is not sold in sizes.', { fields: { variantId: 'This product is not sold in sizes.' } });
  }

  const result = await prisma.$transaction(async (tx) => {
    const change = await changeStock(tx, {
      productId: product.id,
      variantId: activeVariants.length > 0 ? (input.variantId ?? null) : null,
      mode: input.mode,
      quantity: input.quantity,
      reason: input.mode === 'adjust' && input.quantity > 0 ? 'RESTOCK' : 'ADJUSTMENT',
      note: input.reason,
      actorUserId: userId,
    });
    if ('error' in change) {
      const message = `Stock can't go below zero (current stock: ${change.current}).`;
      throw badRequest(message, { fields: { [field]: message } });
    }
    await audit(
      {
        actorUserId: userId,
        action: `${prefix}.stock`,
        entityType: 'Product',
        entityId: product.id,
        before: { stockQuantity: change.previous, ...(variantLabel ? { variant: variantLabel } : {}) },
        after: { stockQuantity: change.balance, mode: input.mode, quantity: input.quantity, note: input.reason, ...(variantLabel ? { variantId: input.variantId, variant: variantLabel } : {}) },
        req,
      },
      tx,
    );
    return tx.inventoryMovement.findUniqueOrThrow({ where: { id: change.movementId } });
  });
  return { movement: toInventoryMovementDTO(result), product: await getOwnProduct(supplier, product.id) };
}

/** GET …/products/:id/inventory - stock history, newest first. */
export async function listOwnProductInventory(supplier: Pick<SupplierProfile, 'id'>, productId: string, query: { page: number; pageSize: number }): Promise<Paginated<InventoryMovementDTO>> {
  await loadOwnProduct(supplier.id, productId);
  const where = { productId };
  const [rows, total] = await Promise.all([
    prisma.inventoryMovement.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip: (query.page - 1) * query.pageSize, take: query.pageSize }),
    prisma.inventoryMovement.count({ where }),
  ]);
  return paginated(rows.map(toInventoryMovementDTO), total, query);
}
