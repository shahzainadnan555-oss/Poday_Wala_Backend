/**
 * Account resolution for federated sign-in (Google, Apple) - OWNER: AUTH (ARCHITECTURE.md §6).
 *
 * Sign-in (POST /auth/google, /auth/apple):
 *  1. Known identity (provider + subject) → that account (suspended → 403).
 *  2. Else an account with the same email exists:
 *     - the provider must be AUTHORITATIVE for the address (Google: @gmail.com or a Workspace `hd`;
 *       Apple: private-relay or iCloud addresses) and report it verified - otherwise 409
 *       <PROVIDER>_LINK_REQUIRES_SIGN_IN (sign in the usual way, then link in Account → Security);
 *     - account email verified → link the identity;
 *     - account email UNVERIFIED and no other verified method → link, mark the email verified,
 *       invalidate the old password and revoke all its sessions (pre-hijacking protection);
 *     - account email UNVERIFIED but another verified method exists (e.g. phone) → 409
 *       ACCOUNT_EXISTS_SIGN_IN_REQUIRED (never hand that account to an email proof).
 *  3. Else create a CUSTOMER account (email verified only when the provider is authoritative).
 * Linking (POST /me/identities/{google|apple}) attaches the identity to the signed-in account.
 */
import type { FastifyRequest } from 'fastify';

import { audit } from '../../lib/audit';
import { issueSession, revokeAllSessions, sessionMetaFromRequest, type AuthTokens } from '../../lib/auth/tokens';
import { isUniqueViolation, prisma, type Tx } from '../../lib/db';
import { conflict } from '../../lib/errors';
import { emailOwnership, factorUserSelect, methodLabel, assertCanSignIn, signInWithExistingMethodError } from './policy';
import { notifySecurityEvent, securityContext, sendWelcomeEmail, type SecurityContext } from './security';
import { buildAuthResult, type AuthResultDTO } from './session-service';

/** A verified federated identity. */
export interface FederatedProfile {
  provider: 'GOOGLE' | 'APPLE';
  /** Provider user id (`sub`) - the identity key (case-sensitive). */
  subject: string;
  /** Lower-cased email (null when the provider did not share one). */
  email: string | null;
  emailVerified: boolean;
  /** The provider is authoritative for `email` (safe to auto-link to an existing account). */
  authoritative: boolean;
  /** Display name for NEW accounts; also kept on the identity (Account → linked accounts). */
  name: string | null;
}

type Effect = 'LINKED' | 'PROTECTED' | 'WELCOME';
interface SignInOutcome {
  userId: string;
  tokens: AuthTokens;
  isNewUser: boolean;
  effects: Effect[];
}

async function verifyEmailIdentity(tx: Tx, userId: string, email: string, now: Date): Promise<void> {
  await tx.authIdentity.upsert({
    where: { provider_providerUserId: { provider: 'EMAIL', providerUserId: email } },
    create: { userId, provider: 'EMAIL', providerUserId: email, email, verifiedAt: now },
    update: { userId, email, verifiedAt: now },
  });
}

async function attemptSignIn(profile: FederatedProfile, req: FastifyRequest, context: SecurityContext): Promise<SignInOutcome> {
  const meta = sessionMetaFromRequest(req);
  const label = methodLabel(profile.provider);
  return prisma.$transaction(async (tx) => {
    const now = new Date();
    const identity = await tx.authIdentity.findUnique({
      where: { provider_providerUserId: { provider: profile.provider, providerUserId: profile.subject } },
      include: { user: { select: { id: true, roles: true, status: true } } },
    });
    if (identity && identity.user.status === 'DELETED') {
      // Identities are removed on deletion; a stale one must not resurrect the account.
      await tx.authIdentity.delete({ where: { id: identity.id } });
    } else if (identity) {
      assertCanSignIn(identity.user);
      await tx.authIdentity.update({
        where: { id: identity.id },
        data: {
          lastUsedAt: now,
          ...(profile.email && profile.email !== identity.email ? { email: profile.email } : {}),
          // Apple shares the name only on the first authorization: never overwrite it with null.
          ...(profile.name && profile.name !== identity.displayName ? { displayName: profile.name } : {}),
        },
      });
      await tx.user.update({ where: { id: identity.user.id }, data: { lastLoginAt: now } });
      const issued = await issueSession(identity.user, meta, tx);
      return { userId: identity.user.id, tokens: issued.tokens, isNewUser: false, effects: [] };
    }

    if (profile.email) {
      const existing = await tx.user.findUnique({
        where: { email: profile.email },
        select: { id: true, roles: true, status: true, passwordHash: true, ...factorUserSelect },
      });
      if (existing && existing.status !== 'DELETED') {
        if (!profile.emailVerified || !profile.authoritative) {
          throw conflict(`An account with this email already exists. Sign in with your mobile number or email and password, then connect ${label} in Account → Security.`, {
            reason: `${profile.provider}_LINK_REQUIRES_SIGN_IN`,
          });
        }
        assertCanSignIn(existing);
        if (existing.identities.some((i) => i.provider === profile.provider)) {
          throw conflict(`This Poday Wala account is already connected to a different ${label} account.`, { reason: `${profile.provider}_ALREADY_LINKED` });
        }
        const ownership = emailOwnership(existing);
        if (ownership === 'UNVERIFIED_PROTECTED') throw signInWithExistingMethodError(label);

        await tx.authIdentity.create({
          data: { userId: existing.id, provider: profile.provider, providerUserId: profile.subject, email: profile.email, displayName: profile.name, verifiedAt: now, lastUsedAt: now },
        });
        const effects: Effect[] = ['LINKED'];
        if (ownership === 'UNVERIFIED_SOLE') {
          // Pre-hijacking protection (ARCHITECTURE.md §6): whoever created this account could not prove the
          // email; the provider just did. Verify it, kill the old password and every existing session.
          await tx.user.update({
            where: { id: existing.id },
            data: { emailVerifiedAt: now, lastLoginAt: now, ...(existing.passwordHash ? { passwordInvalidatedAt: now } : {}) },
          });
          await verifyEmailIdentity(tx, existing.id, profile.email, now);
          const revoked = await revokeAllSessions(existing.id, 'ACCOUNT_PROTECTED', {}, tx);
          await audit(
            {
              actorUserId: existing.id,
              action: 'auth.prehijack_protection',
              entityType: 'User',
              entityId: existing.id,
              after: { provider: profile.provider, passwordInvalidated: Boolean(existing.passwordHash), revokedSessions: revoked },
              ip: context.ip,
              userAgent: context.userAgent,
            },
            tx,
          );
          effects.push('PROTECTED', 'WELCOME');
        } else {
          await tx.user.update({ where: { id: existing.id }, data: { lastLoginAt: now } });
        }
        await audit(
          { actorUserId: existing.id, action: 'auth.identity.link', entityType: 'User', entityId: existing.id, after: { provider: profile.provider, via: 'sign_in' }, ip: context.ip, userAgent: context.userAgent },
          tx,
        );
        const issued = await issueSession(existing, meta, tx);
        return { userId: existing.id, tokens: issued.tokens, isNewUser: false, effects };
      }
    }

    const verified = Boolean(profile.email && profile.emailVerified && profile.authoritative);
    const created = await tx.user.create({
      data: {
        name: profile.name,
        email: profile.email,
        emailVerifiedAt: verified ? now : null,
        roles: ['CUSTOMER'],
        activeRole: 'CUSTOMER',
        lastLoginAt: now,
        identities: {
          create: [
            { provider: profile.provider, providerUserId: profile.subject, email: profile.email, displayName: profile.name, verifiedAt: now, lastUsedAt: now },
            ...(profile.email ? [{ provider: 'EMAIL' as const, providerUserId: profile.email, email: profile.email, verifiedAt: verified ? now : null }] : []),
          ],
        },
      },
      select: { id: true, roles: true, status: true },
    });
    const issued = await issueSession(created, meta, tx);
    return { userId: created.id, tokens: issued.tokens, isNewUser: true, effects: verified ? ['WELCOME'] : [] };
  });
}

