/**
 * Store library request schemas (products, stock, delivery areas) - used by the admin store API
 * (src/modules/admin/store.ts, docs/api/admin.md §3 / §12). Unknown keys are stripped (zod default).
 */
import { z } from 'zod';

import { DeliveryChargeType, ProductStatus } from '../../lib/db';
import { pageQuerySchema, zCsv, zId, zOptionalText, zRupees, zText } from '../../lib/http';
import { MAX_QUANTITY } from './rules';
import { MAX_COLOR_OPTIONS } from './colors';
import { MAX_VARIANTS } from './variants';

/** PUT /api/v1/admin/store/delivery-areas - replaces the whole list (the house store's delivery fee table). */
export const deliveryAreasSchema = z.object({
  areas: z
    .array(
      z.object({
        cityId: zId,
        /** null / omitted = the whole city */
        areaId: zId.nullable().optional(),
        deliveryFee: zRupees.max(100_000, 'The delivery fee can be at most Rs 100,000.'),
        minOrderAmount: zRupees.min(1).max(10_000_000).nullable().optional(),
        etaDays: z.number().int('Use whole days.').min(0).max(30),
      }),
    )
    .max(200, 'You can add at most 200 delivery areas.'),
});
export type DeliveryAreasInput = z.output<typeof deliveryAreasSchema>;

// ---------------------------------------------------------------------------------------------------
// Products
// ---------------------------------------------------------------------------------------------------

const zQty = z.number().positive('Must be more than 0.').max(MAX_QUANTITY);

const specSchema = z.object({ key: zText(60), value: zText(200) });
const imageSchema = z.object({ mediaId: zId, alt: zOptionalText(200) });

/**
 * One size option. Sizes are matched to existing ones by `id`, else by label (ignoring case); sizes left out
 * of the list are deactivated. stockQuantity is the opening stock of a NEW size (tracked products) - change
 * the stock of an existing size with POST …/stock { variantId }.
 */
const variantSchema = z.object({
  id: zId.optional(),
  label: z.string().trim().min(1, 'Name the size (e.g. Small).').max(40, 'Use at most 40 characters.'),
  description: z.string().trim().max(200, 'Use at most 200 characters.').nullable().optional(),
  price: zRupees.min(1, 'Enter a price of at least Rs 1.'),
  compareAtPrice: zRupees.min(1).nullable().optional(),
  stockQuantity: z.number().min(0).max(MAX_QUANTITY).optional(),
  isDefault: z.boolean().optional(),
});

/** Size list: empty = the product is not sold in sizes. */
const zVariants = z.array(variantSchema).max(MAX_VARIANTS, `Add at most ${MAX_VARIANTS} sizes.`);

/**
 * Colour list: palette names ("Pink", any case) or { name } objects (a sent hex is ignored - the palette's
 * is used). Empty = the product is not sold in colours. Validated against the palette in colors.ts.
 */
const zColorOptions = z
  .array(
    z.union([
      z.string().trim().min(1, 'Choose a colour.').max(40),
      z.object({ name: z.string().trim().min(1, 'Choose a colour.').max(40), hex: z.string().max(20).nullable().optional() }),
    ]),
  )
  // Request-size guard only: the friendly "Add at most 12 colours." comes from normalizeColorOptions.
  .max(50, `Add at most ${MAX_COLOR_OPTIONS} colours.`);

const productFields = {
  name: z.string().trim().min(3, 'Use at least 3 characters.').max(150, 'Use at most 150 characters.'),
  description: zOptionalText(5000),
  categoryId: zId,
  subcategoryId: zId.nullable().optional(),
  unitId: zId,
  /** Whole PKR per unit. At least Rs 1, except for quote-only items (0 allowed - then only indicative). */
  price: zRupees,
  compareAtPrice: zRupees.min(1).nullable().optional(),
  minOrderQty: zQty,
  stepQty: zQty,
  maxOrderQty: zQty.nullable().optional(),
  trackInventory: z.boolean(),
  deliveryChargeType: z.enum(DeliveryChargeType),
  deliveryCharge: zRupees.max(100_000),
  leadTimeDays: z.number().int('Use whole days.').min(0).max(60),
  specs: z.array(specSchema).max(30, 'Add at most 30 specifications.'),
  /** Ordered list of photos (PRODUCT_IMAGE media). The first one is the cover. */
  images: z.array(imageSchema).max(10, 'Add at most 10 photos.'),
  /**
   * "Price on quotation" item: never added to the cart; the customer requests a quote instead. `price` is then
   * only indicative and may be 0.
   */
  quoteOnly: z.boolean(),
};

