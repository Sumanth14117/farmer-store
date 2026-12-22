"use strict";

const { createHash } = require("node:crypto");
const { all, get, run } = require("./sqlite");
const { enqueue } = require("./emailOutbox");
const push = require("./pushService");

const FULFILLMENT_TRANSITIONS = Object.freeze({
  confirmed: new Set(["processing"]),
  processing: new Set(["packed"]),
  packed: new Set(["dispatched"]),
  dispatched: new Set(["in_transit"]),
  in_transit: new Set(["out_for_delivery", "delivered"]),
  out_for_delivery: new Set(["delivered"]),
  delivered: new Set(),
  cancelled: new Set(),
  rejected: new Set(),
});

// Pickup reuses the persisted fulfillment status column without a migration:
// `packed` means ready for collection and `delivered` means collected. Delivery-only
// states (dispatched/in_transit/out_for_delivery) are not valid for pickup.
const PICKUP_TRANSITIONS = Object.freeze({
  confirmed: new Set(["processing"]),
  processing: new Set(["packed"]),
  packed: new Set(["delivered"]),
  delivered: new Set(),
  cancelled: new Set(),
  rejected: new Set(),
});

function transitionsFor(method) {
  return method === "pickup" ? PICKUP_TRANSITIONS : FULFILLMENT_TRANSITIONS;
}

function statusEventType(nextStatus, method) {
  if (method === "pickup") {
    if (nextStatus === "packed") return "pickup_ready";
    if (nextStatus === "delivered") return "pickup_collected";
  }
  return nextStatus === "processing" ? "processing_started" : nextStatus;
}

const NOTIFICATION_COPY = Object.freeze({
  order_placed: ["Order placed", "Order #{id} is awaiting payment."],
  order_confirmed: ["Payment confirmed", "Order #{id} is confirmed and ready for fulfillment."],
  fulfillment_confirmed: ["Fulfillment ready", "A paid fulfillment for order #{id} is ready for farmer review."],
  order_rejected: ["Order update", "A farmer could not fulfill part of order #{id}; review its refund status in your account."],
  farmer_accepted: ["Order accepted", "A farmer accepted order #{id} for preparation."],
  processing_started: ["Order processing", "Fulfillment for order #{id} is being prepared."],
  packed: ["Order packed", "A fulfillment for order #{id} has been packed."],
  dispatched: ["Order dispatched", "A fulfillment for order #{id} has been handed to delivery."],
  in_transit: ["Delivery update", "A fulfillment for order #{id} is in transit."],
  out_for_delivery: ["Delivery update", "A fulfillment for order #{id} is out for delivery."],
  delivered: ["Order delivered", "A fulfillment for order #{id} was marked delivered."],
  pickup_ready: ["Ready for pickup", "Order #{id} is ready for pickup."],
  pickup_collected: ["Pickup completed", "Order #{id} was collected."],
  cancellation_requested: ["Cancellation requested", "A cancellation request was submitted for order #{id}."],
  order_cancelled: ["Order cancelled", "Order #{id} was cancelled before payment was completed."],
  order_expired: ["Payment window expired", "The payment window for order #{id} expired; its stock reservation was released."],
  cancellation_approved: ["Cancellation approved", "A cancellation request for order #{id} was approved."],
  cancellation_rejected: ["Cancellation declined", "A cancellation request for order #{id} was declined."],
  refund_requested: ["Refund request recorded", "A refund request for order #{id} is awaiting review."],
  refund_approved: ["Refund approved", "A refund request for order #{id} was approved; processing is still pending."],
  refund_rejected: ["Refund request declined", "A refund request for order #{id} was declined."],
  refund_processing: ["Refund processing", "A refund for order #{id} is being processed; this is not confirmation of payment returned."],
  refund_completed: ["Refund evidence recorded", "Verified refund evidence for order #{id} has been recorded."],
  refund_failed: ["Refund processing failed", "A refund for order #{id} could not be completed."],
  delivery_eta_published: ["Delivery estimate available", "An approximate delivery window is available for order #{id}."],
  delivery_eta_updated: ["Delivery estimate updated", "The approximate delivery window for order #{id} has changed."],
  delivery_exception_opened: ["Delivery exception", "A delivery exception was recorded for order #{id}."],
  delivery_exception_resolved: ["Delivery exception resolved", "A delivery exception for order #{id} was resolved."],
  delivery_exception_reopened: ["Delivery exception reopened", "A resolved delivery exception for order #{id} was reopened."],
  fulfillment_reassigned: ["Fulfillment responsibility updated", "The delivery fulfillment for order #{id} has a new responsible farmer."],
});

