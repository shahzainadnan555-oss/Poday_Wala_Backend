/**
 * Devices (push tokens) routes - OWNER: ENGAGEMENT. Prefix /api/v1/me/push-tokens (signed-in users).
 * Contract: docs/api/engagement.md.
 *
 *   POST   /          { token, platform: "android"|"ios", deviceId? } → 201 (new) / 200 (refreshed) PushTokenDTO
 *   DELETE /:token    → 204 (idempotent; only the caller's own token is removed)
 *
 * Logout helpers for the AUTH slice: deactivateTokensForSession / deactivateTokensForUser (./service.ts),
 * also wired to the auth.sessionRevoked / auth.allSessionsRevoked events (./events.ts).
 */
import type { FastifyPluginAsync } from 'fastify';

import { authUser, requireAuth } from '../../lib/auth/guards';
import { parseBody, parseParams } from '../../lib/http';
import { perUserLimit } from '../notifications/rate-limit';
import { registerDeviceEventHandlers } from './events';
import { pushTokenParams, registerPushTokenBody } from './schemas';
import { registerPushToken, unregisterPushToken } from './service';

const devicesRoutes: FastifyPluginAsync = async (app) => {
  const unsubscribe = registerDeviceEventHandlers();
  app.addHook('onClose', async () => {
    unsubscribe();
  });

  app.post('/', { preHandler: requireAuth, config: perUserLimit(30, '1 minute') }, async (req, reply) => {
    const me = authUser(req);
    const body = parseBody(registerPushTokenBody, req);
    const result = await registerPushToken({ id: me.id, sessionId: me.sessionId }, body);
    return reply.code(result.created ? 201 : 200).send(result.token);
  });

  app.delete('/:token', { preHandler: requireAuth, config: perUserLimit(30, '1 minute') }, async (req, reply) => {
    const { token } = parseParams(pushTokenParams, req);
    await unregisterPushToken(authUser(req).id, token);
    return reply.code(204).send();
  });
};

export default devicesRoutes;
