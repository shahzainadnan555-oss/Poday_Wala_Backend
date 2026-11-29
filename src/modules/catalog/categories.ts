/**
 * Categories, subcategories, standard services and units - OWNER: CATALOG (admin edits: ADMIN).
 * Counts are live and honest: purchasable products and active services, optionally narrowed to a city.
 * Services carry an indicative Poday Wala price from the rate cards (./service-prices.ts).
 */
import { prisma, type CatalogKind, type MediaVisibility, type Prisma } from '../../lib/db';
import { notFound } from '../../lib/errors';
import { paginated, pageArgs, type Paginated } from '../../lib/http';
import { isUuid } from '../locations/schemas';
import type { LocationFilter } from '../locations/service';
import {
  publicMediaUrl,
  serviceInclude,
  toServiceDTO,
  type ServiceRow,
  toSubcategoryDTO,
  toUnitDTO,
  unitSelect,
  type CategoryDTO,
  type ProductCardDTO,
  type ServiceDTO,
  type SubcategoryDTO,
  type UnitDTO,
} from './dto';
import { listProducts } from './products';
import { purchasableProductWhere } from './purchasable';
import { matchScore, type SearchText } from './search-text';
import { servicePrices } from './service-prices';

// -----------------------------------------------------------------------------------------------------
// Counts
// -----------------------------------------------------------------------------------------------------

interface CatalogCounts {
  productsByCategory: Map<string, number>;
  /** Per subcategory INCLUDING its descendants (a section counts the products of its sub-sections). */
  productsBySubcategory: Map<string, number>;
  servicesByCategory: Map<string, number>;
  servicesBySubcategory: Map<string, number>;
  subcategoriesByCategory: Map<string, number>;
  /** Subcategory → public URL of its top product photo (own products only; sections fall back to a child's). */
  coverBySubcategory: Map<string, string>;
}

/** The main photo of the top product (featured, best-selling, best-rated, oldest) of every subcategory. */
async function subcategoryCovers(): Promise<Map<string, string>> {
  const rows = await prisma.$queryRaw<Array<{ subcategoryId: string; storageKey: string; visibility: MediaVisibility }>>`
    SELECT DISTINCT ON (p."subcategoryId") p."subcategoryId", m."storageKey", m.visibility
    FROM "Product" p
    JOIN "ProductImage" pi ON pi."productId" = p.id
    JOIN "MediaAsset" m ON m.id = pi."mediaId"
    WHERE p.status = 'ACTIVE' AND p."subcategoryId" IS NOT NULL AND m.visibility = 'PUBLIC'
    ORDER BY p."subcategoryId", p."isFeatured" DESC, p."soldCount" DESC, p."ratingAvg" DESC, p."createdAt" ASC, p.id ASC, pi."sortOrder" ASC`;
  const covers = new Map<string, string>();
  for (const row of rows) {
    const url = publicMediaUrl(row);
    if (url) covers.set(row.subcategoryId, url);
  }
  return covers;
}

async function catalogCounts(location: LocationFilter | null): Promise<CatalogCounts> {
  const productWhere = purchasableProductWhere({ location });
  const [productsByCategory, productsBySubcategory, servicesByCategory, servicesBySubcategory, subcategoriesByCategory, tree, coverBySubcategory] =
    await Promise.all([
      prisma.product.groupBy({ by: ['categoryId'], where: productWhere, _count: { _all: true } }),
      prisma.product.groupBy({ by: ['subcategoryId'], where: productWhere, _count: { _all: true } }),
      prisma.service.groupBy({ by: ['categoryId'], where: { active: true }, _count: { _all: true } }),
      prisma.service.groupBy({ by: ['subcategoryId'], where: { active: true }, _count: { _all: true } }),
      // Level-2 sections only (the entries of CategoryDTO.subcategories; sub-sections are their children).
      prisma.subcategory.groupBy({ by: ['categoryId'], where: { active: true, parentId: null }, _count: { _all: true } }),
      prisma.subcategory.findMany({ where: { parentId: { not: null } }, select: { id: true, parentId: true } }),
      subcategoryCovers(),
    ]);
  const parentOf = new Map(tree.map((row) => [row.id, row.parentId]));
  return {
    productsByCategory: countMap(productsByCategory, (row) => row.categoryId),
    productsBySubcategory: rollUp(countMap(productsBySubcategory, (row) => row.subcategoryId), parentOf),
    servicesByCategory: countMap(servicesByCategory, (row) => row.categoryId),
    servicesBySubcategory: rollUp(countMap(servicesBySubcategory, (row) => row.subcategoryId), parentOf),
    subcategoriesByCategory: countMap(subcategoriesByCategory, (row) => row.categoryId),
    coverBySubcategory,
  };
}

