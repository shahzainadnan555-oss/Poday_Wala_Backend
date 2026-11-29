/**
 * Provider-agnostic Raast P2M interface (docs/integrations/cards-raast.md §5.1). Safepay is the first
 * implementation; a bank / 1LINK / PSP adapter can be added later behind the same interface without touching
 * the payments core. Amounts are whole PKR at this boundary; adapters convert to provider units.
 *
 * Rules (§5.2): success comes only from getStatus() (authenticated server-to-server); verify amount, currency
 * PKR and the reference before success; never store or log payer identifiers; one provider request per payment
 * attempt (retries after timeouts first call getStatus()).
 */
export type RaastFlow = 'DYNAMIC_QR' | 'RTP_NOW';

export type RaastPayer = { kind: 'RAAST_ID'; mobileE164: string } | { kind: 'IBAN'; iban: string };

export interface RaastInitiateInput {
  payment: { id: string; ref: string; amountPkr: number; expiresAt: Date };
  flow: RaastFlow;
  /** Required when flow === 'RTP_NOW'. */
  payer?: RaastPayer;
  /** Clamped by the adapter to its own range (Safepay 1..180). */
  expiresInMinutes: number;
  client?: { ip?: string | null; userAgent?: string | null };
}

export type RaastInitiateResult =
  | { flow: 'DYNAMIC_QR'; providerRef: string; attemptRef: string; qrPayload: string; expiresAt: Date; raw: unknown }
  | { flow: 'RTP_NOW'; providerRef: string; attemptRef: string; expiresAt: Date; raw: unknown };

export type RaastStatus = 'PENDING' | 'PROCESSING' | 'SUCCEEDED' | 'FAILED' | 'EXPIRED' | 'REVERSED' | 'REFUNDED' | 'PARTIALLY_REFUNDED' | 'UNKNOWN';

export interface RaastStatusResult {
  status: RaastStatus;
  /** Provider-native status, e.g. "INITIATED", "CAPTURED", "REJECTED". */
  rawStatus: string;
  /** Amount reported by the provider in minor units (verify === payment.amount × 100). */
  amountMinor: number | null;
  currency: string | null;
  /** Merchant reference reported by the provider (our Payment.ref). */
  reportedRef: string | null;
  /** Instrument/intent reported (must be Raast). */
  instrument: string | null;
  providerTxnId: string | null;
  failureCode: string | null;
  expiresAt: Date | null;
  /** True when the provider answered with authenticated data. */
  authentic: boolean;
  /** Sanitized provider payload for PaymentEvent. */
  raw: unknown;
}

export interface RaastProvider {
  readonly key: string;
  isConfigured(): boolean;
  supports(flow: RaastFlow): boolean;
  initiate(input: RaastInitiateInput): Promise<RaastInitiateResult>;
  getStatus(ref: { providerRef: string; paymentRef: string }): Promise<RaastStatusResult>;
  cancel?(ref: { providerRef: string; attemptRef: string }): Promise<void>;
  /** null = refunds are manual (bank transfer by finance). */
  refund: null | ((input: { providerRef: string; amountPkr: number; reason: string }) => Promise<{ providerRefundId?: string; status: 'COMPLETED' | 'PROCESSING' | 'FAILED' }>);
}
