# M23 First-Party Delivery Operations & Intelligence — Implementation Plan

**Planning base:** `master` at `f4cb98f45d0c97f222a353d650966468bcd210de` (M22 merge).  
**Implementation branch:** `feature/farmer-store-m23-delivery-intelligence`, created at the same commit.  
**Status:** M23.1–M23.5 implemented and approved. M23.5.1/M23.5.2 freshness corrections audited. M23.6 admin exception workflow and M23.7 verified notification integration are implemented on this branch, and M23.8 focused regression is recorded below. Still open: legacy rollout cutoff date, order-address retention duration, and legal/dispute-hold rules. Nothing is committed or merged.

## 1. Verified architecture and current capabilities

Migration 36 in `backend/db.js` is the existing additive delivery foundation. It creates customer address records, farmer delivery profiles and supported PIN codes, immutable per-order/per-farmer delivery quote snapshots, quote-to-fulfillment links, current fulfillment ETA records, and delivery exceptions. It adds delivery address references and request fingerprints to orders. Migration 41 adds the M22 notification queue. The existing migration runner uses SQLite transactions.

- `backend/deliveryModel.js`: numeric coordinate-pair validation, Haversine distance, display rounding, radius/PIN coverage, optional configured ETA range.
- `backend/deliveryService.js`: groups product lines by database-derived farmer ownership, loads private farmer settings and derives available delivery/pickup methods, coverage, distance and ETA.
- `backend/deliveryLocationCrypto.js`: AES-256-GCM encryption with purpose-specific authenticated data and a dedicated `DELIVERY_LOCATION_ENCRYPTION_KEY`.
- `backend/deliveryRoutes.js`: customer address book, farmer delivery settings, and customer delivery options. `backend/index.js` mounts `/api/customer/addresses`, `/api/farmer/delivery-settings`, `/api/orders/delivery-options`.
- `backend/orderRoutes.js`: transactionally revalidates address ownership, products, farmer status, coverage and choices; records orders and immutable per-group quotes.
- `backend/orderTrackingService.js`: creates independent fulfillments per farmer/platform group only after verified payment, links quote snapshots, anchors configured ETA and records order events.
- `backend/orderTrackingRoutes.js`: customer tracking, farmer fulfillment and ETA operations, admin exception management and legacy ownership assignment.
- `backend/adminOrderOversightRoutes.js`: MFA-gated admin order search/detail and notification delivery status.
- Frontend: `Checkout.jsx`, `FarmerDeliverySettings.jsx`, `FarmerOrders.jsx`, `OrderTracking.jsx`, `AdminOrderRequests.jsx`, `AdminOrderOversight.jsx`.
- Existing tests: `backend/test/deliveryModel.test.js`, `backend/test/m12-delivery.test.js`, `backend/test/m11-order-tracking.test.js`, and M22 notification/queue tests.

| Capability | Current status | Limit |
|---|---|---|
| Customer saved addresses | Implemented; owner-scoped encrypted CRUD and soft delete | Historical order snapshots remain legacy plaintext; new snapshots use the M23.2 versioned ciphertext representation. |
| Farmer pickup/service location | Implemented; encrypted private fields, consent, radius or PIN coverage | Manually entered; not geocoded or independently verified. |
| Distance and availability | Implemented using server-derived Haversine distance and radius/PIN rules | Straight-line, not road distance; legacy unconfigured farmers remain unknown-coverage eligible. |
| ETA | Implemented as optional configured approximate range | No routing, traffic or universal defaults; unavailable if settings are incomplete. |
| Progress | Implemented per fulfillment with authorized lifecycle updates and timestamps | Manually reported, not carrier-confirmed or proof of physical delivery. |
| Assignment | Partial | Admin can assign certain ambiguous legacy platform fulfillments to farmers; no general driver/delivery-partner assignment workflow. |
| Admin exceptions | Implemented with M23.6 queue, acknowledge/note/resolve/reopen workflow, filters, pagination and append-only audit (migration 44) | No severity field exists in the model; no automatic expiry, escalation or courier verification. |
| M22 notifications | Integrated for committed fulfillment/ETA events | A queued/sent notification does not attest that delivery occurred. |
| Multi-farmer orders | Implemented | Each farmer group has its own fulfillment; no shared route or multi-stop dispatch plan. |
| Geocoding, courier integration, live GPS, route optimization | Not implemented | Explicitly outside existing M12/M22 behavior. |

