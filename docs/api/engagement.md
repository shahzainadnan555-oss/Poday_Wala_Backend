# Engagement API (slice ENGAGEMENT)

> **Single-vendor (WS1, 2026-11-24) - wins over the sections below.**
> - **House fan-out** (`notifications/house-fanout.ts`): `notify()` / `notifyMany()` / `notifyTemplate()` addressed to the internal
>   house user deliver to staff instead (category PROJECTS → `PROJECTS` admins + the project's `assignedStaffUserId`; ORDERS →
>   `ORDERS`; PAYMENTS → `FINANCE`; `REVIEW_*` types → `CATALOG`; SUPER_ADMIN always; anything else → nobody), with `data.route`
>   rewritten: `/pro/lead/:id`→`/admin/requests/:id`, `/pro/job/:id`→`/admin/jobs/:id`, `/supplier/order/:id`→`/admin/orders/:id`,
>   `/pro/earnings`, `/supplier/sales`→`/admin/payments`, `/chat/:id`→`/admin/messages/:id` (also `/project/:id`, `/booking/:id`,
>   `/order/:id`, `/reviews…`, `/support/:id`). Staff addressed directly are not notified twice; the house user never gets a row.
> - **Templates** (`notifications/templates.ts`): removed `VERIFICATION_APPROVED/REJECTED`, `PROFESSIONALS_FOUND`, `PROJECT_NO_MATCHES`,
>   `NEW_LEAD`, `SETTLEMENT_PAID`, `SUBSCRIPTION_RENEWAL_DUE`, `SPONSORED_LISTING_ENDED`, `PAYMENT_RECEIVED`. Added
>   `SERVICE_REQUEST_RECEIVED {projectId, projectTitle, targetHours?}`, `SITE_VISIT_SCHEDULED {projectId, projectTitle, visitAt}`,
>   `REQUEST_DECLINED {projectId, projectTitle, reason?}`, `TEAM_ASSIGNED {bookingId, projectTitle, leadFirstName?}` (customer),
>   `NEW_SERVICE_REQUEST {projectId, projectTitle, placeName}`, `JOB_ASSIGNED {bookingId, projectTitle, startsAt?}` (staff, `/admin/...`).
>   Changed params: `QUOTATION_RECEIVED {projectId, projectTitle, quotationId, total?}` → `/quotation/:id`; `QUOTATION_REVISED/WITHDRAWN`,
>   `PROGRESS_UPDATE`, `REVIEW_PROMPT {bookingId}` and `ORDER_*` no longer take professional / supplier names (copy says "Poday Wala" /
>   "your Poday Wala team"); `BOOKING_CANCELLED.audience` is `CUSTOMER | STAFF`. Staff notices (`QUOTATION_ACCEPTED/REJECTED/EXPIRED`,
>   `BOOKING_PAYMENT_RECEIVED`, `CHANGES_REQUESTED`, `MILESTONE_APPROVED`, `COMPLETION_APPROVED`, `NEW_ORDER`,
>   `ORDER_CANCELLED_BY_CUSTOMER`) route to `/admin/jobs/:id`, `/admin/requests/:id`, `/admin/orders/:id`.
> - Messaging (email / SMS) copy says "Poday Wala · Pakistan's landscaping company".

Owner: ENGAGEMENT backend. Modules: `src/modules/notifications`, `src/modules/devices`, `src/modules/addresses`,
`src/modules/estimator`. Contract: `docs/ARCHITECTURE.md` (§2 hard rules, §3 conventions).
Tests: `tests/notifications`, `tests/addresses`, `tests/estimator` (84 tests).

| Group | Endpoints |
|---|---|
| Notifications | `GET /api/v1/notifications` · `GET /api/v1/notifications/unread-count` · `POST /api/v1/notifications/:id/read` · `POST /api/v1/notifications/read-all` · `GET /api/v1/notifications/preferences` · `PUT /api/v1/notifications/preferences` |
| Push tokens | `POST /api/v1/me/push-tokens` · `DELETE /api/v1/me/push-tokens/:token` |
| Addresses | `GET /api/v1/me/addresses` · `POST /api/v1/me/addresses` · `GET /api/v1/me/addresses/:id` · `PATCH /api/v1/me/addresses/:id` · `DELETE /api/v1/me/addresses/:id` · `POST /api/v1/me/addresses/:id/default` |
| Estimator | `GET /api/v1/estimator/calculators` · `GET /api/v1/estimator/products` · `POST /api/v1/estimator/:calculator/estimate` · `POST /api/v1/estimator/saved` · `GET /api/v1/estimator/saved` · `GET /api/v1/estimator/saved/:id` · `DELETE /api/v1/estimator/saved/:id` · `POST /api/v1/estimator/saved/:id/request-quote` |

App screens (ARCHITECTURE.md §8, ENGAGEMENT): `(tabs)/account`, `account/edit`, `account/addresses`, `account/address`,
`notifications`, `account/notification-settings`, `estimate`, `estimate/[calculator]`, `help`.

---------------------------------------------------------------------------------------------------------

## 1. Conventions used by every endpoint here

- **Auth.** `Authorization: Bearer <accessToken>`. Notifications, push tokens, addresses and saved estimates require a
  signed-in user (any role) and only ever touch **the caller's own** rows: someone else's id answers **404** (never 403,
  so existence is not leaked). `POST /estimator/saved/:id/request-quote` additionally requires the **CUSTOMER** role
  (403 otherwise). The estimator's calculators, product picker and estimate are **public**; on them a present but
  invalid/expired token is still **401** so the app refreshes it.
- **Errors.** `{ "error": { "code", "message", "details?" } }`; `message` is safe to show. Validation errors are
  `400 VALIDATION_ERROR` with `details.fields` (`{ "contactPhone": "Enter a valid Pakistani mobile number, e.g. 0300 1234567." }`).
  Codes used here: `VALIDATION_ERROR` 400, `UNAUTHORIZED` 401, `FORBIDDEN` 403, `NOT_FOUND` 404, `CONFLICT` 409,
  `RATE_LIMITED` 429 (`details.retryAfterSeconds` + `Retry-After` header). Unknown body/query keys are ignored.
- **Pagination.** `page` (1-based, default 1), `pageSize` (default 20, max 100) → `{ items, page, pageSize, total, hasMore }`.
- **Money** = whole PKR integers (`amount: 40800` → "Rs 40,800"). **IDs** are UUIDv7. **Dates** are ISO-8601 UTC
  strings (display in Asia/Karachi). Phones are E.164 `+923XXXXXXXXX`.
- **Per-user rate limits** (on top of the global 300 requests/min/IP): notifications `read-all` 30/min, `:id/read`
  120/min, `PUT preferences` 30/min · push tokens 30/min · address writes 60/min · estimator products 120/min,
  estimate 60/min, save/delete 30/min, request-quote 20/hour.

---------------------------------------------------------------------------------------------------------

## 2. Notifications

### 2.1 `NotificationDTO`

