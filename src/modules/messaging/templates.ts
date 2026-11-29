/**
 * Message templates (SMS text + branded transactional emails) - OWNER: AUTH.
 *
 * Emails use the Poday Wala brand: linen/cream background, forest-green accents and the "Poday Wala"
 * wordmark set in a serif face (Fraunces in the app; Georgia/serif fallbacks in mail clients). Layout is
 * table-based with inline styles (what mail clients support). Every template returns
 * `{ subject, html, text }` - always send both parts. All interpolated values are HTML-escaped
 * (src/lib/html.ts). Codes never appear in subjects (they show on lock screens / previews).
 *
 * Other slices may reuse {@link renderBrandedEmail} for their own transactional mail.
 */
import { html, type RawHtml } from '../../lib/html';

/** A rendered email. */
export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

/** Brand colours (mirrors poday_wala_frontend/src/theme/colors.ts). */
const BRAND = {
  linen: '#F6F1E7',
  porcelain: '#FFFDF9',
  forest: '#1F3A2C',
  forestSoft: '#2C4C3B',
  sage: '#F0F3EC',
  sand: '#E5D9C4',
  text: '#1F201C',
  muted: '#66675F',
  clay: '#A65B37',
} as const;

const SANS = "'Manrope','Helvetica Neue',Helvetica,Arial,sans-serif";
const SERIF = "'Fraunces',Georgia,'Times New Roman',serif";

// ---------------------------------------------------------------------------------------------------
// SMS
// ---------------------------------------------------------------------------------------------------

/**
 * OTP SMS text: English, GSM-7 only, one segment, code first, no URLs (docs/integrations/messaging.md §2.8).
 * e.g. "Poday Wala: your verification code is 123456. It expires in 5 minutes. Never share this code with anyone."
 */
export function otpSmsText(code: string, expiresInMinutes: number): string {
  const minutes = Math.max(1, Math.round(expiresInMinutes));
  return `Poday Wala: your verification code is ${code}. It expires in ${minutes} minute${minutes === 1 ? '' : 's'}. Never share this code with anyone.`;
}

// ---------------------------------------------------------------------------------------------------
// Layout
// ---------------------------------------------------------------------------------------------------

/** Content of a branded email. */
export interface BrandedEmailContent {
  /** Hidden preview line shown by mail clients next to the subject. */
  preheader: string;
  heading: string;
  /** Paragraphs (plain text, escaped). */
  paragraphs: string[];
  /** Optional one-time code shown in a large box. */
  code?: string;
  /** Optional key/value facts (e.g. When, Device). */
  facts?: Array<{ label: string; value: string }>;
  /** Small print under the main content (plain text). */
  note?: string;
  supportEmail?: string | null;
}

function greeting(name: string | null | undefined): string {
  const first = name?.trim().split(/\s+/)[0];
  return first ? `Hi ${first},` : 'Hi,';
}

