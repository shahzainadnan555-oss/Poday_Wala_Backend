/**
 * AuthResult building, refresh and logout - OWNER: AUTH (wraps src/lib/auth/tokens.ts).
 *
 * AuthResult (ARCHITECTURE.md §3) = { user: MeDTO, tokens: { accessToken, refreshToken, accessTokenExpiresAt }, isNewUser }.
 */
import type { FastifyRequest } from 'fastify';

import { audit } from '../../lib/audit';
import {
  hashRefreshToken,
  revokeAllSessions,
  revokeSession,
  rotateRefreshToken,
  sessionMetaFromRequest,
  verifyAccessToken,
  type AuthTokens,
} from '../../lib/auth/tokens';
import { prisma } from '../../lib/db';
import { loadMeDTO, type MeDTO } from '../users/dto';

/** Returned by every successful sign-in, sign-up and refresh. */
export interface AuthResultDTO {
  user: MeDTO;
  tokens: AuthTokens;
  isNewUser: boolean;
}

/** Builds the AuthResult once the sign-in transaction committed. */
export async function buildAuthResult(userId: string, tokens: AuthTokens, isNewUser: boolean): Promise<AuthResultDTO> {
  return { user: await loadMeDTO(userId), tokens, isNewUser };
}

/** POST /auth/refresh: rotates the refresh token (reuse of an old one revokes the whole device family). */
export async function refreshSession(refreshToken: string, req: FastifyRequest): Promise<AuthResultDTO> {
  const issued = await rotateRefreshToken(refreshToken, sessionMetaFromRequest(req));
  return buildAuthResult(issued.userId, issued.tokens, false);
}

function bearer(req: FastifyRequest): string | null {
  const header = req.headers.authorization;
  const match = header ? /^Bearer\s+(\S+)\s*$/i.exec(header) : null;
  return match?.[1] ?? null;
}

/**
 * POST /auth/logout: revokes the current device session. Works with a valid access token, with the
 * refresh token in the body (e.g. when the access token already expired), or both. Idempotent.
 */
export async function logout(req: FastifyRequest, refreshToken: string | undefined): Promise<number> {
  const sessionIds = new Set<string>();
  const token = bearer(req);
  if (token) {
    try {
      sessionIds.add((await verifyAccessToken(token)).sessionId);
    } catch {
      // An expired/invalid access token must not block logout - the refresh token (if sent) still works.
    }
  }
  if (refreshToken) {
    const session = await prisma.session.findUnique({ where: { refreshTokenHash: hashRefreshToken(refreshToken) }, select: { id: true } });
    if (session) sessionIds.add(session.id);
  }
  let revoked = 0;
  for (const sessionId of sessionIds) revoked += await revokeSession(sessionId, 'LOGOUT');
  return revoked;
}

/** POST /auth/logout-all: revokes every session of the user (optionally keeping the current device). */
export async function logoutAll(req: FastifyRequest, user: { id: string; sessionId: string }, keepCurrent: boolean): Promise<number> {
  const revoked = await revokeAllSessions(user.id, 'LOGOUT_ALL', { exceptSessionId: keepCurrent ? user.sessionId : null });
  await audit({ actorUserId: user.id, action: 'auth.logout_all', entityType: 'User', entityId: user.id, after: { revokedSessions: revoked, keepCurrent }, req });
  return revoked;
}
