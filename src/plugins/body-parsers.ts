/**
 * Body parsers beyond JSON:
 * - application/x-www-form-urlencoded (@fastify/formbody) - payment provider callbacks are form-encoded.
 * - multipart/form-data (@fastify/multipart) - uploads: max 10 MB per file, max 10 files per request.
 *   Read parts with `req.parts()` / `req.file()`; an oversized file throws 413 PAYLOAD_TOO_LARGE.
 */
import formbody from '@fastify/formbody';
import multipart from '@fastify/multipart';
import fp from 'fastify-plugin';

/** Maximum size of one uploaded file (10 MB). */
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
/** Maximum number of files in one multipart request. */
export const MAX_UPLOAD_FILES = 10;

export default fp(
  async function bodyParsersPlugin(app) {
    await app.register(formbody, { bodyLimit: 256 * 1024 });
    await app.register(multipart, {
      throwFileSizeLimit: true,
      limits: {
        fileSize: MAX_UPLOAD_BYTES,
        files: MAX_UPLOAD_FILES,
        fields: 30,
        fieldSize: 64 * 1024,
        parts: 50,
        headerPairs: 200,
      },
    });
  },
  { name: 'poday-wala-body-parsers' },
);