/** Renders the branded HTML + plain-text email. */
export function renderBrandedEmail(subject: string, content: BrandedEmailContent): RenderedEmail {
  const paragraphs = content.paragraphs.map(
    (p) => html`<p style="margin:0 0 16px 0;font-family:${SANS};font-size:16px;line-height:24px;color:${BRAND.text};">${p}</p>`,
  );
  const codeBlock: RawHtml | string = content.code
    ? html`<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 24px 0;">
        <tr><td style="background:${BRAND.sage};border:1px solid ${BRAND.sand};border-radius:12px;padding:16px 28px;font-family:'SFMono-Regular',Menlo,Consolas,'Courier New',monospace;font-size:32px;line-height:40px;letter-spacing:8px;font-weight:700;color:${BRAND.forest};">${content.code}</td></tr>
      </table>`
    : '';
  const facts: RawHtml | string = content.facts?.length
    ? html`<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin:0 0 ${content.note ? '20px' : '0'} 0;border-top:1px solid ${BRAND.sand};">
        ${content.facts.map(
          (fact) => html`<tr>
            <td style="padding:10px 0;border-bottom:1px solid ${BRAND.sand};font-family:${SANS};font-size:13px;line-height:20px;color:${BRAND.muted};text-transform:uppercase;letter-spacing:1px;width:35%;">${fact.label}</td>
            <td style="padding:10px 0;border-bottom:1px solid ${BRAND.sand};font-family:${SANS};font-size:15px;line-height:20px;color:${BRAND.text};">${fact.value}</td>
          </tr>`,
        )}
      </table>`
    : '';
  const note: RawHtml | string = content.note
    ? html`<p style="margin:0 0 8px 0;font-family:${SANS};font-size:13px;line-height:20px;color:${BRAND.muted};">${content.note}</p>`
    : '';
  const support: RawHtml | string = content.supportEmail
    ? html`Need help? Write to <a href="mailto:${content.supportEmail}" style="color:${BRAND.forest};">${content.supportEmail}</a>.<br>`
    : '';

  const page = html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<title>${subject}</title>
</head>
<body style="margin:0;padding:0;background:${BRAND.linen};">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">${content.preheader}</div>
<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="background:${BRAND.linen};">
  <tr><td align="center" style="padding:32px 16px;">
    <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="max-width:560px;">
      <tr><td style="padding:0 8px 20px 8px;font-family:${SERIF};font-size:28px;line-height:34px;font-weight:600;color:${BRAND.forest};letter-spacing:-0.3px;">Poday Wala</td></tr>
      <tr><td style="background:${BRAND.porcelain};border:1px solid ${BRAND.sand};border-radius:16px;padding:32px 28px;">
        <h1 style="margin:0 0 20px 0;font-family:${SERIF};font-size:24px;line-height:30px;font-weight:600;color:${BRAND.forest};">${content.heading}</h1>
        ${paragraphs}
        ${codeBlock}
        ${facts}
        ${note}
      </td></tr>
      <tr><td style="padding:20px 8px 0 8px;font-family:${SANS};font-size:12px;line-height:18px;color:${BRAND.muted};">
        ${support}Poday Wala · Pakistan's landscaping company. This is an automated message about your Poday Wala account.
      </td></tr>
    </table>
  </td></tr>
</table>
</body>
</html>`;

  const textLines = [
    'Poday Wala',
    '',
    content.heading,
    '',
    ...content.paragraphs.flatMap((p) => [p, '']),
    ...(content.code ? [`Your code: ${content.code}`, ''] : []),
    ...(content.facts?.length ? [...content.facts.map((fact) => `${fact.label}: ${fact.value}`), ''] : []),
    ...(content.note ? [content.note, ''] : []),
    ...(content.supportEmail ? [`Need help? Write to ${content.supportEmail}.`] : []),
    "Poday Wala · Pakistan's landscaping company.",
  ];
  return { subject, html: page.value, text: textLines.join('\n') };
}

// ---------------------------------------------------------------------------------------------------
// Account emails
// ---------------------------------------------------------------------------------------------------

interface CodeEmailInput {
  name?: string | null;
  code: string;
  expiresInMinutes: number;
  supportEmail?: string | null;
}

/** 6-digit code to verify the account's email address. */
export function verifyEmailCodeEmail(input: CodeEmailInput): RenderedEmail {
  return renderBrandedEmail('Verify your email for Poday Wala', {
    preheader: `Your verification code expires in ${input.expiresInMinutes} minutes.`,
    heading: 'Verify your email',
    paragraphs: [greeting(input.name), 'Enter this code in the Poday Wala app to confirm that this email address belongs to you.'],
    code: input.code,
    note: `The code expires in ${input.expiresInMinutes} minutes. Never share it with anyone - Poday Wala staff will never ask for it. If you didn't request it, you can ignore this email.`,
    supportEmail: input.supportEmail,
  });
}

