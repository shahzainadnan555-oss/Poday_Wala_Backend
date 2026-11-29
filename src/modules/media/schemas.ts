/**
 * Media validation schemas - OWNER: FOUNDATION.
 */
import { z } from 'zod';

import { MediaKind, MediaVisibility } from '../../lib/db';

/** Multipart text fields of POST /api/v1/media. */
export const uploadFieldsSchema = z.object({
  kind: z.enum(MediaKind, { message: 'Choose what this photo is for (kind).' }),
  visibility: z.enum(MediaVisibility).optional(),
});

/** `:key` of the media file routes. */
export const mediaKeyParamsSchema = z.object({
  key: z.string().regex(/^[a-f0-9]{32}\.(jpg|png|webp)$/, 'Invalid media key.'),
});
