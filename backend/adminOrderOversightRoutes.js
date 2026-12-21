"use strict";

// M22 admin order oversight. Read-only order search and detail plus notification
// delivery visibility and one narrowly scoped recovery action: retrying a failed
// push job. Every retry is audited. No push endpoint or subscription key is ever
// returned by this router.

const express = require("express");
const config = require("./config");
const { requireRoles } = require("./middleware");
const { createWriteLimiter } = require("./writeLimits");
const { retryNotificationJob } = require("./repositories/notificationRetryRepository");
const { listNotificationJobs } = require("./repositories/notificationRepository");
const { listAdminOrders, getAdminOrderDetailData } = require("./repositories/adminOrderOversightRepository");
const { getPushStatus } = require("./pushService");
const { parseJson } = require("./orderTrackingService");
const { readOrderAddress } = require("./orderAddressCrypto");
const { describeDeliveryEta } = require("./etaTransparency");
const { readEtaConfiguration } = require("./deliveryModel");

const ORDER_STATUSES = new Set(["all", "pending_payment", "confirmed", "fulfilled", "cancelled", "expired"]);
const PAYMENT_STATUSES = new Set(["all", "pending", "paid", "failed", "refunded"]);
const JOB_STATUSES = new Set(["all", "pending", "processing", "delivered", "retrying", "failed", "expired"]);
const SAFE_DETAIL_KEYS = new Set([
  "note", "earliestAt", "latestAt", "approximate", "reason", "imported",
  "modelVersion", "exceptionId", "assignmentId", "deliveryTimestampAvailable",
]);

function validId(value) {
  return typeof value === "string" && /^[1-9]\d{0,14}$/.test(value) ? Number(value) : null;
}

function positiveInteger(value, fallback, max) {
  if (typeof value !== "string" || !/^\d{1,6}$/.test(value)) return fallback;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= max ? parsed : fallback;
}

function validDate(value) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
}

function escapeLike(value) {
  return String(value).replace(/[\\%_]/g, (character) => `\\${character}`);
}

function safeDetails(value) {
  const parsed = parseJson(value, {});
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const output = {};
  for (const key of Object.keys(parsed)) {
    if (!SAFE_DETAIL_KEYS.has(key)) continue;
    const entry = parsed[key];
    if (typeof entry === "string") output[key] = entry.slice(0, 300);
    else if (typeof entry === "number" || typeof entry === "boolean" || entry === null) output[key] = entry;
  }
  return output;
}

function notificationJob(row) {
  return {
    id: Number(row.id),
    userId: Number(row.user_id),
    eventKey: row.event_key,
    eventType: row.event_type,
    audience: row.audience,
    status: row.status,
    attempts: Number(row.attempts),
    maxAttempts: Number(row.max_attempts),
    nextAttemptAt: row.next_attempt_at,
    lastAttemptAt: row.last_attempt_at,
    deliveredAt: row.delivered_at,
    expiresAt: row.expires_at,
    errorClass: row.error_class,
    lastError: row.last_error,
    createdAt: row.created_at,
  };
}