/** 6-digit code to confirm a NEW email address (POST /me/email/change). */
export function emailChangeCodeEmail(input: CodeEmailInput): RenderedEmail {
  return renderBrandedEmail('Confirm your new email for Poday Wala', {
    preheader: `Your confirmation code expires in ${input.expiresInMinutes} minutes.`,
    heading: 'Confirm your new email',
    paragraphs: [greeting(input.name), 'Enter this code in the Poday Wala app to use this email address for your account.'],
    code: input.code,
    note: `The code expires in ${input.expiresInMinutes} minutes. If you didn't ask to change your email, ignore this message - nothing will change.`,
    supportEmail: input.supportEmail,
  });
}

/** 6-digit password reset code. */
export function passwordResetCodeEmail(input: CodeEmailInput): RenderedEmail {
  return renderBrandedEmail('Reset your Poday Wala password', {
    preheader: `Your password reset code expires in ${input.expiresInMinutes} minutes.`,
    heading: 'Reset your password',
    paragraphs: [greeting(input.name), 'We received a request to reset the password of your Poday Wala account. Enter this code in the app to choose a new password.'],
    code: input.code,
    note: `The code expires in ${input.expiresInMinutes} minutes. If you didn't ask for this, you can ignore this email - your password stays the same. For your safety, resetting your password signs you out on every device.`,
    supportEmail: input.supportEmail,
  });
}

/**
 * Sent instead of a reset code when the address was never confirmed on the account it was added to and
 * that account has another verified sign-in method (account-takeover protection).
 */
export function passwordResetUnavailableEmail(input: { supportEmail?: string | null }): RenderedEmail {
  return renderBrandedEmail('About your Poday Wala password reset request', {
    preheader: "We couldn't reset a password with this email address.",
    heading: "We couldn't reset the password",
    paragraphs: [
      'Hi,',
      'Someone asked to reset a Poday Wala password using this email address. The address was never confirmed on that account, so to keep the account safe we did not send a reset code.',
      'If it is your account, sign in with the mobile number (or Google / Apple account) you used before, then set a password in Account → Security.',
      "If you didn't create that account, you can still use this email: sign up with your mobile number, then add this email address in Account → Security.",
    ],
    note: "If you didn't request this, you can ignore this email.",
    supportEmail: input.supportEmail,
  });
}

/** Welcome email (sent when an account's email is confirmed for the first time). */
export function welcomeEmail(input: { name?: string | null; supportEmail?: string | null }): RenderedEmail {
  return renderBrandedEmail('Welcome to Poday Wala', {
    preheader: 'Design, price and build your garden - all in one place.',
    heading: 'Welcome to Poday Wala',
    paragraphs: [
      greeting(input.name),
      'Your account is ready. With Poday Wala you can turn a photo of your space into a garden concept, order plants and materials from Poday Wala, get a quotation from our own landscaping team and pay securely - all without cash.',
      'Open the app any time to start a design, request quotations or track your projects.',
    ],
    note: 'Payments on Poday Wala are digital only (JazzCash, Easypaisa, Raast and cards). Never pay anyone in cash for work booked through the app.',
    supportEmail: input.supportEmail,
  });
}

/** Security events that trigger an alert email. */
export type SecurityEvent =
  | 'SIGN_IN_METHOD_LINKED'
  | 'SIGN_IN_METHOD_REMOVED'
  | 'PASSWORD_CHANGED'
  | 'PASSWORD_SET'
  | 'PASSWORD_RESET'
  | 'EMAIL_CHANGED'
  | 'PHONE_CHANGED'
  | 'ACCOUNT_PROTECTED'
  | 'ACCOUNT_DELETED';

const METHOD_LABELS: Record<string, string> = {
  PHONE: 'Mobile number',
  EMAIL: 'Email and password',
  GOOGLE: 'Google',
  APPLE: 'Apple',
};

