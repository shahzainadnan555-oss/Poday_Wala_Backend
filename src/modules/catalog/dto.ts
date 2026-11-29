/**
 * Catalog DTOs & mappers - OWNER: CATALOG. Public shapes only: never phone numbers, emails, payout /
 * bank data, CNIC, verification documents or private media (private uploads are never exposed here).
 */
import type { CatalogKind, MediaAsset, Prisma, UnitDimension } from '../../lib/db';
import { mediaUrl } from '../media/service';
import { parseColorOptions, type ProductColorDTO } from '../suppliers/colors';
import { activeVariantsArgs, toProductVariantDTOs, type ProductVariantDTO } from '../suppliers/variants';
import { serviceImageKey, subcategoryImageKey } from './imagery';
import { isProductInStock } from './purchasable';

// -----------------------------------------------------------------------------------------------------
// Helpers
// -----------------------------------------------------------------------------------------------------

/** URL of a PUBLIC media object; PRIVATE media is never exposed in public catalog DTOs. */
export function publicMediaUrl(media: Pick<MediaAsset, 'storageKey' | 'visibility'> | null | undefined): string | null {
  if (!media || media.visibility !== 'PUBLIC') return null;
  return mediaUrl(media);
}

/** Rating rounded to one decimal for display (stored values keep more precision). */
export function roundRating(value: number): number {
  return Math.round(value * 10) / 10;
}

/** featuredUntil in the future. */
export function isFeaturedNow(featuredUntil: Date | null, now: Date): boolean {
  return featuredUntil !== null && featuredUntil.getTime() > now.getTime();
}

/** Products: featuredUntil in the future, or isFeatured without an end date. */
export function isProductFeaturedNow(product: { isFeatured: boolean; featuredUntil: Date | null }, now: Date): boolean {
  return isFeaturedNow(product.featuredUntil, now) || (product.isFeatured && product.featuredUntil === null);
}

/** Discount percent from compareAtPrice (only when it is really higher than the price), else null. */
export function discountPercent(price: number, compareAtPrice: number | null): number | null {
  if (compareAtPrice === null || compareAtPrice <= price || compareAtPrice <= 0) return null;
  const percent = Math.round(((compareAtPrice - price) * 100) / compareAtPrice);
  return percent > 0 ? percent : null;
}

// -----------------------------------------------------------------------------------------------------
// Reference data
// -----------------------------------------------------------------------------------------------------

export interface UnitDTO {
  id: string;
  /** e.g. PER_SQ_FT */
  code: string;
  /** e.g. "Per sq ft" */
  label: string;
  /** e.g. "sq ft" */
  shortLabel: string;
  dimension: UnitDimension;
}

export const unitSelect = { id: true, code: true, label: true, shortLabel: true, dimension: true } satisfies Prisma.UnitSelect;
export type UnitRow = Prisma.UnitGetPayload<{ select: typeof unitSelect }>;

export function toUnitDTO(unit: UnitRow): UnitDTO {
  return { id: unit.id, code: unit.code, label: unit.label, shortLabel: unit.shortLabel, dimension: unit.dimension };
}

export interface CategoryRefDTO {
  id: string;
  slug: string;
  name: string;
  shortName: string;
  /** lucide icon name */
  icon: string | null;
  /** Frontend photo key (generic illustration). */
  imageKey: string | null;
}

export const categoryRefSelect = {
  id: true,
  slug: true,
  name: true,
  shortName: true,
  icon: true,
  imageKey: true,
  sortOrder: true,
} satisfies Prisma.CategorySelect;
export type CategoryRefRow = Prisma.CategoryGetPayload<{ select: typeof categoryRefSelect }>;

export function toCategoryRef(category: CategoryRefRow): CategoryRefDTO {
  return { id: category.id, slug: category.slug, name: category.name, shortName: category.shortName, icon: category.icon, imageKey: category.imageKey };
}

