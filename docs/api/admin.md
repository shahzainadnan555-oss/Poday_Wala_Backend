# Admin (owner / staff app) - API contract

Owner: **WS2** (backend, `src/modules/admin/**`; tests `tests/admin/**`). Consumer: **WS4** (frontend `src/app/admin/**`,
`src/lib/api/admin/*.ts`). Source: `docs/SINGLE_VENDOR_PLAN.md` §4.1 (this file is the exact, maintained copy - WS2
updates it whenever an endpoint lands or changes; WS4 builds against it). Binding rules: `docs/ARCHITECTURE.md`.

Status legend used below: **N** = new endpoint (WS2 builds it) · **E** = exists in an admin sub-plugin today (becomes
live once `admin/routes.ts` registers the plugin) · **T** = exists but is trimmed / extended as described.
**Status (2026-11-24): every endpoint below is live** - `admin/routes.ts` composes the sub-plugins (`ADMIN_PLUGINS`). Implementation details and exact DTO shapes are in the appendix "WS2 implementation notes" at the end of this file.

---

## 0. Conventions

| Topic | Rule |
|---|---|
| Base path | `/api/v1/admin` |
| Auth | `Authorization: Bearer <accessToken>`. 401 without a session. The user needs role `ADMIN` plus the permission named per route (`adminGuard(...)` in `admin/common.ts`); `SUPER_ADMIN` passes every check. Missing permission → `403 FORBIDDEN` with `details.requiredPermission` (one) or `details.requiredPermissions` (any-of). Permissions are re-read from the database on every request. |
| FIELD_TEAM | A user whose only permission is `FIELD_TEAM` may call **only** `GET /my-jobs`, `GET /bookings/:id` (assigned bookings), and the start / progress / milestone-submit / complete actions of §8 on bookings they are assigned to (a `JobAssignment` whose `teamMember.userId` = them). Anything else → 403. Note: `adminGuard()` with no permission ("any admin") would admit them - routes that are not for field staff must name a permission. |
| Validation | zod on params / query / body (`parseBody` etc. from `src/lib/http.ts`). Unknown fields are stripped. Field errors → `400 VALIDATION_ERROR` with `details.fields` (map with `applyFieldErrors`). |
| Pagination | `?page=1&pageSize=20` (max 100) → `{ items, page, pageSize, total, hasMore }`. Lists also accept `sort` / `order` (`asc`/`desc`) where noted. |
| Money | Whole PKR integers. All totals are computed by the server. |
| Dates | ISO-8601 UTC; date inputs accept `YYYY-MM-DD` (Pakistan day) or a full ISO date-time. |
| Audit | Every mutation writes `AuditLog` via `adminAudit(req, { action, entityType, entityId, before, after })` inside its transaction. Action names: `admin.<area>.<verb>` (e.g. `admin.store.product.update`, `admin.booking.schedule`, `admin.settings.update`). |
| Actor | Staff act on the hidden house records (`src/lib/house.ts getHouse()` → `storeId`, `teamProfileId`). Timelines, status events, progress updates and messages record the **staff user** as actor/author, never the house user. |
| Media | Upload with `POST /api/v1/media` (multipart `file`, `kind`), then pass the ids. Kinds: `PRODUCT_IMAGE` (any staff with CATALOG may attach media uploaded by another CATALOG staff member), `PROGRESS_PHOTO`, `COMPLETION_PHOTO`, `CHAT_ATTACHMENT` (uploaded by the acting staff user). |
| Errors | `{ error: { code, message, details? } }`. Codes used here besides the common ones: `HOUSE_ACCOUNT` (409, the house user cannot be suspended / deleted), `LAST_SUPER_ADMIN` (409), `INVALID_TRANSITION` (409), `HOUSE_NOT_READY` (503, house records missing and could not be created). |
| Labels | Never return "commission", "settlement", "payout", "seller", "supplier" or "professional" in user-visible strings. `PLATFORM_COMMISSION_REVENUE` is labelled "Sales revenue". |

## 0.1 Permission matrix (summary)