/** Signs in (or up) with a verified federated profile → AuthResult. */
export async function signInWithFederatedProfile(req: FastifyRequest, profile: FederatedProfile): Promise<AuthResultDTO> {
  const context = securityContext(req);
  let outcome: SignInOutcome;
  try {
    outcome = await attemptSignIn(profile, req, context);
  } catch (error) {
    // Two first sign-ins at the same time: the loser re-runs and finds the identity / account.
    if (!isUniqueViolation(error)) throw error;
    outcome = await attemptSignIn(profile, req, context);
  }
  if (outcome.effects.includes('PROTECTED')) {
    notifySecurityEvent({ userId: outcome.userId, event: 'ACCOUNT_PROTECTED', method: profile.provider, context });
  } else if (outcome.effects.includes('LINKED')) {
    notifySecurityEvent({ userId: outcome.userId, event: 'SIGN_IN_METHOD_LINKED', method: profile.provider, context });
  }
  if (outcome.effects.includes('WELCOME')) sendWelcomeEmail(outcome.userId);
  return buildAuthResult(outcome.userId, outcome.tokens, outcome.isNewUser);
}

/** Links a verified federated identity to the signed-in account (POST /me/identities/{google|apple}). */
export async function linkFederatedProfile(req: FastifyRequest, userId: string, profile: FederatedProfile): Promise<void> {
  const context = securityContext(req);
  const label = methodLabel(profile.provider);
  const result = await prisma.$transaction(async (tx) => {
    const now = new Date();
    const identity = await tx.authIdentity.findUnique({
      where: { provider_providerUserId: { provider: profile.provider, providerUserId: profile.subject } },
      select: { userId: true },
    });
    if (identity) {
      if (identity.userId === userId) return { linked: false, verifiedEmail: false };
      throw conflict(`This ${label} account is already connected to another Poday Wala account.`, { reason: `${profile.provider}_ALREADY_LINKED` });
    }
    const me = await tx.user.findUniqueOrThrow({ where: { id: userId }, select: { email: true, emailVerifiedAt: true, identities: { select: { provider: true } } } });
    if (me.identities.some((i) => i.provider === profile.provider)) {
      throw conflict(`Your account is already connected to a different ${label} account. Disconnect it first.`, { reason: `${profile.provider}_ALREADY_CONNECTED` });
    }
    await tx.authIdentity.create({
      data: { userId, provider: profile.provider, providerUserId: profile.subject, email: profile.email, displayName: profile.name, verifiedAt: now },
    });
    // Same address, provider authoritative: this also proves the account's email.
    const verifiedEmail = Boolean(profile.email && me.email === profile.email && !me.emailVerifiedAt && profile.emailVerified && profile.authoritative);
    if (verifiedEmail && profile.email) {
      await tx.user.update({ where: { id: userId }, data: { emailVerifiedAt: now } });
      await verifyEmailIdentity(tx, userId, profile.email, now);
    }
    await audit(
      { actorUserId: userId, action: 'auth.identity.link', entityType: 'User', entityId: userId, after: { provider: profile.provider, via: 'account', verifiedEmail }, ip: context.ip, userAgent: context.userAgent },
      tx,
    );
    return { linked: true, verifiedEmail };
  });
  if (result.linked) notifySecurityEvent({ userId, event: 'SIGN_IN_METHOD_LINKED', method: profile.provider, context });
  if (result.verifiedEmail) sendWelcomeEmail(userId);
}
