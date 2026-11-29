/**
 * Catalog request schemas - OWNER: CATALOG. Every list is paginated (`page`, `pageSize`); unknown query
 * keys are stripped; optional parameters sent empty count as "not given"; invalid values → 400
 * VALIDATION_ERROR with field details.
 */
import { z } from 'zod';

import { CatalogKind } from '../../lib/db';
import { pageQuerySchema, zId } from '../../lib/http';
import { referencePageQuerySchema } from '../locations/schemas';
import { PRODUCT_SORTS } from './products';
import { optionalQuery, zOptionalQueryBoolean } from './query-helpers';
import { MIN_SEARCH_LENGTH } from './search-text';

/** Optional search text (2-100 characters; empty = no search). */
export const zSearchQuery = optionalQuery(
  z.string().trim().min(MIN_SEARCH_LENGTH, `Type at least ${MIN_SEARCH_LENGTH} characters.`).max(100).optional(),
);

const zOptionalId = optionalQuery(zId.optional());
const zPriceQuery = optionalQuery(z.coerce.number().int('Prices are whole rupees.').min(0).max(1_000_000_000).optional());

/** `cityId` (and optionally `areaId` inside it): delivery / service coverage filter. */
const locationFields = { cityId: zOptionalId, areaId: zOptionalId };

export const categoriesQuerySchema = referencePageQuerySchema.extend({
  ...locationFields,
  /** true → omit subcategories. */
  compact: zOptionalQueryBoolean,
});

export const locationQuerySchema = z.object(locationFields);

export const subcategoriesQuerySchema = referencePageQuerySchema.extend({
  categoryId: zOptionalId,
  /** Only the level-3 sub-sections of this level-2 section. */
  parentId: zOptionalId,
  /** true → only level-2 sections (parentId null). */
  topLevel: zOptionalQueryBoolean,
  kind: optionalQuery(z.enum(CatalogKind).optional()),
  ...locationFields,
});

export const servicesQuerySchema = pageQuerySchema.extend({
  categoryId: zOptionalId,
  subcategoryId: zOptionalId,
  q: zSearchQuery,
  ...locationFields,
});

export const unitsQuerySchema = referencePageQuerySchema;

export const productsQuerySchema = pageQuerySchema
  .extend({
    q: zSearchQuery,
    categoryId: zOptionalId,
    subcategoryId: zOptionalId,
    ...locationFields,
    minPrice: zPriceQuery,
    maxPrice: zPriceQuery,
    inStock: zOptionalQueryBoolean,
    sort: optionalQuery(z.enum(PRODUCT_SORTS).default('relevance')),
  })
  .refine((value) => value.minPrice === undefined || value.maxPrice === undefined || value.minPrice <= value.maxPrice, {
    message: 'Max price must be at least the min price.',
    path: ['maxPrice'],
  });

export const homeQuerySchema = z.object({ cityId: zOptionalId });

export const searchQuerySchema = z.object({
  q: z.string({ error: 'Type something to search.' }).trim().min(MIN_SEARCH_LENGTH, `Type at least ${MIN_SEARCH_LENGTH} characters.`).max(100),
  ...locationFields,
  /** Items per group (default 5, max 20). */
  limit: optionalQuery(z.coerce.number().int().min(1).max(20).default(5)),
});
