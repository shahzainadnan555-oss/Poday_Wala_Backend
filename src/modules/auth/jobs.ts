/**
 * Auth housekeeping job - OWNER: AUTH. Registered at import time (src/modules/auth/routes.ts imports it).
 *
 * `auth.cleanup` (every 6 hours, one instance at a time):
 *   - marks PENDING OTP requests past their expiry as EXPIRED (cosmetic; verification checks expiry anyway)
 *   - deletes sessions that expired more than 7 days ago (rotation/reuse detection only needs live ones)
 *   - deletes OTP requests older than 180 days (kept that long for SMS cost reporting) and email codes
 *     that expired more than 7 days ago
 *   - retries the clean-up of accounts deleted in the last 30 days (addresses, push tokens, …)
 */
import { prisma } from '../../lib/db';
import { registerJob, type JobContext } from '../../lib/jobs';
import { purgeDeletedUserData } from '../users/deletion';

const DAY = 24 * 60 * 60 * 1000;

/** Runs one clean-up pass (exported for tests). */
export async function runAuthCleanup(context?: Pick<JobContext, 'log' | 'signal'>): Promise<Record<string, number>> {
  const now = Date.now();
  const expiredOtps = await prisma.otpRequest.updateMany({ where: { status: 'PENDING', expiresAt: { lt: new Date(now) } }, data: { status: 'EXPIRED' } });
  const sessions = await prisma.session.deleteMany({ where: { expiresAt: { lt: new Date(now - 7 * DAY) } } });
  const otps = await prisma.otpRequest.deleteMany({ where: { createdAt: { lt: new Date(now - 180 * DAY) } } });
  const emailTokens = await prisma.emailToken.deleteMany({ where: { expiresAt: { lt: new Date(now - 7 * DAY) } } });

  const deletedUsers = await prisma.user.findMany({
    where: { status: 'DELETED', deletedAt: { gt: new Date(now - 30 * DAY) } },
    select: { id: true },
    take: 200,
  });
  for (const user of deletedUsers) {
    if (context?.signal.aborted) break;
    await purgeDeletedUserData(user.id);
  }
  const summary = {
    expiredOtps: expiredOtps.count,
    sessions: sessions.count,
    otps: otps.count,
    emailTokens: emailTokens.count,
    deletedAccountsChecked: deletedUsers.length,
  };
  const changed = summary.expiredOtps + summary.sessions + summary.otps + summary.emailTokens > 0;
  if (changed) context?.log.info(summary, 'Auth clean-up finished');
  else context?.log.debug(summary, 'Auth clean-up: nothing to do');
  return summary;
}

registerJob('auth.cleanup', 6 * 60 * 60 * 1000, async (context) => {
  await runAuthCleanup(context);
});
