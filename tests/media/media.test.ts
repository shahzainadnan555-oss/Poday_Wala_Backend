import type { FastifyInstance } from 'fastify';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { sha256 } from '../../src/lib/crypto';
import { prisma, type User } from '../../src/lib/db';
import { signMediaUrl } from '../../src/lib/storage';
import { authHeaders, buildTestApp, createUser, makeGif, makeJpeg, makePng, multipart, randomFile, resetDb } from '../helpers';

type MediaDTO = { id: string; url: string; mimeType: string; width: number; height: number; size: number; kind: string };

describe('media', () => {
  let app: FastifyInstance;
  let owner: User;
  let ownerHeaders: { authorization: string };

  beforeAll(async () => {
    await resetDb();
    app = await buildTestApp();
    owner = await createUser();
    ownerHeaders = await authHeaders(owner);
  });

  afterAll(async () => {
    await app.close();
  });

  async function upload(fields: Record<string, string>, data: Buffer, contentType = 'image/jpeg', headers = ownerHeaders) {
    const body = multipart(fields, { filename: 'photo', contentType, data });
    return app.inject({ method: 'POST', url: '/api/v1/media', payload: body.payload, headers: { ...body.headers, ...headers } });
  }

  /** Fetches a media URL through the app (URLs are absolute: http://localhost:4000/...). */
  function fetchUrl(url: string) {
    const { pathname, search } = new URL(url);
    return app.inject({ method: 'GET', url: `${pathname}${search}` });
  }

  describe('POST /api/v1/media', () => {
    it('re-encodes a JPEG: max 2560 px, metadata (EXIF/GPS) stripped, stored and served', async () => {
      const res = await upload({ kind: 'PROJECT_PHOTO' }, await makeJpeg({ width: 3000, height: 2000, withGps: true }));
      expect(res.statusCode).toBe(201);
      const dto = res.json<MediaDTO>();
      expect(Object.keys(dto).sort()).toEqual(['height', 'id', 'kind', 'mimeType', 'size', 'url', 'width']);
      expect(dto).toMatchObject({ kind: 'PROJECT_PHOTO', mimeType: 'image/jpeg', width: 2560, height: 1707 });

      const row = await prisma.mediaAsset.findUniqueOrThrow({ where: { id: dto.id } });
      expect(row.ownerUserId).toBe(owner.id);
      expect(row.visibility).toBe('PRIVATE'); // PROJECT_PHOTO is always private
      expect(row.storageKey).toMatch(/^[a-f0-9]{32}\.jpg$/);

      const file = await fetchUrl(dto.url);
      expect(file.statusCode).toBe(200);
      expect(file.headers['content-type']).toBe('image/jpeg');
      expect(sha256(file.rawPayload)).toBe(row.sha256);
      const metadata = await sharp(file.rawPayload).metadata();
      expect(metadata.width).toBe(2560);
      expect(metadata.exif).toBeUndefined();
    });

    it('applies the EXIF orientation before stripping it', async () => {
      const res = await upload({ kind: 'AVATAR' }, await makeJpeg({ width: 64, height: 32, orientation: 6 }));
      expect(res.statusCode).toBe(201);
      expect(res.json<MediaDTO>()).toMatchObject({ width: 32, height: 64 });
    });

    it('keeps transparency as WebP and converts opaque PNG to JPEG', async () => {
      const transparent = await upload({ kind: 'STORE_LOGO' }, await makePng({ alpha: true }), 'image/png');
      expect(transparent.statusCode).toBe(201);
      expect(transparent.json<MediaDTO>().mimeType).toBe('image/webp');
      const opaque = await upload({ kind: 'PRODUCT_IMAGE' }, await makePng({ alpha: false }), 'image/png');
      expect(opaque.json<MediaDTO>().mimeType).toBe('image/jpeg');
    });

    it('serves PUBLIC media at /media/<key> with a long immutable cache', async () => {
      const res = await upload({ kind: 'PRODUCT_IMAGE' }, await makeJpeg());
      const dto = res.json<MediaDTO>();
      expect(dto.url).toMatch(/^http:\/\/localhost:4000\/media\/[a-f0-9]{32}\.jpg$/);
      const file = await fetchUrl(dto.url);
      expect(file.statusCode).toBe(200);
      expect(file.headers['cache-control']).toContain('immutable');
    });

    it('rejects unsupported types by magic bytes, not by the declared content type', async () => {
      const gif = await upload({ kind: 'AVATAR' }, makeGif(), 'image/gif');
      expect(gif.statusCode).toBe(400);
      expect(gif.json().error).toMatchObject({ code: 'VALIDATION_ERROR', message: 'Please upload a JPEG, PNG or WebP image.' });
      const disguised = await upload({ kind: 'AVATAR' }, randomFile(2048), 'image/jpeg');
      expect(disguised.statusCode).toBe(400);
    });

    it('rejects files over 10 MB with 413 PAYLOAD_TOO_LARGE', async () => {
      const res = await upload({ kind: 'AVATAR' }, randomFile(10 * 1024 * 1024 + 1));
      expect(res.statusCode).toBe(413);
      expect(res.json().error.code).toBe('PAYLOAD_TOO_LARGE');
    });

    it('validates kind and requires a file', async () => {
      const missingKind = await upload({}, await makeJpeg());
      expect(missingKind.statusCode).toBe(400);
      expect(missingKind.json().error.details.fields).toHaveProperty('kind');
      expect((await upload({ kind: 'SELFIE' }, await makeJpeg())).statusCode).toBe(400);
      const noFile = multipart({ kind: 'AVATAR' });
      const res = await app.inject({ method: 'POST', url: '/api/v1/media', payload: noFile.payload, headers: { ...noFile.headers, ...ownerHeaders } });
      expect(res.statusCode).toBe(400);
    });

    it('requires authentication and blocks server-only / admin-only kinds', async () => {
      expect((await upload({ kind: 'AVATAR' }, await makeJpeg(), 'image/jpeg', { authorization: '' })).statusCode).toBe(401);
      expect((await upload({ kind: 'AI_GENERATED' }, await makeJpeg())).statusCode).toBe(403);
      expect((await upload({ kind: 'BANNER' }, await makeJpeg())).statusCode).toBe(403);
      const marketing = await createUser({ roles: ['ADMIN'], adminPermissions: ['MARKETING'] });
      expect((await upload({ kind: 'BANNER' }, await makeJpeg(), 'image/jpeg', await authHeaders(marketing))).statusCode).toBe(201);
    });
  });

  describe('private media signed URLs', () => {
    it('forces private kinds to PRIVATE and serves them only through a valid signed URL', async () => {
      const res = await upload({ kind: 'VERIFICATION_DOC', visibility: 'PUBLIC' }, await makeJpeg());
      const dto = res.json<MediaDTO>();
      expect(dto.url).toMatch(/\/media\/p\/[a-f0-9]{32}\.jpg\?exp=\d+&sig=[\w-]+$/);
      const row = await prisma.mediaAsset.findUniqueOrThrow({ where: { id: dto.id } });
      expect(row.visibility).toBe('PRIVATE');

      const ok = await fetchUrl(dto.url);
      expect(ok.statusCode).toBe(200);
      expect(ok.headers['cache-control']).toMatch(/^private, max-age=\d+$/);

      // The public route never serves private objects.
      expect((await app.inject({ method: 'GET', url: `/media/${row.storageKey}` })).statusCode).toBe(404);
    });

    it('rejects expired and tampered signatures with 403', async () => {
      const res = await upload({ kind: 'CHAT_ATTACHMENT' }, await makeJpeg());
      const row = await prisma.mediaAsset.findUniqueOrThrow({ where: { id: res.json<MediaDTO>().id } });

      const expired = await fetchUrl(signMediaUrl(row.storageKey, Math.floor(Date.now() / 1000) - 60));
      expect(expired.statusCode).toBe(403);
      expect(expired.json().error.details.reason).toBe('LINK_EXPIRED');

      const url = new URL(res.json<MediaDTO>().url);
      const exp = Number(url.searchParams.get('exp'));
      url.searchParams.set('exp', String(exp + 3600));
      const extended = await fetchUrl(url.toString());
      expect(extended.statusCode).toBe(403);
      expect(extended.json().error.details.reason).toBe('INVALID_SIGNATURE');

      const tampered = new URL(res.json<MediaDTO>().url);
      tampered.searchParams.set('sig', 'A'.repeat(43));
      expect((await fetchUrl(tampered.toString())).statusCode).toBe(403);
    });
  });

  describe('DELETE /api/v1/media/:id', () => {
    it('lets only the owner delete unattached media', async () => {
      const dto = (await upload({ kind: 'REVIEW_PHOTO' }, await makeJpeg())).json<MediaDTO>();
      const stranger = await createUser();
      const denied = await app.inject({ method: 'DELETE', url: `/api/v1/media/${dto.id}`, headers: await authHeaders(stranger) });
      expect(denied.statusCode).toBe(404);

      const deleted = await app.inject({ method: 'DELETE', url: `/api/v1/media/${dto.id}`, headers: ownerHeaders });
      expect(deleted.statusCode).toBe(204);
      expect(await prisma.mediaAsset.findUnique({ where: { id: dto.id } })).toBeNull();
      expect((await fetchUrl(dto.url)).statusCode).toBe(404);
    });

    it('refuses to delete media that is in use (409)', async () => {
      const dto = (await upload({ kind: 'AVATAR' }, await makeJpeg())).json<MediaDTO>();
      await prisma.user.update({ where: { id: owner.id }, data: { avatarMediaId: dto.id } });
      const res = await app.inject({ method: 'DELETE', url: `/api/v1/media/${dto.id}`, headers: ownerHeaders });
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe('CONFLICT');
    });
  });
});
