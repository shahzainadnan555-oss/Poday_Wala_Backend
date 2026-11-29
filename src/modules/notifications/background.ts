/**
 * Background delivery of notification channels (push, email, SMS) - OWNER: ENGAGEMENT.
 *
 * notify() stores the in-app rows synchronously and hands the slow, external deliveries to
 * {@link runDelivery} so callers (HTTP handlers, payment callbacks) are never delayed or failed by
 * Expo, email or SMS providers. Failures are logged, never thrown. Tests await
 * {@link flushNotificationDeliveries}.
 */
import { logger } from '../../lib/logger';

const pending = new Set<Promise<void>>();

/** Starts `task` after the current tick without awaiting it. */
export function runDelivery(label: string, task: () => Promise<unknown>): void {
  const promise: Promise<void> = (async () => {
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      await task();
    } catch (error) {
      logger.error({ err: error, task: label }, 'Notification delivery task failed');
    }
  })();
  pending.add(promise);
  void promise.finally(() => pending.delete(promise));
}

/** Resolves when every pending delivery (including ones started meanwhile) has finished. */
export async function flushNotificationDeliveries(): Promise<void> {
  while (pending.size > 0) {
    await Promise.allSettled([...pending]);
  }
}