| Permission | Areas |
|---|---|
| any admin | `GET /dashboard` (sections the caller lacks are `null`), `GET/POST /notes` (not FIELD_TEAM-only) |
| SUPER_ADMIN | everything; staff & permissions (§19), audit log (§20), `otp.*` / `sms.*` settings |
| CATALOG | store products (§3), sections / categories / units (§4), services & rate cards (§5), reviews moderation (§15) |
| PROJECTS | service requests (§6), quotations (§7), jobs / calendar (§8), team (§9), project chat (§10) |
| FIELD_TEAM | assigned jobs only (§8: `my-jobs`, start, progress, milestone submit, complete) |
| ORDERS | orders (§11), delivery fees (§12, also SETTINGS) |
| FINANCE | revenue (§2), payments, refunds, reconciliation, ledger balances, invoices, expenses (§13) |
| USERS | customers (§14) |
| SUPPORT | complaints & disputes (§16) |
| SETTINGS | settings (§17), cities (§18), delivery fees (§12, also ORDERS) |
| AI | AI designer admin (§21) |
| MARKETING | banners, discount codes (§22) |
| VERIFICATION | unused |

---

## 1. Dashboard - any admin

**N** `GET /dashboard` (rewrites `admin/dashboard.ts buildDashboard`). Response sections (each `null` when the caller lacks the permission):

```ts
{
  sales: { today, last7Days, last30Days: { orders: number; services: number; ai: number; total: number; testMode: number } } | null,   // FINANCE
  orders: { toConfirm: number /* PAID */, toDispatch: number /* CONFIRMED|PROCESSING */, outForDelivery: number } | null,               // ORDERS
  services: { newRequests: { count: number; oldestAt: string | null }, siteVisitsToday: number, quotationsAwaitingCustomer: number,
              quotationsExpiring48h: number, jobsToSchedule: number /* PAID, no dates */, jobsToday: number, awaitingApproval: number,
              unreadMessages: number } | null,                                                                                         // PROJECTS
  support: { openComplaints: number; openDisputes: number } | null,                                                                   // SUPPORT
  store: { lowStock: number /* trackInventory && stock <= store.lowStockThreshold */, withoutPhotos: number } | null,                  // CATALOG
  finance: { refundsPending: number; refundsFailed: number; paymentsNeedingReview: number } | null,                                    // FINANCE
  ai: { spendTodayUsd: number; budgetUsd: number } | null,                                                                            // AI
  todaysJobs: Array<{ bookingId, ref, projectTitle, customerFirstName, scheduledStart, status, teamLead: string | null }> | null,      // PROJECTS
  alerts: Array<{ code: string; severity: 'CRITICAL' | 'WARNING' | 'INFO'; count: number; message: string; route: string }>
}
```

Alert codes follow today's pattern; removed: `VERIFICATIONS_PENDING`, `PROJECTS_NO_MATCHES`, `SETTLEMENTS_ON_HOLD`,
`PRODUCTS_PENDING_REVIEW`. New critical alert `HOUSE_UNHEALTHY` when the house store is not APPROVED or the house user is
not ACTIVE (the whole catalogue would be hidden).

## 2. Revenue - FINANCE (P2)

**N** `GET /revenue?from&to&groupBy=day|week|month` (rewrites `buildRevenueReport`, computed from payments, not commission
records): `sales = Σ captured (ORDER + BOOKING + MILESTONE) − refunds − platform discounts`, `aiSales`, `expenses`,
`net = sales + aiSales − expenses`, per bucket and totals. Simulator payments are excluded (`testMode` totals reported separately).

## 3. Store products and plants - CATALOG

Thin wrappers around `src/modules/suppliers/products.ts` (`createOwnProduct`, `updateOwnProduct`, `changeOwnProductStatus`,
`changeOwnProductStock`, `listOwnProducts`) called with the house store and the staff user as actor. Staff products skip
moderation (status `ACTIVE` publishes directly).

