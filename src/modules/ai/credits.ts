/**
 * AI credits - OWNER: AI (ARCHITECTURE.md §4 "AiCreditWallet", "AiCreditTxn", "AiPurchase").
 *
 * Every credit movement happens inside a database transaction that first locks the user's wallet row
 * (`SELECT … FOR UPDATE`), so concurrent requests of one user are serialised: no double intro grant, no
 * negative balance, and the in-flight / daily-limit checks of a new generation are consistent. Each change
 * writes an AiCreditTxn (the ledger of credits): GRANT_INTRO, PURCHASE, CONSUME, REFUND, ADMIN_ADJUST.
 */
import { prisma, type AiCreditWallet, type AiPackage, type AiPurchase, type Payment, type Refund, type Tx } from '../../lib/db';
import { AppError, notFound } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { applyBps } from '../../lib/money';

/** Credit kinds a generation can consume. */
export type CreditType = 'generation' | 'edit';

/** Locks (creating if needed) the user's wallet row for the rest of the transaction. */
export async function lockWallet(tx: Tx, userId: string): Promise<AiCreditWallet> {
  await tx.aiCreditWallet.createMany({ data: [{ userId }], skipDuplicates: true });
  await tx.$queryRaw`SELECT "id" FROM "AiCreditWallet" WHERE "userId" = ${userId}::uuid FOR UPDATE`;
  return tx.aiCreditWallet.findUniqueOrThrow({ where: { userId } });
}

/** The user's wallet (zero balances when it does not exist yet; nothing is created). */
export async function readWallet(userId: string): Promise<Pick<AiCreditWallet, 'generationCredits' | 'editCredits' | 'reportCredits' | 'updatedAt'>> {
  const wallet = await prisma.aiCreditWallet.findUnique({ where: { userId }, select: { generationCredits: true, editCredits: true, reportCredits: true, updatedAt: true } });
  return wallet ?? { generationCredits: 0, editCredits: 0, reportCredits: 0, updatedAt: new Date(0) };
}

/** Completed purchases/claims of a package by a user. */
export async function completedPurchaseCount(db: Tx | typeof prisma, userId: string, packageId: string): Promise<number> {
  return db.aiPurchase.count({ where: { userId, aiPackageId: packageId, status: 'COMPLETED' } });
}

function packageNote(pkg: Pick<AiPackage, 'name' | 'generationCredits' | 'editCredits'>): string {
  return `${pkg.name}: ${pkg.generationCredits} design${pkg.generationCredits === 1 ? '' : 's'}, ${pkg.editCredits} edit${pkg.editCredits === 1 ? '' : 's'}`;
}

/** Report credits a package grants (1 when it includes the material & cost report). */
export function reportCreditsOf(pkg: Pick<AiPackage, 'includesMaterialReport'>): number {
  return pkg.includesMaterialReport ? 1 : 0;
}

/**
 * Grants a FREE package (price 0) once per `perUserLimit`: AiPurchase COMPLETED (price 0) + AiCreditTxn
 * GRANT_INTRO + wallet credits, atomically. 409 ALREADY_CLAIMED when the limit is reached.
 */
export async function grantFreePackage(userId: string, pkg: AiPackage): Promise<{ purchase: AiPurchase; wallet: AiCreditWallet }> {
  return prisma.$transaction(async (tx) => {
    await lockWallet(tx, userId);
    const fresh = await tx.aiPackage.findUnique({ where: { id: pkg.id } });
    if (!fresh || !fresh.active) throw notFound('This package is not available.');
    if (fresh.price !== 0) throw new AppError('PAYMENT_REQUIRED', 'This package must be paid for.', { statusCode: 409 });
    const limit = fresh.perUserLimit ?? 1;
    if ((await completedPurchaseCount(tx, userId, fresh.id)) >= limit) {
      throw new AppError('ALREADY_CLAIMED', 'You have already used your free design. Choose a package to create more designs.', { statusCode: 409, details: { packageId: fresh.id } });
    }
    const now = new Date();
    const purchase = await tx.aiPurchase.create({ data: { userId, aiPackageId: fresh.id, status: 'COMPLETED', price: 0, completedAt: now } });
    await tx.aiCreditTxn.create({
      data: {
        userId,
        kind: 'GRANT_INTRO',
        generationDelta: fresh.generationCredits,
        editDelta: fresh.editCredits,
        reportDelta: reportCreditsOf(fresh),
        aiPackageId: fresh.id,
        note: `Free intro - ${packageNote(fresh)}`,
      },
    });
    const wallet = await tx.aiCreditWallet.update({
      where: { userId },
      data: { generationCredits: { increment: fresh.generationCredits }, editCredits: { increment: fresh.editCredits }, reportCredits: { increment: reportCreditsOf(fresh) } },
    });
    return { purchase, wallet };
  });
}

/**
 * Starts the purchase of a PAID package: reuses the user's open PENDING_PAYMENT purchase of the same package
 * at the current price (double taps do not pile up rows), otherwise creates one with the price snapshot.
 */
export async function startPaidPurchase(userId: string, pkg: AiPackage): Promise<AiPurchase> {
  return prisma.$transaction(async (tx) => {
    await lockWallet(tx, userId);
    if (pkg.perUserLimit !== null && (await completedPurchaseCount(tx, userId, pkg.id)) >= pkg.perUserLimit) {
      throw new AppError('PURCHASE_LIMIT_REACHED', 'You have already bought this package the maximum number of times.', { statusCode: 409 });
    }
    const open = await tx.aiPurchase.findFirst({
      where: { userId, aiPackageId: pkg.id, status: 'PENDING_PAYMENT', price: pkg.price, createdAt: { gte: new Date(Date.now() - 7 * 24 * 3_600_000) } },
      orderBy: { createdAt: 'desc' },
    });
    if (open) return open;
    return tx.aiPurchase.create({ data: { userId, aiPackageId: pkg.id, status: 'PENDING_PAYMENT', price: pkg.price } });
  });
}

