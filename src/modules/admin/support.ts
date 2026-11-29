/**
 * Admin - support cases (complaints & disputes), §16. Permission SUPPORT. OWNER: WS2. Contract: docs/api/admin.md.
 *
 *   GET  /support/complaints              ?status&type=COMPLAINT|DISPUTE&assigned=me|none|<userId>&q&page
 *   GET  /support/complaints/:id          full case incl. internal notes
 *   POST /support/complaints/:id/status   { status: IN_REVIEW|AWAITING_USER, assignToSelf? }   → setComplaintStatus
 *   POST /support/complaints/:id/reply    { body, isInternal?, attachmentMediaIds?, awaitUser? } → addSupportReply
 *   POST /support/complaints/:id/resolve  ResolveComplaintInput body                         → resolveComplaint
 *
 * The service functions write the AuditLog row (admin.support.complaint.*) inside their own transactions.
 */
import type { FastifyPluginAsync } from 'fastify';

import { authUser } from '../../lib/auth/guards';
import { idParamsSchema, parseBody, parseParams, parseQuery } from '../../lib/http';
import { adminComplaintListQuerySchema, complaintStatusSchema, resolveComplaintSchema, supportReplySchema } from '../support/schemas';
import { addSupportReply, getAdminComplaint, listAdminComplaints, resolveComplaint, setComplaintStatus } from '../support/service';
import { adminGuard } from './common';

export const adminSupportRoutes: FastifyPluginAsync = async (app) => {
  const SUPPORT = adminGuard('SUPPORT');

  app.get('/support/complaints', { preHandler: SUPPORT }, async (req) => {
    const query = parseQuery(adminComplaintListQuerySchema, req);
    return listAdminComplaints(authUser(req).id, query);
  });

  app.get('/support/complaints/:id', { preHandler: SUPPORT }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    return getAdminComplaint(id);
  });

  app.post('/support/complaints/:id/status', { preHandler: SUPPORT }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const body = parseBody(complaintStatusSchema, req);
    await setComplaintStatus({ complaintId: id, actorUserId: authUser(req).id, status: body.status, assignToSelf: body.assignToSelf ?? false, req });
    return getAdminComplaint(id);
  });

  app.post('/support/complaints/:id/reply', { preHandler: SUPPORT }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const body = parseBody(supportReplySchema, req);
    await addSupportReply({
      complaintId: id,
      authorUserId: authUser(req).id,
      body: body.body,
      isInternal: body.isInternal,
      attachmentMediaIds: body.attachmentMediaIds,
      awaitUser: body.awaitUser ?? false,
      req,
    });
    return getAdminComplaint(id);
  });

  app.post('/support/complaints/:id/resolve', { preHandler: SUPPORT }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const body = parseBody(resolveComplaintSchema, req);
    await resolveComplaint({
      complaintId: id,
      actorUserId: authUser(req).id,
      outcome: body.outcome,
      resolution: body.resolution,
      ...(body.resolutionType ? { resolutionType: body.resolutionType } : {}),
      ...(body.refundId !== undefined ? { refundId: body.refundId } : {}),
      ...(body.bookingOutcome ? { bookingOutcome: body.bookingOutcome } : {}),
      req,
    });
    return getAdminComplaint(id);
  });
};
