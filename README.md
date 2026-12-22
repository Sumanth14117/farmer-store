# Farmer Store 2.0 - Marketplace, Coupons and Order Tracking

A React and Express agricultural marketplace backed by SQLite. M6 adds an expandable, administrator-managed category and attribute catalogue, farmer-submitted product photography, optional official Pexels image search with source and licence metadata, and richer marketplace search and product galleries. M7 adds complete light, dark and system theme support. M10 adds server-calculated coupons and discount reservations to the existing checkout. M11 adds customer order tracking, per-farmer fulfillment, cancellation/refund review records and in-app/email notifications. M20 adds admin analytics, CSV reports, and an append-only activity audit stream. M21 extends M10 with paginated coupon administration and explicit scheduled-promotion filtering; it reuses the M10 redemption lifecycle and M20 audit stream and adds no payment gateway. M22 adds a durable Web Push delivery queue with real VAPID-backed delivery, an administrator order oversight screen, and clearer customer and farmer tracking; it reuses the M11 order lifecycle, M17 subscriptions and M20 audit stream. M1–M22 authentication, moderation, inventory, privacy, checkout, review, discovery, analytics and image-authorization safeguards remain in place.

M20 dashboard metrics, API contracts, revenue rules, audit events, CSV controls, migration, tests, and known limitations are documented in [docs/M20_ADMIN_ANALYTICS_AUDIT.md](docs/M20_ADMIN_ANALYTICS_AUDIT.md).

M21 coupon eligibility, mixed-farmer discount allocation, checkout redemption lifecycle, admin pagination, audit behavior, and limitations are documented in [docs/M21_COUPONS_PROMOTIONS.md](docs/M21_COUPONS_PROMOTIONS.md).

M22 order tracking sources, fulfillment permissions, the durable push queue, retry and idempotency behavior, VAPID setup, operational requirements, tests and limitations are documented in [docs/M22_ORDER_TRACKING_REAL_NOTIFICATIONS.md](docs/M22_ORDER_TRACKING_REAL_NOTIFICATIONS.md).

M23.5 adds per-fulfillment ETA source and freshness labels, stale-window handling, and truthful manual-progress explanations without introducing routing, courier, GPS, payment, or ETA-recalculation services. See [M12 delivery and ETA semantics](docs/M12_DELIVERY.md) and the [M23 implementation plan](docs/M23_IMPLEMENTATION_PLAN.md).

## Architecture

- Frontend: React 19, Vite, React Router, and Recharts (`frontend/src`).
- Backend: Express 5, bcrypt, jsonwebtoken, and SQLite (`backend`).
- SQLite schema migrations are versioned in `schema_migrations` and applied transactionally by the backend at startup.
- Migration 34 adds order tracking; additive migration 35 adds refund idempotency, safe legacy ownership classification, explicit admin assignment audit history and supporting indexes. Additive migration 36 adds delivery addresses, farmer delivery profiles and immutable delivery quotes without rewriting migrations 1–35. Additive migration 38 links farmer offers to canonical M13 catalogue products and adds registration OTP challenges (M14/M15). Additive migration 39 adds the M17 push-subscription table. Migration 40 adds immutable admin activity events and lookup indexes for M20. M21 reuses the existing M10 migration 33 coupon schema and requires no database migration. Additive migration 41 adds the M22 durable notification delivery queue and its due/lease/lookup indexes.
- Additive migration 42 adds nullable, versioned ciphertext metadata for order-address snapshots. It does not rewrite, delete, or encrypt historical plaintext rows; readers retain a compatibility path for them. New writes store only an empty JSON marker in the legacy column and AES-256-GCM data in the new columns.
- Products are read from SQLite. Checkout price and totals are calculated by the API. Reviews and order history are associated with database IDs.
- Product images are validated, re-encoded with `sharp` (metadata removed, orientation applied), stored outside the source tree and served by the API with defensive headers.
- The frontend uses semantic CSS design tokens for both light and dark themes; theme selection is independent of authentication and is applied before the app renders to prevent a flash of the wrong theme.
- Migration 12 adds dynamic category hierarchy and typed attribute schemas, preserving existing product IDs and assigning legacy uncategorized products to the general "Other Farm Products" category. Migration 13 adds customer discovery records and administrator-managed featured ordering without rewriting existing customer, farmer, product, order or review records. Migrations seed category references only, not fictional listings.
- Pexels photos are optional, administrator-selected hotlinks from the official API. Provider API keys stay on the backend; selected assets retain provider, asset, source-page, creator, attribution and licence metadata. Product rendering does not call the provider API.
- Farmer-uploaded photos require a farmer permission attestation. The attestation is not independent ownership or licence verification; administrators can review and record source/licence information or reject an image. Public image delivery requires an eligible public product and farmer, active category ancestry, and an explicitly permitted rights status (`farmer_attested` or `admin_verified`).
- Image URLs use random UUID keys, but a known URL does not bypass current authorization. Rejected, legacy-unverified, missing and unknown rights statuses are not publicly served; authenticated owner/admin access follows the existing authorization rules. Every image response uses `Cache-Control: no-store`. Historical image rights are not assumed to be verified and may require manual administrator review before public delivery.
- `docker-compose.yml` is the development topology; `docker-compose.production.yml` builds multi-stage, non-root production images and serves the built SPA from a static Node server.

## Requirements

- Node.js 22 LTS for the backend and frontend (`backend/package.json` declares `>=22`); both Docker images use `node:22-bookworm` (Debian 12).
- npm.
- SQLite support supplied by the backend `sqlite3` dependency (prebuilt `win32-x64` binary on Windows; Linux containers rebuild from source).

## Environment

Copy `backend/.env.example` to `backend/.env` and replace the JWT placeholder with a strong random value of at least 32 characters. Do not commit `.env` files.

| Variable | Purpose |
|---|---|
| `JWT_SECRET` | Required signing key; startup fails if missing or shorter than 32 characters. |
| `PORT` | Backend port; defaults to `4000`. |
| `DB_FILE` | SQLite path; defaults to `backend/db.sqlite`. Relative paths resolve from `backend/`. |
| `CORS_ALLOWED_ORIGINS` | Comma-separated exact browser origins; development defaults to `http://127.0.0.1:5173`. |
| `AUTH_RATE_LIMIT_MAX` | Login/signup requests allowed per IP per window; defaults to `10`. |
| `AUTH_RATE_LIMIT_WINDOW_MS` | Rate-limit window in milliseconds; defaults to `900000`. |
| `RATE_LIMIT_MAX_BUCKETS` | Maximum process-local rate-limit buckets; defaults to `10000` and is bounded to `100`–`1000000`. Expired buckets are pruned. If the table is full, new client keys are rejected rather than evicting active counters. |
| `MARKETPLACE_READ_RATE_LIMIT_MAX` / `MARKETPLACE_READ_RATE_LIMIT_WINDOW_MS` | Public `/api/marketplace/*` reads allowed per client IP; defaults to `120` per `60000` ms. The production Compose topology forwards both values. |
| `TRUST_PROXY` | Number of trusted reverse-proxy hops (`0`–`10`) used to resolve the client IP; empty/`0` (default) ignores `X-Forwarded-For`, which is correct for direct connections. Invalid values fail startup. The production Compose topology forwards this value. |
| `ORDER_RATE_LIMIT_MAX` / `ORDER_RATE_LIMIT_WINDOW_MS` | Checkout requests allowed per authenticated user; defaults to `30` per `300000` ms. |
| `REVIEW_RATE_LIMIT_MAX` / `REVIEW_RATE_LIMIT_WINDOW_MS` | Review submissions allowed per authenticated customer; defaults to `10` per `3600000` ms. |
| `PRODUCT_WRITE_RATE_LIMIT_MAX` / `PRODUCT_WRITE_RATE_LIMIT_WINDOW_MS` | Farmer product writes (create, edit, resubmit, archive, image changes) per farmer; defaults to `60` per `3600000` ms. |
| `VITE_API_BASE_URL` | Frontend build-time API base. `vite dev` (bound to `127.0.0.1:5173`) falls back to `http://127.0.0.1:4000/api`; production builds use the configured absolute URL or, when omitted, the documented same-origin `/api`. Invalid values fail the build. |
| Access token lifetime | Fixed to ten minutes. |
| `REFRESH_TOKEN_LIFETIME_MS` | Absolute session lifetime; defaults to 30 days. |
| `COOKIE_SECURE` / `SESSION_COOKIE_SAME_SITE` | Refresh/CSRF cookie settings; production requires secure HTTPS cookies. |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` / `GOOGLE_CALLBACK_URL` | Optional server-side Google OIDC configuration. |
| `PEXELS_API_KEY` | Optional server-side credential for the official Pexels API. If unset, provider search is disabled while farmer uploads and the catalogue remain available. Never expose it through a `VITE_` variable. |
| `DELIVERY_LOCATION_ENCRYPTION_KEY` | Dedicated 32-byte hex key for encrypted customer delivery addresses and private farmer delivery locations. Keep distinct from every other key; location persistence fails closed if missing or invalid. |
| `ORDER_ADDRESS_ENCRYPTION_KEY_V1` / `ORDER_ADDRESS_ENCRYPTION_KEY_V2` / `ORDER_ADDRESS_ENCRYPTION_ACTIVE_KEY_VERSION` | Independent order-snapshot AES-256-GCM keyring. New order writes fail closed when the active 32-byte hex key is missing/invalid; keep prior versioned keys configured to decrypt existing snapshots during rotation. Production Compose currently forwards V1 and V2; add a runtime forwarder before using later versions. Never reuse the delivery-location, outbox, or HMAC keys. |
| `DELIVERY_ETA_*` | Optional explicit ETA model configuration. All eight values in `production.env.example` must be valid to enable estimates; otherwise the API returns an unavailable estimate. No speed or buffer defaults are assumed. |
| `EMAIL_PROVIDER` | `none`, `resend`, `smtp`, `dev` or `test`. Production requires `resend` or `smtp`; `none` is development/test-only because password registration depends on email OTP delivery. |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_SECURE` / `SMTP_USER` / `SMTP_PASS` | SMTP delivery settings used when `EMAIL_PROVIDER=smtp`. |
| `OTP_EXPIRY_MINUTES` / `OTP_MAX_ATTEMPTS` / `OTP_RESEND_COOLDOWN_SECONDS` / `PENDING_REGISTRATION_TTL_HOURS` / `OTP_HASH_SECRET` | M15 registration OTP controls (defaults 10 min, 5 attempts, 60 s, 24 h). |
| `FRONTEND_BASE_URL` | Frontend origin used after OAuth callback; defaults to `http://127.0.0.1:5173`. |
| `UPLOAD_DIR` | Private directory for product images; defaults to `~/.farmer-store/uploads`. Production uses a mounted volume. |
| `UPLOAD_MAX_BYTES_PER_FARMER` | Aggregate stored image bytes allowed per farmer; defaults to `104857600` (100 MiB). |
| `UPLOAD_MAX_UPLOADS_PER_HOUR` | Upload requests accepted per farmer per hour; defaults to `30`. |
| `UPLOAD_MIN_FREE_BYTES` | Free disk space the uploader must leave unused; defaults to `52428800` (50 MiB). |
| `HEALTH_TIMEOUT_MS` | Database probe timeout for `GET /health`; defaults to `1500`. |
| `CSP_CONNECT_SRC` | Production frontend only: additional `connect-src` origin for the SPA content policy. |

For production, set `CORS_ALLOWED_ORIGINS` explicitly and use a durable `DB_FILE` volume. Keep `.env` and generated databases out of source control.

## Local setup

In PowerShell:

```powershell
Copy-Item backend/.env.example backend/.env
# Edit backend/.env and replace JWT_SECRET before starting the API.
cd backend
npm start
```

In a second terminal:

```powershell
cd frontend
npm run dev
```

The API applies any pending schema migrations during startup. Before starting against an existing database, create and verify a separate SQLite backup. Never use seed or image-maintenance scripts against a database containing real data unless their effects have been reviewed.

## Database and migrations

The authoritative schema and migration code are in `backend/db.js`. Version 1 reconciles existing databases without rebuilding tables: it adds `users.is_admin` when absent, persists delivery address and idempotency key on orders, adds review product IDs, and creates indexes. Existing order item JSON, totals, product IDs, user IDs, and review IDs are preserved. Legacy reviews are linked to matching products when possible; unmatched reviews remain available through their legacy product name.

To initialize a fresh database, set `DB_FILE` to a new file and start the API. To migrate an existing database, first use SQLite's online backup API or another consistent SQLite backup method and verify the backup. Then start the API with the intended `DB_FILE`; check `PRAGMA integrity_check` and compare table counts afterward. Migration failures roll back their schema transaction and do not trigger automatic destructive repair.

Migration 34 adds the M11 tracking and notification records. See [docs/M11_ORDER_TRACKING.md](docs/M11_ORDER_TRACKING.md) for the order/payment state separation, API authorization, backup-and-upgrade steps, rollback guidance, and limitations. Do not run migration tests against an application database; the M11 migration suite uses disposable SQLite files.

Migration 36 adds M12 delivery data. See [docs/M12_DELIVERY.md](docs/M12_DELIVERY.md) for address encryption, farmer coverage, quote snapshots, ETA configuration, authorization, rollout limitations, and tests.


Safe format-v1 re-encryption is an explicit maintenance operation, not an automatic migration: take and verify a restorable database backup; stop or serialize all writers; iterate rows by stable `orders.id`; decrypt each format-v1 value using its stored key version; encrypt the same payload as format v2 using that row ID and the active key; update only rows still marked format v1 inside a transaction; read the row back through the normal versioned reader before commit; and record progress without logging address data. Resume by skipping rows already at format v2. Retain V1 and all prior keys until the conversion is independently verified and the approved retention policy permits disposal. Test restoration and the re-encryption procedure against a disposable copy first. Do not rewrite historical plaintext rows as part of this operation without a separately approved and recoverable backfill plan.

