/**
 * Payment method availability - OWNER: PAYMENTS (ARCHITECTURE.md §7).
 *
 * A method is enabled when the owner keeps it in `payments.enabledMethods` AND (its adapter is configured
 * OR the dev payment simulator is on - never in production). Disabled methods carry a user-safe reason.
 * {@link getPaymentMethodsForAmount} additionally applies per-method amount limits (e.g. Safepay's card
 * ticket limit) for the method picker of a specific payable. Cash is not a method and never will be.
 */
import { PaymentMethod } from '../../lib/db';
import { getSetting } from '../../lib/settings';
import { isPaymentSimulatorEnabled } from './config';
import { adapterForNewPayment, isRaastTemporarilyUnavailable, realAdapterFor } from './providers';
import { METHOD_LABELS } from './types';

/** One entry of `GET /api/v1/meta/config` → `paymentMethods`. */
export interface PaymentMethodOption {
  method: PaymentMethod;
  enabled: boolean;
  label: string;
  /** Why the method is unavailable (safe to show to users). */
  reason?: string;
  /** True when payments run on the development simulator ("TEST MODE"); never true in production. */
  testMode?: boolean;
}

/** Display labels. */
export const PAYMENT_METHOD_LABELS: Record<PaymentMethod, string> = METHOD_LABELS;

/** Display order. */
export const PAYMENT_METHOD_ORDER: readonly PaymentMethod[] = ['JAZZCASH', 'EASYPAISA', 'RAAST', 'CARD'];

/** Availability of every payment method, in display order. */
export async function getPaymentMethodAvailability(): Promise<PaymentMethodOption[]> {
  const enabledBySetting = new Set<PaymentMethod>(await getSetting('payments.enabledMethods'));
  return PAYMENT_METHOD_ORDER.map((method) => {
    const label = PAYMENT_METHOD_LABELS[method];
    if (!enabledBySetting.has(method)) return { method, enabled: false, label, reason: 'Not available right now' };
    if (method === 'RAAST' && isRaastTemporarilyUnavailable()) return { method, enabled: false, label, reason: 'Raast is temporarily unavailable' };
    if (realAdapterFor(method).isConfigured()) return { method, enabled: true, label };
    if (isPaymentSimulatorEnabled()) return { method, enabled: true, label, testMode: true };
    return { method, enabled: false, label, reason: 'Not configured yet' };
  });
}

/** Availability for a specific amount (method limits applied). */
export async function getPaymentMethodsForAmount(amount: number): Promise<PaymentMethodOption[]> {
  const options = await getPaymentMethodAvailability();
  return options.map((option) => {
    if (!option.enabled) return option;
    const adapter = adapterForNewPayment(option.method);
    if (!adapter) return { ...option, enabled: false, reason: 'Not configured yet' };
    const problem = adapter.validateRequest({ amount, wallet: { mobileNumber: '+923000000000', cnicLast6: '000000' } });
    if (problem?.code === 'AMOUNT_ABOVE_METHOD_LIMIT') return { ...option, enabled: false, reason: problem.message };
    return option;
  });
}

/** True when `method` can be used right now. */
export async function isPaymentMethodEnabled(method: PaymentMethod): Promise<boolean> {
  return (await getPaymentMethodAvailability()).some((option) => option.method === method && option.enabled);
}
