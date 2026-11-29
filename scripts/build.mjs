#!/usr/bin/env node
/**
 * npm run build → dist/server.js (the API, run with `npm start`) and dist/seed.js (production-safe
 * reference seed, run with `npm run db:seed:prod`).
 *
 * esbuild bundles our TypeScript (including the generated Prisma client, so run `npm run db:generate`
 * before building) into ESM for Node 22+. npm packages stay external: production needs the runtime
 * dependencies installed (`npm ci --omit=dev`). Type-checking is separate: `npm run typecheck`.
 */
import { rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { build } from 'esbuild';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outdir = join(root, 'dist');

await rm(outdir, { recursive: true, force: true });

const result = await build({
  absWorkingDir: root,
  entryPoints: { server: 'src/server.ts', seed: 'prisma/seed.ts' },
  outdir,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  packages: 'external',
  sourcemap: true,
  legalComments: 'none',
  logLevel: 'info',
  metafile: true,
});

const outputs = Object.entries(result.metafile.outputs)
  .filter(([file]) => file.endsWith('.js'))
  .map(([file, info]) => `${file} (${Math.round(info.bytes / 1024)} KiB)`);
console.log(`Built ${outputs.join(', ')}`);
