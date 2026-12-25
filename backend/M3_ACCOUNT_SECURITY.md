# Farmer Store 2.0 — Milestone 3 Account Security (Implementation Notes)

## Passwords
- Minimum 15 Unicode code points (password-only), 8 when MFA enabled, max 256.
- Unicode normalization: NFKC, code-point counting.
- Hashing: versioned scrypt (scrypt:v1:...). Legacy bcrypt hashes still verify and are transparently rehashed to scrypt on successful login.
- Blocklist: local common-password set; no network dependency.
- HIBP not implemented.

## Sessions
- Idle: 30m (15m admin), absolute: 7d (8h admin). Concurrent limit 5 (MAX_CONCURRENT_SESSIONS; strict decimal integer 1–100, default 5).
- Rotation/reuse detection preserved. The current session is identified and cannot be individually revoked; use the other-session endpoint. Session management API: GET/DELETE /api/auth/sessions, DELETE /api/auth/sessions/others.

## Email verification
- 32-byte tokens, SHA-256 hashed, single-use, transactional. Signup 24h, email change 1h.
- The emailed link carries the token in the URL **fragment** (`/verify-email#token=...&purpose=...`), never the query string. Fragments are not sent to the frontend server, proxy access logs, or third-party `Referer` headers. The SPA reads the fragment once and immediately removes it with `history.replaceState`.
- GET link -> frontend -> POST /api/auth/verify-email.
- Token consumption, account transition, and the security event commit in one transaction.
- Verified email required for checkout, farmer application submission, admin accounts.

## Password recovery
- POST /api/auth/forgot-password (generic response), POST /api/auth/reset-password.
- Reset tokens hashed, single-use, 45m expiry, revoke all sessions.
- Reset links use `/reset-password#token=...`; the fragment is stripped from browser history after it is read.

## Abuse protection
- SQLite-backed persistent counters (auth_rate_limits). Scopes: ip, account, ip_account, subnet, signup, password_reset, password_reset_ip, password_reset_token, email_verification_resend, login_failure, email_change_account, email_change_ip.
- Identifiers hashed with HMAC using an independent `AUTH_RATE_LIMIT_HMAC_SECRET`; production requires a 32-byte hexadecimal key and never falls back to `JWT_SECRET`.
- Multi-scope admission checks and increments counters in one SQLite `BEGIN IMMEDIATE` transaction, so concurrent requests cannot all pass a separate check then exceed the limit.
- Persistent limits are on by default and mandatory in production. Tests may disable them only with `NODE_ENV=test` and `M3_TEST_SECURITY_BYPASS=true` (or explicitly enable them with `ENABLE_PERSISTENT_RATE_LIMITS=true`).

## Security events & outbox
- security_events append-only table. email_outbox encrypts both the message payload and the recipient address with AES-256-GCM (EMAIL_OUTBOX_ENCRYPTION_KEY). `to_email` is empty for new rows; the encrypted recipient lives in `recipient_ciphertext`, and both ciphertext fields are cleared after delivery.
- IP values in security events, sessions, and reauthentication records are keyed HMAC-SHA256 digests (`ipPrivacy.hashIp`), never unkeyed hashes of an IP address. If no HMAC key is available outside the explicit test bypass, no IP-derived value is stored (fail closed).
- Email provider: `test` is limited to explicit test bypass, `dev` to nonproduction, `none` does not deliver. A Resend adapter is implemented and production configuration permits `none` or `resend`; `none` does not deliver. Real Resend delivery has not been independently verified. Outbox semantics are at-least-once, not exactly-once.
- Production requires independent 32-byte hexadecimal `MFA_ENCRYPTION_KEY`, `OAUTH_FLOW_ENCRYPTION_KEY`, `AUTH_RATE_LIMIT_HMAC_SECRET` and `EMAIL_OUTBOX_ENCRYPTION_KEY`; placeholders are in `production.env.example`. Never reuse keys or fall back to `JWT_SECRET` for these purposes.

