/**
 * Product size options ("variants") - OWNER: COMMERCE.
 *
 * A product may be sold in sizes, e.g. Snake Plant - Small (8 inch pot) Rs 900 / Medium Rs 1,500 / Large Rs 2,800.
 *
 * Rules (server-side truth):
 *   - When a product has ACTIVE variants, the customer must pick one (cart / checkout reject a missing or
 *     foreign variantId) and the price charged is ALWAYS the chosen variant's price.
 *   - Product.price is kept equal to the lowest active variant price (so listings sort / filter correctly and
 *     cards say "From Rs 900"), Product.compareAtPrice follows that cheapest variant, and Product.stockQuantity is
 *     the sum of the active variants' stock - see {@link syncProductFromVariants}. Every variant write goes
 *     through this file or suppliers/inventory.ts so the product row never drifts.
 *   - Stock is per variant, and only matters when the product tracks inventory (trackInventory = false
 *     means made / sourced to order: no stock limit).
 *   - Variants are never deleted by suppliers: removing a size deactivates it (orders keep their snapshot:
 *     OrderItem.variantId + variantLabel + unitPrice).
 *   - Products without variants behave exactly as before.
 */
import type { Db, Prisma, ProductVariant, Tx } from '../../lib/db';
import { badRequest } from '../../lib/errors';
import { lineDisplayName } from './colors';
import { discountPercentOf, maxPurchasableQuantity, QTY_EPSILON, roundQty, type QuantityRules, type StockSource } from './rules';

/** Most sizes a product can have. */
export const MAX_VARIANTS = 10;

/** Prisma relation args for the active variants of a product, in display order. */
export const activeVariantsArgs = {
  where: { active: true },
  orderBy: [{ sortOrder: 'asc' }, { price: 'asc' }, { createdAt: 'asc' }],
} satisfies Prisma.Product$variantsArgs;

/** Prisma relation args for every variant of a product (supplier / admin views). */
export const allVariantsArgs = {
  orderBy: [{ active: 'desc' }, { sortOrder: 'asc' }, { price: 'asc' }, { createdAt: 'asc' }],
} satisfies Prisma.Product$variantsArgs;

/** Variant fields used for DTOs and stock decisions. */
export type VariantRow = Pick<ProductVariant, 'id' | 'label' | 'description' | 'price' | 'compareAtPrice' | 'stockQuantity' | 'sortOrder' | 'active' | 'isDefault'>;

/** One size option as shown to customers. */
export interface ProductVariantDTO {
  id: string;
  /** e.g. "Medium" */
  label: string;
  /** e.g. "10-12 inch pot" */
  description: string | null;
  /** Whole PKR per unit - the price charged for this size. */
  price: number;
  /** Previous price, only when higher than price. */
  compareAtPrice: number | null;
  discountPercent: number | null;
  /** Can be ordered now (always true when the product does not track stock - made to order). */
  inStock: boolean;
  /** Largest quantity of this size that can be ordered now (null = no limit). */
  maxPurchasable: number | null;
  /** Preselect this size on the product page. */
  isDefault: boolean;
  sortOrder: number;
}

/** The product with a variant's stock, for the shared quantity / availability rules. */
export function variantStockSource<T extends StockSource>(product: T, variant: Pick<VariantRow, 'stockQuantity'> | null | undefined): T {
  return variant ? { ...product, stockQuantity: variant.stockQuantity } : product;
}

/** True when this size can be ordered (untracked products: always). */
export function isVariantInStock(product: Pick<StockSource, 'trackInventory' | 'minOrderQty'>, variant: Pick<VariantRow, 'stockQuantity' | 'active'>): boolean {
  if (!variant.active) return false;
  return !product.trackInventory || variant.stockQuantity + QTY_EPSILON >= product.minOrderQty;
}

/** Maps a variant to its customer DTO. `rules` (optional) adds maxPurchasable. */
export function toProductVariantDTO(variant: VariantRow, product: StockSource, rules?: QuantityRules): ProductVariantDTO {
  const discountPercent = discountPercentOf(variant.price, variant.compareAtPrice);
  const inStock = isVariantInStock(product, variant);
  return {
    id: variant.id,
    label: variant.label,
    description: variant.description,
    price: variant.price,
    compareAtPrice: discountPercent === null ? null : variant.compareAtPrice,
    discountPercent,
    inStock,
    maxPurchasable: rules ? (inStock ? maxPurchasableQuantity(variantStockSource(product, variant), rules) : 0) : null,
    isDefault: variant.isDefault,
    sortOrder: variant.sortOrder,
  };
}

