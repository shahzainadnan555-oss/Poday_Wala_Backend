# Payments, finance & monetization API (PAYMENTS slice)

> **Single-vendor (WS1, 2026-11-24) - wins over the sections below.**
> - Removed: `/api/v1/finance/statements*`, the whole `/api/v1/finance/admin/*` block (the finance admin API is now
>   `/api/v1/admin/finance/*`, see admin.md), `/api/v1/subscriptions/*`, `/api/v1/promotions/sponsored*`. `/api/v1/finance` registers nothing.
> - Payment purposes `SUBSCRIPTION` and `SPONSORED_LISTING` stay in the enum but have no handler → initiation answers 503
>   `PAYMENT_PURPOSE_UNAVAILABLE`. The `subscriptions.lifecycle` and `promotions.sponsoredLifecycle` jobs were removed.
> - `finance/commission.ts`: `HOUSE_RATE_BPS = 10_000`; `resolveCommission()` always returns `{ rateBps: 10000, source: 'HOUSE', ruleId: null, ruleName: null }`
>   (CommissionRule rows and `commission.*` settings are ignored). Captures credit the whole amount to `PLATFORM_COMMISSION_REVENUE`
>   ("Sales revenue" in the UI) and post no `*_PAYABLE` entry.
> - Payment notices: only the payer is told (`PAYMENT_SUCCEEDED`, `REFUND_COMPLETED`, ...); the payee notices (`PAYMENT_RECEIVED`,
>   `REFUND_ISSUED`) were removed.
> - `POST /api/v1/promotions/discounts/validate`: `appliesTo` is `ORDERS | BOOKINGS | AI_PACKAGES` (SUBSCRIPTIONS → 400).
> - Invoices (`/api/v1/invoices*`): `issuer: { name: 'Poday Wala', legalName, ntn, address }` from settings `business.*`
>   (empty → null); the printable page prints "Issued by"; the delivery line reads "Delivery"; `BOOKING` is labelled
>   "Landscaping service booking", the two legacy purposes "Legacy … payment".

Binding contract: `docs/ARCHITECTURE.md` §2 (cashless, PKR only, server truth), §3 (conventions), §7 (payments flow).
Provider research: `docs/integrations/jazzcash.md`, `easypaisa.md`, `cards-raast.md`.

Conventions used below (ARCHITECTURE.md §3):

- Base URL `{API}` = `EXPO_PUBLIC_API_URL` (e.g. `http://localhost:4000`). JSON unless stated.
- Auth: `Authorization: Bearer <accessToken>`. "Auth" = any signed-in user; roles/permissions are checked on the
  server on every request.
- Errors: `{ "error": { "code", "message", "details"? } }`. `message` is user-safe - show it.
  Validation errors are `400 VALIDATION_ERROR` with `details.fields` (`"wallet.mobileNumber": "..."`).
- Money: whole PKR integers. Rates: basis points (`1000` = 10%). Dates: ISO-8601 UTC. Ids: UUIDv7.
- Pagination: `?page=1&pageSize=20` (max 100) → `{ items, page, pageSize, total, hasMore }`.
- Payment methods are exactly `JAZZCASH | EASYPAISA | RAAST | CARD`. There is no cash method; anything else is a
  `400 VALIDATION_ERROR` ("Poday Wala is 100% cashless").

---

## 1. How a payment works (frontend recipe)

```
/pay?purpose=…&referenceId=…            GET  /api/v1/payments/payable        → amount, description, methods
  user picks a method (+ wallet number)  POST /api/v1/payments (+ Idempotency-Key) → { payment, nextAction }
  nextAction.type:
    REDIRECT         open nextAction.url with WebBrowser.openAuthSessionAsync(url, redirect)   (CARD)
    WALLET_APPROVAL  show nextAction.message + countdown; the customer approves in the JazzCash /
                     Easypaisa / bank app                                       (JAZZCASH, EASYPAISA, RAAST + mobile)
    QR               render nextAction.qrPayload EXACTLY as given + expiry countdown              (RAAST without mobile)
  poll                                   GET  /api/v1/payments/:id every 2-3 s while PENDING/PROCESSING
  terminal status → SUCCESSFUL: router.replace(returnTo ?? entity screen); FAILED/EXPIRED: show failureMessage,
  offer "Try again" (a new POST) or another method. Never infer success from the browser return.
```

- **Redirect target**: native `podaywala://pay/<paymentId>`; web (`Platform.OS === 'web'`):
  `${window.location.origin}/pay/<paymentId>`. The hosted page returns to `{API}/pay/return/<id>`, which opens the
  deep link on phones and the web URL elsewhere. After the browser closes, keep polling `GET /payments/:id`.
- **Switching method**: call `POST /payments/:id/cancel` for the open payment, then `POST /payments` again with the
  new method. (Re-posting the same method for the same item while a payment is open returns that payment, `reused: true`.)
