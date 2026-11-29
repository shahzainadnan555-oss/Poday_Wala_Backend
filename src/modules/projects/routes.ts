/**
 * Projects routes - OWNER: PROJECTS. Contract for the app: docs/api/projects.md.
 *
 * Default export → /api/v1/projects        customer project requests (drafts, submit → Poday Wala team, cancel, the quotation)
 * quotationRoutes    → /api/v1/quotations   quotation detail, accept (→ booking), reject
 * bookingRoutes      → /api/v1/bookings     customer bookings: detail, approve completion, request changes, cancel, stop recurring
 * milestoneRoutes    → /api/v1/milestones   milestone approval
 * conversationRoutes → /api/v1/conversations project chat (customer ↔ Poday Wala team; staff use /api/v1/admin/conversations)
 * SINGLE-VENDOR: the professional APIs are gone; staff quote and run jobs through /api/v1/admin (src/modules/admin).
 * BOOKING + MILESTONE payment purpose handlers and the periodic jobs are wired in ./register.ts.
 *
 * Every route validates params/query/body with zod (src/lib/http.ts) and enforces role AND ownership.
 */
import type { FastifyContextConfig, FastifyPluginAsync, FastifyRequest } from 'fastify';

import { authUser, requireAuth, requireRoles, requireVerifiedPhone } from '../../lib/auth/guards';
import { idParamsSchema, parseBody, parseParams, parseQuery } from '../../lib/http';
import { approveCompletion, approveMilestone, cancelBooking, getCustomerBooking, listCustomerBookings, requestChanges, stopRecurringByCustomer } from './bookings.service';
import { getConversation, listConversations, listMessages, markConversationRead, openConversation, sendMessage } from './conversations.service';
import { cancelProject, createProject, getCustomerProject, listCustomerProjects, submitProject, updateProject } from './projects.service';
import { acceptQuotation, compareQuotations, getQuotationForUser, rejectQuotation } from './quotations.service';
import {
  bookingListQuerySchema,
  conversationListQuerySchema,
  createConversationSchema,
  createProjectSchema,
  messageListQuerySchema,
  projectListQuerySchema,
  reasonSchema,
  requestChangesSchema,
  sendMessageSchema,
  updateProjectSchema,
} from './schemas';

const customerOnly = requireRoles('CUSTOMER');

/** Per-user rate limit (after authentication; mobile carriers share IPs behind NAT). */
export function perUserLimit(max: number, timeWindow: string): FastifyContextConfig {
  return {
    rateLimit: {
      max,
      timeWindow,
      hook: 'preHandler',
      keyGenerator: (req: FastifyRequest) => (req.user ? `user:${req.user.id}` : `ip:${req.ip}`),
    },
  };
}

// ---------------------------------------------------------------------------------------------------
// /api/v1/projects (customer)
// ---------------------------------------------------------------------------------------------------

const projectsRoutes: FastifyPluginAsync = async (app) => {
  app.post('/', { preHandler: customerOnly, config: perUserLimit(30, '1 hour') }, async (req, reply) => {
    const me = authUser(req);
    const body = parseBody(createProjectSchema, req);
    return reply.code(201).send(await createProject({ id: me.id, phoneVerified: me.phoneVerified }, body));
  });

  app.get('/', { preHandler: customerOnly }, async (req) => {
    const query = parseQuery(projectListQuerySchema, req);
    return listCustomerProjects(authUser(req).id, query);
  });

  app.get('/:id', { preHandler: customerOnly }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    return getCustomerProject(authUser(req).id, id);
  });

  app.patch('/:id', { preHandler: customerOnly }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const body = parseBody(updateProjectSchema, req);
    return updateProject(authUser(req).id, id, body);
  });

  app.post('/:id/submit', { preHandler: [customerOnly, requireVerifiedPhone], config: perUserLimit(30, '1 hour') }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    return submitProject(authUser(req).id, id);
  });

  app.post('/:id/cancel', { preHandler: customerOnly }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const { reason } = parseBody(reasonSchema, req);
    return cancelProject(authUser(req).id, id, reason);
  });

  app.get('/:id/quotations', { preHandler: customerOnly }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    return compareQuotations(authUser(req).id, id);
  });
};

