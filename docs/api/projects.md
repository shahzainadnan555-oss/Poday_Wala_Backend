# Projects, Quotations, Bookings, Conversations & Support - API

> **SINGLE-VENDOR (2026-11-23, WS2).** Poday Wala's own team quotes and does every job. Customer endpoints below are
> unchanged in shape except: submit routes the request to the hidden house team (one invite, matchedReason
> "Poday Wala team"; `matching` is always `{ invitedCount: 1, noMatches: false, requestedProfessionalNote: null }`);
> `targetProfessionalId` is accepted but ignored; `POST /projects/:id/invite` is **removed (404)**;
> `GET /projects/:id/quotations` returns at most one item and `summary` is `{ totalCount, activeCount }`;
> `ProjectDetailDTO` adds `quotation` (`{ id, ref, status, statusLabel, revision, total, estimatedDays, validUntil,
> isExpired, submittedAt, route }` or null), `siteVisitAt`, `siteVisitNote`, `assignedTeamLead: { firstName } | null`
> and keeps `targetProfessional: null`, `noMatches: false`, `actions.canInvite: false` for one release;
> `CustomerBookingDTO` adds `team: { lead: { firstName, photoUrl } | null, memberCount }`;
> `POST /conversations` takes `{ projectId, professionalId? }` (default: the Poday Wala team) and conversations add
> `team: { name: "Poday Wala team", logoUrl }`, `booking`, `myRole: 'CUSTOMER' | 'STAFF'`; every message adds
> `senderLabel` ("You" / "Poday Wala · Ayesha" / customer first name) and `senderIsStaff`; the CONTACT_SHARING flag is
> no longer raised. Notices to the team go to staff (`/admin/...` routes); customer copy says "Poday Wala".
> Sections 5-7 (professional APIs) are removed - see `docs/api/admin.md`.

Owner: **PROJECTS** slice. Backend code: `src/modules/projects/**`, `src/modules/support/**`. Tests: `tests/projects/**`,
`tests/support/**`. Binding rules: `docs/ARCHITECTURE.md` (this document never overrides it).

All examples below are real responses captured from the dev API (`podaywala_dev`, demo accounts; ids shortened with `…`
where noted). Two clearly labelled QA records exist in the dev database for Sample Ayesha
(`sample.customer-ayesha@demo.podaywala.local`) and Sample Rawal Paving Works:
"QA sample - Front lawn paving" (1 quotation to review) and "QA sample - Patio tiles and edging" (accepted, booking
awaiting the first milestone payment, with a short chat).

---

## 0. Conventions

| Topic | Rule |
|---|---|
| Base path | `/api/v1` |
| Auth | `Authorization: Bearer <accessToken>` on every endpoint here. Missing/invalid → `401 UNAUTHORIZED`. |
| Roles | **Customer** endpoints need role `CUSTOMER`; **professional** endpoints need role `PROFESSIONAL` (+ a professional profile; leads/quoting need it `APPROVED`). Wrong role → `403 FORBIDDEN`. |
| Ownership | Anything that is not yours answers **404 NOT_FOUND** (never 403), so ids cannot be probed. |
| Phone | Submitting a project and accepting a quotation need a verified phone → else `403 PHONE_VERIFICATION_REQUIRED` (route to `/onboarding/verify-phone?returnTo=…`). |
| Money | Whole PKR integers (`80000` = Rs 80,000). Commission rates in basis points (`1000` = 10%). All totals are computed by the server; any client-sent total is ignored. |
| Dates | ISO-8601 UTC strings. Date inputs accept `"YYYY-MM-DD"` (a Pakistan calendar day) or a full ISO date-time. Display in Asia/Karachi. |
| Pagination | `?page=1&pageSize=20` (max 100) → `{ items, page, pageSize, total, hasMore }`. |
| Status filters | Comma-separated enum list, e.g. `?status=INVITED,VIEWED`. Unknown values → 400. |
| Errors | `{ "error": { "code", "message", "details?" } }`. `message` is safe to show. `VALIDATION_ERROR` has `details.fields` (`"lineItems.0.quantity": "…"`) - map them with `applyFieldErrors`. |
| Empty POST bodies | Action endpoints without input (e.g. `/start`) accept `{}` or no body. Do not send `Content-Type: application/json` with an empty body. |
| Rate limits | Per signed-in user: create project 30/h, submit 30/h, invite 30/h, accept 30/h, open conversation 60/h, send message 60/min, submit/revise quotation 60/h, progress 60/h, complaints 10/h, complaint replies 30/10 min → `429 RATE_LIMITED` with `details.retryAfterSeconds`. |
| Images | Upload first with `POST /api/v1/media` (multipart `file`, `kind`), then reference the returned `id`. Kinds: site photos `PROJECT_PHOTO` (private), progress `PROGRESS_PHOTO`, completion `COMPLETION_PHOTO`, chat & support attachments `CHAT_ATTACHMENT` (private). Media must be yours and of the right kind, else `400 VALIDATION_ERROR`. DTO `url`s are ready to use (private ones are signed, valid ≥ 1 h). |
| Honest labels | Quotations carry `label: "Final professional quotation"`. AI images carry `"AI visual concept - not a construction drawing"`. Estimates carry `"Indicative estimate - final prices come from professional quotations"`. Show them. |
| Cashless | Payments always go through `/pay?purpose=…&referenceId=…` (PAYMENTS slice). Chats show `safetyReminder` and per-message `safety` warnings. Never show cash options. |

### 0.1 Status machines

```
Project:  DRAFT → SUBMITTED → AWAITING_QUOTATIONS ⇄ QUOTATIONS_RECEIVED → PROFESSIONAL_SELECTED → AWAITING_PAYMENT
          → PAID → SCHEDULED → IN_PROGRESS ⇄ AWAITING_CUSTOMER_APPROVAL → COMPLETED
          (CANCELLED before payment · DISPUTED ⇄ previous · REFUND_PENDING → REFUNDED)
Booking:  AWAITING_PAYMENT → CONFIRMED (first payment) → SCHEDULED → IN_PROGRESS ⇄ AWAITING_CUSTOMER_APPROVAL → COMPLETED
          (CANCELLED unpaid · REFUND_PENDING paid & cancelled / full-refund dispute → REFUNDED · DISPUTED ⇄ previous)
Milestone: PENDING → AWAITING_PAYMENT → PAID → IN_PROGRESS → SUBMITTED → APPROVED
Quotation: SUBMITTED / REVISED → ACCEPTED | REJECTED | WITHDRAWN | EXPIRED (WITHDRAWN/EXPIRED can be re-submitted → REVISED)
Invite:   INVITED → VIEWED → QUOTED | DECLINED | EXPIRED
```
Every project status change writes a timeline event (`timeline[]` in the project detail).

