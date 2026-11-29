/**
 * Messaging module public API - OWNER: AUTH (ARCHITECTURE.md §5 "messaging").
 *
 * Other slices import ONLY from here:
 *
 *   import { sendSms, sendEmail, renderBrandedEmail } from '../messaging';
 *
 *   await sendSms({ to: '+923001234567', body: 'Poday Wala: your order PW-ORD-7K3D9Q is out for delivery.' });
 *   const mail = renderBrandedEmail('Your invoice PW-INV-2026-000123', { preheader, heading, paragraphs });
 *   await sendEmail({ to: user.email, ...mail, tags: { purpose: 'invoice' } });
 *
 * - sendSms → { provider, providerMessageId, status, ... }  (throws 400 / 502 PROVIDER_ERROR / 503 PROVIDER_NOT_CONFIGURED)
 * - sendEmail → { provider, messageId }                     (throws 400 / 502 / 503)
 * - Both only resolve after a provider ACCEPTED the message; never claim delivery.
 * - Never put OTPs, passwords or payment details in SMS/email bodies other than the AUTH codes.
 * - PTA rules: transactional SMS only - no promotional SMS from this module (docs/integrations/messaging.md §2.1).
 */
export { sendSms, smsSegments, SmsSendError, type SendSmsInput, type SendSmsResult, type SmsAttempt, type SmsPurpose } from './sms';
export { sendEmail, type SendEmailInput, type SendEmailResult } from './email';
export {
  renderBrandedEmail,
  securityAlertEmail,
  verifyEmailCodeEmail,
  emailChangeCodeEmail,
  passwordResetCodeEmail,
  passwordResetUnavailableEmail,
  welcomeEmail,
  otpSmsText,
  formatKarachiTime,
  type BrandedEmailContent,
  type RenderedEmail,
  type SecurityEvent,
} from './templates';
export { runInBackground, flushBackgroundTasks } from './background';
export { emailIsLive, smsIsLive, getMessagingConfig, type SmsProviderKey, type EmailProviderKey } from './config';
