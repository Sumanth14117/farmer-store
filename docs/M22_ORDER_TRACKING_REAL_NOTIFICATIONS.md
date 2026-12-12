# M22 — Order tracking and real notifications

M22 completes the notification path that M17 only prepared. It adds a durable push
delivery queue, a real Web Push sender behind VAPID configuration, an administrator
order oversight screen, and clearer customer and farmer tracking. It does not
replace the M11 order lifecycle, the M17 subscription storage, the M20 audit stream
or the existing in-app and email notification records.

## Scope and reused systems

| Area | Reused | Added by M22 |
| --- | --- | --- |
| Order lifecycle | M11 `order_status_events`, `order_fulfillments`, cancellation and refund records | `fulfillment_id` in the customer event payload, per-fulfillment history |
| Customer tracking | `GET /api/order-tracking/orders/:id` | Explanations, per-farmer progress, per-fulfillment history |
| Farmer fulfillment | `/api/farmer/orders` transitions | Timestamped `statusEvents` for the farmer's own fulfillment |
| In-app notifications | `user_notifications`, `user_notification_preferences` | Order navigation link and unread summary |
| Email | `email_outbox` | Unchanged |
| Push subscriptions | `push_subscriptions` (M17) | Real delivery, revocation handling |
| Audit | `admin_activity_events` (M20) | `notification.job_retried` |
| Admin oversight | Cancellation, refund, platform-fulfillment queues | Order search, order detail, delivery status, safe retry |

## Order tracking data sources

Everything in the customer timeline comes from server rows:

- `order_status_events` — authoritative lifecycle events, one idempotency key each.
- `order_fulfillments` — per-farmer status, accepted/dispatched/delivered timestamps.
- `order_delivery_quotes`, `order_fulfillment_eta` — published approximate windows.
- `order_cancellation_requests`, `order_cancellation_events`.
- `order_refund_requests`, `order_refund_request_events`.

The API derives ownership from the authenticated session (`orders.user_id`). A
customer cannot request another customer's order; the endpoint returns 404, not 403,
so it does not confirm that the order exists. Legacy orders without events still
render: the timeline shows the available rows and an empty state instead of an
invented event. No courier, tracking number, live location or delivery promise is
produced because the system holds no such data.

Farmer-visible history uses the same event rows filtered by `fulfillment_id`, and
only order-relevant detail keys (`note`, `reason`, delivery window fields) are
returned. Internal audit metadata and other customers' fulfilments are excluded.

## Fulfillment permissions and transitions

`FULFILLMENT_TRANSITIONS` in `backend/orderTrackingService.js` is the single server
transition table:

```
confirmed → processing → packed → dispatched → in_transit → out_for_delivery → delivered
```

- `confirmed → cancelled` only through an approved cancellation request.
- `confirmed → rejected` only through the farmer rejection action, and only before
  acceptance.
- `cancelled`, `rejected` and `delivered` are terminal.

Every transition is a compare-and-set `UPDATE ... WHERE id=? AND status=<from>`.
Two concurrent requests cannot both change the status. The status endpoint uses an
idempotency event key, so a repeated request replays the stored result instead of
creating a second history entry. A farmer can act only on a fulfillment where
`farmer_user_id` equals the authenticated farmer id. Farmers cannot change payment,
refund, cancellation or platform-level order state directly.

## Notification event flow

1. A lifecycle function calls `recordOrderEvent` inside the existing database
   transaction.
2. The event row is inserted with a unique `event_key`.
3. For each active, in-app-enabled recipient the row in `user_notifications` is
   inserted (unique `user_id + event_key`).
4. If VAPID is valid, the worker is available and the recipient has one or more push
   subscriptions, one `notification_delivery_jobs` row per device is inserted — still
   inside the same transaction. A rollback removes both the in-app row and the jobs.
   The destination (`link_path`) is derived from the server-side role: customer
   `/orders/<id>`, farmer `/farmer/orders`, administrator `/admin/orders`. A client
   cannot choose the audience or the destination.
5. The push worker later claims a job, sends it outside any transaction, and records
   the real outcome.

Recipients are chosen by the authoritative lifecycle function (order customer,
owning farmer, administrators). A request body cannot set a recipient. There is no
endpoint that sends an arbitrary notification.

## Outbox and worker architecture

