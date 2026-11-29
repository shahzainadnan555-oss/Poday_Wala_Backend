/**
 * In-process work queue of the AI designer - OWNER: AI.
 *
 * Photo analyses and design generations run in the background of the API process with a concurrency limit
 * (OPENAI_MAX_CONCURRENT_IMAGE_JOBS, default 3) so we stay under OpenAI's per-minute limits. The queue
 * holds only ids: the truth is the status persisted in the database (the app polls it), a job "claims" its
 * row with a conditional update (QUEUED → PROCESSING), and src/modules/ai/pipeline.ts recovers rows left
 * behind by a crash or restart (stale heartbeats are failed and refunded; unclaimed rows are re-queued).
 */
import { logger } from '../../lib/logger';

/** A unit of background work. */
export type AiJob = { kind: 'analysis'; sessionId: string } | { kind: 'generation'; generationId: string };

type Handler = (job: AiJob) => Promise<void>;

function keyOf(job: AiJob): string {
  return job.kind === 'analysis' ? `analysis:${job.sessionId}` : `generation:${job.generationId}`;
}

class AiWorkQueue {
  private pending: AiJob[] = [];
  private readonly keys = new Set<string>();
  private running = 0;
  private handler: Handler | null = null;
  private idleWaiters: Array<() => void> = [];
  private concurrency = 3;

  configure(handler: Handler, concurrency: number): void {
    this.handler = handler;
    this.concurrency = Math.max(1, concurrency);
    this.pump();
  }

  setConcurrency(concurrency: number): void {
    this.concurrency = Math.max(1, concurrency);
    this.pump();
  }

  /** Adds a job unless the same job is already queued or running here. */
  enqueue(job: AiJob): boolean {
    const key = keyOf(job);
    if (this.keys.has(key)) return false;
    this.keys.add(key);
    this.pending.push(job);
    this.pump();
    return true;
  }

  has(job: AiJob): boolean {
    return this.keys.has(keyOf(job));
  }

  get size(): { pending: number; running: number } {
    return { pending: this.pending.length, running: this.running };
  }

  /** Resolves when nothing is queued or running (tests). */
  onIdle(): Promise<void> {
    if (this.running === 0 && this.pending.length === 0) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  private pump(): void {
    if (!this.handler) return;
    while (this.running < this.concurrency && this.pending.length > 0) {
      const job = this.pending.shift();
      if (!job) break;
      this.running += 1;
      const handler = this.handler;
      void (async () => {
        try {
          await handler(job);
        } catch (error) {
          logger.error({ err: error, job }, 'AI background job crashed');
        } finally {
          this.running -= 1;
          this.keys.delete(keyOf(job));
          this.pump();
          if (this.running === 0 && this.pending.length === 0) {
            const waiters = this.idleWaiters;
            this.idleWaiters = [];
            for (const resolve of waiters) resolve();
          }
        }
      })();
    }
  }
}

/** The process-wide AI work queue. */
export const aiQueue = new AiWorkQueue();
