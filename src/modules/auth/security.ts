/**
 * Security notifications - OWNER: AUTH.
 *
 * After a security-relevant change commits, {@link notifySecurityEvent} (fire-and-forget, never throws):
 *   - emails a branded "was this you?" alert to the account's VERIFIED email (or an explicit recipient,
 *     e.g. the OLD address after an email change), and
 *   - creates an in-app ACCOUNT notification (always delivered, see notifications/service.ts).
 * Audit-log rows are written by the callers inside their transactions.
 */
import type { FastifyRequest } from 'fastify';

import { prisma, type AuthProvider } from '../../lib/db';
import { logger } from '../../lib/logger';
import { getSetting } from '../../lib/settings';
import { runInBackground } from '../messaging/background';
import { sendEmail } from '../messaging/email';
import { securityAlertEmail, welcomeEmail, type SecurityEvent } from '../messaging/templates';
import { notify } from '../notifications/service';
import { methodLabel } from './policy';

/** Request facts shown in alerts and written to the audit log. */
export interface SecurityContext {
  ip: string | null;
  userAgent: string | null;
  deviceName: string | null;
}

/** Extracts the {@link SecurityContext} of a request. */
export function securityContext(req: FastifyRequest): SecurityContext {
  const header = (name: string): string | null => {
    const value = req.headers[name];
    const first = Array.isArray(value) ? value[0] : value;
    return first ? first.slice(0, 200) : null;
  };
  return { ip: req.ip ?? null, userAgent: header('user-agent'), deviceName: header('x-device-name') };
}

/** Input of {@link notifySecurityEvent}. */
export interface SecurityEventInput {
  userId: string;
  event: SecurityEvent;
  method?: AuthProvider | null;
  /** Masked new email/phone for *_CHANGED events. */
  newValue?: string | null;
  /** Explicit email recipient (e.g. the OLD address after an email change). */
  to?: { email: string; name: string | null } | null;
  /** Create the in-app notification (default true; false for deleted accounts). */
  inApp?: boolean;
  context?: Partial<SecurityContext>;
}

const IN_APP_COPY: Record<SecurityEvent, (method: string) => { title: string; body: string }> = {
  SIGN_IN_METHOD_LINKED: (method) => ({ title: 'New sign-in method added', body: `${method} can now be used to sign in. If this wasn't you, contact support.` }),
  SIGN_IN_METHOD_REMOVED: (method) => ({ title: 'Sign-in method removed', body: `${method} can no longer be used to sign in. If this wasn't you, contact support.` }),
  PASSWORD_CHANGED: () => ({ title: 'Password changed', body: "Your password was changed and other devices were signed out. If this wasn't you, reset your password." }),
  PASSWORD_SET: () => ({ title: 'Password set', body: 'You can now sign in with your email address and password.' }),
  PASSWORD_RESET: () => ({ title: 'Password reset', body: "Your password was reset and all other devices were signed out. If this wasn't you, contact support." }),
  EMAIL_CHANGED: () => ({ title: 'Email address changed', body: 'Your account now uses a new email address.' }),
  PHONE_CHANGED: () => ({ title: 'Mobile number changed', body: "Your account now uses a new mobile number. If this wasn't you, contact support." }),
  ACCOUNT_PROTECTED: (method) => ({
    title: 'Your account was secured',
    body: `You signed in with ${method}. We confirmed your email, turned off the old password and signed out other devices.`,
  }),
  ACCOUNT_DELETED: () => ({ title: 'Account deleted', body: 'Your account was deleted.' }),
};

async function supportEmail(): Promise<string | null> {
  const value = await getSetting('support.email');
  return value || null;
}

/** Sends the security alert email + in-app notification in the background. Never throws. */
export function notifySecurityEvent(input: SecurityEventInput): void {
  const at = new Date();
  runInBackground(`security-alert:${input.event}`, async () => {
    const user = await prisma.user.findUnique({
      where: { id: input.userId },
      select: { name: true, email: true, emailVerifiedAt: true, status: true },
    });
    const method = input.method ? methodLabel(input.method) : 'A sign-in method';

    if (user && user.status !== 'DELETED' && input.inApp !== false) {
      const copy = IN_APP_COPY[input.event](method);
      await notify({ userId: input.userId, type: `SECURITY_${input.event}`, title: copy.title, body: copy.body, category: 'ACCOUNT', data: { route: '/account/security' } });
    }

    const recipient = input.to ?? (user?.email && user.emailVerifiedAt ? { email: user.email, name: user.name } : null);
    if (!recipient) return;
    const mail = securityAlertEmail({
      event: input.event,
      name: recipient.name,
      method: input.method ?? null,
      newValue: input.newValue ?? null,
      at,
      device: input.context?.deviceName ?? null,
      supportEmail: await supportEmail(),
    });
    try {
      await sendEmail({ to: recipient.email, ...mail, tags: { purpose: 'security_alert' } });
    } catch (error) {
      logger.warn({ err: error, event: input.event, userId: input.userId }, 'Security alert email could not be sent');
    }
  });
}

/** Sends the welcome email in the background (call when an account's email is verified for the first time). */
export function sendWelcomeEmail(userId: string): void {
  runInBackground('welcome-email', async () => {
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { name: true, email: true, emailVerifiedAt: true, status: true } });
    if (!user?.email || !user.emailVerifiedAt || user.status !== 'ACTIVE') return;
    const mail = welcomeEmail({ name: user.name, supportEmail: await supportEmail() });
    try {
      await sendEmail({ to: user.email, ...mail, tags: { purpose: 'welcome' }, idempotencyKey: `welcome/${userId}` });
    } catch (error) {
      logger.warn({ err: error, userId }, 'Welcome email could not be sent');
    }
  });
}
