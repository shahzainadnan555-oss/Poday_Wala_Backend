/**
 * Purchasability & public-visibility rules (ARCHITECTURE.md §4 "Product") - OWNER: CATALOG.
 * COMMERCE (product detail, cart, checkout) should reuse these so every screen applies the same rule.
 *
 * A product is PURCHASABLE when:
 *   - status ACTIVE and its category is active,
 *   - its supplier is verified (verificationStatus APPROVED) and the supplier's user account is ACTIVE
 *     (not SUSPENDED / DELETED),
 *   - stock rule: when trackInventory is on, stockQuantity >= minOrderQty (products that do not track
 *     inventory are made/sourced to order and stay purchasable),
 *   - and, for a delivery location, the supplier delivers to that city (a delivery area for the whole
 *     city, or for the requested area).
 *
 * "In stock" (ProductCard.inStock, the `inStock=true` filter) is stricter: stockQuantity >= minOrderQty,
 * whatever trackInventory says.
 *
 * Professionals and suppliers are PUBLIC when verificationStatus is APPROVED and their user is ACTIVE.
 */
import { prisma, type Prisma, type ProductStatus, type UserStatus, type VerificationStatus } from '../../lib/db';
import type { LocationFilter } from '../locations/service';

/** Supplier profiles shown publicly (storefronts, product supplier). */
export const publicSupplierWhere = {
  verificationStatus: 'APPROVED',
  user: { status: 'ACTIVE' },
} satisfies Prisma.SupplierProfileWhereInput;

/** Professional profiles shown publicly (listings, public profile). */
export const publicProfessionalWhere = {
  verificationStatus: 'APPROVED',
  user: { status: 'ACTIVE' },
} satisfies Prisma.ProfessionalProfileWhereInput;

/** Delivery-area filter for a city (and optionally one of its areas). */
export function deliveryAreaWhere(location: LocationFilter): Prisma.SupplierDeliveryAreaWhereInput {
  return location.areaId
    ? { cityId: location.cityId, OR: [{ areaId: null }, { areaId: location.areaId }] }
    : { cityId: location.cityId };
}

/** Service-area filter for a city (and optionally one of its areas) - professionals. */
export function serviceAreaWhere(location: LocationFilter): Prisma.ProfessionalServiceAreaWhereInput {
  return location.areaId
    ? { cityId: location.cityId, OR: [{ areaId: null }, { areaId: location.areaId }] }
    : { cityId: location.cityId };
}

/** Product-level part of the rule (no supplier conditions) - use inside `supplier.products.some`. */
export function sellableProductWhere(options: { inStockOnly?: boolean } = {}): Prisma.ProductWhereInput {
  const and: Prisma.ProductWhereInput[] = [
    { status: 'ACTIVE' },
    { category: { active: true } },
    { OR: [{ trackInventory: false }, { stockQuantity: { gte: prisma.product.fields.minOrderQty } }] },
  ];
  if (options.inStockOnly) and.push({ stockQuantity: { gte: prisma.product.fields.minOrderQty } });
  return { AND: and };
}

/** Full purchasable-product filter (product + supplier + optional delivery location). */
export function purchasableProductWhere(options: { location?: LocationFilter | null; inStockOnly?: boolean } = {}): Prisma.ProductWhereInput {
  return {
    AND: [
      sellableProductWhere({ inStockOnly: options.inStockOnly }),
      {
        supplier: {
          ...publicSupplierWhere,
          ...(options.location ? { deliveryAreas: { some: deliveryAreaWhere(options.location) } } : {}),
        },
      },
    ],
  };
}

/** Fields needed by {@link isProductPurchasable}. */
export interface PurchasabilityInput {
  status: ProductStatus;
  trackInventory: boolean;
  stockQuantity: number;
  minOrderQty: number;
  category?: { active: boolean } | null;
  supplier: { verificationStatus: VerificationStatus; user: { status: UserStatus } };
}

/** In-memory version of {@link purchasableProductWhere} (without the delivery location). */
export function isProductPurchasable(product: PurchasabilityInput): boolean {
  if (product.status !== 'ACTIVE') return false;
  if (product.category && !product.category.active) return false;
  if (product.supplier.verificationStatus !== 'APPROVED' || product.supplier.user.status !== 'ACTIVE') return false;
  return !product.trackInventory || product.stockQuantity >= product.minOrderQty;
}

/** True when the product has ready stock for at least its minimum order quantity. */
export function isProductInStock(product: Pick<PurchasabilityInput, 'stockQuantity' | 'minOrderQty'>): boolean {
  return product.stockQuantity >= product.minOrderQty;
}