New order snapshots use format v2, a separately keyed AES-256-GCM envelope with key version, random nonce, authentication tag, and purpose-bound AAD that includes the immutable numeric order ID. Decryption requires the expected order ID; copying a v2 ciphertext to another order fails authentication. Format v1 ciphertext remains readable for compatibility but was not bound to an order ID. The application accepts active key versions 1 and 2 only; production Compose forwards V1 and V2, and production requires V1 plus the selected active key. Set `ORDER_ADDRESS_ENCRYPTION_ACTIVE_KEY_VERSION` and the matching `ORDER_ADDRESS_ENCRYPTION_KEY_V<n>` in the backend secret environment. For key rotation, configure the new supported key first, switch the active version, and retain every prior key while rows use it. Historical plaintext remains readable and is not automatically rewritten. No automatic address deletion is enabled; retention period and legal/dispute hold rules remain to be decided.

Migration 38 adds M14 offer/catalogue links and M15 OTP registration. See [docs/M14_MARKETPLACE.md](docs/M14_MARKETPLACE.md), [docs/M15_EMAIL_OTP_REGISTRATION.md](docs/M15_EMAIL_OTP_REGISTRATION.md) and [docs/M16_CART_ANIMATIONS.md](docs/M16_CART_ANIMATIONS.md).

Migration 39 adds M17 push subscriptions. See [docs/M17_PWA_OFFLINE_NOTIFICATIONS.md](docs/M17_PWA_OFFLINE_NOTIFICATIONS.md) for the manifest, service worker, offline and push decisions, installation steps and limitations.

## Tests and checks

```powershell
cd backend
$env:M1_BACKUP_DB = '<path-to-verified-backup>\farmer-store.db'
npm test
npm run lint

cd ..\frontend
npm test
npm run lint
npm run build

cd ..\e2e
npm test
```

Backend `npm test` runs `node scripts/run-tests.cjs`. That launcher starts a child test process with `NODE_ENV=test`, `DEPLOYMENT_ENV=test` and `M3_TEST_SECURITY_BYPASS=true`, and removes any ambient `PORT` so Google callback tests keep their documented default origin. The values apply to the test child process only; nothing is written to `.env` or production configuration. `securityMode.js` still refuses the bypass outside `NODE_ENV=test` and refuses it in production, so normal `npm start` cannot use it. To run one backend test file: `cd backend && npm test -- test/phase6-account.test.js`.

Frontend `npm test` runs the Node test runner against jsdom/Vite component harnesses; `npm run lint` and `npm run build` validate style and the production bundle. E2E `npm test` builds an isolated frontend bundle, starts a disposable backend/database and drives the system Chrome or Edge browser; it never targets the live database.

Backend migration tests use a temporary copy of `M1_BACKUP_DB`; API tests use a separate temporary SQLite file. Tests do not target `backend/db.sqlite`. Do not point test `DB_FILE` values at a real database.

## Development with Docker Compose

Create `backend/.env` as described above, then run from the repository root:

```powershell
docker compose up --build
```

The backend binds to port 4000 and persists the development database through the backend bind mount. The frontend development server binds to port 5173.

## PWA, offline browsing and push notifications

The web client is installable. `frontend/public/manifest.webmanifest` defines the name, icons, start URL and standalone display. The service worker (`frontend/public/sw.js`) caches the application shell, versioned static assets and public catalogue reads. It never caches authenticated API responses or requests with an `Authorization` header. Old cache versions are deleted on activation.

When the browser is offline, a banner states that saved information may be stale and offers a retry action. The cart is stored in local storage, merged to remove duplicate product IDs, and reconciled against the server when connectivity returns. Reconciliation updates prices, caps quantities to current stock and removes unavailable offers. An offline cart is not an order: checkout is disabled offline and the server still validates every price and stock unit.

Push notifications are opt-in. Users enable or disable them from the Notifications page. The backend stores validated subscriptions in `push_subscriptions`. Set `PUSH_VAPID_PUBLIC_KEY`, `PUSH_VAPID_PRIVATE_KEY` and `PUSH_VAPID_SUBJECT` in the backend environment to enable delivery; only the public key is exposed to the browser. M22 sends Web Push through `web-push` using a durable queue: a job is written in the same transaction as its order event, claimed with a lease, sent outside any transaction, and retried with exponential backoff. A queued job is never reported as delivered. Without VAPID configuration the application runs normally, in-app and email notifications still work, and the interface reports that push is not configured. No live push delivery has been verified in this repository, so production push operation is not claimed.

Use a secure origin (HTTPS) or `localhost` to test installation and notifications. Service workers do not register on plain HTTP hosts other than localhost.

## Appearance and theme preferences

Choose **Light**, **Dark** or **System** from the **Color theme** selector in the main navigation, sign-in or registration screen. The default is **System**, which follows the operating system's current light/dark setting and updates when that setting changes. Explicit Light and Dark selections are not overridden by system changes.

The selected preference is saved in browser local storage under `farmer-store-theme` and restored on the next visit. If browser storage is unavailable or blocked, the selector still works for the current visit and System mode continues to follow the operating system; the preference simply cannot persist. A small early bootstrap applies the saved or system-resolved theme before the application stylesheet is displayed to avoid a theme flash.

Theme controls are native, keyboard-operable selects with an accessible name and visible focus treatment. The 3px keyboard-focus outline is checked against the actual light and dark CSS tokens, with automated contrast tests requiring at least 3:1 on declared focus surfaces. The shared design tokens cover page and card surfaces, text, controls, navigation, status colors, tables, dialogs, charts and interactive states. Reduced-motion preferences are respected by limiting transitions and animations.

## Implemented features

- Email/password signup/login with bcrypt hashes, ten-minute HS256 access tokens, and server-side refresh sessions.
- Google OIDC authorization-code login and explicit account linking, enabled only when server credentials are configured.
- Database-authoritative customer, farmer, admin, and delivery-partner roles with audited admin role/status changes.
- Owner-only profile editing, account suspension controls, CSRF-protected cookie refresh/logout, refresh-token rotation, and reuse detection.
- Admin moderation, category management and dashboard statistics. Direct admin product creation through `POST /api/products` is retired (HTTP 410) so every listing is farmer-owned, moderated and stock-tracked.
- Database-backed catalogue listing with local image resolution and a fallback image.
- Dynamic parent/child categories, typed category-specific product attributes, safe schema validation and admin category lifecycle management.
- Farmer-owned image galleries with server-side image verification/re-encoding, upload limits, rights attestation, ordering, primary selection and moderation-aware updates.
- Optional admin Pexels search/selection with source, photographer, attribution and licence metadata. See [M6 catalogue operations](docs/M6_CATALOGUE.md) and [asset rights inventory](docs/ASSET_LICENSES.md).
- Server-authoritative order pricing, delivery address persistence, idempotency keys, and owner-scoped order history.
- Order-backed review creation: a customer can review only an approved, non-archived product that appears in one of their own orders; duplicates are rejected by the application and by a database unique index.
- CORS allow-list, IP-based authentication and public-marketplace read limits, per-user checkout/review/product-write limits and per-farmer upload rate/quota limits, with explicit `TRUST_PROXY` client-IP resolution and bounded process-local limiter storage.
- Farmer ownership, moderation, inventory, image and resubmission coverage in the backend test suite.
- Customer account-scoped wishlist and recently viewed pages, accessible search suggestions, admin-curated featured products and a bounded activity-based trending list.
- Customer-owned encrypted delivery addresses, farmer delivery/pickup settings, server-validated coverage and per-farmer checkout quote snapshots. Approximate straight-line distance and ETA are shown only when explicit model configuration is supplied. Legacy farmers remain `coverage unknown` until configured; production must separately approve and publish the grace-period end date and launch policy.
- M14: 11 fictional demo farmers and 120 offers linked to canonical M13 catalogue products, with farmer/location/delivery/rating metadata, sortable/filterable price comparison, `Bangalore`/`Bengaluru` administrative-area alias discovery, and cart revalidation of exact offer price/stock.
- M15: email/password registration with hashed, expiring, one-time six-digit OTP (resend cooldown, attempt limits, account/IP rate limits, enumeration-safe responses), SMTP delivery support, and OTP entry UI with Google button preserved. Production requires `resend` or `smtp`, and signup fails closed with a generic service-unavailable response when delivery is not configured.
- M16: add-to-cart fly animation, badge/button/card feedback, quantity/removal animations, loading/disabled states, and reduced-motion support; animation only after successful backend validation.
- M18: guest-readable public farmer profile and storefront at `/farmers/:publicId`, with farm facts, availability-aware listings, sold-out handling, pagination and independent retries. Only approved farms with directory consent are public; no contact detail, street address or coordinate is rendered. See [M18 farmer profiles](docs/M18_FARMER_PROFILES_STOREFRONTS.md).
- M19: advanced farmer comparison and offers. The comparison screen adds stated-price, normalised unit-price, rating and newest sorting, and new category, price-range and rating filters alongside the existing farmer, location and availability filters. It adds a review-eligibility note, a low-stock label and explicit sold-out rows. Distance sorting and discount or expiry claims are refused because no such data exists. See [M19 comparison and offers](docs/M19_ADVANCED_FARMER_COMPARISON_OFFERS.md).
- M17: installable PWA manifest and icons, versioned service worker with offline shell, cache cleanup, public catalogue caching, offline banner, persistent and reconciled cart, and opt-in push-subscription storage. Push delivery stays disabled until valid VAPID configuration exists; M22 adds the durable sender and the truthful unconfigured state.
- M22: customer order tracking with per-farmer progress and plain explanations, farmer per-fulfillment status history, admin order oversight with search, lifecycle history, notification delivery status and audited retry of failed pushes, plus a durable VAPID-backed Web Push queue with retries and idempotent jobs, a provider allow-list with DNS and connect-time checks for push endpoints, bounded subscriptions and queues, a fair bounded worker, role-specific notification links, and truthful VAPID/worker status. Without valid VAPID configuration the application reports an honest unconfigured state and keeps in-app notifications working. See [M22 order tracking and real notifications](docs/M22_ORDER_TRACKING_REAL_NOTIFICATIONS.md).

## M8 marketplace experience

Wishlist and recently viewed records are stored in SQLite per authenticated customer account. The API derives the account only from the authenticated session; clients cannot select another account. Wishlist entries are unique and capped at 500 per account. Recently viewed history upserts one row per product, is capped at the newest 50 products per account, supports item removal and clearing, and is visible only to its owner. Products that are no longer publicly eligible are omitted from these lists. The wishlist response includes the owning customer's `unavailable_count` and `unavailable_product_ids`; those IDs let the owner remove stale saved entries, but the response contains no hidden product name, price, image or other product detail.

Customer endpoints (all require the `customer` role):

- `GET /api/customer-experience/wishlist`, `POST` or `DELETE /api/customer-experience/wishlist/:productId`.
- `POST /api/customer-experience/recently-viewed/:productId/view-token` issues a five-minute, one-use token for one authenticated customer and one currently public product. The raw token is returned once; only its SHA-256 digest is stored.
- `GET /api/customer-experience/recently-viewed` lists the newest 50 entries. `POST /api/customer-experience/recently-viewed/:productId` requires the issued `view_token` in its JSON body, `DELETE` that item removes it, and `DELETE /api/customer-experience/recently-viewed` clears history.
- `GET /api/marketplace/suggestions?q=...` returns a bounded list of eligible product names, categories with eligible products, and product-linked farmer names with eligible public listings. Farmer suggestions return no internal user ID, contact detail or address; `directory_consent` controls the separate nearby-farmer directory, not the public farmer attribution already shown on eligible product cards. Suggestions use normalized parameterized queries and inherit the public marketplace read limiter.
- `GET /api/marketplace/featured` and `GET /api/marketplace/trending` return only products that pass the shared public visibility predicate.
- Administrators manage the featured set through `GET /api/admin/products/featured`, `POST /api/admin/products/:id/featured` and `DELETE /api/admin/products/:id/featured`. The set is limited to 12. New items take the first free deterministic ordering slot; products are displayed only while currently approved, available, in stock, unarchived and otherwise public.

Trending is an **engagement ranking built from authenticated customer account activity**, not a human-verified view counter. A view token proves that a signed-in account requested a server-issued, single-use capability for one currently public product and then consumed it within five minutes. It does **not** prove that a person physically opened or read the product page, and several accounts do not establish several distinct people. The token is cryptographically random, stored only as a SHA-256 digest, bound to the issuing account and product, and consumable exactly once.

Ranking rules and retention:

- At most **one signal per product, account and UTC day** is stored, so repeated views cannot multiply a single account's weight.
- Only **distinct active customer accounts** contribute; suspended accounts are removed from the ranking, and if an account is reactivated inside the window its retained activity becomes eligible again. Non-customer roles are excluded.
- An account must be at least **24 hours old** to contribute a trend signal. Newer accounts can still keep full recently-viewed history.
- A product needs activity from at least **five distinct eligible accounts** to appear.
- The ranking uses a **seven-day** activity window (`viewed_day >= date('now','-6 days')`).
- Raw activity older than **30 days** is pruned opportunistically during view writes.
- Clearing history or removing one item deletes that customer's `product_view_activity` and `customer_recent_views` rows transactionally, so deletion also affects the ranking immediately.
- No view counts, account identities or per-account activity are returned publicly; the response exposes only product cards plus a `window_days` value and a plain-language `basis` string.

This is a deliberately modest signal. Coordinated activity from **several established accounts remains possible** and can still influence the list; the ranking is not fraud-proof, not Sybil-proof, and not a guarantee of genuine popularity, and no such guarantee is made. No historical activity is fabricated, so the section stays empty until the threshold is met.

