const { all, get, run, transaction } = require("./sqlite");
const { createPaidOrderFulfillments, recordOrderEvent } = require("./orderTrackingService");

// ---------------------------------------------------------------------------
// Order lifecycle, inventory reservations and the payment boundary.
//
// MILESTONE 1 (order lifecycle and stock integrity), remediated after the
// independent audit (MH-01, MH-02, MP-01, MP-02, MI-01, MI-02, ML-04).
//
// Order status (fulfilment) and payment status are separate columns:
//
//   orders.status          pending_payment -> confirmed -> fulfilled
//                          pending_payment -> cancelled
//                          pending_payment -> expired
//   orders.payment_status  pending -> paid | failed | refunded
//
// Allowed transitions, enforced by the conditional UPDATEs in this module (and
// in orderRoutes.js). There is deliberately no route that lets a client set an
// arbitrary status or mark an order paid:
//
//   pending_payment + pending  --payment succeeded-->  confirmed + paid
//   pending_payment + pending  --customer cancel---->  cancelled + pending
//   pending_payment + pending  --reservation expiry->  expired   + pending
//   confirmed       + paid     --fulfilment--------->  fulfilled + paid
//
// A paid order never satisfies the unpaid-expiry or unpaid-cancellation guards,
// so it can never be expired or restocked by those paths.
//
// Inventory model (migration 20):
//
//   products.quantity           available, unreserved stock
//   products.reserved_quantity  stock committed to live unpaid reservations
//   products.available          listing switch (manual or automatic)
//   products.auto_sold_out      1 when checkout itself drained available stock
//
// On-hand stock is `quantity + reserved_quantity`. Checkout decreases available
// quantity and increases reserved quantity in one conditional UPDATE. A
// reservation is either:
//
//   * converted into a sale (payment succeeded -> reserved_quantity decreases,
//     available quantity does not increase), or
//   * released exactly once (cancel or expiry -> reserved_quantity decreases,
//     available quantity increases).
//
// Release only clears `auto_sold_out` and re-enables `available` when the
// listing is approved, unarchived and the marker was set automatically by
// checkout. A farmer/admin intentional unavailability, an archived listing and
// a pending/rejected listing are never reactivated by a release.
//
// Every release is claimed with a single conditional UPDATE on the order row.
// Only the transaction whose UPDATE reports `changes === 1` restores stock, so
// repeated sweeps, duplicate cancellations and multiple worker processes cannot
// double-restock. Transactions use `BEGIN IMMEDIATE` (see sqlite.js), which
// takes the SQLite write lock, so two processes cannot both claim the same row.
//
// Expiry is database-backed, not an in-memory timer:
//   * `expireOverdueReservations` selects a bounded batch of overdue rows by
//     `reservation_expires_at` (indexed) and expires each in its own
//     transaction.
//   * `startReservationExpiryWorker` runs one sweep immediately at startup
//     (recovering everything that came due while the process was down) and then
//     on a fixed interval. Any number of processes may run it concurrently:
//     each expired order is claimed by exactly one of them.
//   * `expireOverdueReservations` is also exported for an operator/cron trigger.
//
// Legacy orders: migration 19 marks every order that existed before the
// lifecycle columns as `legacy = 1`. Their stock deduction cannot be attributed
// to a reservation, so they are never reserved, never expired, never restocked
// and never counted as realised revenue or used to authorise a review. No
// payment state is inferred for them (`payment_status` stays 'pending', with no
// paid_at and no payment event).
//
// Payment boundary:
// `applyPaymentSucceeded` is the single internal seam a future webhook handler
// (Razorpay/Stripe/etc.) will call after it has verified the provider signature.
// It is not mounted on any HTTP route and stores no card or bank data.
//
// The ledger is append-only evidence of every verified provider event. Recording
// the event, applying its effect and reconciling an event that cannot be applied
// are distinct steps:
//
//   * applied              the order transition and reservation consumption
//                          both succeeded in the same transaction.
//   * duplicate            the same (provider, provider_event_id) was delivered
//                          again; no new row is written and nothing is applied.
//   * needs_reconciliation a genuine capture that cannot be applied (late
//                          capture, second capture, amount/currency mismatch,
//                          legacy/invalid order state). The event, amount and
//                          currency are preserved and flagged for refund/manual
//                          reconciliation; the order is not reopened and stock
//                          is not changed.
//   * rejected             reserved for an explicitly rejected event; the
//                          current seam records invalid-but-genuine captures as
//                          needs_reconciliation.
//
// Internal order id, provider payment-intent/order id, provider payment
// reference and provider event id are separate values. One internal order may
// have multiple provider payment attempts; only the first applicable successful
// capture is applied, and every additional attempt remains in the ledger for
// reconciliation. We do not assume a particular gateway's uniqueness rules for
// payment intent or payment references, so only (provider, provider_event_id)
// is unique. The only unique invariant we can assert is the provider event id.
//
// Amounts are integer minor units. INR precision is two decimal places (paise);
// the currency map below is the single source of truth for precision. Missing,
// non-integer, negative or unsafe amounts are rejected before any database write.
// Currency is mandatory. A capture whose currency or amount does not match the
// order is still recorded, but it is never applied.
// ---------------------------------------------------------------------------

const ORDER_STATUS = Object.freeze({
  PENDING_PAYMENT: "pending_payment",
  CONFIRMED: "confirmed",
  FULFILLED: "fulfilled",
  CANCELLED: "cancelled",
  EXPIRED: "expired",
});

const PAYMENT_STATUS = Object.freeze({
  PENDING: "pending",
  PAID: "paid",
  FAILED: "failed",
  REFUNDED: "refunded",
});

const PROCESSING_OUTCOME = Object.freeze({
  APPLIED: "applied",
  DUPLICATE: "duplicate",
  NEEDS_RECONCILIATION: "needs_reconciliation",
  REJECTED: "rejected",
});

// Documented currency precision. This project currently only produces INR
// orders; adding a currency here is a deliberate product decision, because
// analytics must never sum mixed currencies into one figure.
const CURRENCY_MINOR_UNITS = Object.freeze({ INR: 2 });

// Exhaustive transition table. A transition is only performed by the function
// that owns it, and each function re-checks the source state in SQL.
const ORDER_TRANSITIONS = Object.freeze({
  [ORDER_STATUS.PENDING_PAYMENT]: Object.freeze({
    paymentSucceeded: ORDER_STATUS.CONFIRMED,
    cancelled: ORDER_STATUS.CANCELLED,
    expired: ORDER_STATUS.EXPIRED,
  }),
  [ORDER_STATUS.CONFIRMED]: Object.freeze({ fulfilled: ORDER_STATUS.FULFILLED }),
  [ORDER_STATUS.FULFILLED]: Object.freeze({}),
  [ORDER_STATUS.CANCELLED]: Object.freeze({}),
  [ORDER_STATUS.EXPIRED]: Object.freeze({}),
});