function parseJson(value, fallback) {
  try { return value ? JSON.parse(value) : fallback; } catch { return fallback; }
}

function orderLines(value) {
  const parsed = parseJson(value, []);
  const lines = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.items) ? parsed.items : [];
  return lines.filter((item) => item && Number.isSafeInteger(Number(item.productId ?? item.id))
      && Number(item.productId ?? item.id) > 0
      && Number.isSafeInteger(Number(item.qty ?? item.quantity))
      && Number(item.qty ?? item.quantity) > 0)
    .map((item) => ({
      ...item,
      productId: Number(item.productId ?? item.id),
      qty: Number(item.qty ?? item.quantity),
      farmerSnapshotPresent: Object.hasOwn(item, "farmerUserId"),
      farmerUserId: Number.isSafeInteger(Number(item.farmerUserId)) && Number(item.farmerUserId) > 0
        ? Number(item.farmerUserId)
        : null,
    }));
}

function safeTimestamp(now = new Date()) {
  const date = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(date.getTime())) throw new Error("Invalid order event timestamp");
  return date.toISOString().slice(0, 19).replace("T", " ");
}

function eventText(eventType, orderId) {
  const copy = NOTIFICATION_COPY[eventType] || ["Order update", "There is an update for order #{id}."];
  return { title: copy[0], body: copy[1].replaceAll("{id}", String(orderId)) };
}

async function recordOrderEvent(db, {
  eventKey,
  orderId,
  fulfillmentId = null,
  actorUserId = null,
  actorRole = "system",
  eventType,
  fromStatus = null,
  toStatus = null,
  details = {},
  recipients = [],
  now = new Date(),
} = {}) {
  if (typeof eventKey !== "string" || !eventKey || eventKey.length > 200) throw new Error("A bounded idempotency key is required for order events");
  const payload = JSON.stringify(details);
  // M23.7/M23.6.1: only an identical, already-processed event is a safe no-op.
  // An existing key with different content is a real conflict and must fail, and
  // a constraint violation must surface instead of being silently ignored.
  const existing = await get(db, `SELECT id,order_id,fulfillment_id,actor_user_id,actor_role,event_type,
      from_status,to_status,details_json FROM order_status_events WHERE event_key=?`, [eventKey]);
  if (existing) {
    const sameEvent = Number(existing.order_id) === Number(orderId)
      && (existing.fulfillment_id === null ? null : Number(existing.fulfillment_id))
        === (fulfillmentId === null || fulfillmentId === undefined ? null : Number(fulfillmentId))
      && (existing.actor_user_id === null ? null : Number(existing.actor_user_id))
        === (actorUserId === null || actorUserId === undefined ? null : Number(actorUserId))
      && existing.actor_role === actorRole
      && existing.event_type === eventType
      && (existing.from_status || null) === (fromStatus || null)
      && (existing.to_status || null) === (toStatus || null)
      && existing.details_json === payload;
    if (!sameEvent) {
      throw Object.assign(new Error("This order event key was already used with different content"), {
        code: "ORDER_EVENT_KEY_CONFLICT",
      });
    }
    return { eventId: Number(existing.id), notified: 0, duplicate: true };
  }
  const inserted = await run(db, `INSERT INTO order_status_events
    (event_key,order_id,fulfillment_id,actor_user_id,actor_role,event_type,from_status,to_status,details_json,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?)`,
  [eventKey, orderId, fulfillmentId, actorUserId, actorRole, eventType, fromStatus, toStatus, payload, safeTimestamp(now)]);
  const copy = eventText(eventType, orderId);
  const recipientIds = [...new Set(recipients.filter((id) => Number.isSafeInteger(Number(id)) && Number(id) > 0).map(Number))];
  if (!recipientIds.length) return { eventId: inserted.lastID, notified: 0 };
  const marks = recipientIds.map(() => "?").join(",");
  const users = await all(db, `SELECT u.id,u.email,u.email_verified,u.role,p.in_app_enabled,p.email_enabled
    FROM users u LEFT JOIN user_notification_preferences p ON p.user_id=u.id
    WHERE u.id IN (${marks}) AND u.status='active'`, recipientIds);
  let notified = 0;
  for (const user of users) {
    const inAppEnabled = user.in_app_enabled === undefined || user.in_app_enabled === null || Number(user.in_app_enabled) === 1;
    const emailEnabled = user.email_enabled === undefined || user.email_enabled === null || Number(user.email_enabled) === 1;
    if (emailEnabled && Number(user.email_verified) === 1 && typeof user.email === "string" && user.email) {
      const key = process.env.EMAIL_OUTBOX_ENCRYPTION_KEY;
      if (key) await enqueue(db, {
        to: user.email,
        category: "security_notification",
        subject: copy.title,
        body: `${copy.body}\n\nSign in to Farmer Store to review order details.`,
      });
    }
    if (inAppEnabled) {
      await run(db, `INSERT INTO user_notifications(user_id,order_id,event_key,event_type,title,body,created_at)
        VALUES(?,?,?,?,?,?,?)`,
      [user.id, orderId, eventKey, eventType, copy.title, copy.body, safeTimestamp(now)]);
      // The push job joins this transaction, so a rolled-back order update cannot
      // leave an orphan job behind. A missing VAPID configuration queues nothing and
      // is reported truthfully; the in-app notification above still succeeds.
      // The destination is derived from the trusted server-side role, never from
      // the request. Customers open the order, farmers their order queue and
      // administrators the oversight view.
      const role = user.role === "farmer" ? "farmer" : user.role === "admin" ? "admin" : "customer";
      await push.notifyPush(db, {
        userId: user.id, eventKey, eventType, title: copy.title, body: copy.body,
        orderId, audience: role, linkPath: require("./pushPolicy").linkPathFor(role, orderId), now,
      }).catch(() => {});
      notified += 1;
    }
  }
  return { eventId: inserted.lastID, notified };
}

