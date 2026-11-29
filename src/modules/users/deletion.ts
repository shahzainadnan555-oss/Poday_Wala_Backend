/**
 * Account deletion (DELETE /api/v1/me) - OWNER: AUTH.
 *
 * Blocked (409 ACCOUNT_DELETION_BLOCKED, with the reasons) while the person has unfinished business:
 * bookings / orders / project requests in progress, open quotations, payments or refunds in flight,
 * earnings not yet paid out, open complaints, or an admin role.
 *
 * Otherwise the account is soft-deleted and anonymised in one transaction:
 *   user → name "Deleted user", email/phone/password/avatar/city cleared, status DELETED, deletedAt;
 *   sign-in identities, sessions, OTP/email codes and idempotency records removed; push tokens disabled;
 *   professional/supplier profiles anonymised and hidden (not accepting work, products ARCHIVED,
 *   sponsored listings cancelled, payout bank details cleared).
 * Afterwards (best effort, retried by the auth.cleanup job): push tokens, addresses, notifications,
 * notification preferences, saved estimates and cart are deleted and unused profile photos removed.
 * Financial and marketplace records (payments, invoices, orders, bookings, reviews, ledger, settlements)
 * are retained; they now point at the anonymised user.
 */
import type { FastifyRequest } from 'fastify';

import { audit } from '../../lib/audit';
import { prisma, Prisma } from '../../lib/db';
import { conflict } from '../../lib/errors';
import { assertNotHouseUser } from '../../lib/house';
import { logger } from '../../lib/logger';
import { deleteMedia } from '../media/service';
import { lockRowForUpdate } from '../auth/db-locks';
import { notifySecurityEvent, securityContext } from '../auth/security';

/** Booking statuses that mean work or money is still moving. */
const ACTIVE_BOOKING = ['AWAITING_PAYMENT', 'CONFIRMED', 'SCHEDULED', 'IN_PROGRESS', 'AWAITING_CUSTOMER_APPROVAL', 'DISPUTED', 'REFUND_PENDING'] as const;
/** Order statuses before the order is finished. */
const ACTIVE_ORDER = ['AWAITING_PAYMENT', 'PAID', 'CONFIRMED', 'PROCESSING', 'OUT_FOR_DELIVERY', 'REFUND_PENDING'] as const;
/** Project statuses of a live request / job. */
const OPEN_PROJECT = [
  'SUBMITTED',
  'AWAITING_QUOTATIONS',
  'QUOTATIONS_RECEIVED',
  'PROFESSIONAL_SELECTED',
  'AWAITING_PAYMENT',
  'PAID',
  'SCHEDULED',
  'IN_PROGRESS',
  'AWAITING_CUSTOMER_APPROVAL',
  'DISPUTED',
  'REFUND_PENDING',
] as const;

