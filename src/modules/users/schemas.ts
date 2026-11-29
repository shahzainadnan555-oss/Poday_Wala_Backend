/**
 * Request schemas of /api/v1/me - OWNER: AUTH. Unknown keys are stripped (zod default).
 */
import { z } from 'zod';

import { zId } from '../../lib/http';
import { zCode, zEmail, zJwt, zPersonName } from '../auth/schemas';

/** PATCH /me - every field optional; `avatarMediaId: null` removes the photo. */
export const updateMeBody = z
  .object({
    name: zPersonName.optional(),
    cityId: zId.optional(),
    avatarMediaId: zId.nullable().optional(),
  })
  .refine((body) => body.name !== undefined || body.cityId !== undefined || body.avatarMediaId !== undefined, {
    message: 'Nothing to update.',
  });

/**
 * POST /me/active-role. Single-vendor: only CUSTOMER and ADMIN are active roles (PROFESSIONAL / SUPPLIER
 * stay in the enum, unused, and are rejected with 400). ADMIN only when the user holds it (else 403).
 */
export const activeRoleBody = z.object({ role: z.enum(['CUSTOMER', 'ADMIN'], { error: 'Choose Customer or Admin.' }) });

/** DELETE /me/sessions/:id */
export const sessionParams = z.object({ id: zId });

/** DELETE /me/identities/:provider (case-insensitive). */
export const identityParams = z.object({
  provider: z
    .string()
    .trim()
    .toUpperCase()
    .pipe(z.enum(['PHONE', 'EMAIL', 'GOOGLE', 'APPLE'], { error: 'Unknown sign-in method.' })),
});

/** POST /me/identities/google */
export const linkGoogleBody = z.object({ idToken: zJwt });

/** POST /me/identities/apple */
export const linkAppleBody = z.object({
  identityToken: zJwt,
  nonce: z.string().trim().min(8).max(256).optional(),
});

/** POST /me/email/change */
export const emailChangeBody = z.object({ email: zEmail });

/** POST /me/email/change/confirm */
export const emailChangeConfirmBody = z.object({ code: zCode });

/** DELETE /me */
export const deleteAccountBody = z.object({
  confirm: z.literal('DELETE', { error: 'Type DELETE to confirm.' }),
  reason: z
    .string()
    .trim()
    .max(500)
    .optional()
    .transform((value) => (value ? value : undefined)),
});
