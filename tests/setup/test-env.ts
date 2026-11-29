/**
 * Per-file test environment (Vitest `setupFiles`): runs before each test file imports any app module.
 *
 * Points DATABASE_URL at the test database, silences logs (set LOG_LEVEL=debug to see them), stores
 * uploads in a temporary folder, disables background jobs and relaxes the global rate limit (route-level
 * limits still apply, so they can be tested). Closes the Prisma pool after each file.
 */
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll } from 'vitest';

import { testDatabaseUrl, testDbName } from '../../scripts/lib/test-db.mjs';

process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = testDatabaseUrl();
process.env.DATABASE_POOL_MAX ??= '5';
if (!process.env.LOG_LEVEL || process.env.LOG_LEVEL === 'info') process.env.LOG_LEVEL = 'silent';
process.env.LOG_PRETTY = 'false';
process.env.STORAGE_DRIVER = 'local';
process.env.LOCAL_UPLOAD_DIR = join(tmpdir(), `poday-wala-test-uploads-${testDbName()}`);
process.env.JOBS_ENABLED = 'false';
// Tests must never send real emails/SMS, whatever the developer's .env selects (tests that cover a
// real adapter set these themselves).
process.env.EMAIL_PROVIDER = 'console';
process.env.SMS_PROVIDER = 'console';
process.env.RATE_LIMIT_GLOBAL_MAX = '100000';
process.env.PUBLIC_API_URL = 'http://localhost:4000';

afterAll(async () => {
  const { prisma } = await import('../../src/lib/db');
  await prisma.$disconnect();
});
