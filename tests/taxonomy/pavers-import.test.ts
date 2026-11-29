/**
 * Pavers & Hard Landscaping importer (prisma/seed-pavers.ts): the 12 owner sections with sub-sections, house
 * products (priced / quote-only), services with house rate cards, legacy subcategories tidied, admin-only research,
 * idempotency - checked through the public API.
 *
 *   TEST_DB_NAME=podaywala_test_pavers npx vitest run tests/taxonomy/pavers-import.test.ts --testTimeout=600000 --hookTimeout=600000
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { PAVERS_CATEGORY, RESEARCH_NOTE_MARKER, seedPavers, unitCodeFor, type PaversSummary } from '../../prisma/seed-pavers';
import { prisma } from '../../src/lib/db';
import { getHouse } from '../../src/lib/house';
import { authHeaders, buildTestApp, createHouse, createProduct, createUser, resetDb } from '../helpers';

type SubDTO = { id: string; slug: string; name: string; parentId: string | null; counts: { products: number; services: number }; children: SubDTO[] };

const SECTIONS = [
  'interlocking-pavers',
  'concrete-pavers',
  'natural-stone-pavers',
  'outdoor-floor-tiles',
  'kerbstones-edging',
  'stepping-stones',
  'gravel-decorative-stones',
  'patio-garden-slabs',
  'retaining-wall-blocks',
  'garden-borders-edging',
  'decking-outdoor-flooring',
  'hard-landscaping-accessories',
];

describe('pavers catalogue import', () => {
  let app: FastifyInstance;
  let first: PaversSummary;
  let second: PaversSummary;
  let legacyProductId: string;
  let rowsAfterFirst: Record<string, number>;

  const countRows = async () => ({
    products: await prisma.product.count(),
    services: await prisma.service.count(),
    subcategories: await prisma.subcategory.count(),
    rateCards: await prisma.rateCard.count(),
    notes: await prisma.adminNote.count(),
    units: await prisma.unit.count(),
  });

  beforeAll(async () => {
    app = await buildTestApp();
    await resetDb();
    const house = await createHouse();
    // An old product on a legacy subcategory (like the demo seed's kerb stone under "Edging").
    legacyProductId = (await createProduct({ supplierId: house.storeId, categorySlug: PAVERS_CATEGORY, subcategorySlug: 'edging', trackInventory: false })).id;
    first = await seedPavers(prisma);
    rowsAfterFirst = await countRows();
    second = await seedPavers(prisma);
  });
  afterAll(async () => {
    await app.close();
  });

  it('imports every line once and is idempotent', async () => {
    expect(first.sections).toBe(12);
    expect(first.subSections).toBe(25);
    expect(first.products.created).toBe(291);
    expect(first.products.priced + first.products.quoteOnly).toBe(291);
    expect(first.services.created).toBe(130);
    expect(first.unitsAdded.sort()).toEqual(['PER_LITRE', 'PER_PACK', 'PER_ROLL', 'PER_SET', 'PER_TON']);
    expect(first.rateCards.created).toBe(first.services.priced);

    expect(second.unitsAdded).toEqual([]);
    expect(second.products).toMatchObject({ created: 0, updated: 291, deactivated: 0 });
    expect(second.services).toMatchObject({ created: 0, updated: 130, deactivated: 0 });
    expect(second.rateCards).toMatchObject({ created: 0, deactivated: 0 });
    expect(second.researchNotes).toEqual({ created: 0, updated: 0 });
    expect(second.legacyMoved).toEqual({ products: 0, services: 0 });
    expect(await countRows()).toEqual(rowsAfterFirst);
  });

  it('maps free-text units to unit codes', () => {
    const unit = (text: string | null, kind: 'product' | 'service' = 'product', key = 'x--y') => unitCodeFor({ key, kind, unit: text });
    expect(unit('per sq ft')).toBe('PER_SQ_FT');
    expect(unit('per cft')).toBe('PER_CUBIC_FT');
    expect(unit('per piece (300 mm / ~1 running ft)')).toBe('PER_PIECE');
    expect(unit('per sq ft (calculated from roll price)')).toBe('PER_SQ_FT');
    expect(unit('per running ft / per job', 'service')).toBe('PER_RUNNING_FT');
    expect(unit('per job', 'service')).toBe('PER_PROJECT');
    expect(unit('per set of 3')).toBe('PER_SET');
    expect(unit('per 25 kg bag')).toBe('PER_BAG');
    expect(unit(null)).toBe('PER_PIECE');
    expect(unit(null, 'service', 'kerbstones-edging--kerb-levelling')).toBe('PER_RUNNING_FT');
    expect(() => unit('per furlong')).toThrow(/unknown unit/);
  });

  it('the category shows the 12 owner sections with sub-sections and counts; legacy rows are tidied', async () => {
    const response = await app.inject({ method: 'GET', url: `/api/v1/catalog/categories/${PAVERS_CATEGORY}` });
    expect(response.statusCode, response.body).toBe(200);
    const body = response.json();
    const sections = body.category.subcategories as SubDTO[];
    expect(sections.map((section) => section.slug)).toEqual(SECTIONS);
    const interlocking = sections[0]!;
    expect(interlocking.name).toBe('Interlocking Pavers');
    expect(interlocking.children.map((child) => child.name)).toEqual(['Products', 'Laying patterns', 'Installation & care']);
    expect(interlocking.counts.products).toBeGreaterThan(0);
    expect(interlocking.counts.services).toBeGreaterThan(0);
    // The reference services moved into the new tree and are listed with the category's services.
    const slugs = (body.services as Array<{ slug: string }>).map((service) => service.slug);
    expect(slugs).toEqual(expect.arrayContaining(['paver-installation', 'interlocking-pavers-herringbone-pattern']));

    const legacy = await prisma.product.findUniqueOrThrow({ where: { id: legacyProductId }, include: { subcategory: true } });
    expect(legacy.subcategory?.slug).toBe('kerbstones-edging-products');
    const edging = await prisma.subcategory.findFirstOrThrow({ where: { slug: 'edging', category: { slug: PAVERS_CATEGORY } } });
    expect(edging.active).toBe(false);
    const tiles = await prisma.category.findUniqueOrThrow({ where: { slug: 'outdoor-tiling-flooring' }, include: { subcategories: true } });
    expect(tiles.subcategories.every((sub) => sub.active && sub.parentId === null)).toBe(true);
  });

  it('a priced product shows its per-sq-ft price; staff-only research is a note, not in the description', async () => {
    const { storeId } = await getHouse();
    const product = await prisma.product.findUniqueOrThrow({ where: { supplierId_slug: { supplierId: storeId, slug: 'interlocking-pavers-i-shape-pavers' } } });
    const response = await app.inject({ method: 'GET', url: `/api/v1/products/${product.id}` });
    expect(response.statusCode, response.body).toBe(200);
    const json = response.json();
    const dto = json.product ?? json;
    expect(dto).toMatchObject({ price: 220, quoteOnly: false, priceLabel: null, purchasable: true });
    expect(dto.unit.code).toBe('PER_SQ_FT');
    expect(dto.description).toContain('≈ Rs 2,340 per sq m');
    expect(dto.description).toContain('Material only - laying is a separate service.');
    expect(dto.description).not.toMatch(/Rockrete|PrimeCrete|http/);
    const note = await prisma.adminNote.findFirstOrThrow({ where: { entityType: 'Product', entityId: product.id } });
    expect(note.body.startsWith(RESEARCH_NOTE_MARKER)).toBe(true);
    expect(note.body).toContain('Rs 145');
  });

  it('a quote-only product shows "Price on quotation" and the cart refuses it', async () => {
    const { storeId } = await getHouse();
    const product = await prisma.product.findUniqueOrThrow({ where: { supplierId_slug: { supplierId: storeId, slug: 'kerbstones-edging-granite-kerbstones' } } });
    expect(product).toMatchObject({ quoteOnly: true, price: 0 });
    const detail = await app.inject({ method: 'GET', url: `/api/v1/products/${product.id}` });
    const json = detail.json();
    expect(json.product ?? json).toMatchObject({ quoteOnly: true, priceLabel: 'Get quote on WhatsApp', purchasable: false });
    const customer = await createUser({ phoneVerified: true });
    const add = await app.inject({ method: 'POST', url: '/api/v1/cart/items', headers: await authHeaders(customer), payload: { productId: product.id, quantity: 1 } });
    expect(add.statusCode, add.body).toBe(409);
    expect(add.json().error.code).toBe('PRODUCT_QUOTE_ONLY');
  });

  it('services carry the house rate (or none = price on quotation) and are found by search', async () => {
    const priced = await app.inject({ method: 'GET', url: '/api/v1/catalog/services/interlocking-pavers-herringbone-pattern' });
    expect(priced.statusCode, priced.body).toBe(200);
    expect(priced.json().service.price).toMatchObject({ rate: 60, unitLabel: 'Per sq ft', cityScoped: false, label: 'INDICATIVE' });
    const quote = await app.inject({ method: 'GET', url: '/api/v1/catalog/services/kerbstones-edging-kerb-repair' });
    expect(quote.json().service.price).toBeNull();
    const card = await prisma.rateCard.findFirstOrThrow({ where: { service: { slug: 'interlocking-pavers-herringbone-pattern' } } });
    expect(card.notes).toContain('Online market price');

    const search = await app.inject({ method: 'GET', url: '/api/v1/search?q=kerb&limit=20' });
    expect(search.statusCode, search.body).toBe(200);
    expect(search.json().products.total).toBeGreaterThan(0);
    expect(search.json().services.total).toBeGreaterThan(0);
  });
});