// `sqlite` stores every timestamp as UTC "YYYY-MM-DD HH:MM:SS" via
// CURRENT_TIMESTAMP. Reservation deadlines are produced in exactly the same
// shape so string comparison against CURRENT_TIMESTAMP is chronological.
function pad(value) {
  return String(value).padStart(2, "0");
}
function toSqlUtc(date) {
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`;
}

function parseJson(value, fallback) {
  try {
    return value ? JSON.parse(value) : fallback;
  } catch {
    return fallback;
  }
}

// Both the current array shape and the legacy { items: [...] } shape.
function orderLineItems(value) {
  let stored = value;
  if (typeof value === "string") {
    try { stored = JSON.parse(value); }
    catch { throw new Error("Order items contain malformed JSON"); }
  }
  const raw = Array.isArray(stored) ? stored : Array.isArray(stored?.items) ? stored.items : [];
  if (!Array.isArray(raw) || raw.length === 0) throw new Error("Order items must contain at least one valid line");
  return raw.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("Order item is malformed");
    const productId = Object.hasOwn(item, "productId") ? item.productId : item.id;
    const qty = Object.hasOwn(item, "qty") ? item.qty : item.quantity;
    if (typeof productId !== "number" || !Number.isSafeInteger(productId) || productId < 1) throw new Error("Order item product ID must be a JSON integer");
    if (typeof qty !== "number" || !Number.isSafeInteger(qty) || qty < 1) throw new Error("Order item quantity must be a positive JSON integer");
    return { productId, qty };
  });
}

// Duplicate lines are already rejected by checkout, but aggregating here keeps
// stock operations correct for historical/corrupt JSON as well.
function aggregateOrderLineItems(value) {
  const byProduct = new Map();
  for (const { productId, qty } of orderLineItems(value)) {
    const combined = (byProduct.get(productId) || 0) + qty;
    if (!Number.isSafeInteger(combined)) throw new Error(`Reserved quantity for product ${productId} is unsafe`);
    byProduct.set(productId, combined);
  }
  return [...byProduct].map(([productId, qty]) => ({ productId, qty }));
}

// Adds reserved units back to the catalogue. `available` is only re-enabled for
// a listing that checkout itself auto-disabled by draining its stock to zero; a
// listing the farmer disabled on purpose, an archived listing or a pending/
// rejected listing keeps its availability flag and moderation state. Must be
// called inside the caller's transaction, after the order row has been claimed
// with a conditional UPDATE.
async function restoreReservedStock(db, itemsJson) {
  for (const { productId, qty } of aggregateOrderLineItems(itemsJson)) {
    const product = await get(db, "SELECT id,reserved_quantity FROM products WHERE id = ?", [productId]);
    if (!product) throw Object.assign(new Error(`Reserved product ${productId} is missing`), { code: "RESERVATION_PRODUCT_MISSING", productId });
    if (!Number.isSafeInteger(Number(product.reserved_quantity)) || Number(product.reserved_quantity) < qty) throw Object.assign(new Error(`Reserved quantity underflow for product ${productId}`), { code: "RESERVATION_UNDERFLOW", productId });
    const updated = await run(
      db,
      `UPDATE products
          SET reserved_quantity = reserved_quantity - ?,
              quantity = quantity + ?,
              auto_sold_out = CASE
                WHEN auto_sold_out = TRUE AND archived_at IS NULL AND approval_status = 'approved' THEN FALSE
                ELSE auto_sold_out
              END,
              available = CASE
                WHEN auto_sold_out = TRUE AND archived_at IS NULL AND approval_status = 'approved' THEN TRUE
                ELSE available
              END,
              updated_at = CURRENT_TIMESTAMP
        WHERE id = ? AND reserved_quantity >= ?`,
      [qty, qty, productId, qty],
    );
    if (updated.changes !== 1) throw Object.assign(new Error(`Could not restore reserved quantity for product ${productId}`), { code: "RESERVATION_RESTORE_FAILED", productId });
  }
}

// Converts a reservation into a sale: reserved stock is consumed and available
// stock does not increase. The automatic sold-out marker is intentionally left
// in place when no available stock remains.
async function consumeReservedStock(db, itemsJson) {
  for (const { productId, qty } of aggregateOrderLineItems(itemsJson)) {
    const product = await get(db, "SELECT id,reserved_quantity FROM products WHERE id = ?", [productId]);
    if (!product) throw Object.assign(new Error(`Reserved product ${productId} is missing`), { code: "RESERVATION_PRODUCT_MISSING", productId });
    if (!Number.isSafeInteger(Number(product.reserved_quantity)) || Number(product.reserved_quantity) < qty) throw Object.assign(new Error(`Reserved quantity underflow for product ${productId}`), { code: "RESERVATION_UNDERFLOW", productId });
    const updated = await run(
      db,
      `UPDATE products
          SET reserved_quantity = reserved_quantity - ?,
              updated_at = CURRENT_TIMESTAMP
        WHERE id = ? AND reserved_quantity >= ?`,
      [qty, productId, qty],
    );
    if (updated.changes !== 1) throw Object.assign(new Error(`Could not consume reserved quantity for product ${productId}`), { code: "RESERVATION_CONSUME_FAILED", productId });
  }
}

async function releaseCouponReservation(db, order, reason, timestamp = toSqlUtc(new Date())) {
  if (!order?.coupon_id) return false;
  const updated = await run(db, `UPDATE coupon_redemptions
    SET status='released',released_at=?,release_reason=?
    WHERE order_id=? AND coupon_id=? AND status='reserved'`,
  [timestamp, String(reason).slice(0, 80), order.id, order.coupon_id]);
  if (updated.changes !== 1) {
    throw Object.assign(new Error("Coupon reservation is missing or already terminal"), { code: "COUPON_RESERVATION_STATE" });
  }
  return true;
}

async function consumeCouponReservation(db, order, timestamp) {
  if (!order?.coupon_id) return false;
  const updated = await run(db, `UPDATE coupon_redemptions
    SET status='consumed',consumed_at=?
    WHERE order_id=? AND coupon_id=? AND status='reserved'`,
  [timestamp, order.id, order.coupon_id]);
  if (updated.changes !== 1) {
    throw Object.assign(new Error("Coupon reservation is missing or already terminal"), { code: "COUPON_RESERVATION_STATE" });
  }
  return true;
}

const OVERDUE_PREDICATE = `inventory_reserved = TRUE
  AND status = ?
  AND payment_status = ?
  AND legacy = FALSE
  AND reservation_expires_at IS NOT NULL
  AND reservation_expires_at <= ?`;

// Expires up to `limit` overdue unpaid reservations. Returns how many were
// scanned and how many this call actually expired. Call it repeatedly to drain
// a backlog; a row claimed by another process (or already cancelled) is skipped
// without restoring stock.
async function expireOverdueReservations(db, { limit = 50, now = new Date() } = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("limit must be a positive integer");
  const deadline = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(deadline.getTime())) throw new Error("now must be a valid date");
  const cutoff = toSqlUtc(deadline);
  const candidates = await all(
    db,
    `SELECT id FROM orders
      WHERE ${OVERDUE_PREDICATE}
      ORDER BY reservation_expires_at ASC, id ASC
      LIMIT ?`,
    [ORDER_STATUS.PENDING_PAYMENT, PAYMENT_STATUS.PENDING, cutoff, limit],
  );
  let expired = 0;
  let failed = 0;
  for (const { id } of candidates) {
    try {
      const claimed = await transaction(db, async () => {
        const order = await get(db, "SELECT id,items,coupon_id,user_id FROM orders WHERE id = ?", [id]);
        if (!order) return false;
        const updated = await run(
          db,
          `UPDATE orders
              SET status = ?, expired_at = ?, inventory_reserved = FALSE, stock_restored_at = ?
            WHERE id = ?
              AND ${OVERDUE_PREDICATE}`,
          [ORDER_STATUS.EXPIRED, cutoff, cutoff, id, ORDER_STATUS.PENDING_PAYMENT, PAYMENT_STATUS.PENDING, cutoff],
        );
        if (updated.changes !== 1) return false;
        await restoreReservedStock(db, order.items);
        await releaseCouponReservation(db, order, "order_expired", cutoff);
        await recordOrderEvent(db, {
          eventKey: `order:${id}:expired`,
          orderId: id,
          actorRole: "system",
          eventType: "order_expired",
          fromStatus: ORDER_STATUS.PENDING_PAYMENT,
          toStatus: ORDER_STATUS.EXPIRED,
          recipients: [order.user_id],
          now: cutoff,
        });
        return true;
      });
      if (claimed) expired += 1;
    } catch (error) {
      // The order/stock transaction rolled back. Keep a separate durable signal
      // for an operator without partially restoring a multi-product reservation.
      await run(db, "INSERT INTO inventory_reconciliation_events(order_id,product_id,reason,created_at) VALUES(?,?,?,?)",
        [id, error.code === "RESERVATION_PRODUCT_MISSING" ? null : (Number.isSafeInteger(error.productId) ? error.productId : null), error.code || "reservation_release_failed", cutoff]);
      failed += 1;
    }
  }
  return failed ? { scanned: candidates.length, expired, failed } : { scanned: candidates.length, expired };
}

// One immediately-run sweep at startup recovers every reservation that came due
// while the process was down; the interval keeps the backlog drained. The timer
// is unref'd so it never keeps a process alive, and overlapping ticks are
// skipped. `ready` resolves the startup sweep so tests (and callers) can await
// recovery instead of polling.
function startReservationExpiryWorker(db, { intervalMs = 60 * 1000, batchSize = 50, now = () => new Date(), onError, isShuttingDown = () => false } = {}) {
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 1000) throw new Error("intervalMs must be at least one second");
  let running = false;
  let stopped = false;
  let currentTick = null;
  async function tick() {
    if (stopped || running || isShuttingDown()) return { scanned: 0, expired: 0, skipped: true };
    running = true;
    const promise = (async () => {
      try {
        return await expireOverdueReservations(db, { limit: batchSize, now: now() });
      } catch (error) {
        if (onError) onError(error);
        return { scanned: 0, expired: 0, error };
      } finally {
        running = false;
      }
    })();
    currentTick = promise;
    return promise;
  }
  const ready = tick();
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  return {
    ready,
    tick,
    stop() {
      stopped = true;
      clearInterval(timer);
      return currentTick;
    },
    drain() { return currentTick; },
  };
}

// Database-backed retry worker for failed payment applications. It never creates
// new provider events or new ingestion rows: it rediscovers ingested events whose
// latest processing outcome is 'failed' and re-runs the existing application
// function for that ingestion. Permanent validation failures (recorded as
// 'needs_reconciliation') are never retried; only thrown/transient application
// failures are eligible. Bounded batch size and a per-ingestion attempt cap
// prevent unbounded polling and retry storms.
function startPaymentApplicationRetryWorker(db, { intervalMs = 60 * 1000, batchSize = 25, maxAttempts = 10, now = () => new Date(), onError, isShuttingDown = () => false } = {}) {
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 1000) throw new Error("intervalMs must be at least one second");
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) throw new Error("batchSize must be a positive integer");
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) throw new Error("maxAttempts must be a positive integer");
  let running = false;
  let stopped = false;
  let currentTick = null;
  async function tick() {
    if (stopped || running || isShuttingDown()) return { scanned: 0, retried: 0, skipped: true };
    running = true;
    const promise = (async () => {
      let scanned = 0, retried = 0, skippedMax = 0;
    try {
      const candidates = await all(db, `SELECT i.id, i.source, i.event_type
        FROM payment_event_ingestions i
        WHERE (SELECT o.outcome FROM payment_event_processing_outcomes o WHERE o.ingestion_id = i.id ORDER BY o.id DESC LIMIT 1) = 'failed'
        ORDER BY i.id ASC
        LIMIT ?`, [batchSize]);
      scanned = candidates.length;
      for (const row of candidates) {
        if (isShuttingDown()) break;
        // maxAttempts is the maximum TOTAL failed application attempts (including
        // the initial failure). failedCount therefore counts every 'failed'
        // outcome recorded for this ingestion; once it reaches maxAttempts no
        // further automatic retry is attempted. Successful outcomes are not
        // counted here because the discovery query already excludes them.
        // Re-check the latest outcome before retrying: a competing worker or
        // manual reconciliation may have applied (or rejected) this event since
        // discovery. This prevents a redundant retry and avoids recording an
        // extra failed attempt on top of a successful application.
        const latestNow = await get(db, "SELECT outcome FROM payment_event_processing_outcomes WHERE ingestion_id=? ORDER BY id DESC LIMIT 1", [row.id]);
        if (!latestNow || latestNow.outcome !== "failed") { continue; }
        const failedCount = await get(db, "SELECT COUNT(*) AS n FROM payment_event_processing_outcomes WHERE ingestion_id=? AND outcome='failed'", [row.id]);
        if (Number(failedCount?.n || 0) >= maxAttempts) { skippedMax += 1; continue; }
        try {
          const isRefund = row.source === "verified_refund" || SUCCESS_REFUND_TYPES.has(row.event_type);
          if (isRefund) await applyIngestedRefund(db, row.id, { retry: true });
          else await applyIngestedCapture(db, row.id, { retry: true });
          retried += 1;
        } catch (error) {
          if (onError) onError(error);
        }
      }
      return { scanned, retried, skippedMax };
    } catch (error) {
      if (onError) onError(error);
      return { scanned, retried, skippedMax, error };
    } finally {
      running = false;
    }
    })();
    currentTick = promise;
    return promise;
  }
  const ready = tick();
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  return {
    ready,
    tick,
    stop() { stopped = true; clearInterval(timer); return currentTick; },
    drain() { return currentTick; },
  };
}

function currencyMinorUnits(currency) {
  return Object.prototype.hasOwnProperty.call(CURRENCY_MINOR_UNITS, currency) ? CURRENCY_MINOR_UNITS[currency] : null;
}

// Converts the server-side order total to integer minor units. The order total
// was produced from integer minor units at checkout, so rounding here recovers
// the integer exactly; comparisons are always integer-to-integer.
function orderTotalMinor(order) {
  const currency = String(order.currency || "INR");
  const precision = currencyMinorUnits(currency);
  if (precision === null) return { error: "unsupported_order_currency" };
  const total = Number(order.total);
  if (!Number.isFinite(total) || total < 0) return { error: "invalid_order_total" };
  const minor = Math.round(total * 10 ** precision);
  if (!Number.isSafeInteger(minor) || minor < 0) return { error: "unsafe_order_total" };
  return { minor, currency };
}

const PROVIDER_PATTERN = /^[A-Za-z0-9_.-]{1,40}$/;
const PROVIDER_IDENTIFIER_PATTERN = /^[A-Za-z0-9_.:-]{1,200}$/;
const CURRENCY_PATTERN = /^[A-Z]{3}$/;
const EVENT_TYPE_PATTERN = /^[A-Za-z0-9_.:-]{1,80}$/;
const SUCCESS_CAPTURE_TYPES = new Set(["payment.succeeded", "capture.succeeded"]);
const SUCCESS_REFUND_TYPES = new Set(["refund.succeeded"]);

function asUtcTimestamp(value, field) {
  if (!(value instanceof Date)) {
    const iso = typeof value === "string" && /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(Z|([+-])(\d{2}):(\d{2}))$/.exec(value);
    if (!iso) {
      throw new Error(`${field} must be a non-empty ISO timestamp or valid Date`);
    }
    const [, year, month, day, hour, minute, second, , , offsetHour, offsetMinute] = iso;
    const maxDay = new Date(Date.UTC(Number(year), Number(month), 0)).getUTCDate();
    if (Number(month) < 1 || Number(month) > 12 || Number(day) < 1 || Number(day) > maxDay
      || Number(hour) > 23 || Number(minute) > 59 || Number(second) > 59
      || (offsetHour !== undefined && (Number(offsetHour) > 14 || Number(offsetMinute) > 59 || (Number(offsetHour) === 14 && Number(offsetMinute) !== 0)))) {
      throw new Error(`${field} must be a valid ISO timestamp`);
    }
  }
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw new Error(`${field} must be a valid date`);
  return toSqlUtc(date);
}

async function canonicalProvider(db, value) {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > 80 || !PROVIDER_PATTERN.test(value.trim())) throw new Error("provider is invalid");
  const provider = value.trim().toLowerCase();
  const row = await get(db, "SELECT provider FROM payment_providers WHERE provider=? AND active=TRUE", [provider]);
  if (!row) throw new Error("provider is not registered for verified payment events");
  return provider;
}

async function bindProviderPaymentIntent(db, { orderId, provider, providerPaymentIntentId, providerPaymentReference = null, now = new Date() } = {}) {
  if (!Number.isSafeInteger(orderId) || orderId < 1) throw new Error("orderId must be a positive integer");
  const canonical = await canonicalProvider(db, provider);
  if (typeof providerPaymentIntentId !== "string" || !PROVIDER_IDENTIFIER_PATTERN.test(providerPaymentIntentId)) throw new Error("providerPaymentIntentId is invalid");
  if (providerPaymentReference !== null && (typeof providerPaymentReference !== "string" || !PROVIDER_IDENTIFIER_PATTERN.test(providerPaymentReference))) throw new Error("providerPaymentReference is invalid");
  const createdAt = asUtcTimestamp(now, "now");
  return transaction(db, async () => {
    const order = await get(db, "SELECT id,status,payment_status,legacy,payment_provider,payment_intent_id FROM orders WHERE id=?", [orderId]);
    if (!order || Number(order.legacy) === 1 || order.status !== ORDER_STATUS.PENDING_PAYMENT || order.payment_status !== PAYMENT_STATUS.PENDING) throw new Error("provider intent can only be bound to a live unpaid order");
    if (order.payment_intent_id && (order.payment_provider !== canonical || order.payment_intent_id !== providerPaymentIntentId)) throw new Error("order already has a different expected provider intent");
    const existing = await get(db, "SELECT * FROM payment_provider_intents WHERE provider=? AND provider_payment_intent_id=?", [canonical, providerPaymentIntentId]);
    if (existing) {
      if (Number(existing.order_id) !== orderId || existing.provider_payment_reference !== providerPaymentReference) throw new Error("provider intent is already bound to another payment identity");
      return { ...existing, duplicate: true };
    }
    if (providerPaymentReference) {
      const reference = await get(db, "SELECT order_id FROM payment_provider_intents WHERE provider=? AND provider_payment_reference=?", [canonical, providerPaymentReference]);
      if (reference && Number(reference.order_id) !== orderId) throw new Error("provider payment reference is already bound to another order");
    }
    const insert = await run(db, "INSERT INTO payment_provider_intents(provider,provider_payment_intent_id,order_id,provider_payment_reference,created_at) VALUES(?,?,?,?,?)", [canonical, providerPaymentIntentId, orderId, providerPaymentReference, createdAt]);
    const linked = await run(db, "UPDATE orders SET payment_provider=?,payment_intent_id=? WHERE id=? AND (payment_intent_id IS NULL OR (payment_provider=? AND payment_intent_id=?))", [canonical, providerPaymentIntentId, orderId, canonical, providerPaymentIntentId]);
    if (linked.changes !== 1) throw new Error("order intent binding changed concurrently");
    return get(db, "SELECT * FROM payment_provider_intents WHERE id=?", [insert.lastID]);
  });
}

function sameCapture(ingestion, event) {
  return ingestion.event_type === event.eventType
    && Number(ingestion.order_id) === event.orderId
    && Number(ingestion.amount_minor) === event.amountMinor
    && ingestion.currency === event.currency
    && ingestion.provider_payment_intent_id === event.providerPaymentIntentId
    && ingestion.provider_payment_reference === event.providerPaymentReference;
}

async function persistFailureOutcome(db, ingestionId, reason, orderId = null) {
  return transaction(db, async () => run(db,
    "INSERT INTO payment_event_processing_outcomes(ingestion_id,order_id,outcome,reason,ledger,created_at) VALUES(?,?, 'failed',?,'none',CURRENT_TIMESTAMP)",
    [ingestionId, orderId, String(reason || "payment_application_failed").slice(0, 160)]));
}

async function applyIngestedCapture(db, ingestionId, { retry = false, forceRetry = false, targetOrderId = null } = {}) {
  try {
    return await transaction(db, async () => {
      const ingestion = await get(db, "SELECT * FROM payment_event_ingestions WHERE id=?", [ingestionId]);
      if (!ingestion || Number(ingestion.legacy_evidence) === 1) throw new Error("verified capture ingestion is unavailable");
      const latest = await get(db, "SELECT * FROM payment_event_processing_outcomes WHERE ingestion_id=? ORDER BY id DESC LIMIT 1", [ingestionId]);
      if (latest && latest.outcome !== "failed" && !forceRetry && !(retry && latest.outcome === "recorded")) return { duplicate: true, outcome: PROCESSING_OUTCOME.DUPLICATE, originalOutcome: latest.outcome, reason: latest.reason, ingestionId, notFound: latest.reason === "order_not_found", reconciliationRequired: latest.outcome === PROCESSING_OUTCOME.NEEDS_RECONCILIATION };
      const applicationOrderId = targetOrderId ?? ingestion.order_id;
      const order = applicationOrderId === null ? null : await get(db, "SELECT * FROM orders WHERE id=?", [applicationOrderId]);
      if (!order) {
        const existing = await get(db, "SELECT * FROM unmatched_payment_events WHERE ingestion_id=?", [ingestionId]);
        let unmatchedId = existing?.id;
        if (!existing) {
          const inserted = await run(db, `INSERT INTO unmatched_payment_events(provider,provider_event_id,event_type,payment_status,amount_minor,currency,provider_payment_intent_id,provider_payment_reference,verified_at,received_at,processing_outcome,reconciliation_required,conflict_reason,applied_at,created_at,ingestion_id)
          VALUES(?,?,?,?,?,?,?,?,?,?, 'needs_reconciliation',TRUE,'order_not_found',NULL,?,?)`, [ingestion.provider, ingestion.provider_event_id, ingestion.event_type, PAYMENT_STATUS.PAID, ingestion.amount_minor, ingestion.currency, ingestion.provider_payment_intent_id, ingestion.provider_payment_reference || "", ingestion.verified_at, ingestion.received_at, ingestion.received_at, ingestionId]);
          unmatchedId = inserted.lastID;
        }
        await run(db, "INSERT INTO payment_event_processing_outcomes(ingestion_id,order_id,outcome,reason,ledger,unmatched_event_id,created_at) VALUES(?,NULL,'needs_reconciliation','order_not_found','unmatched',?,?)", [ingestionId, unmatchedId, ingestion.received_at]);
        return { notFound: true, outcome: "needs_reconciliation", reason: "order_not_found", ingestionId, reconciliationRequired: true };
      }

      let reason = null;
      const total = orderTotalMinor(order);
      if (Number(order.legacy) === 1) reason = "legacy_order";
      else if (total.error) reason = total.error;
      else if (total.currency !== ingestion.currency) reason = "currency_mismatch";
      else if (total.minor !== Number(ingestion.amount_minor)) reason = "amount_mismatch";
      const binding = await get(db, "SELECT * FROM payment_provider_intents WHERE provider=? AND provider_payment_intent_id=?", [ingestion.provider, ingestion.provider_payment_intent_id]);
      if (!reason && !binding) reason = "intent_not_bound";
      else if (!reason && Number(binding.order_id) !== Number(order.id)) reason = "intent_order_mismatch";
      else if (!reason && binding.provider_payment_reference && binding.provider_payment_reference !== ingestion.provider_payment_reference) reason = "payment_reference_mismatch";
      else if (!reason && order.payment_status === PAYMENT_STATUS.PAID) reason = "already_paid";
      else if (!reason && order.status === ORDER_STATUS.CANCELLED) reason = "order_cancelled";
      else if (!reason && order.status === ORDER_STATUS.EXPIRED) reason = "order_expired";
      else if (!reason && (order.status !== ORDER_STATUS.PENDING_PAYMENT || order.payment_status !== PAYMENT_STATUS.PENDING)) reason = "order_not_payable";
      else if (!reason && Number(order.inventory_reserved) !== 1) reason = "inventory_reservation_missing";

      let lines = null;
      if (!reason) {
        lines = aggregateOrderLineItems(order.items);
        for (const line of lines) {
          const product = await get(db, "SELECT id,reserved_quantity FROM products WHERE id=?", [line.productId]);
          if (!product) { reason = "reserved_product_missing"; break; }
          if (!Number.isSafeInteger(Number(product.reserved_quantity)) || Number(product.reserved_quantity) < line.qty) { reason = "inventory_reservation_mismatch"; break; }
        }
      }

      let appliedAt = null;
      if (!reason) {
        const updated = await run(db, `UPDATE orders SET status=?,payment_status=?,paid_at=?,payment_provider=?,payment_reference=?,payment_intent_id=?,inventory_reserved=FALSE,reservation_expires_at=NULL
          WHERE id=? AND status=? AND payment_status=? AND legacy=FALSE AND inventory_reserved=TRUE`, [ORDER_STATUS.CONFIRMED, PAYMENT_STATUS.PAID, ingestion.received_at, ingestion.provider, ingestion.provider_payment_reference, ingestion.provider_payment_intent_id, order.id, ORDER_STATUS.PENDING_PAYMENT, PAYMENT_STATUS.PENDING]);
        if (updated.changes !== 1) reason = "order_state_changed";
        else {
          await consumeReservedStock(db, order.items);
          await consumeCouponReservation(db, order, ingestion.received_at);
          const paidOrder = await get(db, "SELECT * FROM orders WHERE id=?", [order.id]);
          await createPaidOrderFulfillments(db, paidOrder, { now: ingestion.received_at });
          appliedAt = ingestion.received_at;
        }
      }
      const outcome = reason ? PROCESSING_OUTCOME.NEEDS_RECONCILIATION : PROCESSING_OUTCOME.APPLIED;
      const priorMatched = await get(db, "SELECT id FROM payment_events WHERE ingestion_id=?", [ingestionId]);
      const priorUnmatched = await get(db, "SELECT id FROM unmatched_payment_events WHERE ingestion_id=?", [ingestionId]);
      let ledger = "none", matchedEventId = null, unmatchedEventId = null, event = null;
      if (priorMatched) {
        ledger = "matched"; matchedEventId = priorMatched.id;
        event = await get(db, "SELECT * FROM payment_events WHERE id=?", [matchedEventId]);
      } else if (priorUnmatched) {
        ledger = "unmatched"; unmatchedEventId = priorUnmatched.id;
      } else {
        const inserted = await run(db, `INSERT INTO payment_events(order_id,provider,provider_event_id,event_type,payment_status,amount_minor,currency,provider_payment_reference,provider_payment_intent_id,verified_at,received_at,order_status_at_receipt,payment_status_at_receipt,processing_outcome,reconciliation_required,conflict_reason,applied_at,created_at,ingestion_id)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [order.id, ingestion.provider, ingestion.provider_event_id, ingestion.event_type, PAYMENT_STATUS.PAID, ingestion.amount_minor, ingestion.currency, ingestion.provider_payment_reference, ingestion.provider_payment_intent_id, ingestion.verified_at, ingestion.received_at, order.status, order.payment_status, outcome, reason ? 1 : 0, reason, appliedAt, ingestion.received_at, ingestionId]);
        ledger = "matched"; matchedEventId = inserted.lastID;
        event = await get(db, "SELECT * FROM payment_events WHERE id=?", [inserted.lastID]);
      }
      await run(db, "INSERT INTO payment_event_processing_outcomes(ingestion_id,order_id,outcome,reason,ledger,matched_event_id,unmatched_event_id,created_at) VALUES(?,?,?,?,?,?,?,?)", [ingestionId, order.id, outcome, reason, ledger, matchedEventId, unmatchedEventId, ingestion.received_at]);
      return { order: await get(db, "SELECT * FROM orders WHERE id=?", [order.id]), event, ingestionId, outcome, reason, reconciliationRequired: Boolean(reason), conflict: Boolean(reason), amountMismatch: reason === "amount_mismatch", currencyMismatch: reason === "currency_mismatch" };
    });
  } catch (error) {
    const ingestion = await get(db, "SELECT order_id FROM payment_event_ingestions WHERE id=?", [ingestionId]).catch(() => null);
    try { await persistFailureOutcome(db, ingestionId, error.code || error.message, ingestion?.order_id ?? null); }
    catch (outcomeError) { error.outcomePersistenceError = outcomeError; }
    return { outcome: "failed", reason: error.code || "payment_application_failed", error, ingestionId, reconciliationRequired: true };
  }
}