```ts
type NotificationCategory = 'ACCOUNT' | 'PROJECTS' | 'ORDERS' | 'PAYMENTS' | 'AI' | 'PROMOTIONS';

interface NotificationDTO {
  id: string;
  type: string;                 // UPPER_SNAKE_CASE, e.g. "QUOTATION_RECEIVED" (see §2.9)
  category: NotificationCategory;
  title: string;
  body: string;
  route: string | null;         // in-app route to open on tap, always starts with "/" - use ONLY this
  data: Record<string, unknown>; // context ids, e.g. { projectId } (the raw route is not repeated here)
  read: boolean;
  readAt: string | null;
  createdAt: string;
}
```

Routes are app routes of ARCHITECTURE.md §8, e.g. `/project/<id>/compare`, `/order/<id>`, `/pay/<paymentId>`,
`/booking/<id>`, `/design/<sessionId>`, `/chat/<conversationId>`, `/pro/job/<bookingId>`, `/supplier/order/<id>`,
`/review/new?bookingId=<id>`, `/account/security`. `route` is `null` when there is nothing to open (or when a stored
value was not a safe in-app path) - then just mark the notification read.

### 2.2 `GET /api/v1/notifications` *(auth)*

Query: `page`, `pageSize`, `unreadOnly` (`true`/`false`), `category` (`NotificationCategory`). Newest first.

```json
200 {
  "items": [
    {
      "id": "01a1ff6f-...", "type": "QUOTATION_RECEIVED", "category": "PROJECTS",
      "title": "New quotation", "body": "Rawal Paving Works sent a quotation for \"Driveway\". Compare quotations side by side.",
      "route": "/project/01a1ff6f-750e-74cf-b989-6d3acb0bdf3d/compare", "data": { "projectId": "01a1ff6f-750e-..." },
      "read": false, "readAt": null, "createdAt": "2026-11-21T19:20:11.512Z"
    }
  ],
  "page": 1, "pageSize": 20, "total": 3, "hasMore": false,
  "unreadCount": 3
}
```

`unreadCount` is the user's total unread count (all categories), handy for the bell badge. Errors: 400 (bad
`category` / paging), 401.

### 2.3 `GET /api/v1/notifications/unread-count` *(auth)*

```json
200 { "count": 3, "byCategory": { "ACCOUNT": 0, "PROJECTS": 3, "ORDERS": 0, "PAYMENTS": 0, "AI": 0, "PROMOTIONS": 0 } }
```

### 2.4 `POST /api/v1/notifications/:id/read` *(auth)*

