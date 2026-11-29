/**
 * Media routes - OWNER: FOUNDATION.
 *
 * Prefix /api/v1/media (default export):
 *   POST   /api/v1/media        multipart: file (JPEG/PNG/WebP ≤ 10 MB), kind (MediaKind), visibility? → 201 MediaDTO
 *   DELETE /api/v1/media/:id    owner only, only while not attached anywhere → 204
 *
 * Prefix /media (mediaFileRoutes):
 *   GET /media/:key             PUBLIC objects (immutable, long cache)
 *   GET /media/p/:key?exp=&sig= PRIVATE objects through a short-lived HMAC-signed URL
 */
import type { FastifyPluginAsync, FastifyReply } from 'fastify';

import { env } from '../../config/env';
import { authUser, hasAdminPermission, requireAuth } from '../../lib/auth/guards';
import { prisma } from '../../lib/db';
import { badRequest, forbidden, notFound } from '../../lib/errors';
import { idParamsSchema, parseParams, parseWith } from '../../lib/http';
import { getStorage, isValidStorageKey, verifyMediaSignature, type StoredObject } from '../../lib/storage';
import { toMediaDTO } from './dto';
import { uploadFieldsSchema } from './schemas';
import { ADMIN_ONLY_MEDIA_KINDS, deleteMedia, saveUpload, SERVER_ONLY_MEDIA_KINDS } from './service';

const mediaRoutes: FastifyPluginAsync = async (app) => {
  app.post('/', { preHandler: requireAuth, config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req, reply) => {
    const user = authUser(req);
    if (!req.isMultipart()) {
      throw badRequest('Upload the photo as multipart/form-data with a "file" field.');
    }

    const fields: Record<string, string> = {};
    let fileBuffer: Buffer | null = null;
    let extraFile = false;
    for await (const part of req.parts()) {
      if (part.type === 'file') {
        if (part.fieldname !== 'file' || fileBuffer) {
          extraFile = true;
          part.file.resume();
          continue;
        }
        fileBuffer = await part.toBuffer();
      } else if (typeof part.value === 'string' && !(part.fieldname in fields)) {
        fields[part.fieldname] = part.value;
      }
    }

    if (extraFile) throw badRequest('Send exactly one photo in the "file" field.', { fields: { file: 'Only one file is allowed.' } });
    const { kind, visibility } = parseWith(uploadFieldsSchema, fields, 'multipart');
    if (!fileBuffer) throw badRequest('Choose a photo to upload.', { fields: { file: 'Choose a photo to upload.' } });
    if (SERVER_ONLY_MEDIA_KINDS.has(kind)) throw forbidden('This type of image cannot be uploaded.');
    if (ADMIN_ONLY_MEDIA_KINDS.has(kind) && !hasAdminPermission(user, 'MARKETING')) {
      throw forbidden('Only administrators can upload banner images.');
    }

    const media = await saveUpload({ ownerUserId: user.id, kind, visibility, buffer: fileBuffer });
    return reply.code(201).send(toMediaDTO(media));
  });

  app.delete('/:id', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = parseParams(idParamsSchema, req);
    const user = authUser(req);
    const media = await prisma.mediaAsset.findUnique({ where: { id } });
    if (!media || media.ownerUserId !== user.id) throw notFound('Photo not found.');
    await deleteMedia(media);
    return reply.code(204).send();
  });
};

export default mediaRoutes;

function sendObject(reply: FastifyReply, object: StoredObject, cacheControl: string): FastifyReply {
  void reply.header('cache-control', cacheControl).header('x-content-type-options', 'nosniff').type(object.contentType);
  if (object.size !== undefined) void reply.header('content-length', String(object.size));
  return reply.send(object.stream);
}

/** File serving under /media (registered in app.ts with prefix "/media"). */
export const mediaFileRoutes: FastifyPluginAsync = async (app) => {
  app.get('/p/:key', { config: { rateLimit: false } }, async (req, reply) => {
    const { key } = req.params as { key: string };
    if (!isValidStorageKey(key)) throw notFound('This image does not exist.');
    const query = req.query as Record<string, unknown>;
    const check = verifyMediaSignature(key, query.exp, query.sig);
    if (check === 'expired') throw forbidden('This link has expired. Please refresh and try again.', { reason: 'LINK_EXPIRED' });
    if (check === 'invalid') throw forbidden('This link is not valid.', { reason: 'INVALID_SIGNATURE' });

    const storage = getStorage();
    if (storage.name === 's3') {
      return reply.redirect(await storage.getSignedUrl(key, { expiresInSeconds: 300 }), 302);
    }
    const object = await storage.read(key, 'PRIVATE');
    if (!object) throw notFound('This image does not exist.');
    const remaining = Math.max(0, Math.min(3600, Number(query.exp) - Math.floor(Date.now() / 1000)));
    void reply.header('x-robots-tag', 'noindex, nofollow');
    return sendObject(reply, object, `private, max-age=${remaining}`);
  });

  app.get('/:key', { config: { rateLimit: false } }, async (req, reply) => {
    const { key } = req.params as { key: string };
    if (!isValidStorageKey(key)) throw notFound('This image does not exist.');
    const storage = getStorage();
    if (storage.name === 's3' && env.S3_PUBLIC_BASE_URL) {
      return reply.redirect(storage.publicUrl(key), 301);
    }
    const object = await storage.read(key, 'PUBLIC');
    if (!object) throw notFound('This image does not exist.');
    return sendObject(reply, object, 'public, max-age=31536000, immutable');
  });
};