## MFA (admin optional TOTP)
- TOTP RFC 6238 via crypto. Encrypted secret, recovery codes hashed. The accepted step is consumed with a conditional `mfa_last_used_step < step` update inside the same transaction that consumes the server-side login challenge and inserts the new session. A replay loses the conditional update and creates no session. Recovery-code removal and session insertion share a transaction.
- Endpoints: /api/auth/mfa/setup, /verify-enable, /disable, /mfa/verify-login.

## New env vars
- AUTH_RATE_LIMIT_HMAC_SECRET (32-byte hex in production)
- MFA_ENCRYPTION_KEY (32-byte hex in production)
- OAUTH_FLOW_ENCRYPTION_KEY (32-byte hex in production)
- MAX_CONCURRENT_SESSIONS (strict decimal integer 1–100; default 5)
- EMAIL_OUTBOX_ENCRYPTION_KEY
- EMAIL_PROVIDER
- FRONTEND_BASE_URL (existing)
- ENABLE_PERSISTENT_RATE_LIMITS (optional)
- AUTH_RL_MAX_ROWS_PER_SCOPE (per-scope row cap; default 20000)
- AUTH_RL_CLEANUP_BATCH_SIZE (bounded cleanup rows per batch; default 500)
- PASSWORD_RESET_HASH_MAX_CONCURRENCY (reset scrypt permits per process; default 2)

## Migrations
- Migrations 23–32 add account security foundations, outbox leases, MFA challenges, single-use reauthentication tokens, Google reauthentication flow/proof binding, normalized rate-limit scopes, isolated reset scopes with bounded-storage support, and M3.7 pending-email uniqueness plus encrypted outbox recipients.

## M3 security closure
- Deployment mode is controlled by `DEPLOYMENT_ENV=development|test|staging|production`. Production rejects `NODE_ENV=test` and rejects `M3_TEST_SECURITY_BYPASS=true`.
- The test-only security bypass is explicit; setting `NODE_ENV=test` alone does not disable rate limits, admin MFA requirements, or production controls.
- Google-only users must complete a fresh Google authorization for password setup. The authorization request asks Google for `max_age=300` and the OIDC `claims.id_token.auth_time.essential` claim; `prompt=select_account` is used. The callback requires a valid integer `auth_time` no older than five minutes, matching subject, nonce, current user and current session. State, nonce, PKCE verifier, ID-token replay marker and one-use proof are server-bound and stored hashed/encrypted as appropriate.
- Expired OAuth reauthentication flows are removed in bounded batches. Proof and legacy records are removed in bounded batches after 30 days beyond expiration/consumption; live proofs remain until use or expiry.
- Email provider calls receive an `AbortSignal` and have a bounded timeout. A timeout cannot prove the provider did not deliver; the outbox is at-least-once and an ambiguous timeout can result in duplicate email on retry. Provider adapters should honor the signal.
- SQLite-backed sessions, counters and outbox leases support one application process against one database file. Multiple application processes/containers sharing SQLite are unsupported; configure one worker and use a server database for horizontal scaling.
- Backend tests use a mock Google provider and do not establish live Google verification. No Playwright dependency is installed in the isolated frontend dependency environment; component tests are not browser E2E. The production Docker daemon was unavailable during M3.1 verification, and the deleted local `vendor/tar` dependency also blocks a clean Docker build without changing dependency files or restoring the intentionally deleted fork.
- The runtime Docker copy list is explicit and includes the transitive CommonJS modules reachable from `index.js`; development seeders and image-acquisition utilities remain excluded. Compose explicitly passes the production mode flags and independently supplied keys. Actual image build/startup/health checks remain pending.
EOF
## Remediation notes (M3.1)

- Persistent rate limiting is mandatory in production and cannot be disabled via env.
- Admin API routes require verified email and enrolled MFA.
- Password hashing uses async scrypt; input size bounded.
- Password reset is atomic (token consumption + password update in one transaction).
- Email-change verification rechecks uniqueness and revokes all sessions.
- MFA login challenges are single-use and server-tracked.
- Email outbox uses processing leases for crash recovery.
- SQLite persistent counters are single-instance only; document deployment topology.
- Google reauthentication requests the documented `auth_time` claim and uses `max_age=300`; freshness tests are mock-provider tests only.
- Reauthentication flows are cleaned up after expiry in bounded batches.
- TOTP challenge consumption, step advancement or recovery-code removal, and MFA session insertion now commit as a single database transaction.
- Production keys require exactly 32 bytes encoded as hexadecimal. No secret falls back to JWT_SECRET.
- Production email delivery supports `none` (no delivery) or `resend`. Resend requires `RESEND_API_KEY` and `EMAIL_FROM`; real delivery is not independently verified in this repository. DevMailSink is rejected by production configuration.
- New migrations 24 (outbox lease) and 25 (MFA challenges).