// Internal, non-HTTP seam for a future payment webhook handler. Provider
// verification happens before this call; this function records the verified
// event and then applies it only when it is safe to do so. It never restores
// stock (a successful reservation becomes a sale), never reopens a cancelled or
// expired order, and is idempotent per (provider, providerEventId).
//
// Required for a verified capture: amountMinor (safe non-negative integer),
// currency (ISO-4217 style upper-case code), providerPaymentIntentId (provider
// payment-intent/order id) and providerPaymentReference (provider payment id).
// providerEventId is the delivery/event id and is never reused as either of the
// other two identifiers.
async function applyPaymentSucceeded(db, {
  orderId,
  provider,
  providerEventId,
  amountMinor,
  currency,
  providerPaymentIntentId,
  providerPaymentReference,
  eventType = "payment.succeeded",
  paymentStatus = PAYMENT_STATUS.PAID,
  now = new Date(),
  verifiedAt,
} = {}) {
  if (!Number.isSafeInteger(orderId) || orderId < 1) throw new Error("orderId must be a positive integer");
  provider = await canonicalProvider(db, provider);
  if (typeof providerEventId !== "string" || !PROVIDER_IDENTIFIER_PATTERN.test(providerEventId)) throw new Error("providerEventId is invalid");
  if (!Number.isSafeInteger(amountMinor) || amountMinor < 1) throw new Error("amountMinor must be a positive safe integer");
  if (typeof currency !== "string" || !CURRENCY_PATTERN.test(currency)) throw new Error("currency must be a three-letter upper-case code");
  if (typeof providerPaymentIntentId !== "string" || !PROVIDER_IDENTIFIER_PATTERN.test(providerPaymentIntentId)) throw new Error("providerPaymentIntentId is invalid");
  if (providerPaymentReference !== null && providerPaymentReference !== undefined && (typeof providerPaymentReference !== "string" || !PROVIDER_IDENTIFIER_PATTERN.test(providerPaymentReference))) throw new Error("providerPaymentReference is invalid");
  providerPaymentReference ??= null;
  if (!SUCCESS_CAPTURE_TYPES.has(eventType)) throw new Error("eventType is not a recognized successful capture");
  if (paymentStatus !== PAYMENT_STATUS.PAID) throw new Error("successful capture event paymentStatus must be paid");
  const receivedAt = asUtcTimestamp(now, "now");
  if (!verifiedAt && verifiedAt !== 0) throw new Error("verifiedAt is required and must be verified by the provider adapter");
  const verifiedSql = asUtcTimestamp(verifiedAt, "verifiedAt");
  const payload = { orderId, eventType, amountMinor, currency, providerPaymentIntentId, providerPaymentReference };
  let ingestionId;
  try {
    const inserted = await transaction(db, async () => run(db, `INSERT INTO payment_event_ingestions(provider,provider_event_id,event_type,amount_minor,currency,provider_payment_intent_id,provider_payment_reference,order_id,verified_at,received_at,legacy_evidence,source,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,FALSE,'verified_capture',?)`, [provider, providerEventId, eventType, amountMinor, currency, providerPaymentIntentId, providerPaymentReference, orderId, verifiedSql, receivedAt, receivedAt]));
    ingestionId = inserted.lastID;
  } catch (error) {
    const existing = await get(db, "SELECT * FROM payment_event_ingestions WHERE provider=? AND provider_event_id=?", [provider, providerEventId]);
    if (!existing) throw error;
    if (!sameCapture(existing, payload)) throw new Error("provider event ID was reused with conflicting immutable capture data");
    ingestionId = existing.id;
    const outcome = await get(db, "SELECT outcome,reason FROM payment_event_processing_outcomes WHERE ingestion_id=? ORDER BY id DESC LIMIT 1", [ingestionId]);
    if (outcome && outcome.outcome !== "failed") return { duplicate: true, outcome: outcome.outcome, reason: outcome.reason, ingestionId, notFound: outcome.reason === "order_not_found", reconciliationRequired: outcome.outcome === PROCESSING_OUTCOME.NEEDS_RECONCILIATION };
  }
  return applyIngestedCapture(db, ingestionId, { retry: true });
}