M12 documentation (`docs/M12_DELIVERY.md`) states the legacy grace-period end and rollout policy require a separate decision. It also states no maps/geocoding/routing/carrier/live-GPS integration exists. M22 documentation (`docs/M22_ORDER_TRACKING_REAL_NOTIFICATIONS.md`) documents per-fulfillment history and the single-process SQLite queue model.

## 2. M23.1 approved policy foundation and remaining particulars

### A. Legacy farmer delivery rollout — approved policy; cutoff date pending

**Approved policy:** preserve current legacy checkout behavior temporarily, introduce a configurable rollout/grace period, and after an announced cutoff require delivery configuration for new orders. Never invalidate existing orders, pending payment reservations, immutable quotes, or confirmed fulfillment obligations. No cutoff date is approved; do not activate or infer one.

**Dependent paths:** deliveryService.buildDeliveryOptions treats a farmer without a configured profile as legacy-unconfigured, returns unknown coverage without distance/ETA, and offers the old delivery route. orderRoutes.js calls it during checkout with requireSelection=true, but exempts legacy groups from configured-method selection. This affects delivery-option responses and new order creation.

**Transition design:** implement a configurable policy control for new checkout eligibility only. Before enforcing it, disclose and announce the approved date, report farmers still unconfigured, and provide notice. Keep previously created orders and fulfillments actionable under their existing records; do not recalculate or mutate immutable quote snapshots. Historical orders before migration 36 have no invented quote.

**Still requires a specific decision:** exact cutoff date and announcement/notice schedule. Until that date is supplied and announced, preserve current eligibility. Do not hide a hard-coded date in UI or checkout logic.

### B. Order-address privacy and retention — approved policy; duration and hold rules pending

**Approved policy:** encrypt order-address snapshots at rest using versioned authenticated encryption; preserve historical plaintext compatibility; restrict disclosure by role and fulfillment ownership; establish a retention period before automatic deletion; preserve records needed for legitimate fulfillment and disputes. No automatic deletion is approved or implemented.

**Current access and storage:**

- Customer address-book APIs decrypt only rows scoped by customer_user_id; customer order history/detail and tracking select orders scoped by the authenticated user_id.
- Farmer fulfillment reads are scoped by fulfillment ID and farmer ID. Payloads include name, street, city and PIN, omit phone, and contain only that farmer's fulfillment items. Pickup data is separately decrypted only for pickup orders.
- Admin oversight and delivery-exception routes expose order addresses to administrators; route mounts require email verification and MFA.
- Historical order snapshots remain plaintext JSON in orders.address; new snapshots use the separate order-address keyring and an empty JSON marker in orders.address. Saved address-book and private farmer settings continue to use the separate delivery-location key. Precise coordinates are not copied into the order snapshot or quote rows.
- Saved address deletion is soft and does not erase existing order snapshots. The address foreign key is restrictive. No retention duration or backup-access/deletion schedule is encoded today.

**Implemented for review:** `backend/orderAddressCrypto.js` uses a dedicated AES-256-GCM keyring, distinct from delivery-location, outbox, and HMAC keys; uses format v2, binding the format version, key version, order-address purpose, and immutable numeric order ID in authenticated additional data; and stores a random nonce and authentication tag with each snapshot. Format v1 remains readable but cannot provide order-copy protection. New writes fail closed if the active key is missing/invalid. There is no plaintext write fallback. Historical rows remain readable without automatic rewrite. Key rotation is supported for the explicit V1/V2 keys by retaining older `ORDER_ADDRESS_ENCRYPTION_KEY_V<n>` values while their rows remain. A future conversion of existing format-v1 ciphertext must use a verified backup, a serialized/resumable row-by-row decrypt-and-reencrypt operation bound to each immutable order ID, conditional version updates, read-after-write verification, and restore testing; it must never be automatic. Any plaintext backfill or deletion requires an approved, recoverable backup/restore plan.