## Account enumeration mitigation (F-04)

- Signup duplicate emails return the same generic `400 { error: "Unable to create account" }` response used for duplicate creation, perform the same password hashing work, and add a bounded 50 ms delay. No account, session, verification token, or verification email is created for the duplicate attempt.
- Email-change attempts for an address owned by another account return the same generic `400 { error: "Unable to change email" }` response used for pending-email conflicts, already verify the current password first, and add a bounded 50 ms delay. No pending email, notification, verification email, or account ownership change occurs.
- Security-event metadata is allowlisted; raw emails, passwords, tokens, and secrets are not stored. Duplicate attempts do not create misleading successful-delivery or verification events.
- Residual limitations: HTTP status necessarily differs between successful account creation/email change and a rejected duplicate because the product outcomes differ. Timing remains statistically distinguishable; the 50 ms delay and shared password hashing reduce but do not eliminate the gap, and email/database side effects occur only on success. Email delivery and outbox behavior can also reveal success to an observer with access to mail infrastructure. Single-instance SQLite deployment boundary applies.

## Google sign-in MFA binding and instance-lock shutdown (M3.5)

- A Google assertion for an account with `mfa_enabled=1` no longer creates an application session or refresh cookie. The callback stores a five-minute, single-use challenge bound to the account, the verified Google subject/email/auth_time, the consumed OAuth state/nonce, and an HttpOnly browser binding cookie.
- `/api/auth/mfa/verify-login` accepts the Google challenge only when the signed challenge purpose, database challenge record, account, context hash, browser binding and expiry all match. Challenge consumption, TOTP step advancement or recovery-code removal, and session creation commit in one transaction. Only a successful verification writes `sessions.mfa_completed_at`; refresh rotation never adds or changes that marker.
- Admin routes require both account-level MFA enrollment and `sessions.mfa_completed_at` for the current session. A session created before MFA enrollment remains incomplete and cannot be upgraded by refreshing.
- Migration 30 adds `sessions.mfa_completed_at` and the Google challenge purpose/context/binding columns. It upgrades existing databases in place and is repeatable.
- Migration 31 rebuilds `auth_rate_limits` with the complete scope allowlist, including `password_reset_ip` and `password_reset_token`, preserving all existing rows and indexes. It upgrades existing databases in place and is repeatable.
- Instance-lock loss calls the single shutdown lifecycle directly. The lifecycle marks workers stopped, closes the listener, closes idle connections, gives in-flight requests a bounded drain window, stops background workers and cleanup timers, releases only its own owner-scoped lease, closes the database, and terminates within `SHUTDOWN_TIMEOUT_MS` (default 10 seconds). SIGTERM, SIGINT, lock loss and concurrent triggers share one promise, so shutdown is idempotent.

## Password-reset abuse protection (M3.6)

- `/api/auth/reset-password` performs cheap token/password-shape validation, then admits the attempt through the existing SQLite-backed `admitComposite` transaction **before** calling `passwordRecovery.resetPassword()`. A rejected attempt never reaches scrypt and never consumes a reset token.
- `passwordRecovery.resetPassword()` also performs a read-only token preflight before hashing: a missing, expired, or already-used token returns without invoking `hashPassword`. The existing consume/update/revoke transaction still re-checks the token and atomically claims it, so single-use behavior and race safety are preserved. A token consumed between preflight and the transaction loses the conditional update and creates no session.
- Admission uses two isolated scopes in one `BEGIN IMMEDIATE` transaction:
  - `password_reset_ip` scope, key `password-reset-ip:<normalized-client-ip>`: default **10 attempts per 15 minutes**. The key is HMAC-derived and isolated from login's `ip` counter. IPv4 is exact; IPv6 is grouped by `/64`.
  - `password_reset_token` scope, key `password-reset-token:<sha256(reset-token)>`: default **3 attempts per 60 minutes per submitted token**. The scope is isolated from forgot-password, which continues to use the `password_reset` scope.
