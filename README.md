# Poday Wala API

Backend of **Poday Wala**, a Pakistan-only landscaping company app: Poday Wala is the only seller (one store of plants
and materials) and its own team does every service job; plus the AI Garden Designer and the staff admin app
(single-vendor model: [`../docs/SINGLE_VENDOR_PLAN.md`](../docs/SINGLE_VENDOR_PLAN.md), ARCHITECTURE.md §10). The binding contract is [`../docs/ARCHITECTURE.md`](../docs/ARCHITECTURE.md) -
read it first; this README explains how the foundation implements it and how to build on it.

**Stack:** Node 26 (≥ 22) · TypeScript ~6.0 strict (ESM, `moduleResolution: bundler`) · Fastify 5 · Prisma 7.10
(`prisma-client` generator + `@prisma/adapter-pg`) · PostgreSQL 17 · Zod 4 · Vitest 5 · pino · sharp · jose ·
@node-rs/argon2 · libphonenumber-js. Also pre-installed for the slices: openai, google-auth-library, nodemailer,
expo-server-sdk, @aws-sdk/client-s3 + s3-request-presigner, file-type, qrcode, date-fns + @date-fns/tz,
csv-parse + csv-stringify, pg.

---

## Quick start (local development)

```bash
cd "poday wala/poday_wala_backend"
# dependencies are already installed; to add one use the lock (never plain npm install):
#   node scripts/locked.mjs npm install <pkg>
cp .env.example .env          # already done on this machine (random dev secrets)
npm run db:generate           # generate the Prisma client into src/generated/prisma (git-ignored)
npm run db:migrate            # apply migrations to podaywala_dev (prisma migrate dev)
npm run db:seed               # reference data + admin from SEED_ADMIN_* (safe to re-run)
npm run db:seed:demo          # OPTIONAL sample suppliers/products/pros (never in production)
npm run dev                   # http://localhost:4000  (GET /health, GET /api/v1/meta/config)
```

PostgreSQL runs locally (`postgresql://podaywala:podaywala_dev@localhost:5432/podaywala_dev`, role has
CREATEDB; `psql`/`createdb` live in `/opt/homebrew/opt/postgresql@17/bin`).

## Scripts

