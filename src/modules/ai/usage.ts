/**
 * Cost accounting of OpenAI calls - OWNER: AI (ARCHITECTURE.md §4 "AiRequest"; openai.md §9).
 *
 * - `recordAiRequest(...)`: ONE AiRequest row per OpenAI call (also for failed calls and simulated calls,
 *   which cost 0): model, endpoint, usage tokens/images, latency, provider request id, cost in micro-USD
 *   from the price table (src/modules/ai/pricing.ts, overridable via the `ai.pricing` setting) and in PKR at
 *   the `ai.usdToPkr` setting.
 * - `assertWithinGlobalBudget()`: refuses new paid work when today's (Asia/Karachi) spend reached
 *   `ai.globalDailyBudgetUsd`.
 * - `getAiUsageSummary(from, to)`: for ADMIN (requests, generations, failures, cost, revenue, margin).
 */
import { AppError } from '../../lib/errors';
import { prisma, type AiOperation, type AiRequestStatus, type AiGenKind } from '../../lib/db';
import { logger } from '../../lib/logger';
import { microUsdToPkr } from '../../lib/money';
import { getSetting } from '../../lib/settings';
import { imageCostUsdMicros, resolveModelPrice, textCostUsdMicros, type ImageUsage, type TextUsage } from './pricing';
import { karachiDayStart, karachiNextDayStart } from './util';

/** Model name recorded for simulated calls. */
export const SIMULATOR_MODEL = 'poday-wala-simulator';

/** Input of {@link recordAiRequest}. */
export interface RecordAiRequestInput {
  /** Pre-generated UUIDv7 (also sent as X-Client-Request-Id). */
  id?: string;
  userId: string;
  sessionId?: string | null;
  generationId?: string | null;
  operation: AiOperation;
  model: string;
  endpoint: string;
  status: AiRequestStatus;
  usage?: { kind: 'image'; value: ImageUsage | null | undefined } | { kind: 'text'; value: TextUsage | null | undefined } | null;
  imageCount?: number | null;
  latencyMs?: number | null;
  providerRequestId?: string | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  simulated?: boolean;
}

/** Computes the cost of a call from its usage (0 for simulated / free / unknown). */
export async function computeCallCost(input: Pick<RecordAiRequestInput, 'model' | 'usage' | 'simulated'>): Promise<{ costUsdMicros: number; inputTokens: number | null; outputTokens: number | null }> {
  const usage = input.usage?.value ?? null;
  const inputTokens = usage && typeof usage.input_tokens === 'number' ? usage.input_tokens : null;
  const outputTokens = usage && typeof usage.output_tokens === 'number' ? usage.output_tokens : null;
  if (input.simulated || !usage || !input.usage) return { costUsdMicros: 0, inputTokens, outputTokens };
  const price = await resolveModelPrice(input.model);
  if (!price) {
    logger.error({ model: input.model }, 'No price for AI model - cost recorded as 0. Add it to the ai.pricing setting.');
    return { costUsdMicros: 0, inputTokens, outputTokens };
  }
  if (price.kind === 'free') return { costUsdMicros: 0, inputTokens, outputTokens };
  if (price.kind === 'image' && input.usage.kind === 'image') {
    const { micros, unpricedTextOutputTokens } = imageCostUsdMicros(price, input.usage.value);
    if (unpricedTextOutputTokens > 0) logger.warn({ model: input.model, tokens: unpricedTextOutputTokens }, 'Image text-output tokens have no listed price; recorded at 0');
    return { costUsdMicros: micros, inputTokens, outputTokens };
  }
  if (price.kind === 'text' && input.usage.kind === 'text') {
    return { costUsdMicros: textCostUsdMicros(price, input.usage.value), inputTokens, outputTokens };
  }
  logger.error({ model: input.model, priceKind: price.kind, usageKind: input.usage.kind }, 'AI usage kind does not match the price kind - cost recorded as 0');
  return { costUsdMicros: 0, inputTokens, outputTokens };
}