- Token keys never contain the plaintext token. The reset token is SHA-256-hashed; `securityRateLimit` then HMAC-SHA256s the scope/key with the independent `AUTH_RATE_LIMIT_HMAC_SECRET`. Stored `key_hash` values therefore reveal neither the token nor its unsalted SHA-256 hash.
- Environment configuration (all validated at startup by `securityRateLimit.validateConfig()`):
  - `AUTH_RL_IP_MAX` / `AUTH_RL_IP_WINDOW_MS` — default 10 / 900000 ms. Shared threshold with login, but reset uses the separate `password_reset_ip` scope and a normalized key.
  - `AUTH_RL_PASSWORD_RESET_MAX` / `AUTH_RL_PASSWORD_RESET_WINDOW_MS` — default 3 / 3600000 ms. Shared with forgot-password IP admission, but reset-token rows use the separate `password_reset_token` scope.
- Rejection behavior: HTTP `429` with an integer `Retry-After` header and a generic message. The admission check runs before token lookup and scrypt, so valid, expired, consumed, invalid, and account-associated tokens receive the same rate-limit response. All non-OK reset results also return the same generic `400 { error: "Invalid or expired reset token" }` rather than revealing token state.
- Storage failure behavior: if `admitComposite` throws (for example the database is unavailable), the route returns a generic `503` and does not call `resetPassword`, hash a password, or consume a token. This is fail-closed.
- Defaults are intentionally moderate: a legitimate reset with a valid token only needs one hashing attempt; policy-invalid submissions are rejected before admission and therefore do not spend the reset-attempt budget. Shared/NAT IPs, botnets with many source addresses, and SQLite's single-process deployment boundary remain operational limitations. Expired counters are removed by the hourly cleanup worker (`auth_rate_limits.expires_at` index). M3.6 originally required no migration; M3.6.1 adds migration 31 to isolate the reset scopes.

## Rate-limiter resource hardening (M3.6.1)

