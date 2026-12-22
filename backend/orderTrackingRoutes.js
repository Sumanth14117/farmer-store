"use strict";

const { createHash, randomUUID } = require("node:crypto");
const express = require("express");
const config = require("./config");
const { all, get, run, transaction } = require("./sqlite");
const { createWriteLimiter } = require("./writeLimits");
const { ORDER_STATUS, PAYMENT_STATUS } = require("./orderLifecycle");
const { decryptDeliveryPayload } = require("./deliveryLocationCrypto");
const { readOrderAddress } = require("./orderAddressCrypto");
const { describeDeliveryEta } = require("./etaTransparency");
const { readEtaConfiguration } = require("./deliveryModel");
const {
  ACTIVE_FULFILLMENT_STATUSES,
  appendExceptionEvent,
  exceptionEventKey,
  listDeliveryExceptions,
  loadDeliveryExceptionDetail,
  parseExceptionQuery,
  stateOf,
} = require("./deliveryExceptionService");
const authSessions = require("./authSessions");
const securityMode = require("./securityMode");
const {
  FULFILLMENT_TRANSITIONS,
  transitionsFor,
  statusEventType,
  createRefundRequest,
  fulfillmentRefundableMinor,
  orderLines,
  parseJson,
  recordOrderEvent,
  remainingRefundableMinor,
  restorePaidFulfillmentStock,
  safeTimestamp,
} = require("./orderTrackingService");

const FULFILLMENT_STATES = new Set(Object.keys(FULFILLMENT_TRANSITIONS));
const REFUND_TRANSITIONS = Object.freeze({
  requested: new Set(["under_review", "rejected"]),
  under_review: new Set(["approved", "rejected"]),
  approved: new Set(["processing", "rejected"]),
  processing: new Set(["failed"]),
  rejected: new Set(),
  completed: new Set(),
  failed: new Set(),
});

function validId(value) {
  return typeof value === "string" && /^[1-9]\d{0,14}$/.test(value) ? Number(value) : null;
}

function onlyKeys(body, allowed) {
  if (body === undefined || body === null) return allowed.length === 0;
  return body && typeof body === "object" && !Array.isArray(body)
    && Object.keys(body).every((key) => allowed.includes(key));
}

function optionalReason(value) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || value.trim().length > 500) return undefined;
  return value.trim() || null;
}

function meaningfulAssignmentReason(value) {
  if (typeof value !== "string") return null;
  const reason = value.trim().replace(/\s+/g, " ");
  if (reason.length < 10 || reason.length > 500 || reason.replace(/[^\p{L}\p{N}]/gu, "").length < 6
    || /^(?:n\/?a|none|test|reason|other|reassign)$/i.test(reason)) return null;
  return reason;
}

function optionalExceptionNote(value) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") return undefined;
  const note = value.trim();
  if (note.length < 1 || note.length > 500) return undefined;
  return note;
}

function requiredExceptionNote(value) {
  if (typeof value !== "string") return null;
  const note = value.trim();
  if (note.length < 2 || note.length > 500) return null;
  return note;
}

function validRequestId(value) {
  if (value === undefined || value === null || value === "") return null;
  return typeof value === "string" && /^[A-Za-z0-9_-]{8,100}$/.test(value) ? value : undefined;
}

async function fulfillmentSelectedMethod(db, fulfillmentId) {
  const row = await get(db, `SELECT q.selected_method FROM order_delivery_quote_fulfillments qf
    JOIN order_delivery_quotes q ON q.id=qf.quote_id WHERE qf.fulfillment_id=? ORDER BY q.id LIMIT 1`, [fulfillmentId]);
  return row?.selected_method || null;
}

function requireCsrf(db) {
  return async (req, res, next) => {
    try {
      if (securityMode.testSecurityBypass || await authSessions.ensureCsrf(req, res, db)) return next();
      return res.status(403).json({ error: "CSRF validation failed" });
    } catch {
      return res.status(403).json({ error: "CSRF validation failed" });
    }
  };
}

async function deliveryReassignmentContext(db, fulfillmentId) {
  const row = await get(db, `SELECT f.id,f.order_id,f.responsible_farmer_user_id,f.status,
      o.user_id,o.payment_status,o.address,o.order_address_ciphertext,o.order_address_nonce,
      o.order_address_authentication_tag,o.order_address_format_version,o.order_address_key_version,
      q.selected_method
    FROM order_fulfillments f JOIN orders o ON o.id=f.order_id
    LEFT JOIN order_delivery_quote_fulfillments qf ON qf.fulfillment_id=f.id
    LEFT JOIN order_delivery_quotes q ON q.id=qf.quote_id
    WHERE f.id=?`, [fulfillmentId]);
  if (!row) return { notFound: true };
  if (row.payment_status !== PAYMENT_STATUS.PAID
    || !["confirmed", "processing", "packed", "dispatched", "in_transit", "out_for_delivery"].includes(row.status)) {
    return { conflict: "Only an active, paid fulfillment can be reassigned" };
  }
  if (row.selected_method !== "delivery") return { conflict: "Only a quoted delivery fulfillment can be reassigned" };
  let address;
  try { address = readOrderAddress(row, { expectedOrderId: row.order_id }); } catch { return { conflict: "The immutable destination PIN is unavailable for eligibility verification" }; }
  const destinationPin = typeof address?.pincode === "string" ? address.pincode.trim() : "";
  if (!/^\d{6}$/.test(destinationPin)) return { conflict: "The immutable destination PIN is unavailable for eligibility verification" };
  return { row, destinationPin };
}

async function eligibleDeliveryFarmer(db, farmerUserId, destinationPin) {
  return get(db, `SELECT u.id,u.name,COALESCE(NULLIF(a.farm_name,''),u.name) AS farm_name
    FROM users u JOIN farmer_applications a ON a.user_id=u.id
    JOIN farmer_delivery_profiles p ON p.farmer_user_id=u.id
    WHERE u.id=? AND u.role='farmer' AND u.status='active' AND a.status='approved'
      AND p.configured=TRUE AND p.delivery_enabled=TRUE AND p.coverage_mode='pincode'
      AND p.delivery_location_consent=TRUE
      AND EXISTS (SELECT 1 FROM farmer_delivery_pincodes fp
        WHERE fp.farmer_user_id=u.id AND fp.pin_code=?)`, [farmerUserId, destinationPin]);
}

function customerItem(item) {
  return {
    productId: item.productId,
    name: String(item.name || "Item"),
    price: Number(item.price),
    qty: item.qty,
    lineSubtotalMinor: Number.isSafeInteger(Number(item.lineSubtotalMinor)) ? Number(item.lineSubtotalMinor) : null,
    lineDiscountMinor: Number.isSafeInteger(Number(item.lineDiscountMinor)) ? Number(item.lineDiscountMinor) : 0,
  };
}

function fulfillmentItems(fulfillment) {
  return orderLines(fulfillment.items_snapshot_json).map(customerItem);
}

// Farmer-visible history uses the same authoritative events as customer tracking.
// Only order-relevant detail keys are passed through; internal audit metadata is
// never returned to a farmer.
const FARMER_EVENT_DETAIL_KEYS = new Set(["note", "reason", "earliestAt", "latestAt", "approximate", "modelVersion"]);
function farmerEventDetails(value) {
  const parsed = parseJson(value, {});
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const output = {};
  for (const key of Object.keys(parsed)) {
    if (!FARMER_EVENT_DETAIL_KEYS.has(key)) continue;
    const entry = parsed[key];
    if (typeof entry === "string") output[key] = entry.slice(0, 300);
    else if (typeof entry === "number" || typeof entry === "boolean" || entry === null) output[key] = entry;
  }
  return output;
}

// Customer-visible event details use an allowlist, matching the farmer/admin
// projections. Internal audit metadata and actor identifiers never reach customers.
const CUSTOMER_EVENT_DETAIL_KEYS = new Set(["note", "reason", "resolution", "earliestAt", "latestAt", "approximate", "modelVersion"]);
function customerEventDetails(value) {
  const parsed = parseJson(value, {});
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const output = {};
  for (const key of Object.keys(parsed)) {
    if (!CUSTOMER_EVENT_DETAIL_KEYS.has(key)) continue;
    const entry = parsed[key];
    if (typeof entry === "string") output[key] = entry.slice(0, 300);
    else if (typeof entry === "number" || typeof entry === "boolean" || entry === null) output[key] = entry;
  }
  return output;
}

function aggregateFulfillmentStatus(order, fulfillments) {
  if (!fulfillments.length) return order.status;
  const statuses = fulfillments.map((entry) => entry.status);
  if (statuses.every((status) => status === "delivered")) return "delivered";
  if (statuses.every((status) => ["cancelled", "rejected"].includes(status))) return "cancelled";
  if (statuses.some((status) => ["cancelled", "rejected"].includes(status))) return "partially_fulfilled";
  const sequence = ["confirmed", "processing", "packed", "dispatched", "in_transit", "out_for_delivery", "delivered"];
  return sequence[Math.min(...statuses.map((status) => sequence.indexOf(status)).filter((index) => index >= 0))] || order.status;
}

function customerOrder(order) {
  return {
    id: Number(order.id),
    status: order.status,
    paymentStatus: order.payment_status,
    currency: order.currency || "INR",
    total: Number(order.total),
    subtotalMinor: Number(order.subtotal_minor ?? Math.round(Number(order.total) * 100)),
    discountMinor: Number(order.discount_minor || 0),
    couponCode: order.coupon_code_snapshot || null,
    couponSnapshot: parseJson(order.coupon_snapshot_json, null),
    items: orderLines(order.items).map(customerItem),
    address: readOrderAddress(order, { expectedOrderId: order.id }),
    createdAt: order.created_at,
    paidAt: order.paid_at,
    legacy: Number(order.legacy) === 1,
    canCancel: order.status === ORDER_STATUS.PENDING_PAYMENT
      && order.payment_status === PAYMENT_STATUS.PENDING
      && Number(order.legacy) === 0
      && Number(order.inventory_reserved) === 1,
  };
}

