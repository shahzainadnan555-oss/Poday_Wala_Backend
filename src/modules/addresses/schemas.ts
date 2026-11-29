/**
 * Address request schemas - OWNER: ENGAGEMENT. Pakistani addresses only (ARCHITECTURE.md §2 rule 1):
 * the city/area are checked against our City/Area tables in ./service.ts; the contact phone must be a
 * Pakistani MOBILE number (stored E.164); coordinates must fall inside Pakistan's bounding box;
 * postal codes have 5 digits.
 */
import { z } from 'zod';

import { zId } from '../../lib/http';
import { zPkMobile } from '../../lib/phone';

/** Generous bounding box of Pakistan (incl. Gilgit-Baltistan and AJK). */
export const PK_BOUNDS = { latMin: 23.5, latMax: 37.2, lngMin: 60.5, lngMax: 78.0 } as const;

const OUTSIDE_PK = 'This location is outside Pakistan.';
const zLat = z.number().min(PK_BOUNDS.latMin, OUTSIDE_PK).max(PK_BOUNDS.latMax, OUTSIDE_PK);
const zLng = z.number().min(PK_BOUNDS.lngMin, OUTSIDE_PK).max(PK_BOUNDS.lngMax, OUTSIDE_PK);
const zPostalCode = z.string().trim().regex(/^\d{5}$/, 'Pakistani postal codes have 5 digits.');

/** Optional text on create: "" → undefined. */
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform((value) => (value ? value : undefined));

/** Optional text on update: "" / null → null (clear), undefined → unchanged. */
const clearableText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullable()
    .optional()
    .transform((value) => (value === undefined ? undefined : value ? value : null));

const contactName = z.string().trim().min(2, 'Enter the name of the person to contact.').max(100);
const line1 = z.string().trim().min(3, 'Enter the house number and street.').max(200);

function bothOrNeither(value: { lat?: number | null; lng?: number | null }): boolean {
  return (value.lat === undefined) === (value.lng === undefined) && (value.lat === null) === (value.lng === null);
}
const COORDINATES_MESSAGE = 'Send both latitude and longitude, or neither.';

/** POST /me/addresses */
export const createAddressBody = z
  .object({
    label: optionalText(40),
    contactName,
    contactPhone: zPkMobile,
    line1,
    line2: optionalText(200),
    cityId: zId,
    areaId: zId.nullish().transform((value) => value ?? undefined),
    postalCode: z
      .union([zPostalCode, z.literal('')])
      .optional()
      .transform((value) => (value ? value : undefined)),
    lat: zLat.optional(),
    lng: zLng.optional(),
    notes: optionalText(500),
    isDefault: z.boolean().optional(),
  })
  .refine(bothOrNeither, { message: COORDINATES_MESSAGE, path: ['lat'] });

export type CreateAddressInput = z.output<typeof createAddressBody>;

/** PATCH /me/addresses/:id - omitted = unchanged, null/"" = cleared (optional fields only). */
export const updateAddressBody = z
  .object({
    label: clearableText(40),
    contactName: contactName.optional(),
    contactPhone: zPkMobile.optional(),
    line1: line1.optional(),
    line2: clearableText(200),
    cityId: zId.optional(),
    areaId: zId.nullable().optional(),
    postalCode: z
      .union([zPostalCode, z.literal(''), z.null()])
      .optional()
      .transform((value) => (value === undefined ? undefined : value ? value : null)),
    lat: zLat.nullable().optional(),
    lng: zLng.nullable().optional(),
    notes: clearableText(500),
    isDefault: z.boolean().optional(),
  })
  .refine(bothOrNeither, { message: COORDINATES_MESSAGE, path: ['lat'] });

export type UpdateAddressInput = z.output<typeof updateAddressBody>;