`backend/notificationQueue.js` implements the queue:

- Table `notification_delivery_jobs` (migration 41), unique
  `(subscription_id, event_key)`.
- The job stores the user, order, subscription id, event key/type, audience, title,
  short body and the role-derived link. It does **not** store the endpoint, `p256dh`
  or `auth`; those remain in `push_subscriptions` and are read at send time.
- A claim is atomic: `SELECT ... LIMIT 1` then a compare-and-set `UPDATE` that sets
  `status='processing'`, increments `attempts`, records `last_attempt_at` and takes
  a lease (`processing_worker`, `processing_lease_until`). The transaction commits
  before the network call.
- A crashed worker leaves an expired lease. The next tick reclaims the job, so no
  job is stranded in `processing`.
- `expires_at` bounds the useful life of a job (`PUSH_NOTIFICATION_JOB_TTL_HOURS`,
  default 7 days). The TTL and the attempt limit are enforced in both the selection
  query and the compare-and-set update, so an expired job or a job at
  `max_attempts` is never claimed, even when its lease also expired.
- `expireOverdueJobs` moves `pending`, `retrying` **and** `processing` rows past
  `expires_at` to `expired` and clears the lease. A crashed worker whose lease
  outlived the TTL cannot keep a row claimable.
- The worker claims at most `PUSH_NOTIFICATION_WORKER_CONCURRENCY` jobs (default 4)
  per batch and sends them in parallel. Claims stay sequential and atomic; no
  transaction is open across a network call. A slow endpoint occupies one slot, not
  the whole worker.
- Claim order is fair between users: the user whose latest delivery attempt is
  oldest is served first. A large backlog for one account cannot starve other
  accounts. Within a user, the oldest due job goes first.
- Queue decisions run in a serialized SQLite transaction. Nested queue helpers
  share the current caller's transaction through async-local ownership and a
  savepoint; an enqueue started by another caller waits until that transaction
  ends, so its job cannot be lost in someone else's rollback. This relies on the
  documented single-process SQLite deployment model.

## Push endpoint security (M22-01)

A push endpoint is an outbound HTTP request target, so it is treated as an SSRF
sink. Registration and delivery both apply the same rules in
`backend/pushEndpoint.js`:

1. Only HTTPS is accepted.
2. A non-default explicit port is rejected with `PUSH_ENDPOINT_PORT`. An explicitly
   written default port, `https://host:443/path`, is accepted because the URL
   parser removes `:443` during normalisation; the endpoint is stored as
   `https://host/path`.
3. URL credentials, fragments, control characters and malformed URLs are rejected.
4. IP literals are rejected in every form the WHATWG URL parser normalises
   (dotted, shortened, decimal and hexadecimal IPv4; bracketed IPv6).
5. `localhost`, `*.localhost`, `*.local`, `*.internal`, `*.home.arpa` and the
   reserved `*.test`, `*.invalid` and `*.example` names are rejected.
6. The hostname must match a maintained provider allow-list. A subdomain is accepted
   only at a label boundary of the listed suffix:

| Provider | Accepted hosts |
| --- | --- |
| Chrome, Chromium Edge, Brave, Opera | `fcm.googleapis.com` |
| Firefox | `push.services.mozilla.com`, `updates.push.services.mozilla.com` |
| Windows (WNS) | `*.notify.windows.com` |
| Safari | `push.apple.com`, `web.push.apple.com` |

7. The hostname is resolved and **every** answer must be a public unicast address.
   Private, loopback, link-local, carrier-grade NAT, multicast, reserved, benchmark,
   documentation, NAT64, 6to4 and IPv4-mapped private ranges are rejected. A mixed
   public/private answer set is rejected as a whole.
8. Registration validates DNS. Delivery validates the stored endpoint again and the
   guarded HTTPS agent repeats the DNS check at connect time. Node connects to the
   exact address returned by that guarded lookup, so a hostname that changes its
   answer between validation and connection (DNS rebinding) is rejected.
9. `web-push` receives an `https.Agent` whose `createConnection` refuses a host that
   is not on the allow-list and whose `lookup` returns only validated public
   addresses. A stored endpoint cannot silently bypass validation.

A job whose stored endpoint fails revalidation becomes `failed` with
`endpoint_rejected`, and that subscription row is removed for its owner only.