**Still requires specific decisions:** exact order-address retention period; legal/dispute-hold triggering conditions, access controls, review cadence, release conditions, and retention period after release. Do not add automatic expiry/deletion until these are decided. Key loss/rotation must not make retained fulfillment or dispute records inaccessible.

### C. Delivery operations boundaries — approved policy

- **Customer address:** customer-controlled destination/contact; a saved address is mutable, while an order retains the checkout-time snapshot for the approved retention/dispute period.
- **Farmer pickup location:** private farmer-controlled information disclosed only for selected pickup and to authorized parties.
- **Farmer fulfillment:** each farmer remains responsible for their own independent fulfillment state, items, ETA, events and exceptions in multi-farmer orders.
- **Admin oversight/reassignment:** permitted when authorized and audited. Existing legacy ownership assignment remains distinct from any delivery-person assignment.
- **Delivery progress:** application status reported by the authorized owner/admin workflow, not carrier attestation or proof of physical delivery.
- **Exceptions:** existing admin-only, payment-gated and event-recorded workflow remains.
- **Notifications:** M22 receives committed, idempotent events; a queued/sent message does not prove delivery occurred.
- **Explicitly excluded:** no courier accounts, external carriers, live driver tracking, route optimization, or automated delivery-event verification in M23.## 3. Implementation modules

These modules are a proposed sequence, not implementation authorization. No paid mapping service, external courier, new dependency, or multi-process SQLite design is assumed.

### M23.1 — Policy and architecture foundation
- **Files:** this plan; later update `docs/M12_DELIVERY.md` and README policy text.
- **Migration/API/UI:** none.
- **Security:** explicit rollout, retention, address access, and responsibility definitions before broadening disclosures.
- **Tests/acceptance:** approved written policy with cutoff semantics and treatment of all pre-cutoff orders.
- **Dependency:** owner decisions A/B/C below; prerequisite to behavior changes.

### M23.2 — Address privacy and retention — implemented for review
- **Files:** `backend/orderAddressCrypto.js`, `backend/db.js`, `backend/orderRoutes.js`, `backend/orderTrackingRoutes.js`, `backend/adminOrderOversightRoutes.js`, backend test/env files, `docker-compose.production.yml`, `production.env.example`, `README.md`, and this plan. Delivery-location encryption remains separate; frontend display contracts are unchanged.
- **Migration:** additive migration 42 adds nullable ciphertext, nonce, authentication-tag, format-version, and key-version columns. It preserves all historical values, is guarded by column checks and the existing transaction, and does not rewrite legacy records.
- **API:** checkout encrypts before inventory reservation and writes only encrypted fields plus `{}` in `orders.address`. Customer, farmer, admin oversight, and admin exception serializers decrypt after existing authentication/ownership queries. Farmer output omits phone and remains limited to the farmer's own fulfillment. Sensitive read responses remain `no-store`; encrypted columns are omitted from payloads.
- **Tests:** focused primitive/integration coverage includes tampering, context separation, missing keys, rotation, legacy reads, checkout fail-closed behavior, customer isolation, per-farmer fulfillment scope, admin authorization, and sensitive-field response checks. Retention enforcement, historical backfill, and automatic deletion are intentionally not implemented.
- **Dependency:** M23.1-B. Exact retention and legal/dispute-hold rules remain open decisions.

### M23.3 — Coordinate and location validation
- **Files:** `deliveryModel.js`, `deliveryRoutes.js`, `deliveryService.js`, `orderRoutes.js`; `Checkout.jsx`, `FarmerDeliverySettings.jsx`; model/API tests/docs.
- **Migration:** none for validation/UX. Add provenance or accuracy columns only if an approved requirement needs durable provenance.
- **API/UI:** keep server-authoritative coordinate validation; clearly distinguish manually supplied and unverified coordinates. Improve confirmation/precision guidance; do not claim text-address matching.
- **Security/tests:** complete numeric pairs, finite/range checks, normalization, coordinate precision, boundary cases (including poles/antimeridian), missing and malformed values, no location leakage. No geocoder or outbound lookup by default.
- **Dependency:** M23.1-A for coverage semantics.

