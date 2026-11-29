#!/usr/bin/env node
/**
 * npm run db:push:test
 *
 * Creates the test database named by TEST_DB_NAME (default "podaywala_test") if it does not exist and
 * pushes the current prisma/schema.prisma into it (plain `prisma db push` after emptying the test database, serialised with
 * the "db-push" lock). `npm test` does this automatically (only when the schema changed); run this after
 * editing the schema if you want to sync explicitly.
 *
 *   TEST_DB_NAME=podaywala_test_catalog npm run db:push:test
 *   npm run db:push:test -- --if-changed     (skip when already in sync)
 */
import { ensureTestDatabase } from './lib/test-db.mjs';

try {
  const result = await ensureTestDatabase({ ifChanged: process.argv.includes('--if-changed'), log: (m) => console.log(m) });
  console.log(
    result.pushed
      ? `[test-db] ${result.database} is in sync with prisma/schema.prisma`
      : `[test-db] ${result.database} already had the current schema - nothing to do`,
  );
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