async function createPaidOrderFulfillments(db, order, { now = new Date() } = {}) {
  if (!order || order.payment_status !== "paid") throw new Error("Verified payment is required before fulfillment is created");
  const lines = orderLines(order.items);
  if (!lines.length) throw new Error("A paid order must contain fulfillment lines");
  const groups = new Map();
  for (const line of lines) {
    const ownershipStatus = !line.farmerSnapshotPresent
      ? "legacy_unassigned"
      : line.farmerUserId === null ? "platform" : "verified";
    const key = ownershipStatus === "verified" ? `farmer:${line.farmerUserId}` : ownershipStatus;
    if (!groups.has(key)) groups.set(key, { farmerUserId: line.farmerUserId, ownershipStatus, items: [] });
    groups.get(key).items.push(line);
  }
  await recordOrderEvent(db, {
    eventKey: `order:${order.id}:payment-confirmed`,
    orderId: order.id,
    actorRole: "system",
    eventType: "order_confirmed",
    fromStatus: "pending_payment",
    toStatus: "confirmed",
    recipients: [Number(order.user_id)],
    now,
  });
  const fulfillments = [];
  for (const group of groups.values()) {
    const result = await run(db, `INSERT INTO order_fulfillments
      (order_id,farmer_user_id,status,items_snapshot_json,created_at,updated_at,ownership_status)
      VALUES(?,?,'confirmed',?,?,?,?)`,
    [order.id, group.farmerUserId, JSON.stringify(group.items), safeTimestamp(now), safeTimestamp(now), group.ownershipStatus]);
    const fulfillment = await get(db, "SELECT * FROM order_fulfillments WHERE id=?", [result.lastID]);
    fulfillments.push(fulfillment);
    const groupKey = group.ownershipStatus === "verified" ? `farmer:${group.farmerUserId}` : group.ownershipStatus;
    const quote = await get(db, "SELECT * FROM order_delivery_quotes WHERE order_id=? AND farmer_group_key=?", [order.id, groupKey]);
    if (quote) {
      await run(db, "INSERT INTO order_delivery_quote_fulfillments(quote_id,fulfillment_id,linked_at) VALUES(?,?,?)",
        [quote.id, fulfillment.id, safeTimestamp(now)]);
      if (quote.eta_earliest_duration_minutes !== null && quote.eta_latest_duration_minutes !== null) {
        const anchor = now instanceof Date ? now : new Date(now);
        const earliestAt = new Date(anchor.getTime() + Number(quote.eta_earliest_duration_minutes) * 60000).toISOString();
        const latestAt = new Date(anchor.getTime() + Number(quote.eta_latest_duration_minutes) * 60000).toISOString();
        await run(db, `INSERT INTO order_fulfillment_eta
          (fulfillment_id,earliest_at,latest_at,updated_by_user_id,updated_by_role,update_reason,updated_at)
          VALUES(?,?,?,NULL,'system','Verified payment confirmed; checkout estimate re-anchored.',?)`,
        [fulfillment.id, earliestAt, latestAt, safeTimestamp(now)]);
        await recordOrderEvent(db, {
          eventKey: `fulfillment:${fulfillment.id}:delivery-eta:published`,
          orderId: order.id,
          fulfillmentId: fulfillment.id,
          actorRole: "system",
          eventType: "delivery_eta_published",
          details: { earliestAt, latestAt, approximate: true, modelVersion: quote.model_version },
      recipients: [Number(order.user_id), fulfillment.responsible_farmer_user_id],
          now,
        });
      }
    }
    await recordOrderEvent(db, {
      eventKey: `fulfillment:${fulfillment.id}:confirmed`,
      orderId: order.id,
      fulfillmentId: fulfillment.id,
      actorRole: "system",
      eventType: "fulfillment_confirmed",
      toStatus: "confirmed",
      recipients: fulfillment.responsible_farmer_user_id ? [fulfillment.responsible_farmer_user_id] : [],
      now,
    });
  }
  return fulfillments;
}

