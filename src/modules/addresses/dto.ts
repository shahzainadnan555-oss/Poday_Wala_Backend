/**
 * Address DTO - OWNER: ENGAGEMENT. Used by checkout (COMMERCE), project requests (PROJECTS) and the
 * account screens. `serviceable` tells the app whether Poday Wala operates in the city (ACTIVE).
 */
import type { CityStatus, Prisma } from '../../lib/db';
import { formatPkMobileNational } from '../../lib/phone';

export interface AddressDTO {
  id: string;
  label: string | null;
  contactName: string;
  /** E.164, e.g. "+923001234567". */
  contactPhone: string;
  /** National format for display, e.g. "0300 1234567". */
  contactPhoneDisplay: string;
  line1: string;
  line2: string | null;
  cityId: string;
  areaId: string | null;
  city: { id: string; name: string; slug: string; status: CityStatus; province: { name: string; code: string } };
  area: { id: string; name: string; slug: string } | null;
  postalCode: string | null;
  lat: number | null;
  lng: number | null;
  notes: string | null;
  isDefault: boolean;
  /** True when Poday Wala operates in the city (orders and project requests can use this address). */
  serviceable: boolean;
  /** One-line address, e.g. "House 5, Street 12, F-7, Islamabad". */
  formatted: string;
  createdAt: string;
  updatedAt: string;
}

export const addressInclude = {
  city: { select: { id: true, name: true, slug: true, status: true, province: { select: { name: true, code: true } } } },
  area: { select: { id: true, name: true, slug: true } },
} satisfies Prisma.AddressInclude;

export type AddressRow = Prisma.AddressGetPayload<{ include: typeof addressInclude }>;

export function toAddressDTO(row: AddressRow): AddressDTO {
  return {
    id: row.id,
    label: row.label,
    contactName: row.contactName,
    contactPhone: row.contactPhone,
    contactPhoneDisplay: formatPkMobileNational(row.contactPhone),
    line1: row.line1,
    line2: row.line2,
    cityId: row.cityId,
    areaId: row.areaId,
    city: { id: row.city.id, name: row.city.name, slug: row.city.slug, status: row.city.status, province: { name: row.city.province.name, code: row.city.province.code } },
    area: row.area ? { id: row.area.id, name: row.area.name, slug: row.area.slug } : null,
    postalCode: row.postalCode,
    lat: row.lat,
    lng: row.lng,
    notes: row.notes,
    isDefault: row.isDefault,
    serviceable: row.city.status === 'ACTIVE',
    formatted: [row.line1, row.line2, row.area?.name, row.city.name].filter(Boolean).join(', '),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
