#!/usr/bin/env node
/**
 * npm run db:push:dev
 *
 * Pushes the current prisma/schema.prisma into the DEVELOPMENT database (DATABASE_URL from .env) under
 * the "db-push" lock. Used by feature teams after additive schema edits (no migration files - the
 * integrator squashes migrations at the end, ARCHITECTURE.md §9). Unlike db:push:test it does NOT accept
 * data loss: if Prisma reports that a change would drop data, fix the schema change instead.
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

import { BACKEND_ROOT } from './lib/test-db.mjs';

const prismaCli = join(BACKEND_ROOT, 'node_modules', 'prisma', 'build', 'index.js');
const lockedScript = join(BACKEND_ROOT, 'scripts', 'locked.mjs');
const result = spawnSync(process.execPath, [lockedScript, process.execPath, prismaCli, 'db', 'push', ...process.argv.slice(2).filter((a) => a !== '--accept-data-loss')], {
  cwd: BACKEND_ROOT,
  env: { ...process.env, LOCK_NAME: 'db-push' },
  stdio: 'inherit',
});
process.exit(result.status ?? 1);
