/**
 * Account self-service (/api/v1/me) - OWNER: AUTH.
 *
 * Profile (name, city, avatar), roles, active role, signed-in devices, linked sign-in methods and email
 * change. Every function acts on the authenticated user only (ids come from the session, never the body).
 */
import type { FastifyRequest } from 'fastify';

import { audit } from '../../lib/audit';
import { revokeSession } from '../../lib/auth/tokens';
import { prisma, type AuthProvider, type Role, type Tx } from '../../lib/db';
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors';
import { paginated, pageArgs, type PageQuery, type Paginated } from '../../lib/http';
import { logger } from '../../lib/logger';
import { maskEmail } from '../../lib/mask';
import { formatPkMobileNational } from '../../lib/phone';
import { runInBackground } from '../messaging/background';
import { emailChangeCodeEmail } from '../messaging/templates';
import { assertMediaOwnedBy, deleteMedia } from '../media/service';
import { notify } from '../notifications/service';
import { consumeEmailCode, issueEmailCode } from '../auth/email-codes';
import { lockRowForUpdate } from '../auth/db-locks';
import { factorUserSelect, methodLabel, verifiedSignInMethods, type FactorUser } from '../auth/policy';
import { notifySecurityEvent, securityContext, sendWelcomeEmail } from '../auth/security';
import { loadMeDTO, toSessionDTO, type IdentityDTO, type MeDTO, type SessionDTO } from './dto';

// ---------------------------------------------------------------------------------------------------
// Profile
// ---------------------------------------------------------------------------------------------------

/** Deletes a replaced avatar in the background when nothing else uses it. */
function discardMediaLater(mediaId: string): void {
  runInBackground('discard-media', async () => {
    const media = await prisma.mediaAsset.findUnique({ where: { id: mediaId } });
    if (!media) return;
    try {
      await deleteMedia(media);
    } catch (error) {
      logger.debug({ err: error, mediaId }, 'Replaced media kept (still in use)');
    }
  });
}

/** PATCH /me { name?, cityId?, avatarMediaId? } → MeDTO. */
export async function updateMe(userId: string, input: { name?: string; cityId?: string; avatarMediaId?: string | null }): Promise<MeDTO> {
  const current = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { avatarMediaId: true } });
  const data: { name?: string; cityId?: string; avatarMediaId?: string | null } = {};
  if (input.name !== undefined) data.name = input.name;
  if (input.cityId !== undefined) {
    const city = await prisma.city.findUnique({ where: { id: input.cityId }, select: { status: true } });
    if (!city || city.status === 'INACTIVE') {
      throw badRequest('Choose a city from the list.', { fields: { cityId: 'Choose a city from the list.' } });
    }
    data.cityId = input.cityId;
  }
  if (input.avatarMediaId !== undefined) {
    if (input.avatarMediaId !== null) await assertMediaOwnedBy(input.avatarMediaId, userId, { kinds: ['AVATAR'], field: 'avatarMediaId' });
    data.avatarMediaId = input.avatarMediaId;
  }
  await prisma.user.update({ where: { id: userId }, data });
  if (input.avatarMediaId !== undefined && current.avatarMediaId && current.avatarMediaId !== input.avatarMediaId) {
    discardMediaLater(current.avatarMediaId);
  }
  return loadMeDTO(userId);
}

// ---------------------------------------------------------------------------------------------------
// Roles
// ---------------------------------------------------------------------------------------------------

/** Active roles of the single-vendor app (PROFESSIONAL / SUPPLIER stay in the enum, unused). */
export const ACTIVE_ROLES = ['CUSTOMER', 'ADMIN'] as const satisfies readonly Role[];

/**
 * POST /me/active-role { role } - switches mode. Single-vendor: only CUSTOMER (every account can shop) or
 * ADMIN when the user holds it. PROFESSIONAL / SUPPLIER are refused (400).
 */
export async function setActiveRole(userId: string, role: Role): Promise<MeDTO> {
  if (!(ACTIVE_ROLES as readonly Role[]).includes(role)) {
    throw badRequest('Choose Customer or Admin.', { fields: { role: 'Choose Customer or Admin.' } });
  }
  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { roles: true } });
  if (role === 'CUSTOMER' && !user.roles.includes('CUSTOMER')) {
    // Every account can shop: staff accounts created without CUSTOMER get it when they switch.
    await prisma.user.update({ where: { id: userId }, data: { roles: [...user.roles, 'CUSTOMER'], activeRole: 'CUSTOMER' } });
    return loadMeDTO(userId);
  }
  if (!user.roles.includes(role)) {
    throw forbidden(`Your account doesn't have the ${role.toLowerCase()} role yet.`, { reason: 'ROLE_NOT_HELD' });
  }
  await prisma.user.update({ where: { id: userId }, data: { activeRole: role } });
  return loadMeDTO(userId);
}

