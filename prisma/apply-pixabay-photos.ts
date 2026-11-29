/**
 * Pixabay catalogue photos - puts the owner's chosen Pixabay photo on every plant / pavers catalogue item.
 * Run: npm run db:photos:pixabay   (after db:seed:plants and db:seed:pavers)
 *
 * Data: prisma/seed-data/pixabay-photos/manifest.json = { <catalogue key>: { file, pixabayPage, pixabayId, user,
 * license } } with the JPEGs (≤ 1200 px, already resized) next to it as <key>.jpg. picked.json in the same folder
 * is the original pick list (kept for reference; its absolute paths are not used).
 *
 * Catalogue keys → records (the same matching as the importers):
 *   - plant (prisma/seed-data/plant-catalog.json)      → Product of the house store, slug = slugify(name)
 *   - pavers product / accessory (pavers-catalog.json) → Product of the house store, slug = slugify(key)
 *   - pavers service / pattern                         → Service, slug = slugify(key)
 *   - "svc:<slug>" (standard services, e.g. Tree planting) → Service with that slug
 *
 * Owner decision 2026-11-24: every catalogue photo comes from Pixabay; 2026-11-25: Wikimedia Commons photos
 * (manifest source "Wikimedia Commons", with the licence credit in `credit`) fill the items Pixabay has none for. So:
 *   - picked product: its photos are REPLACED by the Pixabay photo (one ProductImage, sortOrder 0, alt = name);
 *   - plant / pavers product without a pick: its photos are removed (no photo → neutral placeholder in the app);
 *   - picked service: Service.imageMediaId = the Pixabay photo; a catalogue service without a pick has its photo removed.
 * Removed photos follow the media module's rules: the ProductImage row goes, and the MediaAsset (+ stored file) is
 * deleted with deleteMedia() only when nothing else references it (isMediaAttached); otherwise it stays.
 * The Pixabay page of each product photo is recorded in a staff-only product note ("[Photo source] …").
 *
 * Idempotent: a record whose only photo already has the same bytes (sha256 of the re-encoded image) is left
 * alone, and an earlier upload with the same bytes is reused instead of uploading again. Safe to re-run.
 * Uploads go through saveUpload (kind PRODUCT_IMAGE, PUBLIC), owned by the house user (src/lib/house.ts).
 */
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { sha256 } from '../src/lib/crypto';
import { prisma, type PrismaClientInstance } from '../src/lib/db';
import { ensureHouse, HOUSE_STORE_SLUG } from '../src/lib/house';
import { logger } from '../src/lib/logger';
import { deleteMedia, isMediaAttached, processImage, saveUpload } from '../src/modules/media/service';
import { slugify } from './seed-data/reference';

export const PIXABAY_PHOTO_DIR = resolve(process.cwd(), 'prisma', 'seed-data', 'pixabay-photos');
/** Body prefix of the staff-only product note that records where the photo comes from. */
export const PHOTO_SOURCE_NOTE_MARKER = '[Photo source]';
/** Manifest key prefix for a standard service addressed by its slug ("svc:tree-planting"). */
export const SERVICE_KEY_PREFIX = 'svc:';

export interface PixabayPhoto {
  /** File name inside the pixabay-photos folder (<key>.jpg). */
  file: string;
  pixabayPage: string;
  pixabayId: number;
  /** Pixabay user name (or Wikimedia Commons author) of the photographer. */
  user: string;
  license?: string;
  /** Where the photo comes from (default Pixabay). Owner decision 2026-11-25: Wikimedia Commons fills the gaps. */
  /** e.g. 'Pixabay' (default), 'Wikimedia Commons', 'Flickr' (Openverse round). */
  source?: string;
  /**
   * Public credit the licence requires next to the photo (CC BY / CC BY-SA Commons photos), stored on the
   * MediaAsset and shown under the photo in the app. Absent = no credit needed.
   */
  credit?: string;
}