/** One reason the account cannot be deleted yet. */
export interface DeletionBlocker {
  code: string;
  count: number;
  message: string;
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/** Lists everything that prevents deleting the account right now (empty = deletable). */
export async function findDeletionBlockers(userId: string): Promise<DeletionBlocker[]> {
  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { roles: true } });
  const [
    customerBookings,
    proBookings,
    customerOrders,
    supplierOrders,
    openProjects,
    openQuotations,
    paymentsInFlight,
    refundsInFlight,
    unpaidCommissions,
    openSettlements,
    openComplaints,
  ] = await Promise.all([
    prisma.booking.count({ where: { customerId: userId, status: { in: [...ACTIVE_BOOKING] } } }),
    prisma.booking.count({ where: { professional: { userId }, status: { in: [...ACTIVE_BOOKING] } } }),
    prisma.order.count({ where: { customerId: userId, status: { in: [...ACTIVE_ORDER] } } }),
    prisma.order.count({ where: { supplier: { userId }, status: { in: [...ACTIVE_ORDER] } } }),
    prisma.project.count({ where: { customerId: userId, status: { in: [...OPEN_PROJECT] } } }),
    prisma.quotation.count({ where: { professional: { userId }, status: { in: ['SUBMITTED', 'REVISED'] }, project: { status: { in: [...OPEN_PROJECT] } } } }),
    prisma.payment.count({ where: { payerUserId: userId, status: { in: ['PENDING', 'PROCESSING'] } } }),
    prisma.refund.count({ where: { payment: { payerUserId: userId }, status: { in: ['REQUESTED', 'APPROVED', 'PROCESSING'] } } }),
    prisma.commissionRecord.count({
      where: { partyUserId: userId, status: { in: ['PENDING', 'EARNED'] }, OR: [{ settlementId: null }, { settlement: { status: { not: 'PAID' } } }] },
    }),
    prisma.settlement.count({ where: { partyUserId: userId, status: { in: ['DRAFT', 'APPROVED', 'ON_HOLD'] } } }),
    prisma.complaint.count({ where: { OR: [{ raisedByUserId: userId }, { againstUserId: userId }], status: { in: ['OPEN', 'IN_REVIEW', 'AWAITING_USER'] } } }),
  ]);

  const blockers: DeletionBlocker[] = [];
  if (user.roles.includes('ADMIN')) {
    blockers.push({ code: 'ADMIN_ACCOUNT', count: 1, message: 'Admin accounts cannot be deleted from the app. Ask another super admin to remove your admin access first.' });
  }
  const bookings = customerBookings + proBookings;
  if (bookings > 0) blockers.push({ code: 'ACTIVE_BOOKINGS', count: bookings, message: `You have ${plural(bookings, 'booking', 'bookings')} in progress. Finish or cancel them first.` });
  const orders = customerOrders + supplierOrders;
  if (orders > 0) blockers.push({ code: 'ACTIVE_ORDERS', count: orders, message: `You have ${plural(orders, 'order', 'orders')} in progress. Wait until they are delivered or cancelled.` });
  if (openProjects > 0) {
    blockers.push({ code: 'OPEN_PROJECTS', count: openProjects, message: `You have ${plural(openProjects, 'open project request', 'open project requests')}. Cancel or complete them first.` });
  }
  if (openQuotations > 0) {
    blockers.push({ code: 'OPEN_QUOTATIONS', count: openQuotations, message: `You have ${plural(openQuotations, 'open quotation', 'open quotations')}. Withdraw them first.` });
  }
  if (paymentsInFlight > 0) {
    blockers.push({ code: 'PAYMENTS_IN_PROGRESS', count: paymentsInFlight, message: 'A payment is still being processed. Please try again once it has finished.' });
  }
  if (refundsInFlight > 0) {
    blockers.push({ code: 'REFUNDS_IN_PROGRESS', count: refundsInFlight, message: 'A refund to you is still being processed. Please wait until you have received it.' });
  }
  const payouts = unpaidCommissions + openSettlements;
  if (payouts > 0) {
    blockers.push({ code: 'PAYOUTS_PENDING', count: payouts, message: 'You have earnings that have not been paid out yet. Contact Poday Wala support to settle them before deleting your account.' });
  }
  if (openComplaints > 0) {
    blockers.push({ code: 'OPEN_COMPLAINTS', count: openComplaints, message: `You have ${plural(openComplaints, 'open complaint or dispute', 'open complaints or disputes')}. Wait until they are resolved.` });
  }
  return blockers;
}

/** Removes leftovers of a deleted account (idempotent; failures are logged, never thrown). */
export async function purgeDeletedUserData(userId: string, mediaIds: readonly string[] = []): Promise<void> {
  const steps: Array<[string, () => Promise<unknown>]> = [
    ['pushTokens', () => prisma.pushToken.deleteMany({ where: { userId } })],
    ['addresses', () => prisma.address.deleteMany({ where: { userId } })],
    ['notificationPreferences', () => prisma.notificationPreference.deleteMany({ where: { userId } })],
    ['notifications', () => prisma.notification.deleteMany({ where: { userId } })],
    ['savedEstimates', () => prisma.savedEstimate.deleteMany({ where: { userId } })],
    ['cart', () => prisma.cart.deleteMany({ where: { userId } })],
  ];
  for (const [name, run] of steps) {
    try {
      await run();
    } catch (error) {
      logger.error({ err: error, userId, step: name }, 'Account deletion clean-up step failed (will be retried by auth.cleanup)');
    }
  }
  for (const mediaId of mediaIds) {
    try {
      const media = await prisma.mediaAsset.findUnique({ where: { id: mediaId } });
      if (media) await deleteMedia(media);
    } catch (error) {
      logger.info({ err: error, mediaId }, 'Profile photo of a deleted account kept (still referenced)');
    }
  }
}