No body. Marks one notification read; idempotent (the first `readAt` is kept). → `200 NotificationDTO`.
Errors: 400 (`id` not a UUID), 404 `NOT_FOUND` "This notification no longer exists." (also for another user's id).

### 2.5 `POST /api/v1/notifications/read-all` *(auth)*

Body (optional): `{ "category"?: NotificationCategory }` - only that category when given.

```json
200 { "updated": 2, "unreadCount": 1 }
```

### 2.6 `GET /api/v1/notifications/preferences` *(auth)*

```ts
interface ChannelFlags { push: boolean; email: boolean; sms: boolean; inApp: boolean }
interface NotificationPreferenceDTO extends ChannelFlags {
  category: NotificationCategory;
  label: string;          // "Projects & bookings"
  description: string;
  supported: ChannelFlags; // channels the category can use at all - hide/disable the others
  locked: ChannelFlags;    // channels that are always on - show them on but disabled
}
interface NotificationPreferencesDTO {
  categories: NotificationPreferenceDTO[];   // order: ACCOUNT, PROJECTS, ORDERS, PAYMENTS, AI, PROMOTIONS
  channels: {
    push: { activeDevices: number };                                  // devices registered for push
    email: { address: string | null; verified: boolean; enabled: boolean };  // enabled = owner switch
    sms: { phone: string | null; verified: boolean; enabled: boolean };
  };
}
```

Defaults (no stored row): push **on**, email **on**, SMS **off**, in-app **on**.

| Category | Label | Supported | Locked (always on) |
|---|---|---|---|
| `ACCOUNT` | Account & security | push, email, in-app | in-app, email |
| `PROJECTS` | Projects & bookings | push, email, SMS, in-app | - |
| `ORDERS` | Orders & deliveries | push, email, SMS, in-app | - |
| `PAYMENTS` | Payments & payouts | push, email, SMS, in-app | - |
| `AI` | AI garden designer | push, in-app | - |
| `PROMOTIONS` | Offers & news | push, in-app (never SMS - PTA rules) | - |

UI hints: show SMS toggles as "SMS alerts for important updates"; when `channels.sms.verified` is false, explain that
SMS needs a verified mobile number (link `/onboarding/verify-phone`); when `channels.email.verified` is false, email
alerts are not sent until the email is verified (`/account/security`). `enabled: false` means the owner switched that
channel off for everyone (show the toggle disabled with "Not available right now").

```json
200 {
  "categories": [
    { "category": "ACCOUNT", "label": "Account & security", "description": "Sign-in alerts, verification results and changes to your account. In-app and email notices cannot be turned off.",
      "push": true, "email": true, "sms": false, "inApp": true,
      "supported": { "push": true, "email": true, "sms": false, "inApp": true },
      "locked": { "push": false, "email": true, "sms": false, "inApp": true } },
    { "category": "PROJECTS", "label": "Projects & bookings", "description": "Quotations, bookings, work progress and messages about your projects.",
      "push": true, "email": true, "sms": false, "inApp": true,
      "supported": { "push": true, "email": true, "sms": true, "inApp": true },
      "locked": { "push": false, "email": false, "sms": false, "inApp": false } }
  ],
  "channels": {
    "push": { "activeDevices": 0 },
    "email": { "address": "sample.customer-ayesha@demo.podaywala.local", "verified": true, "enabled": true },
    "sms": { "phone": "+923000000101", "verified": true, "enabled": true }
  }
}
```

### 2.7 `PUT /api/v1/notifications/preferences` *(auth)*

Body: `{ "categories": [{ "category": NotificationCategory, "push"?: boolean, "email"?: boolean, "sms"?: boolean, "inApp"?: boolean }] }`
(1-6 entries, each category at most once). Channels you omit keep their current value. → `200 NotificationPreferencesDTO`.

```json
PUT { "categories": [{ "category": "PAYMENTS", "sms": true }, { "category": "PROMOTIONS", "push": false }] }
```

Errors: `400 VALIDATION_ERROR` when turning ON an unsupported channel (`fields["categories.0.sms"] = "SMS is not available for Offers & news."`)
or OFF a locked one (`"In-app notices for Account & security cannot be turned off."`), duplicate categories, bad values.

### 2.8 Push notifications in the app (payload & behaviour)

- Push is sent through the Expo Push Service to every **active** token of the user (§3) when the category's `push`
  preference is on. **Web and Expo Go cannot receive push** - register tokens only in development/production builds
  on Android/iOS (`Platform.OS !== 'web'`).
- Message: `title`, `body` (≤ 240 characters; the in-app notification keeps the full text), `sound: "default"`,
  `priority` (`high` for time-sensitive account/projects/orders/payments events; `normal` for AI, promotions and
  low-urgency updates such as progress updates or review prompts), `badge` = the user's unread
  in-app count (iOS), `channelId: "default"` (Android - **the app must create the `default` notification channel at
  start-up**, e.g. expo-notifications config plugin `defaultChannel: "default"`), promotions expire after 24 h.
- `data`: `{ "notificationId": string | null, "route": string | null, "type": string, "category": NotificationCategory }`.
  On tap: `router.push(data.route)` when it starts with `/`, and mark `notificationId` read
  (`POST /notifications/:id/read`). `notificationId` is `null` when the user turned in-app off for that category.
- Lock screens and Expo can see push text: notifications never contain OTPs, passwords, payment-account details or
  chat message text.

### 2.9 Backend contract for other modules (no HTTP)

`src/modules/notifications/service.ts` (signatures of ARCHITECTURE.md §5 unchanged):

```ts
notify({ userId, type, title, body, data?: { route?, ...ids }, category?: NotificationCategory }): Promise<string | null>
notifyMany(userIds, { type, title, body, data?, category? }): Promise<number>
notifyTemplate(type, userId, params, { data? }?): Promise<string | null>        // typed params per type
notifyTemplateMany(type, userIds, params, { data? }?): Promise<number>
flushNotificationDeliveries(): Promise<void>                                     // tests: wait for push/email/SMS
```

- Never throws into the caller; call **after** your transaction commits. Returns in-app ids/counts (null/0 when the
  user turned in-app off for the category; push/email/SMS can still go out).
- Recipients that do not exist or are DELETED are skipped. `type` is normalised to UPPER_SNAKE_CASE.
- In-app rows are stored synchronously; push, email and SMS run in the background (they never delay the response).
- **Channel rules:** in-app unless turned off (ACCOUNT always); push per preference; **email** only for the
  catalogued critical types below (verified address, category preference on, owner switch `notifications.emailEnabled`);
  **SMS** only for catalogued critical transactional types (verified mobile, user opted in for the category, owner
  switch `notifications.smsEnabled`; one GSM-7 segment: `"Poday Wala: <title>. <body>"`). The policy is looked up by
  `type`, so a module calling `notify()` with e.g. `PAYMENT_SUCCEEDED` gets the same channels as `notifyTemplate`.
  `SECURITY_*` alerts are never emailed here (the AUTH module emails them itself).

Catalogue (`src/modules/notifications/templates.ts`; ✉ = email, 📱 = SMS):

| Type | Category | Extra channels | Route | Params |
|---|---|---|---|---|
| `VERIFICATION_APPROVED` | ACCOUNT | ✉ | `/pro/dashboard` · `/supplier/dashboard` | `audience` |
| `VERIFICATION_REJECTED` | ACCOUNT | ✉ | `/pro/verification` · `/supplier/verification` | `audience, reason` |
| `PROFESSIONALS_FOUND` | PROJECTS | | `/project/<projectId>` | `projectId, projectTitle, count` |
| `PROJECT_NO_MATCHES` | PROJECTS | | `/project/<projectId>` | `projectId, projectTitle` |
| `QUOTATION_RECEIVED` | PROJECTS | ✉ | `/project/<projectId>/compare` | `projectId, projectTitle, professionalName` |
| `QUOTATION_REVISED` | PROJECTS | | `/quotation/<quotationId>` | `quotationId, projectTitle, professionalName` |
| `QUOTATION_WITHDRAWN` | PROJECTS | | `/project/<projectId>` | `projectId, projectTitle, professionalName` |
| `BOOKING_SCHEDULED` | PROJECTS | | `/booking/<bookingId>` | `bookingId, projectTitle, startsAt` |
| `JOB_STARTED` | PROJECTS | | `/booking/<bookingId>` | `bookingId, projectTitle` |
| `PROGRESS_UPDATE` | PROJECTS | | `/booking/<bookingId>` | `bookingId, projectTitle, professionalName` |
| `MILESTONE_SUBMITTED` | PROJECTS | | `/booking/<bookingId>` | `bookingId, milestoneTitle` |
| `MILESTONE_PAYMENT_DUE` | PROJECTS | ✉ | `/booking/<bookingId>` | `bookingId, milestoneTitle, amount` |
| `JOB_COMPLETED` | PROJECTS | ✉ | `/booking/<bookingId>` | `bookingId, projectTitle` |
| `BOOKING_CANCELLED` | PROJECTS | ✉ 📱 | `/booking/<id>` (customer) · `/pro/job/<id>` | `bookingId, projectTitle, audience, reason?` |
| `REVIEW_PROMPT` | PROJECTS | | `/review/new?bookingId=<id>` | `bookingId, professionalName` |
| `NEW_MESSAGE` | PROJECTS | | `/chat/<conversationId>` | `conversationId, senderName` |
| `NEW_LEAD` | PROJECTS | | `/pro/lead/<projectId>` | `projectId, projectTitle, placeName` |
| `QUOTATION_ACCEPTED` | PROJECTS | ✉ 📱 | `/pro/job/<bookingId>` | `bookingId, projectTitle` |
| `QUOTATION_REJECTED` | PROJECTS | | `/pro/lead/<projectId>` | `projectId, projectTitle` |
| `QUOTATION_EXPIRED` | PROJECTS | | `/pro/lead/<projectId>` | `projectId, projectTitle` |
| `BOOKING_PAYMENT_RECEIVED` | PROJECTS | ✉ 📱 | `/pro/job/<bookingId>` | `bookingId, projectTitle` |
| `CHANGES_REQUESTED` | PROJECTS | | `/pro/job/<bookingId>` | `bookingId, projectTitle` |
| `MILESTONE_APPROVED` | PROJECTS | | `/pro/job/<bookingId>` | `bookingId, milestoneTitle` |
| `COMPLETION_APPROVED` | PROJECTS | | `/pro/job/<bookingId>` | `bookingId, projectTitle` |
| `ORDER_CONFIRMED` · `ORDER_OUT_FOR_DELIVERY` · `ORDER_DELIVERED` | ORDERS | | `/order/<orderId>` | `orderId, orderRef, supplierName` |
| `ORDER_CANCELLED` | ORDERS | ✉ 📱 | `/order/<orderId>` | `orderId, orderRef, supplierName, reason, refundAmount?` |
| `ORDER_REFUND_PENDING` | ORDERS | ✉ | given `route` | `orderGroupId, route` |
| `NEW_ORDER` (supplier) | ORDERS | ✉ 📱 | `/supplier/order/<orderId>` | `orderId, orderRef, total` |
| `ORDER_CANCELLED_BY_CUSTOMER` (supplier) | ORDERS | ✉ | `/supplier/order/<orderId>` | `orderId, orderRef` |
| `PAYMENT_SUCCEEDED` | PAYMENTS | ✉ 📱 | `/pay/<paymentId>` | `paymentId, amount, methodLabel, description` |
| `PAYMENT_FAILED` | PAYMENTS | | `/pay/<paymentId>` | `paymentId, description` |
| `PAYMENT_RECEIVED` (payee) | PAYMENTS | | `/pro/earnings` · `/supplier/sales` | `amount, description, audience` |
| `REFUND_COMPLETED` | PAYMENTS | ✉ 📱 | `/pay/<paymentId>` | `paymentId, amount, description, refundRef` |
| `SETTLEMENT_PAID` | PAYMENTS | ✉ 📱 | `/pro/statements` · `/supplier/statements` | `amount, reference, audience` |
| `SUBSCRIPTION_RENEWAL_DUE` | PAYMENTS | ✉ | `/plans?audience=<audience>` | `planName, audience, endsAt` |
| `AI_DESIGN_READY` · `AI_DESIGN_FAILED` | AI | | `/design/<sessionId>` | `sessionId` |
| `SPONSORED_LISTING_ENDED` | PROMOTIONS | | `/promote` | `listingId` |
| `CART_REMINDER` | PROMOTIONS | | `/cart` | `itemCount, firstItemName` (sent by the `notifications.cartReminders` job, §2.10) |

Also sent directly with `notify()` (in-app + push): `ORDER_PLACED` (ORDERS, customer, after a checkout is paid -
`/order/<id>` for one supplier, `/orders?groupId=<groupId>` for several; COMMERCE `orders/payment-handler.ts`).

Any other `type` (e.g. `SECURITY_*`, `ORDER_PROCESSING`, `PAYMENT_EXPIRED`) gets in-app + push only, with the
category's priority.

**Delivery bookkeeping** (internal, not in DTOs): `Notification.pushStatus` = `SENT` (Expo accepted ≥ 1 device),
`FAILED` (`pushError` = Expo error code, e.g. `DeviceNotRegistered`, `EXPO_HTTP_503`, `INTERRUPTED`) or `SKIPPED`
(`PUSH_DISABLED`, `PREFERENCE_OFF`, `NO_ACTIVE_DEVICE`). "ok" tickets are stored as `PushTicket` rows; the
**`notifications.pushReceipts`** job (every 5 min) checks receipts 15 min - 24 h after sending (chunks of 300),
deactivates tokens on `DeviceNotRegistered` (unless the app re-registered the token after the push), logs
`InvalidCredentials` / `MismatchSenderId` as operational errors (FCM/APNs credentials in EAS), marks a notification
FAILED when all of its receipts failed, expires tickets without receipt after 24 h, deletes tickets after 3 days and
turns deliveries stuck for 30 minutes into `FAILED`/`INTERRUPTED`.

### 2.10 Abandoned-cart reminders (job `notifications.cartReminders`, every 15 min)

`src/modules/notifications/cart-reminders.ts`. A customer whose cart (with at least one purchasable product) has not
changed for `CART_REMINDER_DELAY_MINUTES` (env, default **180**, 15-10080; `CART_REMINDERS_ENABLED=false` turns it off)
gets ONE `CART_REMINDER` notification (category PROMOTIONS, so preferences apply; never email/SMS). Dedupe
(`CartReminder` row per cart): the cart is looked at again only after it changed (`Cart.updatedAt` - bumped by every cart
mutation - or a newer checkout), never twice for the same contents (sha256 fingerprint of `productId:quantity` lines),
at most one reminder per user per 24 h, carts idle for more than 7 days are ignored, ACTIVE users only, 200 carts per run.

---------------------------------------------------------------------------------------------------------

## 3. Push tokens - `/api/v1/me/push-tokens`

### 3.1 `POST /api/v1/me/push-tokens` *(auth)*

Body:

| Field | Type | Rules |
|---|---|---|
| `token` | string | Expo push token from `getExpoPushTokenAsync({ projectId })`: `ExponentPushToken[…]` or `ExpoPushToken[…]` (8-160 chars of `A-Z a-z 0-9 _ -` inside the brackets) |
| `platform` | `"android"` \| `"ios"` | case-insensitive; web is rejected (web cannot receive Expo push) |
| `deviceId` | string? | ≤ 200 chars, a stable id of this installation chosen by the app (optional) |

→ **201** (new token) or **200** (already known: refreshed) with `PushTokenDTO`:

```json
201 { "id": "01a1ff95-b0e0-7151-94f5-121af4ff3750", "platform": "android", "deviceId": null, "active": true,
      "tokenPreview": "ExponentPushToken[enga…9362]", "lastSeenAt": "2026-11-21T19:29:22.650Z", "createdAt": "2026-11-21T19:29:22.656Z" }
```

Behaviour: upsert by token. A token stored for **another account** is **reassigned** to the caller (the device now
belongs to this account) and reactivated; pending receipts of the old owner are dropped. The token is linked to the
caller's **current session family**, so signing out on that device stops its pushes. Older active tokens of the same
user with the same `deviceId` are deactivated (`REPLACED`, e.g. after a reinstall). At most **10** active tokens per
user (the least recently registered are deactivated). The full token is never echoed back.

Errors: 400 `fields.token` "This is not a valid Expo push token.", `fields.platform` "Push notifications are available
on Android and iOS only."; 401.

**App integration:** after every sign-in **and** at every app start while signed in (cheap; it re-links the device
to the current session and keeps `lastSeenAt` fresh), on Android/iOS builds only: create the Android channel
`default`, ask permission, `getExpoPushTokenAsync({ projectId })`, then POST it. Re-POST when `addPushTokenListener`
fires. Skip silently on web / Expo Go.

### 3.2 `DELETE /api/v1/me/push-tokens/:token` *(auth)*

`:token` URL-encoded (`encodeURIComponent`). Deletes the token if it belongs to the caller → **204**; also 204 when it
does not exist or belongs to someone else (idempotent, reveals nothing). Call it right **before** signing out.

### 3.3 Sign-out handling (server side)

Even if the app cannot call DELETE, tokens stop receiving pushes when their device signs out:
- `auth.sessionRevoked` (logout, refresh-token reuse, session revoked in Account → Security) → tokens registered by
  that session family are deactivated (`deactivatedReason: "SIGNED_OUT:<reason>"`);
- `auth.allSessionsRevoked` (logout everywhere, password reset/change, account protection) → every token of the user
  except the device that stayed signed in.

Exported for the AUTH slice (`src/modules/devices/service.ts`, idempotent, accept an optional transaction client):
`deactivateTokensForSession(sessionId, reason?, db?)`, `deactivateTokensForSessionFamily(userId, familyId, reason?, db?)`,
`deactivateTokensForUser(userId, { exceptSessionId?, reason? }?, db?)`.

---------------------------------------------------------------------------------------------------------

## 4. Addresses - `/api/v1/me/addresses` *(auth, own addresses only)*

### 4.1 `AddressDTO`

```ts
interface AddressDTO {
  id: string;
  label: string | null;            // "Home", "Office", "Farmhouse"
  contactName: string;
  contactPhone: string;            // E.164 "+923001234567"
  contactPhoneDisplay: string;     // "0300 1234567"
  line1: string;                   // house / street
  line2: string | null;
  cityId: string;
  areaId: string | null;
  city: { id: string; name: string; slug: string; status: 'ACTIVE' | 'COMING_SOON' | 'INACTIVE'; province: { name: string; code: string } };
  area: { id: string; name: string; slug: string } | null;
  postalCode: string | null;       // 5 digits
  lat: number | null;
  lng: number | null;
  notes: string | null;            // delivery instructions
  isDefault: boolean;
  serviceable: boolean;            // city is ACTIVE → checkout / project requests can use it
  formatted: string;               // "House 5, Street 12, F-7, Islamabad"
  createdAt: string;
  updatedAt: string;
}
```

Rules (ARCHITECTURE.md §2 rule 1 - Pakistan only):
- `cityId` must be a city of our `City` table that is **ACTIVE or COMING_SOON** (COMING_SOON addresses can be saved;
  `serviceable: false` - checkout answers `CITY_NOT_SERVED` there). INACTIVE/unknown cities → 400.
- `areaId` (optional) must be an active area **of that city** (pick from `GET /api/v1/locations/cities/:id/areas`).
- `contactPhone`: Pakistani **mobile** number in any accepted format (`03001234567`, `3001234567`, `+923001234567`,
  `923001234567`, spaces/dashes allowed) → stored E.164.
- `lat`/`lng`: both or neither, inside Pakistan (lat 23.5-37.2, lng 60.5-78.0).
- At most **20** addresses per user; exactly **one default** while any exist: the first address becomes the default,
  making another one default unsets the previous one, deleting the default promotes the most recently updated
  remaining address. Concurrent requests are serialised per user.
- Deleting an address never breaks orders or projects (they keep their own snapshot / text).

### 4.2 `GET /api/v1/me/addresses`

Query `page`, `pageSize` → `{ items: AddressDTO[], page, pageSize, total, hasMore }`, default first, then most recently
updated (one page of 20 always holds all addresses).

### 4.3 `POST /api/v1/me/addresses`

| Field | Type | Rules |
|---|---|---|
| `label` | string? | ≤ 40 |
| `contactName` | string | 2-100 |
| `contactPhone` | string | Pakistani mobile (see above) |
| `line1` | string | 3-200 |
| `line2` | string? | ≤ 200 |
| `cityId` | uuid | see rules |
| `areaId` | uuid? \| null | area of the city |
| `postalCode` | string? | `^\d{5}$` |
| `lat`, `lng` | number? | both or neither, inside Pakistan |
| `notes` | string? | ≤ 500 |
| `isDefault` | boolean? | true → becomes the default |

```json
POST { "label": "Home", "contactName": "Ayesha Khan", "contactPhone": "0300 1234567", "line1": "House 5, Street 12",
       "cityId": "<islamabad>", "areaId": "<f-7>", "postalCode": "44000" }
201 { "id": "…", "label": "Home", "contactName": "Ayesha Khan", "contactPhone": "+923001234567", "contactPhoneDisplay": "0300 1234567",
      "line1": "House 5, Street 12", "line2": null, "cityId": "…", "areaId": "…",
      "city": { "id": "…", "name": "Islamabad", "slug": "islamabad", "status": "ACTIVE", "province": { "name": "Islamabad Capital Territory", "code": "ICT" } },
      "area": { "id": "…", "name": "F-7", "slug": "f-7" }, "postalCode": "44000", "lat": null, "lng": null, "notes": null,
      "isDefault": true, "serviceable": true, "formatted": "House 5, Street 12, F-7, Islamabad",
      "createdAt": "…", "updatedAt": "…" }
```

Errors (400 `VALIDATION_ERROR` + `details.fields`): `cityId` "Choose a city from the list." · `areaId` "Choose an area
from the list." / "This area is not in the selected city." · `contactPhone` "Enter a valid Pakistani mobile number, e.g.
0300 1234567." · `lat`/`lng` "This location is outside Pakistan." / "Send both latitude and longitude, or neither." ·
`postalCode` "Pakistani postal codes have 5 digits." · 409 `CONFLICT` "You can save up to 20 addresses. Delete one you
no longer use first."

### 4.4 `GET /api/v1/me/addresses/:id` → `AddressDTO` (404 "This address no longer exists.")

### 4.5 `PATCH /api/v1/me/addresses/:id`

Same fields as POST, all optional. Omitted = unchanged; `null` or `""` **clears** optional fields (`label`, `line2`,
`areaId`, `postalCode`, `lat`+`lng`, `notes`). Changing `cityId` without sending `areaId` clears the old area (it
belongs to the previous city). `isDefault: true` makes it the default; `isDefault: false` on the current default is
400 ("Choose another address as your default instead.") - use `POST /:id/default` on another address. → `200 AddressDTO`.

### 4.6 `DELETE /api/v1/me/addresses/:id` → 204 (404 when not yours / gone)

### 4.7 `POST /api/v1/me/addresses/:id/default` → `200 AddressDTO` (idempotent)

Navigation contract: add/edit screen is `/account/address?id=&returnTo=` (ARCHITECTURE.md §8).

---------------------------------------------------------------------------------------------------------

## 5. Cost estimator - `/api/v1/estimator`

### 5.1 How estimates work (ARCHITECTURE.md §2 rules 5 and 6)

- Every priced line has a real source: **`SUPPLIER_PRICE`** (the selected product's current price, and its supplier's
  delivery charges) or **`RATE_CARD`** (an active admin-managed rate card). Nothing else is ever priced.
- If a source is missing, the line is **left out** and explained in **`missing`** - never replaced by a guess. With no
  data at all the result has `lines: []`, `total: 0` and `status: "NO_PRICING_DATA"`: show the `missing` messages
  (e.g. "Not enough pricing data for paver laying in Lahore yet, so it is not included.") instead of a total.
- **Rate cards per city:** a card for the city wins over an all-cities card; all-cities cards apply to **ACTIVE** cities
  only (COMING_SOON cities only use their own cards); ADMIN cards win over DEMO cards. Line notes say which one was
  used ("Poday Wala rate for Islamabad" / "…for all active cities") plus the card's own notes.
- **Wastage** (`wastagePercent`, AppSetting `estimator.wastagePercent`, default 5) is added to material quantities
  measured by area, length or volume. Counted items (plants, lights, sprinkler heads, kits, truckloads) get none.
- **Unit conversions:** sq ft ↔ sq m (1 sq m = 10.7639 sq ft), feet ↔ metres, cu ft ↔ cu m (35.3147), litres
  (1 cu ft = 28.3168 l). Products sold **per piece** use the listing's specs: "Pieces per sq ft", "Coverage …",
  "Coverage per piece …", or the piece size "Size: 60 x 60 cm" / "200 x 100 x 60 mm" (first two numbers); edging per
  piece uses "Length: 2 ft"; bags and truckloads use a stated volume ("Load: Approx. 300 cubic ft", "Volume: 50 litres").
  Loose stone sold by weight (per bag/kg) uses a typical bulk density of **45 kg per cubic foot** (≈ 1,600 kg/m³) -
  stated in `assumptions`. Specs without explicit units are not used.
- **Rounding:** material quantity → product unit → whole units for count-type units (pieces, bags, plants,
  truckloads) → **up** to the supplier's order grid (`minOrderQty + k × stepQty`, exactly what checkout accepts; notes
  say "Rounded up to the supplier's order step of 10 sq ft" / "Raised to the supplier's minimum order …"). Labour
  quantity = measured quantity (no wastage; 3 decimals for area/length/volume, whole numbers for counts).
  `amount = round-half-up(rate × quantity)` in whole PKR, raised to the rate card's `minCharge` ("Minimum charge of
  Rs 10,000 applies"). `subtotal = Σ amounts`; `total = subtotal` (no tax, margin or contingency is ever added).
