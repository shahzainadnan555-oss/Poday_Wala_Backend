/**
 * Route guards (Fastify preHandlers) - authorization is ALWAYS enforced server-side (ARCHITECTURE.md §2).
 *
 *   app.get('/me', { preHandler: requireAuth }, async (req) => { const me = authUser(req); ... });
 *   app.post('/supplier/products', { preHandler: requireRoles('SUPPLIER') }, handler);
 *   app.get('/admin/payments', { preHandler: requireAdmin('FINANCE') }, handler);
 *   app.post('/orders/checkout', { preHandler: [requireAuth, requireVerifiedPhone] }, handler);
 *   app.get('/home', { preHandler: optionalAuth }, handler);   // req.user may be null
 *
 * Every guard authenticates on its own when needed, so `requireRoles('SUPPLIER')` alone is enough.
 * Roles, admin permissions, status and verification flags are read from the database on every request
 * (never trusted from the token), so suspensions and role changes take effect immediately.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerAsyncHookHandler } from 'fastify';

import { prisma, type AdminPermission, type Role } from '../db';
import { forbidden, phoneVerificationRequired, unauthorized } from '../errors';
import { verifyAccessToken } from './tokens';

/** The authenticated user attached to `req.user`. */
export interface AuthUser {
  id: string;
  roles: Role[];
  activeRole: Role;
  sessionId: string;
  adminPermissions: AdminPermission[];
  phoneVerified: boolean;
  emailVerified: boolean;
}

declare module 'fastify' {
  interface FastifyRequest {
    /** Set by requireAuth / requireRoles / requireAdmin / requireVerifiedPhone / optionalAuth. */
    user: AuthUser | null;
  }
}

/** Registers the `req.user` decorator (called once by buildApp). */
export function registerAuthDecorators(app: FastifyInstance): void {
  if (!app.hasRequestDecorator('user')) app.decorateRequest('user', null);
}

function bearerToken(req: FastifyRequest): string | null {
  const header = req.headers.authorization;
  if (!header) return null;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  if (!match?.[1]) throw unauthorized('Please sign in to continue.', { reason: 'INVALID_TOKEN' });
  return match[1];
}

async function authenticate(req: FastifyRequest, token: string): Promise<AuthUser> {
  const claims = await verifyAccessToken(token);
  const session = await prisma.session.findUnique({
    where: { id: claims.sessionId },
    select: {
      userId: true,
      revokedAt: true,
      expiresAt: true,
      user: {
        select: {
          id: true,
          roles: true,
          activeRole: true,
          status: true,
          adminPermissions: true,
          phoneVerifiedAt: true,
          emailVerifiedAt: true,
        },
      },
    },
  });
  if (!session || session.userId !== claims.userId || session.revokedAt || session.expiresAt.getTime() <= Date.now()) {
    throw unauthorized('Your session has ended. Please sign in again.', { reason: 'SESSION_REVOKED' });
  }
  const { user } = session;
  if (user.status === 'DELETED') throw unauthorized('This account no longer exists.', { reason: 'ACCOUNT_DELETED' });
  if (user.status === 'SUSPENDED') {
    throw forbidden('Your account is suspended. Please contact Poday Wala support.', { reason: 'ACCOUNT_SUSPENDED' });
  }
  const authUserValue: AuthUser = {
    id: user.id,
    roles: user.roles,
    activeRole: user.activeRole,
    sessionId: claims.sessionId,
    adminPermissions: user.adminPermissions,
    phoneVerified: user.phoneVerifiedAt !== null,
    emailVerified: user.emailVerifiedAt !== null,
  };
  req.user = authUserValue;
  return authUserValue;
}

async function ensureUser(req: FastifyRequest): Promise<AuthUser> {
  if (req.user) return req.user;
  const token = bearerToken(req);
  if (!token) throw unauthorized('Please sign in to continue.', { reason: 'MISSING_TOKEN' });
  return authenticate(req, token);
}

/** Returns `req.user` or throws 401 (use inside handlers protected by a guard). */
export function authUser(req: FastifyRequest): AuthUser {
  if (!req.user) throw unauthorized();
  return req.user;
}

/** True when the user holds `role`. */
export function hasRole(user: Pick<AuthUser, 'roles'>, role: Role): boolean {
  return user.roles.includes(role);
}

/** True when the user is an admin with `permission` (SUPER_ADMIN has every permission). */
export function hasAdminPermission(user: Pick<AuthUser, 'roles' | 'adminPermissions'>, permission?: AdminPermission): boolean {
  if (!user.roles.includes('ADMIN')) return false;
  if (user.adminPermissions.includes('SUPER_ADMIN')) return true;
  return permission === undefined ? true : user.adminPermissions.includes(permission);
}

/** 401 unless a valid, non-revoked session of an ACTIVE user is presented (403 when suspended). */
export const requireAuth: preHandlerAsyncHookHandler = async function requireAuth(req: FastifyRequest, _reply: FastifyReply) {
  await ensureUser(req);
};

/**
 * Attaches `req.user` when a bearer token is sent; anonymous requests pass with `req.user = null`.
 * An invalid/expired token is still a 401 so the app refreshes it instead of silently browsing anonymously.
 */
export const optionalAuth: preHandlerAsyncHookHandler = async function optionalAuth(req: FastifyRequest, _reply: FastifyReply) {
  if (req.user) return;
  const token = bearerToken(req);
  if (token) await authenticate(req, token);
};

/** Requires authentication and at least one of `roles` (403 FORBIDDEN otherwise). */
export function requireRoles(...roles: Role[]): preHandlerAsyncHookHandler {
  if (roles.length === 0) throw new Error('requireRoles() needs at least one role');
  return async function requireRolesGuard(req: FastifyRequest, _reply: FastifyReply) {
    const user = await ensureUser(req);
    if (!roles.some((role) => user.roles.includes(role))) {
      throw forbidden("You don't have access to this area.", { requiredRoles: roles });
    }
  };
}

/** Requires the ADMIN role and, when given, an admin permission. SUPER_ADMIN passes every check. */
export function requireAdmin(permission?: AdminPermission): preHandlerAsyncHookHandler {
  return async function requireAdminGuard(req: FastifyRequest, _reply: FastifyReply) {
    const user = await ensureUser(req);
    if (!hasAdminPermission(user, permission)) {
      throw forbidden("You don't have permission to do that.", permission ? { requiredPermission: permission } : undefined);
    }
  };
}

/** Requires a verified mobile number (403 PHONE_VERIFICATION_REQUIRED → app opens /onboarding/verify-phone). */
export const requireVerifiedPhone: preHandlerAsyncHookHandler = async function requireVerifiedPhone(req: FastifyRequest, _reply: FastifyReply) {
  const user = await ensureUser(req);
  if (!user.phoneVerified) throw phoneVerificationRequired();
};