// Internal, non-HTTP seam for a verified payment failure. It releases both
// inventory and coupon capacity in the same transaction and is idempotent.
async function applyPaymentFailed(db, { orderId, now = new Date() } = {}) {
  if (!Number.isSafeInteger(orderId) || orderId < 1) throw new Error("orderId must be a positive integer");
  const timestamp = asUtcTimestamp(now, "now");
  return transaction(db, async () => {
    const order = await get(db, "SELECT * FROM orders WHERE id=?", [orderId]);
    if (!order) return { notFound: true };
    if (order.status === ORDER_STATUS.CANCELLED && order.payment_status === PAYMENT_STATUS.FAILED
      && Number(order.inventory_reserved) === 0) return { duplicate: true, order };
    if (Number(order.legacy) === 1 || order.status !== ORDER_STATUS.PENDING_PAYMENT
      || order.payment_status !== PAYMENT_STATUS.PENDING || Number(order.inventory_reserved) !== 1) {
      return { conflict: true, reason: "order_not_payable" };
    }
    const updated = await run(db, `UPDATE orders SET status=?,payment_status=?,cancelled_at=?,
      inventory_reserved=FALSE,stock_restored_at=?,reservation_expires_at=NULL
      WHERE id=? AND status=? AND payment_status=? AND inventory_reserved=TRUE AND legacy=FALSE`,
    [ORDER_STATUS.CANCELLED, PAYMENT_STATUS.FAILED, timestamp, timestamp, orderId,
      ORDER_STATUS.PENDING_PAYMENT, PAYMENT_STATUS.PENDING]);
    if (updated.changes !== 1) return { conflict: true, reason: "order_state_changed" };
    await restoreReservedStock(db, order.items);
    await releaseCouponReservation(db, order, "payment_failed", timestamp);
    await recordOrderEvent(db, {
      eventKey: `order:${orderId}:payment-failed`,
      orderId,
      actorRole: "system",
      eventType: "order_cancelled",
      fromStatus: ORDER_STATUS.PENDING_PAYMENT,
      toStatus: ORDER_STATUS.CANCELLED,
      recipients: [order.user_id],
      now: timestamp,
    });
    return { order: await get(db, "SELECT * FROM orders WHERE id=?", [orderId]) };
  });
}

