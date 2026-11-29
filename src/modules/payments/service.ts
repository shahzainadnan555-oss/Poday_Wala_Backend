/**
 * Payments core flow (ARCHITECTURE.md §7): payable lookup, payment creation (server-computed amount, optional
 * discount, reuse of an open payment, provider initiation), status reads with throttled provider inquiry,
 * payer cancellation and history.
 */
import { prisma, isUniqueViolation, type Payment, type PaymentMethod, type PaymentPurpose, type PaymentStatus } from '../../lib/db';
import { AppError, badRequest, conflict, notFound, providerError } from '../../lib/errors';
import { paginate, type PageQuery } from '../../lib/http';
import { logger } from '../../lib/logger';
import { generateRef } from '../../lib/refs';
import { getSetting } from '../../lib/settings';
import { hasAdminPermission, type AuthUser } from '../../lib/auth/guards';
import { evaluateDiscountCode, PAYMENT_TIME_DISCOUNT_PURPOSES, PURPOSE_DISCOUNT_SCOPE } from '../promotions/discounts';
import { getPaymentMethodAvailability, getPaymentMethodsForAmount, type PaymentMethodOption } from './availability';
import { walletFingerprint } from './config';
import { toPaymentDTO, type PaymentDTO } from './dto';
import { inquireAndApply, queueWalletInitiation, sealWallet } from './inquiry';
import { lockPayment, mergeMeta, metaJson, readMeta, type PaymentMetadata } from './meta';
import { adapterForNewPayment } from './providers';
import { resolvePayable } from './registry';
import { sanitizeProviderPayload } from './sanitize';
import { closePaymentInternally, OPEN_STATUSES } from './state';
import { METHOD_LABELS, type InitiateOutcome, type WalletInput } from './types';
import { addMinutes, maskMobile, settleWithin } from './util';

/** GET /payments/payable response. */
export interface PayableDTO {
  purpose: PaymentPurpose;
  referenceId: string;
  amount: number;
  currency: 'PKR';
  description: string;
  discountEligible: boolean;
  /** Methods for THIS amount (method limits applied). */
  methods: PaymentMethodOption[];
}

async function hasActiveCodes(purpose: PaymentPurpose): Promise<boolean> {
  const scope = PURPOSE_DISCOUNT_SCOPE[purpose];
  if (!scope) return false;
  const now = new Date();
  const count = await prisma.discountCode.count({
    where: {
      appliesTo: scope,
      active: true,
      AND: [{ OR: [{ startsAt: null }, { startsAt: { lte: now } }] }, { OR: [{ endsAt: null }, { endsAt: { gt: now } }] }],
    },
  });
  return count > 0;
}

/** Server truth of what is being paid, for the method picker. */
export async function getPayable(userId: string, purpose: PaymentPurpose, referenceId: string): Promise<PayableDTO> {
  const payable = await resolvePayable(purpose, { referenceId, userId });
  const eligible = payable.discountEligible ?? PAYMENT_TIME_DISCOUNT_PURPOSES.has(purpose);
  return {
    purpose,
    referenceId,
    amount: payable.amount,
    currency: 'PKR',
    description: payable.description,
    discountEligible: eligible && (await hasActiveCodes(purpose)),
    methods: await getPaymentMethodsForAmount(payable.amount),
  };
}

/** Input of {@link createPayment}. */
export interface CreatePaymentInput {
  userId: string;
  purpose: PaymentPurpose;
  referenceId: string;
  method: PaymentMethod;
  wallet: WalletInput | null;
  discountCode: string | null;
  idempotencyKey: string | null;
  client: { ip: string | null; userAgent: string | null };
}

function methodUnavailable(method: PaymentMethod, reason?: string): AppError {
  return new AppError('PAYMENT_METHOD_UNAVAILABLE', `${METHOD_LABELS[method]} is not available right now${reason ? ` (${reason.toLowerCase()})` : ''}. Please choose another payment method.`, {
    statusCode: 409,
    details: { method, reason: reason ?? null },
  });
}

/**
 * Creates (or reuses) a payment. The amount comes ONLY from the purpose handler (minus a validated discount).
 * An open payment for the same payer/purpose/reference/method/amount/discount/wallet is reused.
 */
