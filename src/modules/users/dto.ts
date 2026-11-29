/**
 * MeDTO mapper - OWNER: AUTH (written by FOUNDATION; keep the MeDTO contract of ARCHITECTURE.md §3).
 *
 *   const user = await prisma.user.findUniqueOrThrow({ where: { id }, include: meUserInclude });
 *   return toMeDTO(user);
 *   // or: return loadMeDTO(userId);
 *
 * Never returns password hashes, tokens or other secrets.
 */
import { prisma, type AdminPermission, type AuthProvider, type Db, type Prisma, type Role } from '../../lib/db';
import { notFound } from '../../lib/errors';
import { mediaUrlOrNull } from '../media/service';

/** Prisma `include` needed by {@link toMeDTO}. */
export const meUserInclude = {
  identities: { select: { provider: true } },
  professionalProfile: { select: { id: true } },
  supplierProfile: { select: { id: true } },
  avatarMedia: { select: { storageKey: true, visibility: true } },
} satisfies Prisma.UserInclude;

/** A user loaded with {@link meUserInclude}. */
export type MeUser = Prisma.UserGetPayload<{ include: typeof meUserInclude }>;

/** GET /api/v1/me and AuthResult.user (ARCHITECTURE.md §3). */
export interface MeDTO {
  id: string;
  name: string | null;
  email: string | null;
  emailVerified: boolean;
  /** E.164, e.g. "+923001234567" */
  phone: string | null;
  phoneVerified: boolean;
  roles: Role[];
  activeRole: Role;
  adminPermissions: AdminPermission[];
  avatarUrl: string | null;
  cityId: string | null;
  hasPassword: boolean;
  linkedProviders: AuthProvider[];
  professionalProfileId: string | null;
  supplierProfileId: string | null;
  onboarding: {
    /** Name or city missing. */
    needsProfile: boolean;
    /** No verified mobile number yet (required for protected marketplace actions). */
    needsPhoneVerification: boolean;
    /** Single-vendor: always false (there is no professional / supplier role setup). */
    needsRoleSetup: boolean;
  };
  /** ISO-8601 UTC */
  createdAt: string;
}

/** Display order of `linkedProviders` (APPLE added by the AUTH slice for Sign in with Apple). */
const PROVIDER_ORDER: readonly AuthProvider[] = ['PHONE', 'EMAIL', 'GOOGLE', 'APPLE'];

/** Maps a user (loaded with {@link meUserInclude}) to MeDTO. */
export function toMeDTO(user: MeUser): MeDTO {
  const roles = user.roles.length > 0 ? user.roles : (['CUSTOMER'] as Role[]);
  const activeRole = roles.includes(user.activeRole) ? user.activeRole : (roles[0] ?? 'CUSTOMER');
  const providers = new Set(user.identities.map((identity) => identity.provider));
  const professionalProfileId = user.professionalProfile?.id ?? null;
  const supplierProfileId = user.supplierProfile?.id ?? null;

  return {
    id: user.id,
    name: user.name,
    email: user.email,
    emailVerified: user.emailVerifiedAt !== null,
    phone: user.phone,
    phoneVerified: user.phoneVerifiedAt !== null,
    roles,
    activeRole,
    adminPermissions: user.adminPermissions,
    avatarUrl: mediaUrlOrNull(user.avatarMedia),
    cityId: user.cityId,
    hasPassword: user.passwordHash !== null && user.passwordInvalidatedAt === null,
    linkedProviders: PROVIDER_ORDER.filter((provider) => providers.has(provider)),
    professionalProfileId,
    supplierProfileId,
    onboarding: {
      needsProfile: !user.name?.trim() || !user.cityId,
      needsPhoneVerification: user.phoneVerifiedAt === null,
      needsRoleSetup: false,
    },
    createdAt: user.createdAt.toISOString(),
  };
}

/** Loads a user and returns their MeDTO (404 when the user does not exist). */
export async function loadMeDTO(userId: string, db: Db = prisma): Promise<MeDTO> {
  const user = await db.user.findUnique({ where: { id: userId }, include: meUserInclude });
  if (!user) throw notFound('Account not found.');
  return toMeDTO(user);
}

// ---------------------------------------------------------------------------------------------------
// Sessions & identities (GET /api/v1/me/sessions, GET /api/v1/me/identities) - AUTH
// ---------------------------------------------------------------------------------------------------

/** One signed-in device (a session family; `id` is its current session row). */
export interface SessionDTO {
  id: string;
  /** True for the device making this request. */
  current: boolean;
  /** From the X-Device-Name header, e.g. "Ali's Pixel 8" (null when the app did not send it). */
  deviceName: string | null;
  /** From the X-Client-Platform header: "ios" | "android" | "web" | … */
  platform: string | null;
  userAgent: string | null;
  ip: string | null;
  /** ISO-8601 UTC - first sign-in on this device. */
  signedInAt: string;
  /** ISO-8601 UTC */
  lastUsedAt: string;
  /** ISO-8601 UTC - the device must sign in again after this. */
  expiresAt: string;
}

/** Session row fields needed by {@link toSessionDTO}. */
export interface SessionRow {
  id: string;
  familyId: string;
  deviceName: string | null;
  platform: string | null;
  userAgent: string | null;
  ip: string | null;
  createdAt: Date;
  lastUsedAt: Date;
  expiresAt: Date;
}

/** Maps a session row (+ its family's first sign-in time). */
export function toSessionDTO(row: SessionRow, options: { currentFamilyId: string | null; signedInAt?: Date | null }): SessionDTO {
  return {
    id: row.id,
    current: options.currentFamilyId !== null && row.familyId === options.currentFamilyId,
    deviceName: row.deviceName,
    platform: row.platform,
    userAgent: row.userAgent,
    ip: row.ip,
    signedInAt: (options.signedInAt ?? row.createdAt).toISOString(),
    lastUsedAt: row.lastUsedAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
  };
}

/** A linked sign-in method. */
export interface IdentityDTO {
  provider: AuthProvider;
  /** What to show, e.g. "0300 1234567", "ali@example.com", "Google · ali@gmail.com", "Apple · Hidden email". */
  label: string;
  /** Email of the identity (EMAIL / GOOGLE / APPLE; may be an Apple private-relay address). */
  email: string | null;
  /** E.164 phone (PHONE only). */
  phone: string | null;
  /** GOOGLE / APPLE: the name on that account as shared by the provider (null when unknown). */
  displayName: string | null;
  verified: boolean;
  /** ISO-8601 UTC */
  linkedAt: string;
  /** ISO-8601 UTC or null */
  lastUsedAt: string | null;
  /** False when removing it would leave no verified sign-in method (or the role needs it). */
  canUnlink: boolean;
  /** Why it cannot be removed (user-facing), when canUnlink is false. */
  unlinkBlockedReason: string | null;
}