async function loadCustomerTracking(db, order) {
  const fulfillments = await all(db, "SELECT * FROM order_fulfillments WHERE order_id=? ORDER BY id", [order.id]);
  const deliveryRows = await all(db, `SELECT q.id AS quote_id,q.selected_method,q.coverage_result,
      q.distance_meters_rounded,q.eta_earliest_at AS quoted_earliest_at,q.eta_latest_at AS quoted_latest_at,
      q.model_version,q.quoted_at,q.pickup_payload_ciphertext,q.pickup_payload_nonce,q.pickup_payload_tag,q.key_version,
      qf.fulfillment_id,f.status AS fulfillment_status,e.earliest_at,e.latest_at,e.updated_by_role,e.updated_at AS eta_updated_at,
      (SELECT se.id FROM order_status_events se WHERE se.fulfillment_id=qf.fulfillment_id
        AND se.event_type IN ('delivery_eta_published','delivery_eta_updated') ORDER BY se.id DESC LIMIT 1) AS eta_event_id,
      (SELECT se.created_at FROM order_status_events se WHERE se.fulfillment_id=qf.fulfillment_id
        AND se.event_type IN ('farmer_accepted','processing_started','packed','dispatched','in_transit','out_for_delivery','delivered') ORDER BY se.id DESC LIMIT 1) AS progress_at,
      (SELECT se.id FROM order_status_events se WHERE se.fulfillment_id=qf.fulfillment_id
        AND se.event_type IN ('farmer_accepted','processing_started','packed','dispatched','in_transit','out_for_delivery','delivered') ORDER BY se.id DESC LIMIT 1) AS progress_event_id,
      COALESCE((SELECT se.created_at FROM order_status_events se WHERE se.fulfillment_id=qf.fulfillment_id
        AND se.event_type IN ('fulfillment_reassigned','fulfillment_assigned') ORDER BY se.id DESC LIMIT 1),
        (SELECT MAX(re.created_at) FROM order_fulfillment_responsibility_events re WHERE re.fulfillment_id=qf.fulfillment_id)) AS responsibility_changed_at,
      (SELECT se.id FROM order_status_events se WHERE se.fulfillment_id=qf.fulfillment_id
        AND se.event_type IN ('fulfillment_reassigned','fulfillment_assigned') ORDER BY se.id DESC LIMIT 1) AS responsibility_event_id,
      (SELECT se.created_at FROM order_status_events se WHERE se.fulfillment_id=qf.fulfillment_id
        AND se.event_type IN ('delivery_exception_opened','delivery_exception_resolved') ORDER BY se.id DESC LIMIT 1) AS exception_at,
      (SELECT se.id FROM order_status_events se WHERE se.fulfillment_id=qf.fulfillment_id
        AND se.event_type IN ('delivery_exception_opened','delivery_exception_resolved') ORDER BY se.id DESC LIMIT 1) AS exception_event_id,
      (SELECT COUNT(*) FROM order_delivery_exceptions de WHERE de.fulfillment_id=qf.fulfillment_id AND de.status='open') AS open_exception_count
    FROM order_delivery_quotes q
    LEFT JOIN order_delivery_quote_fulfillments qf ON qf.quote_id=q.id
    LEFT JOIN order_fulfillments f ON f.id=qf.fulfillment_id
    LEFT JOIN order_fulfillment_eta e ON e.fulfillment_id=qf.fulfillment_id
    WHERE q.order_id=? ORDER BY q.id`, [order.id]);
  const deliveryByFulfillment = new Map(deliveryRows.filter((row) => row.fulfillment_id)
    .map((row) => [Number(row.fulfillment_id), row]));
  const farmerRows = fulfillments.length
    ? await all(db, `SELECT f.id AS fulfillment_id, COALESCE(NULLIF(TRIM(a.farm_name),''),'') AS farm_name
        FROM order_fulfillments f
        LEFT JOIN farmer_applications a ON a.user_id=COALESCE(f.responsible_farmer_user_id,f.farmer_user_id)
        WHERE f.order_id=?`, [order.id])
    : [];
  const farmerByFulfillment = new Map(farmerRows.map((row) => [Number(row.fulfillment_id), row.farm_name || null]));
  const exceptionRows = await all(db, `SELECT id,fulfillment_id,status,reason,resolution,created_at,updated_at,resolved_at
    FROM order_delivery_exceptions WHERE order_id=? ORDER BY created_at,id`, [order.id]);
  const exceptionsByFulfillment = new Map();
  for (const row of exceptionRows) {
    const id = Number(row.fulfillment_id);
    const list = exceptionsByFulfillment.get(id) || [];
    list.push({
      id: Number(row.id),
      state: row.status,
      reason: String(row.reason || "").slice(0, 500),
      resolution: row.resolution ? String(row.resolution).slice(0, 500) : null,
      openedAt: row.created_at,
      updatedAt: row.updated_at,
      resolvedAt: row.resolved_at || null,
    });
    exceptionsByFulfillment.set(id, list);
  }
  const events = await all(db, `SELECT id,event_key,fulfillment_id,event_type,from_status,to_status,details_json,created_at
    FROM order_status_events WHERE order_id=? ORDER BY created_at,id`, [order.id]);
  const cancellations = await all(db, `SELECT c.id,c.fulfillment_id,c.reason,c.status,c.decision_reason,
      c.decided_by_role,c.created_at,c.updated_at,c.decided_at
    FROM order_cancellation_requests c WHERE c.order_id=? ORDER BY c.created_at,c.id`, [order.id]);
  const refunds = await all(db, `SELECT r.id,r.fulfillment_id,r.amount_minor,r.currency,r.reason,r.status,
      r.decision_reason,r.created_at,r.updated_at,r.completed_at
    FROM order_refund_requests r WHERE r.order_id=? ORDER BY r.created_at,r.id`, [order.id]);
  const cancellationEvents = cancellations.length
    ? await all(db, `SELECT e.request_id,e.event_type,e.reason,e.created_at
        FROM order_cancellation_events e JOIN order_cancellation_requests c ON c.id=e.request_id
        WHERE c.order_id=? ORDER BY e.created_at,e.id`, [order.id])
    : [];
  const refundEvents = refunds.length
    ? await all(db, `SELECT e.refund_request_id,e.from_status,e.to_status,e.reason,e.created_at
        FROM order_refund_request_events e JOIN order_refund_requests r ON r.id=e.refund_request_id
        WHERE r.order_id=? ORDER BY e.created_at,e.id`, [order.id])
    : [];
  return {
    order: customerOrder(order),
    trackingStatus: aggregateFulfillmentStatus(order, fulfillments),
    events: events.map(({ details_json, event_key, ...event }) => ({ ...event, details: customerEventDetails(details_json) })),
    fulfillments: fulfillments.map((fulfillment) => ({
      id: Number(fulfillment.id),
      status: fulfillment.status,
      acceptedAt: fulfillment.accepted_at,
      dispatchedAt: fulfillment.dispatched_at,
      deliveredAt: fulfillment.delivered_at,
      createdAt: fulfillment.created_at,
      updatedAt: fulfillment.updated_at,
      items: fulfillmentItems(fulfillment),
      farmer: { displayName: farmerByFulfillment.get(Number(fulfillment.id)) || null },
      delivery: customerDeliverySummary(deliveryByFulfillment.get(Number(fulfillment.id)), exceptionsByFulfillment.get(Number(fulfillment.id)) || []),
    })),
    deliveryQuotes: deliveryRows.filter((row) => !row.fulfillment_id).map(customerDeliverySummary),
    cancellationRequests: cancellations,
    cancellationEvents,
    refundRequests: refunds,
    refundEvents,
  };
}

function customerDeliverySummary(row, exceptions = []) {
  if (!row) return null;
  let pickupDetails = null;
  if (row.selected_method === "pickup" && row.pickup_payload_ciphertext) {
    pickupDetails = decryptDeliveryPayload({
      keyVersion: row.key_version,
      nonce: row.pickup_payload_nonce,
      ciphertext: row.pickup_payload_ciphertext,
      authenticationTag: row.pickup_payload_tag,
    }, { purpose: "order-pickup" });
  }
  const earliestAt = row.earliest_at || row.quoted_earliest_at || null;
  const latestAt = row.latest_at || row.quoted_latest_at || null;
  const eta = describeDeliveryEta({
    method: row.selected_method, earliestAt, latestAt,
    updatedAt: row.eta_updated_at || null, quotedAt: row.quoted_at || null,
    updatedByRole: row.updated_by_role || null, modelVersion: row.model_version || null,
    currentModelVersion: readEtaConfiguration().enabled ? readEtaConfiguration().modelVersion : null,
    fulfillmentStatus: row.fulfillment_status || null,
    progressAt: row.progress_at || null, responsibilityChangedAt: row.responsibility_changed_at || null,
    etaEventId: row.eta_event_id, progressEventId: row.progress_event_id,
    responsibilityEventId: row.responsibility_event_id,
    exceptionAt: row.exception_at || null, exceptionEventId: row.exception_event_id,
    openExceptionCount: Number(row.open_exception_count || 0),
  });
  return {
    method: row.selected_method,
    coverage: row.coverage_result,
    distanceMeters: row.distance_meters_rounded === null ? null : Number(row.distance_meters_rounded),
    distanceType: row.distance_meters_rounded === null ? null : "straight-line",
    earliestAt, latestAt,
    etaApproximate: Boolean(earliestAt),
    etaUpdatedAt: row.eta_updated_at || null,
    etaUpdatedBy: row.updated_by_role || null,
    modelVersion: row.model_version || null,
    etaState: eta.state, etaSource: eta.source,
    etaLastUpdatedAt: eta.lastUpdatedAt || null,
    etaStaleReason: eta.staleReason || null,
    pickupDetails,
    exceptions: Array.isArray(exceptions) ? exceptions : [],
  };
}

function installIdentity(router, auth, role) {
  router.use(auth);
  router.use((req, res, next) => {
    if (!req.user?.email_verified) return res.status(403).json({ error: "Email verification required" });
    if (role && req.user?.role !== role) return res.status(403).json({ error: `${role} access required` });
    next();
  });
  router.use((_req, res, next) => { res.set("Cache-Control", "no-store"); next(); });
}

function createCustomerOrderTrackingRouter({ db, auth }) {
  const router = express.Router();
  const writeLimit = createWriteLimiter({ name: "order tracking requests", max: config.orderCancelRateLimitMax, windowMs: config.orderRateLimitWindowMs, maxBuckets: config.rateLimitMaxBuckets });
  installIdentity(router, auth, "customer");

  router.get("/orders/:id", async (req, res) => {
    const id = validId(req.params.id);
    if (!id) return res.status(400).json({ error: "Invalid order ID" });
    try {
      const order = await get(db, "SELECT * FROM orders WHERE id=? AND user_id=?", [id, req.user.id]);
      if (!order) return res.status(404).json({ error: "Order not found" });
      return res.json(await loadCustomerTracking(db, order));
    } catch {
      return res.status(500).json({ error: "Unable to load order tracking" });
    }
  });

  router.post("/orders/:id/pickup-confirm", writeLimit, async (req, res) => {
    const id = validId(req.params.id);
    const fulfillmentId = validId(String(req.body?.fulfillmentId ?? ""));
    if (!id || !fulfillmentId || !onlyKeys(req.body, ["fulfillmentId"])) {
      return res.status(400).json({ error: "Provide a fulfillment ID to confirm pickup collection" });
    }
    try {
      const outcome = await transaction(db, async () => {
        const order = await get(db, "SELECT * FROM orders WHERE id=? AND user_id=?", [id, req.user.id]);
        if (!order) return { notFound: true };
        const fulfillment = await get(db, "SELECT * FROM order_fulfillments WHERE id=? AND order_id=?", [fulfillmentId, id]);
        if (!fulfillment) return { notFound: true };
        const method = await fulfillmentSelectedMethod(db, fulfillmentId);
        if (method !== "pickup") return { conflict: "Only pickup fulfillments can be confirmed this way" };
        if (order.payment_status !== PAYMENT_STATUS.PAID) return { conflict: "Verified payment is required before pickup collection" };
        if (fulfillment.status === "delivered") return { fulfillment, replayed: true };
        if (fulfillment.status !== "packed") return { conflict: "This pickup order is not ready for collection yet" };
        const stamp = safeTimestamp();
        const updated = await run(db, `UPDATE order_fulfillments SET status='delivered',delivered_at=?,updated_at=?
          WHERE id=? AND status='packed'`, [stamp, stamp, fulfillmentId]);
        if (updated.changes !== 1) return { conflict: "The pickup changed; reload and try again" };
        await recordOrderEvent(db, {
          eventKey: `fulfillment:${fulfillmentId}:pickup-collected:customer`,
          orderId: id,
          fulfillmentId,
          actorUserId: req.user.id,
          actorRole: "customer",
          eventType: "pickup_collected",
          fromStatus: "packed",
          toStatus: "delivered",
          details: { confirmedBy: "customer" },
          recipients: [order.user_id, fulfillment.responsible_farmer_user_id],
          now: stamp,
        });
        const remaining = await get(db, "SELECT COUNT(*) AS count FROM order_fulfillments WHERE order_id=? AND status!='delivered'", [order.id]);
        if (Number(remaining?.count) === 0) {
          await run(db, "UPDATE orders SET status='fulfilled',fulfilled_at=? WHERE id=? AND status='confirmed' AND payment_status='paid'", [stamp, order.id]);
        }
        return { fulfillment: await get(db, "SELECT * FROM order_fulfillments WHERE id=?", [fulfillmentId]) };
      });
      if (outcome.notFound) return res.status(404).json({ error: "Order or fulfillment not found" });
      if (outcome.conflict) return res.status(409).json({ error: outcome.conflict });
      return res.json({ fulfillment: { id: fulfillmentId, status: outcome.fulfillment.status, deliveredAt: outcome.fulfillment.delivered_at }, replayed: Boolean(outcome.replayed) });
    } catch {
      return res.status(500).json({ error: "Unable to confirm pickup collection" });
    }
  });

  router.post("/orders/:id/cancellation-requests", writeLimit, async (req, res) => {
    const id = validId(req.params.id);
    const reason = optionalReason(req.body?.reason);
    const fulfillmentId = validId(String(req.body?.fulfillmentId ?? ""));
    if (!id || !fulfillmentId || reason === undefined || !onlyKeys(req.body, ["fulfillmentId", "reason"])) {
      return res.status(400).json({ error: "Provide a fulfillment ID and an optional reason of at most 500 characters" });
    }
    try {
      const outcome = await transaction(db, async () => {
        const order = await get(db, "SELECT * FROM orders WHERE id=? AND user_id=?", [id, req.user.id]);
        if (!order) return { notFound: true };
        if (order.payment_status !== PAYMENT_STATUS.PAID) return { conflict: "Cancellation requests require a verified payment" };
        const fulfillment = await get(db, "SELECT * FROM order_fulfillments WHERE id=? AND order_id=?", [fulfillmentId, id]);
        if (!fulfillment) return { notFound: true };
        if (!["confirmed", "processing", "packed"].includes(fulfillment.status)) return { conflict: "This fulfillment can no longer be cancelled" };
        const existing = await get(db, "SELECT * FROM order_cancellation_requests WHERE fulfillment_id=? AND status='pending'", [fulfillmentId]);
        if (existing) return { request: existing, replayed: true };
        const stamp = safeTimestamp();
        const inserted = await run(db, `INSERT INTO order_cancellation_requests
          (order_id,fulfillment_id,customer_user_id,reason,status,created_at,updated_at)
          VALUES(?,?,?,?,'pending',?,?)`,
        [id, fulfillmentId, req.user.id, reason, stamp, stamp]);
        await run(db, `INSERT INTO order_cancellation_events(event_key,request_id,actor_user_id,actor_role,event_type,reason,created_at)
          VALUES(?,?,?,'customer','requested',?,?)`,
        [`cancellation:${inserted.lastID}:requested`, inserted.lastID, req.user.id, reason, stamp]);
        await recordOrderEvent(db, {
          eventKey: `order:${id}:cancellation-request:${inserted.lastID}`,
          orderId: id,
          fulfillmentId,
          actorUserId: req.user.id,
          actorRole: "customer",
          eventType: "cancellation_requested",
          fromStatus: fulfillment.status,
          toStatus: "pending",
          recipients: [req.user.id, fulfillment.responsible_farmer_user_id],
          now: stamp,
        });
        return { request: await get(db, "SELECT * FROM order_cancellation_requests WHERE id=?", [inserted.lastID]) };
      });
      if (outcome.notFound) return res.status(404).json({ error: "Order or fulfillment not found" });
      if (outcome.conflict) return res.status(409).json({ error: outcome.conflict });
      return res.status(outcome.replayed ? 200 : 201).json({ request: outcome.request, replayed: Boolean(outcome.replayed) });
    } catch {
      return res.status(500).json({ error: "Unable to submit cancellation request" });
    }
  });

  router.post("/orders/:id/refund-requests", writeLimit, async (req, res) => {
    const id = validId(req.params.id);
    const fulfillmentId = validId(String(req.body?.fulfillmentId ?? ""));
    const reason = optionalReason(req.body?.reason);
    const amountMinor = req.body?.amountMinor;
    const idempotencyKey = req.get("Idempotency-Key");
    if (!id || !fulfillmentId || reason === undefined
      || typeof idempotencyKey !== "string" || !/^[A-Za-z0-9._:-]{16,128}$/.test(idempotencyKey)
      || (amountMinor !== undefined && (!Number.isSafeInteger(amountMinor) || amountMinor < 1))
      || !onlyKeys(req.body, ["fulfillmentId", "amountMinor", "reason"])) {
      return res.status(400).json({ error: "Provide a valid idempotency key, fulfillment ID, positive amount in minor units, and optional reason" });
    }
    try {
      const refund = await transaction(db, async () => {
        const order = await get(db, "SELECT * FROM orders WHERE id=? AND user_id=?", [id, req.user.id]);
        if (!order) return { notFound: true };
        const fulfillment = await get(db, "SELECT * FROM order_fulfillments WHERE id=? AND order_id=?", [fulfillmentId, id]);
        if (!fulfillment) return { notFound: true };
        const request = await createRefundRequest(db, {
          order,
          fulfillment,
          requestedByUserId: req.user.id,
          source: "customer",
          amountMinor,
          reason,
          idempotencyKey,
        });
        return request?.request ? request : { request, replayed: false };
      });
      if (refund.notFound) return res.status(404).json({ error: "Order or fulfillment not found" });
      return res.status(refund.replayed ? 200 : 201).json({ request: refund.request, replayed: Boolean(refund.replayed) });
    } catch (error) {
      if (["REFUND_NOT_PAID", "REFUND_AMOUNT_INVALID", "REFUND_EXCEEDS_BALANCE", "IDEMPOTENCY_KEY_REUSED"].includes(error.code)) {
        return res.status(409).json({ error: error.message });
      }
      return res.status(500).json({ error: "Unable to submit refund request" });
    }
  });
  return router;
}

