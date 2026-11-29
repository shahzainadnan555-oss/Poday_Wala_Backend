/**
 * Session & token management (ARCHITECTURE.md §3 "Auth", §6).
 *
 * - Access token: JWT HS256 signed with JWT_ACCESS_SECRET, TTL 15 min,
 *   claims { sub: userId, sid: sessionId, roles, typ: "access" } (+ iss/aud/iat/exp/jti).
 * - Refresh token: opaque 32 random bytes (base64url); only its SHA-256 is stored in `Session`; rotated on
 *   every refresh (new Session row in the same family). Presenting an already-rotated token again revokes the
 *   WHOLE family (token theft protection) and is audited.
 * - Session lifetime (owner decision 2026-11-25): exactly 5 days from sign-up / sign-in, ABSOLUTE - rotation keeps
 *   the family's original end, so nobody is signed out before 5 days and everybody is after 5 days (then they sign
 *   in again to the same account; nothing is lost). Access tokens never outlive their session.
 *
 * The AUTH slice builds `AuthResult = { user: toMeDTO(...), tokens, isNewUser }` around these functions.
 */
import { randomUUID } from 'node:crypto';

import type { FastifyRequest } from 'fastify';
import { errors as joseErrors, jwtVerify, SignJWT } from 'jose';

import { env } from '../../config/env';
import { audit } from '../audit';
import { randomToken, sha256 } from '../crypto';
import { prisma, type Db, type Role, type UserStatus } from '../db';
import { forbidden, unauthorized, type AppError } from '../errors';
import { emit } from '../events';
import { logger } from '../logger';

/** Access token lifetime (15 minutes). */
export const ACCESS_TOKEN_TTL_SECONDS = 15 * 60;
/** Session (refresh token) lifetime: 5 days from sign-in, NOT renewed by rotation (owner decision 2026-11-25). */
export const SESSION_TTL_SECONDS = 5 * 24 * 60 * 60;
/** @deprecated use {@link SESSION_TTL_SECONDS} (kept for older imports). */
export const REFRESH_TOKEN_TTL_SECONDS = SESSION_TTL_SECONDS;

const JWT_ISSUER = 'poday-wala-api';
const JWT_AUDIENCE = 'poday-wala-app';

/** `AuthResult.tokens`. */
export interface AuthTokens {
  accessToken: string;
  refreshToken: string;
  /** ISO-8601 UTC */
  accessTokenExpiresAt: string;
}

/** Device/request information stored on the session. */
export interface SessionMeta {
  userAgent?: string | null;
  ip?: string | null;
  deviceName?: string | null;
  platform?: string | null;
}

/** Result of {@link issueSession} / {@link rotateRefreshToken}. */
export interface IssuedSession {
  tokens: AuthTokens;
  userId: string;
  sessionId: string;
  familyId: string;
  /** When the refresh token (session) expires. */
  expiresAt: Date;
}

/** Verified access-token claims. */
export interface AccessTokenClaims {
  userId: string;
  sessionId: string;
  /** Roles at issue time - authorization always re-reads roles from the database. */
  roles: Role[];
}

/** User fields needed to issue a session. */
export interface SessionUser {
  id: string;
  roles: Role[];
  status?: UserStatus;
}

/** Why a refresh / access token was rejected (sent as `details.reason`). */
export type SessionRejectReason =
  | 'INVALID_TOKEN'
  | 'TOKEN_EXPIRED'
  | 'INVALID_REFRESH_TOKEN'
  | 'SESSION_EXPIRED'
  | 'SESSION_REVOKED'
  | 'REFRESH_TOKEN_REUSED'
  | 'ACCOUNT_INACTIVE';

const SESSION_ENDED_MESSAGE = 'Your session has ended. Please sign in again.';

function sessionError(reason: SessionRejectReason, message = SESSION_ENDED_MESSAGE): AppError {
  return unauthorized(message, { reason });
}

let cachedSecret: { source: string; key: Uint8Array } | null = null;
function signingKey(): Uint8Array {
  if (!cachedSecret || cachedSecret.source !== env.JWT_ACCESS_SECRET) {
    cachedSecret = { source: env.JWT_ACCESS_SECRET, key: new TextEncoder().encode(env.JWT_ACCESS_SECRET) };
  }
  return cachedSecret.key;
}

