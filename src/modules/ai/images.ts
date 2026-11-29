/**
 * Image preparation for the AI designer - OWNER: AI (docs/integrations/openai.md §2.3.3, §13.3).
 *
 * - The output size matches the photo's aspect ratio (never "auto"), and the input is auto-oriented,
 *   centre-cropped to that ratio and resized to exactly that size, so before/after line up pixel for pixel.
 * - Inputs are re-encoded JPEG without metadata (EXIF/GPS never leave our servers).
 * - Model outputs are checked (magic bytes, dimensions) before they are stored as AI_GENERATED media.
 * - The dev simulator renders a clearly watermarked derivative of the photo ("TEST MODE").
 */
import { fileTypeFromBuffer } from 'file-type';
import sharp from 'sharp';

import type { ImageSizeSetting } from './config';
import { MAX_INPUT_PIXELS } from '../media/service';

/** An Images API size. */
export interface ImageSize {
  width: number;
  height: number;
}

/** `WIDTHxHEIGHT` for the API. */
export function sizeString(size: ImageSize): string {
  return `${size.width}x${size.height}`;
}

/** Aspect-matched sizes (openai.md §2.3.3; thresholds are geometric midpoints). */
const MATCH_TABLE: ReadonlyArray<{ minRatio: number; size: ImageSize }> = [
  { minRatio: 1.633, size: { width: 1536, height: 864 } },
  { minRatio: 1.414, size: { width: 1536, height: 1024 } },
  { minRatio: 1.155, size: { width: 1536, height: 1152 } },
  { minRatio: 0.866, size: { width: 1024, height: 1024 } },
  { minRatio: 0.707, size: { width: 1152, height: 1536 } },
  { minRatio: 0.612, size: { width: 1024, height: 1536 } },
  { minRatio: 0, size: { width: 864, height: 1536 } },
];

/** The 3 standard sizes (fallback when a model rejects custom sizes). */
export function standardSizeFor(ratio: number): ImageSize {
  if (ratio >= Math.sqrt(1.5)) return { width: 1536, height: 1024 };
  if (ratio <= Math.sqrt(2 / 3)) return { width: 1024, height: 1536 };
  return { width: 1024, height: 1024 };
}

/** Output size for a photo of `width × height` (after orientation). */
export function chooseImageSize(width: number, height: number, setting: ImageSizeSetting, customSizesSupported = true): ImageSize {
  const ratio = width > 0 && height > 0 ? width / height : 4 / 3;
  if (setting.mode === 'fixed') return { width: setting.width, height: setting.height };
  if (setting.mode === 'standard' || !customSizesSupported) return standardSizeFor(ratio);
  for (const row of MATCH_TABLE) if (ratio >= row.minRatio) return row.size;
  return { width: 864, height: 1536 };
}

const sharpOptions = { failOn: 'error' as const, limitInputPixels: MAX_INPUT_PIXELS };

/** Width and height after EXIF orientation. */
export async function orientedDimensions(buffer: Buffer): Promise<ImageSize> {
  const meta = await sharp(buffer, sharpOptions).metadata();
  const width = meta.autoOrient?.width ?? meta.width ?? 0;
  const height = meta.autoOrient?.height ?? meta.height ?? 0;
  return { width, height };
}

/** Auto-orients, centre-crops to the size's aspect ratio, resizes to exactly `size`, JPEG q90, no metadata. */
export async function prepareEditInput(buffer: Buffer, size: ImageSize): Promise<Buffer> {
  return sharp(buffer, sharpOptions)
    .autoOrient()
    .resize({ width: size.width, height: size.height, fit: 'cover', position: 'centre' })
    .jpeg({ quality: 90, mozjpeg: true })
    .toBuffer();
}

/** Auto-oriented JPEG with the longest side ≤ `maxSide` (vision input / moderation), no metadata. */
export async function prepareVisionInput(buffer: Buffer, maxSide = 2048, quality = 85): Promise<Buffer> {
  return sharp(buffer, sharpOptions)
    .autoOrient()
    .resize({ width: maxSide, height: maxSide, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality, mozjpeg: true })
    .toBuffer();
}