export interface SubcategoryRefDTO {
  id: string;
  slug: string;
  name: string;
  kind: CatalogKind;
  /** Level-2 section this level-3 sub-section belongs to (null for a section itself). */
  parentId: string | null;
  /** The parent section (for breadcrumbs: "Plants › Flowering plants › Roses"), null for a section. */
  parent: { id: string; slug: string; name: string } | null;
}

export const subcategoryRefSelect = {
  id: true,
  slug: true,
  name: true,
  kind: true,
  parentId: true,
  parent: { select: { id: true, slug: true, name: true } },
} satisfies Prisma.SubcategorySelect;
export type SubcategoryRefRow = Prisma.SubcategoryGetPayload<{ select: typeof subcategoryRefSelect }>;

export function toSubcategoryRef(subcategory: SubcategoryRefRow): SubcategoryRefDTO {
  return {
    id: subcategory.id,
    slug: subcategory.slug,
    name: subcategory.name,
    kind: subcategory.kind,
    parentId: subcategory.parentId,
    parent: subcategory.parent ? { id: subcategory.parent.id, slug: subcategory.parent.slug, name: subcategory.parent.name } : null,
  };
}

export interface SubcategoryDTO {
  id: string;
  categoryId: string;
  slug: string;
  name: string;
  /** PRODUCT (materials), SERVICE (work) or BOTH. */
  kind: CatalogKind;
  description: string | null;
  sortOrder: number;
  imageKey: string | null;
  /** lucide icon name for section tiles (null = use a generic icon). */
  icon: string | null;
  /** null = a level-2 section; set = a level-3 sub-section of that section. */
  parentId: string | null;
  counts: {
    /** Purchasable products (delivering to the requested city, if any), INCLUDING its sub-sections. */
    products: number;
    /** Active standard services (including its sub-sections). */
    services: number;
  };
  /** Active level-3 sub-sections in display order ([] for a sub-section or a section without children). */
  children: SubcategoryDTO[];
  /**
   * Photo for the section tile: the main photo of its top product (featured, best-selling, best-rated) that has a
   * photo - from its sub-sections too. null = no product with a photo (the tile shows its icon).
   */
  coverImageUrl: string | null;
}

export interface CategoryCounts {
  /** Active level-2 sections (sub-sections are not counted here). */
  subcategories: number;
  services: number;
  /** Purchasable products (delivering to the requested city, if any). */
  products: number;
}

export interface CategoryDTO extends CategoryRefDTO {
  description: string | null;
  sortOrder: number;
  counts: CategoryCounts;
  /** Active level-2 sections, each with its `children` (omitted in compact lists such as the home feed). */
  subcategories?: SubcategoryDTO[];
}

export interface ServiceDTO {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  /** Frontend photo key (generic illustration, falls back to the category photo). */
  imageKey: string | null;
  /** The service's own photo (public media URL), or null = no photo (show a neutral placeholder). */
  imageUrl: string | null;
  /** Credit the photo's licence requires next to it (e.g. Wikimedia Commons), or null. */
  imageCredit: string | null;
  category: CategoryRefDTO;
  subcategory: SubcategoryRefDTO | null;
  defaultUnit: UnitDTO | null;
  /**
   * Indicative Poday Wala price from the admin-managed rate cards (the city card when a city is given,
   * else the all-cities card), or null = "Price on quotation". Never a quotation: the final price is in
   * Poday Wala's quotation.
   */
  price: ServicePriceDTO | null;
}

/** Indicative service price from a RateCard ("From Rs X per sq ft · indicative"). */
export interface ServicePriceDTO {
  /** PKR per unit. */
  rate: number;
  /** e.g. "Per sq ft" (the rate card's unit). */
  unitLabel: string;
  /** Minimum charge in PKR, or null. */
  minCharge: number | null;
  /** True when the rate is specific to the requested city (false = all-cities rate). */
  cityScoped: boolean;
  label: 'INDICATIVE';
}