A deterministic connect-time rejection from the guarded connection (for example
`PUSH_ENDPOINT_HOST_NOT_ALLOWED` or `PUSH_ENDPOINT_PRIVATE_ADDRESS`) is handled the
same way: the job stays `failed` with `endpoint_rejected`, and only the owning
user's device row is removed. Other devices of that user and other users' devices
are untouched. A DNS resolution failure at connect time (`PUSH_ENDPOINT_DNS`) is
treated as transient: the job retries with `endpoint_unresolved` and the device is
kept. Revocation is idempotent and scoped to the job's owner, so a repeated
rejection changes nothing and a wrong owner removes nothing. A retry cannot revive
a revoked device: the job no longer has a live subscription, so the retry is
refused and the job keeps its terminal state.

## Bounded resources and fairness (M22-02, M22-03)

| Bound | Setting | Default | Range |
| --- | --- | --- | --- |
| Active devices per user | `PUSH_MAX_SUBSCRIPTIONS_PER_USER` | 10 | 1-50 |
| Outstanding jobs per user | `PUSH_MAX_OUTSTANDING_JOBS_PER_USER` | 100 | 1-1000 |
| Global queue backlog | `PUSH_NOTIFICATION_MAX_QUEUE_SIZE` | 5000 | 10-100000 |
| Attempts per job | `PUSH_NOTIFICATION_MAX_ATTEMPTS` | 6 | 1-50 |
| Job TTL | `PUSH_NOTIFICATION_JOB_TTL_HOURS` | 168 | 1-720 |
| Inactive device age | `PUSH_SUBSCRIPTION_INACTIVE_DAYS` | 30 | 0-365 |
| Parallel sends | `PUSH_NOTIFICATION_WORKER_CONCURRENCY` | 4 | 1-20 |

- Subscription registration runs in one transaction: insert or update the endpoint,
  remove devices unseen for longer than the inactive threshold for that user, then
  enforce the cap. Concurrent requests cannot exceed the cap. The deterministic
  eviction policy keeps the most recently seen device and breaks ties by the newest
  row. Rows of other users are never touched.
- Fan-out is one job per active device, bounded by the subscription cap. Capacity
  and subscription snapshots are read inside the serialized queue decision.
- Per-user outstanding quota (M22.2): `pending`, `retrying` **and** `processing`
  rows count. At most `PUSH_MAX_OUTSTANDING_JOBS_PER_USER − processing` jobs are
  inserted for one event, so a fan-out larger than the quota can never exceed it. A
  quota below `PUSH_MAX_SUBSCRIPTIONS_PER_USER` is valid. Fan-out is limited to
  the newest devices; partial fan-out returns `reason: "partial_capacity"`, the
  exact `queued` and `skipped` counts, and `partial: true`. A complete fan-out
  returns `reason: "queued"`. When the quota has no insertable slot the result is
  `{ queued: 0, reason: "queue_quota_exhausted" }`.
- Event idempotency (M22.3): the duplicate check runs before any quota or backlog
  eviction, and inside the same transaction as the eviction and insert. A replayed
  event key is a true no-op: it expires nothing, changes no processing lease,
  attempt or expiry, consumes no quota and adds no row. A terminal key (`delivered`,
  `failed`, `expired`) is not replayed as a new delivery. Concurrent enqueues of one
  key serialise, so only the inserting transaction can evict; the loser observes the
  committed row first.
- Every insert re-checks the per-user quota and the global backlog inside the same
  SQL statement. Two distinct concurrent events are serialized and each reports
  its actual persisted fan-out; a duplicate key remains a no-op.
- Per-user quota: the newest notification wins. The oldest `pending`/`retrying` work
  is expired with `error_class='queue_quota'` to make room. In-flight `processing`
  rows are never taken from a worker.
- Global backlog (M22.4): before global eviction, the transaction calculates the
  actual insertable count, the active backlog, and the eligible `pending` /
  `retrying` candidates. `processing` rows and their leases are never evicted. If
  there are not enough eligible rows to make capacity, no global rows are expired
  and nothing is inserted. If preflight succeeds, only the oldest eligible rows
  needed for insertion are expired with `error_class='queue_backlog'`.
- Overflow is never silent: the in-app notification remains, the expired job keeps an
  explicit error class, the enqueue result reports `skipped`, and the administrator
  delivery view shows the expired work.