export default projectsRoutes;

// ---------------------------------------------------------------------------------------------------
// /api/v1/quotations
// ---------------------------------------------------------------------------------------------------

/** Routes under /api/v1/quotations. */
export const quotationRoutes: FastifyPluginAsync = async (app) => {
  app.get('/:id', { preHandler: requireAuth }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    return getQuotationForUser(authUser(req).id, id);
  });

  app.post('/:id/accept', { preHandler: [customerOnly, requireVerifiedPhone], config: perUserLimit(30, '1 hour') }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const me = authUser(req);
    const { bookingId, payment } = await acceptQuotation(me.id, id);
    return { booking: await getCustomerBooking(me.id, bookingId), payment };
  });

  app.post('/:id/reject', { preHandler: customerOnly }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const { reason } = parseBody(reasonSchema, req);
    return rejectQuotation(authUser(req).id, id, reason);
  });
};

// ---------------------------------------------------------------------------------------------------
// /api/v1/bookings and /api/v1/milestones (customer)
// ---------------------------------------------------------------------------------------------------

/** Routes under /api/v1/bookings. */
export const bookingRoutes: FastifyPluginAsync = async (app) => {
  app.get('/', { preHandler: customerOnly }, async (req) => {
    const query = parseQuery(bookingListQuerySchema, req);
    return listCustomerBookings(authUser(req).id, query);
  });

  app.get('/:id', { preHandler: customerOnly }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    return getCustomerBooking(authUser(req).id, id);
  });

  app.post('/:id/approve-completion', { preHandler: customerOnly }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    return approveCompletion(authUser(req).id, id);
  });

  app.post('/:id/request-changes', { preHandler: customerOnly }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const { note } = parseBody(requestChangesSchema, req);
    return requestChanges(authUser(req).id, id, note);
  });

  app.post('/:id/cancel', { preHandler: customerOnly }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const { reason } = parseBody(reasonSchema, req);
    return cancelBooking(authUser(req).id, id, reason);
  });

  app.post('/:id/stop-recurring', { preHandler: customerOnly }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    return stopRecurringByCustomer(authUser(req).id, id);
  });
};

/** Routes under /api/v1/milestones. */
export const milestoneRoutes: FastifyPluginAsync = async (app) => {
  app.post('/:id/approve', { preHandler: customerOnly }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    return approveMilestone(authUser(req).id, id);
  });
};

// ---------------------------------------------------------------------------------------------------
// /api/v1/conversations (customer or professional participants)
// ---------------------------------------------------------------------------------------------------

/** Routes under /api/v1/conversations. */
export const conversationRoutes: FastifyPluginAsync = async (app) => {
  app.get('/', { preHandler: requireAuth }, async (req) => {
    const query = parseQuery(conversationListQuerySchema, req);
    return listConversations(authUser(req).id, query);
  });

  app.post('/', { preHandler: requireAuth, config: perUserLimit(60, '1 hour') }, async (req, reply) => {
    const body = parseBody(createConversationSchema, req);
    const { conversation, created } = await openConversation(authUser(req).id, body);
    return reply.code(created ? 201 : 200).send(conversation);
  });

  app.get('/:id', { preHandler: requireAuth }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    return getConversation(authUser(req).id, id);
  });

  app.get('/:id/messages', { preHandler: requireAuth }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const query = parseQuery(messageListQuerySchema, req);
    return listMessages(authUser(req).id, id, query);
  });

  app.post('/:id/messages', { preHandler: requireAuth, config: perUserLimit(60, '1 minute') }, async (req, reply) => {
    const { id } = parseParams(idParamsSchema, req);
    const body = parseBody(sendMessageSchema, req);
    return reply.code(201).send(await sendMessage(authUser(req).id, id, body));
  });

  app.post('/:id/read', { preHandler: requireAuth }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    return markConversationRead(authUser(req).id, id);
  });
};