function farmerFulfillmentPayload(row) {
  const address = readOrderAddress(row, { expectedOrderId: row.order_id });
  let pickupDetails = null;
  if (row.delivery_method === "pickup" && row.pickup_payload_ciphertext) {
    pickupDetails = decryptDeliveryPayload({
      keyVersion: row.key_version,
      nonce: row.pickup_payload_nonce,
      ciphertext: row.pickup_payload_ciphertext,
      authenticationTag: row.pickup_payload_tag,
    }, { purpose: "order-pickup" });
  }
  const eta = describeDeliveryEta({
    method: row.delivery_method, earliestAt: row.eta_earliest_at || null, latestAt: row.eta_latest_at || null,
    updatedAt: row.eta_updated_at || null, quotedAt: row.eta_quoted_at || null,
    updatedByRole: row.eta_updated_by_role || null, modelVersion: row.eta_model_version || null,
    currentModelVersion: readEtaConfiguration().enabled ? readEtaConfiguration().modelVersion : null,
    fulfillmentStatus: row.fulfillment_status,
    progressAt: row.progress_at || null, responsibilityChangedAt: row.responsibility_changed_at || null,
    etaEventId: row.eta_event_id, progressEventId: row.progress_event_id,
    responsibilityEventId: row.responsibility_event_id,
    exceptionAt: row.exception_at || null, exceptionEventId: row.exception_event_id,
    openExceptionCount: Number(row.open_exception_count || 0),
  });
  return {
    fulfillment: {
      id: Number(row.fulfillment_id),
      status: row.fulfillment_status,
      ownershipStatus: row.ownership_status,
      acceptedAt: row.accepted_at,
      dispatchedAt: row.dispatched_at,
      deliveredAt: row.delivered_at,
      createdAt: row.fulfillment_created_at,
      updatedAt: row.fulfillment_updated_at,
      delivery: row.delivery_method ? {
        method: row.delivery_method,
        coverage: row.delivery_coverage,
        distanceMeters: row.distance_meters_rounded === null ? null : Number(row.distance_meters_rounded),
        distanceType: row.distance_meters_rounded === null ? null : "straight-line",
        earliestAt: row.eta_earliest_at || null,
        latestAt: row.eta_latest_at || null,
        etaApproximate: Boolean(row.eta_earliest_at),
        etaUpdatedAt: row.eta_updated_at || null,
        etaUpdatedBy: row.eta_updated_by_role || null,
        modelVersion: row.eta_model_version || null,
        etaState: eta.state, etaSource: eta.source,
        etaLastUpdatedAt: eta.lastUpdatedAt || null,
        etaStaleReason: eta.staleReason || null,
        pickupDetails,
      } : null,
    },
    order: {
      id: Number(row.order_id),
      status: row.order_status,
      paymentStatus: row.payment_status,
      createdAt: row.order_created_at,
      paidAt: row.paid_at,
      address: {
        name: typeof address.name === "string" ? address.name : "",
        street: typeof address.street === "string" ? address.street : "",
        city: typeof address.city === "string" ? address.city : "",
        pincode: typeof address.pincode === "string" ? address.pincode : "",
      },
    },
    items: orderLines(row.items_snapshot_json).map(customerItem),
  };
}

async function getFarmerFulfillment(db, fulfillmentId, farmerId) {
  return get(db, `SELECT f.id AS fulfillment_id,f.status AS fulfillment_status,f.items_snapshot_json,
      f.accepted_at,f.dispatched_at,f.delivered_at,f.created_at AS fulfillment_created_at,
      f.updated_at AS fulfillment_updated_at,o.id AS order_id,o.status AS order_status,
      o.payment_status,o.created_at AS order_created_at,o.paid_at,o.address,
      o.order_address_ciphertext,o.order_address_nonce,o.order_address_authentication_tag,
      o.order_address_format_version,o.order_address_key_version,
      q.selected_method AS delivery_method,q.coverage_result AS delivery_coverage,
      q.pickup_payload_ciphertext,q.pickup_payload_nonce,q.pickup_payload_tag,q.key_version,
      q.distance_meters_rounded,q.quoted_at AS eta_quoted_at,q.model_version AS eta_model_version,
      e.earliest_at AS eta_earliest_at,e.latest_at AS eta_latest_at,
      e.updated_by_role AS eta_updated_by_role,e.updated_at AS eta_updated_at,
      (SELECT se.id FROM order_status_events se WHERE se.fulfillment_id=f.id
        AND se.event_type IN ('delivery_eta_published','delivery_eta_updated') ORDER BY se.id DESC LIMIT 1) AS eta_event_id,
      (SELECT se.created_at FROM order_status_events se WHERE se.fulfillment_id=f.id
        AND se.event_type IN ('farmer_accepted','processing_started','packed','dispatched','in_transit','out_for_delivery','delivered') ORDER BY se.id DESC LIMIT 1) AS progress_at,
      (SELECT se.id FROM order_status_events se WHERE se.fulfillment_id=f.id
        AND se.event_type IN ('farmer_accepted','processing_started','packed','dispatched','in_transit','out_for_delivery','delivered') ORDER BY se.id DESC LIMIT 1) AS progress_event_id,
      COALESCE((SELECT se.created_at FROM order_status_events se WHERE se.fulfillment_id=f.id
        AND se.event_type IN ('fulfillment_reassigned','fulfillment_assigned') ORDER BY se.id DESC LIMIT 1),
        (SELECT MAX(re.created_at) FROM order_fulfillment_responsibility_events re WHERE re.fulfillment_id=f.id)) AS responsibility_changed_at,
      (SELECT se.id FROM order_status_events se WHERE se.fulfillment_id=f.id
        AND se.event_type IN ('fulfillment_reassigned','fulfillment_assigned') ORDER BY se.id DESC LIMIT 1) AS responsibility_event_id,
      (SELECT se.created_at FROM order_status_events se WHERE se.fulfillment_id=f.id
        AND se.event_type IN ('delivery_exception_opened','delivery_exception_resolved') ORDER BY se.id DESC LIMIT 1) AS exception_at,
      (SELECT se.id FROM order_status_events se WHERE se.fulfillment_id=f.id
        AND se.event_type IN ('delivery_exception_opened','delivery_exception_resolved') ORDER BY se.id DESC LIMIT 1) AS exception_event_id,
      (SELECT COUNT(*) FROM order_delivery_exceptions de WHERE de.fulfillment_id=f.id AND de.status='open') AS open_exception_count
    FROM order_fulfillments f JOIN orders o ON o.id=f.order_id
    LEFT JOIN order_delivery_quote_fulfillments qf ON qf.fulfillment_id=f.id
    LEFT JOIN order_delivery_quotes q ON q.id=qf.quote_id
    LEFT JOIN order_fulfillment_eta e ON e.fulfillment_id=f.id
    WHERE f.id=? AND f.responsible_farmer_user_id=?`, [fulfillmentId, farmerId]);
}

async function recordFulfillmentStatus(db, { fulfillment, order, nextStatus, actorUserId, actorRole, eventKey, now, details = {}, method = null }) {
  const stamp = safeTimestamp(now);
  const eventType = statusEventType(nextStatus, method);
  const updated = await run(db, `UPDATE order_fulfillments SET status=?,
      dispatched_at=CASE WHEN ?='dispatched' THEN ? ELSE dispatched_at END,
      delivered_at=CASE WHEN ?='delivered' THEN ? ELSE delivered_at END,
      updated_at=?
    WHERE id=? AND status=?`,
  [nextStatus, nextStatus, stamp, nextStatus, stamp, stamp, fulfillment.id, fulfillment.status]);
  if (updated.changes !== 1) return false;
  await recordOrderEvent(db, {
    eventKey,
    orderId: order.id,
    fulfillmentId: fulfillment.id,
    actorUserId,
    actorRole,
    eventType,
    fromStatus: fulfillment.status,
    toStatus: nextStatus,
    details,
    recipients: [order.user_id, fulfillment.responsible_farmer_user_id],
    now,
  });
  if (nextStatus === "delivered") {
    const remaining = await get(db, "SELECT COUNT(*) AS count FROM order_fulfillments WHERE order_id=? AND status!='delivered'", [order.id]);
    if (Number(remaining?.count) === 0) {
      await run(db, "UPDATE orders SET status='fulfilled',fulfilled_at=? WHERE id=? AND status='confirmed' AND payment_status='paid'", [stamp, order.id]);
    }
  }
  return true;
}

async function decideCancellation(db, { requestId, actorUserId, actorRole, farmerId = null, decision, reason }) {
  return transaction(db, async () => {
    const row = await get(db, `SELECT c.id,c.order_id,c.fulfillment_id,c.customer_user_id,c.reason,
        c.status AS cancellation_status,f.status AS fulfillment_status,f.responsible_farmer_user_id,
        f.items_snapshot_json,f.stock_restored_at,o.payment_status,o.user_id AS order_user_id,o.currency
      FROM order_cancellation_requests c
      JOIN order_fulfillments f ON f.id=c.fulfillment_id
      JOIN orders o ON o.id=c.order_id
      WHERE c.id=?`, [requestId]);
    if (!row || (farmerId !== null && Number(row.responsible_farmer_user_id) !== Number(farmerId))) return { notFound: true };
    if (row.cancellation_status !== "pending") return { request: row, replayed: true };
    if (!["approved", "rejected"].includes(decision)) return { invalid: true };
    if (decision === "approved" && !["confirmed", "processing", "packed"].includes(row.fulfillment_status)) {
      return { conflict: "This fulfillment can no longer be cancelled" };
    }
    const stamp = safeTimestamp();
    const updatedRequest = await run(db, `UPDATE order_cancellation_requests
      SET status=?,decision_reason=?,decided_by_user_id=?,decided_by_role=?,decided_at=?,updated_at=?
      WHERE id=? AND status='pending'`,
    [decision, reason, actorUserId, actorRole, stamp, stamp, requestId]);
    if (updatedRequest.changes !== 1) return { conflict: "The cancellation request changed; reload and try again" };
    await run(db, `INSERT INTO order_cancellation_events(event_key,request_id,actor_user_id,actor_role,event_type,reason,created_at)
      VALUES(?,?,?,?,?,?,?)`,
    [`cancellation:${requestId}:${decision}`, requestId, actorUserId, actorRole, decision, reason, stamp]);
    if (decision === "approved") {
      const updatedFulfillment = await run(db, `UPDATE order_fulfillments SET status='cancelled',stock_restored_at=?,updated_at=?
        WHERE id=? AND status IN ('confirmed','processing','packed') AND stock_restored_at IS NULL`,
      [stamp, stamp, row.fulfillment_id]);
      if (updatedFulfillment.changes !== 1) {
        const error = new Error("This fulfillment can no longer be cancelled");
        error.code = "CANCELLATION_STATE_CHANGED";
        throw error;
      }
      await restorePaidFulfillmentStock(db, {
        id: row.fulfillment_id,
        order_id: row.order_id,
        items_snapshot_json: row.items_snapshot_json,
      }, stamp);
      const fulfillment = { id: row.fulfillment_id, order_id: row.order_id, responsible_farmer_user_id: row.responsible_farmer_user_id, items_snapshot_json: row.items_snapshot_json };
      const order = { id: row.order_id, user_id: row.order_user_id, payment_status: row.payment_status, currency: row.currency };
      const alreadyRequested = await get(db, `SELECT COALESCE(SUM(amount_minor),0) AS amount
        FROM order_refund_requests WHERE fulfillment_id=?
          AND status IN ('requested','under_review','approved','processing')`, [fulfillment.id]);
      const refundable = Math.min(
        Math.max(0, fulfillmentRefundableMinor(fulfillment) - Number(alreadyRequested?.amount || 0)),
        await remainingRefundableMinor(db, order),
      );
      const refund = refundable > 0 ? await createRefundRequest(db, {
        order,
        fulfillment,
        requestedByUserId: actorUserId,
        actorRole,
        source: "cancellation",
        amountMinor: refundable,
        reason: "Cancellation approved; refund requires separate review and verified payment evidence.",
        now: stamp,
      }) : null;
      await recordOrderEvent(db, {
        eventKey: `order:${row.order_id}:cancellation-approved:${requestId}`,
        orderId: row.order_id,
        fulfillmentId: row.fulfillment_id,
        actorUserId,
        actorRole,
        eventType: "cancellation_approved",
        fromStatus: row.fulfillment_status,
        toStatus: "cancelled",
        recipients: [row.order_user_id, row.responsible_farmer_user_id],
        now: stamp,
      });
      return { request: await get(db, "SELECT * FROM order_cancellation_requests WHERE id=?", [requestId]), refund };
    }
    await recordOrderEvent(db, {
      eventKey: `order:${row.order_id}:cancellation-rejected:${requestId}`,
      orderId: row.order_id,
      fulfillmentId: row.fulfillment_id,
      actorUserId,
      actorRole,
      eventType: "cancellation_rejected",
      fromStatus: row.fulfillment_status,
      toStatus: row.fulfillment_status,
      recipients: [row.order_user_id, row.responsible_farmer_user_id],
      now: stamp,
    });
    return { request: await get(db, "SELECT * FROM order_cancellation_requests WHERE id=?", [requestId]) };
  });
}