/** Locks an AiPurchase row (FOR UPDATE) and returns it with its package. */
export async function lockPurchase(tx: Tx, purchaseId: string) {
  await tx.$queryRaw`SELECT "id" FROM "AiPurchase" WHERE "id" = ${purchaseId}::uuid FOR UPDATE`;
  return tx.aiPurchase.findUnique({ where: { id: purchaseId }, include: { aiPackage: true } });
}

/**
 * Applies a verified AI_PACKAGE payment (idempotent): purchase COMPLETED, credits granted (PURCHASE txn).
 * Returns false when it was already applied for this payment.
 */
export async function completePaidPurchase(tx: Tx, purchaseId: string, payment: Payment): Promise<boolean> {
  const purchase = await lockPurchase(tx, purchaseId);
  if (!purchase) throw new Error(`AI purchase ${purchaseId} not found for payment ${payment.id}`);
  if (purchase.userId !== payment.payerUserId) throw new Error(`AI purchase ${purchase.id} belongs to another user than payment ${payment.id}`);
  if (purchase.status === 'COMPLETED') {
    if (purchase.paymentId === payment.id) return false;
    throw new Error(`AI purchase ${purchase.id} was already completed by payment ${purchase.paymentId ?? 'none'}`);
  }
  const pkg = purchase.aiPackage;
  await tx.aiPurchase.update({ where: { id: purchase.id }, data: { status: 'COMPLETED', paymentId: payment.id, completedAt: payment.paidAt ?? new Date() } });
  await lockWallet(tx, purchase.userId);
  await tx.aiCreditTxn.create({
    data: {
      userId: purchase.userId,
      kind: 'PURCHASE',
      generationDelta: pkg.generationCredits,
      editDelta: pkg.editCredits,
      reportDelta: reportCreditsOf(pkg),
      aiPackageId: pkg.id,
      paymentId: payment.id,
      note: `Purchased ${packageNote(pkg)} (payment ${payment.ref})`,
    },
  });
  await tx.aiCreditWallet.update({
    where: { userId: purchase.userId },
    data: { generationCredits: { increment: pkg.generationCredits }, editCredits: { increment: pkg.editCredits }, reportCredits: { increment: reportCreditsOf(pkg) } },
  });
  return true;
}

/**
 * A refund of an AI_PACKAGE payment completed: removes the refunded share of the package's credits that are
 * still unused (never below zero) with an ADMIN_ADJUST txn linked to the payment. The ledger reversal is
 * posted by PAYMENTS (src/modules/payments/refunds.ts) - nothing is booked here.
 */
export async function clawBackRefundedCredits(tx: Tx, payment: Payment, refund: Refund): Promise<void> {
  const purchase = await tx.aiPurchase.findUnique({ where: { paymentId: payment.id }, include: { aiPackage: true } });
  if (!purchase) {
    logger.warn({ paymentId: payment.id }, 'AI_PACKAGE refund without a linked purchase - no credits removed');
    return;
  }
  const already = await tx.aiCreditTxn.findFirst({ where: { paymentId: payment.id, kind: 'ADMIN_ADJUST', note: { contains: refund.ref } } });
  if (already) return;
  const wallet = await lockWallet(tx, purchase.userId);
  const shareBps = payment.amount > 0 ? Math.min(10_000, Math.round((refund.amount * 10_000) / payment.amount)) : 10_000;
  const portion = (credits: number) => (shareBps >= 10_000 ? credits : Math.ceil(applyBps(credits, shareBps)));
  const generation = Math.min(wallet.generationCredits, portion(purchase.aiPackage.generationCredits));
  const edit = Math.min(wallet.editCredits, portion(purchase.aiPackage.editCredits));
  const report = Math.min(wallet.reportCredits, portion(reportCreditsOf(purchase.aiPackage)));
  await tx.aiCreditTxn.create({
    data: {
      userId: purchase.userId,
      kind: 'ADMIN_ADJUST',
      generationDelta: -generation,
      editDelta: -edit,
      reportDelta: -report,
      aiPackageId: purchase.aiPackageId,
      paymentId: payment.id,
      note: `Unused credits removed after refund ${refund.ref}`,
    },
  });
  if (generation || edit || report) {
    await tx.aiCreditWallet.update({
      where: { userId: purchase.userId },
      data: { generationCredits: { decrement: generation }, editCredits: { decrement: edit }, reportCredits: { decrement: report } },
    });
  }
}

/** Returns the credit a failed generation consumed (idempotent: at most one REFUND txn per generation). */
export async function refundGenerationCredit(tx: Tx, generationId: string, reason: string): Promise<boolean> {
  const consumed = await tx.aiCreditTxn.findFirst({ where: { aiGenerationId: generationId, kind: 'CONSUME' } });
  if (!consumed) return false;
  const refunded = await tx.aiCreditTxn.findFirst({ where: { aiGenerationId: generationId, kind: 'REFUND' } });
  if (refunded) return false;
  const generation = Math.max(0, -consumed.generationDelta);
  const edit = Math.max(0, -consumed.editDelta);
  if (generation === 0 && edit === 0) return false;
  await lockWallet(tx, consumed.userId);
  await tx.aiCreditTxn.create({
    data: { userId: consumed.userId, kind: 'REFUND', generationDelta: generation, editDelta: edit, aiGenerationId: generationId, note: `Credit returned: ${reason}`.slice(0, 300) },
  });
  await tx.aiCreditWallet.update({ where: { userId: consumed.userId }, data: { generationCredits: { increment: generation }, editCredits: { increment: edit } } });
  return true;
}
