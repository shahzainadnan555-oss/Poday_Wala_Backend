/**
 * Indicative service prices - OWNER: CATALOG (single-vendor, docs/SINGLE_VENDOR_PLAN.md §3.4).
 *
 * Poday Wala's own team does every service, so a service shows an indicative "From Rs X per sq ft" price
 * taken from the admin-managed RateCards linked by `serviceId`:
 *   - when a city is given, an active card for that city wins;
 *   - otherwise (or when the city has none) the active all-cities card (cityId null);
 *   - otherwise null → the app shows "Price on quotation".
 * When several cards match at the same scope, the lowest rate is shown (it is a "from" price).
 * This is never a quotation: the final price is always in Poday Wala's quotation (ARCHITECTURE.md §2 rule 5).
 */
import { prisma } from '../../lib/db';
import type { ServicePriceDTO } from './dto';

interface CardRow {
  serviceId: string | null;
  cityId: string | null;
  rate: number;
  minCharge: number | null;
  unit: { label: string };
}

function better(current: CardRow | undefined, candidate: CardRow): boolean {
  return current === undefined || candidate.rate < current.rate;
}

/** Indicative price per service id (null when no active rate card applies). */
export async function servicePrices(serviceIds: readonly string[], cityId: string | null): Promise<Map<string, ServicePriceDTO | null>> {
  const result = new Map<string, ServicePriceDTO | null>();
  if (serviceIds.length === 0) return result;
  const unique = [...new Set(serviceIds)];
  const rows: CardRow[] = await prisma.rateCard.findMany({
    where: {
      active: true,
      serviceId: { in: unique },
      OR: [{ cityId: null }, ...(cityId ? [{ cityId }] : [])],
    },
    select: { serviceId: true, cityId: true, rate: true, minCharge: true, unit: { select: { label: true } } },
  });
  const cityCards = new Map<string, CardRow>();
  const allCityCards = new Map<string, CardRow>();
  for (const row of rows) {
    if (!row.serviceId) continue;
    const target = row.cityId ? cityCards : allCityCards;
    if (better(target.get(row.serviceId), row)) target.set(row.serviceId, row);
  }
  for (const serviceId of unique) {
    const city = cityCards.get(serviceId);
    const card = city ?? allCityCards.get(serviceId);
    result.set(
      serviceId,
      card ? { rate: card.rate, unitLabel: card.unit.label, minCharge: card.minCharge, cityScoped: city !== undefined, label: 'INDICATIVE' } : null,
    );
  }
  return result;
}
