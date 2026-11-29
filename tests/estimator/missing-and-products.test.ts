import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma } from '../../src/lib/db';
import { buildTestApp, createSupplier, getArea, getCity, resetDb } from '../helpers';
import { createEstimatorProduct, createRateCard, seedStandardRateCards } from './factories';

type Result = {
  lines: Array<{ kind: string; key: string; amount: number; sourceRef: Record<string, unknown> }>;
  missing: Array<{ code: string; item: string; message: string }>;
  total: number;
  subtotal: number;
  status: string;
};

const AREA = { mode: 'AREA', value: 450, unit: 'SQ_FT' };

describe('estimator: missing prices are reported, never invented', () => {
  let app: FastifyInstance;
  let islamabadId: string;

  beforeAll(async () => {
    app = await buildTestApp();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetDb();
    islamabadId = (await getCity('islamabad')).id;
  });

  async function estimate(calculator: string, body: Record<string, unknown>) {
    return app.inject({ method: 'POST', url: `/api/v1/estimator/${calculator}/estimate`, payload: { cityId: islamabadId, ...body } });
  }

  it('without rate cards or a product nothing is priced and everything is explained', async () => {
    const res = await estimate('pavers', { inputs: { area: AREA, groundPreparation: true } });
    expect(res.statusCode).toBe(200);
    const result = res.json() as Result;
    expect(result.lines).toEqual([]);
    expect(result.total).toBe(0);
    expect(result.status).toBe('NO_PRICING_DATA');
    expect(result.missing.map((m) => m.code)).toEqual(['PRODUCT_NOT_SELECTED', 'RATE_CARD_MISSING', 'RATE_CARD_MISSING']);
    expect(result.missing[1]?.message).toBe('Not enough pricing data for paver laying in Islamabad yet, so it is not included.');
  });

  it('all-cities rate cards do not apply in COMING_SOON cities (no borrowed prices)', async () => {
    await seedStandardRateCards();
    const lahore = await getCity('lahore');
    await prisma.city.update({ where: { id: lahore.id }, data: { status: 'COMING_SOON' } }); // every city is open in the seed
    const res = await app.inject({ method: 'POST', url: '/api/v1/estimator/structures/estimate', payload: { cityId: lahore.id, inputs: { area: AREA } } });
    const result = res.json() as Result;
    expect(result.lines).toEqual([]);
    expect(result.missing.map((m) => m.code)).toEqual(['RATE_CARD_MISSING', 'CITY_NOT_LIVE']);
    expect(result.missing[0]?.message).toContain('Lahore');

    await createRateCard({ key: 'pergola_installation', unitCode: 'PER_SQ_FT', rate: 2_000, citySlug: 'lahore' });
    const priced = (await app.inject({ method: 'POST', url: '/api/v1/estimator/structures/estimate', payload: { cityId: lahore.id, inputs: { area: AREA } } })).json() as Result;
    expect(priced.lines.map((l) => l.amount)).toEqual([900_000]);
    expect(priced.status).toBe('PARTIAL'); // still flagged: not live yet
  });

  it('unavailable, undeliverable or unquantifiable products are left out with an explanation', async () => {
    await seedStandardRateCards();
    const supplier = (await createSupplier()).supplier.id;
    const outOfStock = await createEstimatorProduct({ supplierId: supplier, categorySlug: 'pavers-hard-landscaping', subcategorySlug: 'interlocking-pavers', unitCode: 'PER_SQ_FT', price: 85, stockQuantity: 0, minOrderQty: 100 });
    const res = await estimate('pavers', { productId: outOfStock.id, inputs: { area: AREA } });
    const result = res.json() as Result;
    expect(result.lines.map((l) => l.kind)).toEqual(['LABOUR']);
    expect(result.missing).toEqual([expect.objectContaining({ code: 'PRODUCT_UNAVAILABLE', message: expect.stringContaining('out of stock') })]);
    expect(result.status).toBe('PARTIAL');
    expect(result.total).toBe(20_250);

    const unapproved = (await createSupplier({ verificationStatus: 'PENDING' })).supplier.id;
    const pendingProduct = await createEstimatorProduct({ supplierId: unapproved, categorySlug: 'pavers-hard-landscaping', subcategorySlug: 'interlocking-pavers', unitCode: 'PER_SQ_FT', price: 70 });
    expect(((await estimate('pavers', { productId: pendingProduct.id, inputs: { area: AREA } })).json() as Result).missing[0]?.code).toBe('PRODUCT_UNAVAILABLE');

    const pindiOnly = (await createSupplier({ citySlug: 'rawalpindi' })).supplier.id;
    const farProduct = await createEstimatorProduct({ supplierId: pindiOnly, categorySlug: 'pavers-hard-landscaping', subcategorySlug: 'interlocking-pavers', unitCode: 'PER_SQ_FT', price: 60 });
    const far = (await estimate('pavers', { productId: farProduct.id, inputs: { area: AREA } })).json() as Result;
    expect(far.missing[0]).toMatchObject({ code: 'PRODUCT_NOT_DELIVERED', message: expect.stringContaining('does not deliver this product to Islamabad') });

    const noSize = await createEstimatorProduct({ supplierId: supplier, categorySlug: 'pavers-hard-landscaping', subcategorySlug: 'interlocking-pavers', unitCode: 'PER_PIECE', price: 25 });
    expect(((await estimate('pavers', { productId: noSize.id, inputs: { area: AREA } })).json() as Result).missing[0]).toMatchObject({
      code: 'PRODUCT_QUANTITY_UNKNOWN',
      message: expect.stringContaining('how many pieces cover a square foot'),
    });
    const perBag = await createEstimatorProduct({ supplierId: supplier, categorySlug: 'pavers-hard-landscaping', subcategorySlug: 'interlocking-pavers', unitCode: 'PER_BAG', price: 500 });
    expect(((await estimate('pavers', { productId: perBag.id, inputs: { area: AREA } })).json() as Result).missing[0]?.code).toBe('PRODUCT_QUANTITY_UNKNOWN');
  });

  it('a rate card in a unit the calculator cannot measure is reported, inactive cards are ignored', async () => {
    await createRateCard({ key: 'paver_installation', unitCode: 'PER_PIECE', rate: 10 });
    await createRateCard({ key: 'tile_installation', unitCode: 'PER_SQ_FT', rate: 50, active: false });
    const pavers = (await estimate('pavers', { inputs: { area: AREA } })).json() as Result;
    expect(pavers.missing.map((m) => m.code)).toContain('RATE_CARD_UNIT_UNSUPPORTED');
    const tiles = (await estimate('tiles', { inputs: { area: AREA } })).json() as Result;
    expect(tiles.missing.map((m) => m.code)).toContain('RATE_CARD_MISSING');
  });

  it('a supplier delivering only to some areas needs the area for its delivery fee', async () => {
    await seedStandardRateCards();
    const supplier = (await createSupplier({ deliveryAreas: [{ citySlug: 'islamabad', areaSlug: 'f-7', deliveryFee: 900 }] })).supplier.id;
    const paver = await createEstimatorProduct({ supplierId: supplier, categorySlug: 'pavers-hard-landscaping', subcategorySlug: 'interlocking-pavers', unitCode: 'PER_SQ_FT', price: 85 });
    const cityOnly = (await estimate('pavers', { productId: paver.id, inputs: { area: AREA, installation: false } })).json() as Result;
    expect(cityOnly.lines.map((l) => l.kind)).toEqual(['MATERIAL']);
    expect(cityOnly.missing[0]).toMatchObject({ code: 'DELIVERY_FEE_UNKNOWN', message: expect.stringContaining('Choose your area') });

    const f7 = await getArea('islamabad', 'f-7');
    const withArea = (await estimate('pavers', { areaId: f7.id, productId: paver.id, inputs: { area: AREA, installation: false } })).json() as Result;
    expect(withArea.lines.find((l) => l.kind === 'DELIVERY')?.amount).toBe(900);
    expect(withArea.status).toBe('COMPLETE');
  });

  it('validates the request: calculator, city, area, products and inputs', async () => {
    const supplier = (await createSupplier()).supplier.id;
    const plant = await createEstimatorProduct({ supplierId: supplier, categorySlug: 'plants-soft-landscaping', subcategorySlug: 'indoor-plants', unitCode: 'PER_PIECE', price: 1_200 });

    const unknownCalculator = await estimate('fountains', { inputs: {} });
    expect(unknownCalculator.statusCode).toBe(404);

    const wrongSlot = await estimate('pavers', { productId: plant.id, inputs: { area: AREA } });
    expect(wrongSlot.statusCode).toBe(400);
    expect(wrongSlot.json().error.details.fields.productId).toContain('cannot be used as a paver');

    const unknownProduct = await estimate('pavers', { productId: '0190f0f0-0000-7000-8000-000000000000', inputs: { area: AREA } });
    expect(unknownProduct.statusCode).toBe(400);
    expect(unknownProduct.json().error.details.fields.productId).toBe('This product was not found.');

    const lahore = await getCity('lahore');
    await prisma.city.update({ where: { id: lahore.id }, data: { status: 'INACTIVE' } });
    expect((await app.inject({ method: 'POST', url: '/api/v1/estimator/pavers/estimate', payload: { cityId: lahore.id, inputs: { area: AREA } } })).statusCode).toBe(400);
    const pindiArea = await getArea('rawalpindi', 'saddar');
    const mismatch = await estimate('pavers', { areaId: pindiArea.id, inputs: { area: AREA } });
    expect(mismatch.statusCode).toBe(400);
    expect(mismatch.json().error.details.fields.areaId).toBe('This area is not in the selected city.');

    const badArea = await estimate('pavers', { inputs: { area: { mode: 'AREA', value: -5, unit: 'SQ_FT' } } });
    expect(badArea.statusCode).toBe(400);
    expect(Object.keys(badArea.json().error.details.fields)[0]).toBe('inputs.area.value');
    const hugeArea = await estimate('pavers', { inputs: { area: { mode: 'DIMENSIONS', length: 5000, width: 5000, unit: 'FT' } } });
    expect(hugeArea.statusCode).toBe(400);
    const missingInputs = await estimate('lighting', {});
    expect(missingInputs.statusCode).toBe(400);
    expect(missingInputs.json().error.details.fields['inputs.lightCount']).toBeDefined();
  });

  it('works without signing in, but a broken token is still a 401', async () => {
    const ok = await estimate('lighting', { inputs: { lightCount: 2 } });
    expect(ok.statusCode).toBe(200);
    const broken = await app.inject({ method: 'POST', url: '/api/v1/estimator/lighting/estimate', headers: { authorization: 'Bearer nope' }, payload: { cityId: islamabadId, inputs: { lightCount: 2 } } });
    expect(broken.statusCode).toBe(401);
  });
});