// ---------------------------------------------------------------------------------------------------
// Sessions (signed-in devices)
// ---------------------------------------------------------------------------------------------------

/** GET /me/sessions - active devices, most recently used first. */
export async function listSessions(userId: string, currentSessionId: string, query: PageQuery): Promise<Paginated<SessionDTO>> {
  const where = { userId, revokedAt: null, rotatedAt: null, expiresAt: { gt: new Date() } };
  const [rows, total, current] = await Promise.all([
    prisma.session.findMany({
      where,
      orderBy: [{ lastUsedAt: 'desc' }, { id: 'desc' }],
      ...pageArgs(query),
      select: { id: true, familyId: true, deviceName: true, platform: true, userAgent: true, ip: true, createdAt: true, lastUsedAt: true, expiresAt: true },
    }),
    prisma.session.count({ where }),
    prisma.session.findUnique({ where: { id: currentSessionId }, select: { familyId: true } }),
  ]);
  const firstSeen = rows.length
    ? await prisma.session.groupBy({ by: ['familyId'], where: { userId, familyId: { in: rows.map((r) => r.familyId) } }, _min: { createdAt: true } })
    : [];
  const signedInAt = new Map(firstSeen.map((group) => [group.familyId, group._min.createdAt]));
  const items = rows.map((row) => toSessionDTO(row, { currentFamilyId: current?.familyId ?? null, signedInAt: signedInAt.get(row.familyId) ?? null }));
  return paginated(items, total, query);
}

/** DELETE /me/sessions/:id - signs that device out (its whole session family). */
export async function revokeMySession(req: FastifyRequest, userId: string, sessionId: string): Promise<void> {
  const session = await prisma.session.findFirst({ where: { id: sessionId, userId }, select: { id: true } });
  if (!session) throw notFound('This device is not signed in to your account.');
  const revoked = await revokeSession(session.id, 'USER_REVOKED');
  if (revoked > 0) {
    await audit({ actorUserId: userId, action: 'auth.session.revoke', entityType: 'Session', entityId: session.id, after: { revokedRows: revoked }, req });
  }
}

// ---------------------------------------------------------------------------------------------------
// Linked sign-in methods
// ---------------------------------------------------------------------------------------------------

type IdentityUser = Omit<FactorUser, 'identities'> & {
  roles: Role[];
  identities: Array<{ provider: AuthProvider; verifiedAt: Date | null; providerUserId: string; email: string | null; displayName: string | null; createdAt: Date; lastUsedAt: Date | null }>;
};

const identityUserSelect = {
  ...factorUserSelect,
  roles: true,
  identities: { select: { provider: true, verifiedAt: true, providerUserId: true, email: true, displayName: true, createdAt: true, lastUsedAt: true }, orderBy: { createdAt: 'asc' as const } },
};

/** Why `provider` cannot be removed (null = it can). */
function unlinkBlock(user: IdentityUser, provider: AuthProvider): { reason: 'LAST_SIGN_IN_METHOD' | 'PHONE_REQUIRED'; message: string } | null {
  const remaining = verifiedSignInMethods(user);
  remaining.delete(provider);
  if (remaining.size === 0) return { reason: 'LAST_SIGN_IN_METHOD', message: 'Add and verify another way to sign in before removing this one.' };
  if (provider === 'PHONE' && user.roles.includes('ADMIN')) {
    return { reason: 'PHONE_REQUIRED', message: 'Staff accounts must keep a verified mobile number.' };
  }
  return null;
}

function identityLabel(provider: AuthProvider, identity: { providerUserId: string; email: string | null }): string {
  switch (provider) {
    case 'PHONE':
      return formatPkMobileNational(identity.providerUserId);
    case 'EMAIL':
      return identity.email ?? identity.providerUserId;
    case 'APPLE':
      return identity.email && !identity.email.endsWith('@privaterelay.appleid.com') ? `Apple · ${identity.email}` : 'Apple · Hidden email';
    default:
      return identity.email ? `${methodLabel(provider)} · ${identity.email}` : methodLabel(provider);
  }
}