// Admin-only reconciliation primitive. No HTTP route is mounted for financial
// reconciliation in this milestone; callers must provide a real active admin
// identity. Original provider evidence is never rewritten or copied.
async function reconcilePaymentEvent(db, { ingestionId, orderId = null, decision = "validated", reason, actorUserId, now = new Date() } = {}) {
  if (!Number.isSafeInteger(ingestionId) || ingestionId < 1) throw new Error("ingestionId must be a positive integer");
  if (!Number.isSafeInteger(actorUserId) || actorUserId < 1) throw new Error("actorUserId must be a positive integer");
  if (!new Set(["validated", "dismissed", "rejected"]).has(decision)) throw new Error("reconciliation decision is invalid");
  if (typeof reason !== "string" || reason.trim().length < 4 || reason.length > 500) throw new Error("a clear reconciliation reason is required");
  if (orderId !== null && (!Number.isSafeInteger(orderId) || orderId < 1)) throw new Error("orderId must be a positive integer or null");
  const createdAt = asUtcTimestamp(now, "now");
  const actor = await get(db, "SELECT id,role,status FROM users WHERE id=?", [actorUserId]);
  if (!actor || actor.role !== "admin" || actor.status !== "active") throw new Error("active admin authorization is required for reconciliation");
  const ingestion = await get(db, "SELECT * FROM payment_event_ingestions WHERE id=?", [ingestionId]);
  if (!ingestion || Number(ingestion.legacy_evidence) === 1) throw new Error("verified provider event is unavailable for reconciliation");
  const order = orderId === null ? null : await get(db, "SELECT id,status,payment_status,legacy,inventory_reserved,items,total,currency FROM orders WHERE id=?", [orderId]);
  const outcome = await transaction(db, async () => run(db, `INSERT INTO payment_reconciliations(ingestion_id,order_id,decision,reason,actor_user_id,created_at) VALUES(?,?,?,?,?,?)`,
    [ingestionId, orderId, order ? decision : (decision === "validated" ? "rejected" : decision), order ? reason.trim() : `${reason.trim()}; order_not_found`, actorUserId, createdAt]));
  if (decision !== "validated" || !order) return { reconciliationId: outcome.lastID, recorded: true, applied: false, reason: order ? reason.trim() : "order_not_found" };
  if (!SUCCESS_CAPTURE_TYPES.has(ingestion.event_type)) return { reconciliationId: outcome.lastID, recorded: true, applied: false, reason: "event_is_not_a_successful_capture" };
  return { reconciliationId: outcome.lastID, ...(await applyIngestedCapture(db, ingestionId, { forceRetry: true, targetOrderId: orderId })) };
}