/** Input of {@link securityAlertEmail}. */
export interface SecurityAlertInput {
  event: SecurityEvent;
  name?: string | null;
  /** Sign-in method involved (link/unlink events). */
  method?: string | null;
  /** Masked new email (EMAIL_CHANGED) or masked new phone (PHONE_CHANGED). */
  newValue?: string | null;
  at: Date;
  device?: string | null;
  supportEmail?: string | null;
}

/** Formats a date in Pakistan time, e.g. "21 Nov 2026, 9:41 pm PKT". */
export function formatKarachiTime(date: Date): string {
  const formatted = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Karachi',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).format(date);
  return `${formatted} PKT`;
}

/** Security alert ("was this you?") email. */
export function securityAlertEmail(input: SecurityAlertInput): RenderedEmail {
  const method = input.method ? (METHOD_LABELS[input.method] ?? input.method) : 'A sign-in method';
  const notYou = "If this wasn't you, reset your password right away from the sign-in screen and contact Poday Wala support.";
  const copy: Record<SecurityEvent, { subject: string; heading: string; body: string[] }> = {
    SIGN_IN_METHOD_LINKED: {
      subject: `${method} sign-in was added to your Poday Wala account`,
      heading: 'New sign-in method added',
      body: [`${method} can now be used to sign in to your Poday Wala account.`, notYou],
    },
    SIGN_IN_METHOD_REMOVED: {
      subject: `${method} sign-in was removed from your Poday Wala account`,
      heading: 'Sign-in method removed',
      body: [`${method} can no longer be used to sign in to your Poday Wala account.`, notYou],
    },
    PASSWORD_CHANGED: {
      subject: 'Your Poday Wala password was changed',
      heading: 'Password changed',
      body: ['The password of your Poday Wala account was just changed. Other devices were signed out.', notYou],
    },
    PASSWORD_SET: {
      subject: 'A password was set for your Poday Wala account',
      heading: 'Password set',
      body: ['You can now sign in to Poday Wala with your email address and password.', notYou],
    },
    PASSWORD_RESET: {
      subject: 'Your Poday Wala password was reset',
      heading: 'Password reset',
      body: ['The password of your Poday Wala account was reset with a code sent to this email address. All devices were signed out.', notYou],
    },
    EMAIL_CHANGED: {
      subject: 'The email address of your Poday Wala account was changed',
      heading: 'Email address changed',
      body: [
        input.newValue
          ? `Your Poday Wala account now uses ${input.newValue}. We will no longer send account emails to this address.`
          : 'Your Poday Wala account now uses a different email address. We will no longer send account emails to this address.',
        "If this wasn't you, contact Poday Wala support immediately.",
      ],
    },
    PHONE_CHANGED: {
      subject: 'The mobile number of your Poday Wala account was changed',
      heading: 'Mobile number changed',
      body: [input.newValue ? `Your Poday Wala account now uses the mobile number ${input.newValue}.` : 'Your Poday Wala account now uses a new mobile number.', notYou],
    },
    ACCOUNT_PROTECTED: {
      subject: 'We secured your Poday Wala account',
      heading: 'Your account was secured',
      body: [
        `You signed in with ${method} using this email address. Because the address had not been confirmed before, we confirmed it now, turned off the old password and signed out every other device.`,
        'If you want to use a password again, choose "Forgot password" on the sign-in screen.',
      ],
    },
    ACCOUNT_DELETED: {
      subject: 'Your Poday Wala account was deleted',
      heading: 'Account deleted',
      body: [
        'Your Poday Wala account has been deleted and your personal details removed. Records we must keep by law (payments, invoices and orders) are retained without your name or contact details.',
        "If you didn't ask for this, contact Poday Wala support immediately.",
      ],
    },
  };
  const selected = copy[input.event];
  return renderBrandedEmail(selected.subject, {
    preheader: selected.heading,
    heading: selected.heading,
    paragraphs: [greeting(input.name), ...selected.body],
    facts: [{ label: 'When', value: formatKarachiTime(input.at) }, ...(input.device ? [{ label: 'Device', value: input.device }] : [])],
    supportEmail: input.supportEmail,
  });
}