**Milestone rules.** FULL_UPFRONT bookings have exactly one milestone ("Full payment") paid with purpose `BOOKING`.
MILESTONES bookings are paid milestone by milestone with purpose `MILESTONE`, strictly in sequence: milestone 1 is due at
acceptance; the next one becomes due when the previous one is approved (or when the professional marks the whole job
complete, which makes all remaining milestones due). Completion can be approved only when every milestone is paid.
Completion is never auto-approved (reminders are sent instead).

**Recurring maintenance.** A quotation with `isRecurring: true` (MONTHLY, `visitsPerCycle`) is priced per month. Every month
is a milestone ("Month 1", "Month 2", …) paid with purpose `MILESTONE`. The next month is created automatically at
`recurring.nextCycleAt` (only when the previous month is paid) and the customer is notified. Either side can stop future
months (`stop-recurring`); unpaid future months are removed.

### 0.2 Shared DTOs

```ts
type PlaceRefDTO = { id: string; name: string; slug: string };
type CategoryRefDTO = { id: string; slug: string; name: string; shortName: string; icon: string | null }; // lucide icon name
type ServiceRefDTO = { id: string; slug: string; name: string; categoryId: string };
type PhotoDTO = { id: string; mediaId: string; url: string; width: number; height: number };
type ProjectPhotoDTO = PhotoDTO & { kind: 'SITE' | 'REFERENCE' | 'AI_ORIGINAL' | 'AI_DESIGN' | 'PROGRESS' | 'COMPLETION'; caption: string | null };
type ProfessionalSummaryDTO = {
  id: string;                 // professionalProfileId → public profile /professional/<id>
  displayName: string; businessName: string | null; avatarUrl: string | null;
  verified: boolean;          // only APPROVED profiles - show the "Verified" badge only when true
  ratingAvg: number;          // 0..5, one decimal
  ratingCount: number; completedJobsCount: number; experienceYears: number;
  city: PlaceRefDTO | null;
};
type NextActionDTO = { code: string; label: string; route: string | null; actionRequired: boolean };
type PaymentTargetDTO = {
  purpose: 'BOOKING' | 'MILESTONE'; referenceId: string; amount: number; milestoneId: string;
  route: string;              // "/pay?purpose=…&referenceId=…&returnTo=%2Fbooking%2F<id>"
};
```

`NextActionDTO.code` values (customer): `FINISH_REQUEST`, `WAITING_FOR_QUOTATIONS`, `FINDING_PROFESSIONALS`,
`REVIEW_QUOTATIONS` ("3 quotations to review"), `PAYMENT_PENDING` ("Payment pending" / "Milestone payment due"),
`AWAITING_SCHEDULE`, `SCHEDULED` ("Work scheduled for 12 Dec"), `IN_PROGRESS`, `APPROVE_MILESTONE`, `APPROVE_COMPLETION`,
`LEAVE_REVIEW`, `DISPUTE_OPEN`, `REFUND_PENDING`. Professional (jobs): `AWAITING_PAYMENT`, `SCHEDULE_JOB`, `START_JOB`,
`IN_PROGRESS`, `AWAITING_MILESTONE_PAYMENT`, `AWAITING_APPROVAL`, `DISPUTE_OPEN`, `REFUND_PENDING`. Use `route` when
`actionRequired` is true; render `label` as the card's status line.

---

## 1. Customer - project requests (`/api/v1/projects`, role CUSTOMER)

### 1.1 `POST /projects` - create a request (draft, or create + submit)
Body:

| Field | Type | Rules |
|---|---|---|
| `title` | string | 3-120, required |
| `description` | string? | ≤ 4000 (required with ≥ 10 chars to **submit**) |
| `categoryIds` | uuid[] | 1-8 active categories, required |
| `serviceIds` | uuid[]? | ≤ 20, each must belong to one of `categoryIds` |
| `propertyType` | enum | `HOUSE` (default) `APARTMENT_ROOFTOP` `FARMHOUSE` `HOUSING_SOCIETY` `COMMERCIAL` `OFFICE` `HOTEL` `RESTAURANT` `SCHOOL` `OTHER` |
| `plotSize` | string? | ≤ 40, e.g. "10 Marla", "1 Kanal" |
| `areaSqft` | number? | > 0 |
| `dimensions` | object? | `{ length?: number, width?: number, unit: 'FT' \| 'M' (default FT), notes?: string }` |
| `budgetMin`, `budgetMax` | int? | whole PKR, min ≤ max |
| `cityId` | uuid | a Pakistani city from `/locations` (must be ACTIVE to submit) |
| `areaId` | uuid? | must belong to `cityId` |
| `addressId` | uuid? | one of the customer's saved addresses (same city); fills `addressText`/pin |
| `addressText` | string? | ≤ 500 - either this or `addressId` is required to **submit** |
| `lat`, `lng` | number? | both or neither; inside Pakistan |
| `preferredStartDate` | date? | |
| `siteVisitRequested` | boolean | default false |
| `photoMediaIds` | uuid[]? | ≤ 12, your `PROJECT_PHOTO` uploads (stored as `SITE` photos) |
| `isCorporate` | boolean | default false; then `corporateInfo` required |
| `corporateInfo` | object? | `{ companyName (required), contactPerson?, designation?, ntn?, notes? }` |
| `targetProfessionalId` | uuid? | "Request a quote" from a public profile; must be an APPROVED professional. They are invited **in addition** to the matches (category not required, must serve the location). |
| `submit` | boolean | default false. `true` = create and submit in one step (verified phone required; nothing is created if submission fails). |

`source` is set by the server: `CORPORATE` when `isCorporate`, `DIRECT_BOOKING` with a `targetProfessionalId`, else `MANUAL`.

