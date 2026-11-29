import { beforeEach, describe, expect, it } from 'vitest';

import { prisma } from '../../src/lib/db';
import { loadMeDTO, meUserInclude, toMeDTO } from '../../src/modules/users/dto';
import { createProfessional, createUser, resetDb } from '../helpers';

const ME_DTO_KEYS = [
  'id',
  'name',
  'email',
  'emailVerified',
  'phone',
  'phoneVerified',
  'roles',
  'activeRole',
  'adminPermissions',
  'avatarUrl',
  'cityId',
  'hasPassword',
  'linkedProviders',
  'professionalProfileId',
  'supplierProfileId',
  'onboarding',
  'createdAt',
].sort();

describe('toMeDTO', () => {
  beforeEach(async () => {
    await resetDb();
  });

  it('produces exactly the MeDTO contract fields', async () => {
    const user = await createUser({ phoneVerified: true, password: 'Secret123' });
    const dto = await loadMeDTO(user.id);
    expect(Object.keys(dto).sort()).toEqual(ME_DTO_KEYS);
    expect(Object.keys(dto.onboarding).sort()).toEqual(['needsPhoneVerification', 'needsProfile', 'needsRoleSetup']);
    expect(dto).toMatchObject({
      id: user.id,
      email: user.email,
      emailVerified: true,
      phone: user.phone,
      phoneVerified: true,
      roles: ['CUSTOMER'],
      activeRole: 'CUSTOMER',
      hasPassword: true,
      linkedProviders: ['PHONE', 'EMAIL'],
      avatarUrl: null,
      onboarding: { needsProfile: false, needsPhoneVerification: false, needsRoleSetup: false },
    });
    expect(dto.createdAt).toBe(user.createdAt.toISOString());
    expect(JSON.stringify(dto)).not.toContain('argon2');
  });

  it('reports onboarding needs', async () => {
    const user = await createUser({ name: null, citySlug: null, roles: ['CUSTOMER', 'PROFESSIONAL'] });
    const dto = await loadMeDTO(user.id);
    // Single-vendor: there is no professional / supplier role setup any more.
    expect(dto.onboarding).toEqual({ needsProfile: true, needsPhoneVerification: true, needsRoleSetup: false });
    expect(dto.hasPassword).toBe(false);
  });

  it('links professional profiles and clears needsRoleSetup', async () => {
    const { user, profile } = await createProfessional();
    const dto = await loadMeDTO(user.id);
    expect(dto.professionalProfileId).toBe(profile.id);
    expect(dto.activeRole).toBe('PROFESSIONAL');
    expect(dto.onboarding.needsRoleSetup).toBe(false);
  });

  it('treats an invalidated password as no password', async () => {
    const user = await createUser({ password: 'Secret123' });
    await prisma.user.update({ where: { id: user.id }, data: { passwordInvalidatedAt: new Date() } });
    const row = await prisma.user.findUniqueOrThrow({ where: { id: user.id }, include: meUserInclude });
    expect(toMeDTO(row).hasPassword).toBe(false);
  });
});
