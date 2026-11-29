import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { setSetting } from '../../src/lib/settings';
import { ESTIMATE_DISCLAIMER } from '../../src/modules/estimator/engine';
import { buildTestApp, createSupplier, createUser, getCity, resetDb } from '../helpers';
import { createEstimatorProduct, createRateCard, seedStandardRateCards } from './factories';

type Line = { key: string; kind: string; label: string; quantity: number; unit: string; unitCode: string; rate: number; amount: number; source: string; sourceRef: Record<string, unknown>; notes: string[] };

describe('estimator calculators (math)', () => {
  let app: FastifyInstance;
  let islamabadId: string;
  let supplierId: string;

  beforeAll(async () => {
    app = await buildTestApp();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetDb();
    await seedStandardRateCards();
    islamabadId = (await getCity('islamabad')).id;
    supplierId = (await createSupplier({ businessName: 'Capital Supplies' })).supplier.id;
  });

  async function estimate(calculator: string, body: Record<string, unknown>) {
    const res = await app.inject({ method: 'POST', url: `/api/v1/estimator/${calculator}/estimate`, payload: { cityId: islamabadId, ...body } });
    expect(res.statusCode, res.body).toBe(200);
    return res.json() as { lines: Line[]; missing: Array<{ code: string; item: string; message: string }>; subtotal: number; total: number; breakdown: Record<string, number>; status: string; wastagePercent: number; assumptions: string[]; label: string; disclaimer: string };
  }

  const line = (result: { lines: Line[] }, kind: string, index = 0) => result.lines.filter((l) => l.kind === kind)[index] as Line;

  it('pavers: area L×W, wastage, order step, area delivery fee, labour, minimum charge, transport', async () => {
    const paver = await createEstimatorProduct({ supplierId, categorySlug: 'pavers-hard-landscaping', subcategorySlug: 'interlocking-pavers', unitCode: 'PER_SQ_FT', price: 85, minOrderQty: 100, stepQty: 10, stockQuantity: 30_000 });
    const result = await estimate('pavers', {
      productId: paver.id,
      inputs: { area: { mode: 'DIMENSIONS', length: 30, width: 15, unit: 'FT' }, installation: true, groundPreparation: true, transport: true, transportLoads: 2 },
    });
    expect(result.label).toBe('INDICATIVE_ESTIMATE');
    expect(result.disclaimer).toBe(ESTIMATE_DISCLAIMER);
    expect(result.wastagePercent).toBe(5);
    // 450 sq ft + 5% = 472.5 → order grid 100 + k·10 → 480 sq ft × Rs 85
    expect(line(result, 'MATERIAL')).toMatchObject({ quantity: 480, unitCode: 'PER_SQ_FT', rate: 85, amount: 40_800, source: 'SUPPLIER_PRICE', sourceRef: { type: 'PRODUCT', id: paver.id } });
    expect(line(result, 'MATERIAL').notes).toEqual(expect.arrayContaining(['Includes 5% wastage', "Rounded up to the order step of 10 sq ft"]));
    expect(line(result, 'DELIVERY')).toMatchObject({ amount: 500, source: 'SUPPLIER_PRICE', sourceRef: { type: 'SUPPLIER_DELIVERY', id: supplierId } });
    expect(result.lines.find((l) => l.key === 'rate:paver_installation')).toMatchObject({ quantity: 450, rate: 45, amount: 20_250, source: 'RATE_CARD' });
    const leveling = result.lines.find((l) => l.key === 'rate:ground_leveling') as Line;
    expect(leveling).toMatchObject({ quantity: 450, rate: 12, amount: 10_000 });
    expect(leveling.notes).toContain('Minimum charge of Rs 10,000 applies');
    expect(line(result, 'TRANSPORT')).toMatchObject({ quantity: 2, rate: 6_500, amount: 13_000 });
    expect(result.breakdown).toEqual({ materials: 40_800, delivery: 500, labour: 30_250, transport: 13_000 });
    expect(result.subtotal).toBe(84_550);
    expect(result.total).toBe(84_550);
    expect(result.status).toBe('COMPLETE');
    expect(result.missing).toEqual([]);
  });

  it('pavers: area in sq m with a per-piece product (pieces from the "Size" spec)', async () => {
    const paver = await createEstimatorProduct({
      supplierId,
      categorySlug: 'pavers-hard-landscaping',
      subcategorySlug: 'concrete-pavers',
      unitCode: 'PER_PIECE',
      price: 30,
      stockQuantity: 5_000,
      specs: [{ key: 'Size', value: '200 x 100 x 60 mm' }],
    });
    const result = await estimate('pavers', { productId: paver.id, inputs: { area: { mode: 'AREA', value: 20, unit: 'SQ_M' }, installation: false } });
    // 20 m² + 5% = 21 m² / 0.02 m² per piece = 1,050 pieces
    expect(line(result, 'MATERIAL')).toMatchObject({ quantity: 1050, unitCode: 'PER_PIECE', amount: 31_500 });
    expect(line(result, 'MATERIAL').notes.join(' ')).toContain('pieces per sq ft (from "Size: 200 x 100 x 60 mm")');
    expect(result.total).toBe(31_500 + 500);
  });

  it('tiles: per-sq-m product (sq ft → sq m conversion) and a minimum labour charge', async () => {
    const tile = await createEstimatorProduct({ supplierId, categorySlug: 'outdoor-tiling-flooring', subcategorySlug: 'porcelain-tiles', unitCode: 'PER_SQ_M', price: 2_000, stockQuantity: 1_000 });
    const result = await estimate('tiles', { productId: tile.id, inputs: { area: { mode: 'DIMENSIONS', length: 20, width: 10, unit: 'FT' } } });
    // 200 sq ft + 5% = 210 sq ft = 19.51 m² → step 1 → 20 m²
    expect(line(result, 'MATERIAL')).toMatchObject({ quantity: 20, unitCode: 'PER_SQ_M', amount: 40_000 });
    expect(line(result, 'LABOUR')).toMatchObject({ quantity: 200, rate: 55, amount: 15_000 });
    expect(result.total).toBe(40_000 + 500 + 15_000);
  });

  it('plants: several plants, no wastage on counted items, one delivery per supplier, planting per plant', async () => {
    const bougainvillea = await createEstimatorProduct({ supplierId, categorySlug: 'plants-soft-landscaping', subcategorySlug: 'flowering-plants', unitCode: 'PER_PLANT', price: 850 });
    const rose = await createEstimatorProduct({ supplierId, categorySlug: 'plants-soft-landscaping', subcategorySlug: 'flowering-plants', unitCode: 'PER_PLANT', price: 450 });
    const result = await estimate('plants', {
      inputs: {
        items: [
          { productId: bougainvillea.id, quantity: 10 },
          { productId: rose.id, quantity: 20 },
        ],
      },
    });
    expect(result.lines.filter((l) => l.kind === 'MATERIAL').map((l) => [l.quantity, l.amount])).toEqual([
      [10, 8_500],
      [20, 9_000],
    ]);
    expect(result.lines.filter((l) => l.kind === 'DELIVERY')).toHaveLength(1);
    expect(line(result, 'LABOUR')).toMatchObject({ quantity: 30, rate: 150, amount: 4_500 });
    expect(line(result, 'MATERIAL').notes.join(' ')).not.toContain('wastage');
    expect(result.total).toBe(8_500 + 9_000 + 500 + 4_500);

    const withProductId = await app.inject({
      method: 'POST',
      url: '/api/v1/estimator/plants/estimate',
      payload: { cityId: islamabadId, productId: rose.id, inputs: { items: [{ productId: rose.id, quantity: 1 }] } },
    });
    expect(withProductId.statusCode).toBe(400);
    const duplicates = await app.inject({
      method: 'POST',
      url: '/api/v1/estimator/plants/estimate',
      payload: { cityId: islamabadId, inputs: { items: [{ productId: rose.id, quantity: 1 }, { productId: rose.id, quantity: 2 }] } },
    });
    expect(duplicates.statusCode).toBe(400);
    expect(Object.keys(duplicates.json().error.details.fields)[0]).toMatch(/^inputs\.items/);
  });

  it('grass: sod by area + soil filling (volume → truckloads from the load spec) + free delivery', async () => {
    const soilSupplier = (await createSupplier({ businessName: 'Material Movers' })).supplier.id;
    const sod = await createEstimatorProduct({ supplierId, categorySlug: 'plants-soft-landscaping', subcategorySlug: 'lawn-grass', unitCode: 'PER_SQ_FT', price: 45, minOrderQty: 50, stepQty: 10, stockQuantity: 20_000 });
    const soil = await createEstimatorProduct({
      supplierId: soilSupplier,
      categorySlug: 'material-transport-delivery',
      subcategorySlug: 'soil-delivery',
      unitCode: 'PER_TRUCKLOAD',
      price: 15_000,
      stockQuantity: 50,
      deliveryChargeType: 'FREE',
      specs: [{ key: 'Load', value: 'Approx. 300 cubic ft (mazda truck)' }],
    });
    const result = await estimate('grass', {
      productId: sod.id,
      inputs: { area: { mode: 'AREA', value: 1000, unit: 'SQ_FT' }, soilFilling: true, soilDepthInches: 3, soilProductId: soil.id },
    });
    const materials = result.lines.filter((l) => l.kind === 'MATERIAL');
    expect(materials.map((l) => [l.sourceRef.id, l.quantity, l.amount])).toEqual([
      [sod.id, 1050, 47_250],
      [soil.id, 1, 15_000],
    ]);
    expect(materials[1]?.notes.join(' ')).toContain('holds about 300 cu ft');
    const deliveries = result.lines.filter((l) => l.kind === 'DELIVERY');
    expect(deliveries.map((l) => l.amount).sort((a, b) => a - b)).toEqual([0, 500]);
    expect(result.lines.find((l) => l.key === 'rate:grass_installation')).toMatchObject({ quantity: 1000, amount: 18_000 });
    // 1000 sq ft × 3 in = 250 cu ft × Rs 25 = 6,250 → minimum Rs 8,000
    expect(result.lines.find((l) => l.key === 'rate:soil_filling')).toMatchObject({ quantity: 250, amount: 8_000 });
    expect(result.total).toBe(47_250 + 15_000 + 500 + 0 + 18_000 + 8_000);
  });

  it('irrigation: drip by running length, sprinklers by points', async () => {
    const pipe = await createEstimatorProduct({ supplierId, categorySlug: 'irrigation-water-features', subcategorySlug: 'irrigation-pipes', unitCode: 'PER_RUNNING_FT', price: 45, minOrderQty: 25, stepQty: 5, stockQuantity: 5_000 });
    const drip = await estimate('irrigation', { productId: pipe.id, inputs: { system: 'DRIP', pipeLengthFt: 200 } });
    expect(line(drip, 'MATERIAL')).toMatchObject({ quantity: 210, amount: 9_450 });
    expect(line(drip, 'LABOUR')).toMatchObject({ quantity: 200, rate: 35, amount: 10_000 });
    expect(drip.total).toBe(9_450 + 500 + 10_000);

    const head = await createEstimatorProduct({ supplierId, categorySlug: 'irrigation-water-features', subcategorySlug: 'sprinkler-systems', unitCode: 'PER_PIECE', price: 1_100, stockQuantity: 200 });
    const sprinklers = await estimate('irrigation', { inputs: { system: 'SPRINKLER', sprinklerPoints: 12, sprinklerProductId: head.id } });
    expect(line(sprinklers, 'MATERIAL')).toMatchObject({ quantity: 12, amount: 13_200 });
    expect(line(sprinklers, 'LABOUR')).toMatchObject({ quantity: 12, rate: 2_500, amount: 30_000 });
    expect(sprinklers.total).toBe(13_200 + 500 + 30_000);
    expect(sprinklers.missing).toEqual([]);

    const noLength = await app.inject({ method: 'POST', url: '/api/v1/estimator/irrigation/estimate', payload: { cityId: islamabadId, inputs: { system: 'DRIP' } } });
    expect(noLength.statusCode).toBe(400);
    expect(noLength.json().error.details.fields['inputs.pipeLengthFt']).toBe('Enter the length of drip line.');
  });

  it('lighting: lights per piece and fitting per light', async () => {
    const light = await createEstimatorProduct({ supplierId, categorySlug: 'outdoor-structures-decor', subcategorySlug: 'solar-lights', unitCode: 'PER_PIECE', price: 1_400, stockQuantity: 300 });
    const result = await estimate('lighting', { productId: light.id, inputs: { lightCount: 8 } });
    expect(line(result, 'MATERIAL')).toMatchObject({ quantity: 8, amount: 11_200 });
    expect(line(result, 'LABOUR')).toMatchObject({ quantity: 8, amount: 9_600 });
    expect(result.total).toBe(11_200 + 500 + 9_600);
  });

  it('decorative stones: area × depth → volume → bags by weight (documented density assumption)', async () => {
    const pebbles = await createEstimatorProduct({
      supplierId,
      categorySlug: 'outdoor-structures-decor',
      subcategorySlug: 'decorative-stones',
      unitCode: 'PER_BAG',
      price: 1_100,
      stockQuantity: 250,
      specs: [
        { key: 'Size', value: '20-40 mm' },
        { key: 'Weight', value: '25 kg' },
      ],
    });
    const result = await estimate('decorative-stones', { productId: pebbles.id, inputs: { area: { mode: 'AREA', value: 100, unit: 'SQ_FT' }, depthInches: 2 } });
    // 100 sq ft × 2 in = 16.67 cu ft + 5% = 17.5 cu ft × 45 kg = 787.5 kg / 25 kg = 31.5 → 32 bags
    expect(line(result, 'MATERIAL')).toMatchObject({ quantity: 32, unitCode: 'PER_BAG', amount: 35_200 });
    expect(line(result, 'LABOUR')).toMatchObject({ quantity: 100, amount: 5_000 });
    expect(result.assumptions.join(' ')).toContain('bulk density');
    expect(result.total).toBe(35_200 + 500 + 5_000);
  });

  it('structures: pergola per sq ft (rate notes shown), gazebo only when a rate card exists', async () => {
    const pergola = await estimate('structures', { inputs: { structureType: 'PERGOLA', area: { mode: 'DIMENSIONS', length: 12, width: 10, unit: 'FT' } } });
    expect(pergola.lines).toHaveLength(1);
    expect(line(pergola, 'LABOUR')).toMatchObject({ quantity: 120, rate: 1_800, amount: 216_000 });
    expect(line(pergola, 'LABOUR').notes).toContain('Includes standard materials.');
    expect(pergola.status).toBe('COMPLETE');

    const gazebo = await estimate('structures', { inputs: { structureType: 'GAZEBO', area: { mode: 'AREA', value: 100, unit: 'SQ_FT' }, units: 2 } });
    expect(gazebo.lines).toHaveLength(0);
    expect(gazebo.total).toBe(0);
    expect(gazebo.status).toBe('NO_PRICING_DATA');
    expect(gazebo.missing).toEqual([{ code: 'RATE_CARD_MISSING', item: 'Gazebo construction', message: 'Not enough pricing data for gazebo construction in Islamabad yet, so it is not included.' }]);

    await createRateCard({ key: 'gazebo_installation', unitCode: 'PER_PROJECT', rate: 250_000 });
    const priced = await estimate('structures', { inputs: { structureType: 'GAZEBO', area: { mode: 'AREA', value: 100, unit: 'SQ_FT' }, units: 2 } });
    expect(line(priced, 'LABOUR')).toMatchObject({ quantity: 2, unitCode: 'PER_PROJECT', amount: 500_000 });
  });

  it('material carriage: truckloads, transport hint for delivered materials, city-specific labour rate wins', async () => {
    const movers = (await createSupplier({ businessName: 'Pindi Movers', deliveryAreas: [{ citySlug: 'islamabad' }, { citySlug: 'rawalpindi' }] })).supplier.id;
    const sand = await createEstimatorProduct({
      supplierId: movers,
      categorySlug: 'material-transport-delivery',
      subcategorySlug: 'sand-delivery',
      unitCode: 'PER_TRUCKLOAD',
      price: 18_000,
      stockQuantity: 50,
      deliveryChargeType: 'FREE',
    });
    const result = await estimate('material-carriage', { productId: sand.id, inputs: { loads: 3, transport: true, labourDays: 2 } });
    expect(line(result, 'MATERIAL')).toMatchObject({ quantity: 3, amount: 54_000 });
    expect(line(result, 'DELIVERY')).toMatchObject({ amount: 0 });
    expect(line(result, 'TRANSPORT')).toMatchObject({ quantity: 3, amount: 19_500 });
    expect(line(result, 'TRANSPORT').notes[0]).toContain('already includes delivery');
    expect(line(result, 'LABOUR')).toMatchObject({ quantity: 2, rate: 2_800, amount: 5_600, sourceRef: { scope: 'CITY' } });
    expect(result.total).toBe(54_000 + 0 + 19_500 + 5_600);

    const rawalpindi = await app.inject({
      method: 'POST',
      url: '/api/v1/estimator/material-carriage/estimate',
      payload: { cityId: (await getCity('rawalpindi')).id, productId: sand.id, inputs: { loads: 3, labourDays: 2 } },
    });
    expect(rawalpindi.json().lines.find((l: Line) => l.kind === 'LABOUR')).toMatchObject({ rate: 2_500, amount: 5_000, sourceRef: { scope: 'ALL_CITIES' } });
  });

  it('wastage comes from the estimator.wastagePercent setting', async () => {
    const admin = await createUser({ roles: ['ADMIN'], adminPermissions: ['SUPER_ADMIN'] });
    const paver = await createEstimatorProduct({ supplierId, categorySlug: 'pavers-hard-landscaping', subcategorySlug: 'interlocking-pavers', unitCode: 'PER_SQ_FT', price: 85, minOrderQty: 100, stepQty: 10, stockQuantity: 30_000 });
    await setSetting('estimator.wastagePercent', 10, admin.id);
    const ten = await estimate('pavers', { productId: paver.id, inputs: { area: { mode: 'AREA', value: 450, unit: 'SQ_FT' }, installation: false } });
    expect(ten.wastagePercent).toBe(10);
    expect(line(ten, 'MATERIAL').quantity).toBe(500); // 495 → grid 500
    await setSetting('estimator.wastagePercent', 0, admin.id);
    const none = await estimate('pavers', { productId: paver.id, inputs: { area: { mode: 'AREA', value: 455, unit: 'SQ_FT' }, installation: false } });
    expect(line(none, 'MATERIAL').quantity).toBe(460);
    expect(line(none, 'MATERIAL').notes.join(' ')).not.toContain('wastage');
  });

  it('rate card precedence: city card over all-cities card, ADMIN over DEMO', async () => {
    const rawalpindi = await getCity('rawalpindi');
    await createRateCard({ key: 'light_installation', unitCode: 'PER_PIECE', rate: 900, source: 'DEMO' });
    const allCities = await estimate('lighting', { inputs: { lightCount: 1, installation: true } });
    expect(line(allCities, 'LABOUR').rate).toBe(1_200); // ADMIN all-cities card beats the DEMO one
    await createRateCard({ key: 'light_installation', unitCode: 'PER_PIECE', rate: 1_000, citySlug: 'rawalpindi', source: 'DEMO' });
    const res = await app.inject({ method: 'POST', url: '/api/v1/estimator/lighting/estimate', payload: { cityId: rawalpindi.id, inputs: { lightCount: 1 } } });
    expect(res.json().lines.find((l: Line) => l.kind === 'LABOUR')).toMatchObject({ rate: 1_000, sourceRef: { scope: 'CITY' } });
  });
});
