/**
 * Media service - OWNER: FOUNDATION (cross-module contract, ARCHITECTURE.md §5).
 *
 *   const media = await saveUpload({ ownerUserId, kind: 'PRODUCT_IMAGE', buffer });       // validated + re-encoded
 *   const avatar = await assertMediaOwnedBy(body.avatarMediaId, me.id, { kinds: ['AVATAR'] });
 *   const photos = await assertMediaListOwnedBy(body.photoMediaIds, me.id, { kinds: ['PROJECT_PHOTO'] });
 *   const url = mediaUrl(media);   // ready-to-use URL (public, or short-lived signed URL for private media)
 *
 * Images: only JPEG / PNG / WebP (magic bytes checked), re-encoded with sharp (auto-orientation applied,
 * EXIF/GPS and all other metadata stripped, longest side ≤ 2560 px). Output: JPEG, or WebP when the
 * source is WebP or has transparency.
 */
import { fileTypeFromBuffer } from 'file-type';
import sharp from 'sharp';

import { sha256 } from '../../lib/crypto';
import { prisma, type Db, type MediaAsset, type MediaKind, type MediaVisibility } from '../../lib/db';
import { badRequest, conflict, notFound } from '../../lib/errors';
import { emit } from '../../lib/events';
import { logger } from '../../lib/logger';
import { generateStorageKey, getStorage, signPrivateMediaUrl, type StoredExtension } from '../../lib/storage';

/** Accepted upload types. */
export const ALLOWED_IMAGE_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;
/** Longest side after re-encoding. */
export const MAX_IMAGE_DIMENSION = 2560;
/** Decoder pixel limit (protects against decompression bombs; ~120 MP covers 108 MP phone cameras). */
export const MAX_INPUT_PIXELS = 120_000_000;

/** Kinds that are always PRIVATE (signed URLs; owner, involved parties and admins only). */
export const PRIVATE_MEDIA_KINDS: ReadonlySet<MediaKind> = new Set<MediaKind>(['VERIFICATION_DOC', 'AI_ORIGINAL', 'PROJECT_PHOTO', 'CHAT_ATTACHMENT']);
/** Kinds the server creates itself; clients cannot upload them. */
export const SERVER_ONLY_MEDIA_KINDS: ReadonlySet<MediaKind> = new Set<MediaKind>(['AI_GENERATED']);
/** Kinds only admins (MARKETING permission or SUPER_ADMIN) may upload. */
export const ADMIN_ONLY_MEDIA_KINDS: ReadonlySet<MediaKind> = new Set<MediaKind>(['BANNER']);

const UNSUPPORTED_TYPE_MESSAGE = 'Please upload a JPEG, PNG or WebP image.';

/** Effective visibility: private kinds are always PRIVATE; others default to PUBLIC. */
export function resolveVisibility(kind: MediaKind, requested?: MediaVisibility | null): MediaVisibility {
  if (PRIVATE_MEDIA_KINDS.has(kind)) return 'PRIVATE';
  return requested ?? 'PUBLIC';
}

/** A re-encoded image ready to store. */
export interface ProcessedImage {
  buffer: Buffer;
  mimeType: 'image/jpeg' | 'image/webp';
  extension: StoredExtension;
  width: number;
  height: number;
}

/**
 * Validates (magic bytes) and re-encodes an uploaded image. Throws 400 VALIDATION_ERROR for unsupported
 * or unreadable files.
 */
