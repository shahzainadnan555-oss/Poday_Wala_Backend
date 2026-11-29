/**
 * Password-guessing protection - OWNER: AUTH.
 *
 * Failed password checks are recorded as AuditLog rows (security events, shared by every API instance)
 * and counted per account + IP and per account:
 *   - 5 failures from one IP within 15 minutes  → that IP is paused for the account (429)
 *   - 20 failures from any IPs within 60 minutes → temporary lockout of password sign-in (429)
 * Counting restarts after a successful sign-in or a password reset. Accounts that do not exist are
 * throttled exactly the same way (keyed by a hash of the email), so responses never reveal whether an
 * account exists. Phone OTP / Google / Apple sign-in and password reset keep working during a lockout.
 * Thresholds are owner-tunable settings (auth.login.*), with these defaults.
 */
import { audit } from '../../lib/audit';
import { sha256 } from '../../lib/crypto';
import { prisma } from '../../lib/db';
import { rateLimited } from '../../lib/errors';
import { getSetting } from '../../lib/settings';

const FAILED_LOGIN = 'auth.login.failed';
const FAILED_PASSWORD_CHECK = 'auth.password.check_failed';

/** Who is being throttled: an account, or an email address without an account. */
export interface ThrottleSubject {
  userId: string | null;
  email: string;
  /** Failures before this moment are forgotten (last successful sign-in / password change). */
  resetAt: Date | null;
}

function entity(subject: ThrottleSubject): { entityType: string; entityId: string } {
  return subject.userId
    ? { entityType: 'User', entityId: subject.userId }
    : { entityType: 'EmailLogin', entityId: sha256(`login:${subject.email}`).slice(0, 40) };
}

async function limits() {
  const [perIp, perAccount, ipWindowMinutes, accountWindowMinutes] = await Promise.all([
    getSetting<number>('auth.login.maxFailuresPerAccountIp', 5),
    getSetting<number>('auth.login.maxFailuresPerAccount', 20),
    getSetting<number>('auth.login.ipWindowMinutes', 15),
    getSetting<number>('auth.login.accountWindowMinutes', 60),
  ]);
  const positive = (value: number, fallback: number) => (Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback);
  return {
    perIp: positive(perIp, 5),
    perAccount: positive(perAccount, 20),
    ipWindowMs: positive(ipWindowMinutes, 15) * 60_000,
    accountWindowMs: positive(accountWindowMinutes, 60) * 60_000,
  };
}

async function failures(action: string, subject: ThrottleSubject, since: Date, ip?: string | null): Promise<{ count: number; oldest: Date | null }> {
  const where = {
    action,
    ...entity(subject),
    createdAt: { gt: subject.resetAt && subject.resetAt > since ? subject.resetAt : since },
    ...(ip !== undefined ? { ip } : {}),
  };
  const [count, oldest] = await Promise.all([
    prisma.auditLog.count({ where }),
    prisma.auditLog.findFirst({ where, orderBy: { createdAt: 'asc' }, select: { createdAt: true } }),
  ]);
  return { count, oldest: oldest?.createdAt ?? null };
}

function retryAfterSeconds(oldest: Date | null, windowMs: number, now: number): number {
  if (!oldest) return Math.ceil(windowMs / 1000);
  return Math.max(1, Math.ceil((oldest.getTime() + windowMs - now) / 1000));
}

async function assertNotThrottled(action: string, subject: ThrottleSubject, ip: string | null, message: (minutes: number) => string): Promise<void> {
  const config = await limits();
  const now = Date.now();
  const [byIp, byAccount] = await Promise.all([
    failures(action, subject, new Date(now - config.ipWindowMs), ip),
    failures(action, subject, new Date(now - config.accountWindowMs)),
  ]);
  if (byAccount.count >= config.perAccount) {
    const seconds = retryAfterSeconds(byAccount.oldest, config.accountWindowMs, now);
    throw rateLimited(message(Math.ceil(seconds / 60)), seconds);
  }
  if (byIp.count >= config.perIp) {
    const seconds = retryAfterSeconds(byIp.oldest, config.ipWindowMs, now);
    throw rateLimited(message(Math.ceil(seconds / 60)), seconds);
  }
}

/** Throws 429 when password sign-in is paused for this account/email (+ IP). */
export async function assertLoginAllowed(subject: ThrottleSubject, ip: string | null): Promise<void> {
  await assertNotThrottled(FAILED_LOGIN, subject, ip, (minutes) =>
    `Too many incorrect attempts. Please wait ${minutes} minute${minutes === 1 ? '' : 's'} and try again, or reset your password.`,
  );
}

/** Records a failed email+password sign-in. */
export async function recordLoginFailure(subject: ThrottleSubject, request: { ip: string | null; userAgent: string | null }): Promise<void> {
  await audit({ actorUserId: subject.userId, action: FAILED_LOGIN, ...entity(subject), ip: request.ip, userAgent: request.userAgent });
}

/** Throws 429 after too many wrong "current password" answers (password change). */
export async function assertPasswordCheckAllowed(userId: string, ip: string | null, resetAt: Date | null): Promise<void> {
  await assertNotThrottled(FAILED_PASSWORD_CHECK, { userId, email: '', resetAt }, ip, (minutes) =>
    `Too many incorrect attempts. Please wait ${minutes} minute${minutes === 1 ? '' : 's'} and try again.`,
  );
}

/** Records a wrong "current password" answer. */
export async function recordPasswordCheckFailure(userId: string, request: { ip: string | null; userAgent: string | null }): Promise<void> {
  await audit({ actorUserId: userId, action: FAILED_PASSWORD_CHECK, entityType: 'User', entityId: userId, ip: request.ip, userAgent: request.userAgent });
}