Migration 13 creates `customer_wishlist`, `customer_recent_views`, `product_view_activity`, and `featured_products` with foreign keys, uniqueness constraints and query indexes in the existing transactional migration framework. Additive migration 14 creates `product_view_tokens` (`token_hash` primary key, `customer_id`/`product_id` foreign keys with cascade, `issued_at`, `expires_at`, nullable `used_at`, and the `(customer_id, expires_at)` index) without changing migration 13 or existing rows. Search autocomplete supplements the existing marketplace query and preserves its category, price, farmer and sorting filters. New controls use semantic theme tokens and respect reduced-motion settings.

### M8.1 rate limits, cleanup and release checks

Product browsing and customer-data changes use **separate** process-local write buckets. A recorded view costs two requests (token issuance, then consumption), so it previously consumed the same 60-per-hour allowance as wishlist edits and roughly 30 page views could block unrelated customer actions.

| Route group | Key | Default | Configuration |
|---|---|---|---|
| Wishlist add/remove, history clear/item removal | authenticated customer | 60 per hour | `PRODUCT_WRITE_RATE_LIMIT_MAX`, `PRODUCT_WRITE_RATE_LIMIT_WINDOW_MS` |
| `POST /api/customer-experience/recently-viewed/:productId/view-token` | authenticated customer | 120 per 10 minutes | `VIEW_TOKEN_RATE_LIMIT_MAX`, `VIEW_TOKEN_RATE_LIMIT_WINDOW_MS` |
| `POST /api/customer-experience/recently-viewed/:productId` (consumption) | authenticated customer | 120 per 10 minutes | `VIEW_ACTIVITY_RATE_LIMIT_MAX`, `VIEW_ACTIVITY_RATE_LIMIT_WINDOW_MS` |

All three keep the existing `429` contract (`RateLimit-Limit`, `RateLimit-Remaining`, `Retry-After`) and count requests before validation, so malformed or invalid token attempts cannot bypass the limiter. Buckets are keyed by authenticated user ID, so one customer cannot spend another customer's allowance. Read-only endpoints (`GET` wishlist, `GET` recently viewed) are not throttled by these buckets. The limits stay per process and per instance; a multi-replica deployment still needs a shared limiter.

**Expired token housekeeping.** Two mechanisms reclaim `product_view_tokens` rows: (1) when a customer requests another token, that customer's expired rows are deleted using the `(customer_id, expires_at)` index; (2) a bounded opportunistic sweep runs at most once every **five minutes per process**, deleting at most **200** expired rows per sweep (`ORDER BY expires_at LIMIT 200`). The sweep only targets rows whose `expires_at` has already passed, so it can never remove a consumable token, and it is awaited outside the issuance transaction but after it commits. Tokens abandoned by inactive customers are therefore reclaimed within a bounded window rather than immediately; unused rows are small (a 64-character digest plus identifiers) and short-lived.

The `backend/vendor/tar` compatibility adapter is limited to the `sqlite3` → `node-gyp` build path and is documented in its source: the stream form buffers the **whole archive in memory** before extracting, so it must not be reused for arbitrary untrusted or large archives; tar 8 calls `filter(path, entry)` on the pre-strip path (node-gyp filters by `.h`/`.gypi` extension, so this is compatible but not byte-identical to tar 7); and the local package reports version 8.0.2 while re-exporting the genuine registry `tar-real@8.0.2`. Re-validate the adapter and re-run the archive safety tests whenever `sqlite3`, `node-gyp` or `tar` changes, and remove it when upstream `node-gyp` adopts tar 8's API.

**Verification status for this cycle.** The production backend image is **NOT BUILT and NOT RUNTIME VERIFIED**: the Docker daemon was unavailable (`failed to connect to the docker API at npipe:////./pipe/dockerDesktopLinuxEngine … The system cannot find the file specified`). Both Dockerfiles were inspected structurally instead (vendor copied before `npm ci`, runtime allowlist complete, native SQLite build and non-root runtime preserved) and `backend/test/productionImage.test.js` covers the allowlist, but no image was built, started, health-checked or shut down. Legacy-backup migration assertions are **UNVERIFIED**: no genuine `M3_BACKUP_DB`/`M1_BACKUP_DB` fixture exists in this workspace, the assertions are skipped with a diagnostic, and no synthetic fixture was substituted. User-visible pages were reviewed at 1280×800, 768×1024 and 390×844 in light, dark and system themes with temporary screenshots outside the repository; no layout, overflow or contrast defect required a code change.

### M9 farmer analytics and insights

`/farmer/analytics` is a farmer-only dashboard calculated from existing records. It adds **no** analytics tables, no denormalised counters and no fabricated statistics: every figure is an aggregation over the orders table at request time.

**Calculation definitions.** Checkout stores each order's line items as JSON in `orders.items`, so analytics expands that array and attributes each line to a product owner through `products.owner_user_id`. An order that contains several farmers' products contributes only the requesting farmer's lines; the order total is never attributed to one farmer. `COUNT(DISTINCT order id)` prevents a multi-product order from being counted twice.

| Metric | Definition |
|---|---|
| Eligible orders | Distinct orders in the period containing at least one valid line for one of the farmer's products, whose status is not excluded |
| Sales value | Sum over eligible lines of the unit price captured at purchase × quantity. This is **order value**, not verified payment: the schema has no payment, settlement or refund tables |
| Units sold | Sum of eligible line quantities |
| Average order value | Sales value ÷ eligible orders (0 when there are no orders) |
| Active products | The farmer's non-archived listings that are approved, available and have quantity > 0. This is an owner-side state, not a claim of marketplace visibility |
| Total listings | Every non-archived listing the farmer owns, including pending, rejected, unavailable and out-of-stock products |
| Best-selling product | Listing with the most units in the period (sales value, then product id break ties). Active listings use their current catalogue name; archived listings use the name captured on their most recent sale |
| Malformed lines | Owned lines in an eligible order whose quantity was missing or not a positive whole number; they are skipped and counted, never converted to a sale |
| Product charts | Independent top-eight rankings: units sold and sales value. Both cover the farmer's whole eligible catalogue and ignore the product table's sort, page and limit |
| Product table | Sortable, server-paginated (25 rows per page in the UI, 50 by default and 100 maximum per request); aggregate totals and both charts describe every listing, not the current page. `page` reports `total`, `totalPages`, `hasMore`, `hasPrevious` and the displayed subset; an empty page (offset equal to or beyond `total`, or the maximum accepted offset) reports `showingFrom: 0` and `showingTo: 0` instead of an inverted range, and an empty collection (`total === 0`) additionally reports `totalPages: 0`, `hasMore: false` and `hasPrevious: false` at any offset |
| Recent activity | Latest orders containing the farmer's products, with order id, date, status, units and value only |

**Status and refund handling.** Order status is free text that currently only ever holds `Placed`; no route updates it and the schema has no refund amount. Every status is reduced to one canonical key in **both** SQL and JavaScript — underscores and every ASCII whitespace character folded to spaces, the ends trimmed, repeated internal whitespace collapsed to one space, then lower-cased — so `Placed`, `placed`, ` PLACED `, `partially_refunded`, `Partially  Refunded` and `PAYMENT_FAILED` each form one category instead of splitting a chart, while genuinely different statuses stay apart. `cancelled` and `canceled` are additionally folded onto the single key `canceled` with the single label "Cancelled", so the status chart and its data table cannot show two rows for one status. Analytics uses an explicit **exclusion** list on that key (`cancelled`, `canceled`, `refunded`, `partially refunded`, `refund pending`, `payment failed`, `failed`, `voided`) so any future fulfilment status still counts; because the key is normalised first, none of them can be bypassed with padding, case, underscores, tabs or doubled spaces. Because a partial refund has no recorded amount, a partially refunded order is excluded in full rather than credited partially, and the dashboard reports how many orders were excluded. The status distribution chart lists all statuses, including excluded ones, using a fixed display label per canonical key. The canonical key is computed by a SQLite recursive-CTE **fixpoint**, not by a fixed number of replacement passes: every internal run of ASCII spaces is collapsed until no run can shrink further, so statuses padded with 1, 257, 1,024 or 8,192 spaces normalise exactly. The contract therefore has **no status-length limit** — nothing has to be rejected at the write boundary, and no existing oversized value is special-cased — and the cost is O(length) per value with O(log2 length) recursion steps. Because SQLite's `trim()`/`lower()` are ASCII-only, the JavaScript `statusKey()` folds, trims and lower-cases with ASCII rules too, so it cannot disagree with the SQL key on non-ASCII whitespace or letters.

**Missing or malformed records.** Line items are read defensively: the legacy `{"items":[...]}` shape is supported, `qty` falls back to `quantity`, negative prices clamp to zero, and rows whose JSON is unparseable are skipped instead of failing the request. A quantity must be a JSON number that is a positive whole number, so a zero, negative, fractional, string or missing quantity is **skipped rather than clamped to one**: the malformed line contributes no units, no sales value, no ranking position and no order count, and `malformedLines` on the summary reports how many lines were skipped. Archiving or renaming a listing keeps its historical sales and its snapshot name; a product row that was hard-deleted can no longer be attributed to an owner, so its historical lines appear in no farmer's figures.

**Periods, boundaries and comparisons.** Supported windows are `7d`, `30d`, `90d` and `all`, validated server-side as an enum (arbitrary date ranges are rejected, so no unbounded query can be requested). Every window is **half-open in UTC**, `[from, to)`, where `from` is the start of the period's first UTC day and `to` is the start of the **next** UTC calendar day. The same upper bound is applied to the summary, sales, orders, products, activity and status queries and to all-time, so an order placed later during the current UTC day is included in both totals and its daily bucket, while an order at or after the next UTC midnight is excluded from both. A `7d`/`30d`/`90d` request also aggregates the immediately preceding equal-length window; a percentage change is returned only when that baseline is greater than zero, otherwise `null` and the UI says no comparable previous period. All-time has no comparison. Trend series use daily buckets for 7/30/90 days and monthly buckets for all time; empty days are filled with zeros.

**API** (all require `Authorization: Bearer <access token>` and the `farmer` role; the farmer identity is always `req.user.id`, and no farmer/owner id is read from the request):

| Endpoint | Returns |
|---|---|
| `GET /api/farmer/analytics/summary?period=30d` | Totals, previous-period totals, changes, active/total products, best seller, excluded order count, skipped malformed line count |
| `GET /api/farmer/analytics/sales?period=30d` | Totals plus the sales-value/units series |
| `GET /api/farmer/analytics/orders?period=30d` | Totals plus the order-count series and status distribution |
| `GET /api/farmer/analytics/products?period=30d&sort=quantity\|value\|orders&limit=50&offset=0` | A page of per-product units, sales value, order count, last sale, image reference, owner-side listing state and `publicly_visible`; plus `charts.byQuantity`/`charts.byValue` (top eight over **all** eligible listings), `totals` over every listing, and `page` metadata |
| `GET /api/farmer/analytics/activity?period=30d&limit=10` | Recent orders without customer identity |

Invalid `period`, `sort`, `limit` or `offset` values return `400`; `sort` is a whitelist, never interpolated SQL. Product `limit` is capped at 100, product `offset` at 1,000,000 and activity `limit` at 20. Every response — including the anonymous `401`, the customer/admin `403` and the rate-limited `429` — carries `Cache-Control: no-store`, which is set before authentication and rate limiting. Reads are throttled by a dedicated per-farmer bucket (`FARMER_ANALYTICS_RATE_LIMIT_MAX`, default 120 per minute) that is separate from marketplace and write limits. Every query is parameterised.

Migration 15 adds one additive index, `idx_orders_created_at (created_at, id)`. Orders previously had only `(user_id, created_at)`, which cannot serve a date-range scan across all farmers; no table, column or row is rewritten.

**Frontend.** The page reuses the existing Recharts dependency, theme tokens, status pills and table styles. It provides six metric cards, five charts (sales value, orders, top-selling products, product-wise sales value, order status distribution) and a sortable, **paginated** product-performance table, plus recent activity, period buttons with `aria-pressed`, loading skeletons, empty states for new farmers, and error alerts with retry. Each chart is named by its own heading (`aria-labelledby`) and carries a plain-language description (`aria-describedby`) and a **collapsible data table** (`<details>`, keyboard operable and unchanged by mobile card styling) listing the same underlying values, so exactly five chart data tables exist regardless of period. Chart rankings are computed by the server over the whole eligible catalogue and re-derived per metric on the client (`rankByQuantity`/`rankByValue`, which sort copies), so the product table's sort never changes a chart's order. The product table states its subset ("Showing 1–25 of N products"), keeps totals independent of the page and navigates with Previous/Next. Listings are labelled with owner-side state ("Pending approval", "Out of stock", "Unavailable", "Not publicly visible"), and only `publicly_visible` from the shared marketplace predicate is described as "Live in the marketplace". The sales card is labelled "Order value, not verified payment".

**M9.1 audit remediation.**

- **Separate chart ranking (HIGH).** Chart aggregates moved to the server over all eligible listings and are re-ranked per metric on copies, so neither chart depends on the table's sort; a single-unit high-value product leads the value chart while staying outside the top eight by quantity.
- **Accessible data tables (MEDIUM).** All five charts now expose a heading, a description and a collapsible data table containing the same values.
- **Consistent UTC windows (LOW).** Every endpoint shares the exclusive upper bound described above.
- **Invalid quantities (LOW).** Zero, negative, fractional, string and missing quantities are skipped and reported in `malformedLines` rather than clamped to one.
- **Normalised statuses (LOW).** Case, padding and underscore variants share one canonical key and one display label without merging genuinely different statuses.
- **Listing terminology (LOW).** "Live listings" became "total listings", and marketplace visibility is reused from `productVisibility.js` instead of being restated in the UI.
- **Product limit and pagination (LOW).** The whole catalogue feeds the charts and totals, while the table is paged with an explicit subset label and navigation beyond fifty rows.
- **Informational cleanup.** Best-seller names prefer the current name or the most recent snapshot (never a lexicographic pick), `orderCount` totals are distinct orders, and the all-time query-plan cost and the Recharts re-export warning are documented below.

