/**
 * After-commit side effects for code that runs inside ANOTHER module's transaction (payment purpose
 * handlers run inside the payments transaction). OWNER: PROJECTS.
 *
 * Notifications must only go out once the business change is committed (ARCHITECTURE.md §2 rule 4:
 * no fake success messages), but Prisma has no after-commit hook. {@link runAfterCommit} polls a cheap
 * `committed()` check on the root client a few times; the task runs once the change is visible and
 * is dropped (logged) when it never becomes visible (the transaction rolled back).
 */
import { logger } from '../../lib/logger';

const RETRY_DELAYS_MS = [0, 50, 200, 500, 1000, 2000, 4000, 8000] as const;
const pending = new Set<Promise<void>>();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/**
 * Runs `task` after `committed()` returns true (checked with backoff for ~16 s). Never throws.
 * Use it from inside foreign transactions only; route handlers simply call notify after their own commit.
 */
export function runAfterCommit(label: string, committed: () => Promise<boolean>, task: () => Promise<unknown>): void {
  const job = (async () => {
    // Let the surrounding transaction finish first.
    await new Promise<void>((resolve) => setImmediate(resolve));
    for (const delay of RETRY_DELAYS_MS) {
      if (delay > 0) await sleep(delay);
      try {
        if (await committed()) {
          await task();
          return;
        }
      } catch (error) {
        logger.warn({ err: error, label }, 'After-commit task failed');
        return;
      }
    }
    logger.info({ label }, 'After-commit task skipped: the change was not committed');
  })();
  pending.add(job);
  void job.finally(() => pending.delete(job));
}

/** Waits for every queued after-commit task (tests). */
export async function flushAfterCommitTasks(): Promise<void> {
  while (pending.size > 0) {
    await Promise.allSettled([...pending]);
  }
}
