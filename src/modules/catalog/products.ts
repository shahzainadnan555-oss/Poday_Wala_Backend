/**
 * Poday Wala product listing (purchasable products only) - OWNER: CATALOG.
 * Product DETAIL, cart and checkout belong to COMMERCE.
 *
 * Filtering and ordering run in SQL (one statement for ids, one for the count) so relevance ranking,
 * the delivery-city rule and the stock rule (a comparison of two columns) stay in the database; rows
 * are then hydrated through Prisma for the DTO. Single-vendor: there are no paid (sponsored) placements;
 * featured products come first in the default order.
 */
import { prisma, Prisma } from '../../lib/db';
import { paginated, type Paginated } from '../../lib/http';
import type { LocationFilter } from '../locations/service';
import { productCardInclude, toProductCardDTO, type ProductCardDTO, type ProductCardRow } from './dto';
import { likeContains, likePrefix, type SearchText } from './search-text';

export const PRODUCT_SORTS = ['relevance', 'price_asc', 'price_desc', 'rating', 'newest', 'popular'] as const;
export type ProductSort = (typeof PRODUCT_SORTS)[number];

/** Input of {@link listProducts}. */
export interface ProductListParams {
  search: SearchText | null;
  categoryId?: string;
  /** A level-2 section includes its level-3 sub-sections. */
  subcategoryId?: string;
  /** Only products Poday Wala delivers to this city (and area). */
  location: LocationFilter | null;
  minPrice?: number;
  maxPrice?: number;
  /** Only products with ready stock for their minimum order quantity. */
  inStock?: boolean;
  sort: ProductSort;
  page: number;
  pageSize: number;
}

const PRODUCT_FROM = Prisma.sql`
  FROM "Product" p
  JOIN "SupplierProfile" sp ON sp.id = p."supplierId"
  JOIN "User" su ON su.id = sp."userId"
  JOIN "Category" c ON c.id = p."categoryId"
  LEFT JOIN "Subcategory" sc ON sc.id = p."subcategoryId"
  LEFT JOIN "Subcategory" psc ON psc.id = sc."parentId"`;

/** WHERE clause: purchasability rule (see ./purchasable.ts) + list filters. */
function productConditions(params: ProductListParams): Prisma.Sql {
  const conditions: Prisma.Sql[] = [
    Prisma.sql`p.status = 'ACTIVE'::"ProductStatus"`,
    Prisma.sql`c.active = true`,
    Prisma.sql`sp."verificationStatus" = 'APPROVED'::"VerificationStatus"`,
    Prisma.sql`su.status = 'ACTIVE'::"UserStatus"`,
    Prisma.sql`(p."trackInventory" = false OR p."stockQuantity" >= p."minOrderQty")`,
  ];
  if (params.inStock) conditions.push(Prisma.sql`p."stockQuantity" >= p."minOrderQty"`);
  if (params.categoryId) conditions.push(Prisma.sql`p."categoryId" = ${params.categoryId}::uuid`);
  if (params.subcategoryId) {
    // A section (level 2) includes the products of all its sub-sections (level 3, any depth).
    conditions.push(Prisma.sql`p."subcategoryId" IN (
      WITH RECURSIVE tree AS (
        SELECT s.id FROM "Subcategory" s WHERE s.id = ${params.subcategoryId}::uuid
        UNION
        SELECT c.id FROM "Subcategory" c JOIN tree ON c."parentId" = tree.id
      ) SELECT id FROM tree)`);
  }
  if (params.minPrice !== undefined) conditions.push(Prisma.sql`p.price >= ${params.minPrice}::int`);
  if (params.maxPrice !== undefined) conditions.push(Prisma.sql`p.price <= ${params.maxPrice}::int`);
  if (params.location) {
    const areaCondition = params.location.areaId
      ? Prisma.sql` AND (d."areaId" IS NULL OR d."areaId" = ${params.location.areaId}::uuid)`
      : Prisma.empty;
    conditions.push(
      Prisma.sql`EXISTS (SELECT 1 FROM "SupplierDeliveryArea" d WHERE d."supplierId" = p."supplierId" AND d."cityId" = ${params.location.cityId}::uuid${areaCondition})`,
    );
  }
  for (const token of params.search?.tokens ?? []) {
    const pattern = likeContains(token);
    conditions.push(
      Prisma.sql`(p.name ILIKE ${pattern} OR p.description ILIKE ${pattern} OR sc.name ILIKE ${pattern} OR psc.name ILIKE ${pattern} OR c.name ILIKE ${pattern} OR c."shortName" ILIKE ${pattern})`,
    );
  }
  return Prisma.join(conditions, ' AND ');
}

/**
 * Text relevance (additive): exact / prefix / phrase match on the name, then per word: in the name (+10),
 * as a whole word (+8) or a word start (+4) of the name, in the subcategory or its section (+6), in the category (+4),
 * in the description (+1).
 */