| | Method & path | Body / query | Notes |
|---|---|---|---|
| N | `GET /store/products` | `?q&status&categoryId&subcategoryId&lowStock=true&noPhoto=true&page&pageSize&sort` | Product rows incl. stock, variant count, photo count, status. `lowStock` uses setting `store.lowStockThreshold`. |
| N | `POST /store/products` | the existing supplier product input (`suppliers/schemas.ts`): name, categoryId, subcategoryId?, unitId, price, compareAtPrice?, description, specs[], imageMediaIds[], variants[] (sizes), colorOptions[], trackInventory, stockQuantity, minOrderQty, stepQty, maxOrderQty?, leadTimeDays?, status (`DRAFT`\|`ACTIVE`) | → 201 product detail DTO |
| N | `GET /store/products/:id` | | full detail (variants, colours, specs, images, stock) |
| N | `PATCH /store/products/:id` | partial of the create body | |
| N | `POST /store/products/:id/status` | `{ status: 'ACTIVE' \| 'INACTIVE' \| 'ARCHIVED' \| 'DRAFT' }` | |
| N | `POST /store/products/:id/stock` | `{ delta?: int, set?: int, variantId?: uuid, note?: string }` (exactly one of delta / set) | writes `InventoryMovement` |
| N | `GET /store/products/:id/inventory` | `?page` | inventory movements |
| E | `POST /catalog/products/:id/feature` | `{ until?: datetime \| null }` | |
| E | `POST /catalog/products/:id/deactivate` | `{ reason }` | |
| E | `GET /catalog/products`, `GET /catalog/products/:id` | | read-only moderation views (kept) |
| removed | `POST /catalog/products/:id/approve`, `/reject` | | |

## 4. Sections, categories and units - CATALOG

**E** `GET /catalog/categories`, `PATCH /catalog/categories/:id`, `POST /catalog/categories/reorder`;
`GET|POST /catalog/subcategories`, `PATCH|DELETE /catalog/subcategories/:id`, `POST /catalog/subcategories/reorder`
(plant sections and sub-sections from `docs/plant-taxonomy.json`); `GET|POST /catalog/units`, `PATCH|DELETE /catalog/units/:id`,
`POST /catalog/units/reorder`.

## 5. Service catalogue and prices - CATALOG

**E** `GET|POST /catalog/services`, `PATCH|DELETE /catalog/services/:id`, `POST /catalog/services/reorder`.
  Body/item field `imageMediaId` (PUBLIC `PRODUCT_IMAGE` upload by a CATALOG/SUPER_ADMIN staff member; `null` removes it);
  items return `image { mediaId, url, width, height } | null` and `imageUrl`.

| | Method & path | Body / query |
|---|---|---|
| N | `GET /rate-cards` | `?serviceId&cityId&active` |
| N | `POST /rate-cards` | `{ key, label, serviceId?, categoryId?, cityId? (null = all cities), unitId, rate, minCharge?, notes?, active? }` |
| N | `PATCH /rate-cards/:id` | partial |
| N | `DELETE /rate-cards/:id` | soft (`active = false`) when referenced, else deleted |

## 6. Service requests inbox - PROJECTS

| | Method & path | Body / query | Notes |
|---|---|---|---|
| T | `GET /projects` | `?stage=NEW\|QUOTED\|ACCEPTED\|ACTIVE\|DONE&assignedTo=me\|<userId>&siteVisit=today&q&cityId&page` | NEW = submitted, no quotation yet (with age) |
| T | `GET /projects/:id` | | adds photos, address, AI design, estimate, conversation id, quotation history, `assignedStaff`, `siteVisitAt`, `siteVisitNote` |
| N | `POST /projects/:id/assign` | `{ staffUserId: uuid \| null }` | sets `Project.assignedStaffUserId` (must be an ACTIVE admin with PROJECTS) |
| N | `POST /projects/:id/site-visit` | `{ at: datetime, note?: string }` | sets `siteVisitAt` / `siteVisitNote`; notifies customer `SITE_VISIT_SCHEDULED` |
| N | `POST /projects/:id/decline` | `{ reason: string }` | → `CANCELLED` with reason; notifies `REQUEST_DECLINED` |
| E | `GET /notes?entityType&entityId`, `POST /notes` | `{ entityType, entityId, body }` | internal staff notes |
| removed | `POST /projects/:id/invite` | | |

## 7. Quotation builder - PROJECTS

