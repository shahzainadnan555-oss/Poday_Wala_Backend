# Auth, Account & Messaging API (slice AUTH)

> **Single-vendor (WS1, 2026-11-24) - wins over the sections below.** `POST /api/v1/me/roles` was removed (404): there is no
> role self-service. `POST /api/v1/me/active-role { role }` accepts only `CUSTOMER` or `ADMIN` (PROFESSIONAL / SUPPLIER → 400;
> ADMIN not held → 403 `ROLE_NOT_HELD`; CUSTOMER is added to a staff account that lacks it). `MeDTO.onboarding.needsRoleSetup`
> is always `false`; `professionalProfileId` / `supplierProfileId` stay but the app ignores them. The house account cannot be deleted
> (`DELETE /me` → 409 `HOUSE_ACCOUNT`). Only staff (ADMIN) must keep a verified phone when unlinking PHONE.

Owner: AUTH backend. Modules: `src/modules/auth`, `src/modules/users`, `src/modules/messaging`.
Contract: `docs/ARCHITECTURE.md` (§2 hard rules, §3 conventions, §6 authentication rules). Research the
implementation follows: `docs/integrations/messaging.md`, `docs/integrations/google-signin.md`.
Tests: `tests/auth`, `tests/users`, `tests/messaging` (`TEST_DB_NAME=podaywala_test_auth npm test -- tests/auth tests/users tests/messaging`).

| Group | Endpoints |
|---|---|
| Discovery | `GET /api/v1/auth/providers` |
| Phone OTP | `POST /api/v1/auth/otp/request` · `POST /api/v1/auth/otp/resend` · `GET /api/v1/auth/otp/:otpRequestId` · `POST /api/v1/auth/otp/verify` |
| Email + password | `POST /api/v1/auth/email/register` · `POST /api/v1/auth/email/login` · `POST /api/v1/auth/email/verify/request` · `POST /api/v1/auth/email/verify/confirm` |
| Passwords | `POST /api/v1/auth/password/forgot` · `POST /api/v1/auth/password/reset` · `POST /api/v1/auth/password/change` |
| Google / Apple | `POST /api/v1/auth/google` · `POST /api/v1/auth/apple` |
| Sessions | `POST /api/v1/auth/refresh` · `POST /api/v1/auth/logout` · `POST /api/v1/auth/logout-all` |
| Me (account) | `GET /api/v1/me` · `PATCH /api/v1/me` · `DELETE /api/v1/me` |
| Roles | `POST /api/v1/me/roles` · `POST /api/v1/me/active-role` |
| Devices | `GET /api/v1/me/sessions` · `DELETE /api/v1/me/sessions/:id` |
| Sign-in methods | `GET /api/v1/me/identities` · `POST /api/v1/me/identities/google` · `POST /api/v1/me/identities/apple` · `DELETE /api/v1/me/identities/:provider` |
| Email change | `POST /api/v1/me/email/change` · `POST /api/v1/me/email/change/confirm` |
| Provider webhooks | `POST /api/v1/auth/sms/status/twilio` · `POST|GET /api/v1/auth/sms/status/veevo/:token` |
| Internal (other slices) | `sendSms()`, `sendEmail()`, branded email templates - `src/modules/messaging/index.ts` (§9) |

`/api/v1/me/addresses` and `/api/v1/me/push-tokens` belong to ENGAGEMENT and are not part of this document.

---------------------------------------------------------------------------------------------------------

## 1. Conventions

- **Headers.** JSON bodies (`Content-Type: application/json`). Signed-in calls send `Authorization: Bearer <accessToken>`.
  The app SHOULD also send `X-Client-Platform: ios|android|web` and `X-Device-Name: <user-visible device name, ≤ 100 chars>`
  on sign-in, sign-up and refresh calls - they label the device in **Account → Security → Devices**.
- **Errors.** `{ "error": { "code", "message", "details?" } }`; `message` is user-safe and ready to show.
  - `400 VALIDATION_ERROR` - `details.fields` maps field → message (use `applyFieldErrors`); many auth errors also carry
    `details.reason` (machine-readable, listed per endpoint).
  - `401 UNAUTHORIZED` - missing/expired/invalid session (`details.reason`: `MISSING_TOKEN`, `TOKEN_EXPIRED`, `SESSION_REVOKED`,
    `REFRESH_TOKEN_REUSED`, …) **or** failed credentials on sign-in endpoints (`INVALID_CREDENTIALS`, `GOOGLE_TOKEN_INVALID`, …).
  - `403 FORBIDDEN` (`ACCOUNT_SUSPENDED`, `PASSWORD_RESET_REQUIRED`, `EMAIL_VERIFICATION_REQUIRED`, `ROLE_NOT_HELD`),
    `404 NOT_FOUND`, `409 CONFLICT`, `429 RATE_LIMITED` (`details.retryAfterSeconds` + `Retry-After` header),
    `502 PROVIDER_ERROR` (SMS/email/Google/Apple failed - nothing was sent/verified), `503 PROVIDER_NOT_CONFIGURED`.
- **Codes are never returned and never logged.** SMS/email codes appear only in the SMS/email itself. In development
  the *console* providers print them to the API log (`api-dev.log`, lines starting `[DEV SMS` / `[DEV EMAIL`).
- **TEST MODE.** When `GET /auth/providers` says `phone.testMode` / `email.testMode` is `true`, no real SMS/email is sent;
  show a visible **"TEST MODE"** callout on the code screens (ARCHITECTURE.md §2 rule 4).