describe('GET /api/v1/estimator/calculators and /products', () => {
  let app: FastifyInstance;
  let islamabadId: string;

  beforeAll(async () => {
    app = await buildTestApp();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetDb();
    islamabadId = (await getCity('islamabad')).id;
  });

  it('describes every calculator (inputs, product slots, rate cards; availability per city)', async () => {
    await createRateCard({ key: 'paver_installation', unitCode: 'PER_SQ_FT', rate: 45 });
    const res = await app.inject({ method: 'GET', url: `/api/v1/estimator/calculators?cityId=${islamabadId}` });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.items.map((c: { key: string }) => c.key)).toEqual(['pavers', 'tiles', 'plants', 'grass', 'irrigation', 'lighting', 'decorative-stones', 'structures', 'material-carriage']);
    expect(body).toMatchObject({ wastagePercent: 5, currency: 'PKR', city: { id: islamabadId, name: 'Islamabad', status: 'ACTIVE' } });
    const pavers = body.items[0];
    expect(pavers).toMatchObject({ label: 'Pavers', icon: 'brick-wall', imageKey: 'category.pavers-hard-landscaping' });
    expect(pavers.inputs.map((i: { key: string }) => i.key)).toEqual(['area', 'installation', 'groundPreparation', 'transport', 'transportLoads']);
    expect(pavers.productSlots[0]).toMatchObject({ key: 'main', field: 'productId', quantityBasis: ['AREA'] });
    expect(pavers.rateCards.find((c: { key: string }) => c.key === 'paver_installation').available).toBe(true);
    expect(pavers.rateCards.find((c: { key: string }) => c.key === 'ground_leveling').available).toBe(false);

    const noCity = await app.inject({ method: 'GET', url: '/api/v1/estimator/calculators' });
    expect(noCity.json().items[0].rateCards[0].available).toBeNull();
    expect(noCity.json().city).toBeNull();
  });

  it('product picker: only purchasable, deliverable products the calculator can quantify', async () => {
    const supplier = (await createSupplier({ businessName: 'Pindi Tuff Tiles' })).supplier.id;
    const p = (overrides: Parameters<typeof createEstimatorProduct>[0]) =>
      createEstimatorProduct({ supplierId: supplier, categorySlug: 'pavers-hard-landscaping', subcategorySlug: 'interlocking-pavers', unitCode: 'PER_SQ_FT', ...overrides });
    const perSqFt = await p({ name: 'Grey paver', price: 85 });
    const perPiece = await p({ name: 'Red paver', unitCode: 'PER_PIECE', price: 20, specs: [{ key: 'Size', value: '200 x 100 x 60 mm' }] });
    await p({ name: 'Paver without size', unitCode: 'PER_PIECE', price: 19 });
    await p({ name: 'Bagged paver', unitCode: 'PER_BAG', price: 18 });
    await p({ name: 'Sold out paver', price: 50, stockQuantity: 0 });
    await p({ name: 'Inactive paver', price: 51, status: 'INACTIVE' });
    await p({ name: 'Kerb stone', subcategorySlug: 'edging', unitCode: 'PER_PIECE', price: 350 });
    await createEstimatorProduct({ name: 'Tile', supplierId: supplier, categorySlug: 'outdoor-tiling-flooring', subcategorySlug: 'porcelain-tiles', unitCode: 'PER_SQ_FT', price: 260 });
    const pending = (await createSupplier({ verificationStatus: 'PENDING' })).supplier.id;
    await createEstimatorProduct({ name: 'Unverified paver', supplierId: pending, categorySlug: 'pavers-hard-landscaping', subcategorySlug: 'interlocking-pavers', unitCode: 'PER_SQ_FT', price: 40 });
    const pindi = (await createSupplier({ citySlug: 'rawalpindi' })).supplier.id;
    await createEstimatorProduct({ name: 'Pindi paver', supplierId: pindi, categorySlug: 'pavers-hard-landscaping', subcategorySlug: 'interlocking-pavers', unitCode: 'PER_SQ_FT', price: 30 });

    const res = await app.inject({ method: 'GET', url: `/api/v1/estimator/products?calculator=pavers&cityId=${islamabadId}` });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({ page: 1, total: 2, hasMore: false });
    expect(body.items.map((item: { id: string }) => item.id)).toEqual([perPiece.id, perSqFt.id]);
    expect(body.items[0]).toMatchObject({
      name: 'Red paver',
      price: 20,
      unit: { code: 'PER_PIECE' },
      isSponsored: false,
      supplier: { name: 'Pindi Tuff Tiles', verified: true },
      estimator: { slot: 'main', quantityNote: expect.stringContaining('pieces per sq ft'), delivery: { available: true, message: expect.stringContaining('Islamabad') } },
    });
    expect(body.items[1].estimator.quantityNote).toBeNull();

    const searched = await app.inject({ method: 'GET', url: `/api/v1/estimator/products?calculator=pavers&cityId=${islamabadId}&q=grey&sort=price_desc` });
    expect(searched.json().items.map((item: { id: string }) => item.id)).toEqual([perSqFt.id]);

    const rawalpindi = await getCity('rawalpindi');
    const inPindi = await app.inject({ method: 'GET', url: `/api/v1/estimator/products?calculator=pavers&cityId=${rawalpindi.id}` });
    expect(inPindi.json().items.map((item: { name: string }) => item.name)).toEqual(['Pindi paver']);
  });

  it('product picker: other slots and validation', async () => {
    const supplier = (await createSupplier()).supplier.id;
    const soil = await createEstimatorProduct({
      supplierId: supplier,
      categorySlug: 'material-transport-delivery',
      subcategorySlug: 'soil-delivery',
      unitCode: 'PER_TRUCKLOAD',
      price: 15_000,
      specs: [{ key: 'Load', value: 'Approx. 300 cubic ft' }],
    });
    await createEstimatorProduct({ supplierId: supplier, categorySlug: 'plants-soft-landscaping', subcategorySlug: 'soil', unitCode: 'PER_BAG', price: 600, specs: [{ key: 'Weight', value: '20 kg' }] });
    const plant = await createEstimatorProduct({ supplierId: supplier, categorySlug: 'plants-soft-landscaping', subcategorySlug: 'trees', unitCode: 'PER_PLANT', price: 2_000 });

    const soilSlot = await app.inject({ method: 'GET', url: `/api/v1/estimator/products?calculator=grass&slot=soil&cityId=${islamabadId}` });
    // The 20 kg soil bag does not state its volume, so it cannot be used for a volume.
    expect(soilSlot.json().items.map((item: { id: string }) => item.id)).toEqual([soil.id]);
    const plants = await app.inject({ method: 'GET', url: `/api/v1/estimator/products?calculator=plants&cityId=${islamabadId}` });
    expect(plants.json().items.map((item: { id: string }) => item.id)).toEqual([plant.id]);

    expect((await app.inject({ method: 'GET', url: `/api/v1/estimator/products?calculator=pavers&slot=soil&cityId=${islamabadId}` })).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: `/api/v1/estimator/products?calculator=fountains&cityId=${islamabadId}` })).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: '/api/v1/estimator/products?calculator=pavers' })).statusCode).toBe(400);
  });
});