/** DELETE /me { confirm: "DELETE", reason? } - soft delete + anonymise (or 409 with the blockers). */
export async function deleteAccount(req: FastifyRequest, userId: string, reason: string | undefined): Promise<void> {
  const context = securityContext(req);
  // SINGLE-VENDOR: the house user (store + team owner) can never be deleted (409 HOUSE_ACCOUNT).
  await assertNotHouseUser(userId);
  const blockers = await findDeletionBlockers(userId);
  if (blockers.length > 0) {
    throw conflict(blockers[0]?.message ?? "Your account can't be deleted yet.", { reason: 'ACCOUNT_DELETION_BLOCKED', blockers });
  }

  const outcome = await prisma.$transaction(async (tx) => {
    await lockRowForUpdate(tx, 'User', userId);
    const user = await tx.user.findUniqueOrThrow({
      where: { id: userId },
      select: {
        status: true,
        name: true,
        email: true,
        emailVerifiedAt: true,
        phone: true,
        roles: true,
        avatarMediaId: true,
        professionalProfile: { select: { id: true, avatarMediaId: true, coverMediaId: true } },
        supplierProfile: { select: { id: true, logoMediaId: true, bannerMediaId: true } },
      },
    });
    if (user.status === 'DELETED') return null;
    const now = new Date();

    await tx.user.update({
      where: { id: userId },
      data: {
        name: 'Deleted user',
        email: null,
        emailVerifiedAt: null,
        phone: null,
        phoneVerifiedAt: null,
        passwordHash: null,
        passwordInvalidatedAt: now,
        avatarMediaId: null,
        cityId: null,
        adminPermissions: [],
        activeRole: 'CUSTOMER',
        suspendedReason: null,
        lastLoginAt: null,
        status: 'DELETED',
        deletedAt: now,
      },
    });
    await tx.authIdentity.deleteMany({ where: { userId } });
    await tx.session.deleteMany({ where: { userId } });
    await tx.otpRequest.deleteMany({ where: { OR: [{ userId }, ...(user.phone ? [{ phone: user.phone }] : [])] } });
    await tx.emailToken.deleteMany({ where: { OR: [{ userId }, ...(user.email ? [{ email: user.email }] : [])] } });
    await tx.idempotencyRecord.deleteMany({ where: { userId } });
    await tx.pushToken.updateMany({ where: { userId }, data: { active: false } });

    if (user.professionalProfile) {
      await tx.professionalProfile.update({
        where: { id: user.professionalProfile.id },
        data: {
          displayName: 'Deleted professional',
          businessName: null,
          bio: null,
          pricingNotes: null,
          availability: Prisma.DbNull,
          acceptingWork: false,
          featuredUntil: null,
          payoutAccountTitle: null,
          payoutBankName: null,
          payoutIban: null,
          avatarMediaId: null,
          coverMediaId: null,
        },
      });
    }
    if (user.supplierProfile) {
      await tx.supplierProfile.update({
        where: { id: user.supplierProfile.id },
        data: {
          businessName: 'Deleted store',
          description: null,
          addressLine: null,
          businessPhone: null,
          featuredUntil: null,
          payoutAccountTitle: null,
          payoutBankName: null,
          payoutIban: null,
          logoMediaId: null,
          bannerMediaId: null,
        },
      });
      await tx.product.updateMany({ where: { supplierId: user.supplierProfile.id, status: { not: 'ARCHIVED' } }, data: { status: 'ARCHIVED', isFeatured: false } });
    }
    await tx.sponsoredListing.updateMany({ where: { ownerUserId: userId, status: { in: ['PENDING_PAYMENT', 'ACTIVE'] } }, data: { status: 'CANCELLED' } });

    await audit(
      {
        actorUserId: userId,
        action: 'account.delete',
        entityType: 'User',
        entityId: userId,
        after: { roles: user.roles, reason: reason ?? null, professionalProfileId: user.professionalProfile?.id ?? null, supplierProfileId: user.supplierProfile?.id ?? null },
        ip: context.ip,
        userAgent: context.userAgent,
      },
      tx,
    );
    const mediaIds = [
      user.avatarMediaId,
      user.professionalProfile?.avatarMediaId,
      user.professionalProfile?.coverMediaId,
      user.supplierProfile?.logoMediaId,
      user.supplierProfile?.bannerMediaId,
    ].filter((id): id is string => Boolean(id));
    return { mediaIds, email: user.email && user.emailVerifiedAt ? user.email : null, name: user.name };
  });
  if (!outcome) return;

  await purgeDeletedUserData(userId, outcome.mediaIds);
  if (outcome.email) {
    notifySecurityEvent({ userId, event: 'ACCOUNT_DELETED', to: { email: outcome.email, name: outcome.name }, inApp: false, context });
  }
}