async function restorePaidFulfillmentStock(db, fulfillment, now = new Date()) {
  const totals = new Map();
  for (const line of orderLines(fulfillment.items_snapshot_json)) {
    totals.set(line.productId, (totals.get(line.productId) || 0) + line.qty);
  }
  for (const [productId, quantity] of totals) {
    const result = await run(db, `UPDATE products
      SET quantity=quantity+?,
          available=CASE WHEN auto_sold_out=TRUE AND archived_at IS NULL AND approval_status='approved' THEN TRUE ELSE available END,
          auto_sold_out=CASE WHEN auto_sold_out=TRUE AND archived_at IS NULL AND approval_status='approved' THEN FALSE ELSE auto_sold_out END,
          updated_at=?
      WHERE id=?`,
    [quantity, safeTimestamp(now), productId]);
    if (result.changes !== 1) {
      const error = new Error("A cancelled fulfillment product is missing");
      error.code = "FULFILLMENT_PRODUCT_MISSING";
      error.productId = productId;
      error.orderId = fulfillment.order_id;
      throw error;
    }
  }
}

function fulfillmentRefundableMinor(fulfillment) {
  return orderLines(fulfillment.items_snapshot_json).reduce((sum, item) => {
    const subtotal = Number.isSafeInteger(Number(item.lineSubtotalMinor))
      ? Number(item.lineSubtotalMinor)
      : Math.round(Number(item.price) * 100) * item.qty;
    const discount = Number.isSafeInteger(Number(item.lineDiscountMinor)) ? Number(item.lineDiscountMinor) : 0;
    return sum + Math.max(0, subtotal - discount);
  }, 0);
}

async function remainingRefundableMinor(db, order) {
  const currency = order.currency || "INR";
  const [captured, refunded, reserved] = await Promise.all([
    get(db, `SELECT COALESCE(SUM(amount_minor),0) AS amount FROM payment_events
      WHERE order_id=? AND processing_outcome='applied' AND currency=?`, [order.id, currency]),
    get(db, "SELECT COALESCE(SUM(amount_minor),0) AS amount FROM payment_refund_events WHERE order_id=? AND currency=?", [order.id, currency]),
    get(db, `SELECT COALESCE(SUM(amount_minor),0) AS amount FROM order_refund_requests
      WHERE order_id=? AND status IN ('requested','under_review','approved','processing')`, [order.id]),
  ]);
  return Math.max(0, Number(captured?.amount || 0) - Number(refunded?.amount || 0) - Number(reserved?.amount || 0));
}

