"use strict";

// M22 admin order oversight. Read-only order search and detail plus notification
// delivery visibility and one narrowly scoped recovery action: retrying a failed
// push job. Every retry is audited. No push endpoint or subscription key is ever
// returned by this router.

const express = require("express");
const config = require("./config");
const { all, get, run } = require("./sqlite");
const { requireRoles } = require("./middleware");
const { createWriteLimiter } = require("./writeLimits");
const { appendAdminAuditEvent } = require("./adminAudit");
const { getPushStatus } = require("./pushService");
const { parseJson } = require("./orderTrackingService");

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

function registerAdminOrderOversightRouter({ db, auth }) {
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
    const predicates = `(?='all' OR o.status=?) AND (?='all' OR o.payment_status=?)
      AND (?='' OR CAST(o.id AS TEXT)=? OR u.email LIKE ? ESCAPE '\\' OR u.name LIKE ? ESCAPE '\\')
      AND (?='' OR date(o.created_at)>=date(?)) AND (?='' OR date(o.created_at)<=date(?))`;
    const params = [status, status, paymentStatus, paymentStatus, q, q, like, like, from, from, to, to];
    try {
      const [rows, total] = await Promise.all([
        all(db, `SELECT o.id,o.user_id,u.name AS customer_name,u.email AS customer_email,o.status,
            o.payment_status,o.total,o.currency,o.created_at,o.paid_at,
            (SELECT COUNT(*) FROM order_fulfillments f WHERE f.order_id=o.id) AS fulfillment_count,
            (SELECT COUNT(*) FROM order_status_events e WHERE e.order_id=o.id) AS event_count,
            (SELECT COUNT(*) FROM notification_delivery_jobs j WHERE j.order_id=o.id AND j.status='failed') AS failed_notification_count
          FROM orders o JOIN users u ON u.id=o.user_id
          WHERE ${predicates}
          ORDER BY o.created_at DESC,o.id DESC LIMIT ? OFFSET ?`,
        [...params, limit, offset]),
        get(db, `SELECT COUNT(*) AS n FROM orders o JOIN users u ON u.id=o.user_id WHERE ${predicates}`, params),
      ]);
      return res.json({ orders: rows, total: Number(total?.n || 0), limit, offset });
    } catch {
      return res.status(500).json({ error: "Unable to load orders" });
    }
  });

  router.get("/orders/:id", async (req, res) => {
    const id = validId(req.params.id);
    if (!id) return res.status(400).json({ error: "Invalid order ID" });
    try {
      const order = await get(db, `SELECT o.*,u.name AS customer_name,u.email AS customer_email,
          u.status AS customer_status
        FROM orders o JOIN users u ON u.id=o.user_id WHERE o.id=?`, [id]);
      if (!order) return res.status(404).json({ error: "Order not found" });
      const [events, fulfillments, cancellations, refunds, jobs] = await Promise.all([
        all(db, `SELECT id,fulfillment_id,actor_role,event_type,from_status,to_status,details_json,created_at
          FROM order_status_events WHERE order_id=? ORDER BY created_at,id LIMIT 200`, [id]),
        all(db, `SELECT f.id,f.farmer_user_id,f.ownership_status,f.status,f.accepted_at,f.dispatched_at,
            f.delivered_at,f.created_at,f.updated_at,f.items_snapshot_json,
            COALESCE(NULLIF(a.farm_name,''),u.name) AS farm_name
          FROM order_fulfillments f
          LEFT JOIN users u ON u.id=f.farmer_user_id
          LEFT JOIN farmer_applications a ON a.user_id=f.farmer_user_id
          WHERE f.order_id=? ORDER BY f.id`, [id]),
        all(db, `SELECT id,fulfillment_id,status,reason,decision_reason,created_at,decided_at
          FROM order_cancellation_requests WHERE order_id=? ORDER BY created_at,id`, [id]),
        all(db, `SELECT id,fulfillment_id,amount_minor,currency,status,reason,created_at,completed_at
          FROM order_refund_requests WHERE order_id=? ORDER BY created_at,id`, [id]),
        all(db, `SELECT id,user_id,event_key,event_type,audience,status,attempts,max_attempts,next_attempt_at,
            last_attempt_at,delivered_at,expires_at,error_class,last_error,created_at
          FROM notification_delivery_jobs WHERE order_id=? ORDER BY created_at,id LIMIT 100`, [id]),
      ]);
      return res.json({
        order: {
          id: Number(order.id),
          status: order.status,
          paymentStatus: order.payment_status,
          total: Number(order.total),
          currency: order.currency || "INR",
          createdAt: order.created_at,
          paidAt: order.paid_at,
          address: parseJson(order.address, {}),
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
          ownershipStatus: fulfillment.ownership_status,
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
      const [rows, counts] = await Promise.all([
        all(db, `SELECT id,user_id,order_id,event_key,event_type,audience,status,attempts,max_attempts,
            next_attempt_at,last_attempt_at,delivered_at,expires_at,error_class,last_error,created_at
          FROM notification_delivery_jobs
          WHERE (?='all' OR status=?) AND (? IS NULL OR order_id=?)
          ORDER BY created_at DESC,id DESC LIMIT ? OFFSET ?`,
        [status, status, orderId, orderId, limit, offset]),
        all(db, `SELECT status,COUNT(*) AS n FROM notification_delivery_jobs GROUP BY status`),
      ]);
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
      const job = await get(db, "SELECT * FROM notification_delivery_jobs WHERE id=?", [id]);
      if (!job) return res.status(404).json({ error: "Notification job not found" });
      if (!["failed", "expired"].includes(job.status)) {
        return res.status(409).json({ error: "Only a failed or expired notification can be retried" });
      }
      const now = new Date().toISOString().slice(0, 19).replace("T", " ");
      if (String(job.expires_at) <= now) {
        // A retry cannot extend the original delivery window. Record the
        // rejected administrative action instead of silently ignoring it.
        await appendAdminAuditEvent(db, {
          actorUserId: req.user.id,
          action: "notification.job_retry_rejected",
          entityType: "notification_job",
          entityId: id,
          metadata: { event_type: job.event_type, previous_status: job.status, previous_attempts: Number(job.attempts), reason: "expired" },
          requestId: req.id,
        });
        return res.status(409).json({
          error: "The notification has expired and cannot be retried. A new event or in-app notification is needed.",
          code: "NOTIFICATION_EXPIRED",
        });
      }
      if (!job.subscription_id) return res.status(409).json({ error: "The device subscription is no longer registered" });
      const subscription = await get(db, "SELECT id FROM push_subscriptions WHERE id=?", [job.subscription_id]);
      if (!subscription) return res.status(409).json({ error: "The device subscription is no longer registered" });
      const pushStatus = getPushStatus();
      if (pushStatus.deliveryOperational !== true) {
        return res.status(409).json({
          error: "Push delivery is unavailable on this server",
          code: "PUSH_DELIVERY_UNAVAILABLE",
          reason: pushStatus.deliveryReason || "unavailable",
        });
      }
      // The documented retry policy resets the attempt counter but never changes
      // max_attempts or the original expiry.
      const updated = await run(db, `UPDATE notification_delivery_jobs
        SET status='pending',attempts=0,next_attempt_at=CURRENT_TIMESTAMP,last_error=NULL,error_class=NULL,
            processing_worker=NULL,processing_lease_until=NULL,updated_at=CURRENT_TIMESTAMP
        WHERE id=? AND status=?`, [id, job.status]);
      if (updated.changes !== 1) return res.status(409).json({ error: "The notification job changed; reload and try again" });
      await appendAdminAuditEvent(db, {
        actorUserId: req.user.id,
        action: "notification.job_retried",
        entityType: "notification_job",
        entityId: id,
        metadata: { event_type: job.event_type, previous_status: job.status, previous_attempts: Number(job.attempts) },
        requestId: req.id,
      });
      return res.json({ job: { id, status: "pending", attempts: 0, maxAttempts: Number(job.max_attempts) } });
    } catch {
      return res.status(500).json({ error: "Unable to retry notification delivery" });
    }
  });

  return router;
}

module.exports = { registerAdminOrderOversightRouter, safeDetails };
