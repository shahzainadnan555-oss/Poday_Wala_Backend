/**
 * Test images and multipart bodies for upload tests.
 *
 *   const jpeg = await makeJpeg({ width: 3000, height: 2000, withGps: true });
 *   const { payload, headers } = multipart({ kind: 'AVATAR' }, { field: 'file', filename: 'a.jpg', contentType: 'image/jpeg', data: jpeg });
 *   await app.inject({ method: 'POST', url: '/api/v1/media', payload, headers: { ...headers, ...auth } });
 */
import { randomBytes } from 'node:crypto';

import sharp from 'sharp';

/** A JPEG with optional EXIF (artist + GPS) and EXIF orientation. */
export async function makeJpeg(options: { width?: number; height?: number; withGps?: boolean; orientation?: number } = {}): Promise<Buffer> {
  let image = sharp({
    create: { width: options.width ?? 64, height: options.height ?? 48, channels: 3, background: { r: 34, g: 139, b: 34 } },
  }).jpeg({ quality: 90 });
  if (options.withGps) {
    image = image.withExif({
      IFD0: { Artist: 'Test Camera Owner', Copyright: 'Test' },
      IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '33/1 41/1 0/1', GPSLongitudeRef: 'E', GPSLongitude: '73/1 2/1 0/1' },
    });
  }
  if (options.orientation) image = image.withMetadata({ orientation: options.orientation });
  return image.toBuffer();
}

/** A PNG; with `alpha` it has a transparent channel. */
export async function makePng(options: { width?: number; height?: number; alpha?: boolean } = {}): Promise<Buffer> {
  return sharp({
    create: {
      width: options.width ?? 40,
      height: options.height ?? 40,
      channels: options.alpha ? 4 : 3,
      background: options.alpha ? { r: 200, g: 50, b: 50, alpha: 0.5 } : { r: 200, g: 50, b: 50 },
    },
  })
    .png()
    .toBuffer();
}

/** A small valid GIF (unsupported upload type). */
export function makeGif(): Buffer {
  return Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
}

/** Random bytes (not an image). */
export function randomFile(size: number): Buffer {
  return randomBytes(size);
}

/** One file part of a multipart body. */
export interface MultipartFile {
  field?: string;
  filename: string;
  contentType: string;
  data: Buffer;
}

/** Builds a multipart/form-data payload (text fields first, then files) for `app.inject`. */
export function multipart(fields: Record<string, string>, ...files: MultipartFile[]): { payload: Buffer; headers: Record<string, string> } {
  const boundary = `----vitest${randomBytes(8).toString('hex')}`;
  const chunks: Buffer[] = [];
  for (const [name, value] of Object.entries(fields)) {
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
  }
  for (const file of files) {
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${file.field ?? 'file'}"; filename="${file.filename}"\r\nContent-Type: ${file.contentType}\r\n\r\n`,
      ),
      file.data,
      Buffer.from('\r\n'),
    );
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { payload: Buffer.concat(chunks), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}