- **Per-scope storage cap.** `auth_rate_limits` is partitioned by scope. `AUTH_RL_MAX_ROWS_PER_SCOPE` (default 20,000) bounds each scope independently. This is a hard bound on total storage because the set of scopes is fixed. Per-scope partitioning prevents an attacker filling reset counters from exhausting login or email-change rows; a single global cap would have allowed that cross-scope availability denial.
- **Capacity behavior.** Capacity is checked and new rows are inserted inside the same `BEGIN IMMEDIATE` admission transaction. Existing active rows may still be incremented, but when a new row would exceed its scope cap the admission fails closed with a generic `503`. Active counters are never deleted to make room. Expired rows are the only rows eligible for reclamation.
- **Bounded cleanup.** `AUTH_RL_CLEANUP_BATCH_SIZE` (default 500) limits each expired-row delete. The hourly worker performs one bounded batch; an admission that needs room also performs one bounded batch for its own scope before deciding capacity. `DELETE` is ordered by expiry and id and uses the existing expiry index. SQLite may reuse freed pages, but its file high-water mark can remain until a separately authorized maintenance action.
- **Reset scopes.** M3.6.1 adds `password_reset_ip` and `password_reset_token`, isolated from login's `ip` rows and forgot-password's `password_reset` rows. Existing reset environment variables are intentionally reused: `AUTH_RL_IP_MAX`/`AUTH_RL_IP_WINDOW_MS` control the reset IPv4/prefix counter, and `AUTH_RL_PASSWORD_RESET_MAX`/`AUTH_RL_PASSWORD_RESET_WINDOW_MS` control the token counter and forgot-password IP admission. Counters are separate; only the thresholds are shared.
- **IPv4/IPv6 prefix handling.** Reset IP keys use the trusted Express `req.ip`, never a raw forwarded header. IPv4 is canonicalized and kept exact. IPv4-mapped IPv6 addresses collapse to their IPv4 bucket. Native IPv6 is grouped by `/64`; rotating addresses within one `/64` shares a counter, while different `/64` prefixes are independent. `TRUST_PROXY` remains authoritative: with the default `0`, `X-Forwarded-For` is ignored; a reverse proxy requires the exact trusted hop count.
- **NAT and shared prefixes.** A `/64` is commonly assigned to one subscriber, so grouping improves IPv6 resistance but means unrelated devices behind one NAT or IPv6 prefix share the reset IP budget. The default 10 attempts per 15 minutes may still be reached by a busy shared network; the token limit remains per token, and legitimate users can retry after the window.
- **Hashing concurrency.** `PASSWORD_RESET_HASH_MAX_CONCURRENCY` (default 2) bounds simultaneous reset scrypt operations within one process. The permit is acquired only after the cheap token preflight and before hashing, and is always released in `finally`; no database transaction is held while hashing. When all permits are busy, the reset returns a generic `503` with `Retry-After: 1`; there is no unbounded queue. This bound is process-local and therefore relies on the documented single-instance SQLite deployment. It does not cap signup or password-change hashing.
- **Fixed-window boundary.** Counters use fixed windows aligned to `window_start`; a client can make approximately two threshold-sized bursts around a boundary. This is accepted for compatibility and is not a rolling-window guarantee. The limiter still establishes a hard cap for each fixed window.
- **HMAC rotation.** Generate `AUTH_RATE_LIMIT_HMAC_SECRET` as 64 hexadecimal characters from 32 cryptographically random bytes, independently of JWT and encryption keys. Production startup rejects missing or malformed values and never falls back to `JWT_SECRET` or the test key. A syntactically valid but predictable value is still a deployment defect; the application cannot measure entropy. Rotating the secret changes every stored key hash, so existing counters become invisible and their limits effectively reset. Perform rotation during a controlled low-risk window, restart the single application process, and accept that old counters are orphaned; do not run multiple processes with different secrets. A safe future enhancement would be versioned HMAC keys with a grace period.
- **Single-process limit.** SQLite-backed admission, capacity checks, and the in-process hashing permit assume exactly one backend process/container. `INSTANCE_COUNT`/`WEB_CONCURRENCY` must be 1. A horizontally scaled deployment needs a shared limiter, shared capacity enforcement, and a distributed hashing concurrency mechanism.

## M3.6.2 remediation (independent audit follow-up)

- **Legacy rate-limit APIs no longer bypass capacity.** `securityRateLimit.increment()` and `incrementComposite()` previously inserted rows directly, bypassing `ensureScopeCapacity()`. They now delegate to the same `admit()`/`admitComposite()` single-transaction admission path used by production auth routes. A new row is rejected with `reason: "capacity"` when its scope is at `AUTH_RL_MAX_ROWS_PER_SCOPE`; an existing active counter may still be incremented at capacity. `incrementComposite()` is all-or-nothing: if any requested scope cannot be admitted, no counter is written. Expired rows remain the only reclaimable rows; active counters are never evicted. Rollback, scope isolation, HMAC key derivation, fixed windows, and production middleware behavior are unchanged. There were no in-repository callers of these legacy exports; they are retained as safe compatibility wrappers.
- **`MAX_CONCURRENT_SESSIONS` is strictly validated.** The default remains 5 when the variable is unset. A defined value must be a decimal integer (no signs, whitespace, fractions, exponent notation, or empty string) from 1 through 100 inclusive. Malformed, unsafe, zero, negative, or out-of-range values now fail startup validation via `authSessions.validateConfig()` (called from `startServer()`) and also fail closed in `enforceConcurrentLimit()` if configuration changes at runtime. The limit is never converted to `NaN` or silently disabled. The existing oldest-session revocation policy is unchanged.
- **Regression coverage.** `backend/test/m362-remediation.test.js` deterministically covers: new-row capacity rejection and active-row increment at capacity through `increment()`; concurrent legacy increments; atomic `incrementComposite()` at capacity; transaction rollback with no partial rows; expired-only reclamation; scope isolation; HMAC-derived keys; strict parser cases; default and configured session limits; fail-closed malformed session configuration; and startup validation in a subprocess.
- **Unchanged limitations.** This does not change the documented M3.6.1 fixed-window burst behavior, NAT/shared-prefix sharing, single-process SQLite boundary, HMAC rotation behavior, or the absence of a production email adapter. It does not add a distributed limiter or cross-process session coordination. No schema migration is required.