- **Rate limits.** Every route has a per-IP flood limit; the real policies are DB-backed and owner-tunable (OTP settings,
  email-code limits, password throttling). Always show the server `message` of a 429 and use `retryAfterSeconds` for countdowns.
- **IDs** are UUIDv7. **Dates** are ISO-8601 UTC strings (display in Asia/Karachi). **Phones** are E.164 (`+923001234567`).

---------------------------------------------------------------------------------------------------------

## 2. Shared types

### 2.1 `MeDTO` (GET /me, every AuthResult) - contract of ARCHITECTURE.md §3

```json
{
  "id": "01a1ff30-6663-71ef-9a08-707de1f399fb",
  "name": "Ayesha Khan",
  "email": "ayesha@example.com",
  "emailVerified": true,
  "phone": "+923001234567",
  "phoneVerified": true,
  "roles": ["CUSTOMER", "PROFESSIONAL"],
  "activeRole": "CUSTOMER",
  "adminPermissions": [],
  "avatarUrl": "http://localhost:4000/media/3f9a0c5e1b2d4e6f8a9b0c1d2e3f4a5b.jpg",
  "cityId": "01a1ff22-e23a-75ed-a97d-c212eec1e86a",
  "hasPassword": true,
  "linkedProviders": ["PHONE", "EMAIL", "GOOGLE"],
  "professionalProfileId": null,
  "supplierProfileId": null,
  "onboarding": { "needsProfile": false, "needsPhoneVerification": false, "needsRoleSetup": true },
  "createdAt": "2026-11-21T17:38:44.451Z"
}
```

- `linkedProviders` ⊆ `["PHONE","EMAIL","GOOGLE","APPLE"]` in that order (**`APPLE` is new** - see §11).
  `EMAIL` means the account has an email address (the "email" sign-in/recovery method); it does not imply a password -
  check `hasPassword`.
- `hasPassword` is `false` when no password was set **or** the old one was invalidated by pre-hijack protection.
- `onboarding.needsProfile` = name or city missing; `needsPhoneVerification` = no verified mobile (required before
  checkout / booking / project requests / pro & supplier registration → `/onboarding/verify-phone`);
  `needsRoleSetup` = holds PROFESSIONAL/SUPPLIER without that profile yet.

### 2.2 `AuthResult` (every successful sign-in, sign-up, reset and refresh)

```json
{
  "user": { "...": "MeDTO" },
  "tokens": {
    "accessToken": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...",
    "refreshToken": "4f0Kq3l1o9mX2b7Q0cXJ2r1wY4m8a6e5t3s2d1f0g9h",
    "accessTokenExpiresAt": "2026-11-21T19:00:00.000Z"
  },
  "isNewUser": false
}
```

Access tokens live 15 minutes (never past the end of their session). A session lasts **exactly 5 days from sign-in**
(owner decision 2026-11-25): refresh tokens **rotate on every refresh** but keep that 5-day end, so after 5 days refresh
fails with `401 SESSION_EXPIRED` and the user signs in again (same account, nothing lost). Store the new one; presenting an
old one again revokes the whole device - `401 REFRESH_TOKEN_REUSED`). After any sign-in:
`await useAuthStore.getState().setSession(result); router.replace(landingRouteFor(result.user))`.

### 2.3 `OtpRequestDTO`

```json
{
  "otpRequestId": "01a1ff69-1404-722d-ae1c-c90680085edd",
  "purpose": "LOGIN",
  "maskedPhone": "+92 321 ****199",
  "expiresAt": "2026-11-21T18:45:38.701Z",
  "resendAvailableAt": "2026-11-21T18:41:39.250Z"
}
```

`resendAvailableAt` drives the "Resend code" countdown. Returned **only after an SMS provider accepted the message** -
then the UI may say "Code sent to +92 321 ****199". Delivery is confirmed separately (§3.3).

### 2.4 `EmailVerificationDTO`

```json
{ "email": "sana@example.com", "sent": true, "expiresAt": "2026-11-21T19:00:00.000Z", "resendAvailableAt": "2026-11-21T18:46:00.000Z" }
```

`sent: false` (register only) means the account was created but the code email could not be sent - offer "Send code again".

### 2.5 `SessionDTO` (a signed-in device)

```json
{
  "id": "01a1ff70-0000-7000-8000-000000000001",
  "current": true,
  "deviceName": "Ayesha's Pixel 8",
  "platform": "android",
  "userAgent": "okhttp/4.12.0",
  "ip": "39.32.10.4",
  "signedInAt": "2026-11-01T10:00:00.000Z",
  "lastUsedAt": "2026-11-21T18:40:00.000Z",
  "expiresAt": "2026-12-21T18:40:00.000Z"
}
```

### 2.6 `IdentityDTO` (a linked sign-in method)

```json
{
  "provider": "GOOGLE",
  "label": "Google · ayesha@gmail.com",
  "email": "ayesha@gmail.com",
  "phone": null,
  "displayName": "Ayesha Khan",
  "verified": true,
  "linkedAt": "2026-11-21T18:00:00.000Z",
  "lastUsedAt": "2026-11-21T18:30:00.000Z",
  "canUnlink": true,
  "unlinkBlockedReason": null
}
```