### M23.4 — Delivery assignment and responsibility
- **Files:** `backend/db.js`, `orderTrackingRoutes.js`, `orderTrackingService.js`, auth/role helpers, `adminOrderOversightRoutes.js`; API helpers, farmer orders, new/extended delivery-partner UI, admin operations UI; docs/tests.
- **Migration:** likely additive per-fulfillment active assignment plus immutable history/actor/reason/timestamps if first-party assignment is approved. Do not overload legacy `order_fulfillment_assignment_events`, whose purpose is farmer ownership resolution.
- **API/UI:** define who may assign/accept/reject/reassign/close and show responsibility per fulfillment.
- **Security/tests:** active eligible assignee check, fulfillment scope, CAS/concurrency, unique active assignment, audit history, role revocation, reassignment, independent multi-farmer state, payment-gated transitions. Acceptance: no handoff alters another farmer group and every change is attributable.
- **Dependency:** approved M23.1-C and address disclosure rules from M23.2.

### M23.5 — ETA transparency and progress — implemented for review
- **Files:** `backend/etaTransparency.js`, `backend/orderTrackingRoutes.js`, `backend/adminOrderOversightRoutes.js`, customer/farmer/admin tracking views, focused backend/frontend tests, `docs/M12_DELIVERY.md`, README, and this plan.
- **Migration:** none. The implementation derives presentation state from immutable quote timestamps/model version, the current ETA row, fulfillment progress events and M23.4 responsibility history. It does not alter quote or ETA history.
- **API/UI:** each delivery fulfillment now reports `current`, `stale`, `unavailable`, `invalid`, or `completed`, the estimate source, last update time, and a bounded stale reason. Configured model estimates become stale if the active model version changes or is unavailable. A window expires at its exact end instant. Later progress, reassignment, or exception events also mark it stale; currently open exceptions qualify the estimate until closed and a new ETA is recorded. No estimate is recalculated and no notification is emitted by this read path. Customer/farmer/admin views show separate per-fulfillment progress; local timestamp formatting is retained and labeled as local time. Admin oversight shows the destination PIN and open exception count, not street-level address details.
- **Truth and privacy:** model ranges remain approximate and are not delivery promises. Farmer/admin overrides are identified as reports. Progress is manually reported, not carrier-verified or proof of physical receipt. Existing order ownership, M23.2 encryption, M23.4 current-responsible-farmer checks, customer address visibility and M22 recipient/event behavior remain unchanged.
- **Tests:** deterministic cases cover source attribution; missing/invalid ranges; elapsed-window, changed-model, later-progress and reassignment staleness; completed fulfillment; M12 customer/farmer projections; admin privacy; existing M22/M23 security regressions; and UI labels.
- **Remaining limitation:** ETA model operators must bump `DELIVERY_ETA_MODEL_VERSION` whenever any model coefficient changes. Without a version change, changes to individual coefficients cannot be inferred from the current environment without introducing configuration history.
- **Approval status:** implementation is submitted for review only. M23.5 is not declared approved or complete; later M23 modules remain out of scope.