- Unsubscribe identity: `DELETE /api/notifications/push/subscribe` applies the same
  canonical URL form as registration, so host casing, an explicit default port and
  path normalisation identify the same stored row. Removal validates the endpoint
  structurally only (no DNS), is scoped to the authenticated user, and rejects a
  malformed endpoint with HTTP 400 without removing anything.
- Invalid configuration values fail startup. A malformed value seen at runtime falls
  back to the documented default for that request.
- M22.1 needs **no new migration**. `push_subscriptions.last_seen_at` supports the
  inactivity cleanup, and `notification_delivery_jobs` already stores `link_path`,
  `attempts`, `max_attempts` and `expires_at`. Migration 41 is unchanged.
- M22.2 also needs **no new migration**. The quota invariant, owner-scoped
  revocation, canonical unsubscribe identity and truthful VAPID readiness use the
  existing queue columns, subscription rows and unique keys.
- M22.3 needs **no new migration**. The duplicate no-op, the backlog no-eviction
  rule and the public readiness fix use the existing queue columns, unique keys and
  in-memory transport/worker state.

## Notification destinations (M22-06)

The backend derives the audience from `users.role` and stores `link_path` with the
job. Both `frontend/public/pushTargets.js` and the server accept only the approved
paths: customer `/orders/<id>` or `/notifications`, farmer `/farmer/orders`,
administrator `/admin/orders`. The service worker validates the payload again before
showing it and before a click navigates. External URLs, protocol-relative URLs,
credentials, fragments, query strings, dot segments and malformed values fall back
to the safe page for that audience. `frontend/src/App.jsx` keeps the matching route
guard, so a farmer path never renders an administrator screen.

`backend/pushTransport.js` wraps `web-push` (4.x, maintained, Node 22 compatible).
VAPID keys are read from `PUSH_VAPID_PUBLIC_KEY`, `PUSH_VAPID_PRIVATE_KEY` and
`PUSH_VAPID_SUBJECT`. The private key never leaves the server process, is never
stored and is never returned by an API. Tests use an injected transport and never
contact a push service.

The worker starts with the server (`PUSH_NOTIFICATION_WORKER_ENABLED`, default
true) and stops during graceful shutdown. `startServer` refuses to run more than one
application instance because the SQLite rate limits and instance lease already
require a single process.

## Retry, backoff and idempotency

| Outcome | Classification | Result |
| --- | --- | --- |
| HTTP 404/410 | `subscription_gone` (permanent) | `failed`; the device row is deleted; other pending jobs for that device fail |
| HTTP 401/403 | `vapid_rejected` (permanent) | `failed` |
| HTTP 400/413 | `payload_rejected` (permanent) | `failed` |
| Other HTTP 4xx (not 408/425/429) | `request_rejected` (permanent) | `failed` |
| HTTP 429 | `throttled` | `retrying` |
| HTTP 5xx | `provider_error` | `retrying` |
| Timeout | `timeout` | `retrying` |
| DNS failure at connect time | `endpoint_unresolved` | `retrying`; device kept |
| Deterministic endpoint rejection at connect time | `endpoint_rejected` (permanent) | `failed`; owning user's device row removed |
| Network error | `network_error` | `retrying` |

Backoff is `min(3600, 30 × 2^(attempt−1))` seconds. When `attempts` reaches
`max_attempts` (default 6, `PUSH_NOTIFICATION_MAX_ATTEMPTS`) the job becomes
`failed`. If the next attempt would fall after `expires_at`, the job becomes
`expired`. A permanent failure is never retried automatically.

Duplicate protection comes from three unique keys: `order_status_events.event_key`,
`user_notifications(user_id, event_key)` and
`notification_delivery_jobs(subscription_id, event_key)`. A retried HTTP request, a
replayed event, a duplicate status update or a worker restart cannot create a second
push for the same event and device.

### Administrator retry policy (M22-04)

- Only a `failed` or `expired` job with a live subscription can be retried.
- A job whose original `expires_at` has passed is **not** retryable. The endpoint
  returns HTTP 409 with `code: "NOTIFICATION_EXPIRED"`, the job keeps its terminal
  state, and the rejected operation is audited as
  `notification.job_retry_rejected`.
- An eligible retry resets `attempts` to 0, clears the last error and requeues the
  job. `max_attempts` and the original expiry are not changed, so the retry cannot
  extend the delivery window.
