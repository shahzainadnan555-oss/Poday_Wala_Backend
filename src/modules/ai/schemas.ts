/**
 * Request schemas of /api/v1/ai - OWNER: AI. Unknown keys are stripped (zod default).
 */
import { z } from 'zod';

import { AiGenKind, AiSessionStatus } from '../../lib/db';
import { pageQuerySchema, zId, zOptionalText, zRupees } from '../../lib/http';
import {
  GRASS_VALUES,
  LIGHTING_VALUES,
  MAINTENANCE_VALUES,
  PAVING_VALUES,
  PLANT_PREFERENCE_VALUES,
  SPACE_TYPE_VALUES,
  STYLE_VALUES,
  TILE_VALUES,
  WATER_FEATURE_VALUES,
} from './options';

/** Largest garden we accept (≈ 46 acres) - a sanity bound, not a business rule. */
export const MAX_AREA_SQFT = 2_000_000;
/** Longest side we accept, in feet. */
export const MAX_SIDE_FT = 5_000;
/** Customer free text limits. */
export const NOTES_MAX_LENGTH = 500;
export const INSTRUCTION_MAX_LENGTH = 500;
export const INSTRUCTION_MIN_LENGTH = 3;

const feet = z.number({ error: 'Enter a number of feet.' }).positive('Must be more than 0.').max(MAX_SIDE_FT);

/** The customer's design brief (stored as AiDesignSession.details). */
export const designDetailsSchema = z
  .object({
    spaceType: z.enum(SPACE_TYPE_VALUES),
    dimensions: z
      .object({
        lengthFt: feet.optional(),
        widthFt: feet.optional(),
      })
      .default({}),
    totalAreaSqft: z.number().positive('Must be more than 0.').max(MAX_AREA_SQFT).optional(),
    budgetMin: zRupees.optional(),
    budgetMax: zRupees.optional(),
    style: z.enum(STYLE_VALUES),
    plantPreferences: z
      .array(z.enum(PLANT_PREFERENCE_VALUES))
      .max(PLANT_PREFERENCE_VALUES.length)
      .default([])
      .transform((list) => [...new Set(list)]),
    grass: z.enum(GRASS_VALUES),
    paving: z.enum(PAVING_VALUES),
    tiles: z.enum(TILE_VALUES),
    lighting: z.enum(LIGHTING_VALUES),
    waterFeatures: z.enum(WATER_FEATURE_VALUES),
    maintenance: z.enum(MAINTENANCE_VALUES),
    notes: zOptionalText(NOTES_MAX_LENGTH),
  })
  .superRefine((value, ctx) => {
    const { lengthFt, widthFt } = value.dimensions;
    if ((lengthFt === undefined) !== (widthFt === undefined)) {
      ctx.addIssue({
        code: 'custom',
        path: ['dimensions', lengthFt === undefined ? 'lengthFt' : 'widthFt'],
        message: 'Enter both the length and the width (or leave both empty).',
      });
    }
    if (lengthFt !== undefined && widthFt !== undefined && lengthFt * widthFt > MAX_AREA_SQFT) {
      ctx.addIssue({ code: 'custom', path: ['dimensions'], message: 'This area is too large for one design.' });
    }
    if (value.budgetMin !== undefined && value.budgetMax !== undefined && value.budgetMin > value.budgetMax) {
      ctx.addIssue({ code: 'custom', path: ['budgetMax'], message: 'The maximum budget must be at least the minimum budget.' });
    }
  });

/** Parsed design details. */
export type DesignDetails = z.output<typeof designDetailsSchema>;

/** POST /sessions */
export const createSessionSchema = z.object({
  originalMediaId: zId,
  consent: z.literal(true, { error: 'Please agree to the photo processing terms to continue.' }),
  cityId: zId,
  details: designDetailsSchema,
});
export type CreateSessionInput = z.output<typeof createSessionSchema>;

/** GET /sessions */
export const listSessionsQuerySchema = pageQuerySchema.extend({
  status: z.enum(AiSessionStatus).optional(),
});

/** POST /sessions/:id/generations */
export const createGenerationSchema = z.object({
  kind: z.enum([AiGenKind.INITIAL, AiGenKind.VARIATION]),
  /** Defaults to the session's style. */
  style: z.enum(STYLE_VALUES).optional(),
});
export type CreateGenerationInput = z.output<typeof createGenerationSchema>;

/** POST /generations/:id/edit */
export const editGenerationSchema = z.object({
  instruction: z
    .string()
    .trim()
    .min(INSTRUCTION_MIN_LENGTH, `Describe the change in at least ${INSTRUCTION_MIN_LENGTH} characters.`)
    .max(INSTRUCTION_MAX_LENGTH, `Keep the change request under ${INSTRUCTION_MAX_LENGTH} characters.`),
});

/** POST /generations/:id/save */
export const saveGenerationSchema = z.object({
  saved: z.boolean().default(true),
});

/** Paginated lists. */
export const pageOnlyQuerySchema = pageQuerySchema;

/** :id params. */
export const idParams = z.object({ id: zId });
