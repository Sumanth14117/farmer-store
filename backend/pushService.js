"use strict";

const crypto = require("node:crypto");
const { run, get, all, transaction } = require("./sqlite");
const notificationQueue = require("./notificationQueue");
const { readVapidConfig } = require("./pushTransport");
const { inspectPushEndpoint, validatePushEndpoint } = require("./pushEndpoint");
const { readPushPolicy } = require("./pushPolicy");

// Web Push is opt-in and disabled by default. Without a complete and valid VAPID
// configuration the server cannot deliver. The public key is safe to expose; the
// private key never leaves the server.
function readPushConfig() {
  return readVapidConfig();
}

function isPushConfigured() {
  return readPushConfig().enabled && transportReady();
}

// The worker reports its own state. An enqueue must not create work that no
// worker can process, so operational delivery requires a valid configuration,
// an enabled worker and a worker that started successfully.
let workerState = { available: null, reason: null };

function setWorkerState({ available, reason = null }) {
  workerState = { available: available === null ? null : Boolean(available), reason: reason || null };
}

// The transport reports whether `web-push` accepted the configured keys. Until
// the server builds a transport the structural VAPID check is the only evidence;
// after that the transport decides. A structural `ready` alone never makes the
// delivery status operational.
let transportState = { known: false, configured: null, reason: null };

function setTransportState({ configured = null, reason = null } = {}) {
  if (configured === null || configured === undefined) {
    transportState = { known: false, configured: null, reason: null };
    return;
  }
  transportState = { known: true, configured: configured === true, reason: reason || null };
}

// Called after the worker tick has started. A worker attached to an unconfigured
// transport is not available for delivery, so enqueue and status stay truthful
// and jobs cannot accumulate silently.
function reportWorkerStarted({ transport } = {}) {
  const configured = transport?.configured === true;
  const reason = transport?.reason || null;
  setTransportState({ configured, reason });
  if (configured) setWorkerState({ available: true, reason: null });
  else setWorkerState({ available: false, reason: reason || "transport_unconfigured" });
}

function transportReady() {
  return transportState.known ? transportState.configured === true : true;
}

// config is read lazily so importing this module never validates the whole
// server configuration (startup validation stays in index.js).
function pushWorkerEnabled() {
  return require("./config").pushNotificationWorkerEnabled;
}

function isPushDeliveryOperational() {
  return isPushConfigured() && pushWorkerEnabled() && workerState.available === true;
}

// One status object feeds the public configuration endpoint and the admin view.
// `configured` means the transport accepted the keys; `status` is operational and
// is `ready` only when a started worker can actually process queued jobs. The two
// stay distinct so a valid transport with a disabled or failed worker is never
// advertised as ready, and the reason code says which stage is unavailable.
function deliveryUnavailableReason(vapid, transportConfigured) {
  if (!vapid.enabled) return vapid.reason;
  if (!transportConfigured) return transportState.reason || "transport_unavailable";
  if (!pushWorkerEnabled()) return "worker_disabled";
  if (workerState.available !== true) return workerState.reason || "worker_unavailable";
  return null;
}

function getPushStatus() {
  const vapid = readPushConfig();
  const configured = vapid.enabled && transportReady();
  const workerEnabled = pushWorkerEnabled();
  const workerAvailable = workerState.available;
  const operational = configured && workerEnabled && workerAvailable === true;
  const transportStatus = transportState.known
    ? (transportState.configured ? "ready" : "unavailable")
    : "unknown";
  return {
    configured,
    status: operational ? "ready" : (vapid.enabled ? "unavailable" : vapid.status),
    vapidStatus: vapid.status,
    reason: vapid.reason,
    deliveryReason: operational ? null : deliveryUnavailableReason(vapid, configured),
    transportStatus,
    transportReason: transportState.reason,
    workerEnabled,
    workerAvailable,
    workerReason: workerState.reason,
    deliveryOperational: operational,
  };
}