const PRICE_REQUIRED = 'Enter a price of at least Rs 1.';

/** Photos as bare media ids (alias of `images` - docs/api/admin.md §3 `imageMediaIds`). */
const zImageMediaIds = z.array(zId).max(10, 'Add at most 10 photos.');

/** Maps `imageMediaIds` to `images` when `images` is not sent. */
function withImageAlias(value: unknown): unknown {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    if (record.images === undefined && Array.isArray(record.imageMediaIds)) {
      return { ...record, images: record.imageMediaIds.map((mediaId) => ({ mediaId })) };
    }
  }
  return value;
}

/** Product statuses a new product may start in. */
export const CREATE_PRODUCT_STATUSES = ['DRAFT', 'ACTIVE'] as const;

/**
 * POST /api/v1/admin/store/products - `price` may be left out when sizes are given (it becomes the lowest size
 * price) or for quote-only items (it becomes 0). `status` ACTIVE publishes directly (default DRAFT).
 */
export const createProductSchema = z.preprocess(
  withImageAlias,
  z
    .object({
      ...productFields,
      price: productFields.price.optional(),
      minOrderQty: productFields.minOrderQty.default(1),
      stepQty: productFields.stepQty.default(1),
      trackInventory: productFields.trackInventory.default(true),
      deliveryChargeType: productFields.deliveryChargeType.default('SUPPLIER_AREA_FEE'),
      deliveryCharge: productFields.deliveryCharge.default(0),
      leadTimeDays: productFields.leadTimeDays.default(0),
      specs: productFields.specs.default([]),
      images: productFields.images.default([]),
      imageMediaIds: zImageMediaIds.optional(),
      quoteOnly: productFields.quoteOnly.default(false),
      /** Opening stock (recorded as a RESTOCK movement). With sizes, give each size its own stockQuantity instead. */
      stockQuantity: z.number().min(0).max(MAX_QUANTITY).default(0),
      /** Optional size options (Small / Medium / Large …), each with its own price. */
      variants: zVariants.default([]),
      /** Optional colours the customer chooses from (price does not depend on the colour). */
      colorOptions: zColorOptions.default([]),
      /** DRAFT (default) or ACTIVE (publish now - staff products skip review). */
      status: z.enum(CREATE_PRODUCT_STATUSES).default('DRAFT'),
    })
    .superRefine((value, ctx) => {
      if (value.quoteOnly || value.variants.length > 0) return;
      if (value.price === undefined || value.price < 1) ctx.addIssue({ code: 'custom', path: ['price'], message: PRICE_REQUIRED });
    }),
);
export type CreateProductInput = z.output<typeof createProductSchema>;

/** PATCH /api/v1/admin/store/products/:id - stock is changed only through POST …/stock. */
export const updateProductSchema = z.preprocess(
  withImageAlias,
  z.object({
    name: productFields.name.optional(),
    description: z.string().trim().max(5000).nullable().optional(),
    categoryId: productFields.categoryId.optional(),
    subcategoryId: productFields.subcategoryId,
    unitId: productFields.unitId.optional(),
    price: productFields.price.optional(),
    compareAtPrice: productFields.compareAtPrice,
    minOrderQty: productFields.minOrderQty.optional(),
    stepQty: productFields.stepQty.optional(),
    maxOrderQty: productFields.maxOrderQty,
    trackInventory: productFields.trackInventory.optional(),
    deliveryChargeType: productFields.deliveryChargeType.optional(),
    deliveryCharge: productFields.deliveryCharge.optional(),
    leadTimeDays: productFields.leadTimeDays.optional(),
    specs: productFields.specs.optional(),
    images: productFields.images.optional(),
    imageMediaIds: zImageMediaIds.optional(),
    quoteOnly: productFields.quoteOnly.optional(),
    /** Replaces the size list (see variantSchema); omit to keep the sizes, [] to stop selling in sizes. */
    variants: zVariants.optional(),
    /** Replaces the colour list; omit to keep it, [] to stop offering colours. */
    colorOptions: zColorOptions.optional(),
  }),
);
export type UpdateProductInput = z.output<typeof updateProductSchema>;

