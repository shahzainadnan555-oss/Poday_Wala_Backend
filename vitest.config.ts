/**
 * Vitest configuration.
 *
 * - Tests run against a real PostgreSQL database named by TEST_DB_NAME (default podaywala_test), created
 *   and schema-synced by tests/setup/global-setup.ts. Use your own per slice:
 *     TEST_DB_NAME=podaywala_test_<slice> npm test -- tests/<module>
 * - Test FILES run one at a time (they share one database); each file is isolated (fresh modules).
 * - tests/setup/test-env.ts points the app at the test database before any app module loads.
 */
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    globalSetup: ['tests/setup/global-setup.ts'],
    setupFiles: ['tests/setup/test-env.ts'],
    pool: 'forks',
    fileParallelism: false,
    isolate: true,
    testTimeout: 30_000,
    hookTimeout: 120_000,
    teardownTimeout: 30_000,
  },
});