### M23.6 — Admin delivery exception management — implemented
- **Files:** new `backend/deliveryExceptionService.js`; `backend/orderTrackingRoutes.js`; `backend/db.js` (migration 44); `backend/orderTrackingService.js` (reopened copy); `backend/package.json`; `frontend/src/api.js`; `frontend/src/AdminOrderRequests.jsx`; new `backend/test/m23-delivery-exceptions.test.js`; updated `backend/test/m12-delivery.test.js`, `backend/test/m23-address-privacy.test.js`, `backend/test/m17-migration.test.js`; this plan; `docs/M12_DELIVERY.md`.
- **Migration 44 (`delivery-exception-queue-workflow-and-append-only-audit`):** additive only. Adds nullable `acknowledged_at` and `acknowledged_by_user_id` to `order_delivery_exceptions`, a state index, and the append-only `order_delivery_exception_events` table (`event_key` unique, action check, from/to state, actor, role, bounded note, timestamp) with `no_update`/`no_delete` triggers. Existing rows keep their open/resolved meaning; matching `opened`/`resolved` audit rows are backfilled with `INSERT OR IGNORE`. No table rebuild, no destructive change, guarded by column checks and the existing transaction.
- **State model:** the database keeps `open`/`resolved`. `acknowledged` is derived (`status='open' AND acknowledged_at IS NOT NULL`), so an acknowledged exception still counts as open for ETA qualification and `open_exception_count`. Reopening clears acknowledgement and resolution and returns the row to `open` only while the order is paid and the fulfillment is still active.
- **API (all admin-only, mounted behind email verification and MFA):**
  - `GET /api/admin/order-requests/delivery-exceptions` with `state` (`open`, `acknowledged`, `resolved`, `all`), `status` (legacy alias), `farmerUserId`, `orderId`, `fulfillmentId`, `minAgeHours`, `page`, `pageSize` (default 25, max 100). Database-backed filtering plus total/hasMore pagination. Response items carry order/fulfillment reference, current responsible farmer, reason, state, timestamps, age, method, fulfillment status, destination PIN, current ETA window; no street address, coordinates or ciphertext.
  - `GET /api/admin/order-requests/delivery-exceptions/:id` returns the same projection plus order state, fulfillment state and bounded action/progress history (progress limited to 25 events, details omitted).
  - `POST /api/admin/order-requests/fulfillments/:id/delivery-exceptions` (existing) now also appends an `opened` audit row and requires CSRF.
  - `POST /api/admin/order-requests/delivery-exceptions/:id/acknowledge` (`note` optional, internal only, no notification).
  - `POST /api/admin/order-requests/delivery-exceptions/:id/notes` (`note` 2–500, optional `requestId` idempotency key; rejected on resolved rows; no notification).
  - `PATCH /api/admin/order-requests/delivery-exceptions/:id/resolve` (mandatory 4–500 resolution, optional `expectedState`/`expectedUpdatedAt` concurrency guard; notifies customer and current responsible farmer).
  - `POST /api/admin/order-requests/delivery-exceptions/:id/reopen` (meaningful 10–500 reason, paid order and active fulfillment only; notifies customer and current responsible farmer with the new `delivery_exception_reopened` event).
- **Concurrency and replay:** every mutation runs in one SQLite transaction with a conditional `UPDATE ... WHERE status=...` and returns `409` when the row changed. Deterministic `event_key` values make repeated opens, acknowledgements and resolutions idempotent; identical resolutions replay with `200`. A rejected transition appends nothing.
- **Security and privacy:** admin authorization and MFA come from the existing mount; CSRF is required on every write; inputs are validated server-side with exact key allow-lists; the audit table rejects UPDATE and DELETE; the queue and detail expose only the destination PIN for delivery context and never the street address, coordinates or ciphertext. Reads never notify.
- **UI:** the admin page now has a state-filtered, farmer/order-filtered, paginated exception queue with acknowledgement, investigation notes, resolution with mandatory reason and confirmation, reopen with reason and confirmation, expandable action history and fulfillment progress, plus the existing ETA correction. Loading, error and empty states are explicit and actions only report success after the API confirms.
- **Tests:** see M23.8. Coverage includes migration upgrade/repeat/integrity, admin/customer authorization, filters, pagination bounds, privacy projection, acknowledgement/note/resolve/reopen transitions, stale-state conflicts, duplicate request replay, append-only enforcement, multi-farmer isolation, unchanged ETA rows and no notification on reads or rollbacks.
- **Known limits:** the model has no severity, category or SLA field, so filtering by severity is not offered. Acknowledgements and notes are internal and send no notification by design. There is no automatic escalation or expiry.

