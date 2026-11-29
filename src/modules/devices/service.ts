/**
 * Push tokens (devices) - OWNER: ENGAGEMENT.
 *
 * - register: upsert by token (unique). A token already stored for ANOTHER user is reassigned to the
 *   current user (the device now belongs to this account), reactivated and linked to the current
 *   session family, so signing out on that device stops its pushes. Older tokens of the same user and
 *   deviceId are deactivated (reinstall). At most {@link MAX_ACTIVE_TOKENS_PER_USER} active tokens per
 *   user (the least recently seen are deactivated).
 * - unregister: deletes the token if it belongs to the current user (idempotent, never reveals others).
 * - logout: {@link deactivateTokensForSession} / {@link deactivateTokensForUser} for the AUTH slice; they
 *   also run automatically on the `auth.sessionRevoked` / `auth.allSessionsRevoked` events (./events.ts).
 */
import { prisma, isUniqueViolation, type Db } from '../../lib/db';
import { logger } from '../../lib/logger';
import { toPushTokenDTO, type PushTokenDTO } from './dto';

/** Active tokens kept per user. */
export const MAX_ACTIVE_TOKENS_PER_USER = 10;

/** Input of {@link registerPushToken}. */
export interface RegisterPushTokenInput {
  token: string;
  platform: 'android' | 'ios';
  deviceId?: string;
}

/** Registers (or refreshes / reassigns) a push token for the signed-in device. */
export async function registerPushToken(user: { id: string; sessionId: string }, input: RegisterPushTokenInput): Promise<{ token: PushTokenDTO; created: boolean }> {
  const session = await prisma.session.findUnique({ where: { id: user.sessionId }, select: { familyId: true } });
  const sessionFamilyId = session?.familyId ?? null;

  const attempt = () =>
    prisma.$transaction(async (tx) => {
      const now = new Date();
      const existing = await tx.pushToken.findUnique({ where: { token: input.token }, select: { id: true, userId: true } });
      const fields = {
        userId: user.id,
        platform: input.platform,
        deviceId: input.deviceId ?? null,
        sessionFamilyId,
        active: true,
        lastSeenAt: now,
        deactivatedAt: null,
        deactivatedReason: null,
      };
      const row = await tx.pushToken.upsert({ where: { token: input.token }, create: { token: input.token, ...fields }, update: fields });
      if (existing && existing.userId !== user.id) {
        logger.info({ pushTokenId: row.id, fromUserId: existing.userId, toUserId: user.id }, 'Push token reassigned to another account');
        // Receipts of pushes sent to the previous owner must not affect the new owner.
        await tx.pushTicket.deleteMany({ where: { pushTokenId: row.id } });
      }
      if (input.deviceId) {
        await tx.pushToken.updateMany({
          where: { userId: user.id, deviceId: input.deviceId, active: true, id: { not: row.id } },
          data: { active: false, deactivatedAt: now, deactivatedReason: 'REPLACED' },
        });
      }
      const active = await tx.pushToken.findMany({
        where: { userId: user.id, active: true },
        orderBy: [{ lastSeenAt: 'desc' }, { id: 'desc' }],
        select: { id: true },
        skip: MAX_ACTIVE_TOKENS_PER_USER,
      });
      if (active.length) {
        await tx.pushToken.updateMany({ where: { id: { in: active.map((t) => t.id) } }, data: { active: false, deactivatedAt: now, deactivatedReason: 'TOO_MANY_DEVICES' } });
      }
      return { token: toPushTokenDTO(row), created: existing === null };
    });

  try {
    return await attempt();
  } catch (error) {
    // Two registrations of the same new token at once: the loser retries as an update.
    if (isUniqueViolation(error)) return attempt();
    throw error;
  }
}

/** Removes the user's token (no-op when it does not exist or belongs to someone else). */
export async function unregisterPushToken(userId: string, token: string): Promise<void> {
  await prisma.pushToken.deleteMany({ where: { token, userId } });
}

/** Deactivates the tokens registered by a session family (the device that signed out). */
export async function deactivateTokensForSessionFamily(userId: string, familyId: string, reason = 'SIGNED_OUT', db: Db = prisma): Promise<number> {
  const result = await db.pushToken.updateMany({
    where: { userId, sessionFamilyId: familyId, active: true },
    data: { active: false, deactivatedAt: new Date(), deactivatedReason: reason },
  });
  return result.count;
}

/**
 * Deactivates the push tokens of the device signed in with `sessionId` (any session of its family).
 * For the AUTH slice's logout; safe to call more than once.
 */
export async function deactivateTokensForSession(sessionId: string, reason = 'SIGNED_OUT', db: Db = prisma): Promise<number> {
  const session = await db.session.findUnique({ where: { id: sessionId }, select: { userId: true, familyId: true } });
  if (!session) return 0;
  return deactivateTokensForSessionFamily(session.userId, session.familyId, reason, db);
}

/**
 * Deactivates every push token of a user (logout everywhere, password reset, suspension), optionally
 * keeping the device signed in with `exceptSessionId`.
 */
export async function deactivateTokensForUser(userId: string, options: { exceptSessionId?: string | null; reason?: string } = {}, db: Db = prisma): Promise<number> {
  let keepFamilyId: string | null = null;
  if (options.exceptSessionId) {
    const keep = await db.session.findUnique({ where: { id: options.exceptSessionId }, select: { userId: true, familyId: true } });
    if (keep?.userId === userId) keepFamilyId = keep.familyId;
  }
  const result = await db.pushToken.updateMany({
    where: {
      userId,
      active: true,
      ...(keepFamilyId ? { OR: [{ sessionFamilyId: null }, { sessionFamilyId: { not: keepFamilyId } }] } : {}),
    },
    data: { active: false, deactivatedAt: new Date(), deactivatedReason: options.reason ?? 'SIGNED_OUT' },
  });
  return result.count;
}