/** GET /me/identities → { items }. */
export async function listIdentities(userId: string): Promise<{ items: IdentityDTO[] }> {
  const user = (await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: identityUserSelect })) as IdentityUser;
  const items = user.identities.map((identity): IdentityDTO => {
    const blocked = unlinkBlock(user, identity.provider);
    const verified =
      identity.provider === 'PHONE'
        ? Boolean(user.phoneVerifiedAt && user.phone === identity.providerUserId)
        : identity.provider === 'EMAIL'
          ? Boolean(user.emailVerifiedAt && user.email === identity.providerUserId)
          : identity.verifiedAt !== null;
    return {
      provider: identity.provider,
      label: identityLabel(identity.provider, identity),
      email: identity.provider === 'PHONE' ? null : (identity.email ?? (identity.provider === 'EMAIL' ? identity.providerUserId : null)),
      phone: identity.provider === 'PHONE' ? identity.providerUserId : null,
      displayName: identity.provider === 'GOOGLE' || identity.provider === 'APPLE' ? identity.displayName : null,
      verified,
      linkedAt: identity.createdAt.toISOString(),
      lastUsedAt: identity.lastUsedAt?.toISOString() ?? null,
      canUnlink: blocked === null,
      unlinkBlockedReason: blocked?.message ?? null,
    };
  });
  return { items };
}

/** DELETE /me/identities/:provider - removes a sign-in method (at least one verified method must remain). */
export async function unlinkIdentity(req: FastifyRequest, userId: string, provider: AuthProvider): Promise<MeDTO> {
  const context = securityContext(req);
  const removed = await prisma.$transaction(async (tx) => {
    await lockRowForUpdate(tx, 'User', userId);
    const user = (await tx.user.findUniqueOrThrow({ where: { id: userId }, select: { ...identityUserSelect, name: true } })) as IdentityUser & { name: string | null };
    const linked =
      user.identities.some((i) => i.provider === provider) || (provider === 'PHONE' && Boolean(user.phone)) || (provider === 'EMAIL' && Boolean(user.email));
    if (!linked) throw notFound(`${methodLabel(provider)} is not connected to your account.`);
    const blocked = unlinkBlock(user, provider);
    if (blocked) throw conflict(blocked.message, { reason: blocked.reason });

    await tx.authIdentity.deleteMany({ where: { userId, provider } });
    let removedEmail: { email: string; verified: boolean } | null = null;
    if (provider === 'PHONE') {
      await tx.user.update({ where: { id: userId }, data: { phone: null, phoneVerifiedAt: null } });
    } else if (provider === 'EMAIL' && user.email) {
      removedEmail = { email: user.email, verified: Boolean(user.emailVerifiedAt) };
      // Email + password sign-in goes away with the address.
      await tx.user.update({ where: { id: userId }, data: { email: null, emailVerifiedAt: null, passwordHash: null, passwordInvalidatedAt: null } });
      await tx.emailToken.updateMany({ where: { userId, consumedAt: null }, data: { consumedAt: new Date() } });
    }
    await audit(
      { actorUserId: userId, action: 'auth.identity.unlink', entityType: 'User', entityId: userId, after: { provider }, ip: context.ip, userAgent: context.userAgent },
      tx,
    );
    return { removedEmail, name: user.name };
  });
  notifySecurityEvent({
    userId,
    event: 'SIGN_IN_METHOD_REMOVED',
    method: provider,
    // After removing the email the account has no address: tell the removed (verified) address instead.
    to: removed.removedEmail?.verified ? { email: removed.removedEmail.email, name: removed.name } : undefined,
    context,
  });
  return loadMeDTO(userId);
}

// ---------------------------------------------------------------------------------------------------
// Email change
// ---------------------------------------------------------------------------------------------------

/** Response of POST /me/email/change. */
export interface EmailChangeDTO {
  pendingEmail: string;
  expiresAt: string;
  resendAvailableAt: string;
}