**M9.2 audit remediation.**

- **Status canonicalisation in SQL (MEDIUM).** The canonical key now also collapses repeated internal whitespace, so `Partially  Refunded`, `PAYMENT___FAILED` and tab- or newline-separated variants cannot slip past the exclusion list. SQLite 3.52 has no regular-expression replacement, so it is built from `replace()`, `trim()` and `char()`: ASCII whitespace characters are folded to spaces, the ends trimmed, and the earlier eight halving `replace` passes collapsed runs of up to 256 spaces. **M9.3 replaces that fixed-pass collapse with an unbounded fixpoint (see below)**, because a longer or mixed run could leave a doubled space and bypass the exclusion list. The exported `statusKeySql(alias)` lets a test run the SQL expression and the JavaScript `statusKey()` over the same variants and assert they agree, and the same expression is used for eligibility, exclusion, grouping and the activity label.
- **One cancelled category (LOW).** `cancelled` and `canceled` fold onto the single key `canceled` and the single label "Cancelled", so neither the status chart nor its data table can list the same status twice. Both spellings stay in the deny list and remain excluded from eligible sales, and the fix is in the backend response rather than a UI de-duplication.
- **Cache headers on errors (LOW).** `Cache-Control: no-store` is set before authentication and rate limiting, so the anonymous `401`, customer and admin `403`, rate-limited `429` and successful `200` are all uncacheable. The middleware is scoped to `/api/farmer/analytics`, and error bodies still contain only `{ "error": … }`.
- **Pagination metadata (LOW).** An empty page — offset equal to `total`, offset beyond `total`, or the maximum accepted offset — reports `showingFrom: 0` and `showingTo: 0` instead of an inverted `offset + 1`…`offset` range. `total`, `totalPages`, `hasMore` and `hasPrevious` keep describing the real collection, and the table says "N products in total. This page is empty." rather than "Showing 0–0". Offset validation and the 100-row / 1,000,000-offset limits are unchanged.
- **Wording (INFO).** All-time chart data-table captions now say monthly instead of daily, following the API's `grain`, and the excluded-orders sentence names the whole set: cancelled, refunded, partially refunded, refund pending, payment failed, failed and voided.
- **Visual-test reporting (INFO).** No automated visual suite and no "27/27" result is claimed anywhere; responsive evidence is reported as the two distinct kinds described under Known limitations.

**M9.3 audit remediation.**

- **Status canonicalisation without a pass limit (MEDIUM).** The canonical key no longer depends on a fixed number of `replace` passes. A recursive CTE halves every run of spaces and re-applies the halving *only while a doubled space still remains*, so it stops at the fixed point of the transformation and correctness is independent of the status length: 1, 257, 1,024 and 8,192-space runs, `256 spaces + underscore`, 257 underscores, 200 spaces + tab + 200 spaces, and mixed tab/CRLF/LF/underscore variants all reach the same key as the unpadded spelling. There is no pass count, no maximum status length and no write-boundary rejection to add; cost is O(length) per value with O(log2 length) recursion steps. The key is computed once per order inside the shared `items` CTE rather than once per order line. `statusKey()` performs the same six steps with ASCII-only folding, trimming and lower-casing, matching SQLite's ASCII-only `trim()`/`lower()` instead of JavaScript's Unicode-aware `trim()`/`toLowerCase()`.
- **Long-whitespace exclusion across every endpoint (HIGH).** `Partially<1,024 spaces>Refunded`, a 200-space/tab/200-space `payment failed`, a `refunded` padded with mixed CR/LF/tab runs and a padded `cancelled` are excluded from eligible order counts, units, sales value, average order value, best seller, product rows, product rankings, both chart aggregates, the sales series and activity eligibility. A near miss such as `payment failedx` stays eligible and keeps its own key, label and status row, and a product sold only through excluded orders is listed with zero figures and never charted.
- **Empty-collection pagination (LOW).** When `total === 0` the `page` object reports `totalPages: 0`, `hasMore: false`, `hasPrevious: false`, `showingFrom: 0` and `showingTo: 0` at offset 0, at a non-zero offset and at the maximum accepted offset, so an empty collection offers no page navigation in either direction. Non-empty pages, including offsets equal to or beyond `total`, keep their existing metadata.

## Known limitations

- No payment gateway, carrier assignment, or external delivery-event verification. Order email notifications require the existing encrypted outbox configuration; in-app notifications remain available when email delivery is unavailable. Farmer uploads use local storage; Pexels images remain provider-hosted hotlinks. No arbitrary-URL image download is supported.
- Coupon free orders are not supported; coupon use is reserved at checkout and consumed only through the existing verified payment lifecycle. No payment gateway or public payment callback is included. See [docs/M10_COUPONS.md](docs/M10_COUPONS.md).
- M11 fulfillment statuses are recorded by authorized farmers; delivery progress is not independently verified by an external carrier. Refund completion requires verified provider evidence through the existing payment-event ingestion path; M11 does not connect to a payment gateway or issue real refunds. See [docs/M11_ORDER_TRACKING.md](docs/M11_ORDER_TRACKING.md).
- Existing access JWTs from M1 do not contain a server session ID and are rejected after the upgrade; users sign in again with their existing password, with no password reset required.
- Google OAuth has only been verified with a mocked identity provider in tests; configure Google credentials and perform a live OAuth check before launch.
- All rate limits (authentication/public marketplace reads by client IP, checkout/reviews/product writes by authenticated user, and the separate wishlist/history, view-token-issuance and view-recording buckets) are in-memory and per process; multiple backend replicas each enforce their own windows. `RATE_LIMIT_MAX_BUCKETS` bounds process memory, but a shared limiter is still required before horizontal scaling.
- Reviews are **order-backed**, not fulfilment-verified: the schema records that an order was placed but has no payment, delivery or completion state, so a review proves an order exists, not that it was delivered.
- Bundled fallback/product illustrations are project-created SVGs; optional Pexels photographs are fetched at runtime and are not bundled or covered by the repository's MIT licence. Farmer-uploaded photos are not assumed to be platform-owned. See [docs/ASSET_LICENSES.md](docs/ASSET_LICENSES.md).
- SQLite remains suitable for the current single-node deployment shape; a managed database may be needed as marketplace traffic and write concurrency grow.
- The upstream `sqlite3` repository is marked unmaintained. Version 6.0.1 is the current release, and the local `backend/vendor/tar` adapter keeps the secure `tar@8.0.2` implementation while restoring the stream extraction API used by `node-gyp` 12; long-term database-layer ownership should still be reviewed before M3/M4 scale work. Replacing SQLite is out of scope for M2.1.
- The development Compose topology still runs Vite and nodemon with bind mounts; production uses `docker-compose.production.yml` and `frontend/server.js`. The two production images are digest-pinned to `node:22.22.2` (see the deployment section); only the development Dockerfiles still use the floating `node:22-bookworm` tag.
- Upload quotas and rate limits are enforced per authenticated farmer, but the hourly window is process-local: multiple backend replicas each allow their own window.
- Product image storage is local disk. A shared durable volume is required if the backend is ever scaled beyond one host.
- The `delivery_partner` role has no M11 assignment interface or external status feed; fulfillment and delivery handoff states are manually recorded by the owning farmer, with no carrier SLA or proof-of-delivery integration.
- Responsive layout has two separate kinds of evidence, and they are not interchangeable. **Automated:** Playwright E2E workflows assert programmatic horizontal overflow at 390 px on the pages and components they cover. **Manual:** viewport inspection at 1280×800 (desktop), 768×1024 (tablet) and 390×844 (mobile) in light and dark themes is a by-hand release check performed outside the repository; it produces no automated result and no pass count. This repository contains no automated visual-regression or screenshot-comparison suite.
- Farmer analytics reports **order value**, not verified revenue: the schema records no payment, settlement or refund amount, so partially refunded orders are excluded rather than credited partially, and no payment claim is made. Historical lines whose product row was hard-deleted cannot be attributed to a farmer and are omitted.
- Each analytics request expands every order's JSON items in the selected window (and the full orders table for all-time), so its cost grows with the number of orders, not with the farmer's own line count. Migration 15's `idx_orders_created_at (created_at, id)` bounds date-filtered scans; an order-line table would be required to make all-time proportional to a farmer's sales. That is deliberately **not** added in M9, because it would introduce a denormalised analytics table. Every endpoint scans independently (about fourteen statements per page load) rather than sharing one snapshot query; measured plans and timings are reported in the remediation report.
- Recharts emits a **build-time-only** Rollup warning: `Export "Bar" of module "node_modules/recharts/es6/cartesian/Bar.js" was reexported through module "node_modules/recharts/es6/index.js" while both modules are dependencies of each other…`. It comes from the package's own re-export barrel (already present before M9, for `Dashboard.jsx`) and concerns chunk grouping, not the bundle's behaviour: `vite build` exits 0, and all five analytics charts render at runtime, which the E2E workflow asserts. Switching to internal `recharts/es6/...` imports would be unstable and suppress the symptom rather than fix its cause, so the warning is documented rather than silenced.


## M2 authentication and roles

Authentication supports email/password and Google OpenID Connect. Public sign-up always creates a `customer`; role and account status are loaded from SQLite for every protected request. Only an administrator can assign `farmer`, `delivery_partner`, or `admin`, suspend/reactivate accounts, and those changes are written to `admin_audit_logs`. The API prevents demotion or suspension of the last active admin.

The API issues a ten-minute HS256 access JWT returned in the response body; the React client keeps it in module memory only. A random refresh token is stored as a SHA-256 hash in SQLite and sent in an HttpOnly cookie. Refresh rotates tokens, detects previously consumed tokens, and revokes a reused session. Refresh sessions expire 30 days after creation. Logout revokes the session. Suspending a user revokes all sessions. Cookie refresh and logout require a session-bound CSRF token and allowed Origin; production cookies require HTTPS.

`GET /api/profile` and `PATCH /api/profile` expose/edit only the signed-in user's name, phone, and HTTPS profile-image URL. `POST /api/auth/password` changes an existing password (requires the current password) or allows a Google-only user to add one; other sessions are revoked. A Google-only user cannot unlink Google until an email password exists. Email-address collisions are never silently linked: sign in to the existing account and link Google from Profile instead.

### Google OAuth setup

In Google Cloud Console, create an OAuth client of type **Web application**, add the deployed API callback URL (for local development: `http://127.0.0.1:4000/api/auth/google/callback`; Compose uses port 4000) as an authorized redirect URI, and configure the approved web origin. Put the client ID and secret only in `backend/.env` or a deployment secret manager. Set `GOOGLE_CALLBACK_URL`, `FRONTEND_BASE_URL`, `VITE_API_BASE_URL`, and the exact browser origin in `CORS_ALLOWED_ORIGINS` with one consistent hostname (`127.0.0.1` for local development). The state cookie is host-only, so mixing `localhost` and `127.0.0.1` between start and callback causes `invalid_state`. Change the Google Cloud redirect URI only if you change `GOOGLE_CALLBACK_URL`, and keep both identical. `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` are optional; without them, the UI shows Google sign-in as unavailable and email/password continues to work. For cross-site frontend/API deployments, set `SESSION_COOKIE_SAME_SITE=none` and `COOKIE_SECURE=true`; use HTTPS. Never put the client secret in a `VITE_` variable.

The server uses authorization code exchange with state, nonce, and PKCE S256, then verifies the ID token, audience, issuer/signature, expiry, nonce, and verified-email claim through `google-auth-library`. OAuth state/code-verifier data expires after ten minutes; verifier data is AES-GCM encrypted at rest using a key derived from `JWT_SECRET`.

### M2 database migration and sessions

Migration version 2 adds password-hash compatibility, role/status/profile/Google fields, server sessions, refresh-token history, temporary OAuth flows, and admin audit records. Existing `is_admin=1` users are backfilled as `admin`; all other existing users become `customer`; old password hashes, IDs, orders, products, and reviews remain in place. Startup applies pending migrations transactionally. Always create and verify a separate online backup before starting against an existing database. The M1 access token in local storage is not upgraded into a server session; users must sign in again.

### M2 checks

Set `M1_BACKUP_DB` to the verified pre-migration database copy, then run backend `npm test` and `npm run lint`; frontend `npm test`, `npm run lint`, and `npm run build`. Tests use isolated temporary SQLite databases and mock Google; they do not require production Google credentials. `npm start` runs the API. The default `docker-compose.yml` is the development topology; production uses `docker-compose.production.yml` and the digest-pinned production Dockerfiles described in Deployment. The in-memory IP rate limiter also requires replacement or coordination before horizontal scaling.

## M2.1 Security and dependency remediation

Remediation date: 2026-11-26. Scope: dependency advisories only; no marketplace features or authentication behaviour were changed.

### Baseline

A fresh `npm audit` was run separately for each package. The earlier 15-advisory summary was not reused because advisory data and installed lockfile state had changed.

| Scope | Critical | High | Moderate | Low | Total |
|---|---:|---:|---:|---:|---:|
| Backend | 2 | 11 | 1 | 2 | 16 |
| Frontend | 0 | 14 | 3 | 1 | 18 |
| **Total** | **2** | **25** | **4** | **3** | **34** |

This table is the historical baseline that motivated the remediation; it is not the current audit state. The current audit result is recorded under **Verification performed** below. The single high `tar` advisory found by the M8 audit was resolved with the local `tar@8.0.2` compatibility adapter.

### Backend advisories and resolution

