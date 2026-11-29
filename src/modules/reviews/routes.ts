/**
 * Reviews routes - OWNER: CATALOG. Prefix /api/v1/reviews (documented in docs/api/catalog.md).
 *
 *   GET  /?targetType=PRODUCT&targetId= | targetType=SERVICE[&serviceId=] &rating=&withPhotos=&sort=&page=
 *                                                                    public: visible reviews + rating summary
 *   GET  /eligibility?bookingId= | orderId=                          auth: what the user may review
 *   GET  /:id                                                        public: one visible review
 *   POST /                                                           auth: create (completed booking / delivered order)
 *   POST /:id/response                                               staff (CATALOG): reply once as "Poday Wala"
 *   POST /:id/report                                                 auth: flag for admin moderation
 */
import type { FastifyPluginAsync } from 'fastify';

import { authUser, requireAuth } from '../../lib/auth/guards';
import { idParamsSchema, parseBody, parseParams, parseQuery } from '../../lib/http';
import { createReviewSchema, eligibilityQuerySchema, listReviewsQuerySchema, reportSchema, respondSchema } from './schemas';
import { createReview, getReview, getReviewEligibility, listReviews, reportReview, respondToReview } from './service';

const reviewsRoutes: FastifyPluginAsync = async (app) => {
  app.get('/', async (req) => {
    const query = parseQuery(listReviewsQuerySchema, req);
    return listReviews(query);
  });

  app.get('/eligibility', { preHandler: requireAuth }, async (req) => {
    const query = parseQuery(eligibilityQuerySchema, req);
    return getReviewEligibility(authUser(req).id, query);
  });

  app.get('/:id', async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    return getReview(id);
  });

  app.post('/', { preHandler: requireAuth, config: { rateLimit: { max: 20, timeWindow: '1 hour' } } }, async (req, reply) => {
    const body = parseBody(createReviewSchema, req);
    const review = await createReview(authUser(req).id, body);
    return reply.status(201).send(review);
  });

  app.post('/:id/response', { preHandler: requireAuth, config: { rateLimit: { max: 30, timeWindow: '1 hour' } } }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const { body } = parseBody(respondSchema, req);
    return respondToReview(authUser(req), id, body);
  });

  app.post('/:id/report', { preHandler: requireAuth, config: { rateLimit: { max: 30, timeWindow: '1 hour' } } }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const body = parseBody(reportSchema, req);
    return reportReview(authUser(req).id, id, body);
  });
};

export default reviewsRoutes;
