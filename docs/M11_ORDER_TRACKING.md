# M11 — Order Tracking and Notifications

M11 adds customer-visible order history, per-farmer fulfillment tracking, cancellation and refund review records, and in-app/email notifications. It builds on the existing verified payment ingestion, inventory reservation, encrypted email outbox, authentication, rate limiting, and admin MFA controls.

## Lifecycle and evidence

Payment and fulfillment are separate state machines. An order is eligible for fulfillment only after the existing payment lifecycle records a verified capture. Payment failure and reservation expiry keep their existing inventory-release behavior; they do not create a paid fulfillment. A farmer cannot mark an unpaid order as processing, dispatched, or delivered.

Each farmer's order lines are snapshotted into a separate fulfillment. The farmer API scopes every read and write by the authenticated farmer ID, so one farmer cannot view or update another farmer's fulfillment. Customer order details are scoped by the authenticated customer ID. The customer aggregate status follows the fulfillment records: all delivered means `delivered`, all cancelled/rejected means `cancelled`, a mixture of cancelled/rejected and active fulfillment means `partially_fulfilled`, otherwise it reflects the least-advanced active fulfillment.

Valid farmer transitions are:

```text
confirmed → processing → packed → dispatched → in_transit
                                                  ├→ out_for_delivery → delivered
                                                  └──────────────────→ delivered
```

Acceptance is recorded independently while the fulfillment remains `confirmed`; rejection is a separate action available only for an unaccepted, paid fulfillment. Each accepted transition writes an append-only order event and uses a conditional update and unique event key to make retries safe and concurrent stale writes non-destructive. Delivery statuses are farmer-entered progress, not evidence from a carrier.

## Cancellation and refunds

Customers may request cancellation for their own paid fulfillment while it is `confirmed`, `processing`, or `packed`. A request is not a cancellation: the owning farmer or an admin must approve or reject it with a recorded decision. Ordinary cancellation cannot reverse dispatch or delivery. Approved cancellation conditionally changes fulfillment state and marks stock restoration in the same transaction, preventing a second restoration. The existing unpaid-order cancellation and reservation-expiry paths remain unchanged.

Refund requests reserve against the verified captured balance less verified refunds and other active requests. Partial amounts are recorded in minor units; omitted amount requests the remaining refundable amount for that fulfillment. Each customer submission requires an `Idempotency-Key` (16–128 ASCII letters, digits, `.`, `_`, `:`, or `-`). Clients must generate a new key for a new logical request and reuse it for network retries. The key is unique per authenticated customer, and the database stores a hash of the normalized request payload: an equivalent retry returns the original request, while reuse with a different payload returns `409`. Successful responses clear the frontend's pending key; failed or timed-out requests retain it for retry. Administrators may move requests through review, approval, rejection, and processing/failure states, but cannot mark them completed. Only verified provider refund evidence applied through the existing payment-ingestion lifecycle can record completion. M11 does not initiate a gateway refund, claim money was returned without that evidence, or reopen coupon capacity; coupon and order discount snapshots remain unchanged.

Legacy ownership is attributed only from a farmer ID or explicit platform ownership stored in the order-line snapshot at purchase. Missing, invalid, or conflicting evidence is recorded as `legacy_unassigned`; the current product owner is never treated as proof of historical ownership. Unassigned lines remain visible in the admin/platform queue and are excluded from all farmer-facing reads and writes. An administrator may assign active ambiguous fulfillment to an active farmer with an approved application by recording a reason; the assignment actor and decision are retained in immutable assignment history and an order event. This records present fulfillment responsibility, not historical ownership. Completed or otherwise inactive ambiguous fulfillments remain admin-only.

## API surfaces

- `GET /api/order-tracking/orders/:id` and `POST /api/order-tracking/orders/:id/{cancellation-requests,refund-requests}` — verified-email customer endpoints with ownership checks and write limits.
- `/api/farmer/orders` — farmer-owned fulfillment listing, status/date filters, accept/reject, fulfillment transitions, and scoped cancellation decisions.
- `/api/admin/order-requests/{cancellations,refunds}` — admin review queues and decisions; `/fulfillments` lists legacy/platform-owned fulfillments that have no farmer owner, and admins can record their paid-order progress or explicitly assign active ambiguous fulfillment to an approved farmer. Admin endpoints retain the platform's verified-email and completed-MFA-session middleware.
- `/api/notifications` — authenticated user's own in-app notification list, read state, and notification preferences.

Write endpoints retain the application-wide CSRF and Origin protections. Clients cannot supply payment status, totals, fulfillment ownership, or provider refund evidence. Responses omit customer email/phone from farmer order listings.

## Migration and recovery

Migration 34 adds order tracking; additive migration 35 adds refund idempotency, ownership classification, assignment audit history, and indexes. Both run in the existing transactional startup migration; migrations 1–34 are not edited. Migration 35 classifies prior fulfillment only from order-line ownership snapshots, preserves ambiguous lines as admin-only, and splits mixed ownership records while retaining fulfillment state and associated event history. It replaces the prior nullable-owner uniqueness index so multiple distinct ambiguous lines can remain unassigned without assigning them to a current product owner.

Before upgrading an existing deployment:

1. Stop writes or use SQLite's consistent online-backup API to create a separate backup; verify the backup is readable and record its location outside the repository.
2. Set `DB_FILE` to the intended database and start the application once. Do not run migration tests against that file; tests create isolated temporary databases.
3. Confirm migrations 34 and 35 are present in `schema_migrations`, then check `PRAGMA integrity_check` and `PRAGMA foreign_key_check`. Compare key table counts against the backup before reopening writes.
4. If startup reports a migration error, keep the application stopped, preserve both database and logs for investigation, and restore only from the verified backup using the deployment's approved recovery process. Do not manually delete migration rows or partially created tables.

Migration tests cover a fresh database, upgrade with reliable, ambiguous, and current-owner-mismatch history, repeat execution, failure injection with transactional rollback, and SQLite integrity/foreign-key checks.

## Notifications

Order events and in-app notification intent are persisted in the same transaction. Event keys prevent duplicate notifications on retries. Email uses the existing encrypted durable outbox and provider abstraction; it is queued only for active users with verified email and enabled email preference, and requires `EMAIL_OUTBOX_ENCRYPTION_KEY`. Outbox delivery failures follow the existing retry/backoff policy. If email is not configured, in-app notifications are still stored. Tests use the existing safe test mail sink and isolated databases.

## Known limitations

- There is no payment gateway integration and no automatic or simulated refund. `completed` requires verified external refund evidence.
- There is no carrier integration, delivery-partner assignment workflow, or independent proof of dispatch/delivery. Farmers enter progress states manually.
- Partial fulfillment is tracked per farmer, but refunds remain administrative evidence records rather than payment execution.
- Email is unavailable until an encrypted outbox key and supported provider are configured; notification intent does not guarantee delivery.
- Historical ownership cannot be reconstructed when the order snapshot does not contain reliable ownership evidence. Such fulfillment remains admin-only unless an administrator explicitly assigns active work; that assignment does not establish historical ownership.
