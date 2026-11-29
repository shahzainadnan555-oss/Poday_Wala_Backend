/**
 * Test database helpers.
 *
 *   beforeEach(async () => { await resetDb(); });   // empty database + reference data (categories, cities, ...)
 */
import { seedReference } from '../../prisma/seed';
import { prisma } from '../../src/lib/db';
import { invalidateHouseCache } from '../../src/lib/house';
import { invalidateSettingsCache } from '../../src/lib/settings';

let cachedTables: string[] | null = null;

async function tableNames(): Promise<string[]> {
  if (!cachedTables) {
    const rows = await prisma.$queryRaw<Array<{ tablename: string }>>`
      SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
    cachedTables = rows.map((row) => row.tablename);
  }
  return cachedTables;
}

/** Truncates every table of the TEST database (refuses any database whose name lacks "test"). */
export async function truncateAll(): Promise<void> {
  const [current] = await prisma.$queryRaw<Array<{ name: string }>>`SELECT current_database() AS name`;
  if (!current?.name.includes('test')) throw new Error(`Refusing to truncate non-test database "${current?.name}"`);
  const tables = await tableNames();
  if (tables.length > 0) {
    await prisma.$executeRawUnsafe(`TRUNCATE TABLE ${tables.map((t) => `"public"."${t}"`).join(', ')} RESTART IDENTITY CASCADE`);
  }
  invalidateSettingsCache();
  invalidateHouseCache();
}

/** Empties the database and re-creates the reference data (seedReference). */
export async function resetDb(): Promise<void> {
  await truncateAll();
  await seedReference(prisma);
}

export { prisma };
