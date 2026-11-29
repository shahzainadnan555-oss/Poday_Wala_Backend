/**
 * Single-vendor data conversion (docs/SINGLE_VENDOR_PLAN.md §6.2) - OWNER: WS2.
 *
 *   npm run db:convert:single-vendor                                   dry run: prints the planned changes, writes nothing
 *   npm run db:convert:single-vendor -- --apply --i-know-import-is-idle   applies them (idempotent: a 2nd run reports 0)
 *
 * Refuses NODE_ENV=production unless --allow-production. Never run it while `npm run db:seed:plants` runs.
 * Every step runs in its own transaction and logs its counts; in a dry run each step's transaction is rolled
 * back after counting. Nothing is deleted: sample stores and professionals are archived / suspended, their open
 * work moves to the Poday Wala team, legacy roles are removed from users, and commission rules are switched off.
 * The house store, its products (the plant catalogue) and the house user are never touched.
 */
import { pathToFileURL } from 'node:url';

import { prisma, type Prisma, type Tx } from '../src/lib/db';
import { ensureHouse, invalidateHouseCache, type House } from '../src/lib/house';
import { SETTING_DEFINITIONS } from '../src/lib/settings';
import { inviteHouseTeam } from '../src/modules/projects/house-team';

const REASON = 'Marketplace closed (single-vendor)';
const OPEN_PROJECT = ['AWAITING_QUOTATIONS', 'QUOTATIONS_RECEIVED'] as const;
const ACTIVE_BOOKING = ['CONFIRMED', 'SCHEDULED', 'IN_PROGRESS', 'AWAITING_CUSTOMER_APPROVAL'] as const;

class DryRunRollback extends Error {
  constructor(readonly counts: Record<string, number>) {
    super('dry run');
  }
}

export interface ConversionOptions {
  apply: boolean;
  log?: (message: string) => void;
}

export interface ConversionReport {
  apply: boolean;
  steps: Record<string, Record<string, number>>;
  warnings: string[];
  totalChanges: number;
}

async function step(name: string, options: ConversionOptions, report: ConversionReport, run: (tx: Tx) => Promise<Record<string, number>>): Promise<void> {
  let counts: Record<string, number>;
  try {
    counts = await prisma.$transaction(
      async (tx) => {
        const result = await run(tx);
        if (!options.apply) throw new DryRunRollback(result);
        return result;
      },
      { timeout: 120_000, maxWait: 20_000 },
    );
  } catch (error) {
    if (!(error instanceof DryRunRollback)) throw error;
    counts = error.counts;
  } finally {
    invalidateHouseCache();
  }
  report.steps[name] = counts;
  const changed = Object.entries(counts).filter(([key]) => !key.startsWith('info.'));
  report.totalChanges += changed.reduce((sum, [, value]) => sum + value, 0);
  options.log?.(`${options.apply ? 'APPLIED' : 'PLANNED'} ${name}: ${JSON.stringify(counts)}`);
}

async function suspendUsers(tx: Tx, userIds: readonly string[], houseUserId: string): Promise<{ suspended: number; sessionsRevoked: number }> {
  const ids = userIds.filter((id) => id !== houseUserId);
  if (ids.length === 0) return { suspended: 0, sessionsRevoked: 0 };
  const now = new Date();
  const suspended = await tx.user.updateMany({ where: { id: { in: ids }, status: { not: 'SUSPENDED' }, NOT: { status: 'DELETED' } }, data: { status: 'SUSPENDED', suspendedReason: REASON } });
  const sessions = await tx.session.updateMany({ where: { userId: { in: ids }, revokedAt: null }, data: { revokedAt: now, revokeReason: 'SUSPENDED' } });
  return { suspended: suspended.count, sessionsRevoked: sessions.count };
}