- **TEST MODE** (development only, `PAYMENT_SIMULATOR_ENABLED=true`): `GET /meta/config` methods carry `testMode: true`
  and payments `isSimulated: true`. Show a "TEST MODE" callout (`Callout tone="test-mode"`). For `WALLET_APPROVAL`
  and `QR`, `nextAction.simulatorUrl` opens the simulated approval page (Approve / Decline / Cancel / Delay) - open it
  with `WebBrowser.openBrowserAsync`. For `REDIRECT`, the launch URL itself leads to the simulated checkout.
  `QR` test payloads look like `PW-TEST-RAAST:<ref>` (`isTestPayload: true`) and are not real Raast QR codes.
- **Card declined on the hosted page**: the payment stays `PENDING` (the customer may retry there);
  `lastAttemptFailure` holds the last decline for display.
- **Under review**: `review.required === true` → show `review.message` (money taken but not applied, or a provider
  report that could not be verified; finance follows up and refunds when needed). Never show "paid" in that case
  unless `status === 'SUCCESSFUL'` and the review message says it was applied.

---

## 2. Shared shapes

### PaymentDTO
```jsonc
{
  "id": "0193…",                     // uuid
  "ref": "PW-PAY-YQJ9VR",            // human/provider reference
  "purpose": "SUBSCRIPTION",         // ORDER | BOOKING | MILESTONE | AI_PACKAGE | SUBSCRIPTION | SPONSORED_LISTING
  "referenceId": "0193…",            // the entity being paid
  "description": "Pro Plus professional plan - 1 month",
  "amount": 2099,                    // charged (whole PKR) = payableAmount - discount.amount
  "payableAmount": 2499,             // from the purpose before any discount
  "discount": { "code": "LAUNCH20", "amount": 400 },   // or null
  "currency": "PKR",
  "method": "CARD",                  // JAZZCASH | EASYPAISA | RAAST | CARD
  "methodLabel": "Debit / credit card",
  "status": "PENDING",               // PENDING | PROCESSING | SUCCESSFUL | FAILED | EXPIRED | REFUNDED | PARTIALLY_REFUNDED
  "statusMessage": "Waiting for you to complete the payment.",   // user-safe one-liner
  "nextAction": { … } ,              // see NextAction; null once the payment is closed
  "expiresAt": "2026-11-21T19:33:09.647Z",
  "paidAt": null, "failedAt": null,
  "failureCode": null,               // see §8
  "failureMessage": null,            // user-safe
  "lastAttemptFailure": null,        // { code, message, at } - e.g. a declined card attempt while still open
  "refundedAmount": 0,
  "isSimulated": false,              // TEST MODE payment (never true in production)
  "invoiceId": null,                 // set after success
  "providerReference": null,         // provider transaction id, successful payments only
  "walletMobileMasked": "+92 300 ****567",   // or null
  "review": { "required": false, "message": null },
  "createdAt": "…", "updatedAt": "…"
}
```

### NextAction (only while `PENDING` / `PROCESSING`; URLs carry fresh short-lived tokens)
```jsonc
{ "type": "REDIRECT", "url": "{API}/pay/launch/<id>?t=<token>" }
{ "type": "WALLET_APPROVAL", "message": "Approve Rs 2,499 in your JazzCash app (Payment Requests) or on the USSD prompt sent to +92 300 ****567. Keep your phone unlocked.",
  "provider": "JazzCash", "mobileNumberMasked": "+92 300 ****567", "expiresAt": "…", "simulatorUrl": "{API}/pay/simulator/<id>?t=…" /* TEST MODE only */ }
{ "type": "QR", "qrPayload": "000201010212…", "expiresAt": "…", "isTestPayload": false, "simulatorUrl": "…" /* TEST MODE only */ }
{ "type": "NONE" }
```

