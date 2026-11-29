/**
 * JazzCash response-code classification (docs/integrations/jazzcash.md §5.1) and user-safe messages.
 */

/** How a code must be handled. */
export type JazzcashCodeClass = 'SUCCESS' | 'PENDING' | 'CASH' | 'CUSTOMER_FAILURE' | 'MERCHANT_ERROR' | 'TRANSIENT' | 'NOT_FOUND' | 'UNKNOWN';

const SUCCESS = new Set(['000', '121']);
const PENDING = new Set(['157', '210', '349']);
const CASH = new Set(['124']);
const NOT_FOUND = new Set(['109']);
const CUSTOMER = new Set(['001', '002', '003', '004', '014', '015', '016', '024', '060', '067', '102', '103', '104', '105', '106', '107', '108', '112', '116', '402', '404', '405', '408', '409', '410', '411', '412', '414', '415', '416', '419', '421', '422', '423', '424', '425', '426', '453']);
const MERCHANT = new Set(['101', '110', '111', '115', '117', '135']);
const TRANSIENT = new Set(['055', '058', '059', '062', '063', '066', '095', '118', '127', '134', '199', '401', '403', '406', '407', '429', '999']);

/** Classifies a JazzCash response code. */
export function classifyJazzcashCode(code: string | null | undefined): JazzcashCodeClass {
  if (!code) return 'UNKNOWN';
  if (SUCCESS.has(code)) return 'SUCCESS';
  if (PENDING.has(code)) return 'PENDING';
  if (CASH.has(code)) return 'CASH';
  if (NOT_FOUND.has(code)) return 'NOT_FOUND';
  if (CUSTOMER.has(code)) return 'CUSTOMER_FAILURE';
  if (MERCHANT.has(code)) return 'MERCHANT_ERROR';
  if (TRANSIENT.has(code)) return 'TRANSIENT';
  const n = Number(code);
  if (Number.isInteger(n) && n >= 430 && n <= 450) return 'TRANSIENT';
  return 'UNKNOWN';
}

/** Our failure code + user-safe message for a JazzCash failure code. */
export function jazzcashFailure(code: string): { failureCode: string; failureMessage: string } {
  switch (code) {
    case '112':
    case '410':
    case '412':
      return { failureCode: 'CANCELLED_BY_USER', failureMessage: 'The payment was cancelled in JazzCash.' };
    case '004':
    case '405':
    case '453':
      return { failureCode: 'INSUFFICIENT_BALANCE', failureMessage: "There isn't enough balance in the account. Please top up or choose another method." };
    case '001':
    case '105':
    case '106':
    case '107':
      return { failureCode: 'LIMIT_EXCEEDED', failureMessage: 'Your JazzCash limit was exceeded. Please try another payment method.' };
    case '002':
      return { failureCode: 'ACCOUNT_NOT_FOUND', failureMessage: 'No JazzCash account was found for this number.' };
    case '003':
    case '067':
    case '103':
      return { failureCode: 'ACCOUNT_INACTIVE', failureMessage: 'This JazzCash account cannot make payments right now.' };
    case '024':
    case '060':
      return { failureCode: 'NOT_APPROVED', failureMessage: 'The payment was not approved (incorrect MPIN).' };
    case '116':
      return { failureCode: 'PAYMENT_EXPIRED', failureMessage: 'The JazzCash request expired before it was approved.' };
    default: {
      const n = Number(code);
      if (n >= 400 && n < 460) return { failureCode: 'CARD_DECLINED', failureMessage: 'Your card payment was declined. Please try another card or method.' };
      return { failureCode: 'PROVIDER_DECLINED', failureMessage: 'JazzCash could not complete this payment. Please try again or choose another method.' };
    }
  }
}

/** Transaction types that are digital (never OTC / DD / unknown). */
export const JAZZCASH_DIGITAL_TXN_TYPES = new Set(['MWALLET', 'MPAY', 'MIGS', 'PAY']);