function registerAdminOrderOversightRouter({ db, auth, sharedDb }) {
  const router = express.Router();
  const writeLimit = createWriteLimiter({
    name: "admin notification recovery",
    max: config.orderCancelRateLimitMax,
    windowMs: config.orderRateLimitWindowMs,
    maxBuckets: config.rateLimitMaxBuckets,
  });
  router.use(auth, requireRoles("admin"));
  router.use((_req, res, next) => { res.set("Cache-Control", "no-store"); next(); });

  router.get("/orders", async (req, res) => {
    const status = typeof req.query.status === "string" && req.query.status ? req.query.status : "all";
    const paymentStatus = typeof req.query.paymentStatus === "string" && req.query.paymentStatus ? req.query.paymentStatus : "all";
    const from = typeof req.query.from === "string" ? req.query.from : "";
    const to = typeof req.query.to === "string" ? req.query.to : "";
    const q = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 80) : "";
    if (!ORDER_STATUSES.has(status) || !PAYMENT_STATUSES.has(paymentStatus)
      || (from && !validDate(from)) || (to && !validDate(to)) || (from && to && from > to)) {
      return res.status(400).json({ error: "Invalid order status, payment status or date range" });
    }
    if (q && !/^[\w@.\-+/ ]{1,80}$/.test(q)) return res.status(400).json({ error: "Search text is invalid" });
    const limit = positiveInteger(req.query.limit, 25, 100);
    const offset = positiveInteger(req.query.offset, 0, 100000) || 0;
    const like = `%${escapeLike(q)}%`;
    const handle = sharedDb || require("./sharedDatabase").createSharedDatabase({ env: process.env, sqliteDb: db });
    try {
      const { rows, total } = await listAdminOrders(handle, { status, paymentStatus, from, to, q, like, limit, offset });
      return res.json({ orders: rows, total, limit, offset });
    } catch {
      return res.status(500).json({ error: "Unable to load orders" });
    }
  });

  router.get("/orders/:id", async (req, res) => {
    const id = validId(req.params.id);
    if (!id) return res.status(400).json({ error: "Invalid order ID" });
    try {
      const handle = sharedDb || require("./sharedDatabase").createSharedDatabase({ env: process.env, sqliteDb: db });
      const data = await getAdminOrderDetailData(handle, id);
      if (!data) return res.status(404).json({ error: "Order not found" });
      const { order, events, fulfillments, cancellations, refunds, jobs } = data;
      return res.json({
        order: {
          id: Number(order.id),
          status: order.status,
          paymentStatus: order.payment_status,
          total: Number(order.total),
          currency: order.currency || "INR",
          createdAt: order.created_at,
          paidAt: order.paid_at,
          address: {
            // Oversight needs only the destination PIN to understand coverage; keep
            // street-level customer address details in the authorized exception workflow.
            pincode: readOrderAddress(order, { expectedOrderId: order.id }).pincode || "",
          },
          items: parseJson(order.items, []),
          couponCode: order.coupon_code_snapshot || null,
          discountMinor: Number(order.discount_minor || 0),
        },
        customer: { id: Number(order.user_id), name: order.customer_name, email: order.customer_email, status: order.customer_status },
        events: events.map((event) => ({
          id: Number(event.id),
          fulfillmentId: event.fulfillment_id === null ? null : Number(event.fulfillment_id),
          actorRole: event.actor_role,
          eventType: event.event_type,
          fromStatus: event.from_status,
          toStatus: event.to_status,
          details: safeDetails(event.details_json),
          createdAt: event.created_at,
        })),
        fulfillments: fulfillments.map((fulfillment) => ({
          id: Number(fulfillment.id),
          farmerUserId: fulfillment.farmer_user_id === null ? null : Number(fulfillment.farmer_user_id),
          farmName: fulfillment.farm_name || null,
          responsibleFarmerUserId: fulfillment.responsible_farmer_user_id === null ? null : Number(fulfillment.responsible_farmer_user_id),
          responsibleFarmName: fulfillment.responsible_farm_name || null,
          ownershipStatus: fulfillment.ownership_status,
          delivery: fulfillment.delivery_method ? {
            method: fulfillment.delivery_method,
            coverage: fulfillment.coverage_result,
            distanceMeters: fulfillment.distance_meters_rounded === null ? null : Number(fulfillment.distance_meters_rounded),
            earliestAt: fulfillment.earliest_at || null,
            latestAt: fulfillment.latest_at || null,
            eta: describeDeliveryEta({
              method: fulfillment.delivery_method,
              earliestAt: fulfillment.earliest_at || null,
              latestAt: fulfillment.latest_at || null,
              updatedAt: fulfillment.eta_updated_at || null,
              quotedAt: fulfillment.quoted_at || null,
              updatedByRole: fulfillment.updated_by_role || null,
              modelVersion: fulfillment.model_version || null,
              currentModelVersion: readEtaConfiguration().enabled ? readEtaConfiguration().modelVersion : null,
              fulfillmentStatus: fulfillment.status,
              progressAt: fulfillment.progress_at || null,
              responsibilityChangedAt: fulfillment.responsibility_changed_at || null,
              etaEventId: fulfillment.eta_event_id, progressEventId: fulfillment.progress_event_id,
              responsibilityEventId: fulfillment.responsibility_event_id,
              exceptionAt: fulfillment.exception_at || null, exceptionEventId: fulfillment.exception_event_id,
              openExceptionCount: Number(fulfillment.open_delivery_exception_count || 0),
            }),
            openExceptionCount: Number(fulfillment.open_delivery_exception_count || 0),
          } : null,
          status: fulfillment.status,
          acceptedAt: fulfillment.accepted_at,
          dispatchedAt: fulfillment.dispatched_at,
          deliveredAt: fulfillment.delivered_at,
          createdAt: fulfillment.created_at,
          updatedAt: fulfillment.updated_at,
          items: parseJson(fulfillment.items_snapshot_json, []),
        })),
        cancellationRequests: cancellations,
        refundRequests: refunds,
        notificationDeliveries: jobs.map(notificationJob),
        pushConfigured: getPushStatus().configured,
        pushStatus: getPushStatus(),
      });
    } catch {
      return res.status(500).json({ error: "Unable to load order details" });
    }
  });

  router.get("/notifications", async (req, res) => {
    const status = typeof req.query.status === "string" && req.query.status ? req.query.status : "all";
    if (!JOB_STATUSES.has(status)) return res.status(400).json({ error: "Invalid notification delivery status" });
    const orderId = req.query.orderId === undefined ? null : validId(String(req.query.orderId));
    if (req.query.orderId !== undefined && !orderId) return res.status(400).json({ error: "Invalid order ID" });
    const limit = positiveInteger(req.query.limit, 50, 200);
    const offset = positiveInteger(req.query.offset, 0, 100000) || 0;
    try {
      const handle = sharedDb || require("./sharedDatabase").createSharedDatabase({ env: process.env, sqliteDb: db });
      const { rows, counts } = await listNotificationJobs(handle, { status, orderId, limit, offset });
      const summary = Object.fromEntries(["pending", "processing", "delivered", "retrying", "failed", "expired"]
        .map((key) => [key, 0]));
      for (const row of counts) summary[row.status] = Number(row.n);
      return res.json({
        deliveries: rows.map((row) => ({ ...notificationJob(row), orderId: row.order_id === null ? null : Number(row.order_id) })),
        summary,
        pushConfigured: getPushStatus().configured,
        pushStatus: getPushStatus(),
      });
    } catch {
      return res.status(500).json({ error: "Unable to load notification deliveries" });
    }
  });

  router.post("/notifications/:id/retry", writeLimit, async (req, res) => {
    const id = validId(req.params.id);
    if (!id) return res.status(400).json({ error: "Invalid notification job ID" });
    if (req.body && typeof req.body === "object" && Object.keys(req.body).length) {
      return res.status(400).json({ error: "A retry takes no request body" });
    }
    try {
      const handle = sharedDb || require("./sharedDatabase").createSharedDatabase({ env: process.env, sqliteDb: db });
      const pushStatus = getPushStatus();
      const result = await retryNotificationJob(handle, {
        jobId: id,
        actorUserId: req.user.id,
        requestId: req.id,
        deliveryOperational: pushStatus.deliveryOperational === true,
      });
      if (result.outcome === "missing") return res.status(404).json({ error: "Notification job not found" });
      if (result.outcome === "not_retryable") {
        return res.status(409).json({ error: "Only a failed or expired notification can be retried" });
      }
      if (result.outcome === "expired") {
        return res.status(409).json({
          error: "The notification has expired and cannot be retried. A new event or in-app notification is needed.",
          code: "NOTIFICATION_EXPIRED",
        });
      }
      if (result.outcome === "revoked") return res.status(409).json({ error: "The device subscription is no longer registered" });
      if (result.outcome === "push_unavailable") {
        return res.status(409).json({
          error: "Push delivery is unavailable on this server",
          code: "PUSH_DELIVERY_UNAVAILABLE",
          reason: pushStatus.deliveryReason || "unavailable",
        });
      }
      if (result.outcome === "changed") {
        return res.status(409).json({ error: "The notification job changed; reload and try again" });
      }
      return res.json({ job: { id, status: "pending", attempts: 0, maxAttempts: result.maxAttempts } });
    } catch {
      return res.status(500).json({ error: "Unable to retry notification delivery" });
    }
  });

  return router;
}

module.exports = { registerAdminOrderOversightRouter, safeDetails };
