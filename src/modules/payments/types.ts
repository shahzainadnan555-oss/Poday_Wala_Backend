/**
 * Payments core types: the provider adapter interface, normalized provider results and next actions.
 *
 * Every adapter (src/modules/payments/providers/<name>/) implements {@link PaymentProvider}. Provider
 * results (callback, IPN, webhook, inquiry, initiate response) are normalized into {@link ProviderResult}
 * and go through ONE function: applyProviderResult() in ./state.ts.
 */
import type { Payment, PaymentEventKind, PaymentMethod } from '../../lib/db';
import type { HttpTransport } from './providers/http';

/** Adapter keys stored in Payment.provider. */
export type ProviderKey = 'jazzcash' | 'easypaisa' | 'safepay';

/** What the app must do next (ARCHITECTURE.md §7). URLs are built with fresh short-lived tokens. */
export type NextActionDTO =
  | { type: 'REDIRECT'; url: string; simulatorUrl?: string }
  | { type: 'WALLET_APPROVAL'; message: string; provider: string; mobileNumberMasked: string | null; expiresAt: string | null; simulatorUrl?: string }
  | { type: 'QR'; qrPayload: string; expiresAt: string; isTestPayload: boolean; simulatorUrl?: string }
  | { type: 'NONE' };

/** Next action as stored in Payment.nextAction (no tokens; the DTO adds them). */
export type StoredNextAction =
  | { type: 'REDIRECT'; target: 'LAUNCH' }
  | { type: 'WALLET_APPROVAL'; message: string; expiresAt?: string | null }
  | { type: 'QR'; qrPayload: string; expiresAt: string; isTestPayload?: boolean }
  | { type: 'NONE' };

/** Wallet details collected by the app (E.164 mobile, last 6 CNIC digits for JazzCash v2.0). */
export interface WalletInput {
  mobileNumber: string;
  cnicLast6?: string | null;
}

/** Context passed to {@link PaymentProvider.initiate}. */
export interface InitiateContext {
  wallet: WalletInput | null;
  payer: { id: string; email: string | null; emailVerified: boolean };
  description: string;
  client: { ip: string | null; userAgent: string | null };
}

/** A provider request/response worth logging as a PaymentEvent (sanitized by the core). */
export interface ProviderEventLog {
  kind: PaymentEventKind;
  payload: unknown;
  signatureValid?: boolean | null;
  processingError?: string | null;
}

/** Result of {@link PaymentProvider.initiate}. */
export interface InitiateOutcome {
  nextAction: StoredNextAction;
  status?: 'PENDING' | 'PROCESSING';
  providerTxnId?: string | null;
  /** Merged into Payment.metadata[provider key]. */
  metadata?: Record<string, unknown>;
  /** Wallet flows: the provider call runs in the background (it blocks while the customer approves). */
  deferredWallet?: WalletInput | null;
  nextInquiryAt?: Date | null;
  events?: ProviderEventLog[];
}

/** Normalized provider outcome (ARCHITECTURE.md §7 step 3). */
export type ProviderStatus = 'SUCCEEDED' | 'FAILED' | 'CANCELLED' | 'EXPIRED' | 'PROCESSING' | 'PENDING' | 'REVERSED' | 'UNKNOWN';

/** A provider report about one payment. Only `verified` results may change state. */
export interface ProviderResult {
  status: ProviderStatus;
  /** True when authenticated (server-to-server call over TLS with valid signature/hash, or a verified signature). */
  verified: boolean;
  /** Amount reported by the provider in minor units (paisa). Required for SUCCEEDED. */
  amountMinor?: number | null;
  /** Currency reported (adapters set "PKR" when the protocol implies it). Required for SUCCEEDED. */
  currency?: string | null;
  /** Merchant reference as reported by the provider (compared with Payment.providerRef ?? Payment.ref). */
  reportedRef?: string | null;
  /** Instrument / transaction type reported (MWALLET, MPAY, MA, CYBERSOURCE, RAAST ...). */
  instrument?: string | null;
  /** The provider reported a cash / OTC / voucher method or indicator → never SUCCESSFUL. */
  cash?: boolean;
  /** Digital, but not the instrument we asked for (accepted and flagged for finance). */
  unexpectedInstrument?: boolean;
  /** Not the instrument the method requires (e.g. Easypaisa paymentMode ≠ MA) → never SUCCESSFUL, flagged. */
  instrumentRejected?: boolean;
  providerTxnId?: string | null;
  responseCode?: string | null;
  responseMessage?: string | null;
  /** Our own failure code (e.g. INSUFFICIENT_BALANCE) and user-safe message. */
  failureCode?: string | null;
  failureMessage?: string | null;
  paidAt?: Date | null;
  /** Gateway fee in whole PKR, when the provider reports it. */
  gatewayFee?: number | null;
  /** Merged into Payment.metadata[provider key]. */
  metadata?: Record<string, unknown>;
  /** True when the provider will not change this payment any more (stops polling). */
  terminal?: boolean;
  /** The PaymentEvent that records this result. dedupeKey = provider event identity. */
  event: { kind: PaymentEventKind; dedupeKey?: string | null; payload: unknown; signatureValid?: boolean | null; ip?: string | null };
}

