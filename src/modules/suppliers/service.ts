/**
 * Store library - house store lookups and the delivery fee table (docs/SINGLE_VENDOR_PLAN.md §1.2 / §2.1).
 *
 * The supplier self-service API is gone; staff edit the house store's delivery areas through
 * GET/PUT /api/v1/admin/store/delivery-areas (src/modules/admin/store.ts), which call these functions with
 * getHouse().storeId and the staff user as actor.
 */
import type { FastifyRequest } from 'fastify';

import { audit } from '../../lib/audit';
import { prisma } from '../../lib/db';
import { badRequest } from '../../lib/errors';
import { toDeliveryAreaDTO, type DeliveryAreaDTO } from './dto';
import type { DeliveryAreasInput } from './schemas';

// ---------------------------------------------------------------------------------------------------
// Delivery areas
// ---------------------------------------------------------------------------------------------------

const deliveryAreaInclude = { city: { select: { name: true } }, area: { select: { name: true } } } as const;

/** The store's delivery areas (city name order; the whole-city row first). */
export async function listDeliveryAreas(supplierId: string): Promise<DeliveryAreaDTO[]> {
  const rows = await prisma.supplierDeliveryArea.findMany({
    where: { supplierId },
    include: deliveryAreaInclude,
    orderBy: [{ city: { sortOrder: 'asc' } }, { cityId: 'asc' }, { createdAt: 'asc' }],
  });
  return rows
    .map(toDeliveryAreaDTO)
    .sort((a, b) => a.cityName.localeCompare(b.cityName) || (a.areaName === null ? -1 : b.areaName === null ? 1 : a.areaName.localeCompare(b.areaName)));
}

/**
 * Replaces the store's delivery areas; cities must be ACTIVE, areas must belong to their city. `options.auditAction`
 * names the audit row (default 'supplier.delivery_areas.replace').
 */
export async function replaceDeliveryAreas(
  supplierId: string,
  userId: string,
  input: DeliveryAreasInput,
  req: FastifyRequest,
  options: { auditAction?: string } = {},
): Promise<DeliveryAreaDTO[]> {
  const cityIds = [...new Set(input.areas.map((area) => area.cityId))];
  const areaIds = [...new Set(input.areas.map((area) => area.areaId).filter((id): id is string => Boolean(id)))];
  const [cities, areas] = await Promise.all([
    prisma.city.findMany({ where: { id: { in: cityIds } }, select: { id: true, name: true, status: true } }),
    prisma.area.findMany({ where: { id: { in: areaIds } }, select: { id: true, cityId: true, active: true } }),
  ]);
  const cityById = new Map(cities.map((city) => [city.id, city]));
  const areaById = new Map(areas.map((area) => [area.id, area]));
  const fields: Record<string, string> = {};
  const seen = new Set<string>();
  input.areas.forEach((row, index) => {
    const city = cityById.get(row.cityId);
    if (!city) fields[`areas.${index}.cityId`] = 'Choose a city from the list.';
    else if (city.status !== 'ACTIVE') fields[`areas.${index}.cityId`] = `Poday Wala does not operate in ${city.name} yet. Choose an active city.`;
    if (row.areaId) {
      const area = areaById.get(row.areaId);
      if (!area || area.cityId !== row.cityId || !area.active) fields[`areas.${index}.areaId`] = 'Choose an area of the selected city.';
    }
    const key = `${row.cityId}:${row.areaId ?? '*'}`;
    if (seen.has(key)) fields[`areas.${index}`] = 'This city/area is listed twice.';
    seen.add(key);
  });
  const firstProblem = Object.values(fields)[0];
  if (firstProblem) throw badRequest(firstProblem, { fields });

  await prisma.$transaction(async (tx) => {
    const before = await tx.supplierDeliveryArea.findMany({ where: { supplierId }, select: { cityId: true, areaId: true, deliveryFee: true, minOrderAmount: true, etaDays: true } });
    await tx.supplierDeliveryArea.deleteMany({ where: { supplierId } });
    if (input.areas.length > 0) {
      await tx.supplierDeliveryArea.createMany({
        data: input.areas.map((row) => ({
          supplierId,
          cityId: row.cityId,
          areaId: row.areaId ?? null,
          deliveryFee: row.deliveryFee,
          minOrderAmount: row.minOrderAmount ?? null,
          etaDays: row.etaDays,
        })),
      });
    }
    await audit({ actorUserId: userId, action: options.auditAction ?? 'supplier.delivery_areas.replace', entityType: 'SupplierProfile', entityId: supplierId, before, after: input.areas, req }, tx);
  });
  return listDeliveryAreas(supplierId);
}