### M23.7 — Verified M22 notification integration — implemented
- **Files:** `backend/orderTrackingService.js`, `backend/orderTrackingRoutes.js`, new `backend/test/m23-notifications.test.js`; existing M22 queue, push and preference modules are reused unchanged.
- **Migration:** none. The M22 queue (`notification_delivery_jobs`, unique per user and event key), `user_notifications` (`UNIQUE(user_id,event_key)`) and the immutable order-event log already provide durable idempotency.
- **Verified behavior:** delivery events use the current `responsible_farmer_user_id`, not the original seller attribution. After reassignment the new farmer is notified, the former farmer receives no later fulfillment notification, loses access to the fulfillment (farmer list and ETA update return no row), and keeps only the notifications from before the handoff. Customers receive events only for their own order; another customer receives nothing. Internal admin actions (acknowledge, investigation note) send no notification, and opening, resolving or reopening an exception notifies the customer and the current responsible farmer only.
- **Hardening:** `recordOrderEvent` returns `{ duplicate: true, notified: 0 }` when the same `order_status_events.event_key` was already processed with identical content (M23.6.1 replaced the original `INSERT OR IGNORE` with this explicit check; a conflicting payload now fails). A retried or replayed operation therefore cannot append a second event, a second in-app notification or a second push job, and it does not fail the caller. The event and its notification rows still commit in the same transaction as the business change, so a rollback leaves nothing behind.
- **Unchanged guarantees:** server-derived recipients and link paths, TTL/attempt/quota limits, permanent-failure classification, expired-subscription handling, and no external push during tests. Notification titles and bodies contain only the order reference; no address, PIN or coordinate is included.
- **Tests:** see M23.8. Coverage includes recipient after reassignment, former-farmer exclusion, customer ownership, admin scope, exception open/resolve/reopen lifecycle, duplicate event replay, rollback, no notification on reads and payload privacy.

### M23.8 — Regression, security and quality closure — executed
- **Backend lint:** `npm run lint` in `backend` — exit 0 (now includes `deliveryExceptionService.js` and the two new M23 test files).
- **Backend focused regression:** 20 files / 125 tests, 125 pass, exit 0 — `deliveryModel`, `m12-delivery`, `m11-order-tracking`, `m22-notifications`, `m22-push-security`, `m22-queue-policy`, `m22-push-readiness`, `m20-admin-analytics`, `m23-delivery-exceptions`, `m23-notifications`, `m23-address-privacy`, `m23-address-privacy-no-bypass`, `m23-eta-freshness`, `orderAddressCrypto`, `orderAddressConfig`, `m1.2`, `m10-coupons`, `m17-migration`, `m35-migration`, `m37-account-hardening`. The no-bypass suite runs with `M3_TEST_SECURITY_BYPASS=false` and its in-test check passes.
- **Frontend:** `npm run lint` exit 0; `npm test` 230/230 pass; `npm run build` succeeds (exit 0) with the existing chunk-size warning (>500 kB) only.
- **Whitespace:** `git diff --check` exit 0.
- **Migration maintenance:** tests that assert the latest applied migration now expect 44; `m17-migration` also deletes version 44 before its injected-failure replay so the re-run path stays meaningful. No assertion was weakened.
- **Browser/E2E:** no Playwright package is installed in this workspace and no browser suite exists (`e2e/` contains only a runner script and manifests). No browser, responsive or accessibility testing was performed; the admin exception queue is verified by lint, unit tests and a production build only.
- **Full no-bypass suite:** not re-run in this session. The known baseline failures on the M22 schema remain a separate, pre-existing issue and are not attributed to M23.
- **Acceptance:** focused backend/frontend tests, lint, migration checks and production build pass. Browser verification remains outstanding and is reported as such.

## 4. Recommended dependency order

1. Approve rollout, address retention/encryption, and first-party assignment policies.
2. Implement M23.2 privacy/retention before exposing addresses to any new role.
3. Implement M23.3 location validation and transparency without paid services.
4. Implement M23.4 per-fulfillment assignment as a distinct, audited entity if approved.
5. Clarify ETA/progress views in M23.5 using those responsibility boundaries.
6. Confirm existing exception operations and make focused improvements in M23.6.
7. Add assignment/handoff event notifications in M23.7.
8. Run all regression, security, migration, and E2E checks in M23.8.

## 5. Risks and exclusions

- Legacy cutoff and address retention/key handling remain approval blockers. Losing an encryption key makes ciphertext unreadable; backfill requires verified backups and restore testing.
- SQLite remains single-process. Do not add competing independent workers or assume multi-instance transaction coordination.
- No paid maps/geocoding/routing provider, carrier/courier integration, external status webhook, live GPS, route optimization, delivery SLA, or proof-of-delivery.
- No payment gateway/capture/refund change; fulfillment status is neither payment evidence nor proof goods physically arrived. M24 remains separate.
- No broad order lifecycle rewrite, duplicate of migration 36, unapproved address deletion/redaction, or guaranteed ETA claims.

