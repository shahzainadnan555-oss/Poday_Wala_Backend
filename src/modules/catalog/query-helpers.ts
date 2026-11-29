/**
 * Query-string helpers shared by the CATALOG modules (catalog, locations, reviews): an optional query
 * parameter sent with an empty value (`?sort=&inStock=`) counts as "not given" instead of a 400.
 */
import { z } from 'zod';

import { zQueryBoolean } from '../../lib/http';

/** '' / '   ' → undefined (anything else unchanged). */
export const emptyToUndefined = (value: unknown): unknown => (typeof value === 'string' && value.trim() === '' ? undefined : value);

/** Wraps a schema so an empty query value is treated as absent (the schema's default / optional applies). */
export function optionalQuery<S extends z.ZodType>(schema: S) {
  return z.preprocess(emptyToUndefined, schema);
}

/** Optional query boolean (true/false/1/0/yes/no; empty = not given). */
export const zOptionalQueryBoolean = optionalQuery(zQueryBoolean.optional());