| | Method & path | Body | Notes |
|---|---|---|---|
| N | `POST /projects/:id/quotation` | the existing `QuotationInput` (`projects/schemas.ts`: lineItems[{type MATERIAL\|LABOUR\|TRANSPORT\|OTHER, description, quantity, unitLabel, unitPrice}], discount?, estimatedDays, proposedStartDate?, validUntil? / validity days, terms?, notes?, paymentPlan FULL_UPFRONT\|MILESTONES, milestones?[], recurring options) | → `submitHouseQuotation(staffUserId, projectId, input)`; server computes totals; one quotation per project (`409` if one exists - use revise) |
| N | `PUT /quotations/:id` | same body | → `reviseHouseQuotation`; new revision of the same quotation |
| N | `POST /quotations/:id/withdraw` | `{ reason?: string }` | → `withdrawHouseQuotation` |
| E | `GET /quotations`, `GET /quotations/:id` | | |

Material lines can be picked from `GET /store/products?q=` (price prefilled, then editable as a line snapshot); labour
lines can be prefilled from rate cards.

## 8. Jobs - PROJECTS (FIELD_TEAM where marked)

| | Method & path | Body / query | Perm |
|---|---|---|---|
| E | `GET /bookings` | `?status&stage&teamMemberId&from&to&page` | PROJECTS |
| E | `GET /bookings/:id` | | PROJECTS, or FIELD_TEAM if assigned; adds `team: { lead, members[] }` |
| E | `POST /bookings/:id/cancel` | `{ reason, refund rules as in operations.ts }` | PROJECTS |
| N | `POST /bookings/:id/schedule` | `{ scheduledStart: datetime, scheduledEnd: datetime }` | PROJECTS |
| N | `PUT /bookings/:id/team` | `{ leadTeamMemberId: uuid, memberIds: uuid[] }` | PROJECTS; replaces `JobAssignment` rows (one `isLead`); notifies customer `TEAM_ASSIGNED`, assigned staff `JOB_ASSIGNED` |
| N | `POST /bookings/:id/start` | `{}` | PROJECTS / FIELD_TEAM (assigned) |
| N | `POST /bookings/:id/progress` | `{ title, body?, percentComplete?: 0-100, photoMediaIds: uuid[] }` (`PROGRESS_PHOTO`) | PROJECTS / FIELD_TEAM (assigned) |
| N | `POST /bookings/:id/milestones/:milestoneId/submit` | `{ note?: string }` | PROJECTS / FIELD_TEAM (assigned) |
| N | `POST /bookings/:id/complete` | `{ summary: string, photoMediaIds: uuid[] }` (`COMPLETION_PHOTO`) | PROJECTS / FIELD_TEAM (assigned) |
| N | `POST /bookings/:id/stop-recurring` | `{ reason?: string }` | PROJECTS |
| N | `GET /calendar` | `?from&to&teamMemberId` → scheduled jobs + site visits | PROJECTS |
| N | `GET /my-jobs` | `?status&page` → bookings assigned to the caller's `TeamMember` | FIELD_TEAM (or any staff linked to a TeamMember) |

## 9. Team members - PROJECTS

| | Method & path | Body |
|---|---|---|
| N | `GET /team` | `?active&q&cityId&page` |
| N | `POST /team` | `{ name, phone?, roleTitle?, categoryIds: uuid[], cityId?, userId? }` (`userId` = a staff user; unique) |
| N | `PATCH /team/:id` | partial |
| N | `POST /team/:id/deactivate` | `{}` (`active = false`; existing assignments stay) |

`TeamMemberDTO = { id, name, phone (masked for non-PROJECTS), roleTitle, categoryIds, cityId, active, user: { id, name, email } | null, activeJobCount }`.

## 10. Project chat inbox - PROJECTS

| | Method & path | Body / query |
|---|---|---|
| N | `GET /conversations` | `?unread=true&projectId&page` (house conversations only) |
| N | `GET /conversations/:id/messages` | `?before&limit` |
| N | `POST /conversations/:id/messages` | `{ body, attachmentMediaIds?: uuid[] }` (staff is the sender; customer sees "Poday Wala · <first name>") |
| N | `POST /conversations/:id/read` | `{}` |

## 11. Orders - ORDERS

