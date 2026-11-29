/**
 * Supplier & product DTOs - OWNER: COMMERCE. Never return raw rows: payout IBAN and CNIC are only ever
 * returned masked, media as ready-to-use URLs.
 */
import { decryptField, isEncryptedField } from '../../lib/crypto';
import { variantFieldsOf, type ProductCardDTO } from '../catalog/dto';
import type {
  CatalogKind,
  DeliveryChargeType,
  InventoryReason,
  MediaAsset,
  Prisma,
  ProductStatus,
  UnitDimension,
  VerificationDocType,
  VerificationStatus,
} from '../../lib/db';
import { logger } from '../../lib/logger';
import { maskCnic, maskIban } from '../../lib/mask';
import { toMediaDTO, type MediaDTO } from '../media/dto';
import { mediaUrl, mediaUrlOrNull } from '../media/service';
import { deliveryChargeLabel } from './delivery';
import {
  discountPercentOf,
  maxPurchasableQuantity,
  quantityRulesOf,
  stockStatusOf,
  unitAllowsDecimals,
  QUOTE_ONLY_PRICE_LABEL,
  type QuantityRules,
  type StockStatus,
} from './rules';
import { parseColorOptions, type ProductColorDTO } from './colors';
import { activeVariantsArgs, allVariantsArgs, toSupplierVariantDTO, type SupplierVariantDTO } from './variants';

/** Encryption context of SupplierProfile.payoutIban (src/lib/crypto.ts encryptField AAD). */
export const PAYOUT_IBAN_CONTEXT = 'payoutIban';
/** Encryption context of VerificationSubmission.cnicNumber. */
export const CNIC_CONTEXT = 'cnicNumber';

// ---------------------------------------------------------------------------------------------------
// Units, categories, images
// ---------------------------------------------------------------------------------------------------

/** Unit of sale. */
export interface UnitDTO {
  id: string;
  code: string;
  label: string;
  shortLabel: string;
  dimension: UnitDimension;
  /** Decimal quantities allowed (AREA, VOLUME, WEIGHT, LENGTH units). */
  allowsDecimals: boolean;
}

export function toUnitDTO(unit: { id: string; code: string; label: string; shortLabel: string; dimension: UnitDimension }): UnitDTO {
  return {
    id: unit.id,
    code: unit.code,
    label: unit.label,
    shortLabel: unit.shortLabel,
    dimension: unit.dimension,
    allowsDecimals: unitAllowsDecimals(unit.dimension),
  };
}

/** Category / subcategory reference (supplier views). */
export interface CatalogRefDTO {
  id: string;
  slug: string;
  name: string;
}

/** Category reference - same shape as CATALOG's CategoryRefDTO (docs/api/catalog.md). */
export interface CategoryRefDTO {
  id: string;
  slug: string;
  name: string;
  shortName: string;
  /** lucide icon name */
  icon: string | null;
  /** frontend photo manifest key */
  imageKey: string | null;
}

/** Subcategory reference - same shape as CATALOG's SubcategoryRefDTO. */
export interface SubcategoryRefDTO {
  id: string;
  slug: string;
  name: string;
  kind: CatalogKind;
  /** Level-2 section of a level-3 sub-section (null for a section). */
  parentId: string | null;
  parent: { id: string; slug: string; name: string } | null;
}

/** Prisma select for {@link CategoryRefDTO} (+ active for purchasability). */
export const categoryRefSelect = { id: true, slug: true, name: true, shortName: true, icon: true, imageKey: true, active: true } satisfies Prisma.CategorySelect;
/** Prisma select for {@link SubcategoryRefDTO}. */
export const subcategoryRefSelect = {
  id: true,
  slug: true,
  name: true,
  kind: true,
  parentId: true,
  parent: { select: { id: true, slug: true, name: true } },
} satisfies Prisma.SubcategorySelect;

export function toCategoryRefDTO(category: { id: string; slug: string; name: string; shortName: string; icon: string | null; imageKey: string | null }): CategoryRefDTO {
  return { id: category.id, slug: category.slug, name: category.name, shortName: category.shortName, icon: category.icon, imageKey: category.imageKey };
}