| Package | Severity | Type and path | Advisory identifiers | Resolution |
|---|---|---|---|---|
| `proxy-addr` | Critical | Transitive: `express > proxy-addr` | GHSA-jqcg-44mw-7w3h | Express 5.3.0 (`proxy-addr` 2.0.8) |
| `tar` | Critical | Transitive: `sqlite3 > tar` | GHSA-34x7-hfp2-rc4v, GHSA-8qq5-rm4j-mr97, GHSA-83g3-92jg-28cx, GHSA-qffp-2rhf-9h96, GHSA-9ppj-qmqm-q256, GHSA-r6q2-hw4h-h46w, GHSA-vmf3-w455-68vh, GHSA-w8wr-v893-vjvp, GHSA-23hp-3jrh-7fpw, GHSA-8x88-c5mf-7j5w, GHSA-gvwx-54wh-qm9j, GHSA-r292-9mhp-454m | `sqlite3` 6.0.1 with the local `tar@8.0.2` compatibility adapter (baseline was `tar` 7.5.23) |
| `sqlite3` | High | Direct | Aggregated from `node-gyp` and `tar` | `sqlite3` 6.0.1 |
| `body-parser` | High | Transitive: `express > body-parser` | GHSA-wqch-xfxh-vrr4, GHSA-v422-hmwv-36x6, GHSA-27r3-jxmh-p828 | Express 5.3.0 (`body-parser` 2.4.0) |
| `brace-expansion` | High | Transitive: `nodemon > minimatch > brace-expansion` | GHSA-f886-m6hf-6m8v, GHSA-3jxr-9vmj-r5cp, GHSA-mh99-v99m-4gvg, GHSA-rgw5-rvv9-x895, GHSA-q2hr-2g5m-vwhr, GHSA-qhr7-859c-m2p7, GHSA-6j4f-fj2g-mc7p | Lockfile patch (1.1.22) |
| `cacache` | High | Transitive: `sqlite3 > node-gyp > make-fetch-happen > cacache` | Via `tar` | Removed with `sqlite3` 6 build chain |
| `ip-address` | High | Transitive: `sqlite3 > node-gyp > make-fetch-happen > socks-proxy-agent > socks > ip-address` | GHSA-v2v4-37r5-5v8g, GHSA-mwp4-54f8-5fhr, GHSA-rpw4-54j3-4h4q, GHSA-j6r3-76f7-8jcv, GHSA-h3mg-xc3c-68pw, GHSA-rxp7-6hxx-x8q5 | Removed with `sqlite3` 6 build chain |
| `jws` | High | Transitive: `jsonwebtoken > jws` | GHSA-869p-cjfg-cm3x | `jsonwebtoken` 9.0.3 (`jws` 4.0.1) |
| `make-fetch-happen` | High | Transitive: `sqlite3 > node-gyp > make-fetch-happen` | Via `cacache` and `http-proxy-agent` | Removed with `sqlite3` 6 build chain |
| `minimatch` | High | Transitive: `nodemon > minimatch` | GHSA-3ppc-4f35-3m26, GHSA-7r86-cg39-jmmj, GHSA-23c5-xmqv-rm74 | Lockfile patch (3.1.5) |
| `node-gyp` | High | Transitive: `sqlite3 > node-gyp` | Via `make-fetch-happen` and `tar` | `sqlite3` 6.0.1 (`node-gyp` 12.4.0 with the `tar@8.0.2` adapter) |
| `path-to-regexp` | High | Transitive: `express > router > path-to-regexp` | GHSA-j3q9-mxjg-w52f, GHSA-27v5-c462-wpq7 | Express 5.3.0 (`path-to-regexp` 8.4.2) |
| `picomatch` | High | Transitive: `nodemon > chokidar > anymatch > picomatch` | GHSA-3v7f-55p6-f55p, GHSA-c2c7-rcm5-vvqj | Lockfile patch (2.3.2) |
| `qs` | Moderate | Transitive: `express > qs` | GHSA-w7fw-mjwx-w883, GHSA-6rw7-vpxm-498p, GHSA-q8mj-m7cp-5q26, GHSA-4mjr-xmp4-gh2g, GHSA-6pq8-jhm2-2vcw | Express 5.3.0 (`qs` 6.17.1) |
| `@tootallnate/once` | Low | Transitive: `sqlite3 > node-gyp > make-fetch-happen > http-proxy-agent > @tootallnate/once` | GHSA-vpq2-c234-7xj6 | Removed with `sqlite3` 6 build chain |
| `http-proxy-agent` | Low | Transitive: `sqlite3 > node-gyp > make-fetch-happen > http-proxy-agent` | Via `@tootallnate/once` | Removed with `sqlite3` 6 build chain |

Runtime reachability: the Express chain (`proxy-addr`, `body-parser`, `qs`, `path-to-regexp`) and `jsonwebtoken > jws` are reachable at runtime. The `sqlite3` advisory is aggregated from install-time build dependencies (`node-gyp`, `tar`), not from SQL execution; `sqlite3` itself is loaded at runtime. `nodemon`, `minimatch`, `brace-expansion`, and `picomatch` are development-only.

### Frontend advisories and resolution

| Package | Severity | Type and path | Advisory identifiers | Resolution |
|---|---|---|---|---|
| `react-router-dom` | High | Direct | Via `react-router` | 7.18.7 |
| `react-router` | High | Transitive: `react-router-dom > react-router` | GHSA-2w69-qvjg-hvjx, GHSA-49rj-9fvp-4h2h, GHSA-8646-j5j9-6r62, GHSA-8x6r-g9mw-2r78, GHSA-rxv8-25v2-qmq8, GHSA-h5cw-625j-3rxh, GHSA-wrjc-x8rr-h8h6, GHSA-337j-9hxr-rhxg, GHSA-chx6-hx7r-mcp5, GHSA-2j2x-hqr9-3h42, GHSA-jjmj-jmhj-qwj2, GHSA-f22v-gfqf-p8f3, GHSA-8v8x-cx79-35w7 | `react-router-dom` 7.18.7 |
| `vite` | High | Direct (dev) | GHSA-4w7w-66w2-5vf9, GHSA-v2wj-q39q-566r, GHSA-p9ff-h696-f583, GHSA-v6wh-96g9-6wx3, GHSA-698v-4r3x-3vcv, GHSA-r825-w8mm-5pxw, GHSA-587h-7wmj-h5pm, GHSA-9jrq-w75r-8gcw, GHSA-rq7h-c2jc-7f22, GHSA-fx2h-pf6j-xcff | 7.3.8 |
| `postcss` | High | Transitive: `vite > postcss` | GHSA-qx2v-qp2m-jg93, GHSA-6g55-p6wh-862q, GHSA-fxqj-rqcc-2cmp, GHSA-r28c-9q8g-f849 | 8.5.33 |
| `rollup` | High | Transitive: `vite > rollup` | GHSA-mw96-cpmx-2vgc | 4.68.8 |
| `nanoid` | High | Transitive: `vite > postcss > nanoid` | GHSA-28wg-ghj8-5hjv, GHSA-2v37-7h3g-55p8, GHSA-xwg4-73v4-xw9w | 3.3.20 |
| `source-map-js` | High | Transitive: `vite > postcss > source-map-js` | GHSA-68fv-2mgg-jv7q | 1.2.4 |
| `picomatch` | High | Transitive: `vite > picomatch` | GHSA-3v7f-55p6-f55p, GHSA-c2c7-rcm5-vvqj | 4.0.7 |
| `browserslist` | High | Transitive: `@vitejs/plugin-react > @babel/core > @babel/helper-compilation-targets > browserslist` | GHSA-c83g-rgw3-j3cx, GHSA-73wf-gq98-2v4g | 4.29.6 |
| `flatted` | High | Transitive: `eslint > file-entry-cache > flat-cache > flatted` | GHSA-25h7-pfq9-p65f, GHSA-rf6f-7fwh-wjgh | 3.4.4 |
| `js-yaml` | High | Transitive: `eslint > @eslint/eslintrc > js-yaml` | GHSA-h67p-54hq-rp68, GHSA-52cp-r559-cp3m, GHSA-5p4m-2wfm-xmqj, GHSA-2883-xcg3-v3hh | 4.3.2 |
| `minimatch` | High | Transitive: `eslint > minimatch` | GHSA-3ppc-4f35-3m26, GHSA-7r86-cg39-jmmj, GHSA-23c5-xmqv-rm74 | 3.1.5 |
| `brace-expansion` | High | Transitive: `eslint > minimatch > brace-expansion` | GHSA-f886-m6hf-6m8v, GHSA-3jxr-9vmj-r5cp, GHSA-mh99-v99m-4gvg, GHSA-rgw5-rvv9-x895, GHSA-q2hr-2g5m-vwhr, GHSA-qhr7-859c-m2p7, GHSA-6j4f-fj2g-mc7p | 1.1.22 |
| `zod` | High | Transitive: `eslint-plugin-react-hooks > zod` | GHSA-mrhx-c7xc-m3w5 | 4.6.7 |
| `@humanfs/node` | Moderate | Transitive: `eslint > @humanfs/node` | GHSA-p498-v437-472g | 0.16.8 |
| `ajv` | Moderate | Transitive: `eslint > ajv` | GHSA-2g4f-4pwh-qvx6 | 6.15.0 |
| `baseline-browser-mapping` | Moderate | Transitive: `@vitejs/plugin-react > @babel/core > @babel/helper-compilation-targets > browserslist > baseline-browser-mapping` | GHSA-w5vr-8v7q-w6rv | 2.11.39 |
| `@babel/core` | Low | Transitive: `@vitejs/plugin-react > @babel/core` | GHSA-4x5r-pxfx-6jf8 | 7.29.13 |

Runtime reachability: only `react-router-dom`/`react-router` ship in the production bundle. Most React Router advisories affect SSR, RSC, server actions, or the `__manifest` endpoint, which this SPA does not use; the XSS/open-redirect advisories were still treated as reachable. `vite`, `postcss`, `rollup`, `nanoid`, and `source-map-js` are build/dev-time; the ESLint/Babel chain is development-only.

### Dependencies upgraded

| Scope | Package | Before | After | Change type |
|---|---|---|---|---|
| Backend | `express` | 5.1.0 | 5.3.0 | Minor |
| Backend | `jsonwebtoken` | 9.0.2 | 9.0.3 | Patch |
| Backend | `sqlite3` | 5.1.7 | 6.0.1 | **Major** |
| Backend | `nodemon` (dev) | 3.1.11 | 3.1.11 | Unchanged; transitive `minimatch` 3.1.2→3.1.5, `brace-expansion` 1.1.12→1.1.22 |
| Frontend | `react-router-dom` | 7.10.1 | 7.18.7 | Minor |
| Frontend | `vite` (dev) | 7.2.2 | 7.3.8 | Minor |

Selected transitive upgrades: backend `body-parser` 2.2.0→2.4.0, `qs` 6.14.0→6.17.1, `proxy-addr` 2.0.7→2.0.8, `path-to-regexp` 8.3.0→8.4.2, `jws` 3.2.2→4.0.1, `tar` 6.2.1→8.0.2 (a local compatibility adapter for the M8 advisory), `node-gyp` 8.4.1→12.4.0; frontend `react-router` 7.10.1→7.18.7, `postcss` 8.5.6→8.5.33, `rollup` 4.53.2→4.68.8, `nanoid` 3.3.11→3.3.20, `source-map-js` 1.2.1→1.2.4, `@babel/core` 7.28.5→7.29.13, `browserslist` 4.28.0→4.29.6, `flatted` 3.3.3→3.4.4, `js-yaml` 4.1.1→4.3.2, `ajv` 6.12.6→6.15.0, `zod` 4.1.12→4.6.7. `cacache`, `make-fetch-happen`, `http-proxy-agent`, `@tootallnate/once`, `ip-address`, `socks`, and `socks-proxy-agent` were removed with the old `sqlite3` build chain.

Lockfiles remain version 3. The backend declares one direct `file:./vendor/tar` dependency and the override `tar: "$tar"`, so both `sqlite3` and `node-gyp` receive the secure `tar@8.0.2` implementation through the adapter. The adapter is necessary because upstream `node-gyp` 12 still calls tar 7's stream-extraction form; a clean `npm ci` plus a from-source `sqlite3` rebuild was verified. `npm audit fix --force` was not used.

### SQLite3 6 compatibility

`sqlite3@6.0.1` requires Node.js `>=20.17.0` and uses a prebuilt `win32-x64` Node-API binary on Windows. The public JavaScript API files (`sqlite3.js`, `sqlite3-binding.js`, `trace.js`, `sqlite3.d.ts`) are byte-identical between 5.1.7 and 6.0.1; the change is the bundled SQLite version (3.52.0), Node-API/addon dependencies, and the `node-gyp`/`tar` build chain. The local adapter was exercised with a clean `npm ci` and `npm rebuild sqlite3 --build-from-source`; SQLite 3.52.0 loaded and answered a query afterward.

The application uses only `sqlite3.verbose()`, `new Database()`, `configure("busyTimeout")`, `run`, `get`, `all`, and `close`. A pre-flight run against a copy of the verified backup confirmed: existing database open, idempotent migration, record preservation, order insert, idempotency uniqueness, transaction commit and rollback, session/refresh-token persistence across reopen, fresh database initialization, `PRAGMA integrity_check`, and `PRAGMA foreign_key_check`. No source changes were required in `db.js` or `sqlite.js`.

### Verification performed

