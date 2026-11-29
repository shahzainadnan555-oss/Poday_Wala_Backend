/**
 * Provider registry: which adapter serves which method, with the real runtime (configured credentials +
 * network) or the dev simulator runtime (test keys + in-process emulation).
 *
 *   JAZZCASH  → jazzcash (REST wallet v2.0; fallbacks by config)
 *   EASYPAISA → easypaisa (REST MA v5/v4)
 *   CARD      → safepay hosted checkout (CARD_GATEWAY_PROVIDER=safepay) or jazzcash MPAY (=jazzcash)
 *   RAAST     → RaastProvider "safepay" (RAAST_PROVIDER=safepay)
 *
 * New payments use the real adapter when it is configured, otherwise the simulator when it is enabled
 * (never in production). Existing payments always use the adapter recorded on the row (provider key +
 * isSimulated).
 */
import type { Payment, PaymentMethod } from '../../../lib/db';
import { logger } from '../../../lib/logger';
import { isPaymentSimulatorEnabled } from '../config';
import { simulatorTransport } from '../simulator/emulator';
import { simEasypaisaConfig, simJazzcashConfig, simSafepayConfig } from '../simulator/keys';
import type { PaymentProvider, ProviderKey } from '../types';
import { createEasypaisaAdapter } from './easypaisa/adapter';
import { easypaisaConfigState, resetEasypaisaConfigCache } from './easypaisa/config';
import { fetchTransport } from './http';
import { createJazzcashCardAdapter, createJazzcashWalletAdapter } from './jazzcash/adapter';
import { jazzcashConfigState, resetJazzcashConfigCache } from './jazzcash/config';
import { createRaastAdapter } from './raast/adapter';
import { createSafepayRaastProvider } from './raast/safepay';
import { createSafepayCardAdapter } from './safepay/card-adapter';
import { resetSafepayConfigCache, safepayConfigState } from './safepay/config';

const cache = new Map<string, PaymentProvider>();
let raastDisabledUntil = 0;

/** Raast was reported unavailable by the provider (capabilities.RAAST=false): hide it for 10 minutes. */
export function markRaastTemporarilyUnavailable(): void {
  raastDisabledUntil = Date.now() + 10 * 60_000;
}

/** True while Raast is auto-disabled. */
export function isRaastTemporarilyUnavailable(): boolean {
  return Date.now() < raastDisabledUntil;
}

/** Card acquirer selected by CARD_GATEWAY_PROVIDER (default and simulator default: safepay). */
function cardProviderKey(): ProviderKey {
  return safepayConfigState().cardProvider ?? 'safepay';
}

function build(method: PaymentMethod, providerKey: ProviderKey, simulated: boolean): PaymentProvider {
  const transport = simulated ? simulatorTransport : fetchTransport;
  switch (method) {
    case 'JAZZCASH':
      return createJazzcashWalletAdapter({ config: simulated ? simJazzcashConfig() : jazzcashConfigState().config, transport, simulated });
    case 'EASYPAISA':
      return createEasypaisaAdapter({ config: simulated ? simEasypaisaConfig() : easypaisaConfigState().config, transport, simulated });
    case 'CARD':
      if (providerKey === 'jazzcash') {
        return createJazzcashCardAdapter({ config: simulated ? simJazzcashConfig() : jazzcashConfigState().config, transport, simulated });
      }
      return createSafepayCardAdapter({ config: simulated ? simSafepayConfig() : safepayConfigState().cardProvider === 'safepay' ? safepayConfigState().config : null, transport, simulated });
    case 'RAAST': {
      const state = safepayConfigState();
      const config = simulated ? simSafepayConfig() : state.raastProvider === 'safepay' ? state.config : null;
      return createRaastAdapter({
        provider: createSafepayRaastProvider(config, transport),
        key: 'safepay',
        simulated,
        expiryMinutes: config?.raastExpiryMinutes ?? 15,
        maxAmountPkr: config?.raastMaxAmountPkr ?? null,
        onUnavailable: markRaastTemporarilyUnavailable,
      });
    }
    default:
      throw new Error(`Unsupported payment method ${String(method)}`);
  }
}

/** Adapter for (method, provider, runtime) - memoized. */
export function getAdapter(method: PaymentMethod, providerKey: ProviderKey, simulated: boolean): PaymentProvider {
  const key = `${method}:${providerKey}:${simulated ? 'sim' : 'real'}`;
  let adapter = cache.get(key);
  if (!adapter) {
    adapter = build(method, providerKey, simulated);
    cache.set(key, adapter);
  }
  return adapter;
}

/** The real adapter that would serve `method` now. */
export function realAdapterFor(method: PaymentMethod): PaymentProvider {
  const providerKey: ProviderKey = method === 'JAZZCASH' ? 'jazzcash' : method === 'EASYPAISA' ? 'easypaisa' : method === 'CARD' ? cardProviderKey() : 'safepay';
  return getAdapter(method, providerKey, false);
}

/** Adapter for a NEW payment: the configured real adapter, else the simulator, else null. */
export function adapterForNewPayment(method: PaymentMethod): PaymentProvider | null {
  const real = realAdapterFor(method);
  if (real.isConfigured()) return real;
  if (isPaymentSimulatorEnabled()) {
    const providerKey: ProviderKey = method === 'JAZZCASH' ? 'jazzcash' : method === 'EASYPAISA' ? 'easypaisa' : method === 'CARD' ? cardProviderKey() : 'safepay';
    return getAdapter(method, providerKey, true);
  }
  return null;
}

/** Adapter recorded on an existing payment (null when a simulated payment exists but the simulator is off). */
export function adapterForPayment(payment: Pick<Payment, 'method' | 'provider' | 'isSimulated'>): PaymentProvider | null {
  const providerKey = payment.provider as ProviderKey;
  if (!['jazzcash', 'easypaisa', 'safepay'].includes(providerKey)) {
    logger.error({ provider: payment.provider }, 'Payment has an unknown provider key');
    return null;
  }
  if (payment.isSimulated && !isPaymentSimulatorEnabled()) return null;
  return getAdapter(payment.method, providerKey, payment.isSimulated);
}

/** Configuration problems of every provider (logged at boot; production refuses to boot on them). */
export function providerConfigProblems(): string[] {
  return [...jazzcashConfigState().problems, ...easypaisaConfigState().problems, ...safepayConfigState().problems];
}

/** Clears adapter and config caches (tests that change provider env vars). */
export function resetPaymentProvidersForTests(): void {
  cache.clear();
  raastDisabledUntil = 0;
  resetJazzcashConfigCache();
  resetEasypaisaConfigCache();
  resetSafepayConfigCache();
}