export function toSubcategoryRefDTO(subcategory: {
  id: string;
  slug: string;
  name: string;
  kind: CatalogKind;
  parentId?: string | null;
  parent?: { id: string; slug: string; name: string } | null;
}): SubcategoryRefDTO {
  return {
    id: subcategory.id,
    slug: subcategory.slug,
    name: subcategory.name,
    kind: subcategory.kind,
    parentId: subcategory.parentId ?? null,
    parent: subcategory.parent ? { id: subcategory.parent.id, slug: subcategory.parent.slug, name: subcategory.parent.name } : null,
  };
}

/** Product photo. */
export interface ProductImageDTO {
  id: string;
  mediaId: string;
  url: string;
  width: number;
  height: number;
  alt: string | null;
  sortOrder: number;
  /** Photo credit the licence requires next to the photo (e.g. Wikimedia Commons photos), or null. */
  credit: string | null;
}

type ImageRow = {
  id: string;
  mediaId: string;
  alt: string | null;
  sortOrder: number;
  media: Pick<MediaAsset, 'storageKey' | 'visibility' | 'width' | 'height'> & { credit?: string | null };
};

export function toProductImageDTO(image: ImageRow): ProductImageDTO {
  return {
    id: image.id,
    mediaId: image.mediaId,
    url: mediaUrl(image.media),
    width: image.media.width,
    height: image.media.height,
    alt: image.alt,
    sortOrder: image.sortOrder,
    credit: image.media.credit ?? null,
  };
}

/** Prisma include for ordered product images. */
export const productImagesInclude = {
  orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
  include: { media: { select: { storageKey: true, visibility: true, width: true, height: true, credit: true } } },
} satisfies Prisma.Product$imagesArgs;

// ---------------------------------------------------------------------------------------------------
// Supplier summaries (public)
// ---------------------------------------------------------------------------------------------------

/**
 * Public supplier summary (product pages, cart, orders). A superset of the `supplier` object of CATALOG's
 * ProductCardDTO ({ id, slug, name, verified, isDemo }).
 */
export interface SupplierSummaryDTO {
  id: string;
  slug: string;
  /** Business name. */
  name: string;
  /** Only APPROVED suppliers show a "Verified" badge. */
  verified: boolean;
  /** Sample supplier from the demo seed (label "Sample"). */
  isDemo: boolean;
  logoUrl: string | null;
  cityId: string;
  cityName: string | null;
  ratingAvg: number;
  ratingCount: number;
  /** Public storefront route in the app. */
  route: string;
}

/** Prisma select for {@link toSupplierSummaryDTO}. */
export const supplierSummarySelect = {
  id: true,
  businessName: true,
  slug: true,
  cityId: true,
  verificationStatus: true,
  ratingAvg: true,
  ratingCount: true,
  isDemo: true,
  userId: true,
  city: { select: { name: true } },
  logoMedia: { select: { storageKey: true, visibility: true } },
  user: { select: { status: true } },
} satisfies Prisma.SupplierProfileSelect;

type SupplierSummaryRow = Prisma.SupplierProfileGetPayload<{ select: typeof supplierSummarySelect }>;

export function toSupplierSummaryDTO(supplier: SupplierSummaryRow): SupplierSummaryDTO {
  return {
    id: supplier.id,
    slug: supplier.slug,
    name: supplier.businessName,
    verified: supplier.verificationStatus === 'APPROVED',
    isDemo: supplier.isDemo,
    logoUrl: mediaUrlOrNull(supplier.logoMedia),
    cityId: supplier.cityId,
    cityName: supplier.city?.name ?? null,
    ratingAvg: roundRating(supplier.ratingAvg),
    ratingCount: supplier.ratingCount,
    route: `/store/${supplier.id}`,
  };
}

// ---------------------------------------------------------------------------------------------------
// Products
// ---------------------------------------------------------------------------------------------------

/** Quantity rules as sent to clients. */
export interface QuantityRulesDTO {
  min: number;
  step: number;
  max: number | null;
  /** Largest quantity that can be ordered now (stock and max), null = no limit, 0 = none. */
  maxPurchasable: number | null;
  allowsDecimals: boolean;
  unitShortLabel: string;
}

export function toQuantityRulesDTO(rules: QuantityRules, maxPurchasable: number | null): QuantityRulesDTO {
  return { ...rules, maxPurchasable };
}

/** Rating rounded to one decimal (same as CATALOG). */
export function roundRating(value: number): number {
  return Math.round(value * 10) / 10;
}