/** groupBy rows → Map(key → count); rows with a null key are skipped. */
function countMap<Row extends { _count: { _all: number } }>(rows: readonly Row[], key: (row: Row) => string | null): Map<string, number> {
  const map = new Map<string, number>();
  for (const row of rows) {
    const id = key(row);
    if (id) map.set(id, row._count._all);
  }
  return map;
}

/** Adds every subcategory's own count to all of its ancestors (sections count their sub-sections). */
function rollUp(own: Map<string, number>, parentOf: Map<string, string | null>): Map<string, number> {
  const total = new Map(own);
  for (const [id, count] of own) {
    const seen = new Set<string>([id]);
    let parent = parentOf.get(id) ?? null;
    while (parent && !seen.has(parent)) {
      seen.add(parent);
      total.set(parent, (total.get(parent) ?? 0) + count);
      parent = parentOf.get(parent) ?? null;
    }
  }
  return total;
}

/** Services → DTOs with their indicative price for the location's city. */
export async function toServiceDTOs(rows: readonly ServiceRow[], location: LocationFilter | null): Promise<ServiceDTO[]> {
  const prices = await servicePrices(
    rows.map((row) => row.id),
    location?.cityId ?? null,
  );
  return rows.map((row) => toServiceDTO(row, prices.get(row.id) ?? null));
}

// -----------------------------------------------------------------------------------------------------
// Categories
// -----------------------------------------------------------------------------------------------------

const categoryWithSubcategories = {
  subcategories: { where: { active: true }, orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }] },
} satisfies Prisma.CategoryInclude;
type CategoryRow = Prisma.CategoryGetPayload<{ include: typeof categoryWithSubcategories }>;

type SubcategoryRow = CategoryRow['subcategories'][number];

/**
 * Active subcategories as a tree: level-2 sections (parentId null - or whose parent is not active) in display
 * order, each with its active level-3 `children`.
 */
function subcategoryTree(rows: readonly SubcategoryRow[], categoryImageKey: string | null, counts: CatalogCounts): SubcategoryDTO[] {
  const activeIds = new Set(rows.map((row) => row.id));
  const countsOf = (row: SubcategoryRow) => ({
    products: counts.productsBySubcategory.get(row.id) ?? 0,
    services: counts.servicesBySubcategory.get(row.id) ?? 0,
  });
  const childrenOf = new Map<string, SubcategoryRow[]>();
  for (const row of rows) {
    if (row.parentId && activeIds.has(row.parentId)) {
      const list = childrenOf.get(row.parentId) ?? [];
      list.push(row);
      childrenOf.set(row.parentId, list);
    }
  }
  return rows
    .filter((row) => !row.parentId || !activeIds.has(row.parentId))
    .map((row) => {
      const children = (childrenOf.get(row.id) ?? []).map((child) =>
        toSubcategoryDTO(child, categoryImageKey, countsOf(child), [], counts.coverBySubcategory.get(child.id) ?? null),
      );
      const cover = counts.coverBySubcategory.get(row.id) ?? children.find((child) => child.coverImageUrl)?.coverImageUrl ?? null;
      return toSubcategoryDTO(row, categoryImageKey, countsOf(row), children, cover);
    });
}

function toCategoryDTO(category: CategoryRow, counts: CatalogCounts, withSubcategories: boolean): CategoryDTO {
  const dto: CategoryDTO = {
    id: category.id,
    slug: category.slug,
    name: category.name,
    shortName: category.shortName,
    icon: category.icon,
    imageKey: category.imageKey,
    description: category.description,
    sortOrder: category.sortOrder,
    counts: {
      subcategories: counts.subcategoriesByCategory.get(category.id) ?? 0,
      services: counts.servicesByCategory.get(category.id) ?? 0,
      products: counts.productsByCategory.get(category.id) ?? 0,
    },
  };
  if (withSubcategories) dto.subcategories = subcategoryTree(category.subcategories, category.imageKey, counts);
  return dto;
}

