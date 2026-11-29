/**
 * Fire-and-forget work that must not delay or fail the HTTP response (e.g. security alert emails, the
 * password-reset email whose timing must not reveal whether an account exists) - OWNER: AUTH.
 *
 *   runInBackground('security-alert', () => sendSecurityAlertEmail(...));
 *
 * Failures are logged, never thrown. Tests call {@link flushBackgroundTasks} to wait for them.
 */
import { logger } from '../../lib/logger';

const pending = new Set<Promise<void>>();

/** Starts `task` without awaiting it. Errors are logged with `label`. */
export function runInBackground(label: string, task: () => Promise<unknown>): void {
  const promise: Promise<void> = (async () => {
    try {
      // Yield first so the caller's response is never delayed by synchronous work inside the task.
      await new Promise<void>((resolve) => setImmediate(resolve));
      await task();
    } catch (error) {
      logger.error({ err: error, task: label }, 'Background task failed');
    }
  })();
  pending.add(promise);
  void promise.finally(() => pending.delete(promise));
}

/** Resolves when every background task (including ones started meanwhile) has finished. */
export async function flushBackgroundTasks(): Promise<void> {
  while (pending.size > 0) {
    await Promise.allSettled([...pending]);
  }
}
