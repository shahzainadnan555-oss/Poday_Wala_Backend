/**
 * Users (me) routes - OWNER: AUTH. Prefix /api/v1/me (addresses and push tokens belong to ENGAGEMENT).
 *
 *   GET    /me                          → MeDTO
 *   PATCH  /me                          { name?, cityId?, avatarMediaId? } → MeDTO
 *   DELETE /me                          { confirm: "DELETE", reason? } → 204 (409 ACCOUNT_DELETION_BLOCKED)
 *   POST   /me/active-role              { role: CUSTOMER|ADMIN } → MeDTO (ADMIN only when held)
 *   (single-vendor: POST /me/roles was removed - there is no role self-service)
 *   GET    /me/sessions                 ?page&pageSize → Paginated<SessionDTO>
 *   DELETE /me/sessions/:id             → 204
 *   GET    /me/identities               → { items: IdentityDTO[] }
 *   POST   /me/identities/google        { idToken } → MeDTO
 *   POST   /me/identities/apple         { identityToken, nonce? } → MeDTO
 *   DELETE /me/identities/:provider     → MeDTO (PHONE|EMAIL|GOOGLE|APPLE; ≥ 1 verified method must remain)
 *   POST   /me/email/change             { email } → { pendingEmail, expiresAt, resendAvailableAt }
 *   POST   /me/email/change/confirm     { code } → MeDTO
 *
 * Every route requires a valid session and acts on the signed-in user only. Full contract: docs/api/auth.md.
 */
import type { FastifyPluginAsync } from 'fastify';

import { authUser, requireAuth } from '../../lib/auth/guards';
import { AppError, badRequest } from '../../lib/errors';
import { pageQuerySchema, parseBody, parseParams, parseQuery } from '../../lib/http';
import { verifyAppleIdentityToken } from '../auth/apple';
import { linkFederatedProfile } from '../auth/federated';
import { verifyGoogleIdToken } from '../auth/google';
import { loadMeDTO } from './dto';
import { deleteAccount } from './deletion';
import {
  activeRoleBody,
  deleteAccountBody,
  emailChangeBody,
  emailChangeConfirmBody,
  identityParams,
  linkAppleBody,
  linkGoogleBody,
  sessionParams,
  updateMeBody,
} from './schemas';
import {
  confirmEmailChange,
  listIdentities,
  listSessions,
  requestEmailChange,
  revokeMySession,
  setActiveRole,
  unlinkIdentity,
  updateMe,
} from './service';

const LINK_RATE_LIMIT = { max: 10, timeWindow: '10 minutes' };
const EMAIL_CHANGE_RATE_LIMIT = { max: 10, timeWindow: '15 minutes' };
const SENSITIVE_RATE_LIMIT = { max: 20, timeWindow: '15 minutes' };

/**
 * Inside an authenticated route a rejected Google/Apple token must not look like an expired SESSION
 * (401 makes the app refresh its tokens and retry) - report it as 400 with the same reason.
 */
function asLinkError(error: unknown): unknown {
  if (error instanceof AppError && error.code === 'UNAUTHORIZED') return badRequest(error.message, error.details);
  return error;
}

const usersRoutes: FastifyPluginAsync = async (app) => {
  app.get('/', { preHandler: requireAuth }, async (req) => loadMeDTO(authUser(req).id));

  app.patch('/', { preHandler: requireAuth, config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req) => {
    const body = parseBody(updateMeBody, req);
    return updateMe(authUser(req).id, body);
  });

  app.delete('/', { preHandler: requireAuth, config: { rateLimit: { max: 5, timeWindow: '15 minutes' } } }, async (req, reply) => {
    const body = parseBody(deleteAccountBody, req);
    await deleteAccount(req, authUser(req).id, body.reason);
    return reply.code(204).send();
  });

  // ---- active role (CUSTOMER or a held ADMIN) ----
  app.post('/active-role', { preHandler: requireAuth, config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req) => {
    const body = parseBody(activeRoleBody, req);
    return setActiveRole(authUser(req).id, body.role);
  });

  // ---- sessions ----
  app.get('/sessions', { preHandler: requireAuth }, async (req) => {
    const query = parseQuery(pageQuerySchema, req);
    const me = authUser(req);
    return listSessions(me.id, me.sessionId, query);
  });

  app.delete('/sessions/:id', { preHandler: requireAuth, config: { rateLimit: SENSITIVE_RATE_LIMIT } }, async (req, reply) => {
    const { id } = parseParams(sessionParams, req);
    await revokeMySession(req, authUser(req).id, id);
    return reply.code(204).send();
  });

  // ---- identities ----
  app.get('/identities', { preHandler: requireAuth }, async (req) => listIdentities(authUser(req).id));

  app.post('/identities/google', { preHandler: requireAuth, config: { rateLimit: LINK_RATE_LIMIT } }, async (req) => {
    const body = parseBody(linkGoogleBody, req);
    const me = authUser(req);
    try {
      await linkFederatedProfile(req, me.id, await verifyGoogleIdToken(body.idToken));
    } catch (error) {
      throw asLinkError(error);
    }
    return loadMeDTO(me.id);
  });

  app.post('/identities/apple', { preHandler: requireAuth, config: { rateLimit: LINK_RATE_LIMIT } }, async (req) => {
    const body = parseBody(linkAppleBody, req);
    const me = authUser(req);
    try {
      await linkFederatedProfile(req, me.id, await verifyAppleIdentityToken({ identityToken: body.identityToken, nonce: body.nonce }));
    } catch (error) {
      throw asLinkError(error);
    }
    return loadMeDTO(me.id);
  });

  app.delete('/identities/:provider', { preHandler: requireAuth, config: { rateLimit: SENSITIVE_RATE_LIMIT } }, async (req) => {
    const { provider } = parseParams(identityParams, req);
    return unlinkIdentity(req, authUser(req).id, provider);
  });

  // ---- email change ----
  app.post('/email/change', { preHandler: requireAuth, config: { rateLimit: EMAIL_CHANGE_RATE_LIMIT } }, async (req) => {
    const body = parseBody(emailChangeBody, req);
    return requestEmailChange(req, authUser(req).id, body.email);
  });

  app.post('/email/change/confirm', { preHandler: requireAuth, config: { rateLimit: { max: 20, timeWindow: '15 minutes' } } }, async (req) => {
    const body = parseBody(emailChangeConfirmBody, req);
    return confirmEmailChange(req, authUser(req).id, body.code);
  });
};

export default usersRoutes;