## M3.7 account security and privacy hardening

M3.7 closes the remaining M3.6.2 audit findings in one coherent pass. It does not change authentication strength, CSRF, MFA, RBAC, rate limits, session policy, SSRF controls, or upload protections, and it keeps SQLite as the only datastore.

### Enumeration resistance (signup and email change)

- Production signup returns the same generic `200 { ok: true, message: "If the address is eligible, check your email to continue." }` for a new address and for an existing address. Neither response sets a cookie or creates an application session. Account creation, the verification token, the outbox row, and the security event still commit atomically for eligible addresses.
- The duplicate path performs the same password-hashing work as the creation attempt and applies the same bounded enumeration delay. A duplicate login-like attempt no longer receives `400 "Unable to create account"` in production. Duplicate attempts create no user, session, token, outbox row, or security event.
- The immediate-session signup response is retained only for isolated test deployments (explicit `M3_TEST_SECURITY_BYPASS=true`, or a non-production `DEPLOYMENT_ENV=test` used by the repository test harness). Production and staging never auto-login before verification.
- Email-change requests for an address that is already owned, or already pending on another account, now return the same `200 { ok: true }` as an accepted request. The existing-password check still runs first so the response cannot be used without knowing the password. Duplicate requests create no pending email, notice, verification email, or ownership change.
- Residual limitation: database/outbox work for an accepted change is larger than for a rejected one and the 50 ms delay does not make timing constant. This is mitigation, not a proof of indistinguishability.

### Token lifecycle and browser history

- Verification and reset links now place the credential in the URL fragment:
  - `/verify-email#token=<token>&purpose=<signup|email_change>`
  - `/reset-password#token=<token>`
- Fragments are never transmitted in HTTP requests, so the token cannot appear in reverse-proxy access logs, CDN logs, or a third-party `Referer`. `VerifyEmail.jsx` and `ResetPassword.jsx` read the fragment via `URLSearchParams`, then call `history.replaceState` to remove it from the current history entry before submitting the token to the API.
- Server-side token storage is unchanged: only a SHA-256 hash is stored, tokens are single-use, and expiry is unchanged (signup 24h, email change 1h, reset 45m).

### Atomic account workflows and outbox delivery

- `emailVerification.issueVerificationToken`, `sendVerificationEmail`, and `consumeVerificationToken` accept an `inTransaction` option so callers can compose them into one `BEGIN IMMEDIATE` transaction instead of opening a nested transaction (which would self-deadlock on the per-database transaction queue).
- Signup commits the user row, then attempts verification-token issuance and outbox insertion in the same transaction. If the required outbox row cannot be written, the token issued for that attempt is removed and the account remains recoverable through resend-verification. The `email_verification_sent` event is recorded only after successful outbox insertion. Delivery itself remains at-least-once and no network call occurs inside the transaction.
- `POST /api/auth/verify-email` commits token consumption, the `users` transition, session revocation for an email change, and the `email_verified` event together. A conflict or write failure rolls the token back to unused.
- Email change commits the pending-email claim, old-address notice, new-address verification token/outbox row, and event together. Reset-token issuance, outbox enqueue, and the reset-request event also share one transaction.
- A partial unique index on `users(pending_email COLLATE NOCASE)` is the cross-request backstop: two concurrent requests for the same target cannot both claim it, even if they race past the read-side checks. The loser receives the same generic `200` and writes nothing. Migration 32 also reasserts the case-insensitive unique index on `users.email`.

### IP privacy

