/**
 * Masking helpers for sensitive values shown in DTOs (never return full CNIC/IBAN - ARCHITECTURE.md §4).
 * Phone masking lives in src/lib/phone.ts (maskPhone).
 */

/** "PK36SCBL0000001123456702" → "PK36 **** **** **** 6702". */
export function maskIban(iban: string | null | undefined): string | null {
  if (!iban) return null;
  const compact = iban.replace(/\s+/g, '').toUpperCase();
  if (compact.length < 8) return '****';
  return `${compact.slice(0, 4)} **** **** **** ${compact.slice(-4)}`;
}

/** "35202-1234567-1" / "3520212345671" → "*****-***4567-1". */
export function maskCnic(cnic: string | null | undefined): string | null {
  if (!cnic) return null;
  const digits = cnic.replace(/\D/g, '');
  if (digits.length !== 13) return '*****-*******-*';
  return `*****-***${digits.slice(8, 12)}-${digits.slice(12)}`;
}

/** "ali.khan@example.com" → "a*******@example.com". */
export function maskEmail(email: string | null | undefined): string | null {
  if (!email) return null;
  const at = email.indexOf('@');
  if (at <= 0) return '***';
  const local = email.slice(0, at);
  return `${local[0]}${'*'.repeat(Math.max(1, local.length - 1))}${email.slice(at)}`;
}

/** Keeps the last `visible` characters: maskTail("ABCDEFGH", 3) → "*****FGH". */
export function maskTail(value: string | null | undefined, visible = 4): string | null {
  if (!value) return null;
  if (value.length <= visible) return '*'.repeat(value.length);
  return `${'*'.repeat(value.length - visible)}${value.slice(-visible)}`;
}