- Backend `npm test`: 86/86 passing (API/auth/Google-mock/migration/M8/M8.1/M9/M9.2/M9.3 suites), with `backend/db.sqlite` byte-identical before and after the run.
- Frontend `npm test`: 52/52 passing, including the jsdom-mounted wishlist error/retry and account-switch tests and the analytics model/component suites.
- E2E `npm test`: 13/13 browser workflows passing, including the two M9 analytics workflows.
- M8.1 rate-limit isolation and expired-token cleanup are covered by `backend/test/m8.1.test.js`: separate buckets, `429` + `Retry-After`, invalid-token attempts counted, per-account isolation, 200-row sweep batches, repeated sweeps, and concurrent issue/consume.
- M9 analytics are covered by `backend/test/m9.test.js`: 401/403 for missing, customer and admin callers, cross-farmer isolation and idempotent farmer-id spoofing, mixed-farmer order attribution, cancelled/refunded/partially-refunded exclusion, order/value/unit/AOV maths, best seller, active and total listings, period boundaries at 7/30/90/all, previous-period percentages (and `null` on a zero baseline), sorting and limits, invalid/injection parameters, legacy and malformed item JSON, empty datasets, and migration 15.
- The M9.1 fixes are covered by the same suite: an exclusive next-midnight upper bound agreed by every endpoint (historical, current-day and boundary orders), zero/negative/missing/fractional/string quantities skipped and counted, canonical status keying and labels, independent chart ranking over more than eight products with divergent quantity and value leaders, stable charts across every table sort, page totals independent of `offset`, `publicly_visible` from the shared predicate, current versus most-recent-snapshot naming, and a 60-listing pagination case.
- The M9.2 fixes are covered by `backend/test/m9.2.test.js` (4 tests): SQL/JavaScript status-key parity across padded, tab-separated, underscore, doubled-space and both cancelled spellings (including a 200-space run); a fixture of one Placed and one Delivered order against all twelve excluded variants, asserting eligible totals, best seller, product rows, both chart aggregates, the sales series, a status distribution with one row per category and unique labels, and activity eligibility; `Cache-Control: no-store` on 401/403/429/200 for all five endpoints; and pagination metadata for the first page, last partial page, `offset === total`, `offset > total`, the maximum offset, a one-product collection and an empty collection.
- The M9.3 fixes are covered by `backend/test/m9.3.test.js` (4 tests): SQL/JavaScript key parity and exact collapse for 1, 2, 200, 256, 257, 512, 1,024 and 8,192-space runs, whitespace-only values, 256 spaces + underscore, 257 underscores, mixed tab/CRLF/LF/underscore inputs, leading and trailing padding, valid statuses, twelve near misses that must stay eligible and distinct, both cancelled spellings, non-ASCII characters that both implementations must leave alone, and every excluded status in 1,024-space form still matching the deny list; a five-endpoint fixture whose excluded orders use 1,024-space, tab-separated, mixed CR/LF/tab and padded `cancelled` statuses, asserting totals, average order value, best seller, product rows, both charts, the sales series, the status distribution and activity eligibility, including an eligible near miss and an excluded-only product; empty-collection pagination at offset 0, 25 and 1,000,000 with the non-empty boundaries retained; and a 600-order volume case (300 excluded orders with 256–768-space statuses) that stays correct with a diagnostic timing of the summary query.
- Backend `npm run lint` (syntax checks): passing.
- Frontend `npm run lint`: passing.
- Frontend `npm run build`: passing with Vite 7.3.8.
- `npm audit` and backend `npm audit --omit=dev`: 0 advisories. Frontend and E2E audits: 0 advisories.
- A disposable clean backend install (`npm ci`) and `npm rebuild sqlite3 --build-from-source` both passed with the local tar adapter; the rebuilt module loaded SQLite 3.52.0.
- Local database preservation checks are environment-specific; user counts and record fingerprints are intentionally omitted from public documentation.
- Security regression coverage came from the existing M2 suites (session rotation/replay, CSRF, suspension, role changes, last-admin protection, Google state/nonce/PKCE/linking, order ownership and idempotency, CORS). No test was removed or weakened. Legacy-backup migration assertions are marked skipped with a diagnostic when `M3_BACKUP_DB`/`M1_BACKUP_DB` is unset; fresh, upgrade and rollback assertions still run.

### Remaining vulnerabilities

None reported by `npm audit` in the backend (including `--omit=dev`), frontend or E2E dependency trees at the time of remediation. The `sqlite3` package is current but its upstream repository is marked unmaintained; this is a maintenance risk, not an open advisory. The local `tar@8.0.2` adapter is a narrow compatibility layer to re-check whenever `sqlite3` or `node-gyp` is upgraded; remove it if upstream `node-gyp` adopts tar 8 directly.

### Manual production configuration still required

- Run Node.js 22 LTS for the API and the Vite build. The development Dockerfiles use the floating `node:22-bookworm` tag (Node 22 on Debian 12); the production images in `backend/Dockerfile.production` and `frontend/Dockerfile.production` are pinned by digest.
- Provide `backend/.env` with a random `JWT_SECRET` of at least 32 characters; startup intentionally fails without it.
- Set explicit `CORS_ALLOWED_ORIGINS`, `COOKIE_SECURE=true`, and an appropriate `SESSION_COOKIE_SAME_SITE` for HTTPS deployments.
- Configure Google OAuth credentials only if Google sign-in is enabled; keep them out of `VITE_` variables.
- Set `M1_BACKUP_DB` to a verified database backup when running the migration test; keep test databases isolated from production data.
- Take and verify a fresh SQLite backup before starting the API against an existing production database.


## M3 farmer onboarding and verification

Customers can open **Become a Farmer** from the navigation and complete the five-section application. Drafts remain editable until submitted. Submitting creates a `pending` application but does not change the customer role. The application contact email is copied from the authenticated account; the client cannot choose an applicant user ID, role, email, or status. Farmer document uploads and identity documents are intentionally out of scope because this project has no private, validated file-storage service.

Application statuses are `draft`, `pending`, `needs_changes`, `approved`, and `rejected`. An administrator can search/filter the queue and review the full application. Requesting changes or rejecting requires at least ten characters of feedback. Changes-requested applications can be edited and resubmitted. Rejected applications can be reopened as a new revision on the same one-per-user application; immutable event rows preserve status/feedback history and the complete submitted farm-information snapshot for each revision. An approval transaction checks that the applicant is still an active customer, records the reviewer and audit entries, promotes the role to `farmer`, and revokes existing sessions. The farmer signs in again to receive the updated role. Suspended users cannot be approved. M2’s existing admin user-role editor remains a privileged manual override that can grant farmer role without an application; all such role edits remain audited, and this backward-compatible override should be explicitly reviewed before a public launch.

### M3 API

Applicant endpoints (active customer or farmer session):

- `GET /api/farmer-applications/me`
- `POST /api/farmer-applications` (create a draft, or reopen a rejected application as a new revision)
- `PATCH /api/farmer-applications/me` (edit own draft or changes-requested application)
- `POST /api/farmer-applications/me/submit`

Administrator-only endpoints:

- `GET /api/admin/farmer-applications` (optional `status`, `q`, `limit`, and `offset`)
- `GET /api/admin/farmer-applications/:id`
- `POST /api/admin/farmer-applications/:id/approve`
- `POST /api/admin/farmer-applications/:id/request-changes` (`feedback` required)
- `POST /api/admin/farmer-applications/:id/reject` (`feedback` required)

### M3 database and backup

Migration version 3 adds `farmer_applications` and immutable `farmer_application_events`, with status and input constraints, foreign keys and lookup indexes. It does not update existing marketplace rows. The tested pre-M3 online backup is `[machine-local-path-removed]` (SHA-256 `[hash omitted]`). Preserve this backup outside the repository. Before any migration on another environment, create a fresh independent backup and run integrity and foreign-key checks.

### M3 verification

```powershell
cd backend
$env:M3_BACKUP_DB = '<path-to-verified-backup>\farmer-store.db'
npm test
npm run lint

cd ..\frontend
npm test
npm run lint
npm run build
```

Tests use fresh temporary databases and migrate a copy of `M3_BACKUP_DB`; they do not use the live database. The frontend now mounts the real wishlist provider/page with jsdom and covers loading, failure, Retry, account switching and logout; form validation/status logic and shared API calls remain covered separately. Browser-level form, screen-reader and responsive interaction testing remains a manual release check. Email notifications, farmer verification document uploads, and live deployment checks are not included in M3.

## M4 product management, moderation and release preparation

### Implementation status

| Area | Status |
|---|---|
| Farmer product management (create, edit, delete, inventory, availability, categories, harvest date, pagination, moderation feedback) | Implemented, server-authoritative and covered by backend tests |
| Admin moderation queue, decisions, reasons, availability, categories, history | Implemented and tested |
| Customer marketplace, filters, sorting, pagination, product detail, cart compatibility, checkout | Implemented and tested; checkout is transactional and server-priced |
| Product image validation, storage, serving headers, orphan cleanup | Implemented and tested |
| Upload rate limiting, per-farmer quota, disk-space guard | Implemented and tested |
| Image metadata removal and orientation handling | Implemented with `sharp` and tested with generated EXIF-bearing images |
| Rejected-product resubmission with immutable audit event | Implemented and tested |
| Product deletion with preserved audit history | Implemented as archival for audited listings; covered by backend and browser tests |
| Legacy direct admin product creation | Retired with an explicit 410 response and regression test |
| Development Docker Compose | Implemented and used for local development |
| Production images and Compose topology | Digest-pinned images build successfully and passed isolated runtime verification (39 checks plus restart persistence) on 2026-11-30 under M4.5. The final M4 verification rebuilt both images successfully and passed **54/54** runtime and restart/persistence checks, confirming non-root execution, read-only filesystem, dropped capabilities, health checks and persistent storage; **not deployed** |
| Automated browser workflows | Implemented with `playwright-core` against the system Chrome/Edge; all 9 workflows pass after the M4.5 content-version fix (verified 2026-11-30) |
| Google OAuth | Implemented; verified against a mocked identity provider only, not live |
| Delivery-partner workflow | Not implemented (role administration only) |
| Light/dark mode | Implemented in M7 with Light, Dark and System preferences, persistent user selection and OS preference tracking |

### Marketplace and moderation model

Migration version 4 adds normalized product categories, product ownership and inventory fields, integer `price_minor` values, product image metadata, and immutable moderation history. Migration version 5 adds the immutable farmer resubmission event table. Migration version 6 adds the forward-only `products.archived_at` marker used to retire audited listings without deleting their history. Existing product IDs and legacy fields are retained; pre-existing ownerless rows remain approved legacy listings. Farmer products belong to the authenticated user and start in `pending`. Marketplace and checkout queries require approval and availability and re-check the farmer account and application status.

Moderation rules:

- A farmer creates and edits only their own products; ownership is enforced in SQL, not only in the UI.
- New products enter `pending`. Changes to name, description, category, price, unit or harvest date return an **approved** listing to `pending` so the edit is reviewed again.
- A rejected listing stays rejected when edited, so the farmer keeps seeing the rejection reason and previous history; it returns to `pending` only through the explicit resubmission action.
- Stock and availability changes do not require re-review, but a product with zero stock can never be marked available. An explicit availability request with zero stock is rejected with a clear 400; stock-only edits keep the safe unavailable default.
- Rejections require a 10–1000 character reason and are recorded in `product_moderation_history`.
- A rejected product can be resubmitted explicitly. Resubmission requires ownership, only applies to rejected listings, clears the reason, returns the product to `pending`, and appends an immutable `product_submission_events` row. It never approves the product.
- Deleting a product that has moderation history archives it instead of erasing it: the row keeps `archived_at`, becomes unavailable, its images are removed, and the immutable moderation and resubmission history is preserved. Listings without history are deleted outright. Archived products disappear from farmer, marketplace and moderation-queue listings but remain inspectable by administrators through their history. The farmer UI shows the archival message returned by the API.
- Administrators cannot moderate their own products or products owned by inactive farmer accounts.

### Farmer endpoints (active, approved farmer only)

- `GET /api/products/mine` and `GET /api/products/mine/:id`
- `POST /api/products/farmer` and `PATCH /api/products/mine/:id`
- `POST /api/products/mine/:id/resubmit`
- `DELETE /api/products/mine/:id`
- `POST /api/products/mine/:id/images` (multipart form field `image`)
- `DELETE /api/products/mine/:id/images/:imageId`
- `PATCH /api/products/mine/:id/images/:imageId/primary`

### Customer and admin endpoints

Customer marketplace endpoints are `GET /api/products` (search `q`, category, `minPrice`, `maxPrice`, sort, `limit`, `offset`) and `GET /api/products/:id`. Lists are paginated when query parameters are supplied; the no-query response remains an array for M3 compatibility. Checkout is `POST /api/orders`: it ignores client prices and totals, reads `price_minor` from SQLite, verifies approval/availability/farmer eligibility and positive stock, decrements stock with a conditional update inside the order transaction, rejects overselling with 409, and supports `Idempotency-Key` retries. The browser stores only the pending random key in local storage, reuses it after reload or ambiguous network failure, and clears it after success or a definitive 4xx response. The API rejects reuse of a key with a different item set or delivery address.

Admins use `/api/admin/products` for the pending-first queue and summary, `/:id` for inspection, `/:id/approve`, `/:id/reject`, `/:id/history` (moderation decisions, farmer resubmissions and immutable submitted-content snapshots), `/:id/availability`, `/:id/legacy-inventory`, and `/categories` management. Moderation decisions require the content version returned by product inspection; stale decisions receive 409 and must be reviewed again. Category names are NFKC-normalized and case-insensitively unique; deactivating a category never rewrites existing products.

`POST /api/products` (legacy admin creation) now returns HTTP 410. It previously allowed an ownerless, approved, zero-stock listing that bypassed moderation and inventory. No client uses this route; the change is covered by a regression test.

Existing ownerless catalogue records are preserved and are not assigned to farmers. Their migrated quantity is zero, so marketplace listing/detail and checkout keep them unavailable until an administrator verifies and sets an explicit quantity with `PATCH /api/admin/products/:id/legacy-inventory`. The same stock checks and transactional decrement apply to legacy and farmer-owned products. The administrator inventory action is recorded in immutable history; no stock amount is inferred or populated automatically.

### Legacy maintenance utilities and publication rights

