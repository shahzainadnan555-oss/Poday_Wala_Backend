/**
 * Vitest global setup (runs once per `npm test`, before any test file):
 * creates the test database (TEST_DB_NAME, default podaywala_test) when missing and pushes the current
 * Prisma schema into it when the schema changed since the last run.
 */
import { ensureTestDatabase, testDbName } from '../../scripts/lib/test-db.mjs';

export default async function globalSetup(): Promise<void> {
  const started = Date.now();
  const result = await ensureTestDatabase({ ifChanged: true, log: (message) => console.log(message) });
  if (result.pushed) {
    console.log(`[test-db] ${testDbName()} ready (schema synced in ${Date.now() - started} ms)`);
  }
}
