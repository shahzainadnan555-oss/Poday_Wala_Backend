/**
 * Notifications routes - OWNER: ENGAGEMENT. Prefix /api/v1/notifications (every route: signed-in user,
 * own notifications only). Contract: docs/api/engagement.md.
 *
 *   GET  /                    ?unreadOnly=&category=&page=&pageSize=  → page + unreadCount
 *   GET  /unread-count        → { count, byCategory }
 *   POST /:id/read            → NotificationDTO (idempotent)
 *   POST /read-all            { category? } → { updated, unreadCount }
 *   GET  /preferences         → NotificationPreferencesDTO
 *   PUT  /preferences         { categories: [{ category, push?, email?, sms?, inApp? }] } → NotificationPreferencesDTO
 *
 * notify()/notifyMany()/notifyTemplate(): ./service.ts. Push receipts job: ./jobs.ts.
 */
import type { FastifyPluginAsync } from 'fastify';

import { authUser, requireAuth } from '../../lib/auth/guards';
import { idParamsSchema, parseBody, parseParams, parseQuery } from '../../lib/http';
import { listNotifications, markAllRead, markRead, unreadCount } from './inbox';
import './jobs';
import { getPreferences, updatePreferences } from './preferences';
import { perUserLimit } from './rate-limit';
import { listNotificationsQuery, readAllBody, updatePreferencesBody } from './schemas';

const notificationsRoutes: FastifyPluginAsync = async (app) => {
  app.get('/', { preHandler: requireAuth }, async (req) => {
    const me = authUser(req);
    const query = parseQuery(listNotificationsQuery, req);
    return listNotifications(me.id, query);
  });

  app.get('/unread-count', { preHandler: requireAuth }, async (req) => {
    return unreadCount(authUser(req).id);
  });

  app.post('/read-all', { preHandler: requireAuth, config: perUserLimit(30, '1 minute') }, async (req) => {
    const body = parseBody(readAllBody, req);
    return markAllRead(authUser(req).id, body.category);
  });

  app.post('/:id/read', { preHandler: requireAuth, config: perUserLimit(120, '1 minute') }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    return markRead(authUser(req).id, id);
  });

  app.get('/preferences', { preHandler: requireAuth }, async (req) => {
    return getPreferences(authUser(req).id);
  });

  app.put('/preferences', { preHandler: requireAuth, config: perUserLimit(30, '1 minute') }, async (req) => {
    const body = parseBody(updatePreferencesBody, req);
    return updatePreferences(authUser(req).id, body.categories);
  });
};

export default notificationsRoutes;