/** Prisma include for public product cards. */
export const productCardInclude = {
  unit: true,
  category: { select: categoryRefSelect },
  subcategory: { select: subcategoryRefSelect },
  images: { ...productImagesInclude, take: 1 },
  supplier: { select: supplierSummarySelect },
  variants: activeVariantsArgs,
} satisfies Prisma.ProductInclude;

type ProductCardRow = Prisma.ProductGetPayload<{ include: typeof productCardInclude }>;

/**
 * Product card (similar products, cart lines). A superset of CATALOG's ProductCardDTO
 * (docs/api/catalog.md) so the app can render it with the same ProductCard component.
 */
export interface ProductSummaryDTO extends Omit<ProductCardDTO, 'supplier' | 'unit' | 'image'> {
  unit: UnitDTO;
  image: ProductImageDTO | null;
  supplier: SupplierSummaryDTO;
  /** IN_STOCK / LOW_STOCK / OUT_OF_STOCK (untracked products are IN_STOCK - made to order). */
  stockStatus: StockStatus;
  /** "Price on quotation" item: show priceLabel instead of the price; never add it to the cart. */
  quoteOnly: boolean;
  /** "Price on quotation" for quote-only items, else null (show the price). */
  priceLabel: string | null;
  route: string;
}

/** The price label of a product: "Price on quotation" for quote-only items, else null. */
export function priceLabelOf(product: { quoteOnly: boolean }): string | null {
  return product.quoteOnly ? QUOTE_ONLY_PRICE_LABEL : null;
}

export function toProductSummaryDTO(product: ProductCardRow, options: { isSponsored?: boolean; now?: Date } = {}): ProductSummaryDTO {
  const firstImage = product.images[0];
  const image = firstImage ? toProductImageDTO(firstImage) : null;
  const discountPercent = discountPercentOf(product.price, product.compareAtPrice);
  const now = options.now ?? new Date();
  return {
    id: product.id,
    slug: product.slug,
    name: product.name,
    image,
    imageUrl: image?.url ?? null,
    price: product.price,
    ...variantFieldsOf(product),
    colorOptions: parseColorOptions(product.colorOptions),
    unit: toUnitDTO(product.unit),
    unitLabel: product.unit.label,
    compareAtPrice: discountPercent === null ? null : product.compareAtPrice,
    discountPercent,
    minOrderQty: product.minOrderQty,
    stepQty: product.stepQty,
    ratingAvg: roundRating(product.ratingAvg),
    ratingCount: product.ratingCount,
    soldCount: product.soldCount,
    leadTimeDays: product.leadTimeDays,
    supplier: toSupplierSummaryDTO(product.supplier),
    category: toCategoryRefDTO(product.category),
    subcategory: product.subcategory ? toSubcategoryRefDTO(product.subcategory) : null,
    inStock: product.stockQuantity >= product.minOrderQty,
    stockStatus: stockStatusOf(product),
    isSponsored: options.isSponsored ?? false,
    isFeatured: product.isFeatured && (product.featuredUntil === null || product.featuredUntil.getTime() > now.getTime()),
    isDemo: product.isDemo || product.supplier.isDemo,
    quoteOnly: product.quoteOnly,
    priceLabel: priceLabelOf(product),
    route: `/product/${product.id}`,
  };
}

/** Prisma include for the supplier's own product view. */
export const supplierProductInclude = {
  unit: true,
  category: { select: { id: true, slug: true, name: true, active: true } },
  subcategory: { select: { id: true, slug: true, name: true, parent: { select: { id: true, slug: true, name: true } } } },
  images: productImagesInclude,
  variants: allVariantsArgs,
} satisfies Prisma.ProductInclude;

/** A product row loaded with {@link supplierProductInclude}. */
export type SupplierProductRow = Prisma.ProductGetPayload<{ include: typeof supplierProductInclude }>;

/** One key/value spec line. */
export interface ProductSpecDTO {
  key: string;
  value: string;
}

/** Parses the specs JSON column defensively. */
export function parseSpecs(value: Prisma.JsonValue): ProductSpecDTO[] {
  if (!Array.isArray(value)) return [];
  const specs: ProductSpecDTO[] = [];
  for (const item of value) {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const key = (item as Record<string, unknown>).key;
      const val = (item as Record<string, unknown>).value;
      if (typeof key === 'string' && typeof val === 'string') specs.push({ key, value: val });
    }
  }
  return specs;
}

