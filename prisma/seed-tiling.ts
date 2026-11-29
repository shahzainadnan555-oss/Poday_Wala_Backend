/**
 * Outdoor Tiling & Flooring catalogue (owner decision 2026-11-26): the owner's 22 sections - tiles & materials,
 * installation, rooftop / balcony / stairs / patio / garden / poolside / driveway / commercial flooring, natural stone,
 * decking, wall cladding, base preparation, waterproofing, drainage, grouting, repair, finishing, accessories, safety
 * flooring and consultation. Every line is quote-only ("Get quote on WhatsApp" → the quote form → WhatsApp).
 * Run: npm run db:seed:tiling   (reuses the pavers importer, prisma/seed-pavers.ts, with another category + file)
 */
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { prisma } from '../src/lib/db';
import { logger } from '../src/lib/logger';
import { seedPavers } from './seed-pavers';

export const TILING_CATEGORY = 'outdoor-tiling-flooring';

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  seedPavers(prisma, { catalogFile: resolve(process.cwd(), 'prisma', 'seed-data', 'tiling-catalog.json'), categorySlug: TILING_CATEGORY, photos: true })
    .then((summary) => {
      logger.info(summary, 'Outdoor tiling catalogue imported');
      return prisma.$disconnect();
    })
    .catch(async (error: unknown) => {
      logger.error({ err: error }, 'Outdoor tiling catalogue import failed');
      await prisma.$disconnect();
      process.exit(1);
    });
}