/** Runs the conversion (dry run unless `apply`). */
export async function convertSingleVendor(options: ConversionOptions): Promise<ConversionReport> {
  const report: ConversionReport = { apply: options.apply, steps: {}, warnings: [], totalChanges: 0 };

  // 1. Preconditions
  const legacyPending = await prisma.payment.count({ where: { purpose: { in: ['SUBSCRIPTION', 'SPONSORED_LISTING'] }, status: { in: ['PENDING', 'PROCESSING'] } } });
  if (legacyPending > 0) throw new Error(`${legacyPending} SUBSCRIPTION / SPONSORED_LISTING payment(s) are still PENDING or PROCESSING - settle them first.`);

  // 2. House records (user, store, team profile).
  let house: House | null = null;
  await step('house', options, report, async (tx) => {
    const teamBefore = await tx.professionalProfile.count();
    const storeBefore = await tx.supplierProfile.count();
    house = await ensureHouse(tx);
    return { teamProfilesCreated: (await tx.professionalProfile.count()) - teamBefore, storesCreated: (await tx.supplierProfile.count()) - storeBefore };
  });
  // In a dry run the house may have been rolled back; resolve it for real reads (creating nothing when it exists).
  const existingStore = await prisma.supplierProfile.findUnique({ where: { slug: 'poday-wala-official' }, select: { id: true, userId: true } });
  const existingTeam = existingStore ? await prisma.professionalProfile.findUnique({ where: { userId: existingStore.userId }, select: { id: true } }) : null;
  if (options.apply || (existingStore && existingTeam)) {
    house = await ensureHouse(prisma);
  }
  const houseIds = house as House | null;
  const houseUserId = houseIds?.userId ?? existingStore?.userId ?? '';
  const houseStoreId = houseIds?.storeId ?? existingStore?.id ?? '';
  const houseTeamId = houseIds?.teamProfileId ?? existingTeam?.id ?? null;

  // 3. Sample stores (never the house store / house user).
  await step('sampleStores', options, report, async (tx) => {
    const stores = await tx.supplierProfile.findMany({ where: { isDemo: true, NOT: { id: houseStoreId } }, select: { id: true, userId: true } });
    const archived = await tx.product.updateMany({ where: { supplierId: { in: stores.map((s) => s.id) }, status: { not: 'ARCHIVED' } }, data: { status: 'ARCHIVED' } });
    const users = await suspendUsers(tx, stores.map((s) => s.userId), houseUserId);
    return { 'info.sampleStores': stores.length, productsArchived: archived.count, usersSuspended: users.suspended, sessionsRevoked: users.sessionsRevoked };
  });

  // 4. Sample professionals: close their open work and move projects / active bookings to the house team.
  await step('sampleProfessionals', options, report, async (tx) => {
    const pros = await tx.professionalProfile.findMany({ where: { isDemo: true, ...(houseTeamId ? { NOT: { id: houseTeamId } } : {}) }, select: { id: true, userId: true } });
    const proIds = pros.map((p) => p.id);
    const now = new Date();
    const invites = await tx.projectInvite.updateMany({ where: { professionalId: { in: proIds }, status: { in: ['INVITED', 'VIEWED'] } }, data: { status: 'EXPIRED', respondedAt: now } });
    const quotations = await tx.quotation.updateMany({ where: { professionalId: { in: proIds }, status: { in: ['SUBMITTED', 'REVISED'] } }, data: { status: 'WITHDRAWN', withdrawnAt: now } });

    // Open requests without an active quotation of the house team → AWAITING_QUOTATIONS + house invite.
    let projectsMoved = 0;
    let houseInvites = 0;
    if (houseTeamId) {
      const open = await tx.project.findMany({ where: { status: { in: [...OPEN_PROJECT] } }, select: { id: true, status: true } });
      for (const project of open) {
        const activeHouse = await tx.quotation.count({ where: { projectId: project.id, professionalId: houseTeamId, status: { in: ['SUBMITTED', 'REVISED'] } } });
        const houseInvite = await tx.projectInvite.findUnique({ where: { projectId_professionalId: { projectId: project.id, professionalId: houseTeamId } }, select: { status: true } });
        const needsRevert = project.status === 'QUOTATIONS_RECEIVED' && activeHouse === 0 && (await tx.quotation.count({ where: { projectId: project.id, status: { in: ['SUBMITTED', 'REVISED'] } } })) === 0;
        const needsInvite = !houseInvite || houseInvite.status === 'EXPIRED' || houseInvite.status === 'DECLINED';
        if (!needsRevert && !needsInvite) continue;
        if (needsInvite) {
          await inviteHouseTeam(tx, project.id, now);
          houseInvites += 1;
        }
        if (needsRevert) {
          await tx.project.update({ where: { id: project.id }, data: { status: 'AWAITING_QUOTATIONS', noMatches: false } });
        }
        await tx.projectStatusEvent.create({
          data: { projectId: project.id, fromStatus: project.status, toStatus: needsRevert ? 'AWAITING_QUOTATIONS' : project.status, actorUserId: null, note: 'Moved to the Poday Wala team. Our team will prepare your quotation.' },
        });
        projectsMoved += 1;
      }
    }

    // Active bookings → house team (the quotation stays historical with its original author).
    let bookingsMoved = 0;
    let conversationsMoved = 0;
    if (houseTeamId) {
      const bookings = await tx.booking.findMany({ where: { professionalId: { in: proIds }, status: { in: [...ACTIVE_BOOKING] } }, select: { id: true, projectId: true, customerId: true, professionalId: true, project: { select: { status: true } } } });
      for (const booking of bookings) {
        await tx.booking.update({ where: { id: booking.id }, data: { professionalId: houseTeamId } });
        const conversations = await tx.conversation.findMany({ where: { projectId: booking.projectId, customerId: booking.customerId, professionalId: booking.professionalId }, select: { id: true } });
        const houseConversation = await tx.conversation.findUnique({ where: { projectId_customerId_professionalId: { projectId: booking.projectId, customerId: booking.customerId, professionalId: houseTeamId } }, select: { id: true } });
        if (!houseConversation && conversations[0]) {
          await tx.conversation.update({ where: { id: conversations[0].id }, data: { professionalId: houseTeamId } });
          conversationsMoved += 1;
        }
        await tx.projectStatusEvent.create({ data: { projectId: booking.projectId, fromStatus: booking.project.status, toStatus: booking.project.status, actorUserId: null, note: 'Now handled by the Poday Wala team.' } });
        bookingsMoved += 1;
      }
    }
    const users = await suspendUsers(tx, pros.map((p) => p.userId), houseUserId);
    return {
      'info.sampleProfessionals': pros.length,
      invitesExpired: invites.count,
      quotationsWithdrawn: quotations.count,
      projectsMovedToHouse: projectsMoved,
      houseInvitesCreated: houseInvites,
      bookingsMovedToHouse: bookingsMoved,
      conversationsMovedToHouse: conversationsMoved,
      usersSuspended: users.suspended,
      sessionsRevoked: users.sessionsRevoked,
    };
  });

  // 5. Roles: no one but the house user keeps PROFESSIONAL / SUPPLIER.
  await step('roles', options, report, async (tx) => {
    const users = await tx.user.findMany({ where: { NOT: { id: houseUserId }, OR: [{ roles: { hasSome: ['PROFESSIONAL', 'SUPPLIER'] } }, { activeRole: { in: ['PROFESSIONAL', 'SUPPLIER'] } }] }, select: { id: true, roles: true, activeRole: true } });
    let rolesRemoved = 0;
    let activeRoleReset = 0;
    for (const user of users) {
      const roles = user.roles.filter((r) => r !== 'PROFESSIONAL' && r !== 'SUPPLIER');
      const nextRoles = roles.length ? roles : (['CUSTOMER'] as const);
      const data: Prisma.UserUpdateInput = {};
      if (nextRoles.length !== user.roles.length || roles.length === 0) {
        data.roles = { set: [...new Set([...nextRoles, ...(roles.includes('CUSTOMER') ? [] : ['CUSTOMER' as const])])] };
        rolesRemoved += 1;
      }
      if (user.activeRole === 'PROFESSIONAL' || user.activeRole === 'SUPPLIER') {
        data.activeRole = 'CUSTOMER';
        activeRoleReset += 1;
      }
      await tx.user.update({ where: { id: user.id }, data });
    }
    return { usersWithLegacyRolesRemoved: rolesRemoved, activeRoleReset };
  });

  // 6. Commission rules: off (the resolver returns the fixed house rate anyway).
  await step('commissionRules', options, report, async (tx) => ({ rulesDeactivated: (await tx.commissionRule.updateMany({ where: { active: true }, data: { active: false } })).count }));

  // 7. Rate cards: kept (service prices); warn about services without one.
  const unpriced = await prisma.service.findMany({ where: { active: true, rateCards: { none: { active: true } } }, select: { name: true }, orderBy: { name: 'asc' } });
  report.steps.rateCards = { 'info.servicesWithoutRateCard': unpriced.length };
  if (unpriced.length) report.warnings.push(`${unpriced.length} active service(s) have no active rate card (shown as "Price on quotation"): ${unpriced.map((s) => s.name).join(', ')}`);
  options.log?.(`INFO rateCards: ${unpriced.length} active services without a rate card`);

  // 8. Settings: business.* defaults if missing (never overwrite).
  await step('settings', options, report, async (tx) => {
    let created = 0;
    for (const [key, definition] of Object.entries(SETTING_DEFINITIONS)) {
      if (!key.startsWith('business.')) continue;
      const exists = await tx.appSetting.findUnique({ where: { key }, select: { id: true } });
      if (exists) continue;
      const def = definition as { default: unknown; description: string };
      await tx.appSetting.create({ data: { key, value: def.default as Prisma.InputJsonValue, description: def.description } });
      created += 1;
    }
    return { businessSettingsCreated: created };
  });

  return report;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const args = new Set(process.argv.slice(2));
  const apply = args.has('--apply');
  const log = (message: string) => console.log(message);
  if (process.env.NODE_ENV === 'production' && !args.has('--allow-production')) {
    console.error('Refusing to run with NODE_ENV=production (pass --allow-production).');
    process.exit(1);
  }
  if (apply && !args.has('--i-know-import-is-idle')) {
    console.error('Make sure the plant import (npm run db:seed:plants) is not running, then add --i-know-import-is-idle.');
    process.exit(1);
  }
  console.log(apply ? 'Single-vendor conversion: APPLY' : 'Single-vendor conversion: DRY RUN (nothing is written; pass --apply to write)');
  convertSingleVendor({ apply, log })
    .then(async (report) => {
      for (const warning of report.warnings) console.log(`WARNING ${warning}`);
      console.log(`Total ${apply ? 'changes applied' : 'planned changes'}: ${report.totalChanges}`);
      await prisma.$disconnect();
    })
    .catch(async (error: unknown) => {
      console.error(error);
      await prisma.$disconnect();
      process.exit(1);
    });
}