/** What still blocks a product from going live (admin store view). */
export interface ActivationDTO {
  /** True when POST /status { status: "ACTIVE" } would succeed right now. */
  canRequestActive: boolean;
  /** The status an ACTIVE request results in (ACTIVE for the house store; PENDING_REVIEW is legacy). */
  resultingStatus: 'ACTIVE' | 'PENDING_REVIEW' | null;
  /** Human-readable blockers, e.g. "Add at least one photo." */
  problems: string[];
}

/** A store product as staff see it (GET /api/v1/admin/store/products/:id). */
export interface SupplierProductDTO {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  specs: ProductSpecDTO[];
  category: CatalogRefDTO;
  /** `parent` = its level-2 section when this is a level-3 sub-section (null otherwise). */
  subcategory: (CatalogRefDTO & { parent: CatalogRefDTO | null }) | null;
  unit: UnitDTO;
  /** Colours customers choose from ([] = none). Names from the shared palette (GET /catalog/colors). */
  colorOptions: ProductColorDTO[];
  /** With sizes: the lowest active size price (kept in sync by the server). Indicative for quote-only items. */
  price: number;
  compareAtPrice: number | null;
  discountPercent: number | null;
  /** "Price on quotation" item (never added to the cart). */
  quoteOnly: boolean;
  /** "Price on quotation" for quote-only items, else null. */
  priceLabel: string | null;
  /** Sold in sizes (at least one active variant). */
  hasVariants: boolean;
  /** Every size incl. deactivated ones (active first, display order). Stock is per size when tracked. */
  variants: SupplierVariantDTO[];
  minOrderQty: number;
  stepQty: number;
  maxOrderQty: number | null;
  quantity: QuantityRulesDTO;
  stockQuantity: number;
  trackInventory: boolean;
  stockStatus: StockStatus;
  status: ProductStatus;
  rejectionReason: string | null;
  deliveryChargeType: DeliveryChargeType;
  deliveryCharge: number;
  deliveryChargeLabel: string;
  leadTimeDays: number;
  images: ProductImageDTO[];
  ratingAvg: number;
  ratingCount: number;
  soldCount: number;
  isFeatured: boolean;
  featuredUntil: string | null;
  isDemo: boolean;
  activation: ActivationDTO;
  /** Customer-facing route (only visible to customers while ACTIVE). */
  route: string;
  createdAt: string;
  updatedAt: string;
}

export function toSupplierProductDTO(product: SupplierProductRow, activation: ActivationDTO): SupplierProductDTO {
  const rules = quantityRulesOf(product, product.unit);
  return {
    id: product.id,
    name: product.name,
    slug: product.slug,
    description: product.description,
    specs: parseSpecs(product.specs),
    category: { id: product.category.id, slug: product.category.slug, name: product.category.name },
    subcategory: product.subcategory
      ? {
          id: product.subcategory.id,
          slug: product.subcategory.slug,
          name: product.subcategory.name,
          parent: product.subcategory.parent ? { id: product.subcategory.parent.id, slug: product.subcategory.parent.slug, name: product.subcategory.parent.name } : null,
        }
      : null,
    unit: toUnitDTO(product.unit),
    colorOptions: parseColorOptions(product.colorOptions),
    price: product.price,
    compareAtPrice: product.compareAtPrice,
    discountPercent: discountPercentOf(product.price, product.compareAtPrice),
    quoteOnly: product.quoteOnly,
    priceLabel: priceLabelOf(product),
    hasVariants: product.variants.some((variant) => variant.active),
    variants: product.variants.map((variant) => toSupplierVariantDTO(variant, product)),
    minOrderQty: product.minOrderQty,
    stepQty: product.stepQty,
    maxOrderQty: product.maxOrderQty,
    quantity: toQuantityRulesDTO(rules, maxPurchasableQuantity(product, rules)),
    stockQuantity: product.stockQuantity,
    trackInventory: product.trackInventory,
    stockStatus: stockStatusOf(product),
    status: product.status,
    rejectionReason: product.rejectionReason,
    deliveryChargeType: product.deliveryChargeType,
    deliveryCharge: product.deliveryCharge,
    deliveryChargeLabel: deliveryChargeLabel(product.deliveryChargeType, product.deliveryCharge, product.unit.shortLabel),
    leadTimeDays: product.leadTimeDays,
    images: product.images.map(toProductImageDTO),
    ratingAvg: product.ratingAvg,
    ratingCount: product.ratingCount,
    soldCount: product.soldCount,
    isFeatured: product.isFeatured,
    featuredUntil: product.featuredUntil?.toISOString() ?? null,
    isDemo: product.isDemo,
    activation,
    route: `/product/${product.id}`,
    createdAt: product.createdAt.toISOString(),
    updatedAt: product.updatedAt.toISOString(),
  };
}