export const serviceInclude = {
  category: { select: categoryRefSelect },
  subcategory: { select: subcategoryRefSelect },
  defaultUnit: { select: unitSelect },
  imageMedia: { select: { storageKey: true, visibility: true, credit: true } },
} satisfies Prisma.ServiceInclude;
export type ServiceRow = Prisma.ServiceGetPayload<{ include: typeof serviceInclude }>;

export function toServiceDTO(service: ServiceRow, price: ServicePriceDTO | null): ServiceDTO {
  return {
    id: service.id,
    slug: service.slug,
    name: service.name,
    description: service.description,
    imageKey: serviceImageKey(service.slug, service.category.imageKey),
    imageUrl: publicMediaUrl(service.imageMedia),
    imageCredit: service.imageMedia?.credit ?? null,
    category: toCategoryRef(service.category),
    subcategory: service.subcategory ? toSubcategoryRef(service.subcategory) : null,
    defaultUnit: service.defaultUnit ? toUnitDTO(service.defaultUnit) : null,
    price,
  };
}

export function toSubcategoryDTO(
  subcategory: {
    id: string;
    categoryId: string;
    slug: string;
    name: string;
    kind: CatalogKind;
    description: string | null;
    sortOrder: number;
    parentId: string | null;
    icon: string | null;
  },
  categoryImageKey: string | null,
  counts: SubcategoryDTO['counts'],
  children: SubcategoryDTO[] = [],
  coverImageUrl: string | null = null,
): SubcategoryDTO {
  return {
    id: subcategory.id,
    categoryId: subcategory.categoryId,
    slug: subcategory.slug,
    name: subcategory.name,
    kind: subcategory.kind,
    description: subcategory.description,
    sortOrder: subcategory.sortOrder,
    imageKey: subcategoryImageKey(subcategory.slug, categoryImageKey),
    icon: subcategory.icon,
    parentId: subcategory.parentId,
    counts,
    children,
    coverImageUrl,
  };
}

// -----------------------------------------------------------------------------------------------------
// Products (marketplace cards; the product DETAIL screen is owned by COMMERCE)
// -----------------------------------------------------------------------------------------------------

export interface ProductImageDTO {
  url: string;
  width: number;
  height: number;
  alt: string | null;
}

export interface ProductCardDTO {
  id: string;
  slug: string;
  name: string;
  /** First public product photo (null = no photo). */
  image: ProductImageDTO | null;
  /** Same as image.url (convenience). */
  imageUrl: string | null;
  /** Poday Wala price in whole PKR per unit. With sizes (hasVariants): the lowest size price - show "From Rs X" when priceIsFrom. */
  price: number;
  /** "Price on quotation": price is 0 and the item cannot be added to the cart - show "Price on quotation" and a request-quote action. */
  quoteOnly: boolean;
  /** The product is sold in sizes: the customer must choose one (see variants). */
  hasVariants: boolean;
  /** True when sizes have different prices, so `price` is a "from" price ("From Rs 900"). */
  priceIsFrom: boolean;
  /** Active sizes in display order (empty when hasVariants is false). The price charged is the chosen size's price. */
  variants: ProductVariantDTO[];
  /** Colours the customer must choose from ([] = no colour choice). The colour never changes the price. */
  colorOptions: ProductColorDTO[];
  unit: UnitDTO;
  /** e.g. "Per sq ft" (= unit.label). */
  unitLabel: string;
  /** Previous price, only when higher than price. */
  compareAtPrice: number | null;
  /** Rounded percentage saved vs compareAtPrice, or null. */
  discountPercent: number | null;
  minOrderQty: number;
  stepQty: number;
  ratingAvg: number;
  ratingCount: number;
  soldCount: number;
  leadTimeDays: number;
  /** Internal: always the Poday Wala house store (kept for compatibility; the app shows the Poday Wala brand). */
  supplier: { id: string; slug: string; name: string; verified: boolean; isDemo: boolean };
  category: CategoryRefDTO;
  subcategory: SubcategoryRefDTO | null;
  /** Ready stock for at least minOrderQty (products that do not track stock may be purchasable but not "in stock"). */
  inStock: boolean;
  /** Always false (single-vendor: no paid placements). Kept one release for compatibility; do not render. */
  isSponsored: boolean;
  /** Featured by Poday Wala (curated / time-boxed). */
  isFeatured: boolean;
  /** Opt-in demo seed listing - show a "Sample" label. */
  isDemo: boolean;
}

