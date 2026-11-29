import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  createLocalStorageDriver,
  createS3StorageDriver,
  generateStorageKey,
  isValidStorageKey,
  signMediaUrl,
  signPrivateMediaUrl,
  verifyMediaSignature,
  type StorageDriver,
} from '../../src/lib/storage';

describe('media URL signatures', () => {
  const key = generateStorageKey('jpg');

  it('accepts valid signatures and rejects expired or tampered ones', () => {
    const now = Date.now();
    const exp = Math.floor(now / 1000) + 600;
    const url = new URL(signMediaUrl(key, exp));
    const sig = url.searchParams.get('sig');
    expect(verifyMediaSignature(key, String(exp), sig, now)).toBe('ok');
    expect(verifyMediaSignature(key, String(exp), sig, now + 601_000)).toBe('expired');
    expect(verifyMediaSignature(key, String(exp + 1), sig, now)).toBe('invalid');
    expect(verifyMediaSignature(generateStorageKey('jpg'), String(exp), sig, now)).toBe('invalid');
    expect(verifyMediaSignature(key, undefined, sig, now)).toBe('invalid');
  });

  it('keeps private URLs stable within a 15-minute window and valid for at least the TTL', () => {
    const now = Date.UTC(2026, 10, 21, 10, 1, 0);
    const first = signPrivateMediaUrl(key, 3600, now);
    expect(signPrivateMediaUrl(key, 3600, now + 60_000)).toBe(first);
    const exp = Number(new URL(first).searchParams.get('exp'));
    expect(exp * 1000 - now).toBeGreaterThanOrEqual(3600 * 1000);
    expect(exp * 1000 - now).toBeLessThanOrEqual(3600 * 1000 + 15 * 60 * 1000);
  });

  it('only accepts well-formed keys (no path traversal)', () => {
    expect(isValidStorageKey(key)).toBe(true);
    expect(isValidStorageKey('../../etc/passwd')).toBe(false);
    expect(isValidStorageKey(`${key}/..`)).toBe(false);
    expect(isValidStorageKey('ABCDEF.jpg')).toBe(false);
  });
});

describe('local storage driver', () => {
  let root: string;
  let driver: StorageDriver;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'poday-wala-storage-'));
    driver = createLocalStorageDriver(root, 'http://localhost:4000');
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('keeps public and private objects apart', async () => {
    const key = generateStorageKey('png');
    await driver.put({ key, body: Buffer.from('hello'), contentType: 'image/png', visibility: 'PRIVATE' });
    expect(await driver.exists(key, 'PRIVATE')).toBe(true);
    expect(await driver.exists(key, 'PUBLIC')).toBe(false);
    expect(await driver.read(key, 'PUBLIC')).toBeNull();
    expect((await driver.readBuffer(key, 'PRIVATE'))?.toString()).toBe('hello');
    await driver.delete(key, 'PRIVATE');
    expect(await driver.exists(key, 'PRIVATE')).toBe(false);
    expect(driver.publicUrl(key)).toBe(`http://localhost:4000/media/${key}`);
  });
});

describe('S3 storage driver (offline)', () => {
  const config = {
    S3_BUCKET: 'poday-wala-media',
    S3_REGION: 'ap-south-1',
    S3_ENDPOINT: undefined,
    S3_ACCESS_KEY_ID: 'AKIAEXAMPLEEXAMPLE00',
    S3_SECRET_ACCESS_KEY: 'example-secret-access-key-example-0000000',
    S3_FORCE_PATH_STYLE: false,
    S3_PUBLIC_BASE_URL: undefined,
    S3_KEY_PREFIX: 'prod/',
    PUBLIC_API_URL: 'https://api.podaywala.example',
  };

  it('presigns GET URLs for private objects without network access', async () => {
    const driver = createS3StorageDriver(config);
    const key = generateStorageKey('webp');
    const url = new URL(await driver.getSignedUrl(key, { expiresInSeconds: 120 }));
    expect(url.hostname).toBe('poday-wala-media.s3.ap-south-1.amazonaws.com');
    expect(url.pathname).toBe(`/prod/private/${key}`);
    expect(url.searchParams.get('X-Amz-Expires')).toBe('120');
    expect(url.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('builds public URLs from the CDN base, or falls back to the API', () => {
    const key = generateStorageKey('jpg');
    expect(createS3StorageDriver(config).publicUrl(key)).toBe(`https://api.podaywala.example/media/${key}`);
    expect(createS3StorageDriver({ ...config, S3_PUBLIC_BASE_URL: 'https://cdn.podaywala.example' }).publicUrl(key)).toBe(
      `https://cdn.podaywala.example/prod/public/${key}`,
    );
  });
});