/** Reads manifest.json of the pixabay-photos folder ({} when the folder is missing). */
export async function loadPixabayManifest(dir: string = PIXABAY_PHOTO_DIR): Promise<Record<string, PixabayPhoto>> {
  const file = resolve(dir, 'manifest.json');
  if (!existsSync(file)) return {};
  return JSON.parse(await readFile(file, 'utf8')) as Record<string, PixabayPhoto>;
}

/** Path of the Pixabay photo for a catalogue key, or null when there is none. */
export function pixabayPhotoFile(key: string, manifest: Record<string, PixabayPhoto>, dir: string = PIXABAY_PHOTO_DIR): string | null {
  const entry = manifest[key];
  if (!entry) return null;
  const file = resolve(dir, entry.file);
  return existsSync(file) ? file : null;
}

export function photoSourceNote(photo: PixabayPhoto): string {
  if (photo.source && photo.source !== 'Pixabay') {
    return `${PHOTO_SOURCE_NOTE_MARKER} (staff only) ${photo.source} photo by ${photo.user} - ${photo.pixabayPage} (${photo.license ?? 'see the file page'})`;
  }
  return `${PHOTO_SOURCE_NOTE_MARKER} (staff only) Pixabay image #${photo.pixabayId} by ${photo.user} - ${photo.pixabayPage} (${photo.license ?? 'Pixabay Content License'})`;
}

interface Target {
  key: string;
  type: 'product' | 'service';
  slug: string;
}

export interface PixabaySummary {
  picks: number;
  products: { updated: number; unchanged: number; cleared: number; missing: string[] };
  services: { updated: number; unchanged: number; missing: string[] };
  /** ProductImage rows removed (old photos taken off products). */
  oldProductImagesRemoved: number;
  /** Old MediaAssets deleted because nothing referenced them any more. */
  oldMediaDeleted: number;
  /** Old MediaAssets kept because something else still references them. */
  oldMediaKept: number;
  uploads: number;
  reusedUploads: number;
  notes: { created: number; updated: number; removed: number };
  unknownKeys: string[];
  missingFiles: string[];
}

