import { describe, expect, it } from 'vitest';

import { decryptField, encryptField, hmac, isEncryptedField, randomDigits, randomToken, timingSafeEqualStr } from '../../src/lib/crypto';
import { maskCnic, maskEmail, maskIban } from '../../src/lib/mask';
import { allocateProportionally, applyBps, assertRupees, formatBps, formatPKR, microUsdToPkr, toPaisa } from '../../src/lib/money';

describe('money', () => {
  it('applies basis points with half-up rounding', () => {
    expect(applyBps(10_000, 1000)).toBe(1000);
    expect(applyBps(1005, 700)).toBe(70);
    expect(applyBps(15, 1000)).toBe(2);
    expect(applyBps(14, 1000)).toBe(1);
    expect(applyBps(999_999_999, 10_000)).toBe(999_999_999);
  });

  it('allocates proportionally without losing a rupee', () => {
    expect(allocateProportionally(100, [1, 1, 1])).toEqual([34, 33, 33]);
    const parts = allocateProportionally(9_999, [5_000, 3_000, 1_999]);
    expect(parts.reduce((a, b) => a + b, 0)).toBe(9_999);
    expect(allocateProportionally(10, [0, 5])).toEqual([0, 10]);
  });

  it('formats rupees like the app', () => {
    expect(formatPKR(1250)).toBe('Rs 1,250');
    expect(formatPKR(1_234_567)).toBe('Rs 1,234,567');
    expect(formatPKR(-500)).toBe('-Rs 500');
    expect(formatBps(750)).toBe('7.5%');
  });

  it('guards integer rupee amounts', () => {
    expect(() => assertRupees(10.5)).toThrow(RangeError);
    expect(() => assertRupees(-1)).toThrow(RangeError);
    expect(toPaisa(1250)).toBe(125_000);
    expect(microUsdToPkr(40_000, 280)).toBe(11);
  });
});

describe('crypto', () => {
  it('encrypts fields with AES-256-GCM and detects tampering', () => {
    const iban = 'PK36SCBL0000001123456702';
    const encrypted = encryptField(iban, 'payoutIban');
    expect(isEncryptedField(encrypted)).toBe(true);
    expect(encrypted).not.toContain(iban);
    expect(encryptField(iban, 'payoutIban')).not.toBe(encrypted);
    expect(decryptField(encrypted, 'payoutIban')).toBe(iban);

    expect(() => decryptField(encrypted, 'cnicNumber')).toThrow();
    const parts = encrypted.split(':');
    const last = parts.at(-1) ?? '';
    parts[parts.length - 1] = `${last.slice(0, -2)}${last.endsWith('AA') ? 'BB' : 'AA'}`;
    expect(() => decryptField(parts.join(':'), 'payoutIban')).toThrow();
  });

  it('generates random codes and tokens', () => {
    const code = randomDigits(6);
    expect(code).toMatch(/^\d{6}$/);
    expect(randomToken()).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(new Set(Array.from({ length: 50 }, () => randomToken())).size).toBe(50);
  });

  it('computes HMACs and compares in constant time', () => {
    expect(hmac('key', 'data')).toBe(hmac('key', 'data'));
    expect(hmac('key', 'data')).not.toBe(hmac('other', 'data'));
    expect(timingSafeEqualStr('abc', 'abc')).toBe(true);
    expect(timingSafeEqualStr('abc', 'abd')).toBe(false);
    expect(timingSafeEqualStr('abc', 'abcd')).toBe(false);
  });

  it('masks sensitive values', () => {
    expect(maskIban('PK36SCBL0000001123456702')).toBe('PK36 **** **** **** 6702');
    expect(maskCnic('35202-1234567-1')).toBe('*****-***4567-1');
    expect(maskEmail('ali.khan@example.com')).toBe('a*******@example.com');
  });
});