- The administrator interface states that a retry resets the attempt counter and
  requeues the job. It does not promise delivery; the push service can still reject
  or delay the message.

## Delivery states

`pending`, `processing`, `delivered`, `retrying`, `failed`, `expired`.

`delivered` means the push service accepted the message. It does not mean a human
saw it: the device may be offline or the notification may be suppressed by the
operating system. The administrator screen states this. A queued job is never shown
as delivered.

## VAPID environment configuration

```dotenv
PUSH_VAPID_PUBLIC_KEY=<base64url public key>
PUSH_VAPID_PRIVATE_KEY=<base64url private key>
PUSH_VAPID_SUBJECT=mailto:operations@example.com
```

Generate a key pair once, for example with `npx web-push generate-vapid-keys`.
Keep the private key in the deployment secret store. The public key is served by
`GET /api/notifications/push/config` so a browser can subscribe.

Operational settings:

```dotenv
PUSH_NOTIFICATION_WORKER_ENABLED=true
PUSH_NOTIFICATION_WORKER_INTERVAL_MS=5000
PUSH_NOTIFICATION_WORKER_BATCH_SIZE=20
PUSH_NOTIFICATION_WORKER_CONCURRENCY=4
PUSH_NOTIFICATION_MAX_ATTEMPTS=6
PUSH_NOTIFICATION_JOB_TTL_HOURS=168
PUSH_NOTIFICATION_LEASE_MS=60000
PUSH_NOTIFICATION_TIMEOUT_MS=10000
PUSH_MAX_SUBSCRIPTIONS_PER_USER=10
PUSH_MAX_OUTSTANDING_JOBS_PER_USER=100
PUSH_NOTIFICATION_MAX_QUEUE_SIZE=5000
PUSH_SUBSCRIPTION_INACTIVE_DAYS=30
```

`PUSH_NOTIFICATION_LEASE_MS` must be at least `PUSH_NOTIFICATION_TIMEOUT_MS`;
startup fails otherwise. Every policy value above has a hard range; an out-of-range
or non-numeric value blocks startup with the setting name in the message.

## VAPID validation (M22-07)

`readVapidConfig` validates the key material and reports one of three states:

| State | Meaning | Push behaviour |
| --- | --- | --- |
| `absent` | No VAPID variables are set | Push disabled; in-app notifications and email still work; no job is written |
| `invalid` | Partial, malformed or unsupported values | Push disabled with a safe reason (`invalid_public_key`, `invalid_private_key`, `invalid_subject`, `incomplete_configuration`); no job is written |
| `ready` | Public key is an uncompressed P-256 point, private key is 32 bytes, the two keys are a matching P-256 pair, and the subject is `mailto:` or `https:` | Push can be queued when the transport also accepted the keys |

The public key must decode to 65 bytes starting with `0x04`; the private key must
decode to 32 bytes. A padded base64url value is accepted and normalised to the
unpadded form; the normalised strings are exactly the strings passed to
`web-push.setVapidDetails`. One signature round trip proves that the public and
private keys are a matching pair, and a mismatch is rejected as
`invalid_key_pair`. Structural validation therefore cannot disagree with the
transport. Key material is never placed in a log line, an API response, a job row
or an error message. `web-push.setVapidDetails` runs inside a guard: if the library
rejects the configuration, the transport reports `invalid_vapid_configuration`
instead of throwing at startup.

The worker starts even when push is not ready, so old jobs reach a truthful
terminal state. Enqueue requires all of these conditions: valid VAPID, a transport
that accepted the keys, an enabled worker and a worker that started successfully;
unknown worker readiness blocks enqueue instead of buffering jobs implicitly.
A worker start failure is recorded as `worker_start_failed`. Readiness is never
claimed from the environment alone: `pushStatus` exposes `transportStatus`
(`unknown`, `ready`, `unavailable`), `deliveryReason`, the worker state and
`deliveryOperational`, which is true only for a ready transport, an enabled worker
and a started worker. A worker attached to an unconfigured transport reports
`workerAvailable: false`, `GET /api/notifications/push/config` returns
`enabled: false` with `status: "unavailable"`, and no new job is written. The API
and all non-push features keep working. `pushConfigured` describes transport
configuration only; it is not a delivery-readiness signal.

