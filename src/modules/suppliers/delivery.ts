/**
 * Supplier delivery coverage & fees - OWNER: COMMERCE.
 *
 * A supplier delivers to a location when it has a SupplierDeliveryArea row for the location's city and
 * either the exact area (areaId) or the whole city (areaId null). An exact-area row wins over the
 * whole-city row. Without an area (city-only location) only the whole-city row applies; if the city has
 * only area rows the coverage is SOME_AREAS (the customer must pick an address to see the fee).
 *
 * Product delivery charges (Product.deliveryChargeType):
 *   SUPPLIER_AREA_FEE → the matched area's deliveryFee, charged ONCE per supplier order when at least one
 *                       line uses it;
 *   FREE              → no charge for the line;
 *   FIXED_PER_LINE    → Product.deliveryCharge once for the line;
 *   PER_UNIT          → Product.deliveryCharge × quantity (rounded half-up).
 * Every line still needs coverage: a supplier never ships outside its delivery areas.
 */
import type { DeliveryChargeType } from '../../lib/db';
import { formatPKR } from '../../lib/money';
import { lineAmount } from './rules';

/** A SupplierDeliveryArea row with names. */
export interface DeliveryAreaRow {
  id: string;
  cityId: string;
  areaId: string | null;
  deliveryFee: number;
  minOrderAmount: number | null;
  etaDays: number;
  city?: { name: string } | null;
  area?: { name: string } | null;
}

/** Where the customer wants delivery. */
export interface DeliveryLocation {
  cityId: string;
  cityName: string;
  areaId: string | null;
  areaName: string | null;
}

/** Coverage of a location by a supplier. */
export type DeliveryCoverage = 'CITY' | 'AREA' | 'SOME_AREAS' | 'NONE';

/** Delivery quote for one supplier and one location. */
export interface DeliveryQuoteDTO {
  cityId: string;
  cityName: string;
  areaId: string | null;
  areaName: string | null;
  /** True when the supplier delivers to this exact location (fee and ETA known). */
  available: boolean;
  coverage: DeliveryCoverage;
  /** The supplier's area fee (applies to SUPPLIER_AREA_FEE products, once per order). */
  fee: number | null;
  etaDays: number | null;
  /** Minimum order value (items, PKR) the supplier requires for this location. */
  minOrderAmount: number | null;
  /** Covered areas of the city when coverage is SOME_AREAS. */
  areas: Array<{ areaId: string; areaName: string; fee: number; etaDays: number; minOrderAmount: number | null }>;
  /** Human-readable summary, safe to show. */
  message: string;
}

/** Picks the delivery area row for a location (exact area first, then whole city). */
export function matchDeliveryArea<T extends DeliveryAreaRow>(rows: readonly T[], location: Pick<DeliveryLocation, 'cityId' | 'areaId'>): T | null {
  if (location.areaId) {
    const exact = rows.find((row) => row.cityId === location.cityId && row.areaId === location.areaId);
    if (exact) return exact;
  }
  return rows.find((row) => row.cityId === location.cityId && row.areaId === null) ?? null;
}

function days(n: number): string {
  if (n <= 0) return 'same day';
  return n === 1 ? 'about 1 day' : `about ${n} days`;
}

function placeName(location: DeliveryLocation): string {
  return location.areaName ? `${location.areaName}, ${location.cityName}` : location.cityName;
}

/** Builds the delivery quote of a supplier for a location. */
export function quoteDelivery(supplierName: string, rows: readonly DeliveryAreaRow[], location: DeliveryLocation): DeliveryQuoteDTO {
  const base = {
    cityId: location.cityId,
    cityName: location.cityName,
    areaId: location.areaId,
    areaName: location.areaName,
  };
  const match = matchDeliveryArea(rows, location);
  if (match) {
    const feeText = match.deliveryFee === 0 ? 'Free shipping' : `${formatPKR(match.deliveryFee)} shipping`;
    return {
      ...base,
      available: true,
      coverage: match.areaId ? 'AREA' : 'CITY',
      fee: match.deliveryFee,
      etaDays: match.etaDays,
      minOrderAmount: match.minOrderAmount,
      areas: [],
      message: `${feeText} to ${placeName(location)} · ${days(match.etaDays)}`,
    };
  }
  const cityAreas = rows
    .filter((row) => row.cityId === location.cityId && row.areaId !== null)
    .map((row) => ({
      areaId: row.areaId as string,
      areaName: row.area?.name ?? 'Area',
      fee: row.deliveryFee,
      etaDays: row.etaDays,
      minOrderAmount: row.minOrderAmount,
    }))
    .sort((a, b) => a.areaName.localeCompare(b.areaName));
  if (cityAreas.length > 0) {
    return {
      ...base,
      available: false,
      coverage: 'SOME_AREAS',
      fee: null,
      etaDays: null,
      minOrderAmount: null,
      areas: cityAreas,
      message: location.areaName
        ? `${supplierName} does not deliver to ${location.areaName}. It delivers to selected areas of ${location.cityName}.`
        : `${supplierName} delivers to selected areas of ${location.cityName}. Choose your address to check.`,
    };
  }
  return {
    ...base,
    available: false,
    coverage: 'NONE',
    fee: null,
    etaDays: null,
    minOrderAmount: null,
    areas: [],
    message: `${supplierName} does not deliver to ${location.cityName}.`,
  };
}

/** Per-line delivery charge (0 for SUPPLIER_AREA_FEE and FREE lines; those are handled per order). */
export function lineDeliveryCharge(type: DeliveryChargeType, deliveryCharge: number, quantity: number): number {
  switch (type) {
    case 'FIXED_PER_LINE':
      return deliveryCharge;
    case 'PER_UNIT':
      return lineAmount(deliveryCharge, quantity);
    default:
      return 0;
  }
}

/** Customer-facing label of a product's delivery charge rule. */
export function deliveryChargeLabel(type: DeliveryChargeType, deliveryCharge: number, unitShortLabel: string): string {
  switch (type) {
    case 'FREE':
      return 'Free shipping';
    case 'FIXED_PER_LINE':
      return `${formatPKR(deliveryCharge)} shipping per order line`;
    case 'PER_UNIT':
      return `${formatPKR(deliveryCharge)} shipping per ${unitShortLabel}`;
    default:
      return 'Flat shipping for your area';
  }
}
