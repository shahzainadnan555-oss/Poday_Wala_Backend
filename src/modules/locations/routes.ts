/**
 * Locations routes - OWNER: CATALOG. Prefix /api/v1/locations. Public (no auth): reference data only.
 *
 *   GET /provinces                      → Paginated<ProvinceDTO>
 *   GET /cities?status=&provinceId=&q=  → Paginated<CityDTO>   (default status ACTIVE,COMING_SOON; ACTIVE first)
 *   GET /cities/:id                     → CityDTO              (id or slug)
 *   GET /cities/:id/areas?q=            → Paginated<AreaDTO>   (active areas; id or slug)
 *   POST /resolve { lat, lng, hints? }  → ResolvedAddressDTO   ("Use my location" autofill, ./geocode.ts)
 *
 * Reference lists default to pageSize 100 (max 100). Documented in docs/api/catalog.md.
 */
import type { FastifyPluginAsync, FastifyReply } from 'fastify';

import { parseBody, parseParams, parseQuery } from '../../lib/http';
import { resolveAddress } from './geocode';
import { areasQuerySchema, citiesQuerySchema, idOrSlugParamsSchema, provincesQuerySchema, resolveBodySchema } from './schemas';
import { getCity, listAreas, listCities, listProvinces } from './service';

/** Reference data changes rarely (admin edits) - let clients and proxies cache it briefly. */
function cacheReference(reply: FastifyReply): void {
  void reply.header('cache-control', 'public, max-age=300');
}

const locationsRoutes: FastifyPluginAsync = async (app) => {
  app.get('/provinces', async (req, reply) => {
    const query = parseQuery(provincesQuerySchema, req);
    cacheReference(reply);
    return listProvinces(query);
  });

  app.get('/cities', async (req, reply) => {
    const query = parseQuery(citiesQuerySchema, req);
    cacheReference(reply);
    return listCities(query);
  });

  app.get('/cities/:id', async (req, reply) => {
    const { id } = parseParams(idOrSlugParamsSchema, req);
    cacheReference(reply);
    return getCity(id);
  });

  app.get('/cities/:id/areas', async (req, reply) => {
    const { id } = parseParams(idOrSlugParamsSchema, req);
    const query = parseQuery(areasQuerySchema, req);
    cacheReference(reply);
    return listAreas(id, query);
  });

  // Address autofill from a GPS point (rate-limited: it may call OpenStreetMap, which allows 1 request / second).
  app.post('/resolve', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req) => {
    const body = parseBody(resolveBodySchema, req);
    return resolveAddress(body.lat, body.lng, body.hints ?? null);
  });
};

export default locationsRoutes;
