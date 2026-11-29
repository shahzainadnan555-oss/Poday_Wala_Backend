/**
 * Catalog routes - OWNER: CATALOG. Public, read-only (documented in docs/api/catalog.md).
 *
 * Default export → prefix /api/v1/catalog:
 *   GET /categories?cityId=&areaId=&compact=          categories with subcategories & live counts
 *   GET /categories/:slug?cityId=&areaId=             category page (slug or id)
 *   GET /subcategories?categoryId=&parentId=&topLevel=&kind=   subcategories (flat)
 *   GET /services?categoryId=&subcategoryId=&q=       standard services
 *   GET /services/:id?cityId=&areaId=                 service with its indicative price (id or slug)
 *   GET /units                                        units of measure
 *   GET /colors                                       colour palette for product colour options
 *   GET /products?q=&categoryId=&...&sort=            purchasable products (ProductCard)
 * (Single-vendor: the professionals and suppliers directories were removed.)
 * homeRoutes → prefix /api/v1/home:   GET /?cityId=   home feed (optionalAuth)
 * searchRoutes → prefix /api/v1/search: GET /?q=&cityId=&limit=   grouped search
 */
import type { FastifyPluginAsync, FastifyReply } from 'fastify';

import { optionalAuth } from '../../lib/auth/guards';
import { badRequest } from '../../lib/errors';
import { parseParams, parseQuery } from '../../lib/http';
import { idOrSlugParamsSchema } from '../locations/schemas';
import { resolveLocationFilter } from '../locations/service';
import { COLOR_PALETTE, MAX_COLOR_OPTIONS } from '../suppliers/colors';
import { getCategoryDetail, getServiceDetail, listCategories, listServices, listSubcategories, listUnits } from './categories';
import { getHomeFeed } from './home';
import { listProducts } from './products';
import {
  categoriesQuerySchema,
  homeQuerySchema,
  locationQuerySchema,
  productsQuerySchema,
  searchQuerySchema,
  servicesQuerySchema,
  subcategoriesQuerySchema,
  unitsQuerySchema,
} from './schemas';
import { searchCatalog } from './search';
import { MIN_SEARCH_LENGTH, parseSearchText } from './search-text';

/** Reference data changes rarely - allow brief client/proxy caching. */
function cacheReference(reply: FastifyReply): void {
  void reply.header('cache-control', 'public, max-age=300');
}

const catalogRoutes: FastifyPluginAsync = async (app) => {
  app.get('/categories', async (req) => {
    const query = parseQuery(categoriesQuerySchema, req);
    const location = await resolveLocationFilter(query.cityId, query.areaId);
    return listCategories({ location, compact: query.compact ?? false, page: query.page, pageSize: query.pageSize });
  });

  app.get('/categories/:id', async (req) => {
    const { id } = parseParams(idOrSlugParamsSchema, req);
    const query = parseQuery(locationQuerySchema, req);
    const location = await resolveLocationFilter(query.cityId, query.areaId);
    return getCategoryDetail(id, location);
  });

  app.get('/subcategories', async (req) => {
    const query = parseQuery(subcategoriesQuerySchema, req);
    const location = await resolveLocationFilter(query.cityId, query.areaId);
    return listSubcategories({
      categoryId: query.categoryId,
      parentId: query.parentId,
      topLevel: query.topLevel,
      kind: query.kind,
      location,
      page: query.page,
      pageSize: query.pageSize,
    });
  });

  app.get('/services', async (req) => {
    const query = parseQuery(servicesQuerySchema, req);
    const location = await resolveLocationFilter(query.cityId, query.areaId);
    return listServices({
      categoryId: query.categoryId,
      subcategoryId: query.subcategoryId,
      search: parseSearchText(query.q),
      location,
      page: query.page,
      pageSize: query.pageSize,
    });
  });

  app.get('/services/:id', async (req) => {
    const { id } = parseParams(idOrSlugParamsSchema, req);
    const query = parseQuery(locationQuerySchema, req);
    const location = await resolveLocationFilter(query.cityId, query.areaId);
    return getServiceDetail(id, location);
  });

  app.get('/colors', async (_req, reply) => {
    cacheReference(reply);
    return { items: COLOR_PALETTE, maxPerProduct: MAX_COLOR_OPTIONS };
  });

  app.get('/units', async (req, reply) => {
    const query = parseQuery(unitsQuerySchema, req);
    cacheReference(reply);
    return listUnits(query);
  });

  app.get('/products', async (req) => {
    const query = parseQuery(productsQuerySchema, req);
    const location = await resolveLocationFilter(query.cityId, query.areaId);
    return listProducts({
      search: parseSearchText(query.q),
      categoryId: query.categoryId,
      subcategoryId: query.subcategoryId,
      location,
      minPrice: query.minPrice,
      maxPrice: query.maxPrice,
      inStock: query.inStock,
      sort: query.sort,
      page: query.page,
      pageSize: query.pageSize,
    });
  });
};

export default catalogRoutes;

/** Routes under /api/v1/home. */
export const homeRoutes: FastifyPluginAsync = async (app) => {
  app.get('/', { preHandler: optionalAuth }, async (req) => {
    const query = parseQuery(homeQuerySchema, req);
    return getHomeFeed({ cityId: query.cityId, userId: req.user?.id ?? null });
  });
};

/** Routes under /api/v1/search. */
export const searchRoutes: FastifyPluginAsync = async (app) => {
  app.get('/', { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } }, async (req) => {
    const query = parseQuery(searchQuerySchema, req);
    const search = parseSearchText(query.q);
    if (!search) {
      const message = `Type at least ${MIN_SEARCH_LENGTH} letters or numbers.`;
      throw badRequest(message, { fields: { q: message } });
    }
    const location = await resolveLocationFilter(query.cityId, query.areaId);
    return searchCatalog(search, location, query.limit);
  });
};