function clip(value: string | null | undefined, max: number): string | null {
  if (!value) return null;
  return value.length > max ? value.slice(0, max) : value;
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/** Extracts session metadata from a request (user agent, IP, optional X-Device-Name / X-Client-Platform). */
export function sessionMetaFromRequest(req: FastifyRequest): SessionMeta {
  return {
    userAgent: clip(firstHeader(req.headers['user-agent']), 512),
    ip: req.ip ?? null,
    deviceName: clip(firstHeader(req.headers['x-device-name']), 100),
    platform: clip(firstHeader(req.headers['x-client-platform']), 20),
  };
}

/** SHA-256 of a refresh token (the only form stored). */
export function hashRefreshToken(refreshToken: string): string {
  return sha256(refreshToken);
}

/** Signs a 15-minute access token (ending no later than `notAfter`, the end of its session, when given). */
export async function signAccessToken(
  claims: AccessTokenClaims,
  now = new Date(),
  notAfter?: Date,
): Promise<{ token: string; expiresAt: Date }> {
  const iat = Math.floor(now.getTime() / 1000);
  const exp = Math.max(iat + 1, Math.min(iat + ACCESS_TOKEN_TTL_SECONDS, notAfter ? Math.floor(notAfter.getTime() / 1000) : Infinity));
  const token = await new SignJWT({ sid: claims.sessionId, roles: claims.roles, typ: 'access' })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setSubject(claims.userId)
    .setIssuer(JWT_ISSUER)
    .setAudience(JWT_AUDIENCE)
    .setIssuedAt(iat)
    .setExpirationTime(exp)
    .setJti(randomUUID())
    .sign(signingKey());
  return { token, expiresAt: new Date(exp * 1000) };
}

/** Verifies an access token's signature, issuer, audience, expiry and type. Throws 401 UNAUTHORIZED. */
export async function verifyAccessToken(token: string): Promise<AccessTokenClaims> {
  if (!token || token.length > 4096) throw sessionError('INVALID_TOKEN', 'Please sign in to continue.');
  try {
    const { payload } = await jwtVerify(token, signingKey(), {
      algorithms: ['HS256'],
      issuer: JWT_ISSUER,
      audience: JWT_AUDIENCE,
      clockTolerance: 5,
    });
    if (payload.typ !== 'access' || typeof payload.sub !== 'string' || typeof payload.sid !== 'string' || !Array.isArray(payload.roles)) {
      throw sessionError('INVALID_TOKEN', 'Please sign in to continue.');
    }
    return { userId: payload.sub, sessionId: payload.sid, roles: payload.roles as Role[] };
  } catch (error) {
    if (error instanceof joseErrors.JWTExpired) throw sessionError('TOKEN_EXPIRED', 'Your session has expired. Please sign in again.');
    if (error instanceof joseErrors.JOSEError) throw sessionError('INVALID_TOKEN', 'Please sign in to continue.');
    throw error;
  }
}

/**
 * Creates a new session (new family) for `user` and returns the tokens for `AuthResult.tokens`.
 * Pass a transaction client as `db` to create it inside your sign-in transaction.
 */
export async function issueSession(user: SessionUser, meta: SessionMeta = {}, db: Db = prisma): Promise<IssuedSession> {
  if (user.status && user.status !== 'ACTIVE') {
    throw forbidden('This account cannot sign in. Please contact support.', { reason: 'ACCOUNT_INACTIVE' });
  }
  const now = new Date();
  const refreshToken = randomToken(32);
  const familyId = randomUUID();
  const session = await db.session.create({
    data: {
      userId: user.id,
      refreshTokenHash: hashRefreshToken(refreshToken),
      familyId,
      userAgent: clip(meta.userAgent, 512),
      ip: clip(meta.ip, 64),
      deviceName: clip(meta.deviceName, 100),
      platform: clip(meta.platform, 20),
      lastUsedAt: now,
      expiresAt: new Date(now.getTime() + SESSION_TTL_SECONDS * 1000),
    },
  });
  const access = await signAccessToken({ userId: user.id, sessionId: session.id, roles: user.roles }, now, session.expiresAt);
  return {
    tokens: { accessToken: access.token, refreshToken, accessTokenExpiresAt: access.expiresAt.toISOString() },
    userId: user.id,
    sessionId: session.id,
    familyId,
    expiresAt: session.expiresAt,
  };
}

class RotationRace extends Error {}

async function revokeFamily(familyId: string, reason: string, db: Db = prisma): Promise<number> {
  const result = await db.session.updateMany({
    where: { familyId, revokedAt: null },
    data: { revokedAt: new Date(), revokeReason: reason },
  });
  return result.count;
}

async function handleRefreshTokenReuse(session: { id: string; userId: string; familyId: string }, meta: SessionMeta): Promise<void> {
  const revoked = await revokeFamily(session.familyId, 'REFRESH_TOKEN_REUSE');
  logger.warn({ userId: session.userId, familyId: session.familyId, revoked }, 'Refresh token reuse detected; session family revoked');
  try {
    await audit({
      actorUserId: session.userId,
      action: 'auth.refresh_token_reuse',
      entityType: 'Session',
      entityId: session.id,
      after: { familyId: session.familyId, revokedSessions: revoked },
      ip: meta.ip ?? null,
      userAgent: meta.userAgent ?? null,
    });
  } catch (error) {
    logger.error({ err: error }, 'Could not audit refresh token reuse');
  }
  emit('auth.refreshTokenReused', { userId: session.userId, familyId: session.familyId, sessionId: session.id });
  emit('auth.sessionRevoked', { userId: session.userId, sessionId: session.id, familyId: session.familyId, reason: 'REFRESH_TOKEN_REUSE' });
}

/**
 * Exchanges a refresh token for new tokens (rotation). Throws 401 UNAUTHORIZED (with `details.reason`)
 * when the token is unknown, expired, revoked, already used (→ whole family revoked) or the account is
 * no longer active.
 */
export async function rotateRefreshToken(refreshToken: string, meta: SessionMeta = {}): Promise<IssuedSession> {
  if (typeof refreshToken !== 'string' || refreshToken.length < 20 || refreshToken.length > 256) {
    throw sessionError('INVALID_REFRESH_TOKEN');
  }
  const now = new Date();
  const session = await prisma.session.findUnique({
    where: { refreshTokenHash: hashRefreshToken(refreshToken) },
    include: { user: { select: { id: true, roles: true, status: true } } },
  });
  if (!session) throw sessionError('INVALID_REFRESH_TOKEN');
  if (session.revokedAt) throw sessionError('SESSION_REVOKED');
  if (session.rotatedAt) {
    await handleRefreshTokenReuse(session, meta);
    throw sessionError('REFRESH_TOKEN_REUSED');
  }
  if (session.expiresAt.getTime() <= now.getTime()) throw sessionError('SESSION_EXPIRED');
  if (session.user.status !== 'ACTIVE') {
    await revokeFamily(session.familyId, `ACCOUNT_${session.user.status}`);
    throw sessionError('ACCOUNT_INACTIVE', 'This account cannot sign in. Please contact support.');
  }

  try {
    return await prisma.$transaction(async (tx) => {
      const claimed = await tx.session.updateMany({
        where: { id: session.id, rotatedAt: null, revokedAt: null },
        data: { rotatedAt: now, lastUsedAt: now },
      });
      if (claimed.count !== 1) throw new RotationRace();

      const nextToken = randomToken(32);
      const next = await tx.session.create({
        data: {
          userId: session.userId,
          refreshTokenHash: hashRefreshToken(nextToken),
          familyId: session.familyId,
          userAgent: clip(meta.userAgent ?? session.userAgent, 512),
          ip: clip(meta.ip ?? session.ip, 64),
          deviceName: clip(meta.deviceName ?? session.deviceName, 100),
          platform: clip(meta.platform ?? session.platform, 20),
          lastUsedAt: now,
          // Absolute lifetime: the new token ends when the sign-in's 5 days end (rotation never extends it).
          expiresAt: session.expiresAt,
        },
      });
      await tx.session.update({ where: { id: session.id }, data: { replacedBySessionId: next.id } });
      const access = await signAccessToken({ userId: session.userId, sessionId: next.id, roles: session.user.roles }, now, next.expiresAt);
      return {
        tokens: { accessToken: access.token, refreshToken: nextToken, accessTokenExpiresAt: access.expiresAt.toISOString() },
        userId: session.userId,
        sessionId: next.id,
        familyId: session.familyId,
        expiresAt: next.expiresAt,
      };
    });
  } catch (error) {
    if (error instanceof RotationRace) {
      await handleRefreshTokenReuse(session, meta);
      throw sessionError('REFRESH_TOKEN_REUSED');
    }
    throw error;
  }
}

/** Alias of {@link rotateRefreshToken} (the name used in ARCHITECTURE.md §5). */
export const rotateRefresh = rotateRefreshToken;

/**
 * Revokes the session's whole family (the device's current and previous refresh tokens), e.g. logout.
 * Returns the number of rows revoked (0 if already revoked or unknown).
 */
export async function revokeSession(sessionId: string, reason = 'LOGOUT', db: Db = prisma): Promise<number> {
  const session = await db.session.findUnique({ where: { id: sessionId }, select: { id: true, userId: true, familyId: true } });
  if (!session) return 0;
  const count = await revokeFamily(session.familyId, reason, db);
  if (count > 0) emit('auth.sessionRevoked', { userId: session.userId, sessionId: session.id, familyId: session.familyId, reason });
  return count;
}

/**
 * Revokes every active session of a user (logout everywhere, password reset, suspension).
 * `exceptSessionId` keeps that session's family signed in (e.g. "sign out other devices").
 */
export async function revokeAllSessions(
  userId: string,
  reason = 'LOGOUT_ALL',
  options: { exceptSessionId?: string | null } = {},
  db: Db = prisma,
): Promise<number> {
  let exceptFamilyId: string | null = null;
  if (options.exceptSessionId) {
    const keep = await db.session.findUnique({ where: { id: options.exceptSessionId }, select: { familyId: true, userId: true } });
    if (keep && keep.userId === userId) exceptFamilyId = keep.familyId;
  }
  const result = await db.session.updateMany({
    where: { userId, revokedAt: null, ...(exceptFamilyId ? { NOT: { familyId: exceptFamilyId } } : {}) },
    data: { revokedAt: new Date(), revokeReason: reason },
  });
  emit('auth.allSessionsRevoked', { userId, reason, exceptSessionId: options.exceptSessionId ?? null });
  return result.count;
}