- `ipPrivacy.hashIp` replaces the previous unkeyed truncated SHA-256 of client IPs. It computes HMAC-SHA256 over `farmer-store-security-ip:v1:<ip>` using `AUTH_RATE_LIMIT_HMAC_SECRET` with a distinct domain prefix, and stores a 16-hex-character digest. An unkeyed IPv4 digest is enumerable over 2^32 addresses; a keyed digest is not.
- `authRoutes.js`, `authSessions.js`, password-reset request hashes, and security events all use the shared helper. If no key is configured and the explicit test bypass is off, `hashIp` returns `null` rather than silently falling back to an unkeyed digest.
- Rate-limit key derivation is unchanged and continues to use the independent `AUTH_RATE_LIMIT_HMAC_SECRET`. The IP privacy helper reuses that secret only with a purpose-specific prefix.

### Outbox PII minimization

- `email_outbox` stores the recipient only as `recipient_ciphertext` (AES-256-GCM under `EMAIL_OUTBOX_ENCRYPTION_KEY`). New rows write `to_email = NULL`.
- After a confirmed delivery, the worker clears `payload_ciphertext`, `recipient_ciphertext`, and `to_email`. Subjects are retained for operational reporting because they contain no personal data.
- Legacy rows that still carry a plaintext `to_email` remain processable; the worker reads and sends them, then clears the address. Migration 32 upgrades legacy recipients to ciphertext when an outbox key is available.
- Dead-lettered rows keep only encrypted recipient/payload ciphertext and a bounded error string.

### Maintenance fixes from the M3.6.2 audit (G1�G4)

- **G1 deterministic rate-limit test.** The M3.6 reset-window test no longer sleeps across a wall-clock boundary. It pins admission to a fixed instant inside one window and then advances exactly one window, so results cannot depend on scheduler timing.
- **G2 startup diagnostics.** `index.js` logs the real startup/config error (message and stack) instead of a generic "database initialization could not be completed" message. Configuration errors are still printed before exit.
- **G3 rollback-safe capacity reclamation.** `ensureScopeCapacity` returns the current occupancy and performs expired-row deletion inside the caller's admission transaction. A later admission failure rolls the cleanup back, so a failed write can never permanently discard rate-limit state.
- **G4 meaningful capacity result.** A capacity rejection now reports the scope's current row count and cap in the decision (`count`, `max`) instead of `count: 0`, which improves diagnostics without changing the `503` fail-closed behavior.

### Migration 32

- Rebuilds `email_outbox` with nullable `to_email` and a new `recipient_ciphertext`, preserving rows and re-creating the status/created/lease indexes.
- Adds `idx_users_pending_email_nocase`, a partial unique index on `pending_email` where it is not null. Before creating it, any pre-existing duplicate pending claims are resolved deterministically in favor of the lowest user id; the migration does not delete users or change committed emails.
- Reasserts `idx_users_email_nocase`.
- Existing databases upgrade in place and the migration is repeatable. Target databases were disposable copies; the protected `backend/db.sqlite` and demo database were not opened for writes.

### Tests added

- `backend/test/m37-account-hardening.test.js` runs with `DEPLOYMENT_ENV=production` and `M3_TEST_SECURITY_BYPASS=false` and covers: generic production signup for new and duplicate addresses with no cookie; no duplicate user/outbox rows; fragment links for verification and reset; encrypted outbox recipient and no plaintext `to_email`; two concurrent email-change requests admitting exactly one pending owner and exactly one accepted workflow; migration 32 schema and pending-email uniqueness; keyed IP HMAC and fail-closed absent key; and startup logging of a real configuration error.
- Existing F-04, M3.1, M3.6, M3.6.1 and M3.6.2 tests were updated for the generic email-change response, migration 32, and the meaningful capacity count. The M3.6 fixed-window test was made deterministic.

### Remaining limitations

- Production can select `resend` or `none`; `none` does not deliver. Real Resend delivery has not been independently verified. M3.7 changes the at-rest representation of queued mail; delivery remains at-least-once.
- The outbox remains at-least-once. A provider timeout can still produce a duplicate email on retry; recipient and body ciphertext are cleared only after acknowledged delivery.
- Timing between accepted and rejected account operations is reduced but not constant.
- The SQLite-backed limiter, sessions, and outbox still assume one application process against one database file. `INSTANCE_COUNT`/`WEB_CONCURRENCY` must remain 1.
- Fragment stripping depends on the SPA loading successfully; the token is still exposed to the browser's own history until the page runs. It is never exposed to the server or network logs.
- M3.7 does not add distributed rate limiting, cross-process session coordination, or a real email provider.

