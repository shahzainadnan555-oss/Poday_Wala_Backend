/**
 * Admin - project chat inbox (house conversations). OWNER: WS2. Contract: docs/api/admin.md §10.
 *
 * Staff with PROJECTS see every house conversation; a FIELD_TEAM-only login sees only the conversations of
 * projects whose booking they are assigned to. Staff reply as themselves (senderUserId = staff); the customer
 * sees "Poday Wala · <first name>" (MessageDTO.senderLabel). Wraps projects/conversations.service.ts.
 */
import type { FastifyPluginAsync } from 'fastify';

import { authUser } from '../../lib/auth/guards';
import { idParamsSchema, pageQuerySchema, parseBody, parseParams, parseQuery, zId, zQueryBoolean } from '../../lib/http';
import { getConversationFor, listConversationsFor, listMessagesFor, markConversationReadFor, sendMessageAs, type ChatViewer } from '../projects/conversations.service';
import { messageListQuerySchema, sendMessageSchema } from '../projects/schemas';
import { adminAudit, adminGuard } from './common';

export const adminConversationRoutes: FastifyPluginAsync = async (app) => {
  const CHAT = adminGuard('PROJECTS', 'FIELD_TEAM');
  const staff = (req: Parameters<typeof authUser>[0]): ChatViewer => ({ kind: 'STAFF', staff: authUser(req) });

  app.get('/conversations', { preHandler: CHAT }, async (req) => {
    const query = parseQuery(pageQuerySchema.extend({ unread: zQueryBoolean.optional(), projectId: zId.optional() }), req);
    return listConversationsFor(staff(req), query);
  });

  app.get('/conversations/:id', { preHandler: CHAT }, async (req) => getConversationFor(staff(req), parseParams(idParamsSchema, req).id));

  app.get('/conversations/:id/messages', { preHandler: CHAT }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    return listMessagesFor(staff(req), id, parseQuery(messageListQuerySchema, req));
  });

  app.post('/conversations/:id/messages', { preHandler: CHAT, config: { rateLimit: { max: 120, timeWindow: '1 minute' } } }, async (req, reply) => {
    const { id } = parseParams(idParamsSchema, req);
    const body = parseBody(sendMessageSchema, req);
    const message = await sendMessageAs(staff(req), id, body);
    await adminAudit(req, { action: 'admin.conversation.message', entityType: 'Conversation', entityId: id, after: { messageId: message.id, attachments: body.attachmentMediaIds.length } });
    return reply.code(201).send(message);
  });

  app.post('/conversations/:id/read', { preHandler: CHAT }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    return markConversationReadFor(staff(req), id);
  });
};