| | Method & path | Body / query |
|---|---|---|
| T | `GET /orders` | `?stage=TO_CONFIRM\|TO_DISPATCH\|OUT\|DELIVERED\|ISSUES&q&from&to&page` |
| E | `GET /orders/:id` | items with size and colour, address, ETA, timeline |
| N | `POST /orders/:id/status` | `{ status: 'CONFIRMED' \| 'PROCESSING' \| 'OUT_FOR_DELIVERY' \| 'DELIVERED', note?, estimatedDeliveryDate? }` → `updateHouseOrderStatus`; illegal step → `409 INVALID_TRANSITION` |
| E | `POST /orders/:id/cancel` | `{ reason }` (refund rules in `operations.ts`) |

## 12. Delivery fees by city - ORDERS or SETTINGS

| | Method & path | Body |
|---|---|---|
| N | `GET /store/delivery-areas` | → `[{ id, cityId, cityName, areaId, areaName, deliveryFee, minOrderAmount, etaDays }]` |
| N | `PUT /store/delivery-areas` | `{ areas: [{ cityId, areaId?: uuid \| null, deliveryFee, minOrderAmount?: int \| null, etaDays }] }` (replaces the table; wraps `suppliers/service.ts replaceDeliveryAreas` with the house store) |

## 13. Payments and refunds - FINANCE

Kept (**E**): `GET /finance/payments`, `GET /finance/payments/:id`, `POST /finance/payments/:id/inquire`,
`POST /finance/payments/:id/resolve-review`; `GET|POST /finance/refunds`, `POST /finance/refunds/:id/approve|reject|complete`;
`GET /finance/reconciliation`, `POST /finance/reconciliation/settlement-reports` (the provider's settlement report import,
not seller settlements); `GET /finance/ledger/balances`; `GET /finance/invoices`, `GET /finance/invoices/:id`;
`GET /finance/expenses`, `GET /finance/expenses/automatic-costs`, `POST /finance/expenses`, `PATCH|DELETE /finance/expenses/:id`.

Removed: `/finance/commission-rules*`, `/finance/commission-records`, `/finance/settlements*`, `/finance/plans*`,
`/finance/subscriptions`. The duplicate `/api/v1/finance/admin/*` API is removed by WS1.

## 14. Customers - USERS

**E** `GET /users?role=CUSTOMER&status&cityId&q&page`, **T** `GET /users/:id` (adds order, project and payment counts),
`POST /users/:id/suspend { reason }` (house user → `409 HOUSE_ACCOUNT`, already enforced in Phase 0),
`POST /users/:id/reactivate`, `POST /users/:id/revoke-sessions`, `POST /users/:id/force-password-reset`.
**T** `PUT /users/:id/roles { roles }` - SUPER_ADMIN; only `CUSTOMER` and `ADMIN` allowed.

## 15. Reviews moderation - CATALOG

| | Method & path | Body / query |
|---|---|---|
| N | `GET /reviews` | `?status=PUBLISHED\|HIDDEN\|FLAGGED&reported=true&targetType=PRODUCT\|SERVICE&page` |
| N | `POST /reviews/:id/hide` | `{ reason }` |
| N | `POST /reviews/:id/publish` | `{}` |
| N | `POST /reviews/:id/respond` | `{ body }` (shown as "Poday Wala") |

Hide / publish call `refreshTargetRating`.

## 16. Support - SUPPORT

| | Method & path | Body / query |
|---|---|---|
| N | `GET /support/complaints` | `?status&type=COMPLAINT\|DISPUTE&assigned=me\|none\|<id>&page` |
| N | `GET /support/complaints/:id` | |
| N | `POST /support/complaints/:id/status` | `{ status: 'IN_REVIEW' \| 'AWAITING_USER', assignToSelf?: boolean }` → `setComplaintStatus` |
| N | `POST /support/complaints/:id/reply` | `{ body, isInternal?: boolean, attachmentMediaIds?: uuid[] }` → `addSupportReply` |
| N | `POST /support/complaints/:id/resolve` | `ResolveComplaintInput` (`support/schemas.ts`) → `resolveComplaint` |

## 17. Settings - SETTINGS

| | Method & path | Body |
|---|---|---|
| N | `GET /settings` | → `[{ key, value, defaultValue, description, isDefault, updatedAt, updatedByUserId, group }]` - only keys with `settingVisibility(key) === 'VISIBLE'` (plus `'SUPER_ADMIN'` keys for super admins) |
| N | `PUT /settings/:key` | `{ value }` → `setSetting(key, value, staffUserId, { req })` (validates + audits). HIDDEN or unknown key → 404; SUPER_ADMIN key without SUPER_ADMIN → 403 |

