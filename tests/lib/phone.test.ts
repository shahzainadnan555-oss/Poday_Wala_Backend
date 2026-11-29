import { describe, expect, it } from 'vitest';

import { formatPkMobileNational, isPkMobile, maskPhone, normalizePkMobile, PK_MOBILE_MESSAGE, requirePkMobile, zPkMobile } from '../../src/lib/phone';

describe('Pakistani mobile numbers', () => {
  it.each([
    ['03001234567', '+923001234567'],
    ['3001234567', '+923001234567'],
    ['+923001234567', '+923001234567'],
    ['923001234567', '+923001234567'],
    ['00923001234567', '+923001234567'],
    ['0300-1234567', '+923001234567'],
    ['+92 300 1234567', '+923001234567'],
    ['(0300) 123 4567', '+923001234567'],
    ['03331234567', '+923331234567'],
    ['03451234567', '+923451234567'],
    ['03121234567', '+923121234567'],
  ])('normalises %s to %s', (input, expected) => {
    expect(normalizePkMobile(input)).toBe(expected);
    expect(isPkMobile(input)).toBe(true);
  });

  it.each([
    ['0512345678', 'Islamabad landline'],
    ['+92512345678', 'Islamabad landline (international)'],
    ['+922134567890', 'Karachi landline'],
    ['0915123456', 'Peshawar landline'],
  ])('rejects landline %s (%s)', (input) => {
    expect(normalizePkMobile(input)).toBeNull();
  });

  it.each(['0300123456', '030012345678', '+14155552671', '+971501234567', '111111111', 'abc', '', '03001234567x', '0800 12345'])(
    'rejects invalid or foreign number %j',
    (input) => {
      expect(normalizePkMobile(input)).toBeNull();
      expect(isPkMobile(input)).toBe(false);
    },
  );

  it('requirePkMobile throws a VALIDATION_ERROR naming the field', () => {
    expect(requirePkMobile('0300 1234567')).toBe('+923001234567');
    expect(() => requirePkMobile('0512345678', 'contactPhone')).toThrowError(PK_MOBILE_MESSAGE);
    try {
      requirePkMobile('123', 'contactPhone');
    } catch (error) {
      expect(error).toMatchObject({ code: 'VALIDATION_ERROR', details: { fields: { contactPhone: PK_MOBILE_MESSAGE } } });
    }
  });

  it('zPkMobile parses to E.164 and reports a friendly message', () => {
    expect(zPkMobile.parse(' 03001234567 ')).toBe('+923001234567');
    const result = zPkMobile.safeParse('0512345678');
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toBe(PK_MOBILE_MESSAGE);
  });

  it('formats and masks numbers for display', () => {
    expect(formatPkMobileNational('+923001234567')).toBe('0300 1234567');
    expect(maskPhone('+923001234567')).toBe('+92 300 ****567');
  });
});