/** POST /me/email/change { email } - emails a code to the NEW address (the account changes only after confirm). */
export async function requestEmailChange(req: FastifyRequest, userId: string, email: string): Promise<EmailChangeDTO> {
  const me = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { name: true, email: true, emailVerifiedAt: true } });
  if (me.email === email) {
    throw conflict(me.emailVerifiedAt ? 'This is already your email address.' : 'This is already your email address - verify it instead.', {
      reason: 'SAME_EMAIL',
      fields: { email: 'This is already your email address.' },
    });
  }
  const owner = await prisma.user.findUnique({ where: { email }, select: { id: true, emailVerifiedAt: true } });
  if (owner && owner.id !== userId && owner.emailVerifiedAt) {
    throw conflict('This email address is already used by another Poday Wala account.', { reason: 'EMAIL_IN_USE', fields: { email: 'Already used by another account.' } });
  }
  const issued = await issueEmailCode({
    email,
    purpose: 'CHANGE_EMAIL',
    userId,
    ip: req.ip ?? null,
    render: (code, minutes, supportEmail) => emailChangeCodeEmail({ name: me.name, code, expiresInMinutes: minutes, supportEmail }),
  });
  return { pendingEmail: email, expiresAt: issued.expiresAt.toISOString(), resendAvailableAt: issued.resendAvailableAt.toISOString() };
}

async function replaceEmailIdentity(tx: Tx, userId: string, email: string, now: Date): Promise<void> {
  await tx.authIdentity.deleteMany({ where: { userId, provider: 'EMAIL', NOT: { providerUserId: email } } });
  await tx.authIdentity.upsert({
    where: { provider_providerUserId: { provider: 'EMAIL', providerUserId: email } },
    create: { userId, provider: 'EMAIL', providerUserId: email, email, verifiedAt: now },
    update: { userId, email, verifiedAt: now },
  });
}

/** POST /me/email/change/confirm { code } → MeDTO (the new address is verified). */
export async function confirmEmailChange(req: FastifyRequest, userId: string, code: string): Promise<MeDTO> {
  const context = securityContext(req);
  const result = await consumeEmailCode({ purpose: 'CHANGE_EMAIL', userId, code }, async (tx, token) => {
    const now = new Date();
    const email = token.email;
    const me = await tx.user.findUniqueOrThrow({ where: { id: userId }, select: { name: true, email: true, emailVerifiedAt: true } });
    const owner = await tx.user.findUnique({ where: { email }, select: { id: true, emailVerifiedAt: true } });
    let releasedFrom: string | null = null;
    if (owner && owner.id !== userId) {
      if (owner.emailVerifiedAt) {
        throw conflict('This email address is already used by another Poday Wala account.', { reason: 'EMAIL_IN_USE' });
      }
      // The other account never proved this address; the code just proved it belongs to this user.
      await tx.user.update({ where: { id: owner.id }, data: { email: null, emailVerifiedAt: null } });
      await tx.authIdentity.deleteMany({ where: { userId: owner.id, provider: 'EMAIL' } });
      await audit({ actorUserId: userId, action: 'auth.email.released', entityType: 'User', entityId: owner.id, after: { email: maskEmail(email), claimedBy: userId }, ip: context.ip, userAgent: context.userAgent }, tx);
      releasedFrom = owner.id;
    }
    await tx.user.update({ where: { id: userId }, data: { email, emailVerifiedAt: now } });
    await replaceEmailIdentity(tx, userId, email, now);
    await tx.emailToken.updateMany({ where: { userId, purpose: { in: ['VERIFY_EMAIL', 'CHANGE_EMAIL'] }, consumedAt: null }, data: { consumedAt: now } });
    await audit(
      {
        actorUserId: userId,
        action: 'auth.email.change',
        entityType: 'User',
        entityId: userId,
        before: { email: maskEmail(me.email) },
        after: { email: maskEmail(email) },
        ip: context.ip,
        userAgent: context.userAgent,
      },
      tx,
    );
    return { oldEmail: me.email, oldVerified: Boolean(me.emailVerifiedAt), name: me.name, newEmail: email, releasedFrom };
  });

  if (result.oldEmail && result.oldVerified) {
    notifySecurityEvent({ userId, event: 'EMAIL_CHANGED', newValue: maskEmail(result.newEmail), to: { email: result.oldEmail, name: result.name }, context });
  } else {
    sendWelcomeEmail(userId);
  }
  if (result.releasedFrom) {
    const releasedUserId = result.releasedFrom;
    runInBackground('email-released-notice', () =>
      notify({
        userId: releasedUserId,
        type: 'ACCOUNT_EMAIL_REMOVED',
        title: 'Email address removed',
        body: 'The email address on your account was never confirmed and has now been confirmed by another account, so we removed it. Add and confirm your own email in Account → Security.',
        category: 'ACCOUNT',
        data: { route: '/account/security' },
      }),
    );
  }
  return loadMeDTO(userId);
}
