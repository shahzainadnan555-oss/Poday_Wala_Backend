/**
 * ENGAGEMENT estimator test factories: rate cards and products with specs / delivery rules.
 * Requires resetDb() first.
 */
import { prisma, type DeliveryChargeType, type Product, type RateSource } from '../../src/lib/db';
import { createProduct, getCategory, getCity, getUnit, type CreateProductOptions } from '../helpers';

/** Options of {@link createRateCard}. */
export interface RateCardOptions {
  key: string;
  unitCode: string;
  rate: number;
  minCharge?: number | null;
  /** null = all active cities (default). */
  citySlug?: string | null;
  source?: RateSource;
  label?: string;
  categorySlug?: string;
  serviceSlug?: string;
  active?: boolean;
  notes?: string | null;
}

export async function createRateCard(options: RateCardOptions) {
  const unit = await getUnit(options.unitCode);
  const city = options.citySlug ? await getCity(options.citySlug) : null;
  const category = options.categorySlug ? await getCategory(options.categorySlug) : null;
  const service = options.serviceSlug ? await prisma.service.findUniqueOrThrow({ where: { slug: options.serviceSlug } }) : null;
  return prisma.rateCard.create({
    data: {
      key: options.key,
      label: options.label ?? options.key.replace(/_/g, ' '),
      unitId: unit.id,
      rate: options.rate,
      minCharge: options.minCharge ?? null,
      cityId: city?.id ?? null,
      categoryId: category?.id ?? service?.categoryId ?? null,
      serviceId: service?.id ?? null,
      source: options.source ?? 'ADMIN',
      active: options.active ?? true,
      notes: options.notes ?? null,
    },
  });
}

/** The standard rate cards (same keys/values as the README demo table, but ADMIN-sourced). */
export async function seedStandardRateCards(): Promise<void> {
  const cards: RateCardOptions[] = [
    { key: 'paver_installation', unitCode: 'PER_SQ_FT', rate: 45, minCharge: 15_000, serviceSlug: 'paver-installation' },
    { key: 'tile_installation', unitCode: 'PER_SQ_FT', rate: 55, minCharge: 15_000, serviceSlug: 'tile-installation' },
    { key: 'ground_leveling', unitCode: 'PER_SQ_FT', rate: 12, minCharge: 10_000, serviceSlug: 'ground-leveling' },
    { key: 'grass_installation', unitCode: 'PER_SQ_FT', rate: 18, minCharge: 8_000, serviceSlug: 'lawn-grass-installation' },
    { key: 'soil_filling', unitCode: 'PER_CUBIC_FT', rate: 25, minCharge: 8_000, serviceSlug: 'soil-filling' },
    { key: 'plant_installation', unitCode: 'PER_PLANT', rate: 150, minCharge: 3_000, serviceSlug: 'plant-installation' },
    { key: 'drip_irrigation_installation', unitCode: 'PER_RUNNING_FT', rate: 35, minCharge: 10_000, serviceSlug: 'drip-irrigation-installation' },
    { key: 'sprinkler_installation', unitCode: 'PER_PIECE', rate: 2_500, serviceSlug: 'sprinkler-system-installation' },
    { key: 'light_installation', unitCode: 'PER_PIECE', rate: 1_200, serviceSlug: 'outdoor-lighting-installation' },
    { key: 'pergola_installation', unitCode: 'PER_SQ_FT', rate: 1_800, minCharge: 60_000, serviceSlug: 'pergola-construction', notes: 'Includes standard materials.' },
    { key: 'decorative_stone_installation', unitCode: 'PER_SQ_FT', rate: 40, minCharge: 5_000, serviceSlug: 'decorative-stone-installation' },
    { key: 'material_transport', unitCode: 'PER_TRUCKLOAD', rate: 6_500, serviceSlug: 'material-transport' },
    { key: 'labour_day', unitCode: 'PER_DAY', rate: 2_500 },
    { key: 'labour_day', unitCode: 'PER_DAY', rate: 2_800, citySlug: 'islamabad' },
  ];
  for (const card of cards) await createRateCard(card);
}

/** Options of {@link createEstimatorProduct}. */
export interface EstimatorProductOptions extends CreateProductOptions {
  specs?: Array<{ key: string; value: string }>;
  deliveryChargeType?: DeliveryChargeType;
  deliveryCharge?: number;
  leadTimeDays?: number;
}

/** createProduct + specs and delivery rules. */
export async function createEstimatorProduct(options: EstimatorProductOptions): Promise<Product> {
  const { specs, deliveryChargeType, deliveryCharge, leadTimeDays, ...base } = options;
  const product = await createProduct(base);
  return prisma.product.update({
    where: { id: product.id },
    data: {
      specs: specs ?? [],
      deliveryChargeType: deliveryChargeType ?? 'SUPPLIER_AREA_FEE',
      deliveryCharge: deliveryCharge ?? 0,
      leadTimeDays: leadTimeDays ?? 0,
    },
  });
}