export const productCardInclude = {
  unit: { select: unitSelect },
  category: { select: categoryRefSelect },
  subcategory: { select: subcategoryRefSelect },
  supplier: { select: { id: true, slug: true, businessName: true, verificationStatus: true, isDemo: true } },
  images: {
    where: { media: { visibility: 'PUBLIC' } },
    orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
    take: 1,
    select: { alt: true, media: { select: { storageKey: true, visibility: true, width: true, height: true } } },
  },
  variants: activeVariantsArgs,
} satisfies Prisma.ProductInclude;
export type ProductCardRow = Prisma.ProductGetPayload<{ include: typeof productCardInclude }>;

/** hasVariants / priceIsFrom / variants of a product loaded with its active variants. */
export function variantFieldsOf(product: Parameters<typeof toProductVariantDTOs>[1] & { variants: Parameters<typeof toProductVariantDTOs>[0] }): Pick<ProductCardDTO, 'hasVariants' | 'priceIsFrom' | 'variants'> {
  const variants = toProductVariantDTOs(product.variants, product);
  return { hasVariants: variants.length > 0, priceIsFrom: new Set(variants.map((variant) => variant.price)).size > 1, variants };
}

/** `flags.isSponsored` is ignored (single-vendor: no paid placements); kept so existing callers compile. */
export function toProductCardDTO(product: ProductCardRow, flags: { isSponsored?: boolean; now: Date }): ProductCardDTO {
  const first = product.images[0];
  const imageUrl = first ? publicMediaUrl(first.media) : null;
  const image: ProductImageDTO | null =
    first && imageUrl ? { url: imageUrl, width: first.media.width, height: first.media.height, alt: first.alt ?? product.name } : null;
  return {
    id: product.id,
    slug: product.slug,
    name: product.name,
    image,
    imageUrl,
    price: product.price,
    quoteOnly: product.quoteOnly,
    ...variantFieldsOf(product),
    colorOptions: parseColorOptions(product.colorOptions),
    unit: toUnitDTO(product.unit),
    unitLabel: product.unit.label,
    compareAtPrice: discountPercent(product.price, product.compareAtPrice) === null ? null : product.compareAtPrice,
    discountPercent: discountPercent(product.price, product.compareAtPrice),
    minOrderQty: product.minOrderQty,
    stepQty: product.stepQty,
    ratingAvg: roundRating(product.ratingAvg),
    ratingCount: product.ratingCount,
    soldCount: product.soldCount,
    leadTimeDays: product.leadTimeDays,
    supplier: {
      id: product.supplier.id,
      slug: product.supplier.slug,
      name: product.supplier.businessName,
      verified: product.supplier.verificationStatus === 'APPROVED',
      isDemo: product.supplier.isDemo,
    },
    category: toCategoryRef(product.category),
    subcategory: product.subcategory ? toSubcategoryRef(product.subcategory) : null,
    inStock: isProductInStock(product),
    isSponsored: false,
    isFeatured: isProductFeaturedNow(product, flags.now),
    isDemo: product.isDemo || product.supplier.isDemo,
  };
}

// -----------------------------------------------------------------------------------------------------
// Misc
// -----------------------------------------------------------------------------------------------------

/** Rating summary of a reviewed target. */
export interface RatingSummaryDTO {
  ratingAvg: number;
  ratingCount: number;
  /** Count of visible reviews per star rating. */
  distribution: { '1': number; '2': number; '3': number; '4': number; '5': number };
}