/** Writes one AiRequest row. Never throws (cost accounting must not break the user flow). */
export async function recordAiRequest(input: RecordAiRequestInput): Promise<void> {
  try {
    const { costUsdMicros, inputTokens, outputTokens } = await computeCallCost(input);
    const usdToPkr = await getSetting('ai.usdToPkr');
    await prisma.aiRequest.create({
      data: {
        ...(input.id ? { id: input.id } : {}),
        userId: input.userId,
        sessionId: input.sessionId ?? null,
        generationId: input.generationId ?? null,
        operation: input.operation,
        model: input.model.slice(0, 100),
        endpoint: input.endpoint.slice(0, 200),
        status: input.status,
        inputTokens,
        outputTokens,
        imageCount: input.imageCount ?? null,
        costUsdMicros,
        costPkr: microUsdToPkr(costUsdMicros, usdToPkr),
        latencyMs: input.latencyMs === null || input.latencyMs === undefined ? null : Math.max(0, Math.round(input.latencyMs)),
        providerRequestId: input.providerRequestId?.slice(0, 200) ?? null,
        errorCode: input.errorCode?.slice(0, 100) ?? null,
        errorMessage: input.errorMessage?.slice(0, 500) ?? null,
      },
    });
  } catch (error) {
    logger.error({ err: error, operation: input.operation, model: input.model }, 'AiRequest could not be recorded');
  }
}

/** Total recorded OpenAI cost (micro-USD) since the start of today in Asia/Karachi. */
export async function todayAiCostUsdMicros(now: Date = new Date()): Promise<number> {
  const result = await prisma.aiRequest.aggregate({ where: { createdAt: { gte: karachiDayStart(now) } }, _sum: { costUsdMicros: true } });
  return result._sum.costUsdMicros ?? 0;
}

/** User-safe message when the daily budget is used up. */
export const BUDGET_MESSAGE = 'The AI Garden Designer has reached its limit for today. Please try again tomorrow - your credits are safe.';

/** True when today's spend reached `ai.globalDailyBudgetUsd`. */
export async function isGlobalBudgetExhausted(now: Date = new Date()): Promise<boolean> {
  const budgetUsd = await getSetting('ai.globalDailyBudgetUsd');
  const spent = await todayAiCostUsdMicros(now);
  return spent >= Math.round(budgetUsd * 1_000_000);
}

/** Throws 503 AI_BUDGET_EXHAUSTED when today's spend reached the global daily budget. */
export async function assertWithinGlobalBudget(now: Date = new Date()): Promise<void> {
  if (await isGlobalBudgetExhausted(now)) {
    const retryAfter = Math.ceil((karachiNextDayStart(now).getTime() - now.getTime()) / 1000);
    throw new AppError('AI_BUDGET_EXHAUSTED', BUDGET_MESSAGE, { statusCode: 503, details: { retryAfterSeconds: retryAfter }, headers: { 'retry-after': String(retryAfter) } });
  }
}

// ---------------------------------------------------------------------------------------------------
// Admin summary
// ---------------------------------------------------------------------------------------------------

/** Usage, cost and revenue of the AI designer in [from, to) - for the ADMIN slice. */
export interface AiUsageSummary {
  from: string;
  to: string;
  usdToPkr: number;
  requests: {
    total: number;
    succeeded: number;
    failed: number;
    simulated: number;
    byOperation: Record<string, { count: number; failed: number; costUsdMicros: number; costPkr: number }>;
  };
  generations: { total: number; succeeded: number; failed: number; inProgress: number; simulated: number; byKind: Record<string, number> };
  sessions: { total: number; ready: number; failed: number; analyzing: number };
  failures: { requests: number; generations: number; sessions: number };
  cost: { usdMicros: number; usd: number; pkr: number };
  /** Revenue = verified AI package payments (net of refunds), excluding dev-simulator payments. */
  revenue: { grossPkr: number; refundedPkr: number; netPkr: number; paidPurchases: number; freeGrants: number; simulatedPaymentsPkr: number };
  /** netPkr − cost.pkr */
  marginPkr: number;
  credits: { granted: { generation: number; edit: number }; consumed: { generation: number; edit: number }; refunded: { generation: number; edit: number } };
}