`settingVisibility` lives in `src/lib/settings.ts`. Visible: `support.*`, `business.*` (`legalName`, `ntn`, `address`,
`whatsapp`), `services.quoteTargetHours`, `quotations.defaultValidityDays`, `orders.paymentWindowMinutes`,
`orders.autoCompleteDays`, `orders.defaultDeliveryFee`, `store.lowStockThreshold`, `payments.enabledMethods`,
`payments.expiryMinutes`, `ai.*`, `estimator.wastagePercent`. SUPER_ADMIN only: `otp.*`, `sms.*`. Hidden:
`commission.*`, `projects.maxInvites`.

## 18. Cities - SETTINGS

| | Method & path | Body |
|---|---|---|
| N | `GET /locations/cities` | |
| N | `PATCH /locations/cities/:id` | `{ status?: 'ACTIVE' \| 'COMING_SOON' \| 'INACTIVE', isPilot?, sortOrder? }` |
| N | `GET /locations/cities/:id/areas` | |
| N | `POST /locations/cities/:id/areas` | `{ name, slug?, lat?, lng? }` |
| N | `PATCH /locations/cities/:id/areas/:areaId` | `{ name?, active?, lat?, lng? }` |

## 19. Staff accounts and permissions - SUPER_ADMIN

| | Method & path | Body |
|---|---|---|
| N | `GET /staff` | `?q&permission&page` → users with role ADMIN (+ linked TeamMember) |
| N | `POST /staff` | `{ name, email, phone?, permissions: AdminPermission[] }` - creates the user or attaches to an existing one (by email), adds `ADMIN`, sends a set-password email via the reset-code flow (`EmailToken RESET_PASSWORD`; the staff member sets a password on `/reset-password`). The house user → `409 HOUSE_ACCOUNT`. |
| E | `PUT /users/:id/admin-permissions` | `{ permissions }` |
| N | `POST /staff/:id/remove` | `{}` - removes `ADMIN` and permissions, revokes sessions; `assertNotLastSuperAdmin` |

## 20. Audit log - SUPER_ADMIN

**N** `GET /audit?actorUserId&entityType&entityId&action&from&to&page` → `{ items: [{ id, actor: { id, name } | null, action,
entityType, entityId, before, after, ip, createdAt }], … }` (the frontend shows before/after as a diff).

## 21. AI designer admin - AI (P2)

**E** `GET|POST /ai/packages`, `PATCH|DELETE /ai/packages/:id`, `GET /ai/usage`, `GET /ai/generations`, `GET /ai/top-users`,
`GET|POST /ai/credit-adjustments`.

## 22. Marketing - MARKETING (P2)

**N** `GET|POST /banners`, `PATCH /banners/:id` (`HomeBanner`; `isSponsored` forced `false`);
**N** `GET|POST /discount-codes`, `PATCH /discount-codes/:id` (`DiscountCode`; `appliesTo` ∈ `ORDERS | BOOKINGS | AI_PACKAGES`).

---

## Removed admin endpoints (never register)

`/verifications*` (`admin/verification.ts`), `/catalog/professionals`, `/catalog/suppliers` (and their feature / suspend
helpers), `/catalog/products/:id/approve|reject`, `/projects/:id/invite`, `/finance/commission-rules*`,
`/finance/commission-records`, `/finance/settlements*`, `/finance/plans*`, `/finance/subscriptions`.

---

## Appendix - WS2 implementation notes (exact shapes WS4 builds against)

**Guards.** `adminGuard(p)` names the permission; `officeGuard()` (any admin with an office permission - FIELD_TEAM-only
logins get `403 { reason: 'FIELD_TEAM_ONLY' }`) is used by `GET /dashboard` and `/notes`. Job actions use
`adminGuard('PROJECTS','FIELD_TEAM')` + `assertCanWorkOnBooking` → an unassigned FIELD_TEAM user gets
`403 FORBIDDEN { reason: 'NOT_ASSIGNED' }`. Note entity types: Project, Quotation, Booking, Order, OrderGroup, User,
Payment, Refund, Complaint, Product, TeamMember (each needs its area permission).