function sameRefund(ingestion, event) {
  return ingestion.event_type === event.eventType
    && Number(ingestion.order_id) === event.orderId
    && Number(ingestion.amount_minor) === event.amountMinor
    && ingestion.currency === event.currency
    && ingestion.provider_payment_intent_id === event.providerPaymentIntentId
    && ingestion.provider_payment_reference === event.providerPaymentReference
    && Number(ingestion.order_refund_request_id || 0) === Number(event.refundRequestId || 0);
}

// Internal application of one already-ingested refund event. Mirrors
// applyIngestedCapture: a separate transaction, re-validation against current
// DB state, append-only outcome persistence, and a latest-outcome guard so a
// legitimate redelivery retries only a retryable failure.
async function applyIngestedRefund(db, ingestionId, { retry = false, forceRetry = false } = {}) {
  try {
    return await transaction(db, async () => {
      const ingestion = await get(db, "SELECT * FROM payment_event_ingestions WHERE id=?", [ingestionId]);
      if (!ingestion || Number(ingestion.legacy_evidence) === 1) throw new Error("verified refund ingestion is unavailable");
      const latest = await get(db, "SELECT * FROM payment_event_processing_outcomes WHERE ingestion_id=? ORDER BY id DESC LIMIT 1", [ingestionId]);
      if (latest && latest.outcome !== "failed" && !forceRetry && !(retry && latest.outcome === "recorded")) {
        return { duplicate: true, outcome: latest.outcome, reason: latest.reason, ingestionId, reconciliationRequired: latest.outcome === PROCESSING_OUTCOME.NEEDS_RECONCILIATION };
      }
      const orderId = Number(ingestion.order_id);
      const provider = ingestion.provider;
      const eventType = ingestion.event_type;
      const amountMinor = Number(ingestion.amount_minor);
      const currency = ingestion.currency;
      const providerPaymentIntentId = ingestion.provider_payment_intent_id;
      const providerPaymentReference = ingestion.provider_payment_reference;
      const verifiedSql = ingestion.verified_at;
      const receivedAt = ingestion.received_at;
      const refundRequestId = ingestion.order_refund_request_id === null ? null : Number(ingestion.order_refund_request_id);
      const order = await get(db, "SELECT * FROM orders WHERE id=?", [orderId]);
      let reason = null;
      const intent = await get(db, "SELECT * FROM payment_provider_intents WHERE provider=? AND provider_payment_intent_id=?", [provider, providerPaymentIntentId]);
      if (!order) reason = "order_not_found";
      else if (!intent || Number(intent.order_id) !== orderId) reason = "intent_order_mismatch";
      else if (intent.provider_payment_reference && intent.provider_payment_reference !== providerPaymentReference) reason = "payment_reference_mismatch";
      else if (order.currency !== currency) reason = "currency_mismatch";
      else if (![PAYMENT_STATUS.PAID, PAYMENT_STATUS.REFUNDED].includes(order.payment_status)) reason = "capture_not_paid";
      const capture = order ? await get(db, "SELECT COALESCE(SUM(amount_minor),0) AS amount FROM payment_events WHERE order_id=? AND processing_outcome='applied' AND currency=?", [orderId, currency]) : null;
      const refunded = order ? await get(db, "SELECT COALESCE(SUM(amount_minor),0) AS amount FROM payment_refund_events WHERE order_id=? AND currency=?", [orderId, currency]) : null;
      const capturedMinor = Number(capture?.amount || 0), refundedMinor = Number(refunded?.amount || 0);
      if (!reason && (!Number.isSafeInteger(capturedMinor) || capturedMinor < 1)) reason = "verified_capture_missing";
      if (!reason && amountMinor > capturedMinor - refundedMinor) reason = "refund_exceeds_captured_balance";
      let refundRequest = null;
      if (!reason && refundRequestId !== null) {
        refundRequest = await get(db, "SELECT * FROM order_refund_requests WHERE id=?", [refundRequestId]);
        if (!refundRequest || Number(refundRequest.order_id) !== orderId || refundRequest.status !== "processing") reason = "refund_request_not_processing";
        else {
          const linked = await get(db, `SELECT COALESCE(SUM(r.amount_minor),0) AS amount
            FROM payment_refund_events r JOIN payment_event_ingestions i ON i.id=r.ingestion_id
            WHERE i.order_refund_request_id=?`, [refundRequestId]);
          if (amountMinor > Number(refundRequest.amount_minor) - Number(linked?.amount || 0)) reason = "refund_exceeds_request";
        }
      }
      if (reason) {
        await run(db, "INSERT INTO payment_event_processing_outcomes(ingestion_id,order_id,outcome,reason,ledger,created_at) VALUES(?,?,'needs_reconciliation',?,'none',?)", [ingestionId, orderId, reason, receivedAt]);
        return { outcome: "needs_reconciliation", reason, ingestionId, refundedMinor };
      }
      const priorRefund = await get(db, "SELECT id FROM payment_refund_events WHERE ingestion_id=?", [ingestionId]);
      if (priorRefund) {
        await run(db, "INSERT INTO payment_event_processing_outcomes(ingestion_id,order_id,outcome,reason,ledger,created_at) VALUES(?,?,'duplicate','already_applied','none',?)", [ingestionId, orderId, receivedAt]);
        return { duplicate: true, outcome: "duplicate", reason: "already_applied", ingestionId };
      }
      const insertedRefund = await run(db, "INSERT INTO payment_refund_events(ingestion_id,order_id,provider,amount_minor,currency,provider_payment_intent_id,provider_payment_reference,verified_at,received_at,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)", [ingestionId, orderId, provider, amountMinor, currency, providerPaymentIntentId, providerPaymentReference, verifiedSql, receivedAt, receivedAt]);
      const cumulativeRefundMinor = refundedMinor + amountMinor;
      const fullRefund = cumulativeRefundMinor === capturedMinor;
      if (fullRefund) await run(db, "UPDATE orders SET payment_status='refunded',refunded_at=? WHERE id=? AND payment_status IN ('paid','refunded')", [receivedAt, orderId]);
      if (refundRequest) {
        const requestRefunded = await get(db, `SELECT COALESCE(SUM(r.amount_minor),0) AS amount
          FROM payment_refund_events r JOIN payment_event_ingestions i ON i.id=r.ingestion_id
          WHERE i.order_refund_request_id=?`, [refundRequestId]);
        const requestComplete = Number(requestRefunded?.amount || 0) >= Number(refundRequest.amount_minor);
        const nextStatus = requestComplete ? "completed" : "processing";
        if (requestComplete) {
          const updateRequest = await run(db, "UPDATE order_refund_requests SET status='completed',payment_refund_event_id=?,completed_at=?,updated_at=? WHERE id=? AND status='processing' AND payment_refund_event_id IS NULL",
            [insertedRefund.lastID, receivedAt, receivedAt, refundRequestId]);
          if (updateRequest.changes !== 1) throw new Error("Refund request state changed while applying verified evidence");
        }
        await run(db, `INSERT INTO order_refund_request_events(event_key,refund_request_id,actor_user_id,actor_role,from_status,to_status,created_at)
          VALUES(?,?,NULL,'system','processing',?,?)`,
        [`refund:${refundRequestId}:evidence:${ingestionId}`, refundRequestId, nextStatus, receivedAt]);
        const admins = await all(db, "SELECT id FROM users WHERE role='admin' AND status='active'");
        const fulfillment = await get(db, "SELECT farmer_user_id FROM order_fulfillments WHERE id=?", [refundRequest.fulfillment_id]);
        await recordOrderEvent(db, {
          eventKey: `order:${orderId}:refund-evidence:${ingestionId}`,
          orderId,
          fulfillmentId: refundRequest.fulfillment_id,
          actorRole: "system",
          eventType: requestComplete ? "refund_completed" : "refund_processing",
          fromStatus: "processing",
          toStatus: nextStatus,
          recipients: [order.user_id, fulfillment?.farmer_user_id, ...admins.map((row) => row.id)],
          now: receivedAt,
        });
      }
      await run(db, "INSERT INTO payment_event_processing_outcomes(ingestion_id,order_id,outcome,reason,ledger,created_at) VALUES(?,?,'applied',?,'none',?)", [ingestionId, orderId, fullRefund ? "full_refund" : "partial_refund", receivedAt]);
      return { outcome: "applied", ingestionId, refundMinor: amountMinor, cumulativeRefundMinor, capturedMinor, fullRefund, paymentStatus: fullRefund ? PAYMENT_STATUS.REFUNDED : order.payment_status };
    });
  } catch (error) {
    const ingestion = await get(db, "SELECT order_id FROM payment_event_ingestions WHERE id=?", [ingestionId]).catch(() => null);
    // A concurrent duplicate may have committed the refund between our check and
    // insert. Only treat this as an already-applied duplicate when there is
    // verifiable evidence that the SAME refund event was successfully applied:
    // (a) the error is a genuine SQLite uniqueness constraint violation, and
    // (b) a refund ledger row exists for this exact ingestion, and
    // (c) that refund row is backed by a successful 'applied' outcome.
    // Unrelated database failures (FK violations, order-update errors, etc.)
    // must never be silently reclassified as duplicates.
    const isConstraintViolation = typeof error?.code === "string" && (error.code === "SQLITE_CONSTRAINT" || error.code.startsWith("SQLITE_CONSTRAINT_"));
    const existingRefund = isConstraintViolation ? await get(db, "SELECT id FROM payment_refund_events WHERE ingestion_id=?", [ingestionId]).catch(() => null) : null;
    const latestOutcome = existingRefund ? await get(db, "SELECT outcome FROM payment_event_processing_outcomes WHERE ingestion_id=? ORDER BY id DESC LIMIT 1", [ingestionId]).catch(() => null) : null;
    if (isConstraintViolation && existingRefund && latestOutcome?.outcome === "applied") {
      await run(db, "INSERT INTO payment_event_processing_outcomes(ingestion_id,order_id,outcome,reason,ledger,created_at) VALUES(?,?,'duplicate','already_applied','none',CURRENT_TIMESTAMP)", [ingestionId, ingestion?.order_id ?? null]).catch(() => {});
      return { duplicate: true, outcome: "duplicate", reason: "already_applied", ingestionId };
    }
    try { await persistFailureOutcome(db, ingestionId, error.code || error.message, ingestion?.order_id ?? null); }
    catch (outcomeError) { error.outcomePersistenceError = outcomeError; }
    return { outcome: "failed", reason: error.code || "refund_application_failed", error, ingestionId, reconciliationRequired: true };
  }
}

