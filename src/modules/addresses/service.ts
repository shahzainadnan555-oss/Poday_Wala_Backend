/**
 * Saved addresses - OWNER: ENGAGEMENT (prefix /api/v1/me/addresses).
 *
 * Rules:
 *   - Pakistani addresses only: the city must exist in our City table and be ACTIVE or COMING_SOON
 *     (INACTIVE cities are not offered); the area (optional) must be an active area of that city.
 *   - Contact phone: Pakistani mobile number, stored in E.164.
 *   - At most {@link MAX_ADDRESSES_PER_USER} addresses; exactly one default while any exist (the first
 *     address becomes the default; deleting the default promotes the most recently updated one).
 *   - Every change runs in a transaction under a per-user advisory lock, so concurrent requests cannot
 *     create two defaults or exceed the limit.
 *   - Deleting an address keeps orders and projects intact (they keep a snapshot / SetNull).
 */
import { prisma, type Db, type Prisma, type Tx } from '../../lib/db';
import { badRequest, conflict, notFound } from '../../lib/errors';
import { paginated, type Paginated } from '../../lib/http';
import { addressInclude, toAddressDTO, type AddressDTO } from './dto';
import type { CreateAddressInput, UpdateAddressInput } from './schemas';

export const MAX_ADDRESSES_PER_USER = 20;

const TX_OPTIONS = { timeout: 15_000, maxWait: 10_000 } as const;

async function lockUserAddresses(tx: Tx, userId: string): Promise<void> {
  await tx.$queryRaw`SELECT 1 AS "locked" FROM pg_advisory_xact_lock(hashtextextended(${`addresses:${userId}`}, 0))`;
}

/** Validates the city (exists, not INACTIVE) and that the area belongs to it. */
async function assertLocation(tx: Tx, cityId: string, areaId: string | null | undefined): Promise<void> {
  const city = await tx.city.findUnique({ where: { id: cityId }, select: { status: true } });
  if (!city || city.status === 'INACTIVE') {
    throw badRequest('Choose a city in Pakistan from the list.', { fields: { cityId: 'Choose a city from the list.' } });
  }
  if (areaId) {
    const area = await tx.area.findUnique({ where: { id: areaId }, select: { cityId: true, active: true } });
    if (!area || !area.active) throw badRequest('Choose an area from the list.', { fields: { areaId: 'Choose an area from the list.' } });
    if (area.cityId !== cityId) {
      throw badRequest('This area is not in the selected city.', { fields: { areaId: 'This area is not in the selected city.' } });
    }
  }
}

async function loadOwned(tx: Tx, userId: string, addressId: string) {
  const address = await tx.address.findFirst({ where: { id: addressId, userId } });
  if (!address) throw notFound('This address no longer exists.');
  return address;
}

async function loadDTO(db: Db, addressId: string): Promise<AddressDTO> {
  return toAddressDTO(await db.address.findUniqueOrThrow({ where: { id: addressId }, include: addressInclude }));
}

/** The user's addresses: default first, then most recently updated. */
export async function listAddresses(userId: string, query: { page: number; pageSize: number }): Promise<Paginated<AddressDTO>> {
  const where: Prisma.AddressWhereInput = { userId };
  const [rows, total] = await Promise.all([
    prisma.address.findMany({
      where,
      include: addressInclude,
      orderBy: [{ isDefault: 'desc' }, { updatedAt: 'desc' }, { id: 'desc' }],
      skip: (query.page - 1) * query.pageSize,
      take: query.pageSize,
    }),
    prisma.address.count({ where }),
  ]);
  return paginated(rows.map(toAddressDTO), total, query);
}

/** One of the user's addresses (404 for anyone else's). */
export async function getAddress(userId: string, addressId: string): Promise<AddressDTO> {
  const row = await prisma.address.findFirst({ where: { id: addressId, userId }, include: addressInclude });
  if (!row) throw notFound('This address no longer exists.');
  return toAddressDTO(row);
}

