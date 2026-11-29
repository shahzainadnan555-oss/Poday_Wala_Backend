/**
 * Object storage for media (ARCHITECTURE.md §3 "Uploads", §5).
 *
 * Keys are random 128-bit hex + extension (`3f9a…e1.webp`) - unguessable and safe as file names.
 * PUBLIC and PRIVATE objects are stored in separate areas ("public/" and "private/"), so knowing a
 * private key never makes it publicly readable.
 *
 * URLs
 * - PUBLIC:  `publicUrl(key)` → `${PUBLIC_API_URL}/media/<key>` (local, or S3 without a public base URL,
 *            streamed by the API) or `${S3_PUBLIC_BASE_URL}/<prefix>public/<key>` (CDN / public bucket).
 * - PRIVATE: `signPrivateMediaUrl(key)` → `${PUBLIC_API_URL}/media/p/<key>?exp=<unix>&sig=<hmac>` signed with
 *            MEDIA_SIGNING_SECRET. The route verifies it and streams the file (local) or redirects to a
 *            short-lived S3 presigned GET (`driver.getSignedUrl`).
 */
import { createReadStream } from 'node:fs';
import { mkdir, rename, rm, stat, writeFile, readFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { Readable } from 'node:stream';

import { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl as presignS3Url } from '@aws-sdk/s3-request-presigner';

import { env, type Env } from '../config/env';
import { hmac, randomHex, timingSafeEqualStr } from './crypto';
import type { MediaVisibility } from './db';

/** Supported stored image extensions. */
export type StoredExtension = 'jpg' | 'png' | 'webp';

const KEY_PATTERN = /^[a-f0-9]{32}\.(jpg|png|webp)$/;

const CONTENT_TYPES: Record<StoredExtension, string> = {
  jpg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
};

/** New random storage key, e.g. "3f9a0c5e…e1.webp". */
export function generateStorageKey(extension: StoredExtension): string {
  return `${randomHex(16)}.${extension}`;
}

/** True when `key` is a well-formed storage key (also prevents path traversal). */
export function isValidStorageKey(key: string): boolean {
  return KEY_PATTERN.test(key);
}

/** MIME type for a storage key's extension. */
export function contentTypeForKey(key: string): string {
  const ext = key.slice(key.lastIndexOf('.') + 1) as StoredExtension;
  return CONTENT_TYPES[ext] ?? 'application/octet-stream';
}

/** A readable stored object. */
export interface StoredObject {
  stream: Readable;
  size?: number;
  contentType: string;
}

/** Input of {@link StorageDriver.put}. */
export interface PutObjectInput {
  key: string;
  body: Buffer;
  contentType: string;
  visibility: MediaVisibility;
}

/** Storage backend contract. */
export interface StorageDriver {
  readonly name: 'local' | 's3';
  /** Stores (or overwrites) an object. */
  put(input: PutObjectInput): Promise<void>;
  /** Streams an object; null when it does not exist. */
  read(key: string, visibility: MediaVisibility): Promise<StoredObject | null>;
  /** Reads a whole object into memory; null when it does not exist. */
  readBuffer(key: string, visibility: MediaVisibility): Promise<Buffer | null>;
  exists(key: string, visibility: MediaVisibility): Promise<boolean>;
  /** Deletes an object (no error when it is already gone). */
  delete(key: string, visibility: MediaVisibility): Promise<void>;
  /** Ready-to-use URL for a PUBLIC object. */
  publicUrl(key: string): string;
  /** Short-lived URL for a PRIVATE object (local: API-signed URL; S3: presigned GET). */
  getSignedUrl(key: string, options?: { expiresInSeconds?: number }): Promise<string>;
}

// ---------------------------------------------------------------------------------------------------
// Signed private URLs (HMAC with MEDIA_SIGNING_SECRET)
// ---------------------------------------------------------------------------------------------------

/** Default lifetime of a private media URL (seconds). */
export const PRIVATE_URL_TTL_SECONDS = 60 * 60;
/** Expiries are rounded up to this bucket so URLs stay stable (cacheable) for a while. */
const PRIVATE_URL_BUCKET_SECONDS = 15 * 60;

function mediaSignature(key: string, exp: number, secret = env.MEDIA_SIGNING_SECRET): string {
  return hmac(secret, `media:${key}:${exp}`, 'base64url');
}

/** Low-level: signed URL for a PRIVATE key that expires at `exp` (unix seconds). */
export function signMediaUrl(key: string, exp: number, baseUrl = env.PUBLIC_API_URL): string {
  return `${baseUrl}/media/p/${key}?exp=${exp}&sig=${mediaSignature(key, exp)}`;
}

/**
 * Signed URL for a PRIVATE object, valid for at least `ttlSeconds` (rounded up to a 15-minute boundary so
 * repeated requests return the same URL and clients can cache the image).
 */
export function signPrivateMediaUrl(key: string, ttlSeconds = PRIVATE_URL_TTL_SECONDS, nowMs = Date.now()): string {
  const target = Math.floor(nowMs / 1000) + ttlSeconds;
  const exp = Math.ceil(target / PRIVATE_URL_BUCKET_SECONDS) * PRIVATE_URL_BUCKET_SECONDS;
  return signMediaUrl(key, exp);
}

/** Result of verifying a signed media URL. */
export type MediaSignatureCheck = 'ok' | 'expired' | 'invalid';

/** Verifies `exp` / `sig` for a key (constant-time). */
export function verifyMediaSignature(key: string, exp: unknown, sig: unknown, nowMs = Date.now()): MediaSignatureCheck {
  if (typeof exp !== 'string' || typeof sig !== 'string' || !/^\d{1,12}$/.test(exp) || sig.length > 128) return 'invalid';
  const expSeconds = Number(exp);
  if (!timingSafeEqualStr(sig, mediaSignature(key, expSeconds))) return 'invalid';
  if (expSeconds * 1000 < nowMs) return 'expired';
  return 'ok';
}

// ---------------------------------------------------------------------------------------------------
// Local disk driver (development)
// ---------------------------------------------------------------------------------------------------

/** Absolute upload root for the local driver (relative paths resolve from the working directory). */
export function resolveUploadRoot(dir = env.LOCAL_UPLOAD_DIR): string {
  return isAbsolute(dir) ? dir : resolve(process.cwd(), dir);
}

/** Creates a local-disk driver writing under `root` (public/ and private/ sub-folders, sharded by key). */
export function createLocalStorageDriver(root = resolveUploadRoot(), publicBaseUrl = env.PUBLIC_API_URL): StorageDriver {
  const pathFor = (key: string, visibility: MediaVisibility): string => {
    if (!isValidStorageKey(key)) throw new Error(`Invalid storage key: ${key}`);
    return join(root, visibility === 'PUBLIC' ? 'public' : 'private', key.slice(0, 2), key);
  };

  return {
    name: 'local',
    async put({ key, body, visibility }) {
      const path = pathFor(key, visibility);
      await mkdir(dirname(path), { recursive: true });
      const tmp = `${path}.${randomHex(6)}.tmp`;
      await writeFile(tmp, body);
      await rename(tmp, path);
    },
    async read(key, visibility) {
      const path = pathFor(key, visibility);
      try {
        const info = await stat(path);
        if (!info.isFile()) return null;
        return { stream: createReadStream(path), size: info.size, contentType: contentTypeForKey(key) };
      } catch {
        return null;
      }
    },
    async readBuffer(key, visibility) {
      try {
        return await readFile(pathFor(key, visibility));
      } catch {
        return null;
      }
    },
    async exists(key, visibility) {
      try {
        return (await stat(pathFor(key, visibility))).isFile();
      } catch {
        return false;
      }
    },
    async delete(key, visibility) {
      await rm(pathFor(key, visibility), { force: true });
    },
    publicUrl(key) {
      return `${publicBaseUrl}/media/${key}`;
    },
    async getSignedUrl(key, options) {
      return signPrivateMediaUrl(key, options?.expiresInSeconds);
    },
  };
}

// ---------------------------------------------------------------------------------------------------
// S3-compatible driver (production)
// ---------------------------------------------------------------------------------------------------

/** S3 settings (from env by default). */
export type S3Config = Pick<
  Env,
  'S3_BUCKET' | 'S3_REGION' | 'S3_ENDPOINT' | 'S3_ACCESS_KEY_ID' | 'S3_SECRET_ACCESS_KEY' | 'S3_FORCE_PATH_STYLE' | 'S3_PUBLIC_BASE_URL' | 'S3_KEY_PREFIX' | 'PUBLIC_API_URL'
>;

function isS3NotFound(error: unknown): boolean {
  const e = error as { name?: string; $metadata?: { httpStatusCode?: number } } | null;
  return Boolean(e && (e.name === 'NoSuchKey' || e.name === 'NotFound' || e.$metadata?.httpStatusCode === 404));
}

/** Creates an S3 (or S3-compatible) driver. */
export function createS3StorageDriver(config: S3Config = env, client?: S3Client): StorageDriver {
  const bucket = config.S3_BUCKET;
  if (!bucket || !config.S3_REGION) throw new Error('S3_BUCKET and S3_REGION are required for the s3 storage driver');
  const s3 =
    client ??
    new S3Client({
      region: config.S3_REGION,
      ...(config.S3_ENDPOINT ? { endpoint: config.S3_ENDPOINT } : {}),
      forcePathStyle: config.S3_FORCE_PATH_STYLE,
      ...(config.S3_ACCESS_KEY_ID && config.S3_SECRET_ACCESS_KEY
        ? { credentials: { accessKeyId: config.S3_ACCESS_KEY_ID, secretAccessKey: config.S3_SECRET_ACCESS_KEY } }
        : {}),
    });
  const prefix = config.S3_KEY_PREFIX ?? '';
  const objectKey = (key: string, visibility: MediaVisibility): string => {
    if (!isValidStorageKey(key)) throw new Error(`Invalid storage key: ${key}`);
    return `${prefix}${visibility === 'PUBLIC' ? 'public' : 'private'}/${key}`;
  };

  return {
    name: 's3',
    async put({ key, body, contentType, visibility }) {
      await s3.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: objectKey(key, visibility),
          Body: body,
          ContentType: contentType,
          CacheControl: visibility === 'PUBLIC' ? 'public, max-age=31536000, immutable' : 'private, no-store',
        }),
      );
    },
    async read(key, visibility) {
      try {
        const out = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: objectKey(key, visibility) }));
        if (!out.Body) return null;
        return {
          stream: out.Body as Readable,
          ...(out.ContentLength !== undefined ? { size: out.ContentLength } : {}),
          contentType: out.ContentType ?? contentTypeForKey(key),
        };
      } catch (error) {
        if (isS3NotFound(error)) return null;
        throw error;
      }
    },
    async readBuffer(key, visibility) {
      try {
        const out = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: objectKey(key, visibility) }));
        if (!out.Body) return null;
        return Buffer.from(await out.Body.transformToByteArray());
      } catch (error) {
        if (isS3NotFound(error)) return null;
        throw error;
      }
    },
    async exists(key, visibility) {
      try {
        await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: objectKey(key, visibility) }));
        return true;
      } catch (error) {
        if (isS3NotFound(error)) return false;
        throw error;
      }
    },
    async delete(key, visibility) {
      await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: objectKey(key, visibility) }));
    },
    publicUrl(key) {
      return config.S3_PUBLIC_BASE_URL
        ? `${config.S3_PUBLIC_BASE_URL}/${objectKey(key, 'PUBLIC')}`
        : `${config.PUBLIC_API_URL}/media/${key}`;
    },
    async getSignedUrl(key, options) {
      const expiresIn = Math.min(options?.expiresInSeconds ?? 300, 7 * 24 * 3600);
      return presignS3Url(s3, new GetObjectCommand({ Bucket: bucket, Key: objectKey(key, 'PRIVATE') }), { expiresIn });
    },
  };
}

// ---------------------------------------------------------------------------------------------------
// Active driver
// ---------------------------------------------------------------------------------------------------

let activeDriver: StorageDriver | null = null;

/** The configured storage driver (STORAGE_DRIVER=local|s3). */
export function getStorage(): StorageDriver {
  activeDriver ??= env.STORAGE_DRIVER === 's3' ? createS3StorageDriver() : createLocalStorageDriver();
  return activeDriver;
}

/** Replaces the active driver (tests). Pass null to fall back to the configured one. */
export function setStorageDriverForTests(driver: StorageDriver | null): void {
  activeDriver = driver;
}