/** Maps the active variants of a product (display order; the default flag always marks exactly one). */
export function toProductVariantDTOs(variants: readonly VariantRow[], product: StockSource, rules?: QuantityRules): ProductVariantDTO[] {
  const active = variants.filter((variant) => variant.active);
  const defaultId = (active.find((variant) => variant.isDefault && isVariantInStock(product, variant)) ?? active.find((variant) => isVariantInStock(product, variant)) ?? active[0])?.id;
  return active.map((variant) => ({ ...toProductVariantDTO(variant, product, rules), isDefault: variant.id === defaultId }));
}

/** "Snake Plant" + "Medium" → "Snake Plant · Medium"; with a colour: "Bougainvillea · Medium · Pink". */
export function variantDisplayName(productName: string, variantLabel: string | null | undefined, color?: string | null): string {
  return lineDisplayName(productName, variantLabel, color);
}

/**
 * Recomputes the product's derived fields from its active variants: price = lowest active variant price,
 * compareAtPrice = that variant's compare-at price (when higher), stockQuantity = Σ active variant stock.
 * No-op for products without active variants. Call after any variant write, inside the same transaction.
 */
export async function syncProductFromVariants(tx: Db, productId: string): Promise<void> {
  const variants = await tx.productVariant.findMany({ where: { productId, active: true }, orderBy: [{ price: 'asc' }, { sortOrder: 'asc' }] });
  const cheapest = variants[0];
  if (!cheapest) return;
  const stock = roundQty(variants.reduce((sum, variant) => sum + variant.stockQuantity, 0));
  const compareAtPrice = cheapest.compareAtPrice !== null && cheapest.compareAtPrice > cheapest.price ? cheapest.compareAtPrice : null;
  await tx.product.update({ where: { id: productId }, data: { price: cheapest.price, compareAtPrice, stockQuantity: stock } });
}

// ---------------------------------------------------------------------------------------------------
// Supplier management
// ---------------------------------------------------------------------------------------------------

/** One size in a supplier create / update request. */
export interface VariantInput {
  /** Existing variant id (update); omitted = matched by label or created. */
  id?: string;
  label: string;
  description?: string | null;
  price: number;
  compareAtPrice?: number | null;
  /** Opening stock of a NEW size (tracked products). Existing sizes change stock via POST …/stock. */
  stockQuantity?: number;
  isDefault?: boolean;
}

/** Validates a size list (labels unique ignoring case, compare-at above price, at most one default). */
export function validateVariantInputs(inputs: readonly VariantInput[], options: { allowsDecimals: boolean }): void {
  const fields: Record<string, string> = {};
  const seen = new Set<string>();
  let defaults = 0;
  inputs.forEach((input, index) => {
    const key = input.label.trim().toLowerCase();
    if (seen.has(key)) fields[`variants.${index}.label`] = `"${input.label}" is listed twice. Give every size a different name.`;
    seen.add(key);
    if (input.compareAtPrice !== null && input.compareAtPrice !== undefined && input.compareAtPrice <= input.price) {
      fields[`variants.${index}.compareAtPrice`] = 'The original price must be higher than the selling price (or leave it empty).';
    }
    if (input.stockQuantity !== undefined && !options.allowsDecimals && !Number.isInteger(input.stockQuantity)) {
      fields[`variants.${index}.stockQuantity`] = 'Use whole numbers for this unit.';
    }
    if (input.isDefault) defaults += 1;
  });
  if (defaults > 1) fields.variants = 'Choose only one size to show first.';
  const first = Object.values(fields)[0];
  if (first) throw badRequest(first, { fields });
}

/** What {@link applyVariantInputs} changed (for the audit log). */
export interface VariantChangeSummary {
  created: string[];
  updated: string[];
  deactivated: string[];
  /** RESTOCK movements to record for new tracked sizes (variantId → opening stock). */
  openingStock: Array<{ variantId: string; quantity: number }>;
}

