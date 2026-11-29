/**
 * Search text normalisation and simple relevance scoring (catalog listings & grouped search).
 *
 * Matching is case-insensitive substring matching (PostgreSQL ILIKE / Prisma `contains` with
 * `mode: 'insensitive'`). Every token must match somewhere (AND); ranking favours matches in the name.
 * LIKE wildcards (% _) and backslashes are stripped from user input, so input can never widen a pattern.
 */

/** A normalised search query. */
export interface SearchText {
  /** Cleaned phrase (2-100 chars). */
  phrase: string;
  /** Lowercased distinct tokens of at least 2 characters (max 6); the phrase itself when none qualify. */
  tokens: string[];
}

/** Minimum length of a search phrase. */
export const MIN_SEARCH_LENGTH = 2;
const MAX_SEARCH_LENGTH = 100;
const MAX_TOKENS = 6;

/** Normalises raw user input; returns null when nothing searchable (< 2 characters) remains. */
export function parseSearchText(raw: string | null | undefined): SearchText | null {
  if (!raw) return null;
  const phrase = raw
    .normalize('NFKC')
    .replace(/[%_\\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_SEARCH_LENGTH)
    .trim();
  if (phrase.length < MIN_SEARCH_LENGTH) return null;
  const lower = phrase.toLowerCase();
  const tokens = [...new Set(lower.split(' ').filter((token) => token.length >= 2))].slice(0, MAX_TOKENS);
  return { phrase, tokens: tokens.length > 0 ? tokens : [lower] };
}

/** ILIKE pattern for "contains". Input must come from {@link parseSearchText} (wildcards already stripped). */
export function likeContains(value: string): string {
  return `%${value}%`;
}

/** ILIKE pattern for "starts with". */
export function likePrefix(value: string): string {
  return `${value}%`;
}

/**
 * Relevance score of a record for in-memory ranking (small reference sets such as categories and
 * services). Returns 0 when a token matches none of the fields.
 */
export function matchScore(search: SearchText, primary: string, secondary: ReadonlyArray<string | null | undefined> = []): number {
  const name = primary.toLowerCase();
  const others = secondary.map((value) => (value ?? '').toLowerCase());
  const phrase = search.phrase.toLowerCase();
  let score = 0;
  for (const token of search.tokens) {
    if (name.includes(token)) {
      score += 10;
      const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (new RegExp(`(^|[^\\p{L}\\p{N}])${escaped}($|[^\\p{L}\\p{N}])`, 'u').test(name)) score += 8;
      else if (new RegExp(`(^|[^\\p{L}\\p{N}])${escaped}`, 'u').test(name)) score += 4;
    } else if (others.some((value) => value.includes(token))) {
      score += 3;
    } else {
      return 0;
    }
  }
  if (name === phrase) score += 100;
  else if (name.startsWith(phrase)) score += 40;
  else if (name.includes(phrase)) score += 25;
  return score;
}