async function createRefundRequest(db, {
  order,
  fulfillment,
  requestedByUserId,
  source = "customer",
  actorRole,
  amountMinor,
  reason = null,
  idempotencyKey = null,
  now = new Date(),
} = {}) {
  if (!order || !fulfillment || Number(order.id) !== Number(fulfillment.order_id)) throw new Error("Refund request order and fulfillment do not match");
  if (!["paid", "refunded"].includes(order.payment_status)) throw Object.assign(new Error("A verified capture is required before requesting a refund"), { code: "REFUND_NOT_PAID" });
  let payloadHash = null;
  if (idempotencyKey !== null) {
    const payload = JSON.stringify({
      orderId: Number(order.id),
      fulfillmentId: Number(fulfillment.id),
      amountMinor: amountMinor === undefined ? null : amountMinor,
      reason: reason || null,
      source,
    });
    payloadHash = createHash("sha256").update(payload).digest("hex");
    const existing = await get(db, `SELECT * FROM order_refund_requests
      WHERE requested_by_user_id=? AND idempotency_key=? AND source='customer'`,
    [requestedByUserId, idempotencyKey]);
    if (existing) {
      if (existing.idempotency_payload_hash !== payloadHash) {
        throw Object.assign(new Error("This idempotency key was already used with a different refund request"), {
          code: "IDEMPOTENCY_KEY_REUSED",
        });
      }
      return { request: existing, replayed: true };
    }
  }
  const amount = amountMinor === undefined ? fulfillmentRefundableMinor(fulfillment) : amountMinor;
  if (!Number.isSafeInteger(amount) || amount < 1) throw Object.assign(new Error("Refund amount must be a positive number of minor currency units"), { code: "REFUND_AMOUNT_INVALID" });
  const currency = order.currency || "INR";
  const remaining = await remainingRefundableMinor(db, order);
  if (!Number.isSafeInteger(remaining) || amount > remaining || amount > fulfillmentRefundableMinor(fulfillment)) {
    throw Object.assign(new Error("Refund amount exceeds the remaining refundable balance"), { code: "REFUND_EXCEEDS_BALANCE" });
  }
  const stamp = safeTimestamp(now);
  const inserted = await run(db, `INSERT INTO order_refund_requests
    (order_id,fulfillment_id,requested_by_user_id,source,amount_minor,currency,reason,status,created_at,updated_at,
     idempotency_key,idempotency_payload_hash)
    VALUES(?,?,?,?,?,?,?,'requested',?,?,?,?)`,
  [order.id, fulfillment.id, requestedByUserId ?? null, source, amount, currency, reason, stamp, stamp,
    idempotencyKey, payloadHash]);
  await run(db, `INSERT INTO order_refund_request_events(event_key,refund_request_id,actor_user_id,actor_role,from_status,to_status,reason,created_at)
    VALUES(?,?,?, ?,NULL,'requested',?,?)`,
  [`refund:${inserted.lastID}:requested`, inserted.lastID, requestedByUserId ?? null,
    actorRole || (source === "customer" ? "customer" : source === "farmer_rejection" ? "farmer" : "system"), reason, stamp]);
  const admins = await all(db, "SELECT id FROM users WHERE role='admin' AND status='active'");
  await recordOrderEvent(db, {
    eventKey: `order:${order.id}:refund-requested:${inserted.lastID}`,
    orderId: order.id,
    fulfillmentId: fulfillment.id,
    actorUserId: requestedByUserId ?? null,
    actorRole: actorRole || (source === "customer" ? "customer" : "system"),
    eventType: "refund_requested",
    toStatus: "requested",
    recipients: [order.user_id, fulfillment.responsible_farmer_user_id, ...admins.map((row) => row.id)],
    now,
  });
  const request = await get(db, "SELECT * FROM order_refund_requests WHERE id=?", [inserted.lastID]);
  return idempotencyKey === null ? request : { request, replayed: false };
}

module.exports = {
  FULFILLMENT_TRANSITIONS,
  PICKUP_TRANSITIONS,
  transitionsFor,
  statusEventType,
  createPaidOrderFulfillments,
  createRefundRequest,
  fulfillmentRefundableMinor,
  orderLines,
  parseJson,
  recordOrderEvent,
  remainingRefundableMinor,
  restorePaidFulfillmentStock,
  safeTimestamp,
};
