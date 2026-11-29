/**
 * Service photo (Service.imageMediaId): admin set / replace / remove with the staff-upload rule, `imageUrl` on the
 * public service DTOs, the media "in use" rule, and the idempotent Pixabay photo import (prisma/apply-pixabay-photos.ts).
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { applyPixabayPhotos, PHOTO_SOURCE_NOTE_MARKER } from '../../prisma/apply-pixabay-photos';
import { prisma, type User } from '../../src/lib/db';
import { saveUpload } from '../../src/modules/media/service';
import { buildTestApp, createProduct, createUser, getCategory, resetDb } from '../helpers';
import { createHouse } from '../helpers/factories';
import { makeJpeg } from '../helpers/files';
import { Api, createStaff, uploadMedia } from './helpers';

type AdminService = { id: string; image: { mediaId: string; url: string } | null; imageUrl: string | null };

describe('service photo', () => {
  let app: FastifyInstance;
  let api: Api;
  let catalog: User;
  let house: Awaited<ReturnType<typeof createHouse>>;

  beforeAll(async () => {
    app = await buildTestApp();
    api = new Api(app);
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetDb();
    house = await createHouse();
    catalog = await createStaff(['CATALOG']);
  });

  it('lets CATALOG staff set, replace and remove a service photo; customers get imageUrl', async () => {
    const pavers = await getCategory('pavers-hard-landscaping');
    const first = await uploadMedia(app, catalog, 'PRODUCT_IMAGE');
    const created = await api.ok<AdminService>(catalog, 'POST', '/api/v1/admin/catalog/services', { categoryId: pavers.id, name: 'Photo test laying', imageMediaId: first }, 201);
    expect(created.image?.mediaId).toBe(first);
    expect(created.imageUrl).toMatch(/\/media\//);

    const publicDetail = await app.inject({ method: 'GET', url: `/api/v1/catalog/services/${created.id}` });
    expect(publicDetail.statusCode).toBe(200);
    expect(publicDetail.json().service.imageUrl).toBe(created.imageUrl);

    // Attached media cannot be deleted (onDelete Restrict + isMediaAttached).
    const inUse = await api.call(catalog, 'DELETE', `/api/v1/media/${first}`);
    expect(inUse.statusCode).toBe(409);

    // Someone else's upload or a wrong kind is refused.
    const customer = await createUser();
    const foreign = await uploadMedia(app, customer, 'PRODUCT_IMAGE');
    const refused = await api.call(catalog, 'PATCH', `/api/v1/admin/catalog/services/${created.id}`, { imageMediaId: foreign });
    expect(refused.statusCode).toBe(400);
    expect(refused.json().error.details.fields.imageMediaId).toBeDefined();
    const avatar = await uploadMedia(app, catalog, 'AVATAR');
    expect((await api.call(catalog, 'PATCH', `/api/v1/admin/catalog/services/${created.id}`, { imageMediaId: avatar })).statusCode).toBe(400);

    // Another staff member's upload replaces it; null removes it.
    const colleague = await createStaff(['CATALOG']);
    const second = await uploadMedia(app, colleague, 'PRODUCT_IMAGE');
    const replaced = await api.ok<AdminService>(catalog, 'PATCH', `/api/v1/admin/catalog/services/${created.id}`, { imageMediaId: second });
    expect(replaced.image?.mediaId).toBe(second);
    const removed = await api.ok<AdminService>(catalog, 'PATCH', `/api/v1/admin/catalog/services/${created.id}`, { imageMediaId: null });
    expect(removed).toMatchObject({ image: null, imageUrl: null });
    const after = await app.inject({ method: 'GET', url: `/api/v1/catalog/services/${created.id}` });
    expect(after.json().service.imageUrl).toBeNull();
    expect((await api.call(catalog, 'DELETE', `/api/v1/media/${first}`)).statusCode).toBe(204);
  });

  it('applies Pixabay photos idempotently: replaces product photos, clears unpicked ones, sets service photos', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pw-pixabay-'));
    try {
      const pavers = await getCategory('pavers-hard-landscaping');
      const picked = await createProduct({ supplierId: house.storeId, name: 'Test Snake Plant' });
      await prisma.product.update({ where: { id: picked.id }, data: { slug: 'test-snake-plant' } });
      const bare = await createProduct({ supplierId: house.storeId, name: 'Test Bare Plant' });
      await prisma.product.update({ where: { id: bare.id }, data: { slug: 'test-bare-plant' } });
      const service = await prisma.service.create({ data: { categoryId: pavers.id, slug: 'test-section-test-laying', name: 'Test laying' } });
      for (const product of [picked, bare]) {
        const old = await saveUpload({ ownerUserId: house.userId, kind: 'PRODUCT_IMAGE', visibility: 'PUBLIC', buffer: await makeJpeg() });
        await prisma.productImage.create({ data: { productId: product.id, mediaId: old.id } });
      }

      await writeFile(join(dir, 'test-snake.jpg'), await makeJpeg({ width: 120, height: 90 }));
      await writeFile(join(dir, 'test-section--test-laying.jpg'), await makeJpeg({ width: 90, height: 120 }));
      const page = 'https://pixabay.com/photos/test-1/';
      await writeFile(
        join(dir, 'manifest.json'),
        JSON.stringify({
          'test-snake': { file: 'test-snake.jpg', pixabayPage: page, pixabayId: 1, user: 'tester' },
          'test-section--test-laying': { file: 'test-section--test-laying.jpg', pixabayPage: 'https://pixabay.com/photos/test-2/', pixabayId: 2, user: 'tester' },
        }),
      );
      const plantFile = join(dir, 'plants.json');
      const paversFile = join(dir, 'pavers.json');
      await writeFile(plantFile, JSON.stringify([{ key: 'test-snake', name: 'Test Snake Plant' }, { key: 'test-bare', name: 'Test Bare Plant' }]));
      await writeFile(paversFile, JSON.stringify([{ key: 'test-section--test-laying', kind: 'service' }]));
      const options = { dir, plantCatalogFile: plantFile, paversCatalogFile: paversFile };

      const first = await applyPixabayPhotos(prisma, options);
      expect(first).toMatchObject({
        products: { updated: 1, unchanged: 0, cleared: 1 },
        services: { updated: 1, unchanged: 0 },
        oldProductImagesRemoved: 2,
        oldMediaDeleted: 2,
        uploads: 2,
      });
      const images = await prisma.productImage.findMany({ where: { productId: picked.id }, include: { media: true } });
      expect(images).toHaveLength(1);
      expect(images[0]).toMatchObject({ alt: 'Test Snake Plant', media: { kind: 'PRODUCT_IMAGE', visibility: 'PUBLIC', width: 120 } });
      expect(await prisma.productImage.count({ where: { productId: bare.id } })).toBe(0);
      const note = await prisma.adminNote.findFirstOrThrow({ where: { entityType: 'Product', entityId: picked.id } });
      expect(note.body.startsWith(PHOTO_SOURCE_NOTE_MARKER)).toBe(true);
      expect(note.body).toContain(page);
      const withPhoto = await app.inject({ method: 'GET', url: `/api/v1/catalog/services/${service.id}` });
      expect(withPhoto.json().service.imageUrl).toMatch(/\/media\//);

      const second = await applyPixabayPhotos(prisma, options);
      expect(second).toMatchObject({
        products: { updated: 0, unchanged: 1, cleared: 0 },
        services: { updated: 0, unchanged: 1 },
        oldProductImagesRemoved: 0,
        oldMediaDeleted: 0,
        uploads: 0,
        notes: { created: 0, updated: 0, removed: 0 },
      });
      expect(await prisma.productImage.findMany({ where: { productId: picked.id }, select: { mediaId: true } })).toEqual([{ mediaId: images[0]!.mediaId }]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
