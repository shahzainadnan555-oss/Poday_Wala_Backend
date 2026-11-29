/**
 * Estimator routes - OWNER: ENGAGEMENT. Prefix /api/v1/estimator. Contract: docs/api/engagement.md.
 *
 *   GET    /calculators                    ?cityId=                       (public)  → CalculatorsDTO
 *   GET    /products                       ?calculator=&slot=&cityId=&areaId=&q=&sort=&page=&pageSize= (public)
 *   POST   /:calculator/estimate           { cityId, areaId?, productId?, inputs }   (public) → EstimateResultDTO
 *   POST   /saved                          { calculator, name?, cityId, areaId?, productId?, inputs } (auth) → 201 SavedEstimateDTO
 *   GET    /saved                          ?page=&pageSize=               (auth)    → page of SavedEstimateSummaryDTO
 *   GET    /saved/:id                      (auth, owner)                            → SavedEstimateDTO
 *   DELETE /saved/:id                      (auth, owner)                            → 204
 *   POST   /saved/:id/request-quote        (CUSTOMER, owner)                        → RequestQuoteDTO (201 when created)
 *
 * Public routes use optionalAuth (an invalid token is still a 401 so the app refreshes it).
 */
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';

import { authUser, optionalAuth, requireAuth, requireRoles } from '../../lib/auth/guards';
import { idParamsSchema, parseBody, parseParams, parseQuery } from '../../lib/http';
import { perUserLimit } from '../notifications/rate-limit';
import { calculatorsQuery, estimateBody, productsQuery, savedListQuery, saveEstimateBody } from './schemas';
import {
  computeEstimate,
  deleteSavedEstimate,
  getSavedEstimate,
  listCalculators,
  listSavedEstimates,
  pickProducts,
  requestQuoteFromEstimate,
  requireCalculator,
  saveEstimate,
} from './service';

const calculatorParams = z.object({ calculator: z.string().trim().min(1).max(40) });

const estimatorRoutes: FastifyPluginAsync = async (app) => {
  app.get('/calculators', { preHandler: optionalAuth }, async (req) => {
    const query = parseQuery(calculatorsQuery, req);
    return listCalculators(query.cityId);
  });

  app.get('/products', { preHandler: optionalAuth, config: perUserLimit(120, '1 minute') }, async (req) => {
    const query = parseQuery(productsQuery, req);
    return pickProducts(query);
  });

  app.post('/saved', { preHandler: requireAuth, config: perUserLimit(30, '1 minute') }, async (req, reply) => {
    const body = parseBody(saveEstimateBody, req);
    return reply.code(201).send(await saveEstimate(authUser(req).id, body));
  });

  app.get('/saved', { preHandler: requireAuth }, async (req) => {
    const query = parseQuery(savedListQuery, req);
    return listSavedEstimates(authUser(req).id, query);
  });

  app.get('/saved/:id', { preHandler: requireAuth }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    return getSavedEstimate(authUser(req).id, id);
  });

  app.delete('/saved/:id', { preHandler: requireAuth, config: perUserLimit(30, '1 minute') }, async (req, reply) => {
    const { id } = parseParams(idParamsSchema, req);
    await deleteSavedEstimate(authUser(req).id, id);
    return reply.code(204).send();
  });

  app.post('/saved/:id/request-quote', { preHandler: requireRoles('CUSTOMER'), config: perUserLimit(20, '1 hour') }, async (req, reply) => {
    const { id } = parseParams(idParamsSchema, req);
    const result = await requestQuoteFromEstimate(authUser(req).id, id);
    return reply.code(result.created ? 201 : 200).send(result);
  });

  app.post('/:calculator/estimate', { preHandler: optionalAuth, config: perUserLimit(60, '1 minute') }, async (req) => {
    const { calculator } = parseParams(calculatorParams, req);
    const definition = requireCalculator(calculator);
    const body = parseBody(estimateBody, req);
    return computeEstimate(definition.key, body);
  });
};

export default estimatorRoutes;