function endpointHash(endpoint) {
  return crypto.createHash("sha256").update(String(endpoint)).digest("hex");
}

function normalizeSubscription(value) {
  if (!value || typeof value !== "object") throw new Error("A push subscription is required");
  const endpoint = typeof value.endpoint === "string" ? value.endpoint.trim() : "";
  if (endpoint.length < 20 || endpoint.length > 2048) throw new Error("The push endpoint is invalid");
  // Cheap structural checks first (HTTPS, allow-list, no IP literal, no port).
  const inspected = inspectPushEndpoint(endpoint);
  const keys = value.keys;
  if (!keys || typeof keys !== "object") throw new Error("The push subscription keys are missing");
  const p256dh = typeof keys.p256dh === "string" ? keys.p256dh : "";
  const auth = typeof keys.auth === "string" ? keys.auth : "";
  if (!/^[A-Za-z0-9_-]{40,200}={0,2}$/.test(p256dh)) throw new Error("The push subscription public key is invalid");
  if (!/^[A-Za-z0-9_-]{8,100}={0,2}$/.test(auth)) throw new Error("The push subscription auth secret is invalid");
  return { endpoint: inspected.endpoint, p256dh, auth };
}

// Inactive devices are removed for the same user only. The threshold comes from
// PUSH_SUBSCRIPTION_INACTIVE_DAYS (0 disables the cleanup).
async function pruneInactiveSubscriptions(db, { userId, keepHash = null, now = new Date() } = {}) {
  const days = readPushPolicy().inactiveDays;
  if (!days) return 0;
  const result = await run(db, `DELETE FROM push_subscriptions
    WHERE user_id=? AND COALESCE(last_seen_at,created_at) < datetime(?, ?)
      AND (? IS NULL OR endpoint_hash<>?)`,
  [userId, now.toISOString(), `-${days} days`, keepHash, keepHash]);
  return result.changes;
}

// Deterministic cap policy: the most recently seen device survives. Ties are
// broken by the newest row id. Rows are only ever removed for the owning user.
async function enforceSubscriptionCap(db, { userId, limit } = {}) {
  const cap = Number.isSafeInteger(limit) && limit > 0 ? limit : readPushPolicy().maxSubscriptionsPerUser;
  const rows = await all(db,
    `SELECT id FROM push_subscriptions WHERE user_id=?
     ORDER BY COALESCE(last_seen_at,created_at) DESC,id DESC`, [userId]);
  if (rows.length <= cap) return 0;
  const stale = rows.slice(cap).map((row) => row.id);
  const marks = stale.map(() => "?").join(",");
  const removed = await run(db, `DELETE FROM push_subscriptions WHERE user_id=? AND id IN (${marks})`,
    [userId, ...stale]);
  return removed.changes;
}

// Subscription endpoints and their p256dh/auth keys are sensitive subscription
// data. They are stored server-side in push_subscriptions, scoped to the owning
// user, never returned by the list endpoint, and never placed in a public cache.
async function saveSubscription(db, { userId, subscription, userAgent = null, now = new Date() } = {}) {
  if (!Number.isSafeInteger(Number(userId)) || Number(userId) < 1) throw new Error("A user is required");
  const normalized = normalizeSubscription(subscription);
  // Registration resolves the hostname and rejects private, loopback, link-local
  // or mixed answers. The worker repeats the check at connect time.
  await validatePushEndpoint(normalized.endpoint);
  const hash = endpointHash(normalized.endpoint);
  const stamp = now.toISOString();
  let evicted = 0;
  let pruned = 0;
  const policy = readPushPolicy();
  // One transaction per save serialises the cap check, so concurrent requests
  // cannot push a user above the limit.
  await transaction(db, async () => {
    await run(db, `INSERT INTO push_subscriptions(user_id,endpoint,endpoint_hash,p256dh,auth,user_agent,created_at,last_seen_at)
      VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(user_id,endpoint_hash) DO UPDATE SET
        endpoint=excluded.endpoint,p256dh=excluded.p256dh,auth=excluded.auth,
        user_agent=excluded.user_agent,last_seen_at=excluded.last_seen_at`,
    [userId, normalized.endpoint, hash, normalized.p256dh, normalized.auth,
      userAgent ? String(userAgent).slice(0, 500) : null, stamp, stamp]);
    pruned = await pruneInactiveSubscriptions(db, { userId, keepHash: hash, now });
    evicted = await enforceSubscriptionCap(db, { userId, limit: policy.maxSubscriptionsPerUser });
  });
  return { endpointHash: hash, evicted, pruned, maxSubscriptions: policy.maxSubscriptionsPerUser };
}

