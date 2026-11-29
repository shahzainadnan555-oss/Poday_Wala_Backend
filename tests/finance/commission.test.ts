/**
 * Commission resolution (single-vendor): every input resolves to the fixed house rate (10,000 bps), whatever
 * CommissionRule rows or commission.* settings say; computeCommission keeps its maths and validation.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { prisma, type Prisma } from '../../src/lib/db';
import { setSetting } from '../../src/lib/settings';
import { computeCommission, HOUSE_RATE_BPS, invalidateCommissionCache, resolveCommission, resolveCommissionRateBps, type CommissionInput } from '../../src/modules/finance/commission';
import { createHouse, createProduct, getCategory, getSubcategory, resetDb } from '../helpers';

const DAY = 24 * 60 * 60 * 1000;

describe('house rate resolution', () => {
  let productInput: CommissionInput;
  let serviceInput: CommissionInput;

  beforeEach(async () => {
    await resetDb();
    const house = await createHouse();
    const category = await getCategory('pavers-hard-landscaping');
    const subcategory = await getSubcategory('pavers-hard-landscaping', 'interlocking-pavers');
    const product = await createProduct({ supplierId: house.storeId, categorySlug: 'pavers-hard-landscaping', subcategorySlug: 'interlocking-pavers' });
    productInput = { kind: 'PRODUCT', productId: product.id, supplierId: house.storeId, categoryId: category.id, subcategoryId: subcategory.id };
    serviceInput = { kind: 'SERVICE', professionalId: house.teamProfileId, categoryIds: [category.id], subcategoryIds: [subcategory.id], projectSource: 'AI_DESIGN' };
  });

  const rule = (data: Partial<Prisma.CommissionRuleUncheckedCreateInput> & Pick<Prisma.CommissionRuleUncheckedCreateInput, 'scope' | 'rateBps'>) =>
    prisma.commissionRule.create({ data: { name: `${data.scope} rule`, ...data } });

  it('returns 10,000 bps (source HOUSE) for products and services', async () => {
    expect(HOUSE_RATE_BPS).toBe(10_000);
    expect(await resolveCommission(productInput)).toEqual({ rateBps: 10_000, source: 'HOUSE', ruleId: null, ruleName: null });
    expect(await resolveCommission(serviceInput)).toEqual({ rateBps: 10_000, source: 'HOUSE', ruleId: null, ruleName: null });
  });

  it('ignores every rule scope, time windows and the commission.* settings; never queries the rules', async () => {
    const now = Date.now();
    await rule({ scope: 'DEFAULT_PRODUCT', rateBps: 700 });
    await rule({ scope: 'PRODUCT', productId: productInput.productId, rateBps: 500 });
    await rule({ scope: 'CATEGORY', categoryId: productInput.categoryId, rateBps: 800 });
    await rule({ scope: 'PROMOTION', rateBps: 300, startsAt: new Date(now - DAY), endsAt: new Date(now + DAY) });
    await setSetting('commission.defaultProductBps', 650, null);
    invalidateCommissionCache();
    const spy = vi.spyOn(prisma.commissionRule, 'findMany');
    expect(await resolveCommissionRateBps(productInput)).toBe(10_000);
    expect(await resolveCommissionRateBps({ ...serviceInput, at: new Date(now + 1.5 * DAY) })).toBe(10_000);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe('computeCommission', () => {
  it('at the house rate the whole amount is revenue and nothing is payable', () => {
    expect(computeCommission(10_000, HOUSE_RATE_BPS)).toEqual({ grossAmount: 10_000, rateBps: 10_000, commissionAmount: 10_000, netAmount: 0 });
    expect(computeCommission(0, HOUSE_RATE_BPS)).toMatchObject({ commissionAmount: 0, netAmount: 0 });
  });

  it('keeps the round-half-up maths for other rates (legacy rows)', () => {
    expect(computeCommission(10_000, 700)).toEqual({ grossAmount: 10_000, rateBps: 700, commissionAmount: 700, netAmount: 9300 });
    expect(computeCommission(15, 1000)).toMatchObject({ commissionAmount: 2, netAmount: 13 });
  });

  it('rejects non-integer amounts and out-of-range rates', () => {
    expect(() => computeCommission(10.5, 700)).toThrow(RangeError);
    expect(() => computeCommission(-1, 700)).toThrow(RangeError);
    expect(() => computeCommission(100, 10_001)).toThrow(RangeError);
    expect(() => computeCommission(100, 7.5)).toThrow(RangeError);
  });
});