/** How /pay/launch continues. */
export type LaunchOutcome =
  | { kind: 'redirect'; url: string }
  | { kind: 'form'; action: string; fields: Record<string, string>; providerLabel: string };

/** Outcome of an adapter refund call. */
export interface RefundOutcome {
  status: 'COMPLETED' | 'PROCESSING' | 'FAILED' | 'MANUAL_REQUIRED';
  providerRefundId?: string | null;
  message?: string | null;
  events?: ProviderEventLog[];
}

/** The common adapter interface (one instance per method; real or simulated runtime). */
export interface PaymentProvider {
  readonly key: ProviderKey;
  readonly method: PaymentMethod;
  /** Uses the dev simulator runtime (test keys + in-process provider emulation). */
  readonly simulated: boolean;
  /** Human label for invoices: "JazzCash", "Easypaisa", "Raast", "Debit / credit card". */
  readonly label: string;
  isConfigured(): boolean;
  /** Method-specific request checks (wallet required, amount caps). Returns a user-safe problem or null. */
  validateRequest(input: { amount: number; wallet: WalletInput | null }): { field?: string; message: string; code?: string } | null;
  /** The provider-format reference for a new payment ref (e.g. JazzCash removes hyphens). */
  providerRefFor(ref: string): string | null;
  initiate(payment: Payment, ctx: InitiateContext): Promise<InitiateOutcome>;
  /** Background wallet step (JazzCash / Easypaisa): sends the approval request and returns the first result. */
  runDeferredWallet?(payment: Payment, wallet: WalletInput, payer: InitiateContext['payer']): Promise<ProviderResult[]>;
  /** For REDIRECT flows: what /pay/launch does. */
  launch?(payment: Payment): Promise<LaunchOutcome>;
  /** Server-to-server status inquiry (the source of truth). */
  inquire(payment: Payment): Promise<ProviderResult>;
  /** Whether an inquiry makes sense yet (e.g. a tracker exists / the wallet request was sent). */
  canInquire(payment: Payment): boolean;
  /** Provider refund, or null when refunds are manual (bank-side) only. */
  refund: null | ((payment: Payment, amount: number, ctx: { refundRef: string }) => Promise<RefundOutcome>);
  /** Minimum time between two inquiries for one payment. */
  readonly minInquiryIntervalMs: number;
  /** Next polling time for a pending payment (null = no polling). */
  nextInquiryAt(payment: Payment, now: Date): Date | null;
  /** When a still-pending payment may be marked EXPIRED (≥ Payment.expiresAt). */
  expiryDeadline(payment: Payment): Date;
  /** After we expired/cancelled a payment the provider may still complete: next late check (null = stop). */
  lateCheckAt(payment: Payment, now: Date): Date | null;
}

/** Runtime an adapter is built with: real config + network, or simulator keys + in-process emulation. */
export interface ProviderRuntime<C> {
  config: C;
  transport: HttpTransport;
  simulated: boolean;
}

/** Inbound callback as seen by a route. */
export interface CallbackInput {
  headers: Record<string, string | string[] | undefined>;
  query: Record<string, unknown>;
  body: unknown;
  rawBody?: Buffer | null;
  ip: string | null;
}

/** Display labels for the 4 digital methods (shared with availability.ts). */
export const METHOD_LABELS: Record<PaymentMethod, string> = {
  JAZZCASH: 'JazzCash',
  EASYPAISA: 'Easypaisa',
  RAAST: 'Raast',
  CARD: 'Debit / credit card',
};