async function applyRefundSucceeded(db, {
  orderId, provider, providerEventId, eventType = "refund.succeeded", amountMinor,
  currency, providerPaymentIntentId, providerPaymentReference = null, refundRequestId = null, now = new Date(), verifiedAt,
} = {}) {
  if (!Number.isSafeInteger(orderId) || orderId < 1) throw new Error("orderId must be a positive integer");
  provider = await canonicalProvider(db, provider);
  if (typeof providerEventId !== "string" || !PROVIDER_IDENTIFIER_PATTERN.test(providerEventId)) throw new Error("providerEventId is invalid");
  if (!SUCCESS_REFUND_TYPES.has(eventType)) throw new Error("eventType is not a recognized successful refund");
  if (!Number.isSafeInteger(amountMinor) || amountMinor < 1) throw new Error("amountMinor must be a positive safe integer");
  if (typeof currency !== "string" || !CURRENCY_PATTERN.test(currency)) throw new Error("currency must be a three-letter upper-case code");
  if (typeof providerPaymentIntentId !== "string" || !PROVIDER_IDENTIFIER_PATTERN.test(providerPaymentIntentId)) throw new Error("providerPaymentIntentId is invalid");
  if (providerPaymentReference !== null && (typeof providerPaymentReference !== "string" || !PROVIDER_IDENTIFIER_PATTERN.test(providerPaymentReference))) throw new Error("providerPaymentReference is invalid");
  if (refundRequestId !== null && (!Number.isSafeInteger(refundRequestId) || refundRequestId < 1)) throw new Error("refundRequestId must be a positive integer or null");
  if (!verifiedAt || verifiedAt === 0) throw new Error("verifiedAt is required and must be verified by the provider adapter");
  const receivedAt = asUtcTimestamp(now, "now"), verifiedSql = asUtcTimestamp(verifiedAt, "verifiedAt");
  const payload = { orderId, eventType, amountMinor, currency, providerPaymentIntentId, providerPaymentReference, refundRequestId };
  let ingestionId;
  try {
    const inserted = await transaction(db, async () => run(db, `INSERT INTO payment_event_ingestions(provider,provider_event_id,event_type,amount_minor,currency,provider_payment_intent_id,provider_payment_reference,order_id,verified_at,received_at,legacy_evidence,source,created_at,order_refund_request_id)
      VALUES(?,?,?,?,?,?,?,?,?,?,FALSE,'verified_refund',?,?)`, [provider, providerEventId, eventType, amountMinor, currency, providerPaymentIntentId, providerPaymentReference, orderId, verifiedSql, receivedAt, receivedAt, refundRequestId]));
    ingestionId = inserted.lastID;
  } catch (error) {
    const existing = await get(db, "SELECT * FROM payment_event_ingestions WHERE provider=? AND provider_event_id=?", [provider, providerEventId]);
    if (!existing) throw error;
    if (!sameRefund(existing, payload)) throw new Error("provider event ID was reused with conflicting immutable refund data");
    ingestionId = existing.id;
    const outcome = await get(db, "SELECT outcome,reason FROM payment_event_processing_outcomes WHERE ingestion_id=? ORDER BY id DESC LIMIT 1", [ingestionId]);
    // Conclusively rejected (needs_reconciliation) or successfully applied: do not retry.
    if (outcome && outcome.outcome !== "failed") {
      return { duplicate: true, outcome: outcome.outcome, reason: outcome.reason, ingestionId };
    }
    // No outcome or retryable failure: fall through to application with the existing ingestion.
  }
  return applyIngestedRefund(db, ingestionId, { retry: true });
}