Labels: PHONE `"0300 1234567"`, EMAIL `"ayesha@example.com"`, GOOGLE `"Google · <email>"`, APPLE `"Apple · <email>"` or
`"Apple · Hidden email"` (private relay). When `canUnlink` is `false`, show `unlinkBlockedReason` and disable "Remove".
`displayName` (GOOGLE / APPLE only, else null) is the account holder's name as the provider shared it - stored on
`AuthIdentity.displayName` at sign-in / linking, refreshed on each Google sign-in that carries a name (Apple shares
it only on the first authorization, so it is never overwritten with null). Shown in Profile → Linked accounts.

---------------------------------------------------------------------------------------------------------

## 3. Phone OTP (ARCHITECTURE.md §6)

Policy (owner-editable settings): 6 digits · valid `otp.expirySeconds` (300 s) · `otp.maxAttempts` (5) wrong attempts →
BLOCKED · resend cooldown `otp.resendCooldownSeconds` (60 s) · `otp.maxPerPhonePerHour` (5) · `otp.maxPerIpPerHour` (20) ·
`otp.maxPerPhonePerDay` (10, AUTH addition). Codes are single use, compared in constant time, stored only as
HMAC-SHA256 (`OTP_PEPPER`) bound to the request id and phone.

**Phone input** accepts `03001234567`, `3001234567`, `+923001234567`, `923001234567`, `00923001234567` (spaces/dashes OK).
Landlines, UAN/toll-free and foreign numbers → `400 VALIDATION_ERROR` `fields.phone = "Enter a valid Pakistani mobile number, e.g. 0300 1234567."`

### 3.1 `POST /api/v1/auth/otp/request`

| | |
|---|---|
| Auth | public for `LOGIN`; **signed in** for `VERIFY_PHONE` |
| Body | `{ "phone": string, "purpose": "LOGIN" \| "VERIFY_PHONE" }` (`purpose` defaults to `LOGIN`) |
| 200 | `OtpRequestDTO` |

- `LOGIN` - sign in or sign up with the number (no account enumeration: the response is identical for new and existing numbers).
- `VERIFY_PHONE` - add/replace the signed-in user's verified number (onboarding/verify-phone, account security).

