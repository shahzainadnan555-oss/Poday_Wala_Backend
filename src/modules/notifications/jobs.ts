/**
 * Notification background jobs - OWNER: ENGAGEMENT. Imported once by ./routes.ts (side effect).
 *
 *   notifications.pushReceipts (every 5 min): Expo push receipts, token deactivation, ticket expiry and
 *   clean-up, interrupted deliveries (see ./receipts.ts).
 *   notifications.cartReminders (every 15 min): one reminder about a cart left untouched for
 *   CART_REMINDER_DELAY_MINUTES (see ./cart-reminders.ts).
 */
import { registerJob } from '../../lib/jobs';
import { sendCartReminders } from './cart-reminders';
import { processPushReceipts } from './receipts';

export const PUSH_RECEIPTS_JOB = 'notifications.pushReceipts';
export const CART_REMINDERS_JOB = 'notifications.cartReminders';

registerJob(PUSH_RECEIPTS_JOB, 5 * 60_000, async ({ log }) => {
  const summary = await processPushReceipts();
  if (summary.checked || summary.expired || summary.deleted || summary.interrupted) log.info({ summary }, 'Push receipts processed');
});

registerJob(CART_REMINDERS_JOB, 15 * 60_000, async ({ log, signal }) => {
  const summary = await sendCartReminders(new Date(), signal);
  if (summary.checked) log.info({ summary }, 'Cart reminders processed');
});
