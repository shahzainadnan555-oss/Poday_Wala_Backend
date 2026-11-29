/**
 * Commission resolution - cross-module contract (ARCHITECTURE.md §4 CommissionRule, §5). OWNER: PAYMENTS.
 *
 * Single-vendor (docs/SINGLE_VENDOR_PLAN.md §1.8): Poday Wala sells every product and does every service
 * itself, so there is no seller to pay out. To keep the ledger, order / booking snapshots and refunds
 * unchanged, every sale uses a fixed 100% "house rate":
 *
 *   const bps = await resolveCommissionRateBps({ kind: 'PRODUCT', productId, supplierId, categoryId });  // 10_000
 *   const { commissionAmount, netAmount } = computeCommission(order.total, bps);  // commission = total, net = 0
 *
 * With net = 0 the payment capture credits the whole amount to PLATFORM_COMMISSION_REVENUE (shown in the UI
 * and reports as "Sales revenue", never "commission") and posts no *_PAYABLE entry; refund reversals work
 * unchanged. HOUSE_RATE_BPS is a code constant: CommissionRule rows and the commission.* settings are
 * ignored and admins cannot change it.
 */
import { prisma, type CommissionKind, type Db, type ProjectSource } from '../../lib/db';
import { applyBps, assertBps, assertRupees } from '../../lib/money';

/** The fixed house rate: 100% of every sale is Poday Wala's sales revenue. Not editable. */
export const HOUSE_RATE_BPS = 10_000;

/** What is being sold. Extra ids are accepted for compatibility and ignored. */
export interface CommissionInput {
  kind: CommissionKind;
  productId?: string | null;
  supplierId?: string | null;
  professionalId?: string | null;
  categoryId?: string | null;
  categoryIds?: readonly string[];
  subcategoryId?: string | null;
  subcategoryIds?: readonly string[];
  projectSource?: ProjectSource | null;
  at?: Date;
}

/** Resolution result (store `rateBps` as the snapshot on the booking/order). */
export interface CommissionResolution {
  rateBps: number;
  /** Always HOUSE (single-vendor). */
  source: 'HOUSE';
  ruleId: null;
  ruleName: null;
}

/** Kept for callers that cleared the old rule cache; there is nothing to cache any more. */
export function invalidateCommissionCache(): void {
  // no-op: the house rate is a constant.
}

/** Always the house rate (10,000 bps). `db` is accepted for compatibility. */
export async function resolveCommission(_input: CommissionInput, _db: Db = prisma): Promise<CommissionResolution> {
  return { rateBps: HOUSE_RATE_BPS, source: 'HOUSE', ruleId: null, ruleName: null };
}

/** The rate in basis points: always {@link HOUSE_RATE_BPS}. */
export async function resolveCommissionRateBps(input: CommissionInput, db: Db = prisma): Promise<number> {
  return (await resolveCommission(input, db)).rateBps;
}

/** Split of a gross amount (with the house rate: commission = gross, net = 0). */
export interface CommissionBreakdown {
  grossAmount: number;
  rateBps: number;
  /** round-half-up(gross × bps / 10000) */
  commissionAmount: number;
  /** gross − commission (0 at the house rate) */
  netAmount: number;
}

/** Splits `grossAmount` (whole PKR) at `rateBps`. */
export function computeCommission(grossAmount: number, rateBps: number): CommissionBreakdown {
  assertRupees(grossAmount, 'grossAmount');
  assertBps(rateBps);
  const commissionAmount = applyBps(grossAmount, rateBps);
  return { grossAmount, rateBps, commissionAmount, netAmount: grossAmount - commissionAmount };
}