/** Active categories (the 8 main categories) with live counts; subcategories included unless `compact`. */
export async function listCategories(
  options: { location: LocationFilter | null; compact?: boolean; page?: number; pageSize?: number },
): Promise<Paginated<CategoryDTO>> {
  const query = { page: options.page ?? 1, pageSize: options.pageSize ?? 100 };
  const where: Prisma.CategoryWhereInput = { active: true };
  const [rows, total, counts] = await Promise.all([
    prisma.category.findMany({ where, include: categoryWithSubcategories, orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }], ...pageArgs(query) }),
    prisma.category.count({ where }),
    catalogCounts(options.location),
  ]);
  return paginated(
    rows.map((row) => toCategoryDTO(row, counts, !options.compact)),
    total,
    query,
  );
}

export interface CategoryDetailDTO {
  category: CategoryDTO;
  /** Active standard services of the category (with the indicative price for the city). */
  services: ServiceDTO[];
  /** Featured, then popular purchasable products. Max 10. */
  featuredProducts: ProductCardDTO[];
}

/** Category page: category + subcategories, services and featured products. */
export async function getCategoryDetail(idOrSlug: string, location: LocationFilter | null): Promise<CategoryDetailDTO> {
  const category = await prisma.category.findFirst({
    where: { ...(isUuid(idOrSlug) ? { id: idOrSlug } : { slug: idOrSlug.toLowerCase() }), active: true },
    include: categoryWithSubcategories,
  });
  if (!category) throw notFound('We could not find this category.');

  const [counts, services, featuredProducts] = await Promise.all([
    catalogCounts(location),
    prisma.service.findMany({ where: { categoryId: category.id, active: true }, include: serviceInclude, orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }] }),
    listProducts({ search: null, categoryId: category.id, location, sort: 'relevance', page: 1, pageSize: 10 }),
  ]);
  return {
    category: toCategoryDTO(category, counts, true),
    // Services with a photo first (stable: display order kept within each group).
    services: await toServiceDTOs([...services].sort((a, b) => Number(!a.imageMediaId) - Number(!b.imageMediaId)), location),
    featuredProducts: featuredProducts.items,
  };
}

// -----------------------------------------------------------------------------------------------------
// Subcategories
// -----------------------------------------------------------------------------------------------------

/**
 * Active subcategories (flat list, both levels; `children` is always [] here - use `parentId`, or the
 * categories endpoint for the tree). `kind` PRODUCT → PRODUCT + BOTH (can hold products), SERVICE →
 * SERVICE + BOTH, BOTH → only BOTH. `parentId` → only the sub-sections of that section; `topLevel` →
 * only level-2 sections.
 */
export async function listSubcategories(query: {
  categoryId?: string;
  parentId?: string;
  topLevel?: boolean;
  kind?: CatalogKind;
  location: LocationFilter | null;
  page: number;
  pageSize: number;
}): Promise<Paginated<SubcategoryDTO>> {
  const kinds: CatalogKind[] | undefined =
    query.kind === 'PRODUCT' ? ['PRODUCT', 'BOTH'] : query.kind === 'SERVICE' ? ['SERVICE', 'BOTH'] : query.kind === 'BOTH' ? ['BOTH'] : undefined;
  const where: Prisma.SubcategoryWhereInput = {
    active: true,
    category: { active: true },
    ...(query.categoryId ? { categoryId: query.categoryId } : {}),
    ...(query.parentId ? { parentId: query.parentId } : query.topLevel ? { parentId: null } : {}),
    ...(kinds ? { kind: { in: kinds } } : {}),
  };
  const [rows, total, counts] = await Promise.all([
    prisma.subcategory.findMany({
      where,
      include: { category: { select: { imageKey: true, sortOrder: true } } },
      orderBy: [{ category: { sortOrder: 'asc' } }, { sortOrder: 'asc' }, { name: 'asc' }],
      ...pageArgs(query),
    }),
    prisma.subcategory.count({ where }),
    catalogCounts(query.location),
  ]);
  return paginated(
    rows.map((row) =>
      toSubcategoryDTO(row, row.category.imageKey, {
        products: counts.productsBySubcategory.get(row.id) ?? 0,
        services: counts.servicesBySubcategory.get(row.id) ?? 0,
      }),
    ),
    total,
    query,
  );
}