/** Builds the AI usage summary for [from, to). */
export async function getAiUsageSummary(from: Date, to: Date): Promise<AiUsageSummary> {
  if (!(from instanceof Date) || !(to instanceof Date) || Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from >= to) {
    throw new AppError('VALIDATION_ERROR', 'Choose a valid date range.', { statusCode: 400 });
  }
  const range = { gte: from, lt: to };
  const [requestGroups, simulatedRequests, generationGroups, simulatedGenerations, generationKinds, sessionGroups, purchases, creditGroups, usdToPkr] = await Promise.all([
    prisma.aiRequest.groupBy({ by: ['operation', 'status'], where: { createdAt: range }, _count: { _all: true }, _sum: { costUsdMicros: true, costPkr: true } }),
    prisma.aiRequest.count({ where: { createdAt: range, model: SIMULATOR_MODEL } }),
    prisma.aiGeneration.groupBy({ by: ['status'], where: { createdAt: range }, _count: { _all: true } }),
    prisma.aiGeneration.count({ where: { createdAt: range, isSimulated: true } }),
    prisma.aiGeneration.groupBy({ by: ['kind'], where: { createdAt: range }, _count: { _all: true } }),
    prisma.aiDesignSession.groupBy({ by: ['status'], where: { createdAt: range }, _count: { _all: true } }),
    prisma.aiPurchase.findMany({
      where: { status: 'COMPLETED', completedAt: range },
      select: { price: true, paymentId: true, payment: { select: { amount: true, refundedAmount: true, isSimulated: true } } },
    }),
    prisma.aiCreditTxn.groupBy({ by: ['kind'], where: { createdAt: range }, _sum: { generationDelta: true, editDelta: true } }),
    getSetting('ai.usdToPkr'),
  ]);

  const byOperation: AiUsageSummary['requests']['byOperation'] = {};
  let total = 0;
  let succeeded = 0;
  let failed = 0;
  let usdMicros = 0;
  let pkr = 0;
  for (const group of requestGroups) {
    const count = group._count._all;
    const entry = (byOperation[group.operation] ??= { count: 0, failed: 0, costUsdMicros: 0, costPkr: 0 });
    entry.count += count;
    entry.costUsdMicros += group._sum.costUsdMicros ?? 0;
    entry.costPkr += group._sum.costPkr ?? 0;
    total += count;
    usdMicros += group._sum.costUsdMicros ?? 0;
    pkr += group._sum.costPkr ?? 0;
    if (group.status === 'FAILED') {
      entry.failed += count;
      failed += count;
    } else {
      succeeded += count;
    }
  }

  const genCount = (status: string) => generationGroups.find((g) => g.status === status)?._count._all ?? 0;
  const sessionCount = (status: string) => sessionGroups.find((g) => g.status === status)?._count._all ?? 0;
  const byKind: Record<AiGenKind | string, number> = {};
  for (const group of generationKinds) byKind[group.kind] = group._count._all;

  let grossPkr = 0;
  let refundedPkr = 0;
  let paidPurchases = 0;
  let freeGrants = 0;
  let simulatedPaymentsPkr = 0;
  for (const purchase of purchases) {
    if (!purchase.paymentId || !purchase.payment) {
      if (purchase.price === 0) freeGrants += 1;
      continue;
    }
    if (purchase.payment.isSimulated) {
      simulatedPaymentsPkr += purchase.payment.amount;
      continue;
    }
    paidPurchases += 1;
    grossPkr += purchase.payment.amount;
    refundedPkr += purchase.payment.refundedAmount;
  }
  const netPkr = grossPkr - refundedPkr;

  const credit = (kind: string) => creditGroups.find((g) => g.kind === kind)?._sum ?? { generationDelta: 0, editDelta: 0 };
  const granted = ['GRANT_INTRO', 'PURCHASE', 'PROMO', 'ADMIN_ADJUST'].map(credit).reduce(
    (acc, sum) => ({ generation: acc.generation + Math.max(0, sum.generationDelta ?? 0), edit: acc.edit + Math.max(0, sum.editDelta ?? 0) }),
    { generation: 0, edit: 0 },
  );
  const consumed = credit('CONSUME');
  const refunded = credit('REFUND');

  return {
    from: from.toISOString(),
    to: to.toISOString(),
    usdToPkr,
    requests: { total, succeeded, failed, simulated: simulatedRequests, byOperation },
    generations: {
      total: generationGroups.reduce((sum, g) => sum + g._count._all, 0),
      succeeded: genCount('SUCCEEDED'),
      failed: genCount('FAILED'),
      inProgress: genCount('QUEUED') + genCount('PROCESSING'),
      simulated: simulatedGenerations,
      byKind,
    },
    sessions: {
      total: sessionGroups.reduce((sum, g) => sum + g._count._all, 0),
      ready: sessionCount('READY'),
      failed: sessionCount('FAILED'),
      analyzing: sessionCount('ANALYZING'),
    },
    failures: { requests: failed, generations: genCount('FAILED'), sessions: sessionCount('FAILED') },
    cost: { usdMicros, usd: Math.round(usdMicros / 10_000) / 100, pkr },
    revenue: { grossPkr, refundedPkr, netPkr, paidPurchases, freeGrants, simulatedPaymentsPkr },
    marginPkr: netPkr - pkr,
    credits: {
      granted,
      consumed: { generation: Math.abs(consumed.generationDelta ?? 0), edit: Math.abs(consumed.editDelta ?? 0) },
      refunded: { generation: refunded.generationDelta ?? 0, edit: refunded.editDelta ?? 0 },
    },
  };
}