**§1 Dashboard** (`overview.ts`). Shape as §1 plus `generatedAt`. Alert codes: `HOUSE_UNHEALTHY` (CRITICAL, everyone,
/admin/settings), `ORDERS_TO_CONFIRM`, `REQUESTS_NEW`, `JOBS_TO_SCHEDULE`, `QUOTATIONS_EXPIRING`, `MESSAGES_UNREAD`,
`DISPUTES_OPEN`, `COMPLAINTS_OPEN`, `LOW_STOCK`, `PRODUCTS_WITHOUT_PHOTOS`, `REVIEWS_FLAGGED`, `PAYMENTS_NEED_REVIEW`,
`REFUNDS_FAILED`, `REFUNDS_PENDING`, `AI_BUDGET_HIGH`. Store counts skip ARCHIVED (low stock also skips quote-only).

**§2 Revenue.** `{ from, to, groupBy, currency, totals: { orders, services, grossSales, discounts, refunds, sales, aiSales,
expenses, net }, series: [{ period, ...same }], expenseBreakdown, testMode: { sales, aiSales, payments }, labels }`.
Payment amounts are already after discounts, so `grossSales = sales + refunds + discounts`.

**§3 / §12 Store products and delivery areas** (`store.ts`) - see the WS2 DONE notes in docs/SINGLE_VENDOR_PLAN.md for
the product input (variants, colorOptions, quoteOnly) and the delivery-area rows.

**§6 Requests.** `GET /projects` → `{ items, page, pageSize, total, hasMore }`; item: `{ id, ref, title, status, stage
(NEW|QUOTED|ACCEPTED|ACTIVE|DONE), source, propertyType, city, area, categories, customer (AdminUserRef), budgetMin,
budgetMax, areaSqft, isCorporate, siteVisitRequested, siteVisitAt, assignedStaff: { id, name } | null, quotation:
{ id, ref, status, revision, total, validUntil } | null, booking: { id, ref, status, totalAmount, scheduledStart } |
null, ageHours, counts: { complaints, photos }, createdAt, submittedAt, updatedAt }`. Filters: `stage`, `status`,
`assignedTo=me|none|<userId>`, `siteVisit=today|upcoming`, `cityId`, `customerId`, `source`, `isCorporate`, `from/to`,
`q`, `sort=submittedAt|createdAt|updatedAt|budgetMax|siteVisitAt`. Drafts are never listed (detail → 404).
`GET /projects/:id` adds `description, plotSize, dimensions, addressText, address { id, label, line1, line2,
contactName, contactPhone } | null, lat, lng, preferredStartDate, siteVisitNote, corporateInfo, indicativeEstimate,
materialsList, aiDesign { generationId, sessionId, description, imageUrl, label } | null, cancelledReason, cancelledAt,
completedAt, services, photos [{ id, kind, caption, url, width, height }], conversationId, quotationHistory [{ id, ref,
status, revision, total, validUntil, submittedAt, revisions [{ revision, total, createdAt }] }], timeline [{ id,
fromStatus, toStatus, actor { id, name, isCustomer } | null, note, createdAt }], complaints, notes, actions { canQuote,
canRevise, canDecline, canScheduleSiteVisit } }`. `assign` / `site-visit` / `decline` return this detail.
`assign` needs an ACTIVE admin with PROJECTS (else 400); `site-visit.at` may not be > 24 h in the past; `decline`
only before acceptance (else `409 INVALID_TRANSITION`); it withdraws an open quotation and notifies `REQUEST_DECLINED`.

**§7 Quotations.** `POST /projects/:id/quotation` → 201 `QuotationDTO` (docs/api/projects.md §2, `label: "Poday Wala
quotation"`, `professional.displayName: "Poday Wala"`). An active one → `409 QUOTATION_EXISTS { quotationId }`; a
withdrawn / declined / expired one is re-sent as the next revision. `PUT /quotations/:id` also works after the customer
declined (REJECTED → REVISED). Not open (accepted, cancelled) → `409 INVALID_TRANSITION`. `GET /quotations/:id` adds
`revisions [{ revision, snapshot, createdAt }]` (snapshot = the full line items of that revision) and `recurring`.