export async function processImage(input: Buffer): Promise<ProcessedImage> {
  if (input.length === 0) throw badRequest('The file is empty.', { fields: { file: 'The file is empty.' } });
  const detected = await fileTypeFromBuffer(input);
  if (!detected || !(ALLOWED_IMAGE_MIME_TYPES as readonly string[]).includes(detected.mime)) {
    throw badRequest(UNSUPPORTED_TYPE_MESSAGE, { fields: { file: UNSUPPORTED_TYPE_MESSAGE } });
  }

  const options = { failOn: 'error' as const, limitInputPixels: MAX_INPUT_PIXELS };
  try {
    const metadata = await sharp(input, options).metadata();
    const toWebp = detected.mime === 'image/webp' || Boolean(metadata.hasAlpha);
    const pipeline = sharp(input, options)
      .autoOrient()
      .resize({ width: MAX_IMAGE_DIMENSION, height: MAX_IMAGE_DIMENSION, fit: 'inside', withoutEnlargement: true });
    const { data, info } = await (toWebp ? pipeline.webp({ quality: 85 }) : pipeline.jpeg({ quality: 82, mozjpeg: true })).toBuffer({
      resolveWithObject: true,
    });
    return {
      buffer: data,
      mimeType: toWebp ? 'image/webp' : 'image/jpeg',
      extension: toWebp ? 'webp' : 'jpg',
      width: info.width,
      height: info.height,
    };
  } catch (error) {
    logger.info({ err: error }, 'Image could not be processed');
    throw badRequest('This image could not be read. Please try another photo.', { fields: { file: 'Unreadable image.' } });
  }
}

/** Input of {@link saveUpload}. */
export interface SaveUploadInput {
  ownerUserId: string;
  kind: MediaKind;
  /** Requested visibility (private kinds are always PRIVATE). */
  visibility?: MediaVisibility | null;
  /** Raw uploaded bytes (any of JPEG/PNG/WebP). */
  buffer: Buffer;
}

/**
 * Validates, re-encodes, stores and records an image; returns the MediaAsset. Used by the upload route
 * and by server-side producers (e.g. AI results with kind AI_GENERATED, demo seed).
 */
export async function saveUpload(input: SaveUploadInput): Promise<MediaAsset> {
  const image = await processImage(input.buffer);
  const visibility = resolveVisibility(input.kind, input.visibility);
  const storage = getStorage();
  const storageKey = generateStorageKey(image.extension);
  await storage.put({ key: storageKey, body: image.buffer, contentType: image.mimeType, visibility });
  try {
    const media = await prisma.mediaAsset.create({
      data: {
        ownerUserId: input.ownerUserId,
        kind: input.kind,
        visibility,
        storageDriver: storage.name,
        storageKey,
        mimeType: image.mimeType,
        size: image.buffer.length,
        width: image.width,
        height: image.height,
        sha256: sha256(image.buffer),
      },
    });
    emit('media.uploaded', { mediaId: media.id, ownerUserId: media.ownerUserId, kind: media.kind });
    return media;
  } catch (error) {
    await storage.delete(storageKey, visibility).catch(() => undefined);
    throw error;
  }
}

/** Ready-to-use URL: public URL, or a short-lived signed URL for PRIVATE media. */
export function mediaUrl(media: Pick<MediaAsset, 'storageKey' | 'visibility'>): string {
  return media.visibility === 'PRIVATE' ? signPrivateMediaUrl(media.storageKey) : getStorage().publicUrl(media.storageKey);
}

/** Like {@link mediaUrl} but accepts null/undefined (for optional relations). */
export function mediaUrlOrNull(media: Pick<MediaAsset, 'storageKey' | 'visibility'> | null | undefined): string | null {
  return media ? mediaUrl(media) : null;
}

/** Options for ownership checks. */
export interface MediaOwnershipOptions {
  /** Allowed kinds (e.g. ['AVATAR']). */
  kinds?: readonly MediaKind[];
  /** Field name used in the validation error details (default "mediaId"). */
  field?: string;
  db?: Db;
}

function unusableMedia(field: string): Error {
  const message = 'This photo cannot be used. Please upload it again.';
  return badRequest(message, { fields: { [field]: message } });
}

/**
 * Returns the media if it exists, is owned by `userId` and (optionally) has one of `kinds`; otherwise
 * throws 400 VALIDATION_ERROR (the same error for "missing" and "not yours", so ids cannot be probed).
 */
