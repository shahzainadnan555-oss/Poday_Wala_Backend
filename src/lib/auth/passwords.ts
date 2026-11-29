/**
 * Password hashing & policy (ARCHITECTURE.md §6): argon2id via @node-rs/argon2; minimum 8 characters
 * including a letter and a number. Never log or return passwords or hashes.
 */
import { hash, verify } from '@node-rs/argon2';

/** argon2id (the library's `Algorithm.Argon2id`; a const enum, so the value is inlined here). */
const ARGON2ID = 2;

/** argon2id cost parameters (OWASP-recommended baseline: 19 MiB, 2 iterations, 1 lane). */
const HASH_OPTIONS = { algorithm: ARGON2ID, memoryCost: 19_456, timeCost: 2, parallelism: 1 } as const;

/** User-facing description of the password rule. */
export const PASSWORD_RULE_MESSAGE = 'Use at least 8 characters, including a letter and a number.';

/** Returns a problem message when `password` breaks the policy, otherwise null. */
export function passwordPolicyProblem(password: string): string | null {
  if (typeof password !== 'string' || password.length < 8) return PASSWORD_RULE_MESSAGE;
  if (password.length > 128) return 'Use at most 128 characters.';
  if (!/[A-Za-z]/.test(password) || !/\d/.test(password)) return PASSWORD_RULE_MESSAGE;
  return null;
}

/** Hashes a password with argon2id (PHC string). */
export async function hashPassword(password: string): Promise<string> {
  return hash(password, HASH_OPTIONS);
}

/** Verifies a password against an argon2 hash (false on any malformed hash). */
export async function verifyPassword(passwordHash: string, password: string): Promise<boolean> {
  try {
    return await verify(passwordHash, password);
  } catch {
    return false;
  }
}
