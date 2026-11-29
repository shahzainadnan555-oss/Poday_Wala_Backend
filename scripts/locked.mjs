#!/usr/bin/env node
/**
 * locked.mjs - run a command while holding a backend-wide filesystem lock.
 *
 * Several engineers/agents work in this repository at the same time. Two concurrent
 * `npm install` runs (or an install racing `prisma generate`) corrupt node_modules,
 * package-lock.json or src/generated/prisma. Every package install and client generation
 * MUST therefore go through this script:
 *
 *   node scripts/locked.mjs npm install some-package
 *   node scripts/locked.mjs npx prisma generate      (what `npm run db:generate` does)
 *
 * How it works
 * - The lock is a directory (`.locks/<name>.lock`) created with mkdir, which is atomic.
 * - While the command runs, the holder refreshes a heartbeat (owner.json mtime) every 15 s.
 * - A waiting process retries every ~2 s (with jitter) until it gets the lock or times out.
 * - A lock is stale (and is removed) when its heartbeat is older than 10 minutes, or when the
 *   holder process is gone (same machine only).
 * - The lock is always released when the command exits, fails to start, or is interrupted.
 *
 * Environment overrides
 *   LOCK_NAME        lock name (default "install" - installs and prisma generate share it)
 *   LOCK_TIMEOUT_MS  how long to wait for the lock before giving up (default 30 min)
 *   LOCK_STALE_MS    heartbeat age after which a lock is considered stale (default 10 min)
 */
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const lockName = (process.env.LOCK_NAME || 'install').replace(/[^a-z0-9._-]/gi, '_');
const locksDir = join(projectRoot, '.locks');
const lockDir = join(locksDir, `${lockName}.lock`);
const ownerFile = join(lockDir, 'owner.json');

const STALE_MS = Number(process.env.LOCK_STALE_MS) || 10 * 60 * 1000;
const TIMEOUT_MS = Number(process.env.LOCK_TIMEOUT_MS) || 30 * 60 * 1000;
const RETRY_MS = 2000;
const HEARTBEAT_MS = 15 * 1000;

const [command, ...args] = process.argv.slice(2);

if (!command) {
  console.error('Usage: node scripts/locked.mjs <command> [...args]');
  console.error('Example: node scripts/locked.mjs npm install some-package');
  process.exit(64);
}

const log = (message) => console.error(`[locked] ${message}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readOwner() {
  try {
    return JSON.parse(readFileSync(ownerFile, 'utf8'));
  } catch {
    return null;
  }
}

/** Milliseconds since the holder last refreshed its heartbeat (0 if the lock vanished). */
function heartbeatAgeMs() {
  for (const path of [ownerFile, lockDir]) {
    try {
      return Date.now() - statSync(path).mtimeMs;
    } catch {
      /* try the next candidate */
    }
  }
  return 0;
}

function isProcessAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to another user.
    return Boolean(error && error.code === 'EPERM');
  }
}

/** Returns a human-readable reason when the current lock is stale, otherwise null. */
function staleReason() {
  const owner = readOwner();
  if (owner && owner.host === hostname() && !isProcessAlive(owner.pid)) {
    return `holder pid ${owner.pid} is no longer running`;
  }
  const age = heartbeatAgeMs();
  if (age > STALE_MS) return `no heartbeat for ${Math.round(age / 1000)} s`;
  return null;
}

function tryAcquire() {
  mkdirSync(locksDir, { recursive: true });
  try {
    mkdirSync(lockDir);
  } catch (error) {
    if (error && error.code === 'EEXIST') return false;
    throw error;
  }
  writeFileSync(
    ownerFile,
    JSON.stringify(
      {
        pid: process.pid,
        host: hostname(),
        command: [command, ...args].join(' '),
        cwd: process.cwd(),
        startedAt: new Date().toISOString(),
      },
      null,
      2,
    ),
  );
  return true;
}

let held = false;
let heartbeat = null;

function release() {
  if (heartbeat) clearInterval(heartbeat);
  heartbeat = null;
  if (!held) return;
  held = false;
  try {
    rmSync(lockDir, { recursive: true, force: true });
  } catch (error) {
    log(`could not remove lock: ${error.message}`);
  }
}

async function acquire() {
  const startedWaiting = Date.now();
  let announced = false;
  for (;;) {
    if (tryAcquire()) {
      held = true;
      heartbeat = setInterval(() => {
        const now = new Date();
        try {
          utimesSync(ownerFile, now, now);
        } catch {
          /* lock removed externally; nothing to refresh */
        }
      }, HEARTBEAT_MS);
      heartbeat.unref();
      return;
    }

    const reason = staleReason();
    if (reason) {
      log(`removing stale lock "${lockName}" (${reason})`);
      rmSync(lockDir, { recursive: true, force: true });
      continue;
    }

    if (Date.now() - startedWaiting > TIMEOUT_MS) {
      const owner = readOwner();
      log(
        `timed out after ${Math.round(TIMEOUT_MS / 1000)} s waiting for lock "${lockName}"` +
          (owner ? ` held by pid ${owner.pid} (${owner.command})` : ''),
      );
      process.exit(75);
    }

    if (!announced) {
      const owner = readOwner();
      log(
        `waiting for lock "${lockName}"` +
          (owner ? ` held by pid ${owner.pid}: ${owner.command} (since ${owner.startedAt})` : ''),
      );
      announced = true;
    }
    await sleep(RETRY_MS + Math.floor(Math.random() * 750));
  }
}

await acquire();
log(`lock "${lockName}" acquired, running: ${[command, ...args].join(' ')}`);

const child = spawn(command, args, {
  stdio: 'inherit',
  cwd: process.cwd(),
  env: process.env,
  shell: process.platform === 'win32',
});

const forward = (signal) => {
  if (child.exitCode === null) child.kill(signal);
};
process.on('SIGINT', () => forward('SIGINT'));
process.on('SIGTERM', () => forward('SIGTERM'));
process.on('exit', release);

child.on('error', (error) => {
  log(`failed to start "${command}": ${error.message}`);
  release();
  process.exit(127);
});

child.on('exit', (code, signal) => {
  release();
  if (signal) {
    log(`command terminated by ${signal}`);
    process.exit(1);
  }
  process.exit(code ?? 1);
});
