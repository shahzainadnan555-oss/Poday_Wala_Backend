/**
 * The owner's full lists for the six non-plant, non-paver categories (owner decisions 2026-11-26): outdoor tiling &
 * flooring, ground work, irrigation & water features, outdoor structures & decoration, gardening & landscape
 * maintenance, material carriage & transport. Every line is quote-only ("Request a quote on WhatsApp").
 * Run: npm run db:seed:catalogs [name ...]   (default: all; reuses the pavers importer, prisma/seed-pavers.ts)
 */
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { prisma } from '../src/lib/db';
import { logger } from '../src/lib/logger';
import { seedPavers } from './seed-pavers';

export const CATEGORY_CATALOGS: Readonly<Record<string, string>> = {
  tiling: 'outdoor-tiling-flooring',
  groundwork: 'groundwork-leveling',
  irrigation: 'irrigation-water-features',
  structures: 'outdoor-structures-decor',
  maintenance: 'garden-maintenance',
  transport: 'material-transport-delivery',
};

async function main(names: string[]): Promise<void> {
  for (const name of names.length > 0 ? names : Object.keys(CATEGORY_CATALOGS)) {
    const categorySlug = CATEGORY_CATALOGS[name];
    if (!categorySlug) throw new Error(`Unknown catalogue "${name}" - use one of ${Object.keys(CATEGORY_CATALOGS).join(', ')}`);
    const summary = await seedPavers(prisma, {
      catalogFile: resolve(process.cwd(), 'prisma', 'seed-data', `${name}-catalog.json`),
      categorySlug,
      photos: true,
    });
    logger.info({ name, sections: summary.sections, products: summary.products, services: summary.services }, 'Catalogue imported');
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main(process.argv.slice(2))
    .then(() => prisma.$disconnect())
    .catch(async (error: unknown) => {
      logger.error({ err: error }, 'Catalogue import failed');
      await prisma.$disconnect();
      process.exit(1);
    });
}
