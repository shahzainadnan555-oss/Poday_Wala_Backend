/**
 * Admin - customers (§14; permission USERS; roles & admin permissions: SUPER_ADMIN only). OWNER: WS2.
 *
 * Suspension revokes every session immediately. The hidden house account can never be suspended or have its
 * roles changed (409 HOUSE_ACCOUNT). The last active SUPER_ADMIN can never be suspended, lose the ADMIN role or
 * lose the SUPER_ADMIN permission. Only a SUPER_ADMIN may act on another admin account.
 * SINGLE-VENDOR: the only roles that can be set are CUSTOMER and ADMIN.
 */
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { z } from 'zod';

import { authUser } from '../../lib/auth/guards';
import { revokeAllSessions } from '../../lib/auth/tokens';
import { AdminPermission, prisma, Role, UserStatus, type Prisma, type Tx } from '../../lib/db';
import { AppError, conflict, forbidden, notFound } from '../../lib/errors';
import { idParamsSchema, paginate, parseBody, parseParams, parseQuery, zId } from '../../lib/http';
import { assertNotHouseUser, findHouseUserId } from '../../lib/house';
import { maskPhone } from '../../lib/phone';
import { adminAudit, adminGuard, contains, isSuperAdmin, isUuid, iso, listQuery, orderBy, reasonBody } from './common';

const SUPER_ADMIN_LOCK = 'admin:super-admins';

/**
 * Takes the transaction-scoped "super admins" advisory lock. Call it FIRST (before locking User rows) in any
 * transaction that may remove admin access, so two such transactions cannot deadlock.
 */
export async function lockSuperAdmins(tx: Tx): Promise<void> {
  await tx.$queryRaw`SELECT 1 AS "locked" FROM pg_advisory_xact_lock(hashtextextended(${SUPER_ADMIN_LOCK}, 0))`;
}

/** Throws 409 LAST_SUPER_ADMIN when `userId` is the only active SUPER_ADMIN (call inside a transaction). */
export async function assertNotLastSuperAdmin(tx: Tx, userId: string): Promise<void> {
  await lockSuperAdmins(tx);
  const target = await tx.user.findUnique({ where: { id: userId }, select: { roles: true, adminPermissions: true, status: true } });
  if (!target || !target.roles.includes('ADMIN') || !target.adminPermissions.includes('SUPER_ADMIN') || target.status !== 'ACTIVE') return;
  const others = await tx.user.count({ where: { id: { not: userId }, status: 'ACTIVE', roles: { has: 'ADMIN' }, adminPermissions: { has: 'SUPER_ADMIN' } } });
  if (others === 0) {
    throw new AppError('LAST_SUPER_ADMIN', 'This is the only super admin. Make another admin a super admin first.', { statusCode: 409 });
  }
}

function assertCanActOn(req: FastifyRequest, target: { id: string; roles: Role[] }): void {
  if (target.id === authUser(req).id) throw forbidden('You cannot do this to your own account.', { reason: 'SELF_ACTION' });
  if (target.roles.includes('ADMIN') && !isSuperAdmin(req)) throw forbidden('Only a super admin can change another admin account.', { reason: 'ADMIN_TARGET' });
}

/**
 * Suspends a user (sessions revoked). Used by USERS and CATALOG. Idempotent for an already suspended user
 * (reason updated). The house account → 409 HOUSE_ACCOUNT.
 */