**§8 Jobs.** `GET /bookings` item: `{ id, ref, status, stage (UNPAID|TO_SCHEDULE|SCHEDULED|IN_PROGRESS|
AWAITING_APPROVAL|DONE), totalAmount, paidMilestonesAmount, paymentPlan, project { id, ref, title, source, isCorporate,
city, area }, customer, team: JobTeamDTO, isRecurring, scheduledStart, scheduledEnd, startedAt, completedAt,
cancelledAt, cancellationReason, createdAt }`; filters `stage|status, teamMemberId, customerId, isRecurring, from/to
(scheduledStart), q`. `GET /bookings/:id` and every job action return the staff job view: JobDTO (milestones with
`canSubmit`, progressUpdates with photos, payments, project incl. exact address, customer { firstName, name, phone,
avatarUrl }, `team: { lead, members: [{ id, name, firstName, roleTitle, phone, isLead, userId, active }] }`, actions
{ canSchedule, canStart, canPostProgress, canComplete, canStopRecurring, submittableMilestoneIds, canAssignTeam,
canCancel }) + `stage, customerRef, quotation, confirmedAt, collectedAmount, paymentRecords (with refunds), complaints,
conversationId, notes`. For a FIELD_TEAM viewer `customerRef: null`, `paymentRecords: []`, `notes: []` and the
manage actions are false. `PUT /bookings/:id/team` dedupes `memberIds` and drops the lead from them; inactive /
unknown members → 400. `GET /calendar` → `{ from, to, items [{ bookingId, ref, title, status, start, end, city, area,
customerFirstName, team [{ id, name, isLead }], route }], unscheduled [...], siteVisits [{ projectId, ref, title, at,
note, city, area, customerFirstName, route }] }` (≤ 92 days). `GET /my-jobs` → booking list items (as the customer
list shape, `nextAction.route = /admin/jobs/:id`) + `linkedTeamMember: boolean`.

**§9 Team.** `TeamMemberDTO = { id, name, phone (E.164), roleTitle, categoryIds, cityId, active, isDemo, user: { id, name,
email } | null, activeJobCount, createdAt, updatedAt }`; also `GET /team/:id` (+ `jobs [{ bookingId, ref, status,
title, scheduledStart, isLead }]`). `PATCH` accepts `active`. Phone accepts 03xx… and is normalised; `userId` must be
an ADMIN user (not the house user) and is unique (409).

**§10 Chat.** `ConversationDTO = { id, projectId, project, booking { id, ref, status } | null, myRole: 'STAFF',
customer { id, firstName, avatarUrl }, team { name, logoUrl }, lastMessage { id, preview, senderIsMe, senderLabel,
hasAttachments, createdAt, safetyFlag } | null, unreadCount (customer messages unread by staff), lastMessageAt, canSend,
readOnlyReason, safetyReminder, createdAt }`. `MessageDTO = { id, conversationId, senderUserId, isMine, senderLabel,
senderIsStaff, body, attachments, readAt, createdAt, safety }`; `GET /conversations/:id/messages?after|before&limit`
→ `{ items, hasMore }`. Also `GET /conversations/:id`. FIELD_TEAM logins see only conversations of their assigned jobs.

**§11 Orders.** List item: `{ id, ref, status, stage (TO_CONFIRM|TO_DISPATCH|OUT|DELIVERED|ISSUES), subtotal,
deliveryFee, discount, total, customer, group, itemCount, paidAt, deliveredAt, cancelledAt, cancelledReason, refundId,
createdAt }`; list response adds `counts` per stage. Detail adds `deliveryAddress, estimatedDeliveryDate, supplierNote
(shown to the customer as "Note from Poday Wala"), items (with variantLabel, color, displayName), timeline, payments,
complaints, notes, actions { canCancel, nextStatuses }`. `POST /orders/:id/status` → the detail; `CANCELLED` is refused
(400 - use `/cancel`); unpaid / unknown order → 404. `POST /orders/:id/cancel` → `{ refund { mode, requested, refundId,
label }, cancelledOrderIds, order }`.

**§14-§20** (users, support, settings, cities, staff, audit) and **§15/§22** (reviews, marketing): see the WS2 DONE
notes in docs/SINGLE_VENDOR_PLAN.md (shapes reported by the sub-teams).
