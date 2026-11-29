/**
 * Location request schemas - OWNER: CATALOG.
 */
import { z } from 'zod';

import { CityStatus } from '../../lib/db';
import { zId } from '../../lib/http';
import { optionalQuery } from '../catalog/query-helpers';

/**
 * Pagination for small reference lists (provinces, cities, areas, units, categories, subcategories):
 * the standard `page`/`pageSize` envelope, but `pageSize` defaults to 100 (max 100) so one call returns
 * the whole list for pickers.
 */
export const referencePageQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(100),
});

const hintText = z.string().trim().max(200).nullish();
/** POST /locations/resolve - "Use my location" address autofill. `hints` = the phone's own reverse geocoder result. */
export const resolveBodySchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  hints: z
    .object({
      name: hintText,
      streetNumber: hintText,
      street: hintText,
      district: hintText,
      subregion: hintText,
      city: hintText,
      region: hintText,
      postalCode: hintText,
    })
    .nullish(),
});

/** Optional free-text filter (empty string = no filter). */
export const zFilterText = optionalQuery(z.string().trim().max(80).optional());

/** "ACTIVE,COMING_SOON" → ["ACTIVE", "COMING_SOON"]. */
export const zCityStatusList = z
  .string()
  .transform((value) =>
    value
      .split(',')
      .map((part) => part.trim().toUpperCase())
      .filter(Boolean),
  )
  .pipe(z.array(z.enum(CityStatus)).min(1).max(3));

/** A UUID or a slug (lowercase letters, digits and hyphens). */
export const zIdOrSlug = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .refine((value) => zId.safeParse(value).success || /^[a-z0-9]+(?:-[a-z0-9]+)*$/i.test(value), { message: 'Invalid id.' });

export const idOrSlugParamsSchema = z.object({ id: zIdOrSlug });

export const provincesQuerySchema = referencePageQuerySchema;

export const citiesQuerySchema = referencePageQuerySchema.extend({
  /** Comma-separated CityStatus values. Default: ACTIVE,COMING_SOON. */
  status: optionalQuery(zCityStatusList.optional()),
  provinceId: optionalQuery(zId.optional()),
  q: zFilterText,
});

export const areasQuerySchema = referencePageQuerySchema.extend({
  q: zFilterText,
});

/** True when `value` is a UUID (otherwise treat it as a slug). */
export function isUuid(value: string): boolean {
  return zId.safeParse(value).success;
}