export async function suspendUser(req: FastifyRequest, userId: string, reason: string): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await lockSuperAdmins(tx);
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId}::uuid FOR UPDATE`;
    const user = await tx.user.findUnique({ where: { id: userId }, select: { id: true, roles: true, status: true, suspendedReason: true } });
    if (!user || user.status === 'DELETED') throw notFound('User not found.');
    assertCanActOn(req, user);
    // SINGLE-VENDOR: the house user owns the store and team - suspending it would hide the whole catalogue.
    await assertNotHouseUser(user.id, tx);
    await assertNotLastSuperAdmin(tx, user.id);
    await tx.user.update({ where: { id: user.id }, data: { status: 'SUSPENDED', suspendedReason: reason, suspendedAt: new Date() } });
    const revoked = await revokeAllSessions(user.id, 'ADMIN_SUSPENDED', {}, tx);
    await adminAudit(req, { action: 'admin.user.suspend', entityType: 'User', entityId: user.id, before: { status: user.status, suspendedReason: user.suspendedReason }, after: { status: 'SUSPENDED', reason, sessionsRevoked: revoked } }, tx);
  });
}

/** Reactivates a suspended user. */
export async function reactivateUser(req: FastifyRequest, userId: string): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const user = await tx.user.findUnique({ where: { id: userId }, select: { id: true, roles: true, status: true, suspendedReason: true } });
    if (!user || user.status === 'DELETED') throw notFound('User not found.');
    assertCanActOn(req, user);
    if (user.status !== 'SUSPENDED') throw conflict('This account is not suspended.');
    const moved = await tx.user.updateMany({ where: { id: user.id, status: 'SUSPENDED' }, data: { status: 'ACTIVE', suspendedReason: null, suspendedAt: null } });
    if (moved.count !== 1) throw conflict('This account changed in the meantime. Please refresh.');
    await adminAudit(req, { action: 'admin.user.reactivate', entityType: 'User', entityId: user.id, before: { status: 'SUSPENDED', suspendedReason: user.suspendedReason }, after: { status: 'ACTIVE' } }, tx);
  });
}

const userListQuery = listQuery(['createdAt', 'lastLoginAt', 'name', 'email'] as const).extend({
  role: z.enum(Role).optional(),
  status: z.enum(UserStatus).optional(),
  cityId: zId.optional(),
  adminPermission: z.enum(AdminPermission).optional(),
});

const listSelect = {
  id: true,
  name: true,
  email: true,
  emailVerifiedAt: true,
  phone: true,
  phoneVerifiedAt: true,
  roles: true,
  activeRole: true,
  adminPermissions: true,
  status: true,
  suspendedReason: true,
  suspendedAt: true,
  createdAt: true,
  lastLoginAt: true,
  city: { select: { id: true, name: true } },
} satisfies Prisma.UserSelect;

type ListRow = Prisma.UserGetPayload<{ select: typeof listSelect }>;

function toAdminUserListItem(row: ListRow, houseUserId: string | null) {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    emailVerified: row.emailVerifiedAt !== null,
    phoneMasked: row.phone ? maskPhone(row.phone) : null,
    phoneVerified: row.phoneVerifiedAt !== null,
    roles: row.roles,
    activeRole: row.activeRole,
    adminPermissions: row.adminPermissions,
    status: row.status,
    suspendedReason: row.suspendedReason,
    suspendedAt: iso(row.suspendedAt),
    city: row.city,
    /** The hidden internal Poday Wala account (cannot be suspended or changed). */
    isHouseAccount: row.id === houseUserId,
    createdAt: row.createdAt.toISOString(),
    lastLoginAt: iso(row.lastLoginAt),
  };
}

async function loadUserDetail(id: string) {
  const now = new Date();
  const user = await prisma.user.findUnique({
    where: { id },
    select: {
      ...listSelect,
      passwordHash: true,
      passwordInvalidatedAt: true,
      deletedAt: true,
      identities: { select: { id: true, provider: true, email: true, verifiedAt: true, lastUsedAt: true, createdAt: true }, orderBy: { createdAt: 'asc' } },
      aiCreditWallet: { select: { generationCredits: true, editCredits: true, reportCredits: true } },
    },
  });
  if (!user) throw notFound('User not found.');
  const sessionWhere = { userId: id, revokedAt: null, rotatedAt: null, expiresAt: { gt: now } };
  const [sessions, activeSessions, projects, bookings, orders, payments, complaints, reviews, houseUserId] = await Promise.all([
    prisma.session.findMany({ where: sessionWhere, orderBy: { lastUsedAt: 'desc' }, take: 20, select: { id: true, deviceName: true, platform: true, userAgent: true, ip: true, lastUsedAt: true, createdAt: true, expiresAt: true } }),
    prisma.session.count({ where: sessionWhere }),
    prisma.project.count({ where: { customerId: id } }),
    prisma.booking.count({ where: { customerId: id } }),
    prisma.order.count({ where: { customerId: id } }),
    prisma.payment.count({ where: { payerUserId: id } }),
    prisma.complaint.count({ where: { raisedByUserId: id } }),
    prisma.review.count({ where: { authorUserId: id } }),
    findHouseUserId(),
  ]);
  return {
    ...toAdminUserListItem(user, houseUserId),
    phone: user.phone,
    hasPassword: user.passwordHash !== null && user.passwordInvalidatedAt === null,
    passwordResetRequired: user.passwordInvalidatedAt !== null,
    deletedAt: iso(user.deletedAt),
    identities: user.identities.map((i) => ({ id: i.id, provider: i.provider, email: i.email, verifiedAt: iso(i.verifiedAt), lastUsedAt: iso(i.lastUsedAt), createdAt: i.createdAt.toISOString() })),
    sessions: {
      active: activeSessions,
      items: sessions.map((s) => ({ id: s.id, deviceName: s.deviceName, platform: s.platform, userAgent: s.userAgent, ip: s.ip, lastUsedAt: s.lastUsedAt.toISOString(), createdAt: s.createdAt.toISOString(), expiresAt: s.expiresAt.toISOString() })),
    },
    aiWallet: user.aiCreditWallet,
    counts: { orders, projects, bookings, payments, complaints, reviews },
  };
}

/** SINGLE-VENDOR: only CUSTOMER and ADMIN can be given (PROFESSIONAL / SUPPLIER stay in the enum, unused). */
const ASSIGNABLE_ROLES = ['CUSTOMER', 'ADMIN'] as const;
const rolesBody = z.object({
  roles: z
    .array(z.enum(ASSIGNABLE_ROLES, { error: 'Only Customer and Admin roles can be given.' }))
    .min(1, 'Choose at least one role.')
    .max(2)
    .refine((roles) => new Set(roles).size === roles.length, { message: 'Roles must be unique.' }),
});
const permissionsBody = z.object({
  permissions: z
    .array(z.enum(AdminPermission))
    .max(11)
    .refine((perms) => new Set(perms).size === perms.length, { message: 'Permissions must be unique.' }),
});

export const adminUserRoutes: FastifyPluginAsync = async (app) => {
  const USERS = adminGuard('USERS');
  const SUPER = adminGuard('SUPER_ADMIN');

  app.get('/users', { preHandler: USERS }, async (req) => {
    const query = parseQuery(userListQuery, req);
    const houseUserId = await findHouseUserId();
    const and: Prisma.UserWhereInput[] = [];
    if (query.role) and.push({ roles: { has: query.role } });
    if (query.status) and.push({ status: query.status });
    if (query.cityId) and.push({ cityId: query.cityId });
    if (query.adminPermission) and.push({ adminPermissions: { has: query.adminPermission } });
    if (query.q) {
      const digits = query.q.replace(/\D/g, '');
      and.push({
        OR: [
          ...(isUuid(query.q) ? [{ id: query.q }] : []),
          { name: contains(query.q) },
          { email: contains(query.q.toLowerCase()) },
          ...(digits.length >= 4 ? [{ phone: { contains: digits.replace(/^0/, '') } }] : []),
        ],
      });
    }
    const where: Prisma.UserWhereInput = and.length ? { AND: and } : {};
    const sortOrder = query.sort === 'lastLoginAt' ? [{ lastLoginAt: { sort: query.order, nulls: 'last' as const } }, { id: query.order }] : orderBy(query.sort, query.order);
    return paginate(
      query,
      (args) => prisma.user.findMany({ where, select: listSelect, orderBy: sortOrder as Prisma.UserOrderByWithRelationInput[], ...args }),
      () => prisma.user.count({ where }),
      (row) => toAdminUserListItem(row, houseUserId),
    );
  });

  app.get('/users/:id', { preHandler: USERS }, async (req) => loadUserDetail(parseParams(idParamsSchema, req).id));

  app.post('/users/:id/suspend', { preHandler: USERS }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const { reason } = parseBody(reasonBody, req);
    await suspendUser(req, id, reason);
    return loadUserDetail(id);
  });

  app.post('/users/:id/reactivate', { preHandler: USERS }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    await reactivateUser(req, id);
    return loadUserDetail(id);
  });

  app.post('/users/:id/revoke-sessions', { preHandler: USERS }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const user = await prisma.user.findUnique({ where: { id }, select: { id: true, roles: true, status: true } });
    if (!user || user.status === 'DELETED') throw notFound('User not found.');
    assertCanActOn(req, user);
    const revoked = await prisma.$transaction(async (tx) => {
      const count = await revokeAllSessions(id, 'ADMIN_REVOKED', {}, tx);
      await adminAudit(req, { action: 'admin.user.revoke_sessions', entityType: 'User', entityId: id, after: { sessionsRevoked: count } }, tx);
      return count;
    });
    return { revoked };
  });

  app.post('/users/:id/force-password-reset', { preHandler: USERS }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const user = await prisma.user.findUnique({ where: { id }, select: { id: true, roles: true, status: true, passwordHash: true, passwordInvalidatedAt: true } });
    if (!user || user.status === 'DELETED') throw notFound('User not found.');
    assertCanActOn(req, user);
    if (!user.passwordHash) throw conflict('This account has no password (it signs in with a mobile number, Google or Apple).', { reason: 'NO_PASSWORD' });
    const revoked = await prisma.$transaction(async (tx) => {
      await tx.user.update({ where: { id }, data: { passwordInvalidatedAt: new Date() } });
      const count = await revokeAllSessions(id, 'ADMIN_PASSWORD_RESET', {}, tx);
      await adminAudit(req, { action: 'admin.user.force_password_reset', entityType: 'User', entityId: id, before: { passwordResetRequired: user.passwordInvalidatedAt !== null }, after: { passwordResetRequired: true, sessionsRevoked: count } }, tx);
      return count;
    });
    return { passwordResetRequired: true, sessionsRevoked: revoked };
  });

  app.put('/users/:id/roles', { preHandler: SUPER }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const { roles } = parseBody(rolesBody, req);
    await prisma.$transaction(async (tx) => {
      await lockSuperAdmins(tx);
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${id}::uuid FOR UPDATE`;
      const user = await tx.user.findUnique({ where: { id }, select: { id: true, roles: true, activeRole: true, adminPermissions: true, status: true } });
      if (!user || user.status === 'DELETED') throw notFound('User not found.');
      await assertNotHouseUser(user.id, tx);
      const removingAdmin = user.roles.includes('ADMIN') && !roles.includes('ADMIN');
      if (removingAdmin) {
        if (user.id === authUser(req).id) throw forbidden('You cannot remove your own admin role.', { reason: 'SELF_ACTION' });
        await assertNotLastSuperAdmin(tx, user.id);
      }
      const activeRole: Role = (roles as readonly Role[]).includes(user.activeRole) ? user.activeRole : roles.includes('CUSTOMER') ? 'CUSTOMER' : (roles[0] as Role);
      const adminPermissions = roles.includes('ADMIN') ? user.adminPermissions : [];
      await tx.user.update({ where: { id }, data: { roles, activeRole, adminPermissions } });
      await adminAudit(req, { action: 'admin.user.roles', entityType: 'User', entityId: id, before: { roles: user.roles, activeRole: user.activeRole, adminPermissions: user.adminPermissions }, after: { roles, activeRole, adminPermissions } }, tx);
    });
    return loadUserDetail(id);
  });

  app.put('/users/:id/admin-permissions', { preHandler: SUPER }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const { permissions } = parseBody(permissionsBody, req);
    await prisma.$transaction(async (tx) => {
      await lockSuperAdmins(tx);
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${id}::uuid FOR UPDATE`;
      const user = await tx.user.findUnique({ where: { id }, select: { id: true, roles: true, adminPermissions: true, status: true } });
      if (!user || user.status === 'DELETED') throw notFound('User not found.');
      if (!user.roles.includes('ADMIN')) throw conflict('Give this user the Admin role first.', { reason: 'NOT_ADMIN' });
      if (user.adminPermissions.includes('SUPER_ADMIN') && !permissions.includes('SUPER_ADMIN')) await assertNotLastSuperAdmin(tx, user.id);
      await tx.user.update({ where: { id }, data: { adminPermissions: permissions } });
      await adminAudit(req, { action: 'admin.user.permissions', entityType: 'User', entityId: id, before: { adminPermissions: user.adminPermissions }, after: { adminPermissions: permissions } }, tx);
    });
    return loadUserDetail(id);
  });
};