## Key management and rotation

### Required secrets

- `AUTH_RATE_LIMIT_HMAC_SECRET`: production requires 32 bytes encoded as 64 hexadecimal characters. It is validated at startup and used for rate-limit key derivation and `ipPrivacy.hashIp` (with the domain prefix `farmer-store-security-ip:v1:`).
- `EMAIL_OUTBOX_ENCRYPTION_KEY`: production requires 32 bytes encoded as 64 hexadecimal characters. It is validated at startup and used for AES-256-GCM recipient and payload encryption.
- `MFA_ENCRYPTION_KEY` and `OAUTH_FLOW_ENCRYPTION_KEY`: production requires independent 32-byte hexadecimal keys.
- No production fallback to `JWT_SECRET`, placeholders, or hardcoded development values exists. Missing or malformed required keys fail startup and fail closed at runtime.

### AES-256-GCM and legacy compatibility

- New outbox rows store recipient and payload as AES-256-GCM ciphertext; the authentication tag is verified during decryption, so tampered ciphertext is rejected.
- New rows write `to_email = NULL` and store the recipient in `recipient_ciphertext`.
- Legacy rows that still carry plaintext `to_email` remain processable; the worker sends them and then clears the address.
- Migration 32 upgrades legacy recipients to ciphertext when an outbox key is available.

### HMAC rotation procedure

1. Generate a new secret from 32 cryptographically random bytes and encode it as 64 hexadecimal characters.
2. Update the deployment secret store and restart the single application process during a controlled low-risk window.
3. Existing rate-limit and IP-privacy digests were computed with the old secret and become uncorrelatable after rotation. Their counters are effectively orphaned and limits reset.
4. No database migration is required. Do not run multiple processes with different secrets.
5. The old secret does not need to be retained for decryption because HMAC values are not reversible; retaining it only preserves historical correlation, which is usually undesirable.

### Outbox encryption-key rotation procedure

1. Drain or complete queued outbox rows before rotation when possible, because ciphertext written under the old key cannot be decrypted by the new key.
2. Generate a new 32-byte key, update the deployment secret store, and restart the single application process.
3. Rows already encrypted under the old key remain encrypted under that key. The current implementation does not provide multi-key decryption or automatic re-encryption, so old queued or dead-lettered rows require the old key to be processed or inspected.
4. New rows use the new key immediately after restart.
5. Retain the old key securely during any transition period if undelivered or dead-lettered rows may need inspection. If the old key is lost, those rows cannot be decrypted or delivered; their plaintext is not recoverable from the stored ciphertext.
6. Legacy plaintext `to_email` rows are unaffected by key rotation.

### Operational notes

- Perform rotations during low traffic and verify startup configuration validation succeeds.
- Do not log, print, commit, or expose any secret value.
- This final pass intentionally does not implement versioned or multi-key support; rotation remains an operational procedure.

## Recovery-code regeneration

On Account security, an authenticated user with MFA enabled can generate a new
set using an unused authenticator code or recovery code. The previous set becomes
invalid immediately. Save the new codes offline when shown. They cannot be
retrieved. If delivery is lost, verify again with the authenticator or a code
from the new set. An already used TOTP time step cannot be reused.

If both the authenticator and recovery codes are lost, use the reviewed account
recovery process. For administrator recovery, follow the verified-backup and
review guidance in `docs/FIRST_ADMIN_BOOTSTRAP.md`. Do not edit MFA fields by
hand. No self-service bypass is provided.

## Google identity freshness

Google does not support requesting Google Account reauthentication. Enable
Session age claims in the verified Google Auth Platform project to receive
`auth_time`. The application requires a recently signed-in Google identity,
bound to the current account and session. If Google reuses an older session,
sign in to Google again and immediately retry. Missing or stale claims are
rejected. See Google's Security bundle documentation for configuration.