function parseDeliveryEtaWindow(body, now = new Date()) {
  if (!onlyKeys(body, ["earliestAt", "latestAt", "reason"])
    || typeof body.earliestAt !== "string" || typeof body.latestAt !== "string"
    || typeof body.reason !== "string" || body.reason.trim().length < 4 || body.reason.length > 500) return null;
  const timestampPattern = /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/;
  if (!timestampPattern.test(body.earliestAt) || !timestampPattern.test(body.latestAt)) return null;
  const earliest = new Date(body.earliestAt), latest = new Date(body.latestAt);
  const current = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(earliest.getTime()) || Number.isNaN(latest.getTime()) || Number.isNaN(current.getTime())
    || earliest < current || latest < earliest || latest.getTime() > current.getTime() + 366 * 24 * 60 * 60 * 1000) return null;
  return { earliestAt: earliest.toISOString(), latestAt: latest.toISOString(), reason: body.reason.trim() };
}

async function updateFulfillmentEta(db, {
  fulfillmentId, farmerUserId = null, actorUserId, actorRole, window, now = new Date(),
} = {}) {
  return transaction(db, async () => {
    const ownerPredicate = farmerUserId === null ? "" : " AND f.responsible_farmer_user_id=?";
    const params = farmerUserId === null ? [fulfillmentId] : [fulfillmentId, farmerUserId];
    const fulfillment = await get(db, `SELECT f.*,o.user_id,o.payment_status FROM order_fulfillments f
      JOIN orders o ON o.id=f.order_id WHERE f.id=?${ownerPredicate}`, params);
    if (!fulfillment) return { notFound: true };
    if (fulfillment.payment_status !== PAYMENT_STATUS.PAID) return { conflict: "Verified payment is required before delivery estimates can be updated" };
    const quote = await get(db, `SELECT q.id FROM order_delivery_quote_fulfillments qf
      JOIN order_delivery_quotes q ON q.id=qf.quote_id
      WHERE qf.fulfillment_id=? AND q.selected_method='delivery'`, [fulfillmentId]);
    if (!quote) return { conflict: "This fulfillment has no delivery quote" };
    const current = await get(db, "SELECT * FROM order_fulfillment_eta WHERE fulfillment_id=?", [fulfillmentId]);
    if (!current) return { conflict: "An ETA is unavailable for this delivery and cannot be corrected" };
    if (current.earliest_at === window.earliestAt && current.latest_at === window.latestAt) {
      return { estimate: current, replayed: true };
    }
    const stamp = safeTimestamp(now);
    const updated = await run(db, `UPDATE order_fulfillment_eta SET earliest_at=?,latest_at=?,
      updated_by_user_id=?,updated_by_role=?,update_reason=?,updated_at=? WHERE fulfillment_id=?`,
    [window.earliestAt, window.latestAt, actorUserId, actorRole, window.reason, stamp, fulfillmentId]);
    if (updated.changes !== 1) return { conflict: "The ETA changed; reload and try again" };
    const eventDigest = createHash("sha256").update(`${window.earliestAt}\n${window.latestAt}\n${window.reason}`).digest("hex").slice(0, 20);
    await recordOrderEvent(db, {
      eventKey: `fulfillment:${fulfillmentId}:delivery-eta:${eventDigest}`,
      orderId: fulfillment.order_id,
      fulfillmentId,
      actorUserId,
      actorRole,
      eventType: "delivery_eta_updated",
      details: { earliestAt: window.earliestAt, latestAt: window.latestAt, approximate: true, reason: window.reason },
      recipients: [fulfillment.user_id, fulfillment.responsible_farmer_user_id],
      now: stamp,
    });
    return { estimate: await get(db, "SELECT * FROM order_fulfillment_eta WHERE fulfillment_id=?", [fulfillmentId]) };
  });
}