/** Inventory movement (stock history). */
export interface InventoryMovementDTO {
  id: string;
  productId: string;
  /** The size whose stock moved (null = product-level stock). */
  variantId: string | null;
  delta: number;
  balanceAfter: number | null;
  reason: InventoryReason;
  note: string | null;
  refType: string | null;
  refId: string | null;
  createdAt: string;
}

export function toInventoryMovementDTO(movement: {
  id: string;
  productId: string;
  variantId?: string | null;
  delta: number;
  balanceAfter: number | null;
  reason: InventoryReason;
  note: string | null;
  refType: string | null;
  refId: string | null;
  createdAt: Date;
}): InventoryMovementDTO {
  return {
    id: movement.id,
    productId: movement.productId,
    variantId: movement.variantId ?? null,
    delta: movement.delta,
    balanceAfter: movement.balanceAfter,
    reason: movement.reason,
    note: movement.note,
    refType: movement.refType,
    refId: movement.refId,
    createdAt: movement.createdAt.toISOString(),
  };
}

// ---------------------------------------------------------------------------------------------------
// Own store
// ---------------------------------------------------------------------------------------------------

/** Prisma include for the supplier's own store. */
export const supplierStoreInclude = {
  city: { select: { id: true, name: true, slug: true, status: true } },
  logoMedia: true,
  bannerMedia: true,
  _count: { select: { deliveryAreas: true } },
} satisfies Prisma.SupplierProfileInclude;

/** A supplier profile loaded with {@link supplierStoreInclude}. */
export type SupplierStoreRow = Prisma.SupplierProfileGetPayload<{ include: typeof supplierStoreInclude }>;

/** Masked payout details. */
export interface PayoutDTO {
  configured: boolean;
  accountTitle: string | null;
  bankName: string | null;
  /** e.g. "PK36 **** **** **** 6702" - the full IBAN is never returned. */
  ibanMasked: string | null;
  /** 4-letter bank code taken from the IBAN (e.g. "SCBL"). */
  bankCode: string | null;
}

/** Decrypts the stored payout IBAN (null when missing or unreadable). Finance/admin use only. */
export function decryptPayoutIban(stored: string | null): string | null {
  if (!stored) return null;
  if (!isEncryptedField(stored)) return stored;
  try {
    return decryptField(stored, PAYOUT_IBAN_CONTEXT);
  } catch (error) {
    logger.error({ err: error }, 'Stored payout IBAN could not be decrypted');
    return null;
  }
}

export function toPayoutDTO(profile: { payoutAccountTitle: string | null; payoutBankName: string | null; payoutIban: string | null }): PayoutDTO {
  const iban = decryptPayoutIban(profile.payoutIban);
  return {
    configured: Boolean(profile.payoutAccountTitle && profile.payoutBankName && profile.payoutIban),
    accountTitle: profile.payoutAccountTitle,
    bankName: profile.payoutBankName,
    ibanMasked: iban ? maskIban(iban) : profile.payoutIban ? '****' : null,
    bankCode: iban ? iban.slice(4, 8) : null,
  };
}

/** Product counts by status. */
export type ProductCountsDTO = Record<'total' | 'draft' | 'pendingReview' | 'active' | 'inactive' | 'rejected' | 'archived', number>;

/** The supplier's own store (GET /api/v1/supplier/me). */
export interface SupplierStoreDTO {
  id: string;
  businessName: string;
  slug: string;
  description: string | null;
  logo: MediaDTO | null;
  banner: MediaDTO | null;
  cityId: string;
  city: { id: string; name: string; slug: string } | null;
  addressLine: string | null;
  /** E.164 */
  businessPhone: string | null;
  categoryIds: string[];
  categories: CatalogRefDTO[];
  verificationStatus: VerificationStatus;
  verifiedAt: string | null;
  ratingAvg: number;
  ratingCount: number;
  featuredUntil: string | null;
  isDemo: boolean;
  payout: PayoutDTO;
  deliveryAreaCount: number;
  productCounts: ProductCountsDTO;
  /** Public storefront route in the app. */
  route: string;
  createdAt: string;
  updatedAt: string;
}