/**
 * Makes `inputs` the product's active size list: each input is matched to an existing variant by `id`
 * (must belong to the product) or by label (ignoring case, inactive ones are reactivated), else created;
 * existing active sizes not in the list are deactivated. Sort order follows the list; exactly one size is
 * the default (the flagged one, else the first). Then re-syncs the product row. Run inside a transaction.
 */
export async function applyVariantInputs(tx: Tx, productId: string, inputs: readonly VariantInput[]): Promise<VariantChangeSummary> {
  const existing = await tx.productVariant.findMany({ where: { productId } });
  const byId = new Map(existing.map((variant) => [variant.id, variant]));
  const byLabel = new Map(existing.map((variant) => [variant.label.trim().toLowerCase(), variant]));
  const summary: VariantChangeSummary = { created: [], updated: [], deactivated: [], openingStock: [] };
  const defaultIndex = Math.max(0, inputs.findIndex((input) => input.isDefault));
  const kept = new Set<string>();

  // Pass 1: resolve matches (unknown ids are rejected before anything is written).
  const matches = inputs.map((input, index) => {
    if (input.id) {
      const match = byId.get(input.id);
      if (!match) throw badRequest('One of these sizes does not belong to this product.', { fields: { [`variants.${index}.id`]: 'Unknown size.' } });
      return match;
    }
    return byLabel.get(input.label.trim().toLowerCase()) ?? null;
  });
  const matchedIds = new Set(matches.filter((match): match is ProductVariant => match !== null).map((match) => match.id));
  if (matchedIds.size !== matches.filter((match) => match !== null).length) {
    throw badRequest('Each size can only be listed once.', { fields: { variants: 'Each size can only be listed once.' } });
  }

  // Free the labels of variants that are being renamed or dropped, so the unique (productId, label) index never blocks a swap.
  for (const variant of existing) {
    await tx.productVariant.update({ where: { id: variant.id }, data: { label: `__tmp__${variant.id}` } });
  }

  for (const [index, input] of inputs.entries()) {
    const match = matches[index] ?? null;
    const data = {
      label: input.label.trim(),
      description: input.description?.trim() || null,
      price: input.price,
      compareAtPrice: input.compareAtPrice ?? null,
      sortOrder: index,
      active: true,
      isDefault: index === defaultIndex,
    };
    if (match) {
      await tx.productVariant.update({ where: { id: match.id }, data });
      kept.add(match.id);
      summary.updated.push(data.label);
    } else {
      const opening = roundQty(input.stockQuantity ?? 0);
      const created = await tx.productVariant.create({ data: { ...data, productId, stockQuantity: opening } });
      kept.add(created.id);
      summary.created.push(data.label);
      if (opening > 0) summary.openingStock.push({ variantId: created.id, quantity: opening });
    }
  }
  const keptLabels = new Set(inputs.map((input) => input.label.trim().toLowerCase()));
  for (const variant of existing) {
    if (kept.has(variant.id)) continue;
    // A dropped size whose name was given to another size keeps a distinguishable archived name.
    const label = keptLabels.has(variant.label.trim().toLowerCase()) ? `${variant.label} (old ${variant.id.slice(-4)})` : variant.label;
    await tx.productVariant.update({ where: { id: variant.id }, data: { label, active: false, isDefault: false } });
    if (variant.active) summary.deactivated.push(variant.label);
  }
  await syncProductFromVariants(tx, productId);
  return summary;
}

/** Supplier view of a size (includes stock and inactive sizes). */
export interface SupplierVariantDTO extends Omit<ProductVariantDTO, 'maxPurchasable'> {
  stockQuantity: number;
  active: boolean;
}

export function toSupplierVariantDTO(variant: VariantRow, product: StockSource): SupplierVariantDTO {
  const discountPercent = discountPercentOf(variant.price, variant.compareAtPrice);
  return {
    id: variant.id,
    label: variant.label,
    description: variant.description,
    price: variant.price,
    compareAtPrice: variant.compareAtPrice,
    discountPercent,
    inStock: isVariantInStock(product, variant),
    isDefault: variant.isDefault,
    sortOrder: variant.sortOrder,
    stockQuantity: variant.stockQuantity,
    active: variant.active,
  };
}