export async function assertMediaOwnedBy(mediaId: string, userId: string, options: MediaOwnershipOptions = {}): Promise<MediaAsset> {
  const field = options.field ?? 'mediaId';
  const media = await (options.db ?? prisma).mediaAsset.findUnique({ where: { id: mediaId } });
  if (!media || media.ownerUserId !== userId) throw unusableMedia(field);
  if (options.kinds && !options.kinds.includes(media.kind)) throw unusableMedia(field);
  return media;
}

/** Batch version of {@link assertMediaOwnedBy}; returns the media in the order of `mediaIds`. */
export async function assertMediaListOwnedBy(mediaIds: readonly string[], userId: string, options: MediaOwnershipOptions = {}): Promise<MediaAsset[]> {
  const field = options.field ?? 'mediaIds';
  if (new Set(mediaIds).size !== mediaIds.length) throw badRequest('The same photo was added twice.', { fields: { [field]: 'Duplicate photo.' } });
  if (mediaIds.length === 0) return [];
  const rows = await (options.db ?? prisma).mediaAsset.findMany({ where: { id: { in: [...mediaIds] } } });
  const byId = new Map(rows.map((row) => [row.id, row]));
  return mediaIds.map((id) => {
    const media = byId.get(id);
    if (!media || media.ownerUserId !== userId) throw unusableMedia(field);
    if (options.kinds && !options.kinds.includes(media.kind)) throw unusableMedia(field);
    return media;
  });
}

/** Reads the stored bytes of a media object (e.g. to send an AI_ORIGINAL photo to OpenAI). */
export async function readMediaBuffer(media: Pick<MediaAsset, 'storageKey' | 'visibility'>): Promise<Buffer> {
  const buffer = await getStorage().readBuffer(media.storageKey, media.visibility);
  if (!buffer) throw notFound('This photo is no longer available.');
  return buffer;
}

/** True when the media is referenced anywhere (FK relations or message attachment arrays). */
export async function isMediaAttached(mediaId: string, db: Db = prisma): Promise<boolean> {
  const row = await db.mediaAsset.findUnique({
    where: { id: mediaId },
    select: {
      _count: {
        select: {
          userAvatars: true,
          professionalAvatars: true,
          professionalCovers: true,
          supplierLogos: true,
          supplierBanners: true,
          productImages: true,
          portfolioImages: true,
          verificationDocuments: true,
          projectPhotos: true,
          progressPhotos: true,
          reviewPhotos: true,
          homeBanners: true,
          aiSessionOriginals: true,
          aiGenerationResults: true,
          serviceImages: true,
        },
      },
    },
  });
  if (!row) return false;
  if (Object.values(row._count).some((count) => count > 0)) return true;
  const [messages, complaintMessages] = await Promise.all([
    db.message.count({ where: { attachmentMediaIds: { has: mediaId } } }),
    db.complaintMessage.count({ where: { attachmentMediaIds: { has: mediaId } } }),
  ]);
  return messages + complaintMessages > 0;
}

/**
 * Deletes a media row and its stored object. Throws 409 CONFLICT when the media is still attached
 * (database foreign keys use onDelete: Restrict). Callers check ownership first.
 */
export async function deleteMedia(media: MediaAsset): Promise<void> {
  if (await isMediaAttached(media.id)) throw conflict('This photo is in use and cannot be deleted.');
  try {
    await prisma.mediaAsset.delete({ where: { id: media.id } });
  } catch (error) {
    if ((error as { code?: string }).code === 'P2003') throw conflict('This photo is in use and cannot be deleted.');
    throw error;
  }
  await getStorage()
    .delete(media.storageKey, media.visibility)
    .catch((error: unknown) => logger.warn({ err: error, mediaId: media.id }, 'Stored media object could not be deleted'));
  emit('media.deleted', { mediaId: media.id, ownerUserId: media.ownerUserId, kind: media.kind });
}