// -----------------------------------------------------------------------------------------------------
// Services
// -----------------------------------------------------------------------------------------------------

function serviceTextWhere(search: SearchText | null): Prisma.ServiceWhereInput[] {
  return (search?.tokens ?? []).map((token) => {
    const contains = { contains: token, mode: 'insensitive' } as const;
    return {
      OR: [
        { name: contains },
        { description: contains },
        { subcategory: { name: contains } },
        { category: { OR: [{ name: contains }, { shortName: contains }] } },
      ],
    };
  });
}

/** Active standard services (ranked by match when searching, else by catalogue order). */
export async function listServices(query: {
  categoryId?: string;
  subcategoryId?: string;
  search: SearchText | null;
  location: LocationFilter | null;
  page: number;
  pageSize: number;
}): Promise<Paginated<ServiceDTO>> {
  const where: Prisma.ServiceWhereInput = {
    AND: [
      { active: true, category: { active: true } },
      ...(query.categoryId ? [{ categoryId: query.categoryId }] : []),
      // A section includes the services of its sub-sections.
      ...(query.subcategoryId ? [{ OR: [{ subcategoryId: query.subcategoryId }, { subcategory: { parentId: query.subcategoryId } }] }] : []),
      ...serviceTextWhere(query.search),
    ],
  };
  let rows: ServiceRow[];
  let total: number;
  if (query.search) {
    // Services are a small reference table: rank all matches in memory.
    const search = query.search;
    const all = await prisma.service.findMany({ where, include: serviceInclude });
    const ranked = all
      .map((service) => ({
        service,
        score: matchScore(search, service.name, [service.description, service.subcategory?.name, service.category.name, service.category.shortName]),
      }))
      .filter((entry) => entry.score > 0)
      .sort(
        (a, b) =>
          b.score - a.score ||
          a.service.name.length - b.service.name.length ||
          a.service.category.sortOrder - b.service.category.sortOrder ||
          a.service.sortOrder - b.service.sortOrder,
      );
    total = ranked.length;
    const { skip, take } = pageArgs(query);
    rows = ranked.slice(skip, skip + take).map((entry) => entry.service);
  } else {
    [rows, total] = await Promise.all([
      prisma.service.findMany({
        where,
        include: serviceInclude,
        orderBy: [{ category: { sortOrder: 'asc' } }, { sortOrder: 'asc' }, { name: 'asc' }],
        ...pageArgs(query),
      }),
      prisma.service.count({ where }),
    ]);
  }
  return paginated(await toServiceDTOs(rows, query.location), total, query);
}

export interface ServiceDetailDTO {
  /** The service with its indicative price for the city (null price = "Price on quotation"). */
  service: ServiceDTO;
}

/** A standard service (by id or slug) with its indicative Poday Wala price. */
export async function getServiceDetail(idOrSlug: string, location: LocationFilter | null): Promise<ServiceDetailDTO> {
  const service = await prisma.service.findFirst({
    where: { ...(isUuid(idOrSlug) ? { id: idOrSlug } : { slug: idOrSlug.toLowerCase() }), active: true, category: { active: true } },
    include: serviceInclude,
  });
  if (!service) throw notFound('We could not find this service.');
  const [dto] = await toServiceDTOs([service], location);
  return { service: dto ?? toServiceDTO(service, null) };
}

// -----------------------------------------------------------------------------------------------------
// Units
// -----------------------------------------------------------------------------------------------------

/** Active units of measure. */
export async function listUnits(query: { page: number; pageSize: number }): Promise<Paginated<UnitDTO>> {
  const where: Prisma.UnitWhereInput = { active: true };
  const [rows, total] = await Promise.all([
    prisma.unit.findMany({ where, select: unitSelect, orderBy: [{ sortOrder: 'asc' }, { label: 'asc' }], ...pageArgs(query) }),
    prisma.unit.count({ where }),
  ]);
  return paginated(rows.map(toUnitDTO), total, query);
}
