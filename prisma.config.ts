/**
 * Prisma CLI configuration (Prisma 7). Loads `.env` so `prisma migrate`, `db push`, `studio` and the
 * seed command see DATABASE_URL. Variables already set in the shell win over `.env` (dotenv never
 * overrides), which is how `npm run db:push:test` targets the test database.
 */
import dotenv from 'dotenv';
import { defineConfig } from 'prisma/config';

dotenv.config({ quiet: true });

const databaseUrl = process.env.DATABASE_URL?.trim();

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
    seed: 'tsx prisma/seed.ts',
  },
  // Only needed by migrate / db push / studio; `prisma generate` works without a database.
  ...(databaseUrl ? { datasource: { url: databaseUrl } } : {}),
});