export async function createAddress(userId: string, input: CreateAddressInput): Promise<AddressDTO> {
  return prisma.$transaction(async (tx) => {
    await lockUserAddresses(tx, userId);
    await assertLocation(tx, input.cityId, input.areaId);
    const count = await tx.address.count({ where: { userId } });
    if (count >= MAX_ADDRESSES_PER_USER) {
      throw conflict(`You can save up to ${MAX_ADDRESSES_PER_USER} addresses. Delete one you no longer use first.`);
    }
    const makeDefault = count === 0 || input.isDefault === true;
    if (makeDefault) await tx.address.updateMany({ where: { userId, isDefault: true }, data: { isDefault: false } });
    const created = await tx.address.create({
      data: {
        userId,
        label: input.label ?? null,
        contactName: input.contactName,
        contactPhone: input.contactPhone,
        line1: input.line1,
        line2: input.line2 ?? null,
        cityId: input.cityId,
        areaId: input.areaId ?? null,
        postalCode: input.postalCode ?? null,
        lat: input.lat ?? null,
        lng: input.lng ?? null,
        notes: input.notes ?? null,
        isDefault: makeDefault,
      },
      select: { id: true },
    });
    return loadDTO(tx, created.id);
  }, TX_OPTIONS);
}

export async function updateAddress(userId: string, addressId: string, input: UpdateAddressInput): Promise<AddressDTO> {
  return prisma.$transaction(async (tx) => {
    await lockUserAddresses(tx, userId);
    const current = await loadOwned(tx, userId, addressId);
    if (input.isDefault === false && current.isDefault) {
      throw badRequest('Choose another address as your default instead.', { fields: { isDefault: 'Set another address as default instead.' } });
    }
    const cityId = input.cityId ?? current.cityId;
    // A new city without a new area clears the old area (it belongs to the previous city).
    const areaId = input.areaId !== undefined ? input.areaId : input.cityId && input.cityId !== current.cityId ? null : current.areaId;
    if (input.cityId !== undefined || input.areaId !== undefined) await assertLocation(tx, cityId, areaId);

    const data: Prisma.AddressUncheckedUpdateInput = {
      ...(input.label !== undefined ? { label: input.label } : {}),
      ...(input.contactName !== undefined ? { contactName: input.contactName } : {}),
      ...(input.contactPhone !== undefined ? { contactPhone: input.contactPhone } : {}),
      ...(input.line1 !== undefined ? { line1: input.line1 } : {}),
      ...(input.line2 !== undefined ? { line2: input.line2 } : {}),
      ...(input.postalCode !== undefined ? { postalCode: input.postalCode } : {}),
      ...(input.lat !== undefined ? { lat: input.lat } : {}),
      ...(input.lng !== undefined ? { lng: input.lng } : {}),
      ...(input.notes !== undefined ? { notes: input.notes } : {}),
      cityId,
      areaId,
    };
    if (input.isDefault === true && !current.isDefault) {
      await tx.address.updateMany({ where: { userId, isDefault: true }, data: { isDefault: false } });
      data.isDefault = true;
    }
    await tx.address.update({ where: { id: addressId }, data });
    return loadDTO(tx, addressId);
  }, TX_OPTIONS);
}

/** Makes the address the user's only default. Idempotent. */
export async function setDefaultAddress(userId: string, addressId: string): Promise<AddressDTO> {
  return prisma.$transaction(async (tx) => {
    await lockUserAddresses(tx, userId);
    const current = await loadOwned(tx, userId, addressId);
    if (!current.isDefault) {
      await tx.address.updateMany({ where: { userId, isDefault: true }, data: { isDefault: false } });
      await tx.address.update({ where: { id: addressId }, data: { isDefault: true } });
    }
    return loadDTO(tx, addressId);
  }, TX_OPTIONS);
}

/** Deletes the address; when it was the default the most recently updated remaining one becomes default. */
export async function deleteAddress(userId: string, addressId: string): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await lockUserAddresses(tx, userId);
    const current = await loadOwned(tx, userId, addressId);
    await tx.address.delete({ where: { id: addressId } });
    if (current.isDefault) {
      const next = await tx.address.findFirst({ where: { userId }, orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }], select: { id: true } });
      if (next) await tx.address.update({ where: { id: next.id }, data: { isDefault: true } });
    }
  }, TX_OPTIONS);
}