M22.3 makes the public endpoint operational, not merely configured. `enabled` is
`deliveryOperational`, and `status` is `ready` only for the same operational state;
a valid transport with a disabled or failed worker reports `enabled: false`,
`status: "unavailable"` and a reason code (`worker_disabled`, `worker_start_failed`)
without exposing key material or internal errors. The public VAPID key is still
served once the transport accepted the keys, so a browser can subscribe for later
delivery, but the response never advertises delivery that cannot happen. The admin
view reads the same status object, so `enabled`, `status`, `workerAvailable` and
`deliveryOperational` agree between the two surfaces. The administrator retry
endpoint also requires `deliveryOperational: true`; otherwise it returns HTTP 409
with a generic `PUSH_DELIVERY_UNAVAILABLE` code and a safe reason. The admin screen
does not offer retry until readiness is confirmed. Authorization, MFA, expiry,
ownership checks and retry audit events remain in force.

## Local development

1. `cd backend && npm install` (installs `web-push`).
2. Optional: generate VAPID keys and add them to `backend/.env`.
3. `cd backend && npm run dev` — the worker starts with the API.
4. `cd frontend && npm run dev`, open `http://localhost:5173`, sign in, open
   **Notifications**, and enable push. Service workers require `localhost` or HTTPS.
5. Without VAPID keys the application runs normally. The Notifications page reports
   that push is not configured, in-app notifications still work, and no job is
   created.

## Production operational requirements

- HTTPS origin, with the service worker served from the same origin.
- VAPID keys in the secret store, never in the repository or an image layer.
- One application process (`INSTANCE_COUNT`/`WEB_CONCURRENCY` = 1). The queue is
  SQLite-backed.
- A persistent volume for `DB_FILE`; jobs survive a restart.
- Read the failed queue with `GET /api/admin/order-oversight/notifications?status=failed`.
- Monitor `summary.failed` and `summary.expired`. A subscription-gone burst usually
  means the browser pruned old installations, not a server fault.

## Failure recovery

- Worker crash or restart: the lease expires and the job is reclaimed.
- Database restart: pending/retrying jobs remain and are processed by the next tick.
- Invalid or revoked subscription: marked permanent, the owning user's device row is
  removed (also after a deterministic connect-time rejection), history kept.
- Configuration removed while jobs exist: the worker marks them `expired` with
  `not_configured` instead of leaving them pending or claiming delivery.
- Administrator retry: only a `failed` or `expired` job with a live subscription and
  an unexpired TTL can be retried; it is reset to `pending` with `attempts=0` and
  audited. An expired job is refused with HTTP 409 and the refusal is audited.

## Security considerations

- Customer ownership comes only from the session; `GET /api/order-tracking/orders/:id`
  is scoped by `orders.user_id`.
- Farmer isolation is enforced by `farmer_user_id` predicates on every write.
- Admin routes require the admin role at the router and the existing MFA gate at the
  mount point in `backend/index.js`.
- No endpoint accepts a recipient, a push endpoint, a destination or a VAPID key from
  a client.
- Push endpoints are restricted to known browser push services over HTTPS with no
  non-default port (an explicit `:443` is normalised away). The hostname is
  resolved, every answer must be public, and the connection repeats the check with a
  guarded lookup and agent, so DNS rebinding and a stored-endpoint change cannot
  reach an internal address.
- Notification destinations are role-derived and restricted to approved same-origin
  paths in both the server and the service worker.
- Subscription endpoints and keys are never returned; the admin views expose only
  job status, attempt counts and a bounded error string.
- Job payloads hold no credentials, no endpoint and no customer address. Push bodies
  contain an order id and a short status sentence only.
- `web-push` payloads are encrypted per subscription by the library.
- Notification failure never changes payment, inventory or refund state; the tests
  assert this.

## Tests and results

Commands (Windows + Git Bash):

```
cd backend && NODE_ENV=test DEPLOYMENT_ENV=test M3_TEST_SECURITY_BYPASS=true npm test
cd backend && npm run lint
cd frontend && npm test
cd frontend && npm run lint
cd frontend && npm run build
cd e2e && npm test
git diff --check
```