// Deterministic bucket for order-derived analytics. One order counts once, in
// the first matching bucket. Shared by farmer analytics and admin statistics.
function lifecycleBucket(row) {
  if (Number(row.legacy) === 1) return "legacy";
  const key = String(row.status_key ?? row.status_key_normalized ?? "");
  if (key === "pending payment") return "pendingPayment";
  if (key === "confirmed") return "confirmed";
  if (key === "fulfilled") return "fulfilled";
  if (key === "canceled") return "cancelled";
  if (key === "expired") return "expired";
  return "other";
}

module.exports = {
  ORDER_STATUS,
  PAYMENT_STATUS,
  PROCESSING_OUTCOME,
  ORDER_TRANSITIONS,
  CURRENCY_MINOR_UNITS,
  toSqlUtc,
  orderLineItems,
  aggregateOrderLineItems,
  restoreReservedStock,
  consumeReservedStock,
  releaseCouponReservation,
  consumeCouponReservation,
  expireOverdueReservations,
  startReservationExpiryWorker,
  startPaymentApplicationRetryWorker,
  applyPaymentSucceeded,
  applyPaymentFailed,
  applyRefundSucceeded,
  applyIngestedCapture,
  applyIngestedRefund,
  reconcilePaymentEvent,
  bindProviderPaymentIntent,
  canonicalProvider,
  lifecycleBucket,
  currencyMinorUnits,
  orderTotalMinor,
};