`backend/replace_images.js` is retained as an unsupported legacy utility. It is not exposed through package scripts and is excluded from the production backend image; it currently has a JavaScript syntax error and must not be run. Use the supported product image upload workflow instead. Other seed/image-maintenance scripts are manual legacy utilities; review their effects before any use.

The repository has a top-level MIT `LICENSE` (copyright 2026 Sumanth N) covering the original project-authored source code and the original project-created SVG artwork. The 14 distributed frontend SVGs in `frontend/public/images/` are original project-created artwork: they require no third-party attribution and are cleared for public distribution. The 13 former JPEG photographs and the unused Vite template logo were removed and are no longer distributed; legacy database values that still name them resolve to the SVG replacements at render time. `docs/ASSET_LICENSES.md` holds the complete inventory with every asset marked `ORIGINAL`. The MIT licence does not cover third-party dependencies (which keep their own licences), external services, or user-uploaded content and other rights holders' material.

### Product images

Accepted formats are JPEG, PNG and WebP, identified by file signature rather than the declared MIME type. Limits are 5 MiB per file and 8 images per product. Every accepted image is decoded with a 40-megapixel decode limit, auto-oriented, and re-encoded, which removes EXIF/GPS/IPTC/XMP metadata and any embedded original filename from the stored bytes. Malformed images, decompression bombs and images whose decoded form exceeds 5 MiB are rejected with a 400 and no file is written.

Server-side controls per authenticated farmer:

- hourly upload rate limit (`UPLOAD_MAX_UPLOADS_PER_HOUR`, default 30);
- aggregate stored storage quota (`UPLOAD_MAX_BYTES_PER_FARMER`, default 100 MiB), checked before writing and re-checked inside the insert transaction so concurrent uploads cannot exceed it;
- free-space guard (`UPLOAD_MIN_FREE_BYTES`, default 50 MiB) before writing;
- random UUID storage keys, 0640 files in a 0750 directory outside the source tree;
- failed writes and failed transactions delete the just-written file;
- startup cleanup removes only unreferenced UUID-named files.

Images are served from `/api/product-images/:key` with `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; sandbox`, and `Cross-Origin-Resource-Policy: cross-origin`. Successful image responses and missing-image 404 responses both use `Cache-Control: no-store`. Public delivery rechecks the current product, farmer, active category ancestry and image-rights status on every request; only `farmer_attested` and `admin_verified` images on eligible public products are served. `legacy_unverified`, rejected, missing and unknown rights statuses are private, and public product responses omit their image URLs. A previously known URL does not bypass these checks. Authenticated owners can access their own images only while their farmer account is eligible; administrators retain authenticated moderation access. Archiving removes image records and files, so archived image URLs return 404. Farmer attestation is not independent ownership or licence verification.

Administrators can review historical uploads in `GET /api/admin/image-sources/images?status=legacy_unverified` and record a decision through `PATCH /api/admin/image-sources/uploads/:imageId/rights`. Before setting `admin_verified`, manually check the source and licence evidence and provide the required HTTPS source, licence name and licence URL. Decisions are recorded in the image-rights audit history; existing attribution metadata is retained when an update omits it. Historical records are not automatically approved, and their rights have not been assumed or independently verified. Public API responses never include the original client filename. Back up `UPLOAD_DIR` together with the database.

### Development and production deployment

Development (unchanged): copy `backend/.env.example` to `backend/.env`, then:

```powershell
docker compose up --build
```

The development stack runs Vite and nodemon with bind mounts and is not a production web tier.

Production:

```powershell
Copy-Item production.env.example .env.production
# Fill in JWT_SECRET, CORS_ALLOWED_ORIGINS, FRONTEND_BASE_URL and VITE_API_BASE_URL.
docker compose --env-file .env.production -f docker-compose.production.yml up -d --build
```

The production file builds multi-stage images from digest-pinned Node 22.22.2 bases, runs both services as the non-root `node` user with a read-only root filesystem, `tmpfs` `/tmp`, `cap_drop: ALL`, `pids_limit`, `no-new-privileges` and `init`, has no bind mounts, uses `restart: unless-stopped`, keeps `db_data` and `product_uploads` volumes, and waits for the backend health check before starting the frontend. The backend `/health` probe queries the selected database, and `/ready` additionally verifies the configured storage provider (see `docs/PRODUCTION_DEPLOYMENT_POSTGRESQL.md` for PostgreSQL, object storage, reconciliation, backup and remaining blockers). The frontend `/healthz` verifies that the built `dist/index.html` is present, so an unbuilt or broken image reports unhealthy. The frontend image runs `node server.js`, which serves `dist/` with SPA fallback, immutable caching for `/assets/*`, no-cache for `index.html`, security headers and a `/healthz` probe. Vite is not used to serve production traffic.

`VITE_API_BASE_URL` is baked into the SPA at build time, so changing the API origin requires rebuilding the frontend image. A production build never falls back to a development URL: an omitted value means same-origin `/api` (put a reverse proxy in front of both services) and an invalid value fails the build. `CSP_CONNECT_SRC` and `CSP_IMG_SRC` must include the API origin so the browser content policy allows API calls and product images.

If TLS terminates at a reverse proxy in front of the backend, set `TRUST_PROXY` to the exact number of proxy hops (for example `1` for a single nginx/ingress hop). Leave it unset (`0`) for direct connections: a value that is too high lets clients spoof `X-Forwarded-For` and evade IP-based authentication limits. Product images are public and served with `Cross-Origin-Resource-Policy: cross-origin` so an API on a different origin can be embedded by the SPA.

Both production Dockerfiles pin `node:22.22.2-bookworm` and `node:22.22.2-bookworm-slim` by digest, so builds are reproducible and do not follow a moving tag. Verify the pins in a deployment ticket with:

```bash
docker image inspect node:22.22.2-bookworm --format='{{index .RepoDigests 0}}'
docker image inspect node:22.22.2-bookworm-slim --format='{{index .RepoDigests 0}}'
```

When upgrading Node, update both `FROM` lines and re-verify the images; never invent digests.

### Production deployment runbook

1. Announce a write freeze or isolate the instance.
2. Take a verified SQLite backup of the target database.
3. Take a verified backup of the product upload volume (same recovery point).
4. Verify both artifacts (size and checksum) and store them off-host.
5. Deploy the approved images.
6. Start the backend once so migrations run exactly once.
7. Verify `schema_migrations` contains the contiguous versions 1–12, including version 12, and that startup reported no error.
8. Run `PRAGMA integrity_check` and `PRAGMA foreign_key_check`; both must be clean.
9. Smoke-test: signup/login, farmer product creation, image upload, admin approval, marketplace visibility, checkout, inventory decrement and moderation history.
10. Retain the backups and the previous image tag for rollback.

### M4 verification

Backend:

```bash
cd backend
M3_BACKUP_DB=<verified disposable copy> npm test
npm run lint
npm audit --audit-level=low
```

Frontend:

```bash
cd frontend
npm test
npm run lint
npm run build
npm audit --audit-level=low
```

Browser workflows (builds the SPA, starts an isolated backend with a disposable database and upload directory, and drives the locally installed Chrome through eleven farmer/admin/customer flows):

```bash
cd e2e
npm ci
npm test
```

The harness uses `playwright-core` with a system browser channel, so no browser binary is downloaded; artifacts from a failed run are written to `e2e/artifacts/`.

The backend suite covers authentication, roles, farmer applications, product ownership, moderation, inventory, checkout/idempotency, image validation, metadata removal, quotas, rate limits, resubmission, health checks, M8 wishlist/recent-view token/trending behavior, and migration/rollback. Migration tests copy the designated backup into a temporary directory; live databases are never migrated by tests.

## M4.5 final release remediation

M4.5 closes the findings that remained after M4/M4.4. It is an implementation milestone and does **not** authorise publication.

| Finding | Resolution |
|---|---|
| Browser E2E sent moderation decisions without `content_version` | `e2e/run.mjs` now reads a fresh SHA-256 `content_version` from `GET /admin/products/:id` before every API moderation decision and never reuses it; UI decisions already sent the version |
| Reviews had no purchase check | `POST /products/:id/reviews` requires an order owned by the reviewing customer that contains the product (`403` otherwise); checked in the same transaction as the insert |
| Reviews lacked a database uniqueness guarantee | Migration 8 adds partial `UNIQUE(product_id, user_id)`; duplicates are refused even when the application check races, and pre-existing duplicates abort the migration instead of being deleted |
| `req.ip` trust was implicit | `TRUST_PROXY` hop count (0–10, default 0) is validated at startup and applied with `app.set("trust proxy", …)`; spoofed `X-Forwarded-For` cannot bypass limits when trust is disabled |
| Checkout, reviews and farmer writes were unthrottled | Process-local per-user limits (`ORDER_*`, `REVIEW_*`, `PRODUCT_WRITE_*`) return `429` with `Retry-After`; checkout idempotency still replays after the window |
| Bundled image rights historically unknown (resolved) | M4.5.1 replaced all 13 unverified JPEG photographs (and an unused Vite template logo) with project-created SVG illustrations; every distributed asset is `ORIGINAL` per [docs/ASSET_LICENSES.md](docs/ASSET_LICENSES.md) |
| Production build could embed a localhost API base | `frontend/src/apiConfig.js` resolves the base at build time: production uses the configured URL or same-origin `/api`, never the development URL, and invalid values fail |
| Executable JavaScript in the backend image | `backend/Dockerfile.production` sets `0644` on `/app/*.js` and `package.json`; the runtime stays `USER node` (verified in the built image) |
| No CI workflow | `.github/workflows/ci.yml` runs backend tests/lint/migrations, frontend tests/lint/build and the nine browser workflows on pull requests and development-branch pushes; no deployment, tagging or secrets |

### Write limits and their defaults

| Route group | Key | Default |
|---|---|---|
| `POST /api/orders` | authenticated user (client IP when unauthenticated) | 30 per 5 minutes |
| `POST /api/products/:id/reviews` | authenticated user | 10 per hour |
| Farmer product create/edit/resubmit/archive/image changes | authenticated farmer | 60 per hour |
| Wishlist add/remove and history clear/remove | authenticated customer | 60 per hour |
| Product view-token issuance | authenticated customer | 120 per 10 minutes |
| Product view recording (token consumption) | authenticated customer | 120 per 10 minutes |
| Auth signup/login | client IP (existing limiter) | 10 per 15 minutes |

All buckets are process-local, so these are per-instance limits. Limits are deliberately above normal browsing and retry patterns; a `429` includes `Retry-After`, and a rate-limited checkout retry never creates a second order.

### M4.5 verification (2026-11-30)

- Backend `npm test`: **51/51** (40 existing + 11 M4.5 tests for review eligibility, uniqueness/concurrency, migration 8, trusted proxy, spoofed headers, write limits and checkout idempotency).
- Frontend `npm test`: **23/23** (17 existing + 6 API-base configuration tests).
- Migrations: fresh database through version 8, M3 backup copy through version 8, v7→v8 upgrade, repeated execution, duplicate-abort behaviour, `integrity_check` and `foreign_key_check` all verified on disposable databases.
- Browser workflows: **9/9** pass with the fixed harness.
- Production Docker images: both production images rebuilt successfully in the final M4 verification, which passed **54/54** Docker runtime and restart/persistence checks. These confirmed non-root execution (`USER node` with `0644` modules), read-only root filesystem, dropped capabilities, `no-new-privileges`, health checks, persistent storage, empty-volume migration 8, upload + `no-store` image serving, moderation with stale-version rejection, checkout with stock protection, idempotent replay and conflict handling, order-backed and duplicate reviews, oversell rejection, cross-farmer isolation, and survival of orders, uploaded images and schema version across a container restart. The earlier M4.5 run passed 39 checks plus restart persistence over a narrower scenario set.
- `git diff --check`, backend/frontend lint and the frontend production build pass.
- M4.5.1 asset clearance: the 13 unverified JPEG photographs were removed and replaced with project-created SVG illustrations at matching aspect ratios; the unused `vite.svg` template logo was removed; `docs/ASSET_LICENSES.md` records every distributed asset as `ORIGINAL` and the frontend tests cover legacy-filename resolution.

### Remaining limitations

- Upload rate windows are process-local; a shared limiter is required for multi-replica backends.
- Image storage is single-host unless a shared durable volume is provided; there is no CDN or background transformation pipeline.
- No live Google OAuth verification has been performed; only mocked-provider tests exist.
- No payment gateway, email notifications, delivery assignment/tracking or image moderation automation.
- No production deployment has been performed; digest-pinned base images reduce, but do not remove, supply-chain risk.
- The browser suite requires a locally installed Chrome or Edge and is not part of the dependency-free Node test suites.
- Every product image response is served with `no-store` (including approved listings), so archival or moderation changes take effect immediately; images are still addressable by unguessable UUID without authentication, which is intentional for public rendering and documented as a residual risk.
- Review eligibility is order-backed only; there is no payment or delivery state, so a review does not prove the product was received.

### M1.2 payment-event foundation

Migration 22 adds a durable, append-only verified payment-event ingestion registry, processing outcomes, explicit provider-to-order intent bindings, reconciliation history, refund-event history, and inventory reconciliation records. Provider names are trimmed and lowercased against the active provider registry; provider event IDs remain case-sensitive. A verified capture is committed before a separate order and inventory transaction, so failed application can be retried without duplicating evidence. The capture path requires a positive safe integer amount, a supported currency, an explicitly bound intent and a valid verified timestamp. A payment reference is retained when supplied and remains null when the provider event has none.