/** Statuses staff may set with POST …/status (PENDING_REVIEW / REJECTED are legacy moderation states). */
export const REQUESTABLE_PRODUCT_STATUSES = ['ACTIVE', 'INACTIVE', 'ARCHIVED', 'DRAFT'] as const;
export type RequestableProductStatus = (typeof REQUESTABLE_PRODUCT_STATUSES)[number];

/** POST /api/v1/admin/store/products/:id/status */
export const productStatusSchema = z.object({ status: z.enum(REQUESTABLE_PRODUCT_STATUSES) });

/** Internal stock change (products.ts changeOwnProductStock). */
export interface StockChangeInput {
  mode: 'set' | 'adjust';
  /** Required for products sold in sizes: the size whose stock changes. */
  variantId?: string | undefined;
  quantity: number;
  reason: string;
}

/**
 * POST /api/v1/admin/store/products/:id/stock - `{ delta }` (change by) or `{ set }` (absolute level), exactly
 * one; `variantId` for products sold in sizes; optional `note`. Decimals only for area / length / volume /
 * weight units (validated against the unit).
 */
export const stockChangeSchema = z
  .object({
    delta: z.number().min(-MAX_QUANTITY).max(MAX_QUANTITY).optional(),
    set: z.number().min(0, 'Stock cannot be negative.').max(MAX_QUANTITY).optional(),
    variantId: zId.optional(),
    note: zOptionalText(200),
  })
  .superRefine((value, ctx) => {
    if ((value.delta === undefined) === (value.set === undefined)) {
      ctx.addIssue({ code: 'custom', path: ['delta'], message: 'Send either a change (delta) or a new stock level (set).' });
    }
    if (value.delta === 0) ctx.addIssue({ code: 'custom', path: ['delta'], message: 'Enter a change other than 0.' });
  })
  .transform(
    (value): StockChangeInput => ({
      mode: value.set !== undefined ? 'set' : 'adjust',
      quantity: value.set ?? value.delta ?? 0,
      variantId: value.variantId,
      reason: value.note ?? (value.set !== undefined ? 'Stock count updated' : (value.delta ?? 0) > 0 ? 'Stock received' : 'Stock adjusted'),
    }),
  );

const zProductStatusList = zCsv.pipe(z.array(z.enum(ProductStatus)).max(6));

/** Product list sort options. */
export const PRODUCT_SORTS = ['recent', 'name', 'price_asc', 'price_desc', 'stock_asc'] as const;

/** GET /api/v1/admin/store/products */
export const productListQuerySchema = pageQuerySchema.extend({
  /** Comma-separated ProductStatus list. Default: everything except ARCHIVED. */
  status: zProductStatusList.optional(),
  q: z.string().trim().max(100).optional(),
  categoryId: zId.optional(),
  /** A section (also matches its sub-sections) or a sub-section. */
  subcategoryId: zId.optional(),
  /** Only tracked products with stock <= setting store.lowStockThreshold. */
  lowStock: z.enum(['true', 'false']).optional(),
  /** Only products without any photo. */
  noPhoto: z.enum(['true', 'false']).optional(),
  quoteOnly: z.enum(['true', 'false']).optional(),
  sort: z.enum(PRODUCT_SORTS).default('recent'),
});
export type ProductListQuery = z.output<typeof productListQuerySchema>;

/** GET /api/v1/admin/store/products/:id/inventory */
export const inventoryQuerySchema = pageQuerySchema;