export async function applyPixabayPhotos(
  db: PrismaClientInstance = prisma,
  options: { dir?: string; plantCatalogFile?: string; paversCatalogFile?: string } = {},
): Promise<PixabaySummary> {
  const dir = options.dir ?? PIXABAY_PHOTO_DIR;
  const seedData = resolve(process.cwd(), 'prisma', 'seed-data');
  const manifest = await loadPixabayManifest(dir);
  const plants = JSON.parse(await readFile(options.plantCatalogFile ?? resolve(seedData, 'plant-catalog.json'), 'utf8')) as Array<{ key: string; name: string }>;
  const pavers = JSON.parse(await readFile(options.paversCatalogFile ?? resolve(seedData, 'pavers-catalog.json'), 'utf8')) as Array<{ key: string; kind: string }>;
  // Outdoor tiling & flooring (owner decision 2026-11-26) - same key → slug rules as pavers.
  // ... and the other quote categories (owner lists 2026-11-26): ground work, irrigation, structures, maintenance, transport.
  const tiling: Array<{ key: string; kind: string }> = [];
  for (const name of ['tiling', 'groundwork', 'irrigation', 'structures', 'maintenance', 'transport']) {
    const file = resolve(seedData, `${name}-catalog.json`);
    if (existsSync(file)) tiling.push(...(JSON.parse(await readFile(file, 'utf8')) as Array<{ key: string; kind: string }>));
  }
  const house = await ensureHouse(db);

  const targets: Target[] = [
    ...plants.map((plant) => ({ key: plant.key, type: 'product' as const, slug: slugify(plant.name) })),
    ...[...pavers, ...tiling].map((entry) => ({ key: entry.key, type: entry.kind === 'product' || entry.kind === 'accessory' ? ('product' as const) : ('service' as const), slug: slugify(entry.key) })),
    // Standard services outside the catalogue files (e.g. "Tree planting"): manifest key "svc:<service slug>".
    ...Object.keys(manifest)
      .filter((key) => key.startsWith(SERVICE_KEY_PREFIX))
      .map((key) => ({ key, type: 'service' as const, slug: key.slice(SERVICE_KEY_PREFIX.length) })),
  ];
  const known = new Set(targets.map((target) => target.key));

  const summary: PixabaySummary = {
    picks: Object.keys(manifest).length,
    products: { updated: 0, unchanged: 0, cleared: 0, missing: [] },
    services: { updated: 0, unchanged: 0, missing: [] },
    oldProductImagesRemoved: 0,
    oldMediaDeleted: 0,
    oldMediaKept: 0,
    uploads: 0,
    reusedUploads: 0,
    notes: { created: 0, updated: 0, removed: 0 },
    unknownKeys: Object.keys(manifest).filter((key) => !known.has(key)),
    missingFiles: [],
  };

  const productSlugs = targets.filter((target) => target.type === 'product').map((target) => target.slug);
  const serviceSlugs = targets.filter((target) => target.type === 'service').map((target) => target.slug);
  const [products, services] = await Promise.all([
    db.product.findMany({
      where: { supplierId: house.storeId, slug: { in: productSlugs } },
      select: { id: true, slug: true, name: true, images: { select: { mediaId: true, media: { select: { sha256: true } } } } },
    }),
    db.service.findMany({ where: { slug: { in: serviceSlugs } }, select: { id: true, slug: true, name: true, imageMediaId: true, imageMedia: { select: { sha256: true } } } }),
  ]);
  const productBySlug = new Map(products.map((row) => [row.slug, row]));
  const serviceBySlug = new Map(services.map((row) => [row.slug, row]));

  /** Deletes media that nothing references any more (media module rule); keeps the rest. */
  const releaseMedia = async (mediaIds: readonly string[]) => {
    for (const mediaId of new Set(mediaIds)) {
      const media = await db.mediaAsset.findUnique({ where: { id: mediaId } });
      if (!media) continue;
      if (await isMediaAttached(mediaId, db)) {
        summary.oldMediaKept += 1;
        continue;
      }
      try {
        await deleteMedia(media);
        summary.oldMediaDeleted += 1;
      } catch (error) {
        logger.warn({ err: error, mediaId }, 'Old photo kept (still in use)');
        summary.oldMediaKept += 1;
      }
    }
  };

  /** The house user's PUBLIC PRODUCT_IMAGE upload with these bytes, uploading the file when there is none. */
  const mediaFor = async (buffer: Buffer, hash: string): Promise<string> => {
    const existing = await db.mediaAsset.findFirst({
      where: { sha256: hash, kind: 'PRODUCT_IMAGE', visibility: 'PUBLIC', ownerUserId: house.userId },
      orderBy: { createdAt: 'asc' },
      select: { id: true },
    });
    if (existing) {
      summary.reusedUploads += 1;
      return existing.id;
    }
    const media = await saveUpload({ ownerUserId: house.userId, kind: 'PRODUCT_IMAGE', visibility: 'PUBLIC', buffer });
    summary.uploads += 1;
    return media.id;
  };

  const upsertNote = async (productId: string, body: string | null) => {
    const note = await db.adminNote.findFirst({
      where: { entityType: 'Product', entityId: productId, body: { startsWith: PHOTO_SOURCE_NOTE_MARKER } },
      select: { id: true, body: true },
    });
    if (body === null) {
      if (note) {
        await db.adminNote.delete({ where: { id: note.id } });
        summary.notes.removed += 1;
      }
    } else if (!note) {
      await db.adminNote.create({ data: { entityType: 'Product', entityId: productId, authorUserId: house.userId, body } });
      summary.notes.created += 1;
    } else if (note.body !== body) {
      await db.adminNote.update({ where: { id: note.id }, data: { body } });
      summary.notes.updated += 1;
    }
  };

  /** Keeps the photo's public credit (licence attribution) on its MediaAsset in step with the manifest. */
  const syncCredit = async (mediaId: string, credit: string | null) => {
    const media = await db.mediaAsset.findUnique({ where: { id: mediaId }, select: { credit: true } });
    if (media && media.credit !== credit) await db.mediaAsset.update({ where: { id: mediaId }, data: { credit } });
  };

  for (const target of targets) {
    const photo = manifest[target.key];
    const file = photo ? pixabayPhotoFile(target.key, manifest, dir) : null;
    if (photo && !file) summary.missingFiles.push(target.key);

    if (target.type === 'product') {
      const product = productBySlug.get(target.slug);
      if (!product) {
        if (photo) summary.products.missing.push(target.key);
        continue;
      }
      const oldMediaIds = product.images.map((image) => image.mediaId);
      if (!photo || !file) {
        // No Pixabay photo: the owner wants no non-Pixabay catalogue photos → remove any old photo.
        if (product.images.length > 0) {
          summary.oldProductImagesRemoved += (await db.productImage.deleteMany({ where: { productId: product.id } })).count;
          summary.products.cleared += 1;
          await releaseMedia(oldMediaIds);
        }
        await upsertNote(product.id, null);
        continue;
      }
      const buffer = await readFile(file);
      const hash = sha256((await processImage(buffer)).buffer);
      await upsertNote(product.id, photoSourceNote(photo));
      if (product.images.length === 1 && product.images[0]!.media.sha256 === hash) {
        await syncCredit(product.images[0]!.mediaId, photo.credit ?? null);
        summary.products.unchanged += 1;
        continue;
      }
      const mediaId = await mediaFor(buffer, hash);
      await syncCredit(mediaId, photo.credit ?? null);
      const removed = await db.$transaction(async (tx) => {
        const { count } = await tx.productImage.deleteMany({ where: { productId: product.id } });
        await tx.productImage.create({ data: { productId: product.id, mediaId, sortOrder: 0, alt: product.name } });
        return count;
      });
      summary.oldProductImagesRemoved += oldMediaIds.includes(mediaId) ? removed - 1 : removed;
      summary.products.updated += 1;
      await releaseMedia(oldMediaIds.filter((id) => id !== mediaId));
      continue;
    }

    // Services: a picked photo replaces the old one; a catalogue service with no pick loses its photo (owner rule
    // 2026-11-26: every photo is unique - a photo dropped as a repeat or as inaccurate must not stay on the service).
    if (!photo || !file) {
      const unpicked = serviceBySlug.get(target.slug);
      if (unpicked?.imageMediaId) {
        await db.service.update({ where: { id: unpicked.id }, data: { imageMediaId: null } });
        summary.services.updated += 1;
        await releaseMedia([unpicked.imageMediaId]);
      }
      continue;
    }
    const service = serviceBySlug.get(target.slug);
    if (!service) {
      summary.services.missing.push(target.key);
      continue;
    }
    const buffer = await readFile(file);
    const hash = sha256((await processImage(buffer)).buffer);
    if (service.imageMedia?.sha256 === hash) {
      if (service.imageMediaId) await syncCredit(service.imageMediaId, photo.credit ?? null);
      summary.services.unchanged += 1;
      continue;
    }
    const mediaId = await mediaFor(buffer, hash);
    await syncCredit(mediaId, photo.credit ?? null);
    await db.service.update({ where: { id: service.id }, data: { imageMediaId: mediaId } });
    summary.services.updated += 1;
    if (service.imageMediaId && service.imageMediaId !== mediaId) await releaseMedia([service.imageMediaId]);
  }
  return summary;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  applyPixabayPhotos()
    .then(async (summary) => {
      logger.info(summary, 'Pixabay photos applied');
      const housePhotos = await prisma.product.count({ where: { supplier: { slug: HOUSE_STORE_SLUG }, images: { some: {} } } });
      const serviceWithPhotos = await prisma.service.count({ where: { imageMediaId: { not: null } } });
      logger.info({ houseProductsWithPhotos: housePhotos, servicesWithPhotos: serviceWithPhotos }, 'Photo counts');
      return prisma.$disconnect();
    })
    .catch(async (error: unknown) => {
      logger.error({ err: error }, 'Pixabay photo import failed');
      await prisma.$disconnect();
      process.exit(1);
    });
}