Response `201`: `{ project: ProjectDetailDTO, matching: MatchingSummaryDTO | null }` (`matching` only when submitted)
```ts
type MatchingSummaryDTO = { invitedCount: number; noMatches: boolean; requestedProfessionalNote: string | null };
```
Errors: `400 VALIDATION_ERROR` (fields), `400 CITY_NOT_AVAILABLE` (submit in a COMING_SOON city: "Poday Wala is not
available in Lahore yet…"), `403 PHONE_VERIFICATION_REQUIRED` (submit=true), `429`.
Side effects on submit: see 1.5.

### 1.2 `GET /projects` - my requests
Query: `page`, `pageSize`, `status?` (ProjectStatus csv), `group?` = `ACTIVE` (not draft/closed) | `DRAFTS` | `PAST`
(completed/cancelled/refunded). Sorted by last update.
Response: `Paginated<ProjectSummaryDTO>`
```ts
type ProjectSummaryDTO = {
  id: string; ref: string;               // "PW-PRJ-DA4V3C"
  title: string; status: ProjectStatus; statusLabel: string; source: string; propertyType: string;
  city: PlaceRefDTO | null; area: PlaceRefDTO | null; categories: CategoryRefDTO[];
  budgetMin: number | null; budgetMax: number | null;
  coverPhotoUrl: string | null; photoCount: number;
  invitedCount: number; activeQuotationCount: number;
  booking: { id: string; ref: string; status: BookingStatus; statusLabel: string; totalAmount: number } | null;
  noMatches: boolean;                    // nobody covers this area/category yet - admins were notified
  nextAction: NextActionDTO | null;
  submittedAt: string | null; createdAt: string; updatedAt: string;
};
```
Example item:
```json
{ "id": "01a1ff6f-750e-…", "ref": "PW-PRJ-DA4V3C", "title": "QA sample - Patio tiles and edging", "status": "AWAITING_QUOTATIONS",
  "statusLabel": "Waiting for quotations", "source": "MANUAL", "propertyType": "HOUSE",
  "city": { "id": "01a1ff22-e23a-…", "name": "Islamabad", "slug": "islamabad" }, "area": { "id": "…", "name": "F-8", "slug": "f-8" },
  "categories": [{ "id": "…", "slug": "pavers-hard-landscaping", "name": "Pavers & Hard Landscaping", "shortName": "Pavers", "icon": "brick-wall" }],
  "budgetMin": 80000, "budgetMax": 150000, "coverPhotoUrl": null, "photoCount": 0, "invitedCount": 1, "activeQuotationCount": 0,
  "booking": null, "noMatches": false,
  "nextAction": { "code": "WAITING_FOR_QUOTATIONS", "label": "Waiting for a quotation (1 professional invited)", "route": "/project/01a1ff6f-750e-…", "actionRequired": false },
  "submittedAt": "2026-11-21T18:47:36.997Z", "createdAt": "2026-11-21T18:47:36.974Z", "updatedAt": "2026-11-21T18:47:37.061Z" }
```

### 1.3 `GET /projects/:id` - project detail (owner only)
Response: `ProjectDetailDTO = ProjectSummaryDTO & {…}`:
```ts
{
  description: string | null; services: ServiceRefDTO[]; plotSize: string | null; areaSqft: number | null; dimensions: object | null;
  addressId: string | null; addressText: string | null; lat: number | null; lng: number | null;   // the customer's own address
  preferredStartDate: string | null; siteVisitRequested: boolean; isCorporate: boolean; corporateInfo: object | null;
  photos: ProjectPhotoDTO[];                        // signed URLs for private photos
  aiDesign: { generationId: string; sessionId: string; imageUrl: string | null; description: string | null;
              label: "AI visual concept - not a construction drawing"; route: "/design/<sessionId>" } | null;
  indicativeEstimate: { label: "Indicative estimate - …"; data: unknown } | null;   // from the estimator / AI (show the label!)
  materialsList: unknown | null;
  invites: { total: number; viewed: number; declined: number; quoted: number; expired: number };
  quotations: { total: number; active: number; lowestTotal: number | null; fastestDays: number | null };
  targetProfessional: ProfessionalSummaryDTO | null;
  timeline: Array<{ id: string; status: ProjectStatus; fromStatus: ProjectStatus | null;
                    label: string;               // "Request created", "Sent to professionals", "Quotation received", "Payment received", … ("Update" for notes)
                    note: string | null; byYou: boolean; createdAt: string }>;
  cancelledReason: string | null; cancelledAt: string | null; completedAt: string | null;
  actions: { canEdit: boolean;          // PATCH allowed (draft, or submitted without quotations)
             canEditScope: boolean;     // categories / city / area / requested professional editable (draft only)
             canSubmit: boolean; canCancel: boolean; canInvite: boolean; canCompareQuotations: boolean };
}
```
Example (excerpt):
```json
{ "invites": { "total": 1, "viewed": 0, "declined": 0, "quoted": 1, "expired": 0 },
  "quotations": { "total": 1, "active": 1, "lowestTotal": 84125, "fastestDays": 5 },
  "timeline": [
    { "status": "DRAFT", "fromStatus": null, "label": "Request created", "note": null, "byYou": true, "createdAt": "…" },
    { "status": "SUBMITTED", "fromStatus": "DRAFT", "label": "Request submitted", "note": null, "byYou": true, "createdAt": "…" },
    { "status": "AWAITING_QUOTATIONS", "fromStatus": "SUBMITTED", "label": "Sent to professionals", "note": "Sent to 1 professional.", "byYou": false, "createdAt": "…" },
    { "status": "QUOTATIONS_RECEIVED", "fromStatus": "AWAITING_QUOTATIONS", "label": "Quotation received", "note": "Quotation from Sample - Rawal Paving Works", "byYou": false, "createdAt": "…" } ],
  "actions": { "canEdit": false, "canEditScope": false, "canSubmit": false, "canCancel": true, "canInvite": true, "canCompareQuotations": true } }
```
Errors: `404`.

### 1.4 `PATCH /projects/:id` - edit
Allowed while **DRAFT** (everything) or **SUBMITTED / AWAITING_QUOTATIONS with no quotation yet** (everything except the
scope: `categoryIds`, `cityId`, `areaId`, `targetProfessionalId`). Body: any field of 1.1 except `submit`; nullable
fields accept `null` to clear (`description`, `plotSize`, `areaSqft`, `dimensions`, `budgetMin/Max`, `areaId`,
`addressId`, `addressText`, `lat/lng`, `preferredStartDate`, `corporateInfo`, `targetProfessionalId`).
`photoMediaIds` **replaces** the customer's site photos (AI photos are kept).
Response: `ProjectDetailDTO`. Errors: `400`, `404`, `409 SCOPE_LOCKED` ("The type of work and location cannot change
after the request was sent…"), `409 CONFLICT` (quotations already received / closed).
Drafts created by other modules (AI "Get this design installed", estimator - `source` `AI_DESIGN`/`MANUAL`/…) open in
the wizard as `/request/new?projectId=<id>`: load with GET, complete with PATCH, then submit.

### 1.5 `POST /projects/:id/submit` - send to professionals (verified phone)
Body `{}`. Validates completeness (categories, description ≥ 10, address) - missing fields come back together in one
`400 VALIDATION_ERROR` with `details.fields`. Then: DRAFT → SUBMITTED → matching → AWAITING_QUOTATIONS.

Matching: APPROVED professionals, accepting work, account active, offering ≥ 1 project category, with a service area
covering the location (whole city, or the project's area; a project without an area matches whole-city professionals
only). Ranked by rating, completed jobs, active paid-plan boost, recent activity; up to `projects.maxInvites` (default 10)
+ the requested professional. Each invited professional gets a `NEW_LEAD` notification. No match → status stays
AWAITING_QUOTATIONS, `noMatches: true`, admins (PROJECTS permission) get `PROJECT_NO_MATCHES`; a job retries matching
every 6 h for 14 days (customer gets `PROFESSIONALS_FOUND` when it succeeds).
Response: `{ project: ProjectDetailDTO, matching: MatchingSummaryDTO }`.
Errors: `400 VALIDATION_ERROR`, `400 CITY_NOT_AVAILABLE`, `403 PHONE_VERIFICATION_REQUIRED`, `404`, `409` (already submitted).

### 1.6 `POST /projects/:id/cancel` - cancel before payment
Body `{ reason: string (1-1000) }`. Allowed in DRAFT … AWAITING_PAYMENT. Closes active quotations (`REJECTED`, reason
"The customer cancelled this request."), closes open invites, cancels an unpaid booking. Notifies invited/quoting
professionals (`PROJECT_CANCELLED`). Repeating it returns the cancelled project unchanged.
Response: `ProjectDetailDTO`. Errors: `409 PROJECT_ALREADY_PAID` (`details: { bookingId, supportRoute }` → use booking cancel
or support), `409 PAYMENT_IN_PROGRESS` (a payment is being processed - try again in a few minutes), `404`.

### 1.7 `POST /projects/:id/invite` - invite another professional
Body `{ professionalId: uuid }`. Project must be AWAITING_QUOTATIONS / QUOTATIONS_RECEIVED. The professional must be
APPROVED, accepting work, offer one of the categories and serve the location. Up to `projects.maxManualInvites` (5)
extra invites. Notifies the professional (`NEW_LEAD`).
Response: `ProjectDetailDTO`. Errors: `409 PROFESSIONAL_NOT_ELIGIBLE` (message explains: not in this area / not this type
of work / not taking work), `409 CONFLICT` (already invited / limit reached / not open), `404`.

---

## 2. Customer - quotations

### 2.1 `GET /projects/:id/quotations` - comparison (owner)
Response:
```ts
{
  project: { id; ref; title; status };
  label: "Final professional quotation";
  summary: { totalCount: number; activeCount: number; lowestTotal: number | null; fastestDays: number | null };
  items: QuotationDTO[];      // active first (cheapest first), then accepted, then others. WITHDRAWN are hidden.
}
type QuotationDTO = {
  id: string; ref: string;              // "PW-QTN-9Z7DS9"
  projectId: string; status: QuotationStatus; statusLabel: string;   // REJECTED shows "Not selected"; past validUntil shows "Expired"
  label: "Final professional quotation"; revision: number;
  professional: ProfessionalSummaryDTO;
  serviceDescription: string;
  lineItems: Array<{ id: string; type: 'MATERIAL' | 'LABOUR' | 'TRANSPORT' | 'OTHER'; description: string; quantity: number; unitLabel: string | null; unitPrice: number; total: number }>;
  breakdown: { materialCost: number; labourCost: number; transportCost: number; otherCharges: number; otherChargesNote: string | null; subtotal: number; discount: number; total: number };
  total: number; estimatedDays: number | null; proposedStartDate: string | null;
  validUntil: string; isExpired: boolean;
  canAccept: boolean;                   // active, not expired, project still open
  terms: string | null; notes: string | null;
  paymentPlan: 'FULL_UPFRONT' | 'MILESTONES';
  milestones: Array<{ sequence: number; title: string; description: string | null; amount: number; dueAfterDays: number | null }>;
  recurring: { interval: 'MONTHLY'; visitsPerCycle: number | null; amountPerCycle: number } | null;
  flags: { lowestPrice: boolean; fastest: boolean };   // only set when ≥ 2 active quotations
  submittedAt: string; acceptedAt: string | null; rejectedAt: string | null; rejectionReason: string | null; withdrawnAt: string | null;
  createdAt: string; updatedAt: string;
};
```
Example (one item, abbreviated):
```json
{ "id": "01a1ff6f-d799-…", "ref": "PW-QTN-…", "status": "SUBMITTED", "statusLabel": "Submitted", "label": "Final professional quotation", "revision": 1,
  "professional": { "id": "01a1ff30-65c9-…", "displayName": "Sample - Rawal Paving Works", "businessName": "Sample - Rawal Paving Works", "avatarUrl": null,
                    "verified": true, "ratingAvg": 4, "ratingCount": 1, "completedJobsCount": 0, "experienceYears": 12, "city": { "name": "Rawalpindi", "…": "…" } },
  "lineItems": [{ "id": "…", "type": "MATERIAL", "description": "Natural stone paving slab", "quantity": 320, "unitLabel": "sq ft", "unitPrice": 280, "total": 89600 }, "…"],
  "breakdown": { "materialCost": 103600, "labourCost": 18000, "transportCost": 6500, "otherCharges": 0, "otherChargesNote": null, "subtotal": 128100, "discount": 3000, "total": 125100 },
  "total": 125100, "estimatedDays": 7, "proposedStartDate": null, "validUntil": "2026-12-05T18:59:59.999Z", "isExpired": false, "canAccept": true,
  "paymentPlan": "MILESTONES",
  "milestones": [{ "sequence": 1, "title": "Advance for materials", "description": null, "amount": 50000, "dueAfterDays": 0 },
                 { "sequence": 2, "title": "Balance on handover", "description": null, "amount": 75100, "dueAfterDays": 7 }],
  "recurring": null, "flags": { "lowestPrice": false, "fastest": false } }
```
Errors: `404`.

### 2.2 `GET /quotations/:id` - quotation detail
Customer of the project or the professional who wrote it (any other user → 404; professionals can never see a
competitor's quotation). Response: `QuotationDTO & { project: { id, ref, title, status }, revisions: Array<{ revision,
total, submittedAt }> (newest first), viewer: 'CUSTOMER' | 'PROFESSIONAL', bookingId: string | null }`.

### 2.3 `POST /quotations/:id/accept` - accept (verified phone)
Body `{}`. Quotation must be SUBMITTED/REVISED, `validUntil` in the future, project open. In one transaction: quotation
ACCEPTED, other active quotations REJECTED ("The customer selected another professional."), open invites closed, booking
created (`AWAITING_PAYMENT`, commission rate snapshot), milestones created, project → PROFESSIONAL_SELECTED →
AWAITING_PAYMENT. Repeating the call returns the same booking.
Response `200`: `{ booking: CustomerBookingDTO, payment: { purpose: 'BOOKING' | 'MILESTONE', referenceId: string, amount: number, route: string } }`
→ navigate to `payment.route` (`/pay?purpose=…&referenceId=…&returnTo=/booking/<id>`).
`purpose` is `BOOKING` (referenceId = bookingId) for FULL_UPFRONT, `MILESTONE` (referenceId = first milestone id) for
milestone plans and recurring maintenance. Notifications: accepted pro `QUOTATION_ACCEPTED`, others `QUOTATION_REJECTED`.
Errors: `409 QUOTATION_EXPIRED`, `409 CONFLICT` (withdrawn / declined / professional already selected / professional
unavailable), `403 PHONE_VERIFICATION_REQUIRED`, `404`.

### 2.4 `POST /quotations/:id/reject` - decline
Body `{ reason: string (1-1000) }`. SUBMITTED/REVISED → REJECTED (repeat = no-op). If no active quotation is left the
project returns to AWAITING_QUOTATIONS. Notifies the professional (`QUOTATION_REJECTED`, with the reason).
Response: quotation detail (2.2). Errors: `409`, `404`.

---

## 3. Customer - bookings & milestones

### 3.1 `GET /bookings` - my bookings
Query: `page`, `pageSize`, `status?` (BookingStatus csv). Response: `Paginated<BookingListItemDTO>`
```ts
type BookingListItemDTO = {
  id; ref;                                   // "PW-BKG-MYQ701"
  status: BookingStatus; statusLabel: string;
  project: { id; ref; title; status; city; area; categories: CategoryRefDTO[] };
  professional: ProfessionalSummaryDTO; customerFirstName: string;
  totalAmount: number; paidAmount: number; paymentPlan; isRecurring: boolean;
  scheduledStart: string | null; scheduledEnd: string | null;
  nextMilestone: { id; sequence; title; amount; status: MilestoneStatus; statusLabel } | null;
  nextAction: NextActionDTO | null; createdAt; updatedAt;
};
```

### 3.2 `GET /bookings/:id` - booking detail (customer)
Response `CustomerBookingDTO` (real example from accept, abbreviated):
```json
{ "id": "01a1ff6f-d7d1-…", "ref": "PW-BKG-MYQ701", "status": "AWAITING_PAYMENT", "statusLabel": "Awaiting payment", "quotationId": "01a1ff6f-d799-…",
  "totalAmount": 125100, "paidAmount": 0, "outstandingAmount": 125100, "paymentPlan": "MILESTONES",
  "scheduledStart": null, "scheduledEnd": null, "startedAt": null, "completedAt": null, "approvedAt": null, "cancelledAt": null, "cancellationReason": null,
  "recurring": null,
  "milestones": [
    { "id": "01a1ff6f-d7d4-…a7b6", "sequence": 1, "title": "Advance for materials", "description": null, "amount": 50000, "status": "AWAITING_PAYMENT", "statusLabel": "Payment due",
      "dueDate": null, "paidAt": null, "submittedAt": null, "approvedAt": null, "cycle": null },
    { "id": "01a1ff6f-d7d4-…f0ec", "sequence": 2, "title": "Balance on handover", "description": null, "amount": 75100, "status": "PENDING", "statusLabel": "Upcoming", "…": "…" } ],
  "progressUpdates": [], "payments": [], "openDispute": null, "conversationId": null,
  "project": { "id": "01a1ff6f-750e-…", "ref": "PW-PRJ-DA4V3C", "title": "QA sample - Patio tiles and edging", "status": "AWAITING_PAYMENT",
               "city": { "name": "Islamabad", "…": "…" }, "area": { "name": "F-8", "…": "…" }, "addressText": "House 7, Street 22, F-8/3, Islamabad" },
  "professional": { "id": "01a1ff30-65c9-…", "displayName": "Sample - Rawal Paving Works", "verified": true, "…": "…", "phone": null },
  "nextPayment": { "purpose": "MILESTONE", "referenceId": "01a1ff6f-d7d4-…a7b6", "amount": 50000, "milestoneId": "01a1ff6f-d7d4-…a7b6",
                   "route": "/pay?purpose=MILESTONE&referenceId=01a1ff6f-d7d4-…a7b6&returnTo=%2Fbooking%2F01a1ff6f-d7d1-…" },
  "nextAction": { "code": "PAYMENT_PENDING", "label": "Payment pending", "route": "/pay?purpose=MILESTONE&…", "actionRequired": true },
  "actions": { "canCancel": true, "cancelCreatesRefund": false, "canApproveCompletion": false, "canRequestChanges": false, "canDispute": false,
               "canReview": false, "canStopRecurring": false, "approvableMilestoneIds": [] } }
```
Field notes: each milestone also carries the customer's actions - `canPay` (the milestone to pay next, in sequence),
`canApprove` (submitted, waiting for you → `POST /milestones/:id/approve`) and `payment: PaymentTargetDTO | null`
(open `payment.route`); `milestones[].cycle` = `{ start, end }` for recurring months; `progressUpdates[]` = `{ id, type: 'PROGRESS' |
'COMPLETION', title, body, percentComplete, byProfessional, photos: PhotoDTO[], createdAt }` (newest first, ≤ 50);
`payments[]` = `{ id, ref, purpose, milestoneId, amount, method, status, paidAt, refundedAmount, invoiceId, createdAt }`
(invoice → `/invoice/<invoiceId>`); `professional.phone` is shown only while the booking is paid and active;
`openDispute` = `{ id, ref, status }` → `/support/<id>`; `conversationId` → `/chat/<id>` (or open one with
`POST /conversations`). Actions: `canCancel` (+ `cancelCreatesRefund` when already paid), `canApproveCompletion`,
`canRequestChanges`, `canDispute` (→ `/support/new?bookingId=<id>`), `canReview` (→ `/review/new?bookingId=<id>`),
`canStopRecurring`, `approvableMilestoneIds` (POST /milestones/:id/approve).

### 3.3 `POST /bookings/:id/approve-completion`
Body `{}`. AWAITING_CUSTOMER_APPROVAL → COMPLETED (repeat = no-op): all milestones APPROVED, project COMPLETED,
commission records EARNED, professional's completed-jobs count +1. Notifies the professional (`COMPLETION_APPROVED`) and
prompts the customer for a review (`REVIEW_PROMPT` → `/review/new?bookingId=`).
Response: `CustomerBookingDTO`. Errors: `409 MILESTONE_PAYMENT_DUE` (`details.payment: PaymentTargetDTO` - pay the
remaining milestone first), `409` (not marked complete yet), `404`.

### 3.4 `POST /bookings/:id/request-changes`
Body `{ note: string (1-2000) }`. AWAITING_CUSTOMER_APPROVAL → IN_PROGRESS (submitted milestones reopened). The note is
added to the timeline and sent to the professional (`CHANGES_REQUESTED`). Response: `CustomerBookingDTO`.

### 3.5 `POST /bookings/:id/cancel`
Body `{ reason: string (1-1000) }`. Only **before work starts** (AWAITING_PAYMENT, CONFIRMED, SCHEDULED).
Unpaid → booking & project CANCELLED. Paid → booking & project **REFUND_PENDING**, payout held, and refund requests are
opened through the payments refunds service for everything refundable (finance approves/completes them; when all money
is refunded the booking and project become REFUNDED). The professional is notified (`BOOKING_CANCELLED`).
Response: `CustomerBookingDTO`. Errors: `409 BOOKING_NOT_CANCELLABLE` (work started - `details.supportRoute`),
`409 PAYMENT_IN_PROGRESS`, `404`.

### 3.6 `POST /bookings/:id/stop-recurring`
Body `{}`. Recurring bookings only: stops future months (unpaid future months are removed; the current month continues).
Notifies the professional (`RECURRING_STOPPED`). Response: `CustomerBookingDTO` (`recurring.stoppedAt` set). Errors: `409`.

### 3.7 `POST /milestones/:id/approve`
Body `{}`. The booking's customer approves a SUBMITTED milestone (repeat = no-op). The next milestone becomes due
(`MILESTONE_PAYMENT_DUE` notification) or, if already paid, in progress. For recurring months the month's commission is
earned. Notifies the professional (`MILESTONE_APPROVED`). Response: `CustomerBookingDTO`. Errors: `409` (not submitted /
booking not in progress), `404`.

---

## 4. Conversations (`/api/v1/conversations`, customer or professional participants)

```ts
type ConversationDTO = {
  id; projectId; project: { id; ref; title; status };
  myRole: 'CUSTOMER' | 'PROFESSIONAL';
  customer: { id: string; firstName: string; avatarUrl: string | null };
  professional: ProfessionalSummaryDTO;
  lastMessage: { id; preview: string; senderIsMe: boolean; hasAttachments: boolean; createdAt: string; safetyFlag: SafetyFlag | null } | null;
  unreadCount: number; lastMessageAt: string | null;
  canSend: boolean; readOnlyReason: string | null;      // e.g. "The customer selected another professional for this project."
  safetyReminder: "Poday Wala is 100% cashless. Never pay in cash or outside the app.";
  createdAt: string;
};
type SafetyFlag = 'OFF_PLATFORM_PAYMENT' | 'CONTACT_SHARING';
type MessageDTO = {
  id; conversationId; senderUserId; isMine: boolean; body: string;
  attachments: Array<{ id; url; width; height; mimeType }>;
  readAt: string | null; createdAt: string;
  safety: { flag: SafetyFlag; notice: string } | null;   // render as a warning banner under the message (both sides see it)
};
```
Safety notices: `OFF_PLATFORM_PAYMENT` - "Payments outside Poday Wala are not allowed. Always pay through the app
(JazzCash, Easypaisa, Raast or card) so your payment is recorded and protected. Never pay in cash." (detects cash / naqd /
pay directly / outside the app / bank or IBAN details / "send money to my JazzCash number" …). `CONTACT_SHARING` - phone
numbers shared before the booking is paid. Messages are never blocked.

| Endpoint | Description |
|---|---|
| `GET /conversations?projectId=&page=&pageSize=` | My conversations (as customer or as professional), latest activity first. → `Paginated<ConversationDTO>` |
| `POST /conversations` `{ projectId, professionalId }` | Customer: with a professional who is invited, quoted or booked. Professional: their own `professionalId` on a lead they are invited to. Returns the existing conversation (`200`) or a new one (`201`). Errors: `409` (customer - professional not involved), `404`. |
| `GET /conversations/:id` | `ConversationDTO` (participants only, else 404). |
| `GET /conversations/:id/messages?after=&before=&limit=` | Ascending order. No cursor = latest `limit` (default 50, max 100). `before=<messageId>` = older page; `after=<messageId>` = newer messages (polling). → `{ items: MessageDTO[], hasMore: boolean }` |
| `POST /conversations/:id/messages` `{ body?: string (≤ 4000), attachmentMediaIds?: uuid[] (≤ 5, CHAT_ATTACHMENT) }` | Body or at least one attachment. → `201 MessageDTO`. `409` when `canSend` is false. The other participant gets `NEW_MESSAGE` (collapsed: one unread notification per 15 min per conversation). |
| `POST /conversations/:id/read` | Marks the other participant's messages read → `{ readCount }`. |

Example message list:
```json
{ "items": [
  { "id": "01a1ff6f-d861-…", "conversationId": "01a1ff6f-d82a-…", "senderUserId": "01a1ff30-6663-…", "isMine": true,
    "body": "Salam! Can you start next Monday? (QA sample message)", "attachments": [], "readAt": null, "createdAt": "2026-11-21T18:48:02.401Z", "safety": null },
  { "id": "01a1ff6f-d8ab-…", "conversationId": "01a1ff6f-d82a-…", "senderUserId": "01a1ff30-65c3-…", "isMine": false,
    "body": "Walaikum salam. Yes, Monday works. Please pay the advance in the app.", "attachments": [], "readAt": null, "createdAt": "2026-11-21T18:48:02.475Z", "safety": null } ],
  "hasMore": false }
```

---

## 5-7. (removed) Professional leads, quotations and jobs

SINGLE-VENDOR (2026-11-23): `/api/v1/pro/*` no longer exists. Poday Wala staff prepare the quotation and run the job
through the admin API - see `docs/api/admin.md` §6 (requests: assign, site visit, decline), §7 (quotation:
`POST /admin/projects/:id/quotation`, `PUT /admin/quotations/:id`, `POST /admin/quotations/:id/withdraw` - same
`QuotationInput` body and server-computed totals as before), §8 (jobs: schedule, team, start, progress, milestones,
complete, stop-recurring, calendar, my-jobs) and §10 (project chat).

## 8. Support - complaints & disputes (`/api/v1/support`, any signed-in user)

| Endpoint | Description |
|---|---|
| `GET /support/categories` | `{ items: [{ key, label }] }` - QUALITY "Quality of work", DELAY "Delay or no-show", PAYMENT, REFUND, CANCELLATION, BEHAVIOUR, OFF_PLATFORM_PAYMENT "Asked to pay outside the app", SAFETY, DELIVERY, PRODUCT, ACCOUNT, OTHER. |
| `POST /support/complaints` | Open a case (see below) → `201 ComplaintDetailDTO` |
| `GET /support/complaints?status=&page=&pageSize=` | Cases I raised **and** disputes raised about me (`myRole: 'AGAINST_ME'`) → `Paginated<ComplaintSummaryDTO>` |
| `GET /support/complaints/:id` | Parties only (else 404) → `ComplaintDetailDTO` (internal admin notes are never included) |
| `POST /support/complaints/:id/messages` `{ body (1-4000), attachmentMediaIds? (≤ 6 CHAT_ATTACHMENT) }` | Reply (raiser or the other party of a dispute) → `201 ComplaintDetailDTO`. A reply to "Waiting for your reply" moves the case back to "In review". `409` when closed. |

Create body: `{ type: 'COMPLAINT' (default) | 'DISPUTE', category, subject (3-150), description (10-4000),
projectId? | bookingId? | orderId? | paymentId? (at most one), attachmentMediaIds? (≤ 6 CHAT_ATTACHMENT) }`.
Rules: a referenced booking/project/order/payment must involve you (else 404). A **DISPUTE** needs a paid booking, order
or payment (a project or booking/milestone payment resolves to its booking). Booking disputes: booking must be paid and
not closed (completed bookings up to 30 days after approval); one open dispute per booking. Effects: booking + project
→ **DISPUTED** (previous status remembered), payout held (`payoutHold`), payments and job actions on the booking are
blocked; the other party gets `DISPUTE_OPENED`; support admins get `DISPUTE_OPENED`/`COMPLAINT_CREATED`.
Errors: `400` (`fields.type`: dispute without a subject), `409 NOT_DISPUTABLE` (unpaid → cancel instead, or too late),
`409` (dispute already open), `404`.
```ts
type ComplaintSummaryDTO = {
  id; ref;                       // "PW-CMP-…"
  type: 'COMPLAINT' | 'DISPUTE'; category; categoryLabel; subject;
  status: 'OPEN' | 'IN_REVIEW' | 'AWAITING_USER' | 'RESOLVED' | 'REJECTED'; statusLabel;   // AWAITING_USER = "Waiting for your reply"
  myRole: 'RAISED_BY_ME' | 'AGAINST_ME';
  subjectRef: { kind: 'BOOKING' | 'ORDER' | 'PROJECT' | 'PAYMENT'; id; ref; route: string | null } | null;
  payoutHold: boolean; createdAt; updatedAt; resolvedAt: string | null;
};
type ComplaintDetailDTO = ComplaintSummaryDTO & {
  description: string; resolution: string | null; resolutionType: ResolutionType | null; resolutionLabel: string | null; refundId: string | null;
  attachments: Array<{ id; url; width; height }>;      // photos attached when the case was opened
  messages: Array<{ id; body; author: { isMe: boolean; role: 'YOU' | 'SUPPORT' | 'OTHER_PARTY'; name: string };   // SUPPORT name = "Poday Wala Support"
                    attachments: Array<{ id; url; width; height }>; createdAt }>;
  canReply: boolean;
};
// messages[0] is the opening description. ResolutionType: NO_ACTION | PARTIAL_REFUND | FULL_REFUND | REWORK | WARNING | OTHER.
```

---

## 9. Payments integration (BOOKING / MILESTONE purposes)

The app never sends amounts. It opens `/pay?purpose=<BOOKING|MILESTONE>&referenceId=<id>&returnTo=/booking/<bookingId>`
(the PAYMENTS screen calls `GET /api/v1/payments/payable` → our server-side resolver).

| Purpose | referenceId | Payable when | Amount | Errors from the resolver |
|---|---|---|---|---|
| `BOOKING` | bookingId | FULL_UPFRONT (non-recurring) booking AWAITING_PAYMENT, caller is its customer | booking total | `404`, `409 ALREADY_PAID`, `409 USE_MILESTONE_PAYMENT` (`details: { purpose, referenceId }`) |
| `MILESTONE` | milestoneId | MILESTONES plan or recurring month, milestone AWAITING_PAYMENT, all earlier milestones paid, booking payable (not disputed/cancelled) | milestone amount | `404`, `409 ALREADY_PAID`, `409 MILESTONE_SEQUENCE` (`details.referenceId` of the milestone to pay first), `409 USE_BOOKING_PAYMENT`, `409` not due yet |

On verified success (payments transaction): milestone PAID (or IN_PROGRESS mid-job), booking CONFIRMED on its first
payment (project PAID), CommissionRecord PENDING (rate snapshot from acceptance; default 10% for services, overridden by
commission rules: professional > subcategory > category > project source > promotion > default), ledger PAYMENT_CAPTURE
(Dr GATEWAY_CLEARING collected / Cr PROFESSIONAL_PAYABLE net / Cr PLATFORM_COMMISSION_REVENUE commission; a platform
discount code reduces platform revenue, never the professional's net). The payments module notifies payer/payee; the
professional also gets "Customer paid - schedule the job" after the first payment. Refunds: the payments module reverses
the ledger and commissions; we move booking + project to REFUNDED when everything collected was refunded.

---

## 10. Notifications sent by this slice

`data.route` is always set (deep link). Category PROJECTS unless noted.

| Type | To | Route |
|---|---|---|
| `NEW_LEAD` | invited professionals | `/pro/lead/<projectId>` |
| `PROJECT_NO_MATCHES` | admins (PROJECTS) | `/admin/projects/<projectId>` |
| `PROFESSIONALS_FOUND` | customer (re-matching / admin invite) | `/project/<id>` |
| `PROJECT_CANCELLED` | invited/quoting professionals | `/pro/lead/<projectId>` |
| `QUOTATION_RECEIVED` / `QUOTATION_REVISED` / `QUOTATION_WITHDRAWN` | customer | `/project/<id>/compare` / `/quotation/<id>` / `/project/<id>` |
| `QUOTATION_ACCEPTED` / `QUOTATION_REJECTED` / `QUOTATION_EXPIRED` | professional | `/pro/job/<bookingId>` / `/pro/lead/<projectId>` |
| `BOOKING_PAYMENT_RECEIVED` | professional (first payment) | `/pro/job/<bookingId>` |
| `BOOKING_SCHEDULED`, `JOB_STARTED`, `PROGRESS_UPDATE`, `MILESTONE_SUBMITTED`, `JOB_COMPLETED`, `APPROVAL_REMINDER` | customer | `/booking/<id>` |
| `MILESTONE_PAYMENT_DUE`, `RECURRING_CYCLE_DUE` (PAYMENTS category) | customer | `/booking/<id>` |
| `MILESTONE_APPROVED`, `COMPLETION_APPROVED`, `CHANGES_REQUESTED`, `BOOKING_CANCELLED`, `RECURRING_STOPPED` | professional | `/pro/job/<id>` |
| `REVIEW_PROMPT` | customer | `/review/new?bookingId=<id>` |
| `RECURRING_STOPPED` | customer (when the pro stops) | `/booking/<id>` |
| `NEW_MESSAGE` | other participant | `/chat/<conversationId>` |
| `APPROVAL_OVERDUE` | admins (PROJECTS, SUPPORT) | `/admin/bookings/<id>` |
| `REFUND_REQUIRED`, `PAYMENT_NEEDS_REFUND` (PAYMENTS) | admins (FINANCE) - only when an automatic refund request failed | `/admin/bookings/<id>` / `/admin/payments/<id>` |
| `DISPUTE_OPENED` (ACCOUNT) | other party (+ support admins) | `/support/<id>` |
| `COMPLAINT_CREATED`, `COMPLAINT_REPLY` (ACCOUNT) | support admins | `/admin/support/<id>` |
| `COMPLAINT_REPLY`, `COMPLAINT_RESOLVED` (ACCOUNT) | parties | `/support/<id>` |

---

## 11. Background jobs & owner settings

| Job | Every | Does |
|---|---|---|
| `projects.expireQuotations` | 15 min | SUBMITTED/REVISED past `validUntil` → EXPIRED (project back to AWAITING_QUOTATIONS when none left); professional notified |
| `projects.expireInvites` | 60 min | unanswered invites older than `projects.inviteExpiryDays` (7) → EXPIRED; projects left without anyone to quote are flagged for re-matching |
| `projects.recurringCycles` | 30 min | creates the next monthly milestone at `nextCycleAt` (only when the previous month is paid), notifies the customer |
| `projects.approvalReminders` | 60 min | reminds the customer to approve completed work after `projects.approvalReminderAfterHours` (48) every `projects.approvalReminderEveryHours` (72), up to `projects.approvalReminderMax` (3), then asks admins to follow up. Never auto-approves. |
| `projects.rematchUnmatched` | 6 h | re-runs matching for projects nobody can quote on, for `projects.rematchWindowDays` (14) |

Settings (AppSetting, optional - defaults apply): typed `projects.maxInvites` (10), `quotations.defaultValidityDays` (14);
untyped with defaults `projects.inviteExpiryDays` 7, `projects.maxManualInvites` 5, `projects.approvalReminderAfterHours`
48, `projects.approvalReminderEveryHours` 72, `projects.approvalReminderMax` 3, `projects.rematchWindowDays` 14,
`support.disputeWindowDays` 30. No environment variables.

---

## 12. Service functions for other slices

| Function | Module | For | Notes |
|---|---|---|---|
| `createDraftProject(input, tx?)` → `{ id, ref, route }` | `src/modules/projects/projects.service.ts` | AI ("Get this design installed"), ENGAGEMENT (estimator) | Creates a DRAFT for `customerId` with `source`, city/area, optional categories/services, `aiDesignId`, photos (`{ mediaId, kind: 'AI_ORIGINAL' \| 'AI_DESIGN' \| 'SITE' …}` owned by the customer), `indicativeEstimate`, `materialsList`. Pass `tx` to run inside your transaction. Then open `route` (`/request/new?projectId=<id>`). |
| `inviteProfessionalAsAdmin(adminUserId, projectId, professionalId)` | same | ADMIN (`requireAdmin('PROJECTS')`) | For `noMatches` projects; professional must be approved, accepting work and cover the location (category not required). Audited; notifies professional and customer. |
| `resolveComplaint({ complaintId, actorUserId, outcome: 'RESOLVED' \| 'REJECTED', resolutionType?, resolution, refundId?, bookingOutcome?, req? })` | `src/modules/support/service.ts` | ADMIN (`requireAdmin('SUPPORT')`) | Posts the resolution in the case, ends a booking dispute: `bookingOutcome` `RESTORE` (default; NO_ACTION/WARNING/PARTIAL_REFUND/OTHER), `IN_PROGRESS` (default for REWORK), `COMPLETED` (applies completion: commission EARNED), `REFUND_PENDING` (default for FULL_REFUND - payout stays held and refund requests are opened automatically unless `refundId` is given). Audited, both parties notified. Returns the raiser's `ComplaintDetailDTO`. |
| `addSupportReply({ complaintId, authorUserId, body, isInternal?, attachmentMediaIds?, awaitUser? })` | same | ADMIN | Public replies notify the parties; `awaitUser` sets "Waiting for your reply"; internal notes stay hidden. |
| `setComplaintStatus({ complaintId, actorUserId, status: 'IN_REVIEW' \| 'AWAITING_USER', assignToSelf? })` | same | ADMIN | Audited. |
| `requestBookingRefunds({ bookingId, reason, requestedByUserId, complaintId? })` | `src/modules/projects/refunds.ts` | ADMIN / internal | Opens refund requests (payments refunds service) for everything still refundable on a booking. |
| `completeBookingInTx(tx, bookingId, actorUserId, note)` | `src/modules/projects/bookings.service.ts` | internal | Completion side effects (lock project then booking first). |