function createFarmerOrderRouter({ db, auth }) {
  const router = express.Router();
  const writeLimit = createWriteLimiter({ name: "farmer order updates", max: config.productWriteRateLimitMax, windowMs: config.productWriteRateLimitWindowMs, maxBuckets: config.rateLimitMaxBuckets });
  installIdentity(router, auth, "farmer");

  router.get("/", async (req, res) => {
    const status = req.query.status || "all";
    const from = req.query.from || "";
    const to = req.query.to || "";
    const validDate = (value) => !value || (/^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`)));
    if ((status !== "all" && !FULFILLMENT_STATES.has(status))
      || !validDate(from) || !validDate(to) || (from && to && from > to)) {
      return res.status(400).json({ error: "Invalid status or date filter" });
    }
    try {
      const rows = await all(db, `SELECT f.id AS fulfillment_id,f.status AS fulfillment_status,f.items_snapshot_json,
          f.accepted_at,f.dispatched_at,f.delivered_at,f.created_at AS fulfillment_created_at,
          f.updated_at AS fulfillment_updated_at,o.id AS order_id,o.status AS order_status,
          o.payment_status,o.created_at AS order_created_at,o.paid_at,o.address,
      o.order_address_ciphertext,o.order_address_nonce,o.order_address_authentication_tag,
      o.order_address_format_version,o.order_address_key_version,
          q.selected_method AS delivery_method,q.coverage_result AS delivery_coverage,
          q.pickup_payload_ciphertext,q.pickup_payload_nonce,q.pickup_payload_tag,q.key_version,
          q.distance_meters_rounded,q.quoted_at AS eta_quoted_at,q.model_version AS eta_model_version,
      e.earliest_at AS eta_earliest_at,e.latest_at AS eta_latest_at,
      e.updated_by_role AS eta_updated_by_role,e.updated_at AS eta_updated_at,
      (SELECT se.id FROM order_status_events se WHERE se.fulfillment_id=f.id
        AND se.event_type IN ('delivery_eta_published','delivery_eta_updated') ORDER BY se.id DESC LIMIT 1) AS eta_event_id,
      (SELECT se.created_at FROM order_status_events se WHERE se.fulfillment_id=f.id
        AND se.event_type IN ('farmer_accepted','processing_started','packed','dispatched','in_transit','out_for_delivery','delivered') ORDER BY se.id DESC LIMIT 1) AS progress_at,
      (SELECT se.id FROM order_status_events se WHERE se.fulfillment_id=f.id
        AND se.event_type IN ('farmer_accepted','processing_started','packed','dispatched','in_transit','out_for_delivery','delivered') ORDER BY se.id DESC LIMIT 1) AS progress_event_id,
      COALESCE((SELECT se.created_at FROM order_status_events se WHERE se.fulfillment_id=f.id
        AND se.event_type IN ('fulfillment_reassigned','fulfillment_assigned') ORDER BY se.id DESC LIMIT 1),
        (SELECT MAX(re.created_at) FROM order_fulfillment_responsibility_events re WHERE re.fulfillment_id=f.id)) AS responsibility_changed_at,
      (SELECT se.id FROM order_status_events se WHERE se.fulfillment_id=f.id
        AND se.event_type IN ('fulfillment_reassigned','fulfillment_assigned') ORDER BY se.id DESC LIMIT 1) AS responsibility_event_id,
      (SELECT se.created_at FROM order_status_events se WHERE se.fulfillment_id=f.id
        AND se.event_type IN ('delivery_exception_opened','delivery_exception_resolved') ORDER BY se.id DESC LIMIT 1) AS exception_at,
      (SELECT se.id FROM order_status_events se WHERE se.fulfillment_id=f.id
        AND se.event_type IN ('delivery_exception_opened','delivery_exception_resolved') ORDER BY se.id DESC LIMIT 1) AS exception_event_id,
      (SELECT COUNT(*) FROM order_delivery_exceptions de WHERE de.fulfillment_id=f.id AND de.status='open') AS open_exception_count
        FROM order_fulfillments f JOIN orders o ON o.id=f.order_id
        LEFT JOIN order_delivery_quote_fulfillments qf ON qf.fulfillment_id=f.id
        LEFT JOIN order_delivery_quotes q ON q.id=qf.quote_id
        LEFT JOIN order_fulfillment_eta e ON e.fulfillment_id=f.id
        WHERE f.responsible_farmer_user_id=? AND (?='all' OR f.status=?) AND (?='' OR date(o.created_at)>=date(?))
          AND (?='' OR date(o.created_at)<=date(?))
        ORDER BY f.updated_at DESC,f.id DESC LIMIT 100`,
      [req.user.id, status, status, from, from, to, to]);
      const orders = [];
      for (const row of rows) {
        const payload = farmerFulfillmentPayload(row);
        const [cancellations, refunds, events, deliveryExceptions] = await Promise.all([
          all(db, `SELECT id,reason,status,decision_reason,created_at,decided_at
            FROM order_cancellation_requests WHERE fulfillment_id=? ORDER BY created_at,id`, [row.fulfillment_id]),
          all(db, `SELECT id,amount_minor,currency,status,reason,decision_reason,created_at,completed_at
            FROM order_refund_requests WHERE fulfillment_id=? ORDER BY created_at,id`, [row.fulfillment_id]),
          all(db, `SELECT id,event_type,from_status,to_status,details_json,created_at
            FROM order_status_events WHERE fulfillment_id=? ORDER BY created_at,id LIMIT 100`, [row.fulfillment_id]),
          all(db, `SELECT id,status,reason,resolution,created_at,updated_at,resolved_at
            FROM order_delivery_exceptions WHERE fulfillment_id=? ORDER BY created_at,id`, [row.fulfillment_id]),
        ]);
        orders.push({
          ...payload,
          cancellationRequests: cancellations,
          refundRequests: refunds,
          deliveryExceptions: deliveryExceptions.map((entry) => ({
            id: Number(entry.id), status: entry.status, reason: entry.reason,
            resolution: entry.resolution || null, createdAt: entry.created_at,
            updatedAt: entry.updated_at, resolvedAt: entry.resolved_at || null,
          })),
          statusEvents: events.map((event) => ({
            id: Number(event.id),
            eventType: event.event_type,
            fromStatus: event.from_status,
            toStatus: event.to_status,
            details: farmerEventDetails(event.details_json),
            createdAt: event.created_at,
          })),
        });
      }
      return res.json({ orders });
    } catch {
      return res.status(500).json({ error: "Unable to load farmer orders" });
    }
  });

  router.patch("/:id/delivery-eta", writeLimit, async (req, res) => {
    const id = validId(req.params.id);
    const window = parseDeliveryEtaWindow(req.body);
    if (!id || !window) return res.status(400).json({ error: "Provide an ordered future delivery window and a reason" });
    try {
      const result = await updateFulfillmentEta(db, {
        fulfillmentId: id, farmerUserId: req.user.id, actorUserId: req.user.id,
        actorRole: "farmer", window,
      });
      if (result.notFound) return res.status(404).json({ error: "Fulfillment not found" });
      if (result.conflict) return res.status(409).json({ error: result.conflict });
      return res.json({ estimate: { earliestAt: result.estimate.earliest_at, latestAt: result.estimate.latest_at, updatedAt: result.estimate.updated_at }, replayed: Boolean(result.replayed) });
    } catch {
      return res.status(500).json({ error: "Unable to update delivery estimate" });
    }
  });

  router.post("/:id/accept", writeLimit, async (req, res) => {
    const id = validId(req.params.id);
    if (!id || !onlyKeys(req.body, [])) return res.status(400).json({ error: "Invalid fulfillment request" });
    try {
      const result = await transaction(db, async () => {
        const fulfillment = await get(db, "SELECT * FROM order_fulfillments WHERE id=? AND responsible_farmer_user_id=?", [id, req.user.id]);
        if (!fulfillment) return { notFound: true };
        const order = await get(db, "SELECT * FROM orders WHERE id=?", [fulfillment.order_id]);
        if (order.payment_status !== PAYMENT_STATUS.PAID) return { conflict: "Verified payment is required before accepting fulfillment" };
        if (fulfillment.accepted_at) return { fulfillment, replayed: true };
        if (fulfillment.status !== "confirmed") return { conflict: "This fulfillment can no longer be accepted" };
        const stamp = safeTimestamp();
        const updated = await run(db, "UPDATE order_fulfillments SET accepted_at=?,updated_at=? WHERE id=? AND status='confirmed' AND accepted_at IS NULL", [stamp, stamp, id]);
        if (updated.changes !== 1) return { conflict: "The fulfillment changed; reload and try again" };
        await recordOrderEvent(db, {
          eventKey: `fulfillment:${id}:accepted`,
          orderId: order.id,
          fulfillmentId: id,
          actorUserId: req.user.id,
          actorRole: "farmer",
          eventType: "farmer_accepted",
          fromStatus: "confirmed",
          toStatus: "confirmed",
          recipients: [order.user_id, req.user.id],
          now: stamp,
        });
        return { fulfillment: await get(db, "SELECT * FROM order_fulfillments WHERE id=?", [id]) };
      });
      if (result.notFound) return res.status(404).json({ error: "Fulfillment not found" });
      if (result.conflict) return res.status(409).json({ error: result.conflict });
      return res.json({ fulfillment: { id, status: result.fulfillment.status, acceptedAt: result.fulfillment.accepted_at }, replayed: Boolean(result.replayed) });
    } catch {
      return res.status(500).json({ error: "Unable to accept fulfillment" });
    }
  });

  router.post("/:id/reject", writeLimit, async (req, res) => {
    const id = validId(req.params.id);
    const reason = optionalReason(req.body?.reason);
    if (!id || reason === undefined || !onlyKeys(req.body, ["reason"])) return res.status(400).json({ error: "Provide an optional reason of at most 500 characters" });
    try {
      const outcome = await transaction(db, async () => {
        const fulfillment = await get(db, "SELECT * FROM order_fulfillments WHERE id=? AND responsible_farmer_user_id=?", [id, req.user.id]);
        if (!fulfillment) return { notFound: true };
        const order = await get(db, "SELECT * FROM orders WHERE id=?", [fulfillment.order_id]);
        if (fulfillment.status === "rejected") return { fulfillment, replayed: true };
        if (order.payment_status !== PAYMENT_STATUS.PAID || fulfillment.status !== "confirmed" || fulfillment.accepted_at) {
          return { conflict: "Only an unaccepted, paid fulfillment can be rejected" };
        }
        const stamp = safeTimestamp();
        const updated = await run(db, `UPDATE order_fulfillments SET status='rejected',stock_restored_at=?,updated_at=?
          WHERE id=? AND status='confirmed' AND accepted_at IS NULL AND stock_restored_at IS NULL`, [stamp, stamp, id]);
        if (updated.changes !== 1) return { conflict: "The fulfillment changed; reload and try again" };
        await restorePaidFulfillmentStock(db, fulfillment, stamp);
        const amount = fulfillmentRefundableMinor(fulfillment);
        const alreadyRequested = await get(db, `SELECT COALESCE(SUM(amount_minor),0) AS amount
          FROM order_refund_requests WHERE fulfillment_id=?
            AND status IN ('requested','under_review','approved','processing')`, [id]);
        const refundable = Math.min(
          Math.max(0, amount - Number(alreadyRequested?.amount || 0)),
          await remainingRefundableMinor(db, order),
        );
        const refund = refundable > 0 ? await createRefundRequest(db, {
          order, fulfillment, requestedByUserId: req.user.id, source: "farmer_rejection",
          amountMinor: refundable,
          reason: reason || "Farmer rejected fulfillment; refund requires separate review and verified payment evidence.",
          now: stamp,
        }) : null;
        await recordOrderEvent(db, {
          eventKey: `fulfillment:${id}:rejected`,
          orderId: order.id,
          fulfillmentId: id,
          actorUserId: req.user.id,
          actorRole: "farmer",
          eventType: "order_rejected",
          fromStatus: "confirmed",
          toStatus: "rejected",
          recipients: [order.user_id, req.user.id],
          now: stamp,
        });
        return { fulfillment: await get(db, "SELECT * FROM order_fulfillments WHERE id=?", [id]), refund };
      });
      if (outcome.notFound) return res.status(404).json({ error: "Fulfillment not found" });
      if (outcome.conflict) return res.status(409).json({ error: outcome.conflict });
      return res.json({ fulfillment: { id, status: outcome.fulfillment.status }, refundRequest: outcome.refund, replayed: Boolean(outcome.replayed) });
    } catch (error) {
      if (error.code === "CANCELLATION_STATE_CHANGED") return res.status(409).json({ error: error.message });
      if (error.code === "FULFILLMENT_PRODUCT_MISSING") {
        await run(db, "INSERT INTO inventory_reconciliation_events(order_id,product_id,reason,created_at) VALUES(?,?,?,CURRENT_TIMESTAMP)",
          [error.orderId ?? null, error.productId, error.code]).catch(() => {});
      }
      return res.status(500).json({ error: "Unable to reject fulfillment" });
    }
  });

  router.post("/:id/status", writeLimit, async (req, res) => {
    const id = validId(req.params.id);
    const nextStatus = req.body?.status;
    if (!id || !FULFILLMENT_STATES.has(nextStatus)
      || !onlyKeys(req.body, ["status"])) return res.status(400).json({ error: "Invalid fulfillment status update" });
    if (["cancelled", "rejected", "confirmed"].includes(nextStatus)) return res.status(400).json({ error: "Use the dedicated fulfillment action for this status" });
    try {
      const outcome = await transaction(db, async () => {
        const fulfillment = await get(db, "SELECT * FROM order_fulfillments WHERE id=? AND responsible_farmer_user_id=?", [id, req.user.id]);
        if (!fulfillment) return { notFound: true };
        const order = await get(db, "SELECT * FROM orders WHERE id=?", [fulfillment.order_id]);
        if (order.payment_status !== PAYMENT_STATUS.PAID) return { conflict: "Verified payment is required before fulfillment updates" };
        const method = await fulfillmentSelectedMethod(db, id);
        const eventKey = `fulfillment:${id}:status:${nextStatus}`;
        const priorEvent = await get(db, "SELECT id FROM order_status_events WHERE event_key=?", [eventKey]);
        if (priorEvent) return { fulfillment, replayed: true };
        if (!transitionsFor(method)[fulfillment.status]?.has(nextStatus)) return { conflict: `Cannot move fulfillment from ${fulfillment.status} to ${nextStatus}` };
        const changed = await recordFulfillmentStatus(db, {
          fulfillment, order, nextStatus, actorUserId: req.user.id, actorRole: "farmer",
          eventKey, now: new Date(), method,
        });
        if (!changed) return { conflict: "The fulfillment changed; reload and try again" };
        return { fulfillment: await get(db, "SELECT * FROM order_fulfillments WHERE id=?", [id]) };
      });
      if (outcome.notFound) return res.status(404).json({ error: "Fulfillment not found" });
      if (outcome.conflict) return res.status(409).json({ error: outcome.conflict });
      return res.json({ fulfillment: { id, status: outcome.fulfillment.status, dispatchedAt: outcome.fulfillment.dispatched_at, deliveredAt: outcome.fulfillment.delivered_at }, replayed: Boolean(outcome.replayed) });
    } catch {
      return res.status(500).json({ error: "Unable to update fulfillment" });
    }
  });

  router.post("/:id/delivery-exceptions", writeLimit, async (req, res) => {
    const id = validId(req.params.id);
    const reason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
    if (!id || reason.length < 4 || reason.length > 500 || !onlyKeys(req.body, ["reason"])) {
      return res.status(400).json({ error: "Provide an exception reason between 4 and 500 characters" });
    }
    try {
      const outcome = await transaction(db, async () => {
        const row = await get(db, `SELECT f.*,o.user_id AS customer_user_id,o.payment_status
          FROM order_fulfillments f JOIN orders o ON o.id=f.order_id
          WHERE f.id=? AND f.responsible_farmer_user_id=?`, [id, req.user.id]);
        if (!row) return { notFound: true };
        if (row.payment_status !== PAYMENT_STATUS.PAID) return { conflict: "Verified payment is required before reporting an exception" };
        if (!["confirmed", "processing", "packed", "dispatched", "in_transit", "out_for_delivery"].includes(row.status)) {
          return { conflict: "This fulfillment is already closed and cannot accept a delivery exception" };
        }
        const existing = await get(db, "SELECT * FROM order_delivery_exceptions WHERE fulfillment_id=? AND status='open' ORDER BY id DESC LIMIT 1", [id]);
        if (existing) {
          if (existing.reason !== reason) return { conflict: "An open delivery exception already exists for this fulfillment" };
          await appendExceptionEvent(db, {
            exceptionId: existing.id, orderId: existing.order_id, fulfillmentId: existing.fulfillment_id,
            eventKey: exceptionEventKey(existing.id, 1, "opened"), action: "opened", lifecycleCycle: 1,
            fromState: null, toState: "open", actorUserId: existing.opened_by_user_id, actorRole: "system",
            note: existing.reason, now: existing.created_at,
          });
          return { exception: existing, replayed: true };
        }
        const stamp = safeTimestamp();
        const inserted = await run(db, `INSERT INTO order_delivery_exceptions
          (order_id,fulfillment_id,opened_by_user_id,status,reason,created_at,updated_at,lifecycle_cycle)
          VALUES(?,?,?,'open',?,?,?,1)`, [row.order_id, id, req.user.id, reason, stamp, stamp]);
        const exceptionId = inserted.lastID;
        const openedKey = exceptionEventKey(exceptionId, 1, "opened");
        await appendExceptionEvent(db, {
          exceptionId, orderId: row.order_id, fulfillmentId: id,
          eventKey: openedKey, action: "opened", lifecycleCycle: 1,
          fromState: null, toState: "open", actorUserId: req.user.id, actorRole: "system", note: reason, now: stamp,
        });
        await recordOrderEvent(db, {
          eventKey: openedKey,
          orderId: row.order_id,
          fulfillmentId: id,
          actorUserId: req.user.id,
          actorRole: "farmer",
          eventType: "delivery_exception_opened",
          fromStatus: row.status,
          toStatus: row.status,
          details: { exceptionId, reason },
          recipients: [row.customer_user_id, row.responsible_farmer_user_id],
          now: stamp,
        });
        return { exception: await get(db, "SELECT * FROM order_delivery_exceptions WHERE id=?", [exceptionId]) };
      });
      if (outcome.notFound) return res.status(404).json({ error: "Fulfillment not found" });
      if (outcome.conflict) return res.status(409).json({ error: outcome.conflict });
      return res.status(outcome.replayed ? 200 : 201).json({ exception: outcome.exception, replayed: Boolean(outcome.replayed) });
    } catch {
      return res.status(500).json({ error: "Unable to report delivery exception" });
    }
  });

  router.post("/cancellation-requests/:id/decision", writeLimit, async (req, res) => {
    const id = validId(req.params.id);
    const reason = optionalReason(req.body?.reason);
    const decision = req.body?.decision;
    if (!id || !["approved", "rejected"].includes(decision) || reason === undefined
      || (decision === "rejected" && !reason) || !onlyKeys(req.body, ["decision", "reason"])) {
      return res.status(400).json({ error: "Choose approved or rejected and provide a reason when rejecting" });
    }
    try {
      const outcome = await decideCancellation(db, { requestId: id, actorUserId: req.user.id, actorRole: "farmer", farmerId: req.user.id, decision, reason });
      if (outcome.notFound) return res.status(404).json({ error: "Cancellation request not found" });
      if (outcome.conflict) return res.status(409).json({ error: outcome.conflict });
      return res.json({ request: outcome.request, refundRequest: outcome.refund || null, replayed: Boolean(outcome.replayed) });
    } catch (error) {
      if (error.code === "FULFILLMENT_PRODUCT_MISSING") {
        await run(db, "INSERT INTO inventory_reconciliation_events(order_id,product_id,reason,created_at) VALUES(?,?,?,CURRENT_TIMESTAMP)",
          [error.orderId ?? null, error.productId, error.code]).catch(() => {});
      }
      if (error.code === "CANCELLATION_STATE_CHANGED") return res.status(409).json({ error: error.message });
      return res.status(500).json({ error: "Unable to decide cancellation request" });
    }
  });
  return router;
}

function createAdminOrderWorkflowRouter({ db, auth }) {
  const router = express.Router();
  const writeLimit = createWriteLimiter({ name: "admin order decisions", max: config.orderCancelRateLimitMax, windowMs: config.orderRateLimitWindowMs, maxBuckets: config.rateLimitMaxBuckets });
  installIdentity(router, auth, "admin");

  router.get("/fulfillments", async (req, res) => {
    const status = req.query.status || "all";
    if (status !== "all" && !FULFILLMENT_STATES.has(status)) return res.status(400).json({ error: "Invalid fulfillment status" });
    try {
      const [rows, farmers] = await Promise.all([
        all(db, `SELECT f.id AS fulfillment_id,f.status AS fulfillment_status,f.ownership_status,f.items_snapshot_json,
          f.accepted_at,f.dispatched_at,f.delivered_at,f.created_at AS fulfillment_created_at,
          f.updated_at AS fulfillment_updated_at,o.id AS order_id,o.status AS order_status,
          o.payment_status,o.created_at AS order_created_at,o.paid_at,o.address,
          o.order_address_ciphertext,o.order_address_nonce,o.order_address_authentication_tag,
          o.order_address_format_version,o.order_address_key_version
        FROM order_fulfillments f JOIN orders o ON o.id=f.order_id
        WHERE f.farmer_user_id IS NULL AND f.responsible_farmer_user_id IS NULL AND (?='all' OR f.status=?)
        ORDER BY f.updated_at DESC,f.id DESC LIMIT 100`, [status, status]),
        all(db, `SELECT u.id,u.name,COALESCE(NULLIF(a.farm_name,''),u.name) AS farm_name
          FROM users u JOIN farmer_applications a ON a.user_id=u.id
          WHERE u.role='farmer' AND u.status='active' AND a.status='approved'
          ORDER BY farm_name,u.id LIMIT 500`),
      ]);
      return res.json({ fulfillments: rows.map(farmerFulfillmentPayload), farmers });
    } catch {
      return res.status(500).json({ error: "Unable to load platform fulfillment queue" });
    }
  });

  router.get("/fulfillments/reassignable", async (_req, res) => {
    try {
      const rows = await all(db, `SELECT f.id,f.order_id,f.status,f.responsible_farmer_user_id,
          o.payment_status,o.address,o.order_address_ciphertext,o.order_address_nonce,
          o.order_address_authentication_tag,o.order_address_format_version,o.order_address_key_version,
          current.name AS responsible_name,COALESCE(NULLIF(current_app.farm_name,''),current.name) AS responsible_farm_name
        FROM order_fulfillments f JOIN orders o ON o.id=f.order_id
        JOIN users current ON current.id=f.responsible_farmer_user_id
        LEFT JOIN farmer_applications current_app ON current_app.user_id=current.id
        JOIN order_delivery_quote_fulfillments qf ON qf.fulfillment_id=f.id
        JOIN order_delivery_quotes q ON q.id=qf.quote_id AND q.selected_method='delivery'
        WHERE f.responsible_farmer_user_id IS NOT NULL AND o.payment_status='paid'
          AND f.status IN ('confirmed','processing','packed','dispatched','in_transit','out_for_delivery')
        ORDER BY f.updated_at DESC,f.id DESC LIMIT 100`);
      const fulfillments = [];
      for (const row of rows) {
        const context = await deliveryReassignmentContext(db, row.id);
        if (!context.row) continue;
        const farmers = await all(db, `SELECT u.id,COALESCE(NULLIF(a.farm_name,''),u.name) AS farm_name
          FROM users u JOIN farmer_applications a ON a.user_id=u.id
          JOIN farmer_delivery_profiles p ON p.farmer_user_id=u.id
          JOIN farmer_delivery_pincodes fp ON fp.farmer_user_id=u.id AND fp.pin_code=?
          WHERE u.role='farmer' AND u.status='active' AND a.status='approved' AND p.configured=TRUE
            AND p.delivery_enabled=TRUE AND p.coverage_mode='pincode' AND p.delivery_location_consent=TRUE AND u.id<>?
          ORDER BY farm_name,u.id`, [context.destinationPin, row.responsible_farmer_user_id]);
        fulfillments.push({
          fulfillmentId: Number(row.id), orderId: Number(row.order_id), status: row.status,
          currentResponsibleFarmerUserId: Number(row.responsible_farmer_user_id),
          currentResponsibleFarmName: row.responsible_farm_name || row.responsible_name,
          eligibleFarmers: farmers.map((farmer) => ({ id: Number(farmer.id), farmName: farmer.farm_name })),
        });
      }
      return res.json({ fulfillments });
    } catch {
      return res.status(500).json({ error: "Unable to load eligible delivery reassignments" });
    }
  });

  router.patch("/fulfillments/:id/responsibility", writeLimit, requireCsrf(db), async (req, res) => {
    const id = validId(req.params.id);
    const farmerUserId = validId(String(req.body?.farmerUserId ?? ""));
    const expectedCurrentFarmerUserId = validId(String(req.body?.expectedCurrentFarmerUserId ?? ""));
    const reason = meaningfulAssignmentReason(req.body?.reason);
    if (!id || !farmerUserId || !expectedCurrentFarmerUserId || !reason
      || !onlyKeys(req.body, ["farmerUserId", "expectedCurrentFarmerUserId", "reason"])) {
      return res.status(400).json({ error: "Choose an eligible farmer and provide a meaningful reassignment reason" });
    }
    if (farmerUserId === expectedCurrentFarmerUserId) return res.status(400).json({ error: "Choose a different responsible farmer" });
    try {
      const result = await transaction(db, async () => {
        const context = await deliveryReassignmentContext(db, id);
        if (context.notFound) return context;
        if (context.conflict) return context;
        const fulfillment = context.row;
        if (!fulfillment.responsible_farmer_user_id) return { conflict: "The fulfillment has no current responsible farmer" };
        if (Number(fulfillment.responsible_farmer_user_id) !== expectedCurrentFarmerUserId) {
          return { conflict: "The responsible farmer changed; reload and try again" };
        }
        const target = await eligibleDeliveryFarmer(db, farmerUserId, context.destinationPin);
        if (!target) return { invalidFarmer: true };
        const stamp = safeTimestamp();
        const updated = await run(db, `UPDATE order_fulfillments SET responsible_farmer_user_id=?,updated_at=?
          WHERE id=? AND responsible_farmer_user_id=? AND status=?`,
        [farmerUserId, stamp, id, expectedCurrentFarmerUserId, fulfillment.status]);
        if (updated.changes !== 1) return { conflict: "The fulfillment changed; reload and try again" };
        const audit = await run(db, `INSERT INTO order_fulfillment_responsibility_events
          (fulfillment_id,order_id,from_responsible_farmer_user_id,to_responsible_farmer_user_id,actor_user_id,reason,created_at)
          VALUES(?,?,?,?,?,?,?)`,
        [id, fulfillment.order_id, expectedCurrentFarmerUserId, farmerUserId, req.user.id, reason, stamp]);
        await recordOrderEvent(db, {
          eventKey: `fulfillment:${id}:responsibility:${audit.lastID}`,
          orderId: fulfillment.order_id,
          fulfillmentId: id,
          actorUserId: req.user.id,
          actorRole: "admin",
          eventType: "fulfillment_reassigned",
          fromStatus: fulfillment.status,
          toStatus: fulfillment.status,
          details: { assignmentId: audit.lastID },
          recipients: [fulfillment.user_id, farmerUserId],
          now: stamp,
        });
        return { event: await get(db, "SELECT id,fulfillment_id,order_id,from_responsible_farmer_user_id,to_responsible_farmer_user_id,actor_user_id,reason,created_at FROM order_fulfillment_responsibility_events WHERE id=?", [audit.lastID]) };
      });
      if (result.notFound) return res.status(404).json({ error: "Fulfillment not found" });
      if (result.conflict) return res.status(409).json({ error: result.conflict });
      if (result.invalidFarmer) return res.status(400).json({ error: "Target farmer is not active, approved, delivery-enabled, and PIN-covered for this destination" });
      return res.status(201).json({ reassignment: result.event });
    } catch {
      return res.status(500).json({ error: "Unable to reassign delivery responsibility" });
    }
  });

  router.patch("/fulfillments/:id/assignment", writeLimit, requireCsrf(db), async (req, res) => {
    const id = validId(req.params.id);
    const farmerUserId = validId(String(req.body?.farmerUserId ?? ""));
    const reason = meaningfulAssignmentReason(req.body?.reason);
    if (!id || !farmerUserId || !reason
      || !onlyKeys(req.body, ["farmerUserId", "reason"])) {
      return res.status(400).json({ error: "Choose an eligible farmer and provide a meaningful assignment reason" });
    }
    try {
      const result = await transaction(db, async () => {
        const fulfillment = await get(db, `SELECT * FROM order_fulfillments
          WHERE id=? AND farmer_user_id IS NULL AND responsible_farmer_user_id IS NULL
            AND ownership_status='legacy_unassigned'`, [id]);
        if (!fulfillment) return { notFound: true };
        if (!["confirmed", "processing", "packed", "dispatched", "in_transit", "out_for_delivery"].includes(fulfillment.status)) {
          return { conflict: "Only an active ambiguous fulfillment can be assigned" };
        }
        const context = await deliveryReassignmentContext(db, id);
        if (context.conflict) return context;
        const farmer = await eligibleDeliveryFarmer(db, farmerUserId, context.destinationPin);
        if (!farmer) return { invalidFarmer: true };
        const order = await get(db, "SELECT user_id FROM orders WHERE id=?", [fulfillment.order_id]);
        const stamp = safeTimestamp();
        const update = await run(db, `UPDATE order_fulfillments
          SET responsible_farmer_user_id=?,ownership_status='admin_assigned',updated_at=?
          WHERE id=? AND farmer_user_id IS NULL AND responsible_farmer_user_id IS NULL AND ownership_status='legacy_unassigned'`,
        [farmerUserId, stamp, id]);
        if (update.changes !== 1) return { conflict: "The fulfillment changed; reload and try again" };
        const audit = await run(db, `INSERT INTO order_fulfillment_assignment_events
          (fulfillment_id,order_id,from_farmer_user_id,to_farmer_user_id,actor_user_id,reason,created_at)
          VALUES(?,?,NULL,?,?,?,?)`,
        [id, fulfillment.order_id, farmerUserId, req.user.id, reason, stamp]);
        await run(db, `INSERT INTO order_fulfillment_responsibility_events
          (fulfillment_id,order_id,from_responsible_farmer_user_id,to_responsible_farmer_user_id,actor_user_id,reason,created_at)
          VALUES(?,?,NULL,?,?,?,?)`, [id, fulfillment.order_id, farmerUserId, req.user.id, reason, stamp]);
        await recordOrderEvent(db, {
          eventKey: `fulfillment:${id}:admin-assigned`,
          orderId: fulfillment.order_id,
          fulfillmentId: id,
          actorUserId: req.user.id,
          actorRole: "admin",
          eventType: "fulfillment_assigned",
          fromStatus: "legacy_unassigned",
          toStatus: "admin_assigned",
          details: { assignmentId: audit.lastID },
          recipients: [order?.user_id, farmerUserId],
          now: stamp,
        });
        return { assignment: await get(db, "SELECT * FROM order_fulfillment_assignment_events WHERE id=?", [audit.lastID]) };
      });
      if (result.notFound) return res.status(404).json({ error: "Ambiguous fulfillment not found" });
      if (result.invalidFarmer) return res.status(400).json({ error: "Target farmer is not active, approved, delivery-enabled, and PIN-covered for this destination" });
      if (result.conflict) return res.status(409).json({ error: result.conflict });
      return res.status(201).json({ assignment: result.assignment });
    } catch {
      return res.status(500).json({ error: "Unable to assign ambiguous fulfillment" });
    }
  });

  router.post("/fulfillments/:id/status", writeLimit, async (req, res) => {
    const id = validId(req.params.id);
    const nextStatus = req.body?.status;
    if (!id || !FULFILLMENT_STATES.has(nextStatus)
      || ["cancelled", "rejected", "confirmed"].includes(nextStatus)
      || !onlyKeys(req.body, ["status"])) {
      return res.status(400).json({ error: "Invalid platform fulfillment status update" });
    }
    try {
      const outcome = await transaction(db, async () => {
        const fulfillment = await get(db, "SELECT * FROM order_fulfillments WHERE id=? AND farmer_user_id IS NULL AND responsible_farmer_user_id IS NULL", [id]);
        if (!fulfillment) return { notFound: true };
        const order = await get(db, "SELECT * FROM orders WHERE id=?", [fulfillment.order_id]);
        if (order.payment_status !== PAYMENT_STATUS.PAID) return { conflict: "Verified payment is required before fulfillment updates" };
        const method = await fulfillmentSelectedMethod(db, id);
        const eventKey = `fulfillment:${id}:admin-status:${nextStatus}`;
        const priorEvent = await get(db, "SELECT id FROM order_status_events WHERE event_key=?", [eventKey]);
        if (priorEvent) return { fulfillment, replayed: true };
        if (!transitionsFor(method)[fulfillment.status]?.has(nextStatus)) {
          return { conflict: `Cannot move fulfillment from ${fulfillment.status} to ${nextStatus}` };
        }
        const changed = await recordFulfillmentStatus(db, {
          fulfillment, order, nextStatus, actorUserId: req.user.id, actorRole: "admin", eventKey, now: new Date(), method,
        });
        if (!changed) return { conflict: "The fulfillment changed; reload and try again" };
        return { fulfillment: await get(db, "SELECT * FROM order_fulfillments WHERE id=?", [id]) };
      });
      if (outcome.notFound) return res.status(404).json({ error: "Platform fulfillment not found" });
      if (outcome.conflict) return res.status(409).json({ error: outcome.conflict });
      return res.json({
        fulfillment: {
          id,
          status: outcome.fulfillment.status,
          dispatchedAt: outcome.fulfillment.dispatched_at,
          deliveredAt: outcome.fulfillment.delivered_at,
        },
        replayed: Boolean(outcome.replayed),
      });
    } catch {
      return res.status(500).json({ error: "Unable to update platform fulfillment" });
    }
  });

  router.get("/cancellations", async (req, res) => {
    const status = req.query.status || "pending";
    if (!["pending", "approved", "rejected", "all"].includes(status)) return res.status(400).json({ error: "Invalid cancellation status" });
    try {
      const rows = await all(db, `SELECT c.id,c.order_id,c.fulfillment_id,c.customer_user_id,c.reason,c.status,
          c.decision_reason,c.decided_by_role,c.created_at,c.decided_at,f.responsible_farmer_user_id AS farmer_user_id,f.status AS fulfillment_status
        FROM order_cancellation_requests c JOIN order_fulfillments f ON f.id=c.fulfillment_id
        WHERE (?='all' OR c.status=?) ORDER BY c.created_at DESC,c.id DESC LIMIT 100`, [status, status]);
      return res.json({ requests: rows });
    } catch {
      return res.status(500).json({ error: "Unable to load cancellation requests" });
    }
  });

  router.get("/refunds", async (req, res) => {
    const status = req.query.status || "requested";
    if (!["requested", "under_review", "approved", "processing", "rejected", "completed", "failed", "all"].includes(status)) {
      return res.status(400).json({ error: "Invalid refund status" });
    }
    try {
      const rows = await all(db, `SELECT id,order_id,fulfillment_id,requested_by_user_id,source,amount_minor,currency,
          reason,status,decision_reason,created_at,updated_at,completed_at
        FROM order_refund_requests WHERE (?='all' OR status=?) ORDER BY created_at DESC,id DESC LIMIT 100`, [status, status]);
      return res.json({ requests: rows });
    } catch {
      return res.status(500).json({ error: "Unable to load refund requests" });
    }
  });

  router.post("/cancellations/:id/decision", writeLimit, async (req, res) => {
    const id = validId(req.params.id);
    const reason = optionalReason(req.body?.reason);
    const decision = req.body?.decision;
    if (!id || !["approved", "rejected"].includes(decision) || reason === undefined
      || (decision === "rejected" && !reason) || !onlyKeys(req.body, ["decision", "reason"])) {
      return res.status(400).json({ error: "Choose approved or rejected and provide a reason when rejecting" });
    }
    try {
      const outcome = await decideCancellation(db, { requestId: id, actorUserId: req.user.id, actorRole: "admin", decision, reason });
      if (outcome.notFound) return res.status(404).json({ error: "Cancellation request not found" });
      if (outcome.conflict) return res.status(409).json({ error: outcome.conflict });
      return res.json({ request: outcome.request, refundRequest: outcome.refund || null, replayed: Boolean(outcome.replayed) });
    } catch (error) {
      if (error.code === "CANCELLATION_STATE_CHANGED") return res.status(409).json({ error: error.message });
      if (error.code === "FULFILLMENT_PRODUCT_MISSING") {
        await run(db, "INSERT INTO inventory_reconciliation_events(order_id,product_id,reason,created_at) VALUES(?,?,?,CURRENT_TIMESTAMP)",
          [error.orderId ?? null, error.productId, error.code]).catch(() => {});
      }
      return res.status(500).json({ error: "Unable to decide cancellation request" });
    }
  });

  router.patch("/refunds/:id/status", writeLimit, async (req, res) => {
    const id = validId(req.params.id);
    const status = req.body?.status;
    const reason = optionalReason(req.body?.reason);
    if (!id || reason === undefined || !REFUND_TRANSITIONS[status]
      || status === "completed" || !onlyKeys(req.body, ["status", "reason"])) {
      return res.status(400).json({ error: "Invalid refund status transition" });
    }
    try {
      const result = await transaction(db, async () => {
        const request = await get(db, "SELECT * FROM order_refund_requests WHERE id=?", [id]);
        if (!request) return { notFound: true };
        if (request.status === status) return { request, replayed: true };
        if (!REFUND_TRANSITIONS[request.status]?.has(status)) return { conflict: `Cannot move refund from ${request.status} to ${status}` };
        const stamp = safeTimestamp();
        const update = await run(db, `UPDATE order_refund_requests SET status=?,decision_reason=?,decided_by_user_id=?,updated_at=?
          WHERE id=? AND status=?`,
        [status, reason, req.user.id, stamp, id, request.status]);
        if (update.changes !== 1) return { conflict: "The refund request changed; reload and try again" };
        await run(db, `INSERT INTO order_refund_request_events(event_key,refund_request_id,actor_user_id,actor_role,from_status,to_status,reason,created_at)
          VALUES(?,?,?,'admin',?,?,?,?)`,
        [`refund:${id}:${status}`, id, req.user.id, request.status, status, reason, stamp]);
        const order = await get(db, "SELECT user_id FROM orders WHERE id=?", [request.order_id]);
        const fulfillment = await get(db, "SELECT responsible_farmer_user_id FROM order_fulfillments WHERE id=?", [request.fulfillment_id]);
        const eventType = status === "approved" ? "refund_approved"
          : status === "rejected" ? "refund_rejected"
            : status === "failed" ? "refund_failed"
              : status === "processing" ? "refund_processing" : "refund_requested";
        await recordOrderEvent(db, {
          eventKey: `order:${request.order_id}:refund:${id}:${status}`,
          orderId: request.order_id,
          fulfillmentId: request.fulfillment_id,
          actorUserId: req.user.id,
          actorRole: "admin",
          eventType,
          fromStatus: request.status,
          toStatus: status,
          details: reason ? { reason } : {},
          recipients: [order?.user_id, fulfillment?.responsible_farmer_user_id],
          now: stamp,
        });
        return { request: await get(db, "SELECT * FROM order_refund_requests WHERE id=?", [id]) };
      });
      if (result.notFound) return res.status(404).json({ error: "Refund request not found" });
      if (result.conflict) return res.status(409).json({ error: result.conflict });
      return res.json({ request: result.request, replayed: Boolean(result.replayed) });
    } catch {
      return res.status(500).json({ error: "Unable to update refund request" });
    }
  });

  router.get("/delivery-exceptions", async (req, res) => {
    const filters = parseExceptionQuery(req.query);
    if (filters.error) return res.status(400).json({ error: filters.error });
    try {
      return res.json(await listDeliveryExceptions(db, filters));
    } catch {
      return res.status(500).json({ error: "Unable to load delivery exceptions" });
    }
  });

  router.get("/delivery-exceptions/:id", async (req, res) => {
    const id = validId(req.params.id);
    if (!id) return res.status(400).json({ error: "Invalid delivery exception ID" });
    try {
      const detail = await loadDeliveryExceptionDetail(db, id);
      if (!detail) return res.status(404).json({ error: "Delivery exception not found" });
      return res.json(detail);
    } catch {
      return res.status(500).json({ error: "Unable to load delivery exception" });
    }
  });

  router.post("/fulfillments/:id/delivery-exceptions", writeLimit, requireCsrf(db), async (req, res) => {
    const fulfillmentId = validId(req.params.id);
    const reason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
    if (!fulfillmentId || reason.length < 4 || reason.length > 500 || !onlyKeys(req.body, ["reason"])) {
      return res.status(400).json({ error: "Provide a fulfillment ID and a clear exception reason" });
    }
    try {
      const outcome = await transaction(db, async () => {
        const row = await get(db, `SELECT f.id,f.order_id,f.responsible_farmer_user_id,o.user_id,o.payment_status
          FROM order_fulfillments f JOIN orders o ON o.id=f.order_id WHERE f.id=?`, [fulfillmentId]);
        if (!row) return { notFound: true };
        if (row.payment_status !== PAYMENT_STATUS.PAID) return { conflict: "Verified payment is required before delivery exceptions can be opened" };
        const existing = await get(db, "SELECT * FROM order_delivery_exceptions WHERE fulfillment_id=? AND status='open' ORDER BY id DESC LIMIT 1", [fulfillmentId]);
        if (existing) {
          if (existing.reason !== reason) return { conflict: "An open delivery exception already exists" };
          await appendExceptionEvent(db, {
            exceptionId: existing.id, orderId: existing.order_id, fulfillmentId: existing.fulfillment_id,
            eventKey: exceptionEventKey(existing.id, 1, "opened"), action: "opened", lifecycleCycle: 1,
            fromState: null, toState: "open", actorUserId: existing.opened_by_user_id, note: existing.reason,
            now: existing.created_at,
          });
          return { exception: existing, replayed: true };
        }
        const stamp = safeTimestamp();
        const inserted = await run(db, `INSERT INTO order_delivery_exceptions
          (order_id,fulfillment_id,reason,opened_by_user_id,created_at,updated_at,lifecycle_cycle)
          VALUES(?,?,?,?,?,?,1)`, [row.order_id, fulfillmentId, reason, req.user.id, stamp, stamp]);
        const openedKey = exceptionEventKey(inserted.lastID, 1, "opened");
        await appendExceptionEvent(db, {
          exceptionId: inserted.lastID, orderId: row.order_id, fulfillmentId,
          eventKey: openedKey, action: "opened", lifecycleCycle: 1,
          fromState: null, toState: "open", actorUserId: req.user.id, note: reason, now: stamp,
        });
        await recordOrderEvent(db, {
          eventKey: openedKey,
          orderId: row.order_id,
          fulfillmentId,
          actorUserId: req.user.id,
          actorRole: "admin",
          eventType: "delivery_exception_opened",
          details: { exceptionId: inserted.lastID, reason },
          recipients: [row.user_id, row.responsible_farmer_user_id],
          now: stamp,
        });
        return { exception: await get(db, "SELECT * FROM order_delivery_exceptions WHERE id=?", [inserted.lastID]) };
      });
      if (outcome.notFound) return res.status(404).json({ error: "Fulfillment not found" });
      if (outcome.conflict) return res.status(409).json({ error: outcome.conflict });
      return res.status(outcome.replayed ? 200 : 201).json({ exception: outcome.exception, replayed: Boolean(outcome.replayed) });
    } catch (error) {
      if (error?.code === "IDEMPOTENCY_KEY_REUSED") {
        return res.status(409).json({ error: "This idempotency key was already used with different content" });
      }
      return res.status(500).json({ error: "Unable to open delivery exception" });
    }
  });

  router.post("/delivery-exceptions/:id/acknowledge", writeLimit, requireCsrf(db), async (req, res) => {
    const id = validId(req.params.id);
    const note = optionalExceptionNote(req.body?.note);
    if (!id || note === undefined || !onlyKeys(req.body, ["note"])) {
      return res.status(400).json({ error: "Provide a valid acknowledgement note" });
    }
    try {
      const outcome = await transaction(db, async () => {
        const exception = await get(db, "SELECT * FROM order_delivery_exceptions WHERE id=?", [id]);
        if (!exception) return { notFound: true };
        if (exception.status !== "open") return { conflict: "Only an open delivery exception can be acknowledged" };
        if (exception.acknowledged_at) return { exception, replayed: true };
        const cycle = Number(exception.lifecycle_cycle || 1);
        const stamp = safeTimestamp();
        const update = await run(db, `UPDATE order_delivery_exceptions
          SET acknowledged_at=?,acknowledged_by_user_id=?,updated_at=?
          WHERE id=? AND status='open' AND acknowledged_at IS NULL`, [stamp, req.user.id, stamp, id]);
        if (update.changes !== 1) return { conflict: "The exception changed; reload and try again" };
        await appendExceptionEvent(db, {
          exceptionId: id, orderId: exception.order_id, fulfillmentId: exception.fulfillment_id,
          eventKey: exceptionEventKey(id, cycle, "acknowledged"), action: "acknowledged", lifecycleCycle: cycle,
          fromState: "open", toState: "acknowledged", actorUserId: req.user.id, note, now: stamp,
        });
        return { exception: await get(db, "SELECT * FROM order_delivery_exceptions WHERE id=?", [id]) };
      });
      if (outcome.notFound) return res.status(404).json({ error: "Delivery exception not found" });
      if (outcome.conflict) return res.status(409).json({ error: outcome.conflict });
      return res.json({ exception: outcome.exception, replayed: Boolean(outcome.replayed) });
    } catch (error) {
      if (error?.code === "IDEMPOTENCY_KEY_REUSED") {
        return res.status(409).json({ error: "This idempotency key was already used with different content" });
      }
      return res.status(500).json({ error: "Unable to acknowledge delivery exception" });
    }
  });

  router.post("/delivery-exceptions/:id/notes", writeLimit, requireCsrf(db), async (req, res) => {
    const id = validId(req.params.id);
    const note = requiredExceptionNote(req.body?.note);
    const requestId = validRequestId(req.body?.requestId);
    if (!id || !note || requestId === undefined || !onlyKeys(req.body, ["note", "requestId"])) {
      return res.status(400).json({ error: "Provide an investigation note" });
    }
    try {
      const outcome = await transaction(db, async () => {
        const exception = await get(db, "SELECT * FROM order_delivery_exceptions WHERE id=?", [id]);
        if (!exception) return { notFound: true };
        if (exception.status === "resolved") return { conflict: "Resolved exceptions cannot receive investigation notes; reopen it first" };
        const cycle = Number(exception.lifecycle_cycle || 1);
        const eventKey = exceptionEventKey(id, cycle, "note", requestId || randomUUID());
        const inserted = await appendExceptionEvent(db, {
          exceptionId: id, orderId: exception.order_id, fulfillmentId: exception.fulfillment_id,
          eventKey, action: "note", lifecycleCycle: cycle, fromState: stateOf(exception), toState: stateOf(exception),
          actorUserId: req.user.id, note,
        });
        return { exception: await get(db, "SELECT * FROM order_delivery_exceptions WHERE id=?", [id]), replayed: !inserted };
      });
      if (outcome.notFound) return res.status(404).json({ error: "Delivery exception not found" });
      if (outcome.conflict) return res.status(409).json({ error: outcome.conflict });
      return res.status(outcome.replayed ? 200 : 201).json({ exception: outcome.exception, replayed: Boolean(outcome.replayed) });
    } catch (error) {
      if (error?.code === "IDEMPOTENCY_KEY_REUSED") {
        return res.status(409).json({ error: "This idempotency key was already used with different content" });
      }
      return res.status(500).json({ error: "Unable to record investigation note" });
    }
  });

  router.patch("/delivery-exceptions/:id/resolve", writeLimit, requireCsrf(db), async (req, res) => {
    const id = validId(req.params.id);
    const resolution = typeof req.body?.resolution === "string" ? req.body.resolution.trim() : "";
    const expectedState = req.body?.expectedState;
    const expectedUpdatedAt = typeof req.body?.expectedUpdatedAt === "string" ? req.body.expectedUpdatedAt : null;
    if (!id || resolution.length < 4 || resolution.length > 500
      || (expectedState !== undefined && !["open", "acknowledged"].includes(expectedState))
      || !onlyKeys(req.body, ["resolution", "expectedState", "expectedUpdatedAt"])) {
      return res.status(400).json({ error: "Provide a clear delivery exception resolution" });
    }
    try {
      const outcome = await transaction(db, async () => {
        const exception = await get(db, "SELECT * FROM order_delivery_exceptions WHERE id=?", [id]);
        if (!exception) return { notFound: true };
        if (exception.status === "resolved") {
          return exception.resolution === resolution ? { exception, replayed: true } : { conflict: "The exception has already been resolved" };
        }
        if (expectedState && stateOf(exception) !== expectedState) return { conflict: "The exception state changed; reload and try again" };
        if (expectedUpdatedAt && exception.updated_at !== expectedUpdatedAt) return { conflict: "The exception changed; reload and try again" };
        const cycle = Number(exception.lifecycle_cycle || 1);
        const stamp = safeTimestamp();
        const fromState = stateOf(exception);
        const resolvedKey = exceptionEventKey(id, cycle, "resolved");
        const update = await run(db, `UPDATE order_delivery_exceptions SET status='resolved',resolution=?,
          resolved_by_user_id=?,updated_at=?,resolved_at=? WHERE id=? AND status='open'`,
        [resolution, req.user.id, stamp, stamp, id]);
        if (update.changes !== 1) return { conflict: "The exception changed; reload and try again" };
        await appendExceptionEvent(db, {
          exceptionId: id, orderId: exception.order_id, fulfillmentId: exception.fulfillment_id,
          eventKey: resolvedKey, action: "resolved", lifecycleCycle: cycle,
          fromState, toState: "resolved", actorUserId: req.user.id, note: resolution, now: stamp,
        });
        const order = await get(db, "SELECT user_id FROM orders WHERE id=?", [exception.order_id]);
        const fulfillment = await get(db, "SELECT responsible_farmer_user_id FROM order_fulfillments WHERE id=?", [exception.fulfillment_id]);
        await recordOrderEvent(db, {
          eventKey: resolvedKey,
          orderId: exception.order_id,
          fulfillmentId: exception.fulfillment_id,
          actorUserId: req.user.id,
          actorRole: "admin",
          eventType: "delivery_exception_resolved",
          details: { exceptionId: id, resolution },
          recipients: [order?.user_id, fulfillment?.responsible_farmer_user_id],
          now: stamp,
        });
        return { exception: await get(db, "SELECT * FROM order_delivery_exceptions WHERE id=?", [id]) };
      });
      if (outcome.notFound) return res.status(404).json({ error: "Delivery exception not found" });
      if (outcome.conflict) return res.status(409).json({ error: outcome.conflict });
      return res.json({ exception: outcome.exception, replayed: Boolean(outcome.replayed) });
    } catch (error) {
      if (error?.code === "IDEMPOTENCY_KEY_REUSED" || error?.code === "ORDER_EVENT_KEY_CONFLICT") {
        return res.status(409).json({ error: "This idempotency key was already used with different content" });
      }
      return res.status(500).json({ error: "Unable to resolve delivery exception" });
    }
  });

  router.post("/delivery-exceptions/:id/reopen", writeLimit, requireCsrf(db), async (req, res) => {
    const id = validId(req.params.id);
    const reason = meaningfulAssignmentReason(req.body?.reason);
    if (!id || !reason || !onlyKeys(req.body, ["reason"])) {
      return res.status(400).json({ error: "Provide a meaningful reason to reopen the delivery exception" });
    }
    try {
      const outcome = await transaction(db, async () => {
        const exception = await get(db, "SELECT * FROM order_delivery_exceptions WHERE id=?", [id]);
        if (!exception) return { notFound: true };
        if (exception.status !== "resolved") return { conflict: "Only a resolved delivery exception can be reopened" };
        const order = await get(db, "SELECT user_id,payment_status FROM orders WHERE id=?", [exception.order_id]);
        const fulfillment = await get(db, "SELECT id,status,responsible_farmer_user_id FROM order_fulfillments WHERE id=?", [exception.fulfillment_id]);
        if (!order || !fulfillment) return { conflict: "The related order is no longer available" };
        if (order.payment_status !== PAYMENT_STATUS.PAID || !ACTIVE_FULFILLMENT_STATUSES.includes(fulfillment.status)) {
          return { conflict: "A completed or cancelled delivery fulfillment cannot be reopened" };
        }
        const nextCycle = Number(exception.lifecycle_cycle || 1) + 1;
        const stamp = safeTimestamp();
        const update = await run(db, `UPDATE order_delivery_exceptions
          SET status='open',lifecycle_cycle=?,acknowledged_at=NULL,acknowledged_by_user_id=NULL,resolution=NULL,
            resolved_by_user_id=NULL,resolved_at=NULL,updated_at=?
          WHERE id=? AND status='resolved'`, [nextCycle, stamp, id]);
        if (update.changes !== 1) return { conflict: "The exception changed; reload and try again" };
        const eventKey = exceptionEventKey(id, nextCycle, "reopened");
        await appendExceptionEvent(db, {
          exceptionId: id, orderId: exception.order_id, fulfillmentId: exception.fulfillment_id,
          eventKey, action: "reopened", lifecycleCycle: nextCycle, fromState: "resolved", toState: "open",
          actorUserId: req.user.id, note: reason, now: stamp,
        });
        await recordOrderEvent(db, {
          eventKey,
          orderId: exception.order_id,
          fulfillmentId: exception.fulfillment_id,
          actorUserId: req.user.id,
          actorRole: "admin",
          eventType: "delivery_exception_reopened",
          fromStatus: "resolved",
          toStatus: "open",
          details: { exceptionId: id, reason },
          recipients: [order.user_id, fulfillment.responsible_farmer_user_id],
          now: stamp,
        });
        return { exception: await get(db, "SELECT * FROM order_delivery_exceptions WHERE id=?", [id]) };
      });
      if (outcome.notFound) return res.status(404).json({ error: "Delivery exception not found" });
      if (outcome.conflict) return res.status(409).json({ error: outcome.conflict });
      return res.json({ exception: outcome.exception });
    } catch (error) {
      if (error?.code === "IDEMPOTENCY_KEY_REUSED" || error?.code === "ORDER_EVENT_KEY_CONFLICT") {
        return res.status(409).json({ error: "This idempotency key was already used with different content" });
      }
      return res.status(500).json({ error: "Unable to reopen delivery exception" });
    }
  });

  router.patch("/fulfillments/:id/delivery-eta", writeLimit, async (req, res) => {
    const id = validId(req.params.id);
    const window = parseDeliveryEtaWindow(req.body);
    if (!id || !window) return res.status(400).json({ error: "Provide an ordered future delivery window and a reason" });
    try {
      const result = await updateFulfillmentEta(db, {
        fulfillmentId: id, actorUserId: req.user.id, actorRole: "admin", window,
      });
      if (result.notFound) return res.status(404).json({ error: "Fulfillment not found" });
      if (result.conflict) return res.status(409).json({ error: result.conflict });
      return res.json({ estimate: { earliestAt: result.estimate.earliest_at, latestAt: result.estimate.latest_at, updatedAt: result.estimate.updated_at }, replayed: Boolean(result.replayed) });
    } catch {
      return res.status(500).json({ error: "Unable to correct delivery estimate" });
    }
  });
  return router;
}

function createNotificationRouter({ db, auth }) {
  const router = express.Router();
  const writeLimit = createWriteLimiter({ name: "notification preferences", max: config.productWriteRateLimitMax, windowMs: config.productWriteRateLimitWindowMs, maxBuckets: config.rateLimitMaxBuckets });
  router.use(auth);
  router.use((_req, res, next) => { res.set("Cache-Control", "no-store"); next(); });

  router.get("/", async (req, res) => {
    try {
      const rows = await all(db, `SELECT id,order_id,event_type,title,body,read_at,created_at
        FROM user_notifications WHERE user_id=? ORDER BY created_at DESC,id DESC LIMIT 100`, [req.user.id]);
      const preferences = await get(db, "SELECT in_app_enabled,email_enabled FROM user_notification_preferences WHERE user_id=?", [req.user.id]);
      const unread = await get(db, "SELECT COUNT(*) AS count FROM user_notifications WHERE user_id=? AND read_at IS NULL", [req.user.id]);
      return res.json({
        notifications: rows,
        unreadCount: Number(unread?.count || 0),
        preferences: preferences || { in_app_enabled: 1, email_enabled: 1 },
      });
    } catch {
      return res.status(500).json({ error: "Unable to load notifications" });
    }
  });

  router.patch("/read-all", writeLimit, async (req, res) => {
    if (!onlyKeys(req.body, [])) return res.status(400).json({ error: "Invalid notification request" });
    try {
      const result = await run(db, "UPDATE user_notifications SET read_at=? WHERE user_id=? AND read_at IS NULL",
        [safeTimestamp(), req.user.id]);
      const remaining = await get(db, "SELECT COUNT(*) AS count FROM user_notifications WHERE user_id=? AND read_at IS NULL", [req.user.id]);
      return res.json({ updated: Number(result.changes || 0), unreadCount: Number(remaining?.count || 0) });
    } catch {
      return res.status(500).json({ error: "Unable to update notifications" });
    }
  });

  router.patch("/:id/read", writeLimit, async (req, res) => {
    const id = validId(req.params.id);
    if (!id || !onlyKeys(req.body, [])) return res.status(400).json({ error: "Invalid notification request" });
    try {
      const result = await run(db, "UPDATE user_notifications SET read_at=? WHERE id=? AND user_id=? AND read_at IS NULL",
        [safeTimestamp(), id, req.user.id]);
      if (result.changes) return res.json({ id, read: true });
      const existing = await get(db, "SELECT id,read_at FROM user_notifications WHERE id=? AND user_id=?", [id, req.user.id]);
      if (!existing) return res.status(404).json({ error: "Notification not found" });
      return res.json({ id, read: Boolean(existing.read_at), replayed: true });
    } catch {
      return res.status(500).json({ error: "Unable to update notification" });
    }
  });

  router.put("/preferences", writeLimit, async (req, res) => {
    if (!onlyKeys(req.body, ["inAppEnabled", "emailEnabled"])
      || typeof req.body.inAppEnabled !== "boolean" || typeof req.body.emailEnabled !== "boolean") {
      return res.status(400).json({ error: "Both notification preferences must be boolean values" });
    }
    if (req.body.emailEnabled && !req.user?.email_verified) return res.status(403).json({ error: "Verify your email before enabling email notifications" });
    try {
      await run(db, `INSERT INTO user_notification_preferences(user_id,in_app_enabled,email_enabled,updated_at)
        VALUES(?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET
          in_app_enabled=excluded.in_app_enabled,email_enabled=excluded.email_enabled,updated_at=excluded.updated_at`,
      [req.user.id, Number(req.body.inAppEnabled), Number(req.body.emailEnabled), safeTimestamp()]);
      return res.json({ preferences: { inAppEnabled: req.body.inAppEnabled, emailEnabled: req.body.emailEnabled } });
    } catch {
      return res.status(500).json({ error: "Unable to save notification preferences" });
    }
  });
  return router;
}

module.exports = {
  createAdminOrderWorkflowRouter,
  createCustomerOrderTrackingRouter,
  createFarmerOrderRouter,
  createNotificationRouter,
};