| Script | What it does |
|---|---|
| `npm run dev` | `tsx watch src/server.ts` - API with auto-reload (port `PORT`, default 4000) |
| `npm run build` | esbuild bundle → `dist/server.js` + `dist/seed.js` (run `db:generate` first) |
| `npm start` | `node dist/server.js` (production entry; reads env vars / `.env`) |
| `npm run typecheck` | `tsc --noEmit` (with others working: `LOCK_NAME=typecheck node scripts/locked.mjs npm run typecheck`) |
| `npm test` | Vitest against the test database (see [Tests](#tests)) |
| `npm run db:generate` | `prisma generate` under the install lock |
| `npm run db:migrate` | `prisma migrate dev` (integrator only - feature teams do not create migrations) |
| `npm run db:deploy` | `prisma migrate deploy` (production) |
| `npm run db:push:test` | create `TEST_DB_NAME` (default `podaywala_test`) if missing and push the schema into it |
| `npm run db:push:dev` | push the schema into the dev database (no data-loss allowed) |
| `npm run db:seed` / `db:seed:prod` | reference seed via tsx / via the built `dist/seed.js` |
| `npm run db:seed:demo` | sample data for development/QA (refuses `NODE_ENV=production`) |
| `npm run db:studio` | Prisma Studio |

`scripts/locked.mjs <cmd…>` runs a command while holding a filesystem lock (`.locks/<LOCK_NAME>.lock`,
mkdir-based, retries every ~2 s, stale after 10 min without heartbeat or when the holder died). Installs and
`prisma generate` share the default `install` lock; schema pushes use `db-push`; typechecks use `typecheck`.

## Project structure

```
prisma/
  schema.prisma            every model & enum of ARCHITECTURE.md §4 + MediaAsset, one banner per domain
  migrations/              20261121170130_init (integrator squashes later migrations)
  seed.ts                  production-safe reference seed (exports seedReference, seedAdmin)
  seed-demo.ts             opt-in sample data (exports seedDemo)
  seed-data/reference.ts   cities/areas, units, 8 categories + 115 subcategories, 55 services, plans, AI packages
  seed-data/demo.ts        sample house products, rate cards, customers, staff & crew, product reviews
prisma.config.ts           Prisma CLI config (loads .env; seed command)
scripts/                   locked.mjs, build.mjs, db-push-test.mjs, db-push-dev.mjs, lib/test-db.mjs
src/
  server.ts                boot: env check → buildApp() → listen → startJobs(); graceful shutdown
  app.ts                   buildApp(): plugins + MODULE_ROUTES (every module prefix) + register.ts imports
  config/env.ts            zod env with dev defaults; refuses simulators / weak secrets in production
  lib/                     core libraries (below)
  lib/auth/                tokens.ts (sessions, rotation, reuse detection), guards.ts, passwords.ts
  plugins/                 security (helmet), cors, rate-limit, body-parsers (formbody + multipart), error-handler
  modules/<module>/        routes.ts (+ service.ts, schemas.ts, dto.ts, register.ts as needed)
  generated/prisma/        generated client (git-ignored) - never import it directly, use src/lib/db.ts
tests/
  setup/                   global-setup.ts (create + sync test DB), test-env.ts (per-file env)
  helpers/                 buildTestApp, resetDb, factories, authHeaders/signIn, image & multipart builders
  core/ lib/ media/ meta/ finance/ payments/ notifications/   foundation tests (158 tests)
```

## Conventions (summary of ARCHITECTURE.md §3)

- **Base path** `/api/v1`, JSON everywhere (provider callbacks may be form-encoded). `GET /health` → `{ ok: true, db: "up", … }`.
- **Errors**: HTTP status + `{ error: { code, message, details? } }`; `message` is user-safe. Throw helpers from
  `src/lib/errors.ts` (`badRequest`, `notFound`, `forbidden`, `conflict`, `phoneVerificationRequired`,
  `providerNotConfigured`, …). ZodError → 400 `VALIDATION_ERROR` with `details.fields` (path → message);
  Prisma P2002 → 409 `CONFLICT` (`details.fields`), P2025 → 404; unknown → 500 `INTERNAL` (no stacks; in
  development `details.debug` has the error name/message). Uploads over 10 MB → 413 `PAYLOAD_TOO_LARGE`;
  rate limits → 429 `RATE_LIMITED` (`details.retryAfterSeconds` + `Retry-After`).
- **Validation**: every route parses `params`, `query`, `body` with `parseParams/parseQuery/parseBody(schema, req)`
  from `src/lib/http.ts`; unknown keys are stripped. Query booleans: `zQueryBoolean` (not `z.coerce.boolean`).
- **Pagination**: `pageQuerySchema` (`page` default 1, `pageSize` default 20, max 100) → `paginate(...)` /
  `paginated(items, total, query)` → `{ items, page, pageSize, total, hasMore }`.
- **Money**: integer whole PKR; rates in basis points (`applyBps`, `computeCommission`); round half-up;
  `toPaisa()` for providers; `formatPKR(1250)` → `"Rs 1,250"`. Never trust client amounts.
- **IDs**: UUIDv7 (`z.uuid()`); human refs `PW-ORD-7K3D9Q` via `generateRef('ORD')` / `withUniqueRef`;
  invoices `PW-INV-2026-000123` via `nextInvoiceNumber(tx)` (gap-free per Karachi year).
- **Phones**: `zPkMobile` / `normalizePkMobile()` → E.164 `+923XXXXXXXXX`, Pakistani MOBILE numbers only.
- **Dates**: stored as `timestamptz`, JSON in ISO-8601 UTC; display in `Asia/Karachi`.
- **Logging**: pino; `req.log` in handlers, `logger` elsewhere. Passwords, OTP/email codes, tokens, card data,
  provider hashes/secrets, CNIC/IBAN are redacted by key (depth ≤ 3) and sensitive query params are stripped
  from logged URLs. Never put secrets in log *messages*.
- **Rate limits**: 300 req/min/IP globally; tighten per route with `config: { rateLimit: { max, timeWindow } }`.

## Core libraries (import paths are relative, e.g. `../../lib/db`)

| Module | Exports |
|---|---|
| `lib/db.ts` | `prisma`, `Prisma`, every enum (`Role.ADMIN`, `type Role`), every model type (`type Payment`), `type Tx`, `type Db` (client or tx), `isUniqueViolation`, `isPrismaError` |
| `lib/errors.ts` | `AppError`, `badRequest`, `unauthorized`, `forbidden`, `notFound`, `conflict`, `rateLimited`, `phoneVerificationRequired`, `providerNotConfigured`, `providerError`, `insufficientCredits`, `payloadTooLarge`, `internalError` |
| `lib/http.ts` | `parseBody/parseQuery/parseParams`, `parseWith`, `zodToAppError`, `idParamsSchema`, `zId`, `zRupees`, `zBps`, `zQueryBoolean`, `zText`, `zOptionalText`, `zCsv`, `zDateTime`, `pageQuerySchema`, `pageArgs`, `paginated`, `paginate` |
| `lib/money.ts` | `applyBps`, `assertRupees`, `isRupees`, `roundRupees`, `allocateProportionally`, `sumRupees`, `toPaisa`, `formatPKR`, `formatBps`, `microUsdToPkr` |
| `lib/phone.ts` | `normalizePkMobile`, `isPkMobile`, `requirePkMobile`, `zPkMobile`, `maskPhone`, `formatPkMobileNational` |
| `lib/crypto.ts` | `randomToken`, `randomDigits`, `randomHex`, `sha256`, `hmac`, `timingSafeEqualStr`, `encryptField`/`decryptField` (AES-256-GCM, optional context), `isEncryptedField` |
| `lib/mask.ts` | `maskIban`, `maskCnic`, `maskEmail`, `maskTail` |
| `lib/html.ts` | `escapeHtml`, `html` tagged template (escapes interpolations), `rawHtml` - for pay pages, invoices, email templates |
| `lib/refs.ts` | `generateRef`, `isRef`, `withUniqueRef`, `nextSequenceValue`, `nextInvoiceNumber`, `formatInvoiceNumber`, `karachiYear` |
| `lib/settings.ts` | `getSetting(key, fallback?)` (cached 30 s, typed for known keys), `setSetting(key, value, actorId)` (validated + audited), `listSettings`, `SETTING_DEFINITIONS` |
| `lib/audit.ts` | `audit({ actorUserId, action, entityType, entityId, before, after, req }, tx?)` |
| `lib/events.ts` | typed `on/once/off/emit/emitAsync` - extend `interface AppEvents` by declaration merging |
| `lib/storage.ts` | `getStorage()` (local or S3 driver), `signPrivateMediaUrl`, `verifyMediaSignature` |
| `lib/jobs.ts` | `registerJob(name, everyMs, fn)`, `runJobOnce(name)` (tests), `startJobs`/`stopJobs` |
| `lib/auth/tokens.ts` | `issueSession(user, meta, tx?)`, `rotateRefreshToken(token, meta)`, `revokeSession`, `revokeAllSessions`, `verifyAccessToken`, `sessionMetaFromRequest` |
| `lib/auth/guards.ts` | `requireAuth`, `optionalAuth`, `requireRoles(...)`, `requireAdmin(perm?)`, `requireVerifiedPhone`, `authUser(req)`, `hasRole`, `hasAdminPermission` |
| `lib/auth/passwords.ts` | `hashPassword`, `verifyPassword` (argon2id), `passwordPolicyProblem`, `PASSWORD_RULE_MESSAGE` |

### Auth model
Access token = 15-min HS256 JWT `{ sub, sid, roles, typ: "access" }`; refresh token = opaque 32 bytes, only its
SHA-256 is stored; every refresh rotates (new `Session` row, same `familyId`); presenting a rotated token again
revokes the whole family (audited `auth.refresh_token_reuse`). Guards re-read roles, permissions, status and
verification flags from the database on every request. `req.user` = `{ id, roles, activeRole, sessionId,
adminPermissions, phoneVerified, emailVerified }`. `optionalAuth` answers 401 for a present-but-invalid token
so the app refreshes it. `toMeDTO`/`loadMeDTO`/`meUserInclude` live in `src/modules/users/dto.ts`.

### Cross-module contracts (signatures fixed by ARCHITECTURE.md §5)
- `modules/payments/registry.ts` - `registerPaymentPurpose(purpose, handler)` from your module's `register.ts`
  (top level; imported by `app.ts`). `resolvePayable(purpose, ctx)` validates handler output (positive whole PKR).
  Unregistered purpose → 503 `PAYMENT_PURPOSE_UNAVAILABLE`.
- `modules/payments/availability.ts` - baseline: methods enabled only with the dev payment simulator, else
  "Not configured yet"; owner-disabled methods (setting `payments.enabledMethods`) "Not available right now".
- `modules/finance/commission.ts` - `resolveCommissionRateBps(input)`, `resolveCommission(input)`, `computeCommission(gross, bps)`.
  Precedence PRODUCT > SUPPLIER/PROFESSIONAL > SUBCATEGORY > CATEGORY > PROJECT_SOURCE > PROMOTION (needs a
  start and end) > DEFAULT rule > settings. `CommissionRule.appliesTo` (SERVICE/PRODUCT) narrows any rule.
- `modules/finance/ledger.ts` - `postLedgerTransaction(tx, { type, description, paymentId?, refundId?, settlementId?, entries })`
  (≥ 2 one-sided whole-rupee entries, Σdebit = Σcredit, payable accounts need `partyUserId`), `getAccountBalance`.
- `modules/notifications/service.ts` - `notify(input)`, `notifyMany(userIds, input)`; never throw; call after commit; notices to the house user fan out to staff (`notifications/house-fanout.ts`);
  honour `NotificationPreference.inApp` (ACCOUNT always delivered); push is `SKIPPED` until ENGAGEMENT adds Expo push.
- `modules/media/service.ts` - `saveUpload`, `assertMediaOwnedBy(id, userId, { kinds })`, `assertMediaListOwnedBy`,
  `mediaUrl(media)` (sync; private media get 1 h signed URLs, stable per 15-min window), `readMediaBuffer`,
  `isMediaAttached`, `deleteMedia`. DTO: `modules/media/dto.ts` `toMediaDTO`.

### Media
`POST /api/v1/media` (multipart `file`, `kind`, optional `visibility`, any field order) → 201 `MediaDTO
{ id, url, mimeType, width, height, size, kind }`. JPEG/PNG/WebP only (magic bytes), ≤ 10 MB, re-encoded with
sharp (EXIF orientation applied, all metadata incl. GPS stripped, ≤ 2560 px; JPEG, or WebP for WebP/transparent
input). `VERIFICATION_DOC`, `AI_ORIGINAL`, `PROJECT_PHOTO`, `CHAT_ATTACHMENT` are always PRIVATE; `AI_GENERATED`
cannot be uploaded by clients; `BANNER` needs admin MARKETING. `GET /media/<key>` serves PUBLIC objects;
`GET /media/p/<key>?exp=&sig=` serves PRIVATE ones (HMAC with `MEDIA_SIGNING_SECRET`; S3 → redirect to a 5-min
presigned GET). `DELETE /api/v1/media/:id` - owner only, 409 while attached (all media FKs use `onDelete: Restrict`).

## Adding a module / routes

1. Implement `src/modules/<module>/routes.ts` (default export = `FastifyPluginAsync` for the primary prefix; a
   module with several prefixes exports one named plugin per extra prefix, e.g. `projects/routes.ts` exports
   `quotationRoutes`, `bookingRoutes`, … ). Every module of the ownership table already has a skeleton.
2. Register new plugins by **appending** to `MODULE_ROUTES` in `src/app.ts` (additive edits only).
3. Pattern:

```ts
const ordersRoutes: FastifyPluginAsync = async (app) => {
  app.get('/:id', { preHandler: requireAuth }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const me = authUser(req);
    const order = await prisma.order.findFirst({ where: { id, customerId: me.id } }); // ownership check (no IDOR)
    if (!order) throw notFound('Order not found.');
    return toOrderDTO(order);
  });
};
```

4. HTML pages (e.g. `/pay/launch`) that post forms to a provider must extend CSP per route:
   `{ helmet: { contentSecurityPolicy: { directives: { formAction: ["'self'", 'https://provider.example'] } } } }`
   and use `reply.cspNonce.script` for inline scripts.

## Database workflow for parallel teams (ARCHITECTURE.md §9)

- Edit **only your domain's section** of `prisma/schema.prisma` (banners: IDENTITY, MEDIA, LOCATIONS, CATALOG,
  PROFESSIONALS & SUPPLIERS, PROJECTS, COMMERCE, PAYMENTS & FINANCE, MONETIZATION, AI, ENGAGEMENT & OPS),
  additively (new optional fields or fields with defaults, new models/enums). Then:
  `npm run db:generate` → `TEST_DB_NAME=podaywala_test_<slice> npm run db:push:test` → `npm run db:push:dev`.
- Do not create migration files; the integrator squashes migrations at the end.
- Prisma 7.10 refuses destructive commands (`db push --accept-data-loss`, `--force-reset`, `migrate reset`) when it
  detects an AI agent, unless the user explicitly consents. Our scripts never use them: the test push empties
  the test database itself (it is wiped before every test file anyway) and then runs a plain `db push`;
  `db:push:dev` fails instead of losing data - destructive dev-database changes need a human decision.
- `onDelete`: Cascade only for owned children; Restrict/SetNull for reference data and anything financial.

## Tests

- `npm test` runs every file in `tests/**/*.test.ts` **one file at a time** against a real PostgreSQL database.
- **Which database?** `TEST_DB_NAME` (default `podaywala_test`; it must contain `test`). Server and credentials
  come from `DATABASE_URL` (shell or `.env`); only the database name changes. `tests/setup/global-setup.ts`
  creates the database if missing and pushes the schema when it changed (schema hash stored as a database
  comment). Each slice uses its own: `TEST_DB_NAME=podaywala_test_<slice> npm test -- tests/<module>`.
- `tests/setup/test-env.ts` sets `NODE_ENV=test`, points `DATABASE_URL` at the test DB, silences logs
  (`LOG_LEVEL=debug npm test` to see them), stores uploads under the OS temp folder, disables jobs and relaxes
  the global rate limit (route limits still apply).
- Helpers (`tests/helpers`): `buildTestApp(extend?)`, `resetDb()` (truncate all + `seedReference`), factories
  `createUser({ roles, phoneVerified, emailVerified, adminPermissions, password, status, … })`,
  `createProfessional`, `createSupplier`, `createProduct`, `createCustomerWithAddress`, lookups `getCity/getArea/
  getCategory/getSubcategory/getUnit`, `authHeaders(user)` / `signIn(user)` (real `issueSession`), `makeJpeg/
  makePng/makeGif/randomFile`, `multipart(fields, file)`.

## Seeds

**Reference seed** (`npm run db:seed`, production-safe, idempotent, never overwrites existing rows): 7 provinces;
Islamabad (34 areas) and Rawalpindi (14 areas) ACTIVE pilot cities; Lahore, Karachi, Faisalabad, Multan,
Peshawar, Gujranwala, Sialkot, Hyderabad, Quetta COMING_SOON; 14 units (the §4 list + `PER_DAY`); the 8
categories with all 115 subcategories (PRODUCT / SERVICE / BOTH); 55 standard services; AI packages INTRO (free, once),
BASIC Rs 499, MULTI Rs 999, PREMIUM Rs 1,999; every `AppSetting` of `SETTING_DEFINITIONS`; the company's own house
records (`seedHouse()` → `ensureHouse()`: house user, store `poday-wala-official`, team "Poday Wala", plus a whole-city
delivery fee of `orders.defaultDeliveryFee` (500, ETA 3 days) per open city ONLY when the store has none); the admin from `SEED_ADMIN_EMAIL/PASSWORD` (roles ADMIN + CUSTOMER,
SUPER_ADMIN, email verified). `support.phone`, `support.email` and `sms.costPerMessagePkr` are intentionally empty
until the owner sets them.

Single-vendor: seller subscription plans and commission rules are no longer seeded (`resolveCommission` is a fixed
100% house rate).

**Demo seed** (`npm run db:seed:demo`, never in production; runs the reference seed with the house first) - everything
labelled "Sample", `isDemo = true`: no sample suppliers or professionals; 21 non-plant sample products (pavers, tiles,
groundwork, irrigation, structures, maintenance, transport) in the **house store** (descriptions start with "Sample
listing for testing."; licensed sample photos when `poday_wala_frontend/assets/photos/product/` exists; real plants come
from `npm run db:seed:plants`), 14 DEMO rate cards (they are the services' indicative prices), 2 customers with
verified fictional phones and addresses, sample staff (ops + a FIELD_TEAM crew lead linked to a TeamMember), 2 crew
members without a login, 2 sample product reviews.

### Demo accounts (development only; sign-in endpoints are built by the AUTH slice)

| Account | Email | Password |
|---|---|---|
| Admin (SUPER_ADMIN) | `admin@podaywala.local` | `ChangeMe-Dev-12345` (from `.env`) |
| Staff (PROJECTS, ORDERS, SUPPORT, CATALOG) | `sample.staff-ops@demo.podaywala.local` | `SamplePass-2026` |
| Field team (FIELD_TEAM, TeamMember "Sample - Crew lead Imran") | `sample.crew-lead@demo.podaywala.local` (+923000000201) | `SamplePass-2026` |
| Customers | `sample.customer-ayesha@demo.podaywala.local` (+923000000101), `sample.customer-bilal@…` (+923000000102) | `SamplePass-2026` |

### Rate card keys (estimator)

| Key | Unit | Demo rate (PKR) |
|---|---|---|
| `paver_installation` | PER_SQ_FT | 45 (min 15,000) |
| `tile_installation` | PER_SQ_FT | 55 (min 15,000) |
| `ground_leveling` | PER_SQ_FT | 12 (min 10,000) |
| `grass_installation` | PER_SQ_FT | 18 (min 8,000) |
| `soil_filling` | PER_CUBIC_FT | 25 (min 8,000) |
| `plant_installation` | PER_PLANT | 150 (min 3,000) |
| `drip_irrigation_installation` | PER_RUNNING_FT | 35 (min 10,000) |
| `sprinkler_installation` | PER_PIECE (per point) | 2,500 |
| `light_installation` | PER_PIECE | 1,200 |
| `pergola_installation` | PER_SQ_FT | 1,800 (min 60,000) |
| `decorative_stone_installation` | PER_SQ_FT | 40 (min 5,000) |
| `material_transport` | PER_TRUCKLOAD | 6,500 |
| `labour_day` | PER_DAY | 2,500 (all cities), 2,800 (Islamabad) |

A city-specific card (cityId set) should win over the all-cities card (cityId null). Demo rates are sample values
for testing, not market quotes; real rates are entered by admins (source ADMIN).

## Environment & production

See `.env.example` (grouped by owning slice). In production (`NODE_ENV=production`) the server refuses to boot
when a simulator or console provider is enabled, a secret is missing / a development default / weak, the
database uses the dev credentials, `PUBLIC_API_URL`/`APP_WEB_URL` are not https, or `SEED_ADMIN_PASSWORD` is weak.
Production checklist: `STORAGE_DRIVER=s3` (+ `S3_*`; make the `public/` prefix publicly readable or set
`S3_PUBLIC_BASE_URL`), `TRUST_PROXY` behind a load balancer, `npm run build`, `npm run db:deploy`,
`npm run db:seed:prod`, `npm start`. Rate limits use an in-memory store per instance.

## Modules (ownership - append your notes)

| Module | Prefix(es) | Owner |
|---|---|---|
| health, media, meta | `/health`, `/media/*`, `/api/v1/media`, `/api/v1/meta` | FOUNDATION |
| auth, messaging, users | `/api/v1/auth`, `/api/v1/auth/sms/status`, `/api/v1/me` - phone OTP (Veevo primary + Twilio fallback SMS, delivery-report webhooks), email + password (verification, forgot/reset, change, DB-backed lockout), Google + Sign in with Apple (linking & pre-hijack protection), sessions (refresh rotation, logout, logout-all, devices), account (profile, roles, sign-in methods, email change, deletion with blockers + anonymisation). Contract: [`docs/api/auth.md`](docs/api/auth.md). Other slices send SMS/email via `src/modules/messaging/index.ts` (`sendSms`, `sendEmail`, `renderBrandedEmail`) | AUTH |
| locations, catalog, reviews | `/api/v1/locations`, `/api/v1/catalog`, `/api/v1/home`, `/api/v1/search`, `/api/v1/reviews` - provinces/cities/areas, categories & services with live counts and indicative rate-card prices (`catalog/service-prices.ts`), Poday Wala product listing, home feed (popular services, plant sections), grouped search (categories, services, products), reviews of products and of Poday Wala's service (`SERVICE` alias, eligibility, one per booking/order target, rating aggregates, staff reply as "Poday Wala", reports). Contract: [`docs/api/catalog.md`](docs/api/catalog.md). Shared helpers: purchasability `src/modules/catalog/purchasable.ts`, rating refresh for moderation `refreshTargetRating()` in `src/modules/reviews/service.ts` | CATALOG |
| suppliers, cart, orders | `/api/v1/supplier`, `/api/v1/supplier/orders`, `/api/v1/cart`, `/api/v1/orders`, `/api/v1/products/:id` - supplier registration & storefront, delivery areas, verification (CNIC encrypted, context `cnicNumber`), payout IBAN (PK + mod-97, encrypted, context `payoutIban`), products & stock (status rules, plan limit, audited prices), product detail, server-side cart (min/step/max/decimals/stock, delivery by area), checkout (Idempotency-Key, atomic stock reservation, per-line commission snapshots, ORDERS discount codes), customer & supplier orders (strict transitions, cancellations → PAYMENTS `requestRefund`), dashboard/sales/statements. ORDER payment handler + jobs `orders.expireUnpaid` / `orders.autoComplete` in `orders/register.ts`. Contract: [`docs/api/commerce.md`](docs/api/commerce.md). Shared helpers: product rules `src/modules/suppliers/rules.ts`, delivery quotes `src/modules/suppliers/delivery.ts`, stock movements `src/modules/suppliers/inventory.ts` | COMMERCE |
| projects, support | `/api/v1/projects`, `/quotations`, `/bookings`, `/milestones`, `/conversations`, `/pro/leads`, `/pro/quotations`, `/pro/jobs`, `/pro/calendar`, `/api/v1/support` - contract: [`docs/api/projects.md`](docs/api/projects.md); BOOKING + MILESTONE payment handlers and jobs in `projects/register.ts` | PROJECTS |
| professionals | `/api/v1/pro` (except `/pro/leads`, `/pro/jobs`) - registration, own profile, services & pricing, service areas, availability, portfolio (plan limit), CNIC verification, payout IBAN, dashboard, earnings, statements, reviews. Contract: [`docs/api/pros.md`](docs/api/pros.md). CNIC/IBAN helpers: `src/modules/professionals/sensitive.ts` | PROS |
| payments, finance, promotions | `/api/v1/payments`, `/pay`, `/api/v1/invoices` (issuer Poday Wala), `/api/v1/promotions` (discount codes only). Fixed 100% house rate (`finance/commission.ts HOUSE_RATE_BPS`); SUBSCRIPTION / SPONSORED_LISTING purposes unregistered (503) | PAYMENTS |
| ai | `/api/v1/ai` - AI Garden Designer: packages & credits (free intro once with a verified phone; paid packages through PAYMENTS, purpose `AI_PACKAGE`), design sessions (consent, private photo, background vision analysis), generations / edits (GPT Image, in-process queue, credit consume + refund on failure, daily / in-flight / global-budget limits), real-catalog recommendations + deterministic indicative estimate, saved designs, convert to a DRAFT project, cost accounting (`AiRequest`), dev TEST MODE simulator. Contract: [`docs/api/ai.md`](docs/api/ai.md). For ADMIN: `getAiUsageSummary(from, to)` in `src/modules/ai/usage.ts`; for AUTH account deletion: `purgeAiDataForUser(userId)` in `src/modules/ai/service.ts` | AI |
| admin | `/api/v1/admin` | ADMIN |
| notifications, addresses, devices, estimator | `/api/v1/notifications`, `/api/v1/me/addresses`, `/api/v1/me/push-tokens`, `/api/v1/estimator` - in-app inbox + preferences (category × push/email/SMS/in-app), Expo push (tickets, `notifications.pushReceipts` job, DeviceNotRegistered → token off), critical email/SMS through messaging, templates catalogue `notifyTemplate(type, userId, params)` (`src/modules/notifications/templates.ts`); push tokens (reassignment, logout helpers `deactivateTokensForSession/User` + auth events); Pakistani addresses (one default); cost estimator (9 calculators, supplier prices + RateCards only, `missing` instead of guesses, saved estimates → DRAFT project). Contract: [`docs/api/engagement.md`](docs/api/engagement.md) | ENGAGEMENT |

**PAYMENTS notes** (full API: [`docs/api/payments.md`](docs/api/payments.md)) - Payment flow, provider adapters
(JazzCash REST wallet v2.0 + MPAY page, Easypaisa REST v5 RSA, Safepay hosted card checkout, Raast via a
provider-agnostic `RaastProvider` with Safepay first), the single state machine `applyProviderResult()`
(`src/modules/payments/state.ts`), refunds (`payments/refunds.ts`: `requestRefund / approveRefund /
completeManualRefund / rejectRefund`), reconciliation and the ledger (`finance/*`) and discount codes (`evaluateDiscountCode`,
`recordDiscountRedemption`). Single-vendor: settlements, statements, subscriptions and sponsored listings were removed. Dev simulator: set
`PAYMENT_SIMULATOR_ENABLED=true` (never in production); simulated payments expose `nextAction.simulatorUrl`
(TEST MODE page) and every simulator callback is signed with the provider's real algorithm. Jobs:
`payments.*`.