Errors: `400 VALIDATION_ERROR` (phone) · `401` (VERIFY_PHONE without session) · `409 CONFLICT` `PHONE_IN_USE` (number belongs
to another account) / `PHONE_ALREADY_VERIFIED` (already verified on this account) · `429 RATE_LIMITED` (cooldown: "Please wait
42 seconds before requesting another code." · per-number hourly/daily limits · per-network hourly limit) ·
`502 PROVIDER_ERROR` `SMS_NOT_SENT` ("We couldn't send the code right now…" - the request is stored as FAILED, nothing was
sent) · `503 PROVIDER_NOT_CONFIGURED` `SMS_NOT_CONFIGURED`.

Side effects: `OtpRequest` row (status PENDING, delivery QUEUED, provider, provider message id, estimated `costPkr` from
`sms.costPerMessagePkr`). SMS text: *"Poday Wala: your verification code is 123456. It expires in 5 minutes. Never share
this code with anyone."* (one GSM-7 segment, no links; the sender shown on the phone is the aggregator's short code).

### 3.2 `POST /api/v1/auth/otp/resend`

| | |
|---|---|
| Auth | public (LOGIN requests) / the same signed-in user (VERIFY_PHONE requests) |
| Body | `{ "otpRequestId": uuid }` |
| 200 | `OtpRequestDTO` for a **new** request (new id, new code; the old code stops working) |

Cooldown and limits as above (`429`). If the previous SMS was not confirmed delivered by the primary provider, the resend
goes through the fallback provider. Errors: `404` (unknown id / someone else's VERIFY_PHONE request) · `400 OTP_ALREADY_USED` ·
`429` · `502` · `503`.

### 3.3 `GET /api/v1/auth/otp/:otpRequestId`

Delivery status for the "Code sent" screen (optional: poll every ~5 s for at most 60 s while the screen is open; stop at DELIVERED, FAILED/UNDELIVERED or expiry).

```json
{
  "otpRequestId": "01a1ff69-1404-722d-ae1c-c90680085edd",
  "purpose": "LOGIN",
  "maskedPhone": "+92 321 ****199",
  "expiresAt": "2026-11-21T18:45:38.701Z",
  "resendAvailableAt": "2026-11-21T18:41:39.250Z",
  "status": "PENDING",
  "deliveryStatus": "QUEUED",
  "attemptsLeft": 5
}
```

`status`: `PENDING | VERIFIED | EXPIRED | FAILED | BLOCKED`. `deliveryStatus`: `QUEUED | SENT | DELIVERED | FAILED | UNDELIVERED | UNKNOWN`
(only a provider delivery report sets `DELIVERED`). Suggested copy: QUEUED/SENT → "Code sent"; DELIVERED → "Delivered";
FAILED/UNDELIVERED → "We couldn't deliver the SMS. Tap Resend." Errors: `404`.

### 3.4 `POST /api/v1/auth/otp/verify`

| | |
|---|---|
| Auth | public for LOGIN requests; the requesting user for VERIFY_PHONE requests |
| Body | `{ "otpRequestId": uuid, "code": "123456", "name"?: string (2-80, only used when a NEW account is created) }` |
| 200 (LOGIN) | `AuthResult` - `isNewUser: true` when the number created a new CUSTOMER account (phone verified, `PHONE` identity) |
| 200 (VERIFY_PHONE) | `MeDTO` with the verified `phone` |

Errors (`400 VALIDATION_ERROR`, `details.reason`, also `fields.code`):

| reason | message |
|---|---|
| `OTP_INVALID` | "That code isn't right. You have 3 attempts left." (`details.attemptsLeft`) |
| `OTP_BLOCKED` | "Too many incorrect attempts. Please request a new code." |
| `OTP_EXPIRED` | "This code has expired. Please request a new one." |
| `OTP_SUPERSEDED` | "A newer code was sent to your phone. Please enter the latest code." |
| `OTP_ALREADY_USED` | "This code has already been used. Please request a new one." |
| `OTP_NOT_SENT` | "This code wasn't sent. Please request a new one." |

Also `401` (VERIFY_PHONE without session) · `403 ACCOUNT_SUSPENDED` · `404` · `409 PHONE_IN_USE` (VERIFY_PHONE, taken meanwhile).
Side effects (VERIFY_PHONE): `User.phone/phoneVerifiedAt`, `PHONE` identity replaced, audit `auth.phone.verify` /
`auth.phone.change`; when an existing verified number was replaced: "Mobile number changed" security email + in-app notice.

---------------------------------------------------------------------------------------------------------

## 4. Email + password

Passwords: 8-128 characters with at least one letter and one number (argon2id). Email codes: 6 digits, valid 15 minutes,
5 wrong attempts, single use, one code per 60 s and at most 5 per hour per address (a new code replaces the old one).

### 4.1 `POST /api/v1/auth/email/register`

Body `{ "name": string (2-80), "email": string, "password": string }` → **201** `AuthResult` **plus** `emailVerification`:

```json
{ "user": { "...": "MeDTO (emailVerified false, hasPassword true, linkedProviders [\"EMAIL\"])" }, "tokens": { "...": "" }, "isNewUser": true,
  "emailVerification": { "email": "sana@example.com", "sent": true, "expiresAt": "…", "resendAvailableAt": "…" } }
```

Emails a "Verify your email" code. Errors: `400` (`fields.name|email|password`) · `409 EMAIL_TAKEN` ("An account with this
email already exists. Sign in, or reset your password if you forgot it.") · `429`.

### 4.2 `POST /api/v1/auth/email/login`

Body `{ "email", "password" }` → `AuthResult`.

| Status | reason | When |
|---|---|---|
| 401 | `INVALID_CREDENTIALS` | "Incorrect email or password." - same answer for unknown emails, wrong passwords and accounts without a password |
| 403 | `PASSWORD_RESET_REQUIRED` | the password matched but was invalidated by pre-hijack protection → show "Reset password" + Google/Apple/phone options |
| 403 | `ACCOUNT_SUSPENDED` | the password matched but the account is suspended |
| 429 | - | 5 failures from one network in 15 min, or 20 failures in 60 min for the account (temporary lockout; message suggests resetting the password). Phone OTP, Google, Apple and reset keep working |

Unverified emails can sign in (the app nudges them to verify).

### 4.3 `POST /api/v1/auth/email/verify/request` (signed in)

No body → `EmailVerificationDTO`. Errors: `400 NO_EMAIL` · `409 EMAIL_ALREADY_VERIFIED` · `429` (cooldown/hourly) ·
`502 EMAIL_NOT_SENT` · `503`.

### 4.4 `POST /api/v1/auth/email/verify/confirm` (signed in)

Body `{ "code": "123456" }` → `MeDTO` (`emailVerified: true`; idempotent once verified). Errors (`400`, `details.reason`):
`CODE_INVALID` (+`attemptsLeft`), `CODE_EXPIRED`, `CODE_BLOCKED`, `CODE_NOT_FOUND`; `400 NO_EMAIL`.
Side effects: EMAIL identity verified, audit `auth.email.verify`, **welcome email**.

### 4.5 `POST /api/v1/auth/password/forgot`

Body `{ "email" }` → **always** `200`:

```json
{ "ok": true, "message": "If an account uses this email address, we have sent a 6-digit code to it. The code expires in 15 minutes." }
```

The account lookup and the email run in the background, so neither the response nor its timing reveals whether an account
exists (cooldowns/limits are applied silently). Special case: when the address was never verified on an account that has
another verified sign-in method, no code is sent; the address receives an explanation instead (account-takeover protection, §10).

### 4.6 `POST /api/v1/auth/password/reset`

Body `{ "email", "code", "newPassword" }` → `AuthResult` (signed in on this device).
Errors: `400` "The code is incorrect or has expired." (`reason CODE_INVALID`, deliberately uniform) · `400` "Too many incorrect
attempts. Please request a new code." · `400 fields.newPassword` (policy) · `403 ACCOUNT_SUSPENDED` · `429`.
Side effects: new password, **every other session revoked**, email marked verified (the code proves ownership),
outstanding reset codes cancelled, audit `auth.password.reset`, "Your password was reset" email + in-app notice.

### 4.7 `POST /api/v1/auth/password/change` (signed in)

Body `{ "currentPassword"?: string, "newPassword": string }` → `MeDTO`.
- With a usable password: `currentPassword` is required (`400 CURRENT_PASSWORD_REQUIRED` / `CURRENT_PASSWORD_INCORRECT`,
  `fields.currentPassword`); the new one must differ (`400 PASSWORD_UNCHANGED`). Wrong answers are throttled (`429`).
- Without a password (phone/Google/Apple accounts, or invalidated): sets the first password - requires a **verified email**
  (`403 EMAIL_VERIFICATION_REQUIRED`).

Side effects: **other devices are signed out** (this one stays), audit `auth.password.change` / `auth.password.set`,
security email + in-app notice.

---------------------------------------------------------------------------------------------------------

## 5. Google and Apple

### 5.1 `POST /api/v1/auth/google`

Body `{ "idToken": string }` (the Google ID token from Credential Manager / GoogleSignIn iOS / GIS web, audience = web client id)
→ `AuthResult`.

Server checks (google-auth-library, docs/integrations/google-signin.md §3.3): signature, `iss` ∈ {accounts.google.com,
https://accounts.google.com}, `aud` ∈ {GOOGLE_WEB_CLIENT_ID, GOOGLE_IOS_CLIENT_ID, GOOGLE_ANDROID_CLIENT_ID}, `exp`
(±300 s), `email_verified === true`.

| Status | `details.reason` | Message / meaning |
|---|---|---|
| 401 | `GOOGLE_TOKEN_INVALID` | "Google sign-in failed. Please try again." |
| 401 | `GOOGLE_EMAIL_NOT_VERIFIED` | "Your Google account's email isn't verified. Verify it with Google, or continue with your mobile number." |
| 403 | `ACCOUNT_SUSPENDED` | |
| 409 | `GOOGLE_LINK_REQUIRES_SIGN_IN` | An account uses this email but Google is not authoritative for it (non-Gmail, non-Workspace): sign in the usual way, then link Google in Account → Security |
| 409 | `ACCOUNT_EXISTS_SIGN_IN_REQUIRED` | An account uses this (unverified) email and has another verified method (e.g. phone): sign in with it first |
| 409 | `GOOGLE_ALREADY_LINKED` | That Poday Wala account is already connected to a different Google account |
| 502 | `GOOGLE_CERTS_UNAVAILABLE` | "We couldn't reach Google. Please try again." |
| 503 | `GOOGLE_NOT_CONFIGURED` | Hide the Google button (also see `GET /auth/providers`) |

Account resolution: known Google `sub` → that account · same email & Google authoritative → link (security email "Google
sign-in was added") · pre-hijack case (§10) → link + verify email + **invalidate old password + revoke all its sessions** ·
otherwise a new CUSTOMER account (`isNewUser: true`; email verified only if Google is authoritative; name from the token).

### 5.2 `POST /api/v1/auth/apple` (iOS)

Body:

```json
{ "identityToken": "eyJraWQiOi...", "fullName": { "givenName": "Hina", "familyName": "Raza" }, "nonce": "raw-random-nonce" }
```

- `fullName` - only available from `expo-apple-authentication` on the **first** authorization; always forward it.
- `nonce` - optional. If the app passes a nonce to Apple, pass **SHA-256 hex of a random string** to `signInAsync({ nonce })`
  and send the **raw string** here; the server checks `token.nonce === sha256hex(nonce)`. A token that carries a nonce
  without `nonce` in the body is rejected.

Server checks (jose): RS256 signature against Apple's JWKS (`https://appleid.apple.com/auth/keys`, cached), `iss`
`https://appleid.apple.com`, `aud` = `APPLE_BUNDLE_ID` (`pk.podaywala.app`), `exp` (60 s tolerance), nonce.
Response `AuthResult`. Errors: `401 APPLE_TOKEN_INVALID` / `APPLE_NONCE_MISMATCH` / `APPLE_NONCE_REQUIRED` ·
`403 ACCOUNT_SUSPENDED` · `409 APPLE_LINK_REQUIRES_SIGN_IN` / `ACCOUNT_EXISTS_SIGN_IN_REQUIRED` / `APPLE_ALREADY_LINKED` ·
`502 APPLE_KEYS_UNAVAILABLE` · `503 APPLE_NOT_CONFIGURED`.
Apple's email may be a private-relay address (`…@privaterelay.appleid.com`) and may be missing on later sign-ins;
Apple is treated as authoritative for relay and `@icloud.com/@me.com/@mac.com` addresses only. Same linking and pre-hijack
rules as Google. Show the button on iOS only (`providers.apple.platforms`).

---------------------------------------------------------------------------------------------------------

## 6. Sessions

### 6.1 `POST /api/v1/auth/refresh`

Body `{ "refreshToken": string }` → `AuthResult` (`isNewUser: false`, fresh MeDTO). Errors: `400` (missing) · `401` with
`details.reason` `INVALID_REFRESH_TOKEN | SESSION_EXPIRED | SESSION_REVOKED | REFRESH_TOKEN_REUSED | ACCOUNT_INACTIVE` → sign out locally.
(Already wired in `src/lib/api/client.ts`.)

### 6.2 `POST /api/v1/auth/logout`

Body `{ "refreshToken"?: string }` + optional bearer token → **204**. Revokes this device's session family using the access
token and/or the refresh token (works even when the access token already expired). Idempotent. (Already wired in `stores/auth.ts`.)

### 6.3 `POST /api/v1/auth/logout-all` (signed in)

Body `{ "keepCurrent"?: boolean }` (default `false`) → `200 { "revokedSessions": 3 }`. `keepCurrent: true` = "Sign out other
devices". Audit `auth.logout_all`.

---------------------------------------------------------------------------------------------------------

## 7. `/api/v1/me` (signed in; every call acts on the session's user only)

### 7.1 `GET /api/v1/me` → `MeDTO`

### 7.2 `PATCH /api/v1/me`

Body (at least one field): `{ "name"?: string (2-80), "cityId"?: uuid, "avatarMediaId"?: uuid | null }` → `MeDTO`.
- `cityId` - a city from `GET /api/v1/meta/config` (ACTIVE or COMING_SOON) → else `400 fields.cityId`.
- `avatarMediaId` - upload first with `POST /api/v1/media` (`kind=AVATAR`); must be your own AVATAR upload → else
  `400 fields.avatarMediaId` ("This photo cannot be used. Please upload it again."). `null` removes the photo. A replaced
  avatar is deleted when nothing else uses it.

### 7.3 `POST /api/v1/me/roles`

Body `{ "role": "CUSTOMER" | "PROFESSIONAL" | "SUPPLIER", "makeActive"?: boolean (default false) }` → `MeDTO`. Idempotent;
`ADMIN` is never self-service (`400`). After adding PROFESSIONAL/SUPPLIER, `onboarding.needsRoleSetup` is `true` → open
`/onboarding/professional` or `/onboarding/supplier` (those flows require a verified phone). Audit `user.role.add`.

### 7.4 `POST /api/v1/me/active-role`

Body `{ "role": "CUSTOMER" | "PROFESSIONAL" | "SUPPLIER" | "ADMIN" }` → `MeDTO`. `403 ROLE_NOT_HELD` when the user lacks the role.
Then route by `activeRole` (CUSTOMER → `/home`, PROFESSIONAL → `/pro/dashboard`, SUPPLIER → `/supplier/dashboard`, ADMIN → `/admin`).

### 7.5 `GET /api/v1/me/sessions?page=&pageSize=` → `Paginated<SessionDTO>` (most recently used first; `current` marks this device)

### 7.6 `DELETE /api/v1/me/sessions/:id` → **204**. Signs that device out (its whole session family; may be the current one).
`404` for unknown ids or other users' sessions. Audit `auth.session.revoke`.

### 7.7 `GET /api/v1/me/identities` → `{ "items": IdentityDTO[] }` (oldest first)

### 7.8 `POST /api/v1/me/identities/google`

Body `{ "idToken" }` → `MeDTO`. Links Google to this account (idempotent for the same Google account). Same verification as §5.1,
but a rejected token is **400** (same `details.reason`), so the app does not mistake it for an expired session.
`409 GOOGLE_ALREADY_LINKED` (that Google account belongs to another user) / `GOOGLE_ALREADY_CONNECTED` (this account already
has a different Google account - remove it first). If the token's email equals the account's unverified email and Google is
authoritative, the email becomes verified. Audit `auth.identity.link`; security email "Google sign-in was added".

### 7.9 `POST /api/v1/me/identities/apple`

Body `{ "identityToken", "nonce"? }` → `MeDTO`. As 7.8 for Apple (`APPLE_ALREADY_LINKED`, `APPLE_ALREADY_CONNECTED`).

### 7.10 `DELETE /api/v1/me/identities/:provider`

`:provider` = `PHONE | EMAIL | GOOGLE | APPLE` (case-insensitive) → `MeDTO`.
- Must leave at least one **verified** sign-in method → `409 LAST_SIGN_IN_METHOD`.
- Professionals, suppliers and admins must keep a verified mobile → `409 PHONE_REQUIRED`.
- `PHONE` clears the verified number (marketplace actions will ask for verification again). `EMAIL` removes the address
  **and the password** (email sign-in goes away). `404` when that method is not connected; `400` for unknown providers.
Side effects: audit `auth.identity.unlink`; security email (to the removed address for EMAIL) + in-app notice.

### 7.11 `POST /api/v1/me/email/change`

Body `{ "email" }` → `{ "pendingEmail": "new@example.com", "expiresAt": "…", "resendAvailableAt": "…" }`. Sends a code to the
**new** address; nothing changes until confirmed. Also used to **add** an email to a phone-only account.
Errors: `409 SAME_EMAIL` · `409 EMAIL_IN_USE` (verified by another account) · `429` · `502` · `503`.

### 7.12 `POST /api/v1/me/email/change/confirm`

Body `{ "code" }` → `MeDTO` with the new, **verified** email (password unchanged). Errors: code errors of §4.4 ·
`409 EMAIL_IN_USE`. If another account had claimed this address **without verifying it**, the address is removed from that
account (it gets an in-app notice). Side effects: audit `auth.email.change`; the **old** (verified) address gets an
"email changed" alert; a first verified email triggers the welcome email.

### 7.13 `DELETE /api/v1/me`

Body `{ "confirm": "DELETE", "reason"?: string (≤ 500) }` → **204** (then sign out locally - all sessions are gone).

Blocked with `409 CONFLICT`, `details.reason = "ACCOUNT_DELETION_BLOCKED"` and the full list:

```json
{ "error": { "code": "CONFLICT", "message": "You have 1 order in progress. Wait until they are delivered or cancelled.",
  "details": { "reason": "ACCOUNT_DELETION_BLOCKED", "blockers": [
    { "code": "ACTIVE_ORDERS", "count": 1, "message": "You have 1 order in progress. Wait until they are delivered or cancelled." },
    { "code": "PAYOUTS_PENDING", "count": 2, "message": "You have earnings that have not been paid out yet. Contact Poday Wala support to settle them before deleting your account." }
  ] } } }
```

Blocker codes: `ADMIN_ACCOUNT`, `ACTIVE_BOOKINGS` (customer or professional), `ACTIVE_ORDERS` (customer or supplier),
`OPEN_PROJECTS`, `OPEN_QUOTATIONS`, `PAYMENTS_IN_PROGRESS`, `REFUNDS_IN_PROGRESS`, `PAYOUTS_PENDING`, `OPEN_COMPLAINTS`.

What deletion does: user → "Deleted user", email/phone/password/avatar/city cleared, status `DELETED`; sign-in identities,
sessions, codes and idempotency records removed; push tokens removed; professional/supplier profiles anonymised ("Deleted
professional" / "Deleted store"), not accepting work, products `ARCHIVED`, sponsored listings cancelled, payout bank details
cleared; addresses, notifications, preferences, saved estimates and cart deleted. **Retained** (anonymised references):
payments, invoices, orders and their delivery snapshots, bookings, reviews, ledger, commissions, settlements, KYC
submissions. A confirmation email goes to the old verified address. The same phone/email can later create a new account.

---------------------------------------------------------------------------------------------------------

## 8. Discovery: `GET /api/v1/auth/providers` (public, cache 60 s)

```json
{
  "phone": { "enabled": true, "testMode": true, "codeLength": 6, "expirySeconds": 300, "resendCooldownSeconds": 60 },
  "email": { "enabled": true, "deliveryAvailable": true, "testMode": true, "codeLength": 6, "codeExpiryMinutes": 15 },
  "google": { "enabled": false, "webClientId": null, "iosClientId": null },
  "apple": { "enabled": true, "platforms": ["ios"] },
  "passwordPolicy": { "minLength": 8, "maxLength": 128, "requiresLetter": true, "requiresNumber": true,
                      "message": "Use at least 8 characters, including a letter and a number." }
}
```

Show Google only when `google.enabled` **and** the app has `EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID` (web/Android) / the iOS client
id (iOS). Show Apple only on iOS when `apple.enabled`. `testMode: true` → "TEST MODE" label on code screens.
(`GET /api/v1/meta/config` keeps its FOUNDATION `features.googleSignIn` flag; prefer this endpoint on auth screens.)

---------------------------------------------------------------------------------------------------------

## 9. Messaging module (internal API for other slices) - `src/modules/messaging/index.ts`

```ts
import { sendSms, sendEmail, renderBrandedEmail } from '../messaging';

await sendSms({ to: '+923001234567', body: 'Poday Wala: your order PW-ORD-7K3D9Q is out for delivery.', purpose?: 'OTP' | 'TRANSACTIONAL' });
// → { provider: 'veevo' | 'twilio' | 'console', providerMessageId, status: 'QUEUED' | 'SENT', acceptedAt, usedFallback, segments, costPkr, attempts }
//   throws 400 (not a PK mobile / empty / > 612 chars), 502 PROVIDER_ERROR (SmsSendError), 503 PROVIDER_NOT_CONFIGURED

const mail = renderBrandedEmail('Your invoice PW-INV-2026-000123', { preheader, heading, paragraphs: ['…'], facts?: [{ label, value }], note? });
await sendEmail({ to, ...mail, tags?: { purpose: 'invoice' }, idempotencyKey?: string, replyTo?: string });
// → { provider: 'resend' | 'smtp' | 'console', messageId }; throws 400 / 502 / 503
```

- Both resolve only after a provider **accepted** the message - never claim delivery.
- Transactional content only (PTA rules: no promotional SMS). Never put passwords, card data or payment secrets in messages.
- Ready templates: `verifyEmailCodeEmail`, `emailChangeCodeEmail`, `passwordResetCodeEmail`, `passwordResetUnavailableEmail`,
  `welcomeEmail`, `securityAlertEmail`, `otpSmsText`. Branding: linen background, forest-green "Poday Wala" serif wordmark,
  plain-text part always included, codes never in subjects.
- `runInBackground(label, task)` - fire-and-forget helper (errors logged) for emails that must not delay a response.
- SMS failover: primary (`SMS_PROVIDER`) → fallback (`SMS_FALLBACK_PROVIDER`) on provider-side failures (timeouts, balance,
  routing, credentials), never on input errors; daily fallback cap `sms.fallbackDailyLimit` (default 200; 0 = never).

### 9.1 Delivery-report webhooks (provider → us)

| Route | Provider setup | Authenticity |
|---|---|---|
| `POST /api/v1/auth/sms/status/twilio` | automatic: messages are sent with `StatusCallback = PUBLIC_API_URL + this path` when `PUBLIC_API_URL` is https and `TWILIO_AUTH_TOKEN` is set | `X-Twilio-Signature` (HMAC-SHA1 with the Auth Token over `PUBLIC_API_URL + path + sorted params`), `AccountSid` must match → else 403; 404 when Twilio is not configured |
| `POST|GET /api/v1/auth/sms/status/veevo/:token` | Veevo dashboard → Manage API → Manage Webhook → `PUBLIC_API_URL/api/v1/auth/sms/status/veevo/<VEEVO_WEBHOOK_TOKEN>` | secret path token (constant-time, 404 on mismatch, URL never logged), message id + recipient must match a stored request, optional `VEEVO_ACCOUNT_ID` check |

Both answer `200` with an empty body (also for unknown messages) and update `OtpRequest.deliveryStatus` forward-only
(QUEUED → SENT → FAILED/UNDELIVERED → DELIVERED; DELIVERED is never downgraded; `deliveredAt` / `deliveryError` set).
The Twilio route must be reachable at exactly the public URL (no path rewriting by proxies), or signatures fail.

---------------------------------------------------------------------------------------------------------

## 10. Security decisions (recorded)

1. **Pre-hijacking protection (ARCHITECTURE §6) with a trojan-identifier guard.** An unverified email on an account is a claim,
   not proof. When someone proves control of that address (Google/Apple token for which the provider is authoritative, or a
   reset code):
   - the account has **no other verified sign-in method** → the prover gets the account: email verified, old password
     invalidated (federated) or replaced (reset), **every existing session revoked**, audit `auth.prehijack_protection`,
     "We secured your account" email;
   - the account **has another verified method** (e.g. a verified phone) → the email proof is **not** allowed to grant access
     (the account may belong to someone who mistyped their email, or carry an attacker's phone): `409
     ACCOUNT_EXISTS_SIGN_IN_REQUIRED` for Google/Apple; no reset code (an explanation email instead) for forgot-password.
   This refines ARCHITECTURE §6, which only described the first case.
2. **Google "authoritative email" rule** (Google's own guidance, google-signin.md §3.5): auto-link only `@gmail.com` addresses or
   Workspace accounts (`hd`); other addresses → `409 GOOGLE_LINK_REQUIRES_SIGN_IN` (link from Account → Security instead).
   Apple: authoritative for private-relay and iCloud domains only.
3. **No account enumeration** on OTP request, login, forgot-password and reset (uniform answers; forgot-password work runs
   in the background). Registration necessarily reports `EMAIL_TAKEN` (rate limited).
4. **Login throttling** is DB-backed (works across instances), keyed per account+IP and per account; unknown emails are
   throttled identically. Thresholds: settings `auth.login.maxFailuresPerAccountIp` (5 / 15 min),
   `auth.login.maxFailuresPerAccount` (20 / 60 min), `auth.login.ipWindowMinutes`, `auth.login.accountWindowMinutes`.
5. **Password change signs out other devices**; reset signs out all of them (ARCHITECTURE §6).
6. **Codes**: OTP HMAC binds request id + phone; email codes bind token id + purpose + address; constant-time compare;
   attempts are committed even when the answer is wrong; verification runs under row locks (single use under concurrency).

---------------------------------------------------------------------------------------------------------

## 11. Contract additions & deviations

- `AuthProvider` gained `APPLE` (additive enum value) and `MeDTO.linkedProviders` may contain `"APPLE"` (ARCHITECTURE §3
  listed PHONE|EMAIL|GOOGLE). Frontend: extend `AuthProvider` in `src/lib/api/types.ts`.
- New endpoints beyond the brief's list: `GET /auth/providers`, `GET /auth/otp/:otpRequestId` (delivery status),
  `POST /me/identities/apple`. `register` returns the extra `emailVerification` field next to the AuthResult fields.
- `EmailTokenPurpose` gained `CHANGE_EMAIL`; `EmailToken` gained `sentAt`, `emailProvider`, `providerMessageId` (all additive).
- New owner-tunable settings (read with defaults, not yet in the admin catalogue): `otp.maxPerPhonePerDay` (10),
  `sms.fallbackDailyLimit` (200), `sms.fallbackCostPerMessagePkr` (unset), `auth.login.*` (§10.4).
- Email delivery webhooks (Resend) are not implemented (optional per messaging.md §3.5; Resend suppresses hard bounces itself).
- SendPK (alternate local SMS aggregator, messaging.md D4) is documented but not implemented; Veevo (primary) and Twilio
  (fallback) are.
- Apple's "Verifying a user" page mentions "JWS E256"; Apple's published keys are RSA/RS256 (checked 2026-11-21) - we verify RS256.

---------------------------------------------------------------------------------------------------------

## 12. Configuration (backend `.env`; see `.env.example` → "AUTH slice")

| Variable | Notes |
|---|---|
| `SMS_PROVIDER` | `veevo` (production primary) · `twilio` · `console` (dev only) |
| `SMS_FALLBACK_PROVIDER` | `twilio` (recommended) · `veevo` · empty |
| `VEEVO_API_KEY`, `VEEVO_SENDER_ID`, `VEEVO_HEADER_ID`, `VEEVO_WEBHOOK_TOKEN`, `VEEVO_ACCOUNT_ID`, `VEEVO_API_BASE_URL` | Veevo Tech SMS API v3 |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_API_KEY_SID`, `TWILIO_API_KEY_SECRET`, `TWILIO_MESSAGING_SERVICE_SID` / `TWILIO_FROM`, `TWILIO_API_BASE_URL` | Twilio Programmable Messaging (geo-permission: Pakistan only) |
| `SMS_HTTP_TIMEOUT_MS` | per provider call (default 10000) |
| `EMAIL_PROVIDER` | `resend` (recommended) · `smtp` · `console` (dev only) |
| `EMAIL_FROM`, `EMAIL_REPLY_TO`, `RESEND_API_KEY`, `RESEND_API_BASE_URL`, `SMTP_HOST/PORT/SECURE/USER/PASSWORD`, `EMAIL_HTTP_TIMEOUT_MS` | email |
| `GOOGLE_WEB_CLIENT_ID` (required for Google), `GOOGLE_IOS_CLIENT_ID`, `GOOGLE_ANDROID_CLIENT_ID` | public client ids (no client secret anywhere) |
| `APPLE_BUNDLE_ID` | default `pk.podaywala.app` outside production; required in production |

Production refuses to boot when the selected SMS/email provider is misconfigured (or "console"). For Apple private-relay
addresses to receive our emails, the sender domain must be registered in Apple Developer → "Sign in with Apple for Email
Communication".
