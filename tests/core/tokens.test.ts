import { beforeEach, describe, expect, it } from 'vitest';

import { hashRefreshToken, issueSession, revokeAllSessions, rotateRefreshToken, verifyAccessToken } from '../../src/lib/auth/tokens';
import { sha256 } from '../../src/lib/crypto';
import { prisma } from '../../src/lib/db';
import { AppError } from '../../src/lib/errors';
import { createUser, resetDb } from '../helpers';

async function rejectionReason(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof AppError) return (error.details as { reason?: string } | undefined)?.reason;
    throw error;
  }
  return undefined;
}

describe('session tokens', () => {
  beforeEach(async () => {
    await resetDb();
  });

  it('issues a 15-minute access token and stores only the SHA-256 of the refresh token', async () => {
    const user = await createUser();
    const issued = await issueSession(user, { userAgent: 'vitest', ip: '127.0.0.1' });
    const ttl = new Date(issued.tokens.accessTokenExpiresAt).getTime() - Date.now();
    expect(ttl).toBeGreaterThan(14 * 60 * 1000);
    expect(ttl).toBeLessThanOrEqual(15 * 60 * 1000);

    const session = await prisma.session.findUniqueOrThrow({ where: { id: issued.sessionId } });
    expect(session.refreshTokenHash).toBe(sha256(issued.tokens.refreshToken));
    expect(session.refreshTokenHash).not.toContain(issued.tokens.refreshToken);
    // Owner decision 2026-11-25: a session lasts exactly 5 days from sign-in.
    const left = session.expiresAt.getTime() - Date.now();
    expect(left).toBeGreaterThan(5 * 24 * 3600 * 1000 - 60_000);
    expect(left).toBeLessThanOrEqual(5 * 24 * 3600 * 1000);

    const claims = await verifyAccessToken(issued.tokens.accessToken);
    expect(claims).toEqual({ userId: user.id, sessionId: issued.sessionId, roles: ['CUSTOMER'] });
  });

  it('rotates the refresh token on every refresh (same family, new session)', async () => {
    const user = await createUser();
    const first = await issueSession(user);
    const second = await rotateRefreshToken(first.tokens.refreshToken, { userAgent: 'vitest-2' });

    expect(second.tokens.refreshToken).not.toBe(first.tokens.refreshToken);
    expect(second.familyId).toBe(first.familyId);
    expect(second.sessionId).not.toBe(first.sessionId);
    const old = await prisma.session.findUniqueOrThrow({ where: { id: first.sessionId } });
    expect(old.rotatedAt).not.toBeNull();
    expect(old.replacedBySessionId).toBe(second.sessionId);
    expect(old.revokedAt).toBeNull();
  });

  it('keeps the 5-day end on every refresh (absolute session) and refuses refresh after it', async () => {
    const user = await createUser();
    const first = await issueSession(user);
    const second = await rotateRefreshToken(first.tokens.refreshToken);
    const third = await rotateRefreshToken(second.tokens.refreshToken);
    expect(second.expiresAt.getTime()).toBe(first.expiresAt.getTime());
    expect(third.expiresAt.getTime()).toBe(first.expiresAt.getTime());

    // Near the end of the 5 days the access token ends with the session, never after it.
    const soon = new Date(Date.now() + 5 * 60 * 1000);
    await prisma.session.update({ where: { id: third.sessionId }, data: { expiresAt: soon } });
    const fourth = await rotateRefreshToken(third.tokens.refreshToken);
    expect(fourth.expiresAt.getTime()).toBe(soon.getTime());
    expect(new Date(fourth.tokens.accessTokenExpiresAt).getTime()).toBeLessThanOrEqual(soon.getTime());

    // After the 5 days: no more refresh - the user signs in again (same account).
    await prisma.session.update({ where: { id: fourth.sessionId }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect(await rejectionReason(rotateRefreshToken(fourth.tokens.refreshToken))).toBe('SESSION_EXPIRED');
    const again = await issueSession(user);
    expect(again.userId).toBe(user.id);
    expect(again.familyId).not.toBe(first.familyId);
  });

  it('revokes the whole family when a rotated refresh token is reused', async () => {
    const user = await createUser();
    const first = await issueSession(user);
    const second = await rotateRefreshToken(first.tokens.refreshToken);

    expect(await rejectionReason(rotateRefreshToken(first.tokens.refreshToken))).toBe('REFRESH_TOKEN_REUSED');
    // The legitimate latest token is now dead as well.
    expect(await rejectionReason(rotateRefreshToken(second.tokens.refreshToken))).toBe('SESSION_REVOKED');
    const family = await prisma.session.findMany({ where: { familyId: first.familyId } });
    expect(family.every((s) => s.revokedAt !== null)).toBe(true);
    expect(family.every((s) => s.revokeReason === 'REFRESH_TOKEN_REUSE')).toBe(true);
    const audit = await prisma.auditLog.findFirst({ where: { action: 'auth.refresh_token_reuse', actorUserId: user.id } });
    expect(audit).not.toBeNull();
  });

  it('treats two concurrent refreshes with the same token as reuse', async () => {
    const user = await createUser();
    const first = await issueSession(user);
    const results = await Promise.allSettled([rotateRefreshToken(first.tokens.refreshToken), rotateRefreshToken(first.tokens.refreshToken)]);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    const active = await prisma.session.count({ where: { familyId: first.familyId, revokedAt: null } });
    expect(active).toBe(0);
  });

  it('rejects unknown, expired and inactive-account refresh tokens', async () => {
    expect(await rejectionReason(rotateRefreshToken('x'.repeat(43)))).toBe('INVALID_REFRESH_TOKEN');

    const user = await createUser();
    const expired = await issueSession(user);
    await prisma.session.update({ where: { id: expired.sessionId }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect(await rejectionReason(rotateRefreshToken(expired.tokens.refreshToken))).toBe('SESSION_EXPIRED');

    const suspended = await createUser();
    const session = await issueSession(suspended);
    await prisma.user.update({ where: { id: suspended.id }, data: { status: 'SUSPENDED' } });
    expect(await rejectionReason(rotateRefreshToken(session.tokens.refreshToken))).toBe('ACCOUNT_INACTIVE');
    expect((await prisma.session.findUniqueOrThrow({ where: { id: session.sessionId } })).revokedAt).not.toBeNull();
  });

  it('refuses to issue a session for a suspended user', async () => {
    const user = await createUser({ status: 'SUSPENDED' });
    await expect(issueSession(user)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('revokeAllSessions can keep the current device signed in', async () => {
    const user = await createUser();
    const phone = await issueSession(user);
    const laptop = await issueSession(user);
    const tablet = await issueSession(user);
    const revoked = await revokeAllSessions(user.id, 'LOGOUT_OTHERS', { exceptSessionId: phone.sessionId });
    expect(revoked).toBe(2);
    const sessions = await prisma.session.findMany({ where: { userId: user.id } });
    const byId = new Map(sessions.map((s) => [s.id, s]));
    expect(byId.get(phone.sessionId)?.revokedAt).toBeNull();
    expect(byId.get(laptop.sessionId)?.revokedAt).not.toBeNull();
    expect(byId.get(tablet.sessionId)?.revokedAt).not.toBeNull();
  });

  it('hashRefreshToken is a plain SHA-256', () => {
    expect(hashRefreshToken('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
});