## 6. Pending decisions and approval gate

The direction is approved; these specific operational rules remain open:

1. **Legacy rollout:** exact cutoff date and announcement/notice schedule. Current legacy checkout remains active until an approved date is announced; once activated, only new checkouts are affected.
2. **Address retention:** exact retention period for order snapshots and approved fulfillment/dispute records.
3. **Legal/dispute holds:** triggering conditions, authorized approvers/access, review cadence, release conditions, and what retention period applies after release.

No automatic deletion, retention expiry, or legacy cutoff activation is authorized until the specific decisions are recorded. The approved responsibility policy is farmer responsibility per fulfillment with admin oversight and audited reassignment; courier accounts, external carriers, and live driver tracking remain out of scope.

## 7. M23.6.1 — Exception lifecycle and idempotency hardening (implemented)

Independent audit of M23.6–M23.8 found that the second resolution after a reopen reused the lifetime resolution key. The audit now carries an explicit lifecycle cycle.

- **Migration 45 `delivery-exception-lifecycle-cycles`:** additive. Adds `lifecycle_cycle INTEGER NOT NULL DEFAULT 1 CHECK (lifecycle_cycle >= 1)` to `order_delivery_exceptions` and `order_delivery_exception_events`, plus the index `idx_delivery_exception_events_cycle(exception_id,lifecycle_cycle,id)`. Existing exception and audit rows become cycle 1. The migration is guarded by column checks and a `schema_migrations` row, so a repeat run changes nothing.
- **Cycle rules:** the first open is cycle 1. Reopen advances the exception by one cycle inside the same `BEGIN IMMEDIATE` transaction as the state reset, audit row and order event; the prior cycle is never reset or reused. Acknowledgement, notes, resolution and reopen all read the current cycle in that transaction, and the audit/detail projection exposes it.
- **Key format:** `delivery-exception:{id}:cycle:{n}:{action}` with actions `opened`, `acknowledged`, `note:{requestId|uuid}`, `resolved`, `reopened`. A cycle-2 resolution therefore cannot collide with the cycle-1 resolution key, while a retry of the same cycle still replays.
- **Idempotency conflict handling:** `recordOrderEvent` and `appendExceptionEvent` no longer use `INSERT OR IGNORE`. Each does an in-transaction lookup by `event_key`, compares the stored business content, returns the existing event for an identical replay, and throws `ORDER_EVENT_KEY_CONFLICT` or `IDEMPOTENCY_KEY_REUSED` (HTTP `409`) when the same key carries different content. CHECK, NOT NULL, foreign-key and other database failures surface instead of being swallowed. A duplicate still produces no notification or push job.
- **Reopen/resolution semantics:** a resolve or reopen after a reopen creates a new audit row, order event, customer notification, responsible-farmer notification and durable push job for that cycle. Reopen clears acknowledgement, resolution and resolver state. An ETA recorded before the reopen stays stale after the later resolution; only a newly published ETA can become current. ETA freshness checks were not weakened.
- **Queue scaling (F5):** `state=all` scans the exception table with database filters and bounded pagination (default 25, max 100). The audit has no retention policy: detail history is bounded to the newest 25 events for display, but rows are never deleted, so long-lived deployments grow the audit table. A formal retention/archival decision remains open (see section 6).
- **Legacy attribution (F7):** migration 44 backfills historical exception rows with `actor_role='admin'` and a migration actor reference. It cannot distinguish actions that were originally system-initiated, so those historical rows must not be read as proof that a human administrator acted.
- **External push (F7):** M22 in-app notifications and durable push jobs are verified in tests. External Web Push delivery through a real push service was not verified because no VAPID credentials were available; tests assert the queued job, not vendor delivery.
- **Admin UI (F6):** the acknowledgement-note input and Acknowledge button are hidden unless the exception is `open`; View Details shows `Loading details…` and `aria-busy` while its request is in flight; the card shows the current cycle and each history entry shows its cycle. No optimistic success is shown.