/** `data:image/jpeg;base64,…` URL (never logged). */
export function jpegDataUrl(buffer: Buffer): string {
  return `data:image/jpeg;base64,${buffer.toString('base64')}`;
}

/** Thrown when a model returned no image or something that is not a readable image. */
export class InvalidModelImageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidModelImageError';
  }
}

/** Decodes and checks a base64 model image. Returns the bytes and their real size. */
export async function decodeModelImage(b64: string | null | undefined): Promise<{ buffer: Buffer; width: number; height: number; mime: string }> {
  if (!b64) throw new InvalidModelImageError('The model returned no image.');
  const buffer = Buffer.from(b64, 'base64');
  if (buffer.length < 100) throw new InvalidModelImageError('The model returned an empty image.');
  const type = await fileTypeFromBuffer(buffer);
  if (!type || !['image/jpeg', 'image/png', 'image/webp'].includes(type.mime)) throw new InvalidModelImageError('The model returned an unsupported image type.');
  try {
    const meta = await sharp(buffer, sharpOptions).metadata();
    if (!meta.width || !meta.height) throw new InvalidModelImageError('The model image has no dimensions.');
    return { buffer, width: meta.width, height: meta.height, mime: type.mime };
  } catch (error) {
    if (error instanceof InvalidModelImageError) throw error;
    throw new InvalidModelImageError('The model image could not be read.');
  }
}

// ---------------------------------------------------------------------------------------------------
// Dev simulator rendering
// ---------------------------------------------------------------------------------------------------

function escapeXml(value: string): string {
  return value.replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[c] ?? c);
}

/**
 * TEST MODE image: a visibly altered, watermarked derivative of `base` (already at `size`). Lower half gets
 * a green "garden" tint; banners and a diagonal watermark say it is simulated. Deterministic.
 */
export async function renderSimulatedDesign(base: Buffer, size: ImageSize, caption: string): Promise<Buffer> {
  const { width: w, height: h } = size;
  const band = Math.round(h * 0.09);
  const font = Math.max(16, Math.round(w / 34));
  const small = Math.max(12, Math.round(w / 52));
  const diag = Math.max(22, Math.round(w / 22));
  const marks = Array.from({ length: 5 }, (_, i) => {
    const y = Math.round(h * (0.25 + i * 0.16));
    return `<text x="${Math.round(w * 0.5)}" y="${y}" text-anchor="middle" transform="rotate(-18 ${Math.round(w * 0.5)} ${y})" font-family="Helvetica, Arial, sans-serif" font-size="${diag}" font-weight="700" fill="rgba(255,255,255,0.28)">TEST MODE · SIMULATED DESIGN</text>`;
  }).join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">
  <defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0.45" stop-color="rgb(46,125,50)" stop-opacity="0"/><stop offset="1" stop-color="rgb(46,125,50)" stop-opacity="0.45"/></linearGradient></defs>
  <rect x="0" y="0" width="${w}" height="${h}" fill="url(#g)"/>
  ${marks}
  <rect x="0" y="0" width="${w}" height="${band}" fill="rgb(20,20,20)"/>
  <text x="${Math.round(w * 0.02)}" y="${Math.round(band * 0.66)}" font-family="Helvetica, Arial, sans-serif" font-size="${font}" font-weight="700" fill="#FFD54F">TEST MODE - simulated design - configure OPENAI_API_KEY</text>
  <rect x="0" y="${h - band}" width="${w}" height="${band}" fill="rgb(20,20,20)"/>
  <text x="${Math.round(w * 0.02)}" y="${h - Math.round(band * 0.36)}" font-family="Helvetica, Arial, sans-serif" font-size="${small}" fill="#FFFFFF">${escapeXml(caption)}</text>
</svg>`;
  return sharp(base, sharpOptions)
    .resize({ width: w, height: h, fit: 'cover' })
    .modulate({ saturation: 1.35, brightness: 1.04 })
    .composite([{ input: Buffer.from(svg), top: 0, left: 0 }])
    .jpeg({ quality: 88, mozjpeg: true })
    .toBuffer();
}
