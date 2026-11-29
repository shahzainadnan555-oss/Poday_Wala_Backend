/**
 * Grouped search - OWNER: CATALOG. GET /api/v1/search?q=&cityId=&areaId=&limit=
 *
 * Case-insensitive substring matching (every word must match), ranked by where the words match
 * (name > subcategory > category > description). Services and products reuse the list services, so the
 * same visibility rules (purchasable, delivery city) and indicative service prices apply. Single-vendor:
 * the groups are exactly categories, services and products (no professionals / suppliers). PostgreSQL pg_trgm can replace ILIKE later without changing
 * the response shape.
 */
import { prisma } from '../../lib/db';
import type { LocationFilter } from '../locations/service';
import { listServices } from './categories';
import {
  categoryRefSelect,
  subcategoryRefSelect,
  toCategoryRef,
  toSubcategoryRef,
  type CategoryRefDTO,
  type ProductCardDTO,
  type ServiceDTO,
  type SubcategoryRefDTO,
} from './dto';
import { listProducts } from './products';
import { matchScore, type SearchText } from './search-text';

export interface SearchGroup<T> {
  items: T[];
  /** All matches (items holds at most `limit`). */
  total: number;
}

export interface CategorySearchHitDTO extends CategoryRefDTO {
  /** Subcategories whose name matches the query (may be empty when the category itself matched). */
  matchedSubcategories: SubcategoryRefDTO[];
}

export interface SearchResultDTO {
  query: string;
  categories: SearchGroup<CategorySearchHitDTO>;
  services: SearchGroup<ServiceDTO>;
  products: SearchGroup<ProductCardDTO>;
}

async function searchCategories(search: SearchText, limit: number): Promise<SearchGroup<CategorySearchHitDTO>> {
  const categories = await prisma.category.findMany({
    where: { active: true },
    select: { ...categoryRefSelect, description: true, sortOrder: true, subcategories: { where: { active: true }, select: subcategoryRefSelect, orderBy: { sortOrder: 'asc' } } },
    orderBy: { sortOrder: 'asc' },
  });
  const hits = categories
    .map((category) => {
      const matchedSubcategories = category.subcategories.filter((subcategory) => matchScore(search, subcategory.name) > 0);
      const ownScore = matchScore(search, category.name, [category.shortName, category.description]);
      const subScore = matchedSubcategories.reduce((best, subcategory) => Math.max(best, matchScore(search, subcategory.name)), 0);
      return { category, matchedSubcategories, score: Math.max(ownScore, subScore > 0 ? subScore - 5 : 0) };
    })
    .filter((hit) => hit.score > 0)
    .sort((a, b) => b.score - a.score || a.category.sortOrder - b.category.sortOrder);
  return {
    items: hits.slice(0, limit).map((hit) => ({
      ...toCategoryRef(hit.category),
      matchedSubcategories: hit.matchedSubcategories.slice(0, 5).map(toSubcategoryRef),
    })),
    total: hits.length,
  };
}

/** Runs the grouped search (each group capped at `limit`). */
export async function searchCatalog(search: SearchText, location: LocationFilter | null, limit: number): Promise<SearchResultDTO> {
  const page = { page: 1, pageSize: limit };
  const [categories, services, products] = await Promise.all([
    searchCategories(search, limit),
    listServices({ search, location, ...page }),
    listProducts({ search, location, sort: 'relevance', ...page }),
  ]);
  return {
    query: search.phrase,
    categories,
    services: { items: services.items, total: services.total },
    products: { items: products.items, total: products.total },
  };
}