// Removal uses the same canonical form as registration: the WHATWG URL parser
// lowercases the host, removes the default HTTPS port and normalises the path.
// A registration and a removal that differ only in host casing or in a written
// `:443` therefore identify the same stored row. Removal performs structural
// validation only; it never resolves DNS, so an unusable resolver cannot block a
// user from removing a device. Removal stays scoped to the authenticated owner.
async function removeSubscription(db, { userId, endpoint } = {}) {
  if (!Number.isSafeInteger(Number(userId)) || Number(userId) < 1) throw new Error("A user is required");
  if (typeof endpoint !== "string" || endpoint.length < 20 || endpoint.length > 2048) {
    return { removed: 0, invalid: true };
  }
  let canonical;
  try {
    canonical = inspectPushEndpoint(endpoint).endpoint;
  } catch {
    return { removed: 0, invalid: true };
  }
  const removed = await run(db, "DELETE FROM push_subscriptions WHERE user_id=? AND endpoint_hash=?",
    [userId, endpointHash(canonical)]);
  return { removed: removed.changes };
}

async function listSubscriptions(db, userId) {
  return all(db, "SELECT id,created_at,last_seen_at FROM push_subscriptions WHERE user_id=? ORDER BY id DESC", [userId]);
}

// Delivery entry point. It writes durable jobs inside the caller's transaction
// and never reports a push as delivered: a queued job is only queued. A missing
// or invalid VAPID configuration, a disabled worker or a user without
// subscriptions is reported truthfully and leaves in-app notifications untouched.
async function notifyPush(db, {
  userId,
  eventKey,
  eventType,
  title,
  body,
  orderId = null,
  audience = "customer",
  linkPath = null,
  now = new Date(),
} = {}) {
  const vapid = readPushConfig();
  if (!vapid.enabled) return { queued: 0, reason: vapid.status === "invalid" ? "invalid_configuration" : "not_configured" };
  if (!transportReady()) return { queued: 0, reason: transportState.reason || "transport_unavailable" };
  if (!pushWorkerEnabled()) return { queued: 0, reason: "worker_disabled" };
  // Unknown readiness is not a buffering policy: the public endpoint reports
  // unavailable until startup has completed, so enqueue must use the same gate.
  if (workerState.available !== true) return { queued: 0, reason: workerState.reason || "worker_unavailable" };
  if (typeof eventKey !== "string" || !eventKey) return { queued: 0, reason: "missing_idempotency_key" };
  const policy = readPushPolicy();
  return notificationQueue.enqueueForUser(db, {
    userId, eventKey, eventType, title, body, orderId, audience, linkPath,
    configured: true, now, policy,
    maxAttempts: policy.maxAttempts,
    ttlMs: policy.jobTtlMs,
  });
}

module.exports = {
  enforceSubscriptionCap,
  getPushStatus,
  isPushConfigured,
  isPushDeliveryOperational,
  listSubscriptions,
  normalizeSubscription,
  notifyPush,
  pruneInactiveSubscriptions,
  readPushConfig,
  removeSubscription,
  reportWorkerStarted,
  saveSubscription,
  setTransportState,
  setWorkerState,
};
