import pg from 'pg';
import { afterAll, afterEach, describe, expect, it } from 'vitest';

import { lockKeyForJob, listJobs, registerJob, resetJobsForTests, runJobOnce, startJobs, stopJobs } from '../../src/lib/jobs';

describe('background jobs', () => {
  afterEach(() => {
    resetJobsForTests();
  });

  afterAll(async () => {
    await stopJobs();
  });

  it('runs a registered job once while holding its advisory lock', async () => {
    let runs = 0;
    registerJob('test.counter', 60_000, () => {
      runs += 1;
    });
    expect(await runJobOnce('test.counter')).toBe(true);
    expect(runs).toBe(1);
  });

  it('skips the run when another instance holds the lock', async () => {
    let runs = 0;
    registerJob('test.locked', 60_000, () => {
      runs += 1;
    });
    const other = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await other.connect();
    try {
      await other.query('SELECT pg_advisory_lock($1::bigint)', [lockKeyForJob('test.locked')]);
      expect(await runJobOnce('test.locked')).toBe(false);
      expect(runs).toBe(0);
      await other.query('SELECT pg_advisory_unlock($1::bigint)', [lockKeyForJob('test.locked')]);
      expect(await runJobOnce('test.locked')).toBe(true);
      expect(runs).toBe(1);
    } finally {
      await other.end();
    }
  });

  it('never overlaps a job with itself in one process', async () => {
    let release: () => void = () => undefined;
    registerJob('test.slow', 60_000, () => new Promise<void>((resolve) => (release = resolve)));
    const first = runJobOnce('test.slow');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await runJobOnce('test.slow')).toBe(false);
    release();
    expect(await first).toBe(true);
  });

  it('rejects duplicate names and too-short intervals', () => {
    registerJob('test.unique', 60_000, () => undefined);
    expect(() => registerJob('test.unique', 60_000, () => undefined)).toThrow('already registered');
    expect(() => registerJob('test.fast', 10, () => undefined)).toThrow('at least 1000 ms');
  });

  it('does not start jobs in tests', () => {
    registerJob('test.never', 1000, () => {
      throw new Error('must not run');
    });
    startJobs();
    expect(listJobs()).toEqual([{ name: 'test.never', everyMs: 1000 }]);
  });
});