Reconciliation is an internal, admin-authorized service primitive only; no public reconciliation endpoint or force-paid operation exists. Refund records represent verified refund events and can update the order's full-refund status after cumulative validation, but do not call a provider or restore inventory. A failed refund application is now recoverable by redelivering the same provider event ID: the original ingestion is reused, retryable failures are retried, and conclusive rejections are preserved. A database-backed retry worker (configurable via PAYMENT_RETRY_WORKER_ENABLED/INTERVAL/BATCH_SIZE/MAX_ATTEMPTS) rediscovers failed capture and refund applications in bounded batches and never manufactures new events. Worker timers are retained and stopped during SIGINT/SIGTERM shutdown. No payment gateway is integrated, and this foundation is not a claim of gateway readiness. Public product projections omit reserved, on-hand and automatic sold-out bookkeeping while farmer and admin management projections retain those fields. Product deletion now returns HTTP 409 when a product is referenced by an active reservation or historical order. Cancellation routes have a dedicated rate limiter. Authenticated order responses carry Cache-Control: no-store.

### M1.2.2 remediation notes

- Refund duplicate classification: only a genuine SQLite uniqueness constraint failure backed by an existing refund ledger row and a successful 'applied' outcome is classified as duplicate. Unrelated database failures are preserved as failed.
- Retry worker attempt semantics: PAYMENT_RETRY_WORKER_MAX_ATTEMPTS is the maximum TOTAL application attempts per ingested event, including the initial failed application (attempt 1). Successful application stops further retries. Permanent rejections and reconciliation-required outcomes are never automatically retried.
- Concurrent retry workers: a single instance avoids concurrent application of the same ingestion via its running flag; competing instances rely on transactional idempotency. Multiple workers can consume retry attempts faster than intended; a future DB-backed lease/claim mechanism is a deployment-scale requirement.
- Worker shutdown: stop() clears the timer and returns the in-flight tick promise; index.js awaits in-flight work before closing the database. Repeated stop/shutdown calls are safe.
- Product deletion conflicts: known trigger conflicts are classified as HTTP 409; unrelated DB errors remain 500.
- Financial analytics: gross captured revenue minus successfully refunded amount = net realized revenue, computed in integer minor units per currency. Paid-order count counts successfully captured eligible orders. Partially refunded orders remain in paid-order count but their net revenue is reduced by refunded amounts.
- Currency separation: INR and non-INR amounts are never mixed; per-currency breakdown provided in `currencies`.
- no-store: all /api/orders responses carry Cache-Control: no-store.
- No payment gateway is integrated. No provider signature verification is implemented. No real provider webhook is accepted. Refund application still requires verified internal provider evidence. The application is not ready for production payment processing.
- Trusted-proxy configuration is a static hop count per deployment; changing the topology requires restarting the backend with the correct `TRUST_PROXY` value.
- Licensing: original project source code and original SVG assets are MIT-licensed ([`LICENSE`](LICENSE)). Third-party dependencies, external services and user-uploaded content are outside that licence and keep their own applicable terms. All distributed frontend images are project-created SVGs (`ORIGINAL`).

## M5.2 locality discovery and price comparison

M5.2 is an additive privacy and usability remediation built on the existing M3 farmer applications and M4 product listings. Customer discovery and comparison remain read-only; the only new write remains the owner-scoped farmer directory-visibility setting. M5.2 removes the public coordinate/distance oracle, applies discovery and comparison filters in SQL before bounded scans, normalizes incoming and stored product search keys without rewriting names, and resets directory consent when a rejected application is reopened.

### Nearby farmers

`GET /api/marketplace/farmers` requires a `location` (city, locality or six-digit PIN) and accepts `sort` (`proximity`, `name`, `newest`), `limit` and `offset`. Coordinate and distance parameters are rejected:

- `latitude`, `longitude`, `maxDistanceBand`, `maxDistanceKm`, `distance` and `sort=distance` return `400` before any farm data is read.
- Unknown query parameters return `400`.
- The response shape is `{ farmers, total, limit, offset, mode: "locality", sorting, location_query, distance_available: false, notes }`.
- Farmer location data is read only from **approved** farmer applications on **active** farmer accounts whose owner explicitly enabled public directory visibility. Only farms with at least one approved, available, in-stock, non-archived product are listed.
- Locality searches match the public city/village, district or state; a six-digit PIN matches the public PIN exactly. `proximity.match` is `pincode`, `city`, `district` or `state`, with a human label such as `Same city or village`. This is an administrative-area match, not a measured distance.
- Search and geographic constraints are applied in SQL before `LIMIT`/`OFFSET` and before the count. A narrow locality/PIN search therefore works when the public directory contains more than 2,000 consented farms, and `total` is the exact filtered count rather than a capped candidate count.
- `location_basis` reports which public application field supplied the displayed location (`pincode`, `city`, `district`, `state` or `none`). Farmer coordinates are never selected, returned, accepted or used to sort.
- Public fields are limited to farm display name, city/village, district, state, PIN code, `proximity`, product count and up to three visible product links. Street address, phone, email, latitude and longitude are never returned.
- The endpoint is read-only (`GET`); unsupported methods fall through to the JSON 404. Every SQL value is bound as a parameter.

### Public directory consent

- The farmer application review step contains a required, unchecked consent checkbox. It explains that consent publishes the farm name, city/village, district, state and PIN code, and that street address, phone, email and exact coordinates are not displayed.
- The server requires `directory_consent === 1` at submission; React validation is not trusted.
- Migration 10 adds `directory_consent` (default 0) and `directory_consent_updated_at` to `farmer_applications`. Every existing farmer defaults to private, and the migration does not publish any existing application.
- Reopening a **rejected** application with `POST /api/farmer-applications/` forces `directory_consent = 0`, clears `directory_consent_updated_at`, and records an immutable `reopened` event with the previous and new consent values. Client-supplied consent is ignored during this transition. The response includes `consent_reset: true`.
- The farmer must explicitly accept consent again with `PATCH /api/farmer-applications/me` (for a draft) or `PATCH /api/farmer-applications/me/directory-visibility` (for an approved farmer). Submission without renewed consent returns `400` with `fields: ["public directory consent"]`.
- Approved farmers can opt in or out from **Become a Farmer / Farmer status** using `PATCH /api/farmer-applications/me/directory-visibility` with `{ "directory_consent": true|false }`. The endpoint is authenticated, scoped to the owner's application, records a timestamp and an immutable application event, and returns 409 for non-approved farmers.
- Opt-out removes the farm from discovery on the next request. It does not delete the account, application or products, and product listings remain available in the normal marketplace.
- Consent metadata is not included in public marketplace responses.

### Price comparison

`GET /api/marketplace/price-comparison` (`q`, `sort`, `limit`, `offset`) and `GET /api/marketplace/products/:id/offers` return comparable offers from visible marketplace listings.

- Offers are grouped only when the normalized product **name, category and unit** are identical. Similar names such as `Tomato` and `Tomatoes` remain separate, and different units are never converted or mixed.
- Product-specific identity filters are applied in SQL **before** the bounded 5,000-row offer scan. More than 5,005 cheaper unrelated offers therefore cannot starve the requested product's comparison group.
- The general comparison search filter is also applied in SQL before the bounded scan. The response includes `offers_truncated`, `total_is_lower_bound`, `offer_scan_limit` and `normalization` so a capped scan is never presented as an exact total. Each group returns at most 25 offers; the cheapest offer is calculated before pagination/truncation.
- `GET /api/marketplace/products/:id/offers` returns `{ comparison, offers, total, limit, offset, offers_truncated, offer_scan_limit, matching }`; `comparison` contains `offer_count`, `offers_returned_total`, `farmer_count`, `farmer_count_is_lower_bound`, `cheapest_product_id` and `cheapest_price`.
- Every offer shows product, farmer, price, unit and available quantity. Offers are sorted by price ascending and the lowest price is marked `is_cheapest`.
- Prices and availability are read from SQLite (`price_minor`, `available`, `quantity`); request parameters cannot supply or override a price.
- Pending, rejected, archived, out-of-stock and suspended-farmer listings are excluded. A hidden or unknown product returns 404 from the offers endpoint instead of revealing its existence.
- Incoming and stored product comparison keys are NFKC-normalized, trimmed, whitespace-collapsed and locale-lowercased in JavaScript; originals are preserved. This supports the tested scripts and compatibility forms, but is not a claim of full Unicode caseless matching.
- Ordering is deterministic: SQL orders by price/product or updated time, and JavaScript sorts add farm name, user ID, category, unit and identity tie-breakers.
- The endpoints are read-only (`GET`); unsupported methods fall through to the JSON 404. All inputs are validated and every SQL value is bound as a parameter.

### Public read rate limit

`/api/marketplace/*` uses the existing process-local IP rate limiter before the router. Defaults are 120 requests per 60 seconds per IP, configurable with `MARKETPLACE_READ_RATE_LIMIT_MAX` and `MARKETPLACE_READ_RATE_LIMIT_WINDOW_MS`, plus a 12,000-request aggregate cap per window across client IPs, configurable with `MARKETPLACE_READ_RATE_LIMIT_GLOBAL_MAX`. The aggregate cap prevents IP rotation from bypassing all throttling on a single backend process. Requests over either limit receive `429`, a safe JSON error, `RateLimit-Limit`, `RateLimit-Remaining` and `Retry-After`. `req.ip` respects the existing `TRUST_PROXY` deployment setting; forwarded headers are ignored unless the configured proxy hop count makes them trustworthy.

Limiter storage is bounded by `RATE_LIMIT_MAX_BUCKETS` (default 10,000). Expired buckets are pruned. When the table is full and no bucket has expired, a new client key is rejected with `429` rather than evicting an active bucket. This fails closed under high-cardinality traffic and preserves per-IP counting. Both per-IP and aggregate marketplace limits are process-local; multi-replica deployments require shared coordination. Production Compose forwards `TRUST_PROXY`, `RATE_LIMIT_MAX_BUCKETS`, and the marketplace rate-limit settings.

### Farmer application write rate limit

Authenticated applicant changes and admin review actions share one bounded, process-local write limiter keyed by the authenticated user ID. Creation/reopening, application edits, submission, directory opt-in/out, and admin approval/rejection/changes-requested actions all consume the same per-user quota, preventing route switching from resetting the allowance. Defaults are 20 writes per 15 minutes; deployments can tune `FARMER_APPLICATION_WRITE_RATE_LIMIT_MAX` and `FARMER_APPLICATION_WRITE_RATE_LIMIT_WINDOW_MS`. Over-limit requests return `429` with `RateLimit-Limit`, `RateLimit-Remaining` and `Retry-After`. Authentication and role checks run before this limiter, and read-only application views are not throttled. Storage uses the bounded `RATE_LIMIT_MAX_BUCKETS` capacity and rejects new keys rather than evicting active counters. Like the marketplace limiter, it is process-local; multi-replica deployments require shared coordination.

### M5.2 data and tests

Migration 11 additively stores derived normalized product-name and unit keys and indexes comparison identity; existing product names and units are not rewritten. Existing rows are backfilled in bounded batches. Migration 9 adds lookup indexes; migration 10 adds directory consent with existing applications private by default. Additive migration 14 adds hashed single-use product-view tokens and its expiry index without modifying migration 13. Migration tests cover fresh databases, upgrades through migration 14, rollback for migrations 10, 11 and 14, plus the M3 backup path when configured, with `integrity_check` and `foreign_key_check`; legacy-backup assertions are skipped when `M3_BACKUP_DB`/`M1_BACKUP_DB` is unset.

The customer UI includes **Nearby farmers** (`/nearby`) and **Compare prices** (`/compare`), plus a comparable-offers table on product detail. M19 extends `/compare` with stated-price, unit-price, rating and newest sorting and with new category, price-range and rating filters alongside the existing farmer, location and availability filters. It adds a listing-rating display with a review-eligibility note, a low-stock label and a disabled distance option that explains why no distance exists. `min_price`, `max_price` and `min_rating` are validated; `sort=distance` and `offerSort=distance` answer `400`. Group ratings are review-count weighted and `null` without reviews, and `/products/:id/offers` returns the same rating, low-stock and distance fields. Discovery uses a typed city/locality or PIN and does not request browser geolocation; no customer coordinates are stored. Loading, error, empty and result states are implemented, the form and cards are responsive without horizontal page overflow, and truncated comparison scans display an explicit lower-bound warning.

M5.2 tests cover coordinate/distance rejection, repeated directional and binary-search probes across caller-supplied IP values, public response privacy, Unicode place validation, locality/PIN matching, directory consent enforcement, rejected-application consent reset and renewed submission, owner-scoped consent edits, narrow discovery against more than 2,000 consented farms, offer survival with more than 5,005 cheaper unrelated products, capped-scan lower-bound metadata, Unicode/whitespace search normalization including case-variant Cyrillic and full-width stored names, bounded limiter storage, expiry, active-bucket preservation and rate-limit headers. The browser suite covers fifteen workflows and asserts coordinate-probe rejection, locality/PIN discovery, proximity wording and the absence of farm coordinates.

### M5.2 limitations

- There is no geocoding service: a typed place is matched against public farmer application text and is never converted into coordinates. Locality matching can return a broader district/state match; the `proximity` label tells the caller which administrative area matched.
- SQLite's `lower()` is ASCII-only. Incoming search text is NFKC-normalized, trimmed, whitespace-collapsed and ASCII-case-folded, and stored names are not rewritten. Compatibility variants that exist only in the stored name, or non-ASCII case differences, may not match. A normalized-name column would require a future migration and backfill.
- The 5,000-row offer scan is a safety bound, not a claim of unlimited scale. When it is reached, `offers_truncated` and `total_is_lower_bound` are true and the total is a lower bound; each group is also capped at 25 offers. This is appropriate for the current single-node SQLite deployment.
- Rate-limit state is process-local. A multi-replica deployment needs a shared limiter. The bounded bucket table fails closed when full, so a legitimate new client can receive `429` until an existing bucket expires.
- Discovery still reveals the public administrative area voluntarily published by a consented farmer and the existence/count of visible products. It does not reveal coordinates, street addresses, contact details or exact distances.
- No customer location is persisted; repeat visits require entering the locality or PIN again.
