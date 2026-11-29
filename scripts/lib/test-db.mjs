/**
 * Shared helpers for the test database (used by tests/setup/* and scripts/db-push-test.mjs).
 *
 * - The test database name comes from TEST_DB_NAME (default "podaywala_test"); it MUST contain "test"
 *   (a safety net: test helpers truncate every table).
 * - Server, user and password are taken from DATABASE_URL (shell or .env); only the database name changes.
 * - ensureTestDatabase() creates the database when missing, empties it and runs a plain `prisma db push`
 *   into it under the "db-push" lock (scripts/locked.mjs). With { ifChanged: true } the push is skipped
 *   when the database already has the current schema (hash stored as a database comment).
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import dotenv from 'dotenv';
import pg from 'pg';

export const BACKEND_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const DEFAULT_DATABASE_URL = 'postgresql://podaywala:podaywala_dev@localhost:5432/podaywala_dev';
const SCHEMA_COMMENT_PREFIX = 'poday-wala-schema:';

function dotenvValues() {
  const file = join(BACKEND_ROOT, '.env');
  if (!existsSync(file)) return {};
  return dotenv.parse(readFileSync(file));
}

/** The test database name (validated): TEST_DB_NAME from the shell, else from .env, else "podaywala_test". */
export function testDbName() {
  const name = (process.env.TEST_DB_NAME ?? '').trim() || (dotenvValues().TEST_DB_NAME ?? '').trim() || 'podaywala_test';
  if (!/^[a-z0-9_]{1,63}$/.test(name)) {
    throw new Error(`TEST_DB_NAME "${name}" must be lowercase letters, digits and underscores (max 63 characters)`);
  }
  if (!name.includes('test')) {
    throw new Error(`TEST_DB_NAME "${name}" must contain "test" - tests truncate every table of that database`);
  }
  return name;
}

function serverUrl() {
  const base = (process.env.TEST_DATABASE_SERVER_URL ?? '').trim() || (process.env.DATABASE_URL ?? '').trim() || dotenvValues().DATABASE_URL || DEFAULT_DATABASE_URL;
  return new URL(base);
}

/** Connection URL of the test database. */
export function testDatabaseUrl() {
  const url = serverUrl();
  url.pathname = `/${testDbName()}`;
  return url.toString();
}

/** Connection URL of the server's maintenance database (used to CREATE DATABASE). */
export function maintenanceDatabaseUrl() {
  const url = serverUrl();
  url.pathname = '/postgres';
  return url.toString();
}

/** Hash of the current Prisma schema (+ Prisma version) used to skip unnecessary pushes. */
export function schemaHash() {
  const schema = readFileSync(join(BACKEND_ROOT, 'prisma', 'schema.prisma'), 'utf8');
  let prismaVersion = 'unknown';
  try {
    prismaVersion = JSON.parse(readFileSync(join(BACKEND_ROOT, 'node_modules', 'prisma', 'package.json'), 'utf8')).version;
  } catch {
    /* ignore */
  }
  return createHash('sha256').update(`${prismaVersion}\n${schema}`).digest('hex').slice(0, 32);
}

async function withClient(connectionString, fn) {
  const client = new pg.Client({ connectionString, application_name: 'poday-wala-test-setup' });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end().catch(() => undefined);
  }
}

/**
 * Empties every table of the TEST database (the same thing resetDb() does before each test file), so a
 * schema push never has data to lose and never needs `--accept-data-loss` (which Prisma refuses to run
 * for AI agents without the user's consent). Only ever called for a database whose name contains "test".
 */
async function emptyTestDatabase(url) {
  const name = testDbName();
  await withClient(url, async (client) => {
    const current = await client.query('SELECT current_database() AS name');
    if (current.rows[0]?.name !== name || !name.includes('test')) throw new Error(`Refusing to empty non-test database ${current.rows[0]?.name}`);
    const tables = await client.query("SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'");
    if (tables.rowCount) {
      await client.query(`TRUNCATE TABLE ${tables.rows.map((row) => `"public"."${row.tablename}"`).join(', ')} RESTART IDENTITY CASCADE`);
    }
  });
}

function pushSchema(url, log) {
  log(`[test-db] pushing prisma/schema.prisma into ${testDbName()} ...`);
  const prismaCli = join(BACKEND_ROOT, 'node_modules', 'prisma', 'build', 'index.js');
  const lockedScript = join(BACKEND_ROOT, 'scripts', 'locked.mjs');
  const result = spawnSync(process.execPath, [lockedScript, process.execPath, prismaCli, 'db', 'push', '--url', url], {
    cwd: BACKEND_ROOT,
    env: { ...process.env, LOCK_NAME: 'db-push' },
    encoding: 'utf8',
  });
  if (result.status !== 0) {
    const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`.trim();
    throw new Error(
      `prisma db push into ${testDbName()} failed (exit ${result.status}):\n${output}\n\n` +
        `If Prisma reports a destructive change for this TEST database, drop it and run again (it is recreated automatically):\n` +
        `  /opt/homebrew/opt/postgresql@17/bin/dropdb -h localhost -U podaywala ${testDbName()}`,
    );
  }
}

/**
 * Creates the test database if needed and syncs the schema into it.
 * @param {{ ifChanged?: boolean, log?: (message: string) => void }} [options]
 * @returns {Promise<{ database: string, created: boolean, pushed: boolean }>}
 */
export async function ensureTestDatabase(options = {}) {
  const log = options.log ?? (() => undefined);
  const name = testDbName();
  const url = testDatabaseUrl();

  const created = await withClient(maintenanceDatabaseUrl(), async (client) => {
    const exists = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
    if (exists.rowCount) return false;
    try {
      await client.query(`CREATE DATABASE "${name}"`);
      log(`[test-db] created database ${name}`);
      return true;
    } catch (error) {
      if (error && error.code === '42P04') return false; // created concurrently
      throw error;
    }
  });

  const hash = schemaHash();
  if (options.ifChanged && !created) {
    const current = await withClient(maintenanceDatabaseUrl(), async (client) => {
      const res = await client.query("SELECT shobj_description(oid, 'pg_database') AS comment FROM pg_database WHERE datname = $1", [name]);
      return res.rows[0]?.comment ?? null;
    });
    if (current === `${SCHEMA_COMMENT_PREFIX}${hash}`) return { database: name, created, pushed: false };
  }

  if (!created) await emptyTestDatabase(url);
  pushSchema(url, log);
  await withClient(maintenanceDatabaseUrl(), (client) => client.query(`COMMENT ON DATABASE "${name}" IS '${SCHEMA_COMMENT_PREFIX}${hash}'`));
  return { database: name, created, pushed: true };
}