### PaymentMethodOption (`GET /meta/config` → `paymentMethods`, and `payable.methods`)
```json
{ "method": "CARD", "enabled": false, "label": "Debit / credit card", "reason": "Card payments are limited to Rs 200,000 per transaction. Please use Raast or pay by milestone.", "testMode": true }
```
`reason` is present when disabled ("Not configured yet", "Not available right now", "Raast is temporarily
unavailable", amount limits). `testMode` only when the simulator serves the method.

### RefundDTO
```json
{ "id": "…", "ref": "PW-RFD-7K3D9Q", "paymentId": "…", "amount": 1000, "reason": "Goodwill", "status": "COMPLETED",
  "isManual": true, "manualReference": "IBFT-9", "providerRefundId": null, "failureMessage": null, "complaintId": null,
  "requestedByUserId": "…", "approvedByUserId": "…", "processedAt": "…", "createdAt": "…", "updatedAt": "…" }
```
Refund statuses: `REQUESTED → APPROVED (manual, waiting for bank transfer) | PROCESSING (provider) → COMPLETED`, or
`REJECTED` / `FAILED`.

### InvoiceDTO
```json
{ "id": "…", "number": "PW-INV-2026-000001", "purpose": "SUBSCRIPTION", "purposeLabel": "Subscription plan", "referenceId": "…",
  "lineItems": [{ "description": "Pro Plus professional plan - 1 month", "quantity": 1, "unitPrice": 2499, "total": 2499 }],
  "subtotal": 2499, "discount": 400, "total": 2099, "currency": "PKR", "issuedAt": "…",
  "payment": { "id": "…", "ref": "PW-PAY-YQJ9VR", "method": "CARD", "methodLabel": "Debit / credit card", "paidAt": "…", "status": "SUCCESSFUL", "refundedAmount": 0 },
  "htmlUrl": "{API}/api/v1/invoices/<id>/html?t=<15-minute token>" }
```

---

## 3. Payments - `/api/v1/payments`

### GET `/api/v1/payments/payable?purpose=&referenceId=`
Auth. Server truth for the method picker (amount comes ONLY from the purpose owner).

| Query | Type | |
|---|---|---|
| `purpose` | PaymentPurpose | required |
| `referenceId` | uuid | required |

200:
```json
{ "purpose": "SUBSCRIPTION", "referenceId": "…", "amount": 2499, "currency": "PKR", "description": "Pro Plus professional plan - 1 month",
  "discountEligible": true, "methods": [ { "method": "JAZZCASH", "enabled": true, "label": "JazzCash" }, … ] }
```
`discountEligible` = a discount-code field may be shown (payment-time codes are accepted for `AI_PACKAGE` and
`SUBSCRIPTION`, and only while an active code exists; orders/bookings apply codes at checkout/booking).
`methods` = availability for THIS amount (method limits applied). Errors: 400, 401, 404 (not yours / unknown),
409 (`NOTHING_TO_PAY`, already paid, renewal not due, …), 503 `PAYMENT_PURPOSE_UNAVAILABLE`.

### POST `/api/v1/payments`
Auth. Header **`Idempotency-Key: <uuid>`** (recommended; same key + same body replays the original result with
header `idempotent-replayed: true`). Rate limit 30/min.

| Body | Type | |
|---|---|---|
| `purpose` | PaymentPurpose | required |
| `referenceId` | uuid | required |
| `method` | `JAZZCASH \| EASYPAISA \| RAAST \| CARD` | required; anything else → 400 |
| `wallet.mobileNumber` | string, PK mobile (`03001234567`, `+923001234567`, …) | required for JAZZCASH and EASYPAISA; optional for RAAST (present → request-to-pay, absent → QR); ignored for CARD |
| `wallet.cnicLast6` | 6 digits | required for JAZZCASH (JazzCash API v2.0); never stored after the request is sent |
| `discountCode` | string ≤ 40 | optional; only when `discountEligible` |

201 (new) / 200 (an open payment for the same item + method + wallet was reused):
```json
{ "payment": { …PaymentDTO… }, "nextAction": { …NextAction… }, "reused": false }
```
JAZZCASH/EASYPAISA return `WALLET_APPROVAL` immediately; the provider request is sent in the background
(status `PENDING` → `PROCESSING`). RAAST with a mobile number returns `PROCESSING` + `WALLET_APPROVAL`; without one
`QR`. CARD returns `REDIRECT`.

Errors: `400 VALIDATION_ERROR` (fields `method`, `wallet.mobileNumber`, `wallet.cnicLast6`, …),
`400 DISCOUNT_INVALID` (`details.fields.discountCode`, `details.reason`: `NOT_APPLICABLE | FORMAT | NOT_FOUND | SCOPE |
NOT_STARTED | EXPIRED | USAGE_LIMIT | USER_LIMIT | MIN_AMOUNT | NO_DISCOUNT`), `401`, `404` (item not found / not yours),
`409 PAYMENT_METHOD_UNAVAILABLE` (`details.method`, `details.reason`), `409 NOTHING_TO_PAY` and purpose conflicts
(already paid, …), `409 IDEMPOTENCY_KEY_REUSED` (same key, different body), `409 IDEMPOTENCY_IN_PROGRESS`,
`429 RATE_LIMITED`, `502 PROVIDER_ERROR` (the provider refused to start; the payment is closed - try again or another
method), `503 PROVIDER_NOT_CONFIGURED` (e.g. Raast temporarily unavailable), `503 PAYMENT_PURPOSE_UNAVAILABLE`.

### GET `/api/v1/payments/:id`
Auth: the payer, or an admin with `FINANCE`. Others → 404. While the payment is open and the last provider check
is stale, the server first asks the provider (throttled per payment: JazzCash 60 s, Easypaisa/Safepay 5 s) and
returns only the stored, verified state. 200: PaymentDTO.

### POST `/api/v1/payments/:id/cancel`
Auth: payer only. Open payment → `FAILED` with `failureCode: "CANCELLED_BY_USER"` (purpose `onFailed` runs).
A provider success that still arrives later is handled as a late success (§7). 200: PaymentDTO.
Errors: 404, `409` (already closed).

### GET `/api/v1/payments?page=&pageSize=&status=&purpose=`
Auth. The caller's payments, newest first. 200: paginated PaymentDTO.

### Provider callbacks (server-to-server / browser; register these URLs with the providers)

| Route | Who calls | Behaviour |
|---|---|---|
| `POST /api/v1/payments/callbacks/jazzcash/return` (form) | Customer browser from JazzCash's hosted page (card MPAY / wallet page fallback) | `pp_SecureHash` verified; event logged; confirmed by Status Inquiry; always `303` → `/pay/return/<id>?t=…` |
| `POST /api/v1/payments/callbacks/jazzcash/ipn` (JSON or form) | JazzCash | hash + `pp_Password` verified; deduped; Status Inquiry decides. Reply `{ pp_ResponseCode: "000", pp_ResponseMessage, pp_SecureHash }` (400 `115` invalid, 404 `109` unknown) |
| `GET /api/v1/payments/callbacks/easypaisa/ipn?url=…` | Easypaisa | `url` strictly validated (https, exact Easypaisa host, `/easypay-service/rest/…/{accountNum}/{orderId}`, our account) - never fetched; our signed inquiry decides. `200 OK` / `400` / `404` |
| `POST /api/v1/payments/callbacks/safepay/webhook` (raw JSON) | Safepay | `X-SFPY-SIGNATURE` (HMAC-SHA512, both documented signing inputs, previous secret during rotation) verified on the raw body; `merchant_api_key` checked; deduped by event token; `payment.failed` only records the declined attempt; others trigger the status API. `200 {received:true}` / `400` invalid signature |

A hash-valid report of a cash/OTC method or of a wrong amount/currency is rejected and flagged immediately; every
other success needs the server-to-server status inquiry.

---

## 4. HTML pages - `/pay` (opened in the system browser; strict CSP; `Cache-Control: no-store`)

| Route | Behaviour |
|---|---|
| `GET /pay/launch/:paymentId?t=<token>` | Token valid 30 min (the DTO always carries a fresh one). CARD/Safepay: mints a fresh time-based token and `302`s to Safepay's hosted checkout (card data never touches Poday Wala). JazzCash page flows: auto-submitting POST form to JazzCash. Errors render a branded page (403 expired link, 410 closed payment, 502/503 provider unavailable). |
| `GET /pay/return/:paymentId[?t=&tracker=]` | "Returning to Poday Wala…" + buttons `podaywala://pay/<id>` and `{APP_WEB_URL}/pay/<id>`; auto-opens the deep link on phones, the web link elsewhere. Triggers a throttled status check. Shows a status line only with a valid `t` token; never shows amounts. |
| `GET /pay/return/:paymentId/cancelled` | Same page with a "you left the checkout" hint (after Safepay `cancel_url`). |
| `GET /pay/return` | Generic return page (unknown payment). |
| `GET /pay/simulator/:paymentId?t=` | **Dev only** (404 otherwise). TEST MODE page: Approve / Decline / Cancel / Delay (+ "More test scenarios": wrong amount, wrong currency, cash/OTC report). |
| `POST /pay/simulator/:paymentId/action` (form `t`, `action`, `scenario?`) | **Dev only.** Changes the emulated provider state and sends the provider's correctly signed callback to OUR real endpoint (Safepay webhook, JazzCash IPN or browser return, Easypaisa IPN) or runs the poller's inquiry (Raast, Easypaisa failures). "Delay" sends nothing (confirmation via status check). |
| `GET /pay/simulator/safepay/checkout?…` | **Dev only.** Simulated hosted card checkout (validates the emulated TBT). |
| `POST /pay/simulator/jazzcash/merchantform` | **Dev only.** Simulated JazzCash hosted page (verifies our `pp_SecureHash`). |

---

## 5. Invoices - `/api/v1/invoices`

| Endpoint | Auth | Response |
|---|---|---|
| `GET /api/v1/invoices?page=&pageSize=` | Auth (own invoices) | paginated InvoiceDTO (each with `htmlUrl`) |
| `GET /api/v1/invoices/:id` | owner or admin `FINANCE` (else 404) | InvoiceDTO |
| `GET /api/v1/invoices/:id/html[?t=]` | Bearer (owner / FINANCE admin) **or** the `t` token from `htmlUrl` (15 min) | printable branded HTML: line items, discount, total, "Paid digitally via <method>", payment & provider references, refunds; "TEST MODE" for simulated payments. Open `htmlUrl` with `WebBrowser.openBrowserAsync`; it has a "Print or save as PDF" button. |

Invoices are created automatically (gap-free `PW-INV-<year>-NNNNNN`, Pakistan time) when a payment is applied.

---

## 6. Finance - `/api/v1/finance`

### Statements (professionals & suppliers - own data only)

**GET `/api/v1/finance/statements?partyType=&page=&pageSize=`** - roles `PROFESSIONAL` or `SUPPLIER`.
`partyType` = `PROFESSIONAL | SUPPLIER` (default: active role); asking for a type you don't have → 403.
```jsonc
{ "summary": { "partyType": "PROFESSIONAL",
    "pendingNet": 0,           // earned on jobs/orders not completed/delivered yet (not payable yet)
    "availableNet": 9000,      // completed, not yet in a settlement
    "inSettlementNet": 0,      // DRAFT/APPROVED settlements (being prepared / awaiting bank transfer)
    "onHoldNet": 0,            // settlements on hold (open dispute)
    "paidOutNet": 13500,       // paid by bank transfer
    "pendingAdjustments": 0,   // refund clawbacks deducted from the next settlement
    "grossTotal": 10000, "commissionTotal": 1000 },
  "items": [ { "id": "…", "kind": "SERVICE", "bookingId": "…", "milestoneId": null, "orderId": null, "paymentId": "…", "paymentRef": "PW-PAY-…",
               "grossAmount": 10000, "rateBps": 1000, "rateLabel": "10%", "commissionAmount": 1000, "netAmount": 9000,
               "status": "EARNED", "settlementId": null, "settlementRef": null, "earnedAt": "…", "reversedAt": null, "createdAt": "…" } ],
  "page": 1, "pageSize": 20, "total": 1, "hasMore": false,
  "settlements": [ …SettlementDTO (latest 10)… ] }
```
SettlementDTO: `{ id, ref "PW-STL-…", partyUserId, partyType, periodStart, periodEnd, grossAmount, commissionAmount,
refundAdjustments, netPayable, status (DRAFT|APPROVED|PAID|ON_HOLD), payoutReference, paidAt, notes, approvedAt,
createdAt, payoutMethod: "BANK_TRANSFER" }`. Payouts are bank transfers made by Poday Wala's finance team - never
describe them as automatic.

**GET `/api/v1/finance/statements/settlements?partyType=&page=`** - own settlements (paginated SettlementDTO).
**GET `/api/v1/finance/statements/settlements/:id`** - own settlement + `commissionRecords[]` + `adjustments[]`
(`{ id, amount, refundId, commissionRecordId, settlementId, createdAt }`); others → 404.

### Admin finance (ADMIN with `FINANCE`, or `SUPER_ADMIN`; others → 403)

| Endpoint | Body / query | Response |
|---|---|---|
| `GET /admin/payments` | `status? method? purpose? reviewRequired=true\|false q? (ref / provider id) page pageSize` | paginated AdminPaymentDTO = PaymentDTO + `{ payerUserId, provider, providerTxnId, providerResponseCode, reviewReason, reviewNote, reviewedAt, inquiryCount, lastInquiryAt, gatewayFee }` |
| `GET /admin/payments/:id` | - | `{ payment, refundable, refunds[], events[] (sanitized: no secrets/hashes/card data, masked numbers), ledger[] }` |
| `POST /admin/payments/:id/inquire` | - | forces a provider status check → `{ inquired, payment }` |
| `POST /admin/payments/:id/resolve-review` | `{ note: string ≤1000 }` | clears the review flag (audited) → AdminPaymentDTO; 400 if not flagged |
| `GET /admin/refunds` | `status? paymentId? page pageSize` | paginated RefundDTO |
| `POST /admin/refunds` | `{ paymentId, amount: int ≥1, reason, complaintId? }` | 201 RefundDTO (`REQUESTED`); 409 `REFUND_EXCEEDS_REMAINDER` (`details.refundable`) / not refundable |
| `POST /admin/refunds/:id/approve` | - | RefundDTO: `COMPLETED` (provider API: Safepay card ≤ 90 days, JazzCash with merchant MPIN), `APPROVED` + `isManual` (bank-side refund needed: Easypaisa, Raast, older card payments, provider refusal), `FAILED`, or `PROCESSING` (provider did not answer - check its dashboard) |
| `POST /admin/refunds/:id/reject` | `{ reason }` | RefundDTO `REJECTED` (from REQUESTED or manual APPROVED) |
| `POST /admin/refunds/:id/complete` | `{ reference }` (bank/portal reference) | RefundDTO `COMPLETED` (records a manual refund) |
| `GET /admin/settlements` | `status? partyType? partyUserId? page pageSize` | paginated SettlementDTO |
| `GET /admin/settlements/:id` | - | SettlementDTO + `commissionRecords[]` + `adjustments[]` |
| `POST /admin/settlements/generate` | `{ periodStart, periodEnd }` (ISO with offset, e.g. `2026-11-01T00:00:00+05:00`; end not in the future) | 201 `{ created: SettlementDTO[], skipped: [{ partyUserId, partyType, reason }] }` - one DRAFT (or ON_HOLD with open dispute) per party, idempotent |
| `POST /admin/settlements/:id/approve` | - | DRAFT → APPROVED (409 when on hold / open dispute) |
| `POST /admin/settlements/:id/hold` | `{ notes }` | DRAFT/APPROVED → ON_HOLD |
| `POST /admin/settlements/:id/release` | - | ON_HOLD → DRAFT |
| `POST /admin/settlements/:id/mark-paid` | `{ payoutReference }` | APPROVED → PAID after the bank transfer; ledger SETTLEMENT_PAYOUT; party notified |
| `GET /admin/reconciliation` | `from, to` (ISO) | `{ from, to, ok, totals: { payments, paidAmount, captured, refunds, refundedAmount, reversed, reviewRequired }, mismatches: [{ type, paymentId, paymentRef, refundId?, expected, actual }] }` - types `MISSING_CAPTURE, CAPTURE_AMOUNT_MISMATCH, CAPTURE_WITHOUT_PAYMENT, MISSING_REFUND_REVERSAL, REFUND_AMOUNT_MISMATCH, REFUNDED_AMOUNT_MISMATCH` |
| `POST /admin/reconciliation/settlement-reports` | `{ provider: "jazzcash"\|"easypaisa"\|"safepay", csv: string (≤ 5 MB, header row) }` | `{ provider, rows, matched, feesRecorded, feeTotal, duplicates, unmatched[{row, reference}], amountMismatches[…] }` - records gateway fees (Payment.gatewayFee, ledger GATEWAY_FEE, Expense PAYMENT_GATEWAY_FEES), idempotent per payment. Recognised columns: `Order ID (Merchant)`/`order_id`/`pp_TxnRefNo`/`ref`, `Tracker ID`/`Transaction ID`/`RRN`, `Transaction Amount`/`Amount`, `MDR`/`Fee`/`Charges`, `Sales Tax`/`Tax`/`FED`, `Settlement Date`/`Date`. |
| `GET /admin/ledger/balances` | `from? to? partyUserId?` | `{ balances: [{ account, partyUserId, debit, credit, balance }], trialBalance: { debit, credit, balanced } }` |

(Prefix for all rows: `/api/v1/finance`.) Every admin mutation is audited.

---

## 7. Payment states, verification and money safety

- Only `PENDING`/`PROCESSING` payments change state, exactly once, through `applyProviderResult()` (row lock +
  per-item advisory lock + PaymentEvent dedupe). Success requires an authenticated provider result reporting the exact
  amount (paisa), PKR, our reference and a digital instrument. The purpose handler runs in the same transaction; the
  invoice and discount redemption too. Notifications are sent after commit.
- **Rejected reports** (never SUCCESSFUL, finance notified, payment `FAILED` with `failureCode` `VERIFICATION_MISMATCH`
  or `CASH_METHOD_REJECTED`, `review.required = true`): amount / currency / reference / instrument mismatch, any
  cash / OTC / voucher indicator (JazzCash `124` or `pp_TxnType` OTC, Easypaisa `paymentMode` OTC or a `paymentToken`,
  Easypaisa `paymentMode` other than MA, cash-like Safepay intents).
- **Late success** (after we expired/cancelled/failed it) or a **second success** for an already-paid item: applied
  only if the item still expects exactly this payment (then flagged `LATE_SUCCESS_APPLIED` for finance); otherwise
  status `SUCCESSFUL` with `review.required`, booked as owed to the customer (ledger `CUSTOMER_REFUNDS`) and an
  automatic refund request is opened (`LATE_SUCCESS_UNAPPLIED` / `DUPLICATE_PAYMENT`). Money is never dropped.
- **Purpose handler failure**: everything rolls back, the payment stays open, `review.required` (`HANDLER_FAILED`),
  finance is notified, and the next status check retries.
- Expiry: `payments.expiryMinutes` (default 30). Wallet/QR/card payments that reached the provider get a provider
  grace period and late checks (JazzCash up to 24 h, card up to the hosted page's token lifetime, Raast until the QR
  expires + 15 min).

---

## 8. Subscriptions - `/api/v1/subscriptions`

PlanDTO: `{ id, audience (PROFESSIONAL|SUPPLIER), code, name, description, priceMonthly, isFree, features[], benefits{}, sortOrder }`.
SubscriptionDTO: `{ id, plan: PlanDTO, status (PENDING_PAYMENT|ACTIVE|PAST_DUE|CANCELLED|EXPIRED), currentPeriodStart,
currentPeriodEnd (null for free plans), cancelAtPeriodEnd, cancelledAt, endedAt, lastPaymentId, renewable, renewableFrom, createdAt }`.

| Endpoint | Auth | Request | Response |
|---|---|---|---|
| `GET /plans?audience=` | public (cached 60 s) | `audience?` | `{ items: PlanDTO[] }` (active plans; Basic is free) |
| `GET /me` | Auth | - | `{ items: [{ audience, current: SubscriptionDTO\|null, pending: SubscriptionDTO\|null, effectivePlan: PlanDTO }] }` - one entry per audience you can subscribe for (role + profile) |
| `POST /` | Auth (rate 20/min) | `{ planId: uuid }` | free plan → **200** `{ subscription (ACTIVE), payment: null, message }`; paid plan → **201** `{ subscription (PENDING_PAYMENT), payment: { purpose: "SUBSCRIPTION", referenceId, amount }, message }` → open `/pay?purpose=SUBSCRIPTION&referenceId=…`. Free while on a paid plan → the paid plan is set to end at period end (200). |
| `POST /:id/renew` | owner | - | 200 `{ subscription, payment: { purpose, referenceId, amount }, message }` (renewal opens in the last 7 days, or any time after expiry) |
| `POST /:id/cancel` | owner | - | 200 `{ subscription }` - paid: `cancelAtPeriodEnd: true` (benefits stay until the end); pending: CANCELLED now |

Errors: 403 `FORBIDDEN` with `details.reason = "AUDIENCE_MISMATCH"` (plan audience must match your role/profile),
404, 409 `ALREADY_SUBSCRIBED` (in `details.reason`) / `RENEWAL_NOT_DUE` (`details.renewableFrom`) / `NOTHING_TO_PAY` /
plan inactive / free plan cannot be cancelled.

Payment effects (SUBSCRIPTION purpose): activates for one calendar month, or extends from the current period end on
renewal; switching paid plans ends the old one now and adds its unused value as extra days
(`remaining time × old price ÷ new price`); plans whose `benefits.featured === true` set the profile's `featuredUntil`;
revenue booked to PLATFORM_SUBSCRIPTION_REVENUE. A full refund ends the subscription. Jobs: reminder 3 days before the
end (`SUBSCRIPTION_RENEWAL_DUE`), expiry → `EXPIRED` (or `CANCELLED` when cancelled) with benefits removed
(`SUBSCRIPTION_ENDED`), unpaid pending subscriptions cancelled after 2 days.

---

## 9. Promotions - `/api/v1/promotions`

### POST `/discounts/validate`
Auth (rate 30/min). Body `{ code: string, appliesTo: "ORDERS"|"BOOKINGS"|"AI_PACKAGES"|"SUBSCRIPTIONS", amount: int ≥ 1 }`.
200 (always, also when invalid):
```json
{ "valid": true, "discount": 400, "message": "Rs 400 off", "code": "LAUNCH20", "finalAmount": 2099, "reason": null }
```
`reason` when invalid: `FORMAT | NOT_FOUND | SCOPE | NOT_STARTED | EXPIRED | USAGE_LIMIT | USER_LIMIT | MIN_AMOUNT | NO_DISCOUNT`.
PERCENT codes store basis points; discounts are capped by `maxDiscount` and so that at least Rs 1 is paid digitally.
The redemption is recorded only when the payment succeeds.

### Sponsored listings (always shown with a "Sponsored" label)
SponsoredListingDTO: `{ id, targetType (PRODUCT|SUPPLIER|PROFESSIONAL), targetId, targetName, placement
(HOME_FEATURED|CATEGORY_TOP|SEARCH_TOP), placementLabel, categoryId, durationDays, pricePerDay, price, status
(PENDING_PAYMENT|ACTIVE|EXPIRED|CANCELLED|REJECTED), startsAt, endsAt (null until paid), paymentId, label: "Sponsored", createdAt }`.

| Endpoint | Auth | Request | Response |
|---|---|---|---|
| `GET /sponsored/options` | `SUPPLIER` or `PROFESSIONAL` | - | `{ placements: [{ placement, label, description, requiresCategory, pricePerDay }], minDays: 1, maxDays: 60, currency: "PKR", targets: { products: [{ id, name, categoryId }], supplier: { id, name }\|null, professional: { id, name, categoryIds }\|null }, note }` - prices are owner-editable settings `ads.pricePerDay.<PLACEMENT>` (introductory defaults 1000 / 600 / 400 seeded when missing); only verified stores/profiles and active products are offered |
| `POST /sponsored` | `SUPPLIER` or `PROFESSIONAL` (rate 20/min) | `{ targetType, targetId: uuid (must be yours), placement, categoryId?: uuid (required for CATEGORY_TOP, must be one of the target's categories), days: 1-60 }` | 201 `{ listing (PENDING_PAYMENT), payment: { purpose: "SPONSORED_LISTING", referenceId, amount } }` → open `/pay?…` |
| `GET /sponsored/me?page=&pageSize=` | Auth | - | paginated SponsoredListingDTO |

Errors: 400 (days, category), 403 (role), 404 (target not yours), 409 (target not active/verified). On payment the
listing becomes ACTIVE for the days bought (starting now, or right after an active listing of the same target and
placement); revenue PLATFORM_ADS_REVENUE; expiry job → EXPIRED (`SPONSORED_LISTING_ENDED`); a full refund cancels it.

---

## 10. Notifications sent (category `PAYMENTS` unless noted; `data.route` where the app should go)

`PAYMENT_SUCCEEDED` (payer, `/pay/<id>`, `invoiceId`), `PAYMENT_RECEIVED` (payees = professionals/suppliers on the
payment's commission records), `PAYMENT_FAILED` / `PAYMENT_EXPIRED` (payer; not for own cancellation),
`PAYMENT_UNDER_REVIEW` (payer), `PAYMENT_REVIEW_REQUIRED`, `REFUND_REQUESTED`, `RECONCILIATION_MISMATCH` (finance
admins), `REFUND_COMPLETED` (payer), `REFUND_ISSUED` (payees), `SETTLEMENT_PAID` (party), `SUBSCRIPTION_RENEWAL_DUE`
and `SUBSCRIPTION_ENDED` (`/plans?audience=…`), `SPONSORED_LISTING_ENDED` (category `PROMOTIONS`, `/promote`).

---

## 11. Contracts for other slices (server-side)

```ts
// src/modules/payments/registry.ts (ARCHITECTURE.md §5) - unchanged signature; PayableResolution gained an OPTIONAL
// `discountEligible?: boolean` (return true only if your onSucceeded books Payment.amount, which is then lower).
registerPaymentPurpose(purpose, { resolvePayable, onSucceeded, onFailed?, onRefunded? });
// Payment.amount may be lower than your payable when a payment-time code was used (AI_PACKAGE, SUBSCRIPTION):
// post your PAYMENT_CAPTURE ledger from payment.amount. The core notifies payer and payees (CommissionRecord parties)
// and creates the invoice - handlers don't need to.

// src/modules/payments/refunds.ts
requestRefund({ paymentId, amount, reason, requestedByUserId, complaintId? }): Promise<Refund>
approveRefund(refundId, adminUserId): Promise<Refund>
completeManualRefund(refundId, adminUserId, reference): Promise<Refund>
rejectRefund(refundId, adminUserId, reason): Promise<Refund>
getRefundableAmount(paymentId): Promise<number>

// src/modules/promotions/discounts.ts - apply codes at checkout/booking
evaluateDiscountCode({ code, appliesTo, amount, userId }): Promise<{ valid, discount, message, code, codeId, finalAmount, reason? }>
recordDiscountRedemption(tx, { codeId, userId, amount, paymentId?, orderGroupId? }): Promise<void>  // when money is confirmed

// src/modules/promotions/sponsored.ts - CATALOG (always render the "Sponsored" label)
getActiveSponsoredListings({ placement, categoryId?, limit? }): Promise<SponsoredListingDTO[]>
activeSponsoredWhere(now?): Prisma.SponsoredListingWhereInput

// src/modules/subscriptions/service.ts - plan benefits (maxPortfolioItems, matchingBoost, analytics, maxActiveProducts…)
getEffectivePlan(userId, 'PROFESSIONAL' | 'SUPPLIER'): Promise<PlanDTO | null>

// src/modules/finance/* - commission (cached, same contract), ledger (+ getAccountBalances, getTrialBalance),
// settlements (generateSettlements, approveSettlement, holdSettlement, releaseSettlement, markSettlementPaid),
// reconciliation (reconcile, importSettlementReport)
```

---

## 12. Provider configuration and go-live checklist (owner)

Environment variables: `.env.example` → "PAYMENTS slice". Without credentials no method is offered in production.
Callback URLs to register: JazzCash return `{API}/api/v1/payments/callbacks/jazzcash/return` and IPN `…/jazzcash/ipn`;
Easypaisa IPN `…/easypaisa/ipn`; Safepay webhook `…/safepay/webhook` (2.0.0 events). Ask each provider to disable
cash/OTC/voucher options on the merchant account (JazzCash Voucher/OTC + Direct Debit, Easypaisa OTC). Before launch:
a small real smoke test per method (especially Raast, which Safepay's sandbox cannot complete), confirm Safepay's
written approval for the marketplace model and card ticket limits (see `docs/integrations/cards-raast.md` §8).
