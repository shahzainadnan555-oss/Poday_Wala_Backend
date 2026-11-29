/**
 * Support (complaints & disputes) routes - OWNER: PROJECTS. Contract: docs/api/projects.md ("Support").
 *
 * Default export → prefix /api/v1/support:
 *   GET  /categories                     complaint categories (labels for the form)
 *   POST /complaints                     open a complaint or dispute (disputes only by an involved party)
 *   GET  /complaints                     my cases (raised by me, or disputes raised about me)
 *   GET  /complaints/:id                 case detail with non-internal messages
 *   POST /complaints/:id/messages        reply in the case
 * Admin resolution endpoints belong to the ADMIN slice; they call resolveComplaint / addSupportReply /
 * setComplaintStatus from ./service.ts.
 */
import type { FastifyPluginAsync } from 'fastify';

import { authUser, requireAuth } from '../../lib/auth/guards';
import { idParamsSchema, parseBody, parseParams, parseQuery } from '../../lib/http';
import { perUserLimit } from '../projects/routes';
import { COMPLAINT_CATEGORIES, complaintListQuerySchema, complaintMessageSchema, createComplaintSchema } from './schemas';
import { addComplaintMessage, createComplaint, getComplaint, listComplaints } from './service';

const supportRoutes: FastifyPluginAsync = async (app) => {
  app.get('/categories', { preHandler: requireAuth }, async () => ({
    items: Object.entries(COMPLAINT_CATEGORIES).map(([key, label]) => ({ key, label })),
  }));

  app.post('/complaints', { preHandler: requireAuth, config: perUserLimit(10, '1 hour') }, async (req, reply) => {
    const body = parseBody(createComplaintSchema, req);
    return reply.code(201).send(await createComplaint(authUser(req).id, body));
  });

  app.get('/complaints', { preHandler: requireAuth }, async (req) => {
    const query = parseQuery(complaintListQuerySchema, req);
    return listComplaints(authUser(req).id, query);
  });

  app.get('/complaints/:id', { preHandler: requireAuth }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    return getComplaint(authUser(req).id, id);
  });

  app.post('/complaints/:id/messages', { preHandler: requireAuth, config: perUserLimit(30, '10 minutes') }, async (req, reply) => {
    const { id } = parseParams(idParamsSchema, req);
    const body = parseBody(complaintMessageSchema, req);
    return reply.code(201).send(await addComplaintMessage(authUser(req).id, id, body));
  });
};

export default supportRoutes;