export function toSupplierStoreDTO(profile: SupplierStoreRow, extras: { categories: CatalogRefDTO[]; productCounts: ProductCountsDTO }): SupplierStoreDTO {
  return {
    id: profile.id,
    businessName: profile.businessName,
    slug: profile.slug,
    description: profile.description,
    logo: profile.logoMedia ? toMediaDTO(profile.logoMedia) : null,
    banner: profile.bannerMedia ? toMediaDTO(profile.bannerMedia) : null,
    cityId: profile.cityId,
    city: profile.city ? { id: profile.city.id, name: profile.city.name, slug: profile.city.slug } : null,
    addressLine: profile.addressLine,
    businessPhone: profile.businessPhone,
    categoryIds: profile.categoryIds,
    categories: extras.categories,
    verificationStatus: profile.verificationStatus,
    verifiedAt: profile.verifiedAt?.toISOString() ?? null,
    ratingAvg: profile.ratingAvg,
    ratingCount: profile.ratingCount,
    featuredUntil: profile.featuredUntil?.toISOString() ?? null,
    isDemo: profile.isDemo,
    payout: toPayoutDTO(profile),
    deliveryAreaCount: profile._count.deliveryAreas,
    productCounts: extras.productCounts,
    route: `/store/${profile.id}`,
    createdAt: profile.createdAt.toISOString(),
    updatedAt: profile.updatedAt.toISOString(),
  };
}

/** Delivery area (supplier management). */
export interface DeliveryAreaDTO {
  id: string;
  cityId: string;
  cityName: string;
  /** null = the whole city */
  areaId: string | null;
  areaName: string | null;
  deliveryFee: number;
  minOrderAmount: number | null;
  etaDays: number;
}

export function toDeliveryAreaDTO(row: {
  id: string;
  cityId: string;
  areaId: string | null;
  deliveryFee: number;
  minOrderAmount: number | null;
  etaDays: number;
  city: { name: string };
  area: { name: string } | null;
}): DeliveryAreaDTO {
  return {
    id: row.id,
    cityId: row.cityId,
    cityName: row.city.name,
    areaId: row.areaId,
    areaName: row.area?.name ?? null,
    deliveryFee: row.deliveryFee,
    minOrderAmount: row.minOrderAmount,
    etaDays: row.etaDays,
  };
}

// ---------------------------------------------------------------------------------------------------
// Verification
// ---------------------------------------------------------------------------------------------------

/** Masks a stored (encrypted) CNIC. */
export function maskStoredCnic(stored: string): string {
  if (!isEncryptedField(stored)) return maskCnic(stored) ?? '*****-*******-*';
  try {
    return maskCnic(decryptField(stored, CNIC_CONTEXT)) ?? '*****-*******-*';
  } catch (error) {
    logger.error({ err: error }, 'Stored CNIC could not be decrypted');
    return '*****-*******-*';
  }
}

/** A verification submission (CNIC masked; documents as short-lived signed URLs). */
export interface VerificationSubmissionDTO {
  id: string;
  status: VerificationStatus;
  /** e.g. "*****-***4567-1" */
  cnicNumberMasked: string;
  businessRegistrationNo: string | null;
  ntn: string | null;
  notes: string | null;
  documents: Array<{ id: string; type: VerificationDocType; media: MediaDTO }>;
  rejectionReason: string | null;
  reviewedAt: string | null;
  createdAt: string;
}

export function toVerificationSubmissionDTO(submission: {
  id: string;
  status: VerificationStatus;
  cnicNumber: string;
  businessRegistrationNo: string | null;
  ntn: string | null;
  notes: string | null;
  rejectionReason: string | null;
  reviewedAt: Date | null;
  createdAt: Date;
  documents: Array<{ id: string; type: VerificationDocType; media: MediaAsset }>;
}): VerificationSubmissionDTO {
  return {
    id: submission.id,
    status: submission.status,
    cnicNumberMasked: maskStoredCnic(submission.cnicNumber),
    businessRegistrationNo: submission.businessRegistrationNo,
    ntn: submission.ntn,
    notes: submission.notes,
    documents: submission.documents.map((doc) => ({ id: doc.id, type: doc.type, media: toMediaDTO(doc.media) })),
    rejectionReason: submission.rejectionReason,
    reviewedAt: submission.reviewedAt?.toISOString() ?? null,
    createdAt: submission.createdAt.toISOString(),
  };
}
