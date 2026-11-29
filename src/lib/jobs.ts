/**
 * Background jobs (expiry sweeps, status inquiries, push receipts, ...).
 *
 *   registerJob('orders.expireUnpaid', 60_000, async ({ log }) => { ... });   // at module load
 *   startJobs();                                                             // src/server.ts only
 *
 * - Each run takes a PostgreSQL session advisory lock (`pg_try_advisory_lock`) on a dedicated connection,
 *   so a job runs on only one API instance at a time; if the lock is busy the run is skipped.
 * - A job never overlaps itself inside one process.
 * - Jobs are NEVER started in tests (NODE_ENV=test) or when JOBS_ENABLED=false. Tests call
 *   {@link runJobOnce} directly.
 * - Keep runs idempotent and bounded (process in batches); a crash simply means the next run continues.
 */
import { createHash } from 'node:crypto';

import pg from 'pg';

import { env } from '../config/env';
import { logger, type Logger } from './logger';

/** Passed to every job run. */
export interface JobContext {
  name: string;
  startedAt: Date;
  /** Aborted when the server shuts down - check it between batches. */
  signal: AbortSignal;
  log: Logger;
}

/** A job body. */
export type JobHandler = (context: JobContext) => Promise<void> | void;

/** Options for {@link registerJob}. */
export interface RegisterJobOptions {
  /** Also run shortly after startJobs() (default true). */
  runOnStart?: boolean;
}

interface JobDefinition {
  name: string;
  everyMs: number;
  fn: JobHandler;
  runOnStart: boolean;
}

const jobs = new Map<string, JobDefinition>();
const timers = new Map<string, NodeJS.Timeout>();
const running = new Map<string, Promise<boolean>>();
let lockClientPromise: Promise<pg.Client> | null = null;
let started = false;
let abortController = new AbortController();

/** Registers a periodic job. Names must be unique (e.g. "payments.inquirePending"). Minimum interval 1 s. */
export function registerJob(name: string, everyMs: number, fn: JobHandler, options: RegisterJobOptions = {}): void {
  if (!/^[A-Za-z0-9._:-]{1,100}$/.test(name)) throw new Error(`Invalid job name "${name}"`);
  if (!Number.isFinite(everyMs) || everyMs < 1000) throw new Error(`Job "${name}" interval must be at least 1000 ms`);
  if (jobs.has(name)) throw new Error(`Job "${name}" is already registered`);
  const definition: JobDefinition = { name, everyMs, fn, runOnStart: options.runOnStart ?? true };
  jobs.set(name, definition);
  if (started) schedule(definition);
}

/** Advisory-lock key (signed 64-bit, as a decimal string) derived from the job name. */
export function lockKeyForJob(name: string): string {
  return createHash('sha256').update(`poday-wala:job:${name}`).digest().readBigInt64BE(0).toString();
}

function getLockClient(): Promise<pg.Client> {
  lockClientPromise ??= (async () => {
    const client = new pg.Client({ connectionString: env.DATABASE_URL, application_name: 'poday-wala-jobs' });
    client.on('error', (error) => {
      logger.error({ err: error }, 'Job lock connection error; it will be re-created');
      lockClientPromise = null;
    });
    await client.connect();
    return client;
  })().catch((error: unknown) => {
    lockClientPromise = null;
    throw error;
  });
  return lockClientPromise;
}

/**
 * Runs a registered job once, holding its advisory lock. Resolves true when the job ran, false when it
 * was skipped (already running here or on another instance). Errors from the job are re-thrown.
 */
export async function runJobOnce(name: string): Promise<boolean> {
  const definition = jobs.get(name);
  if (!definition) throw new Error(`Job "${name}" is not registered`);
  if (running.has(name)) return false;

  const run = (async () => {
    const client = await getLockClient();
    const key = lockKeyForJob(name);
    const result = await client.query<{ locked: boolean }>('SELECT pg_try_advisory_lock($1::bigint) AS locked', [key]);
    if (!result.rows[0]?.locked) return false;
    const startedAt = new Date();
    const log = logger.child({ job: name });
    try {
      await definition.fn({ name, startedAt, signal: abortController.signal, log });
      log.debug({ durationMs: Date.now() - startedAt.getTime() }, 'Job finished');
      return true;
    } finally {
      await client.query('SELECT pg_advisory_unlock($1::bigint)', [key]).catch((error: unknown) => {
        log.error({ err: error }, 'Could not release job lock');
      });
    }
  })();

  running.set(name, run);
  try {
    return await run;
  } finally {
    running.delete(name);
  }
}

function schedule(definition: JobDefinition): void {
  const tick = (): void => {
    runJobOnce(definition.name).catch((error: unknown) => {
      logger.error({ err: error, job: definition.name }, 'Job failed');
    });
  };
  const timer = setInterval(tick, definition.everyMs);
  timer.unref();
  timers.set(definition.name, timer);
  if (definition.runOnStart) setTimeout(tick, 2000 + Math.floor(Math.random() * 3000)).unref();
}

/** Starts every registered job (and any registered later). No-op in tests or when JOBS_ENABLED=false. */
export function startJobs(): void {
  if (env.isTest) {
    logger.debug('Background jobs are never started in tests');
    return;
  }
  if (!env.JOBS_ENABLED) {
    logger.info('Background jobs disabled (JOBS_ENABLED=false)');
    return;
  }
  if (started) return;
  started = true;
  abortController = new AbortController();
  for (const definition of jobs.values()) schedule(definition);
  logger.info({ jobs: [...jobs.keys()] }, 'Background jobs started');
}

/** Stops scheduling, waits for running jobs and closes the lock connection (graceful shutdown). */
export async function stopJobs(): Promise<void> {
  started = false;
  abortController.abort();
  for (const timer of timers.values()) clearInterval(timer);
  timers.clear();
  await Promise.allSettled([...running.values()]);
  const pending = lockClientPromise;
  lockClientPromise = null;
  if (pending) {
    await pending.then((client) => client.end()).catch(() => undefined);
  }
}

/** Registered jobs (for diagnostics). */
export function listJobs(): Array<{ name: string; everyMs: number }> {
  return [...jobs.values()].map(({ name, everyMs }) => ({ name, everyMs }));
}

/** Forgets every registered job (tests only). */
export function resetJobsForTests(): void {
  for (const timer of timers.values()) clearInterval(timer);
  timers.clear();
  jobs.clear();
  started = false;
}