export async function createPayment(input: CreatePaymentInput): Promise<{ payment: Payment; reused: boolean }> {
  const availability = (await getPaymentMethodAvailability()).find((option) => option.method === input.method);
  if (!availability?.enabled) throw methodUnavailable(input.method, availability?.reason);
  const adapter = adapterForNewPayment(input.method);
  if (!adapter) throw methodUnavailable(input.method, 'Not configured yet');

  const payable = await resolvePayable(input.purpose, { referenceId: input.referenceId, userId: input.userId });

  let discount: PaymentMetadata['discount'] = null;
  if (input.discountCode) {
    const scope = PURPOSE_DISCOUNT_SCOPE[input.purpose];
    const eligible = payable.discountEligible ?? PAYMENT_TIME_DISCOUNT_PURPOSES.has(input.purpose);
    if (!eligible || !scope) {
      const message = "Discount codes can't be used for this payment.";
      throw new AppError('DISCOUNT_INVALID', message, { statusCode: 400, details: { fields: { discountCode: message }, reason: 'NOT_APPLICABLE' } });
    }
    const evaluation = await evaluateDiscountCode({ code: input.discountCode, appliesTo: scope, amount: payable.amount, userId: input.userId });
    if (!evaluation.valid || !evaluation.codeId || !evaluation.code) {
      throw new AppError('DISCOUNT_INVALID', evaluation.message, { statusCode: 400, details: { fields: { discountCode: evaluation.message }, reason: evaluation.reason ?? null } });
    }
    discount = { codeId: evaluation.codeId, code: evaluation.code, amount: evaluation.discount };
  }
  const amount = payable.amount - (discount?.amount ?? 0);

  const usesWallet = input.method === 'JAZZCASH' || input.method === 'EASYPAISA' || input.method === 'RAAST';
  const wallet = usesWallet ? input.wallet : null;
  const problem = adapter.validateRequest({ amount, wallet });
  if (problem) {
    if (problem.code === 'AMOUNT_ABOVE_METHOD_LIMIT') throw new AppError('PAYMENT_METHOD_UNAVAILABLE', problem.message, { statusCode: 409, details: { method: input.method, reason: 'AMOUNT_LIMIT' } });
    throw badRequest(problem.message, { fields: { [problem.field ?? 'method']: problem.message } });
  }

  const expiryMinutes = await getSetting('payments.expiryMinutes');
  const fingerprint = wallet ? walletFingerprint(wallet.mobileNumber) : null;
  let created: { payment: Payment; reused: boolean } | null = null;
  for (let attempt = 0; attempt < 3 && !created; attempt += 1) {
    try {
      created = await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT 1 AS "locked" FROM pg_advisory_xact_lock(hashtextextended(${`payment-create:${input.userId}:${input.purpose}:${input.referenceId}`}, 0))`;
        const now = new Date();
        const candidates = await tx.payment.findMany({
          where: {
            payerUserId: input.userId,
            purpose: input.purpose,
            referenceId: input.referenceId,
            method: input.method,
            provider: adapter.key,
            isSimulated: adapter.simulated,
            amount,
            status: { in: ['PENDING', 'PROCESSING'] },
            expiresAt: { gt: new Date(now.getTime() + 60_000) },
          },
          orderBy: { createdAt: 'desc' },
        });
        const reusable = candidates.find((p) => {
          const meta = readMeta(p);
          return (meta.discount?.codeId ?? null) === (discount?.codeId ?? null) && (meta.wallet?.fingerprint ?? null) === fingerprint && p.nextAction !== null;
        });
        if (reusable) return { payment: reusable, reused: true };
        const ref = generateRef('PAY');
        const meta: PaymentMetadata = {
          description: payable.description,
          payableAmount: payable.amount,
          discount,
          wallet: wallet ? { mobileMasked: maskMobile(wallet.mobileNumber), fingerprint: fingerprint as string } : null,
          raastFlow: input.method === 'RAAST' ? (wallet ? 'RTP_NOW' : 'DYNAMIC_QR') : null,
        };
        const payment = await tx.payment.create({
          data: {
            ref,
            providerRef: adapter.providerRefFor(ref),
            payerUserId: input.userId,
            purpose: input.purpose,
            referenceId: input.referenceId,
            amount,
            currency: 'PKR',
            method: input.method,
            provider: adapter.key,
            status: 'PENDING',
            expiresAt: addMinutes(now, expiryMinutes),
            idempotencyKey: input.idempotencyKey,
            isSimulated: adapter.simulated,
            metadata: metaJson(meta),
          },
        });
        return { payment, reused: false };
      });
    } catch (error) {
      if (!isUniqueViolation(error) || attempt === 2) throw error;
    }
  }
  if (!created) throw conflict('Please try again.');
  if (created.reused) return created;
  const payment = created.payment;

  const user = await prisma.user.findUnique({ where: { id: input.userId }, select: { email: true, emailVerifiedAt: true } });
  let outcome: InitiateOutcome;
  try {
    outcome = await adapter.initiate(payment, {
      wallet,
      payer: { id: input.userId, email: user?.email ?? null, emailVerified: Boolean(user?.emailVerifiedAt) },
      description: payable.description,
      client: input.client,
    });
  } catch (error) {
    logger.error({ err: error, paymentId: payment.id, provider: adapter.key }, 'Payment initiation failed');
    await prisma.paymentEvent
      .create({ data: { paymentId: payment.id, provider: adapter.key, kind: 'INITIATE_RESPONSE', payload: sanitizeProviderPayload({ error: error instanceof Error ? error.message : 'error' }), processed: true, processingError: 'INITIATE_FAILED' } })
      .catch(() => undefined);
    await closePaymentInternally(payment.id, { status: 'FAILED', failureCode: 'PROVIDER_ERROR', failureMessage: 'The payment could not be started. Please try again or choose another method.' });
    if (error instanceof AppError) throw error;
    throw providerError('The payment could not be started. Please try again or choose another method.', { method: input.method }, error);
  }

  const updated = await prisma.$transaction(async (tx) => {
    const locked = await lockPayment(tx, payment.id);
    for (const event of outcome.events ?? []) {
      await tx.paymentEvent.create({
        data: { paymentId: payment.id, provider: adapter.key, kind: event.kind, payload: sanitizeProviderPayload(event.payload), signatureValid: event.signatureValid ?? null, processed: true, processingError: event.processingError ?? null },
      });
    }
    if (!OPEN_STATUSES.has(locked.status)) return locked;
    const meta = mergeMeta(readMeta(locked), {
      ...(outcome.metadata ? { [adapter.key]: outcome.metadata } : {}),
      ...(outcome.deferredWallet
        ? { wallet: { ...(readMeta(locked).wallet ?? { mobileMasked: maskMobile(outcome.deferredWallet.mobileNumber), fingerprint: fingerprint ?? '' }), enc: sealWallet(payment.id, outcome.deferredWallet) }, walletInit: 'QUEUED' as const, walletQueuedAt: new Date().toISOString() }
        : {}),
    });
    return tx.payment.update({
      where: { id: payment.id },
      data: {
        nextAction: outcome.nextAction,
        status: outcome.status ?? locked.status,
        providerTxnId: outcome.providerTxnId ?? locked.providerTxnId,
        nextInquiryAt: outcome.nextInquiryAt ?? null,
        metadata: metaJson(meta),
      },
    });
  });
  if (outcome.deferredWallet && updated.status === 'PENDING') queueWalletInitiation(payment.id);
  return { payment: updated, reused: false };
}

/** Loads a payment the viewer may see (payer or finance admin) or throws 404 (no existence leak). */
export async function loadPaymentForViewer(paymentId: string, viewer: AuthUser): Promise<Payment> {
  const payment = await prisma.payment.findUnique({ where: { id: paymentId } });
  if (!payment || (payment.payerUserId !== viewer.id && !hasAdminPermission(viewer, 'FINANCE'))) throw notFound('Payment not found.');
  return payment;
}

/** DTO with the invoice id. */
export async function paymentDTO(payment: Payment): Promise<PaymentDTO> {
  const invoice = await prisma.invoice.findUnique({ where: { paymentId: payment.id }, select: { id: true } });
  return toPaymentDTO(payment, { invoiceId: invoice?.id ?? null });
}

/**
 * GET /payments/:id - when the payment is open and the last inquiry is stale, asks the provider first
 * (throttled per payment, bounded wait) and returns only the stored, verified state.
 */
export async function getPaymentWithRefresh(paymentId: string, viewer: AuthUser): Promise<PaymentDTO> {
  let payment = await loadPaymentForViewer(paymentId, viewer);
  if (OPEN_STATUSES.has(payment.status)) {
    await settleWithin(inquireAndApply(payment.id, { reason: 'GET' }), 8_000, null);
    payment = await prisma.payment.findUniqueOrThrow({ where: { id: paymentId } });
  }
  return paymentDTO(payment);
}

/** POST /payments/:id/cancel - the payer abandons an open payment (FAILED, CANCELLED_BY_USER, onFailed). */
export async function cancelPayment(paymentId: string, viewer: AuthUser): Promise<PaymentDTO> {
  const payment = await prisma.payment.findUnique({ where: { id: paymentId } });
  if (!payment || payment.payerUserId !== viewer.id) throw notFound('Payment not found.');
  if (!OPEN_STATUSES.has(payment.status)) throw conflict('This payment can no longer be cancelled.', { status: payment.status });
  const result = await closePaymentInternally(paymentId, { status: 'FAILED', failureCode: 'CANCELLED_BY_USER', failureMessage: 'You cancelled this payment.', actorUserId: viewer.id });
  if (!result.changed && OPEN_STATUSES.has(result.payment.status)) throw conflict('This payment could not be cancelled. Please try again.');
  return paymentDTO(result.payment);
}

/** GET /payments - the payer's history. */
export async function listMyPayments(userId: string, query: PageQuery & { status?: PaymentStatus; purpose?: PaymentPurpose }) {
  const where = { payerUserId: userId, ...(query.status ? { status: query.status } : {}), ...(query.purpose ? { purpose: query.purpose } : {}) };
  return paginate(
    query,
    (args) => prisma.payment.findMany({ where, orderBy: { createdAt: 'desc' }, ...args, include: { invoice: { select: { id: true } } } }),
    () => prisma.payment.count({ where }),
    (row) => toPaymentDTO(row, { invoiceId: row.invoice?.id ?? null }),
  );
}