function rankExpression(search: SearchText): Prisma.Sql {
  const phrase = search.phrase;
  const parts: Prisma.Sql[] = [
    Prisma.sql`(CASE WHEN lower(p.name) = lower(${phrase}) THEN 100 WHEN p.name ILIKE ${likePrefix(phrase)} THEN 40 WHEN p.name ILIKE ${likeContains(phrase)} THEN 25 ELSE 0 END)`,
    ...search.tokens.map((token) => {
      const pattern = likeContains(token);
      const word = escapeRegex(token);
      return Prisma.sql`(
        (CASE WHEN p.name ILIKE ${pattern} THEN 10 ELSE 0 END)
        + (CASE WHEN p.name ~* ${`\\m${word}\\M`} THEN 8 WHEN p.name ~* ${`\\m${word}`} THEN 4 ELSE 0 END)
        + (CASE WHEN sc.name ILIKE ${pattern} OR psc.name ILIKE ${pattern} THEN 6 ELSE 0 END)
        + (CASE WHEN c.name ILIKE ${pattern} OR c."shortName" ILIKE ${pattern} THEN 4 ELSE 0 END)
        + (CASE WHEN p.description ILIKE ${pattern} THEN 1 ELSE 0 END))`;
    }),
  ];
  return Prisma.join(parts, ' + ');
}

/** Escapes regular-expression metacharacters (search input never contains backslashes). */
function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function productOrderBy(params: ProductListParams, now: Date): Prisma.Sql {
  switch (params.sort) {
    case 'price_asc':
      return Prisma.sql`p.price ASC, p.id ASC`;
    case 'price_desc':
      return Prisma.sql`p.price DESC, p.id ASC`;
    case 'rating':
      return Prisma.sql`p."ratingAvg" DESC, p."ratingCount" DESC, p."soldCount" DESC, p.id ASC`;
    case 'newest':
      return Prisma.sql`p."createdAt" DESC, p.id DESC`;
    case 'popular':
      return Prisma.sql`p."soldCount" DESC, p."ratingCount" DESC, p."ratingAvg" DESC, p.id ASC`;
    case 'relevance':
    default: {
      if (params.search) {
        return Prisma.sql`(${rankExpression(params.search)}) DESC, p."soldCount" DESC, p."ratingAvg" DESC, p."createdAt" DESC, p.id ASC`;
      }
      const featured = Prisma.sql`COALESCE(p."featuredUntil" > ${now}::timestamptz OR (p."isFeatured" AND p."featuredUntil" IS NULL), false)`;
      // Products with a photo come before those without (a list should not open on grey placeholders).
      const hasPhoto = Prisma.sql`EXISTS (SELECT 1 FROM "ProductImage" pi WHERE pi."productId" = p.id)`;
      return Prisma.sql`${featured} DESC, ${hasPhoto} DESC, p."soldCount" DESC, p."ratingAvg" DESC, p."ratingCount" DESC, p."createdAt" DESC, p.id ASC`;
    }
  }
}

async function countMatching(where: Prisma.Sql): Promise<number> {
  const rows = await prisma.$queryRaw<Array<{ total: number }>>`SELECT count(*)::int AS total ${PRODUCT_FROM} WHERE ${where}`;
  return Number(rows[0]?.total ?? 0);
}

async function matchingIds(where: Prisma.Sql, orderBy: Prisma.Sql, skip: number, take: number): Promise<string[]> {
  const rows = await prisma.$queryRaw<Array<{ id: string }>>`
    SELECT p.id ${PRODUCT_FROM} WHERE ${where} ORDER BY ${orderBy} LIMIT ${take}::int OFFSET ${skip}::int`;
  return rows.map((row) => row.id);
}

/** Loads product cards by id, preserving the order of `ids`. */
export async function loadProductCards(ids: readonly string[]): Promise<ProductCardRow[]> {
  if (ids.length === 0) return [];
  const rows = await prisma.product.findMany({ where: { id: { in: [...ids] } }, include: productCardInclude });
  const byId = new Map(rows.map((row) => [row.id, row]));
  return ids.map((id) => byId.get(id)).filter((row): row is ProductCardRow => row !== undefined);
}

/** Lists purchasable products as cards in the chosen sort (featured first for `relevance` without a search). */
export async function listProducts(params: ProductListParams): Promise<Paginated<ProductCardDTO>> {
  const now = new Date();
  const where = productConditions(params);
  const orderBy = productOrderBy(params, now);
  const skip = (params.page - 1) * params.pageSize;
  const [total, ids] = await Promise.all([countMatching(where), matchingIds(where, orderBy, skip, params.pageSize)]);
  const rows = await loadProductCards(ids);
  return paginated(
    rows.map((row) => toProductCardDTO(row, { now })),
    total,
    params,
  );
}