`backend/test/m22-notifications.test.js` covers migration 41 (repeat, upgrade from
version 40 and rollback), idempotent enqueue, truthful unconfigured state, mocked
successful delivery, retry/backoff, attempt limits, permanent subscription failure,
concurrent claims, stale-lease recovery, expired jobs, audience-specific links,
farmer history and isolation, admin authorization, admin retry with audit, the
rejected retry of an expired job, and no endpoint disclosure.

`backend/test/m22-push-security.test.js` covers the provider allow-list, unknown
hosts, HTTP, non-standard ports, an accepted and normalised default port,
credentials, fragments, IP literals, localhost, private/link-local/reserved/
multicast IPv4 and IPv6, DNS failures, mixed and private answers, DNS rebinding, the
guarded agent and lookup, stored-endpoint revalidation with revocation, every VAPID
state, padded and unpadded keys, invalid lengths, material and key pairs, a library
that rejects the keys, a worker that cannot start, truthful transport/worker
readiness, and startup rejection of an invalid policy value. Every delivery uses an
injected transport.

`backend/test/m22-queue-policy.test.js` covers the subscription cap under concurrent
registration, deduplication, deterministic eviction, inactive cleanup, per-user
quota, fan-out, global backlog, the quota invariant with a quota below the
subscription cap (including concurrent enqueues and in-flight jobs), connect-time
endpoint rejection with owner-scoped revocation, transient DNS failure, canonical
unsubscribe identity and owner scoping, fairness between users, bounded worker
concurrency, a slow endpoint, expired and exhausted claims, concurrent stale-lease
reclaim, attempt accounting, and the persisted effect of the attempts and TTL
settings.

`frontend/test/pushTargets.test.js` and the service-worker harness cover approved
audience destinations, role mismatch, external and malformed targets, push display
and click navigation.

`frontend/test/m22OrderOversight.test.js` covers the tracking explanations, multi-
farmer progress, per-fulfillment history, admin search/filter/detail, failed-delivery
retry confirmation, empty and unconfigured states, and the notification centre.

The browser workflow extends the M11 tracking step with an admin oversight visit and
a mobile overflow check.

M22.4 verification: backend 393 tests passed (0 failed, 0 skipped); frontend 228
tests passed (0 failed, 0 skipped); backend and frontend lint passed; production
build passed with existing Rollup circular-chunk and large-chunk warnings; E2E
passed all browser workflows, including 15/15 and 15b/15. Migration 41 fresh,
repeatability, upgrade and rollback coverage passed in the backend suite. The
focused concurrency regression ran 20 simultaneous distinct-event rounds and
passed. `git diff --check` passed. The full backend suite ran in a disposable copy
whose paths avoid Windows hidden-dotfile and path-length test-environment failures.
A `npm audit --omit=dev` request could not reach `registry.npmjs.org` (`ENOTFOUND`),
so no complete registry audit was available. The existing lock pins `nodemailer`
7.0.13; GitHub's [OAuth2 token TLS advisory](https://github.com/nodemailer/nodemailer/security/advisories/GHSA-r7g4-qg5f-qqm2)
and [custom attachment-header redirect advisory](https://github.com/nodemailer/nodemailer/security/advisories/GHSA-qmf5-h269-h7pm)
include this version in their affected ranges. Nodemailer was not changed; review
whether those flows are used and handle any update separately.

## Known limitations

- **Real push delivery is implemented but not proven with live credentials.** The
  automated tests use an injected transport and an injected DNS resolver. No test or
  developer run in this repository has delivered a push to a real browser with valid
  VAPID keys, so M22 does not claim production push delivery is operational.
- The guarded DNS check trusts the operating system resolver and CA store. A
  compromised local resolver or a forged certificate remains outside the threat
  model; the guard prevents attacker-controlled hostnames and rebinding, not a
  hostile operating system.
- The service worker uses the browser cache for its imported destination rules. A
  browser that keeps an old worker keeps the old (also restricted) rule until the
  worker updates.
- The operating system may suppress or delay notifications even after the push
  service accepts them. `delivered` means "accepted by the push service".
- Only one application process is supported, because the queue and rate limits are
  SQLite-backed.
- No courier, tracking number, live location or guaranteed delivery time exists, and
  M22 does not invent one.
- A subscription is bound to a device, not to a session. A shared browser keeps its
  opt-in until the user disables it or the browser revokes it.
- There is no separate push-only preference; push follows the existing in-app
  preference.
