/**
 * Dev payment simulator credentials and runtime configs (ARCHITECTURE.md §2 rule 4).
 *
 * These are PUBLICLY KNOWN TEST KEYS. They are only ever used for payments created with isSimulated=true,
 * which can only exist when the simulator is enabled (never in production). Callbacks signed with them are
 * accepted only for simulated payments.
 */
import { generateKeyPairSync, type KeyObject } from 'node:crypto';

import { env, readEnvSource } from '../../../config/env';
import { apiUrl, callbackUrl } from '../config';
import type { EasypaisaConfig } from '../providers/easypaisa/config';
import type { JazzcashConfig } from '../providers/jazzcash/config';
import type { SafepayConfig } from '../providers/safepay/config';

/** Path prefix of the in-process provider API emulation (never routed over HTTP). */
export const SIM_PROVIDER_BASE = '/pay/simulator/providers';

export const SIM_JAZZCASH = {
  merchantId: 'SIMJC00001',
  password: 'SimPass123',
  integritySalt: 'SIMULATOR-JAZZCASH-SALT-0001',
  merchantMpin: '1234',
} as const;

export const SIM_EASYPAISA = {
  storeId: '990001',
  accountNum: 'SIM-EWP-0001',
  username: 'sim-partner',
  password: 'sim-partner-password',
  fallbackEmail: 'payments-simulator@podaywala.local',
} as const;

export const SIM_SAFEPAY = {
  apiKey: 'sec_00000000-0000-4000-8000-0000000051ab',
  secretKey: 'sim_safepay_secret_key_not_for_production',
  /** Also the documented test-vector key (docs/integrations/cards-raast.md §6.2). */
  webhookSecret: 'pw_test_webhook_secret_do_not_use_in_prod',
} as const;

let rsa: { merchant: { privateKey: KeyObject; publicKey: KeyObject }; provider: { privateKey: KeyObject; publicKey: KeyObject } } | null = null;

/** Per-process RSA-2048 key pairs: ours (merchant) and the emulated Easypaisa's. */
export function simEasypaisaKeys() {
  rsa ??= {
    merchant: generateKeyPairSync('rsa', { modulusLength: 2048 }),
    provider: generateKeyPairSync('rsa', { modulusLength: 2048 }),
  };
  return rsa;
}

/** JazzCash runtime config for simulated payments (honours the wallet fallback switches for QA). */
export function simJazzcashConfig(): JazzcashConfig {
  const source = readEnvSource();
  const version = source.JAZZCASH_MWALLET_API_VERSION === '1.1' ? '1.1' : '2.0';
  const base = apiUrl(`${SIM_PROVIDER_BASE}/jazzcash`);
  return {
    env: 'sandbox',
    merchantId: SIM_JAZZCASH.merchantId,
    password: SIM_JAZZCASH.password,
    integritySalt: SIM_JAZZCASH.integritySalt,
    subMerchantId: '',
    returnUrl: callbackUrl('jazzcash', 'return'),
    redirectUrl: apiUrl('/pay/simulator/jazzcash/merchantform'),
    mwalletUrl: `${base}/api/${version === '2.0' ? 'v2' : 'v1'}/rest/payments/m-wallet`,
    inquiryUrl: `${base}/api/v2/rest/payments/status/inquiry`,
    walletRefundUrl: `${base}/api/v1/rest/payments/m-wallet/refund`,
    cardRefundUrl: `${base}/api/v1/rest/payments/mpgs/v2.0/authorize/refund`,
    walletApiVersion: version,
    walletFlow: source.JAZZCASH_WALLET_FLOW === 'page' ? 'page' : 'api',
    merchantMpin: SIM_JAZZCASH.merchantMpin,
    txnExpiryMinutes: null,
    apiTimeoutMs: 10_000,
  };
}

/** Easypaisa runtime config for simulated payments (IPN URLs must point at the emulator). */
export function simEasypaisaConfig(): EasypaisaConfig {
  const keys = simEasypaisaKeys();
  const api = new URL(env.PUBLIC_API_URL);
  const version = readEnvSource().EASYPAISA_API_VERSION === 'v4' ? 'v4' : 'v5';
  return {
    env: 'sandbox',
    baseUrl: apiUrl(`${SIM_PROVIDER_BASE}/easypaisa`),
    ipnHost: api.host,
    ipnPathPrefix: `${api.pathname.replace(/\/+$/, '')}${SIM_PROVIDER_BASE}/easypaisa/easypay-service/rest/`,
    ipnAllowHttp: true,
    apiVersion: version,
    storeId: SIM_EASYPAISA.storeId,
    accountNum: SIM_EASYPAISA.accountNum,
    username: SIM_EASYPAISA.username,
    password: SIM_EASYPAISA.password,
    merchantPrivateKey: keys.merchant.privateKey,
    easypaisaPublicKey: keys.provider.publicKey,
    hashKey: null,
    fallbackEmail: SIM_EASYPAISA.fallbackEmail,
    apiTimeoutMs: 10_000,
  };
}

/** Safepay runtime config for simulated payments (hosted checkout = our TEST MODE page). */
export function simSafepayConfig(): SafepayConfig {
  const source = readEnvSource();
  const cardMax = Number(source.SAFEPAY_CARD_MAX_AMOUNT_PKR);
  return {
    env: 'sandbox',
    apiBaseUrl: apiUrl(`${SIM_PROVIDER_BASE}/safepay`),
    checkoutBaseUrl: apiUrl('/pay/simulator/safepay/checkout'),
    apiKey: SIM_SAFEPAY.apiKey,
    secretKey: SIM_SAFEPAY.secretKey,
    webhookSecret: SIM_SAFEPAY.webhookSecret,
    webhookSecretPrevious: null,
    cardIntent: 'CYBERSOURCE',
    cardMaxAmountPkr: Number.isSafeInteger(cardMax) && cardMax > 0 ? cardMax : 200_000,
    raastExpiryMinutes: 15,
    raastMaxAmountPkr: null,
    httpTimeoutMs: 10_000,
  };
}
