/**
 * Stops push to signed-out devices - OWNER: ENGAGEMENT.
 *
 * Subscribes to the AUTH events emitted by src/lib/auth/tokens.ts:
 *   auth.sessionRevoked     (logout, refresh-token reuse, admin revoke) → that device's tokens
 *   auth.allSessionsRevoked (logout everywhere, password reset/change, account protection) → every
 *                            token of the user except the kept session's device
 * Registered by the devices route plugin for the lifetime of the app (removed on app close).
 */
import { on } from '../../lib/events';
import { logger } from '../../lib/logger';
import { deactivateTokensForSessionFamily, deactivateTokensForUser } from './service';

let unsubscribers: Array<() => void> = [];

/** (Re)subscribes the handlers; returns a function that removes them. Idempotent. */
export function registerDeviceEventHandlers(): () => void {
  for (const off of unsubscribers) off();
  unsubscribers = [
    on('auth.sessionRevoked', async ({ userId, familyId, reason }) => {
      const count = await deactivateTokensForSessionFamily(userId, familyId, `SIGNED_OUT:${reason}`.slice(0, 60));
      if (count) logger.debug({ userId, count }, 'Push tokens of a signed-out device deactivated');
    }),
    on('auth.allSessionsRevoked', async ({ userId, reason, exceptSessionId }) => {
      const count = await deactivateTokensForUser(userId, { exceptSessionId: exceptSessionId ?? null, reason: `SIGNED_OUT:${reason}`.slice(0, 60) });
      if (count) logger.debug({ userId, count }, 'Push tokens of signed-out devices deactivated');
    }),
  ];
  const current = unsubscribers;
  return () => {
    for (const off of current) off();
    unsubscribers = unsubscribers.filter((fn) => !current.includes(fn));
  };
}
