/**
 * Estimator request schemas - OWNER: ENGAGEMENT. Calculator-specific `inputs` are validated by
 * ./calculators.ts (parseInputs).
 */
import { z } from 'zod';

import { pageQuerySchema, zId } from '../../lib/http';
import { CALCULATOR_KEYS } from './calculators';

/** POST /estimator/:calculator/estimate */
export const estimateBody = z.object({
  cityId: zId,
  areaId: zId.nullish().transform((value) => value ?? null),
  productId: zId.nullish().transform((value) => value ?? null),
  inputs: z.record(z.string(), z.unknown()).default({}),
});

/** GET /estimator/calculators?cityId= */
export const calculatorsQuery = z.object({
  cityId: zId.optional(),
});

/** GET /estimator/products */
export const productsQuery = pageQuerySchema.extend({
  calculator: z.enum(CALCULATOR_KEYS),
  /** Product slot: main (default), soil (grass), sprinkler (irrigation); plants use main. */
  slot: z.enum(['main', 'soil', 'sprinkler']).default('main'),
  cityId: zId,
  areaId: zId.optional(),
  q: z
    .string()
    .trim()
    .max(80)
    .optional()
    .transform((value) => (value ? value : undefined)),
  sort: z.enum(['price_asc', 'price_desc', 'rating']).default('price_asc'),
});

/** POST /estimator/saved */
export const saveEstimateBody = estimateBody.extend({
  calculator: z.enum(CALCULATOR_KEYS),
  name: z
    .string()
    .trim()
    .max(80)
    .optional()
    .transform((value) => (value ? value : undefined)),
});

/** GET /estimator/saved */
export const savedListQuery = pageQuerySchema;