- **Delivery** (per supplier, as at checkout): the supplier's area fee once when any line uses `SUPPLIER_AREA_FEE`
  (needs a whole-city delivery area, or the request's `areaId`), plus per-line charges (`FIXED_PER_LINE`, `PER_UNIT`);
  `FREE` lines add 0. A supplier that only delivers to some areas of the city needs `areaId`, otherwise
  `DELIVERY_FEE_UNKNOWN`.
- **Honest labels:** results carry `label: "INDICATIVE_ESTIMATE"` and the `disclaimer` (show both). Lines from
  opt-in demo data have `isSample: true` (show "Sample"); `containsSampleData` is true when any line does. Stock,
  maximum-order and minimum-order limits are reported as line notes, not hidden.

`disclaimer` (constant): *"Indicative estimate based on listed supplier prices and Poday Wala rate cards - final
prices come from professional quotations after a site visit."*

### 5.2 `GET /api/v1/estimator/calculators` *(public)*

Query: `cityId?` - when given, each rate card says whether the city has it (`available`), so the form can warn up front.

```ts
interface InputFieldDTO {
  key: string;
  type: 'area' | 'number' | 'integer' | 'boolean' | 'select' | 'items';
  label: string; help?: string; required: boolean; default?: unknown;
  min?: number; max?: number; step?: number; unit?: string;          // display unit: "inches", "ft", "truckloads", "days"
  options?: Array<{ value: string; label: string }>;                  // select
  visibleWhen?: { input: string; equals: unknown };                   // show only when another input has that value
}
interface ProductSlotDTO {
  key: 'main' | 'soil' | 'sprinkler' | 'plant';
  label: string;
  field: 'productId' | 'inputs.soilProductId' | 'inputs.sprinklerProductId' | 'inputs.items[].productId';
  required: false;          // material prices are only included when a product is chosen
  optional: boolean;        // true: leaving it empty is normal (no "missing" entry)
  quantityBasis: Array<'AREA' | 'LENGTH' | 'VOLUME' | 'COUNT' | 'LOAD'>;
  supportedUnits: string[]; // unit codes the product picker accepts for this slot
  visibleWhen?: { input: string; equals: unknown };
  help: string;
}
interface CalculatorDTO {
  key: CalculatorKey; label: string; description: string;
  icon: string;             // lucide icon name
  imageKey: string;         // frontend photo key, "category.<slug>"
  categorySlug: string;
  inputs: InputFieldDTO[];
  productSlots: ProductSlotDTO[];
  rateCards: Array<{ key: string; label: string; usedFor: string; available: boolean | null }>;
  notes: string[];
}
200 { items: CalculatorDTO[]; wastagePercent: number; currency: 'PKR'; disclaimer: string;
      city: { id: string; name: string; status: CityStatus } | null }
```

`type: "area"` value shape (used as `inputs.area`):
`{ "mode": "AREA", "value": 450, "unit": "SQ_FT" | "SQ_M" }` or `{ "mode": "DIMENSIONS", "length": 30, "width": 15, "unit": "FT" | "M" }`
(1 - 1,000,000 sq ft). `type: "items"` (plants): `[{ "productId": uuid, "quantity": integer 1-10,000 }]`, 1-30 items,
each product once.

Calculators (`CalculatorKey`, display order):

| Key | Label | `inputs` (defaults) | Product slots | Rate cards |
|---|---|---|---|---|
| `pavers` | Pavers | `area`*, `installation` (true), `groundPreparation` (false), `transport` (false), `transportLoads` (1, 1-50) | `main` → `productId`: pavers (interlocking, concrete, decorative, natural stone) per sq ft / sq m / piece | `paver_installation`, `ground_leveling`, `material_transport` |
| `tiles` | Outdoor tiles | `area`*, `installation` (true), `transport`, `transportLoads` | `main`: outdoor/anti-slip/porcelain/ceramic/stone/patio/rooftop/poolside tiles per sq ft / sq m / piece | `tile_installation`, `material_transport` |
| `plants` | Plants | `items`*, `installation` (true) | `plant` → `inputs.items[].productId`: indoor/outdoor/decorative/flowering plants, trees, shrubs, hedges, hanging plants per plant / piece. **Top-level `productId` is rejected.** | `plant_installation` |
| `grass` | Lawn & grass | `area`*, `installation` (true), `groundPreparation` (false), `soilFilling` (false), `soilDepthInches` (3, 0.5-24), `soilProductId`, `transport`, `transportLoads` | `main`: lawn grass / artificial grass per sq ft / sq m; `soil` → `inputs.soilProductId`: soil, compost, soil delivery per cu ft or per bag/truckload with stated volume | `grass_installation`, `ground_leveling`, `soil_filling` (per cu ft), `material_transport` |
| `irrigation` | Irrigation | `system`* (`DRIP`\|`SPRINKLER`, default DRIP), `pipeLengthFt` (required for DRIP), `sprinklerPoints` (required for SPRINKLER, 1-1000), `sprinklerProductId`, `installation` (true) | `main`: drip / pipes / watering systems per running ft or per piece with stated length; `sprinkler` → `inputs.sprinklerProductId`: sprinkler heads per piece | `drip_irrigation_installation`, `sprinkler_installation` (per point) |
| `lighting` | Garden lighting | `lightCount`* (1-500), `installation` (true) | `main`: outdoor / solar lights per piece | `light_installation` |
| `decorative-stones` | Decorative stones | `area`*, `depthInches` (2, 0.5-12), `installation` (true), `transport`, `transportLoads` | `main`: decorative stones, gravel per cu ft, bag, kg, truckload (stated volume) or per sq ft | `decorative_stone_installation`, `material_transport` |
| `structures` | Pergolas & gazebos | `structureType`* (`PERGOLA`\|`GAZEBO`), `area`* (footprint of one), `units` (1, 1-10), `installation` (true) | `main` (optional kit per piece) | `pergola_installation`, `gazebo_installation` (per sq ft, per gazebo or per project) |
| `material-carriage` | Material carriage | `loads`* (1-100), `transport` (true), `labourDays` (0, 0-60) | `main` (optional): sand / gravel / soil delivery per truckload | `material_transport`, `labour_day` |

(* = required.) Rate card keys are fixed (admins create cards with these keys; `gazebo_installation` is new - none
exists in the demo data, so gazebo estimates report it as missing until an admin adds one).

### 5.3 `GET /api/v1/estimator/products` *(public)* - product picker

Query: `calculator`* (`CalculatorKey`), `slot` (`main` default \| `soil` \| `sprinkler`; plants use `main`), `cityId`*,
`areaId?`, `q?` (name/description search, ≤ 80), `sort` (`price_asc` default \| `price_desc` \| `rating`), `page`, `pageSize`.

Returns only **real purchasable** products (ACTIVE, verified active supplier, stock ≥ minimum order when tracked) whose
supplier **delivers to the city** (and area when given), in the slot's subcategories, and whose unit/specs let the
estimator work out a quantity. Never boosted by sponsorship (`isSponsored` is always false here).

```ts
interface EstimatorProductDTO extends ProductCardDTO {   // ProductCardDTO: docs/api/catalog.md
  estimator: {
    slot: string;
    quantityNote: string | null;   // e.g. 'About 4.65 pieces per sq ft (from "Size: 200 x 100 x 60 mm")'; null = sold in the measured unit
    delivery: { available: boolean; message: string };   // e.g. "Rs 2,500 delivery to Islamabad · about 3 days"
  };
}
200 { items: EstimatorProductDTO[], page, pageSize, total, hasMore }
```

Errors: 400 (unknown calculator / slot for that calculator / missing or unknown `cityId` / area not in city).

### 5.4 `POST /api/v1/estimator/:calculator/estimate` *(public)*

Body: `{ "cityId": uuid, "areaId"?: uuid | null, "productId"?: uuid | null, "inputs": { … per calculator … } }`.

```ts
interface EstimateLineDTO {
  key: string;                    // "material:main:<productId>" | "delivery:<supplierId>" | "rate:<rateCardKey>"
  kind: 'MATERIAL' | 'DELIVERY' | 'LABOUR' | 'TRANSPORT';
  label: string;
  quantity: number;
  unit: string;                   // "sq ft", "pc", "plant", "truckload", "day", "delivery"
  unitCode: string;               // "PER_SQ_FT" … ("DELIVERY" for delivery lines; their quantity is 1)
  rate: number;                   // whole PKR per unit
  amount: number;                 // whole PKR
  source: 'SUPPLIER_PRICE' | 'RATE_CARD';
  sourceRef:
    | { type: 'PRODUCT'; id: string; name: string; supplierId: string; supplierName: string }
    | { type: 'SUPPLIER_DELIVERY'; id: string; supplierName: string }          // id = supplier profile id
    | { type: 'RATE_CARD'; id: string; key: string; label: string; scope: 'CITY' | 'ALL_CITIES' };
  notes: string[];
  isSample: boolean;
}
type MissingCode = 'PRODUCT_NOT_SELECTED' | 'PRODUCT_UNAVAILABLE' | 'PRODUCT_NOT_DELIVERED' | 'PRODUCT_QUANTITY_UNKNOWN'
  | 'RATE_CARD_MISSING' | 'RATE_CARD_UNIT_UNSUPPORTED' | 'DELIVERY_FEE_UNKNOWN' | 'CITY_NOT_LIVE';
interface EstimateResultDTO {
  label: 'INDICATIVE_ESTIMATE';
  calculator: CalculatorKey; calculatorLabel: string; currency: 'PKR';
  city: { id: string; name: string; slug: string; status: CityStatus };
  area: { id: string; name: string } | null;
  summary: string;                // "30 ft × 15 ft (450 sq ft) of paving"
  projectTitle: string;           // "Paving - 450 sq ft" (used for a requested quote)
  areaSqFt: number | null;
  lines: EstimateLineDTO[];       // order: materials, deliveries, labour, transport
  missing: Array<{ code: MissingCode; item: string; message: string }>;
  assumptions: string[];
  wastagePercent: number;
  breakdown: { materials: number; delivery: number; labour: number; transport: number };
  subtotal: number;
  total: number;
  status: 'COMPLETE' | 'PARTIAL' | 'NO_PRICING_DATA';
  containsSampleData: boolean;
  request: { calculator; cityId; areaId; productId; inputs };   // normalised (defaults applied) - reuse to reopen the form
  disclaimer: string;
  generatedAt: string;
}
```

`status`: `COMPLETE` (nothing missing), `PARTIAL` (some lines priced, `missing` not empty - includes `CITY_NOT_LIVE`
for COMING_SOON cities), `NO_PRICING_DATA` (no material/labour line could be priced; `total` is 0 - do not show it as
a price).

Example (demo data, Islamabad):

```json
POST /api/v1/estimator/pavers/estimate
{ "cityId": "<islamabad>", "productId": "<interlocking paver 60 mm>",
  "inputs": { "area": { "mode": "DIMENSIONS", "length": 30, "width": 15, "unit": "FT" }, "groundPreparation": true } }

200 {
  "label": "INDICATIVE_ESTIMATE", "calculator": "pavers", "calculatorLabel": "Pavers", "currency": "PKR",
  "city": { "id": "…", "name": "Islamabad", "slug": "islamabad", "status": "ACTIVE" }, "area": null,
  "summary": "30 ft × 15 ft (450 sq ft) of paving", "projectTitle": "Paving - 450 sq ft", "areaSqFt": 450,
  "lines": [
    { "key": "material:main:…", "kind": "MATERIAL", "label": "Interlocking paver (tuff tile) 60 mm, grey", "quantity": 480, "unit": "sq ft", "unitCode": "PER_SQ_FT",
      "rate": 85, "amount": 40800, "source": "SUPPLIER_PRICE",
      "sourceRef": { "type": "PRODUCT", "id": "…", "name": "Interlocking paver (tuff tile) 60 mm, grey", "supplierId": "…", "supplierName": "Sample - Pindi Tuff Tiles & Pavers" },
      "notes": ["Includes 5% wastage", "Rounded up to the supplier's order step of 10 sq ft", "Ready in about 3 days", "Sample listing for testing"], "isSample": true },
    { "key": "delivery:…", "kind": "DELIVERY", "label": "Delivery from Sample - Pindi Tuff Tiles & Pavers", "quantity": 1, "unit": "delivery", "unitCode": "DELIVERY",
      "rate": 2500, "amount": 2500, "source": "SUPPLIER_PRICE", "sourceRef": { "type": "SUPPLIER_DELIVERY", "id": "…", "supplierName": "Sample - Pindi Tuff Tiles & Pavers" },
      "notes": ["Delivery fee to Islamabad", "Delivery in about 3 days"], "isSample": true },
    { "key": "rate:paver_installation", "kind": "LABOUR", "label": "Paver laying", "quantity": 450, "unit": "sq ft", "unitCode": "PER_SQ_FT", "rate": 45, "amount": 20250,
      "source": "RATE_CARD", "sourceRef": { "type": "RATE_CARD", "id": "…", "key": "paver_installation", "label": "Paver installation (labour)", "scope": "ALL_CITIES" },
      "notes": ["Poday Wala rate for all active cities", "Sample rate for testing."], "isSample": true },
    { "key": "rate:ground_leveling", "kind": "LABOUR", "label": "Ground leveling", "quantity": 450, "unit": "sq ft", "unitCode": "PER_SQ_FT", "rate": 12, "amount": 10000,
      "source": "RATE_CARD", "sourceRef": { "type": "RATE_CARD", "id": "…", "key": "ground_leveling", "label": "Ground leveling", "scope": "ALL_CITIES" },
      "notes": ["Minimum charge of Rs 10,000 applies", "Poday Wala rate for all active cities", "Sample rate for testing."], "isSample": true }
  ],
  "missing": [],
  "assumptions": ["Material quantities for areas, lengths and volumes include a 5% wastage allowance (cutting and breakage).",
                  "Quantities are rounded up to whole pieces, bags and truckloads and to each supplier's order step.",
                  "Labour, installation and transport use Poday Wala's indicative rate cards; professionals confirm their own prices in quotations."],
  "wastagePercent": 5,
  "breakdown": { "materials": 40800, "delivery": 2500, "labour": 30250, "transport": 0 },
  "subtotal": 73550, "total": 73550, "status": "COMPLETE", "containsSampleData": true,
  "request": { "calculator": "pavers", "cityId": "…", "areaId": null, "productId": "…",
               "inputs": { "area": { "mode": "DIMENSIONS", "length": 30, "width": 15, "unit": "FT" }, "installation": true, "groundPreparation": true, "transport": false, "transportLoads": 1 } },
  "disclaimer": "Indicative estimate based on listed supplier prices and Poday Wala rate cards - final prices come from professional quotations after a site visit.",
  "generatedAt": "2026-11-21T19:29:01.004Z"
}
```

Missing example (no product chosen, Lahore = COMING_SOON):
`"missing": [{ "code": "PRODUCT_NOT_SELECTED", "item": "Paver", "message": "Choose a paver product to include material prices from a supplier." },
{ "code": "RATE_CARD_MISSING", "item": "Paver laying", "message": "Not enough pricing data for paver laying in Lahore yet, so it is not included." },
{ "code": "CITY_NOT_LIVE", "item": "Lahore", "message": "Poday Wala is not live in Lahore yet, so there is little pricing data there." }]`.

Errors: 404 `NOT_FOUND` unknown calculator · 400 `VALIDATION_ERROR`: `fields.cityId` / `fields.areaId` (unknown,
INACTIVE, area of another city), `fields.productId` / `fields["inputs.soilProductId"]` / `fields["inputs.items.0.productId"]`
("This product was not found." / "This product cannot be used as a paver in the pavers calculator."), input errors with
paths under `inputs.` (e.g. `fields["inputs.area.value"]`, `fields["inputs.pipeLengthFt"]` "Enter the length of drip
line."), `productId` sent to `plants` ("Choose products in the item list instead."). An unavailable product (out of
stock, supplier inactive, no delivery to the city) is **not** an error - it is reported in `missing`.

### 5.5 Saved estimates *(auth)*

The server recomputes the estimate (client-sent totals/results are ignored) and stores the normalised request + result.
At most **100** saved estimates per user (409 `CONFLICT` beyond).

```ts
interface SavedEstimateSummaryDTO {
  id: string; name: string; calculator: string; calculatorLabel: string; summary: string;
  city: { id: string; name: string } | null; total: number; status: string; containsSampleData: boolean;
  lineCount: number; missingCount: number; projectId: string | null; createdAt: string; updatedAt: string;
}
interface SavedEstimateDTO extends SavedEstimateSummaryDTO {
  request: { calculator; cityId; areaId; productId; inputs };
  result: EstimateResultDTO;                       // as computed when saved (prices may have changed since)
  project: { id: string; ref: string; status: ProjectStatus; route: string } | null;
}
```

- `POST /api/v1/estimator/saved` - body `{ calculator: CalculatorKey, name?: string (≤ 80), cityId, areaId?, productId?, inputs }`
  → `201 SavedEstimateDTO`. Default `name`: `"<calculatorLabel> - <summary>"`, e.g. "Pavers - 30 ft × 15 ft (450 sq ft) of paving".
  Errors: as §5.4, 409 (limit).
- `GET /api/v1/estimator/saved?page=&pageSize=` → page of `SavedEstimateSummaryDTO`, newest first.
- `GET /api/v1/estimator/saved/:id` → `SavedEstimateDTO` (404 when not yours). To recalculate with today's prices,
  POST `result.request` to `/estimator/<calculator>/estimate` (or save again).
- `DELETE /api/v1/estimator/saved/:id` → 204 (404 when not yours). A project created from it is kept.

### 5.6 `POST /api/v1/estimator/saved/:id/request-quote` *(auth, CUSTOMER role, owner)*

No body. Creates a **DRAFT** project from the saved estimate through the PROJECTS module (`createDraftProject`):
`source: MANUAL`, title = `projectTitle`, `cityId`/`areaId` from the estimate, `areaSqft`, categories = the calculator's
category + the categories of the rate cards' services, services = the rate cards' services (e.g. `paver-installation`,
`ground-leveling`), `description` with the indicative total and disclaimer, `indicativeEstimate` = the estimate
snapshot (`label: "INDICATIVE_ESTIMATE"`, `source: "ESTIMATOR"`, `savedEstimateId`, totals, lines, missing,
assumptions, disclaimer) and `materialsList` = the material lines (`productId, name, supplierName, quantity, unit,
unitPrice, amount, isSample`). Idempotent: while the estimate's project exists and is not CANCELLED, the same project
is returned (row lock - double taps never create duplicates).

```json
201 { "projectId": "…", "projectRef": "PW-PRJ-7K3D9Q", "status": "DRAFT", "route": "/request/new?projectId=…", "created": true }
200 { "projectId": "…", "projectRef": "PW-PRJ-7K3D9Q", "status": "AWAITING_QUOTATIONS", "route": "/project/…", "created": false }
```

Then `router.push(route)`: the request wizard (`/request/new?projectId=<id>`, ARCHITECTURE.md §8) completes and submits
the draft (address, photos, phone verification). Errors: 401, 403 (no CUSTOMER role), 404 (not yours / deleted),
400 (the city is no longer available), 409 (estimate cannot be read - recalculate).

---------------------------------------------------------------------------------------------------------

## 6. Configuration, settings and jobs

| Name | Where | Default | Meaning |
|---|---|---|---|
| `EXPO_ACCESS_TOKEN` | env (secret) | empty | Expo access token for enhanced push security (recommended in production) |
| `PUSH_NOTIFICATIONS_ENABLED` | env | `true` | `false` = never call Expo (in-app only; pushStatus SKIPPED/PUSH_DISABLED) |
| `notifications.emailEnabled` | AppSetting | `true` | owner switch for notification emails (critical types only) |
| `notifications.smsEnabled` | AppSetting | `true` | owner switch for notification SMS (users opt in per category; costs per SMS) |
| `estimator.wastagePercent` | AppSetting | `5` | wastage allowance on area/length/volume materials (0-50) |
| `notifications.pushReceipts` | job, every 5 min | - | push receipts, token deactivation, ticket expiry/clean-up, interrupted deliveries |

Push needs no FCM/APNs credentials on the server (they are uploaded to EAS; see docs/integrations/messaging.md §4.6).
Tests never reach Expo (a fake client is injected).
