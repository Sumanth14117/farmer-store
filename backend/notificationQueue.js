"use strict";

// Durable push delivery queue (M22). A notification job is written in the same
// SQLite transaction as the business event that caused it, so a rolled-back order
// update cannot leave an orphan push behind and a committed update cannot lose it.
//
// The queue never holds a database transaction open across a network call. A job
// is claimed atomically (compare-and-set with a lease), the transaction commits,
// then the push service is contacted outside any transaction. A crashed worker
// leaves an expired lease; the next tick reclaims the job safely.
//
// M22.1 adds: expiry and attempt limits enforced in selection and in the
// compare-and-set update, per-user and global queue bounds, fairness between
// users, bounded worker concurrency and role-derived link paths.

const { all, get, inTransaction, run, savepoint, transaction } = require("./sqlite");
const policyDefaults = require("./pushPolicy");

function isPostgres(db) {
  return db?.client === "postgres";
}

const DEFAULT_MAX_ATTEMPTS = policyDefaults.DEFAULTS.maxAttempts;
const DEFAULT_TTL_MS = policyDefaults.DEFAULTS.jobTtlHours * 60 * 60 * 1000;
const DEFAULT_LEASE_MS = 60 * 1000;
const DEFAULT_TIMEOUT_MS = 10000;
const DEFAULT_CONCURRENCY = policyDefaults.DEFAULTS.workerConcurrency;
const MAX_BACKOFF_SECONDS = 3600;
const RETRYABLE_HTTP = new Set([408, 425, 429]);

function stamp(date = new Date()) {
  const value = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(value.getTime())) throw new Error("Invalid notification timestamp");
  return value.toISOString().slice(0, 19).replace("T", " ");
}

function backoffSeconds(attempts) {
  const safeAttempts = Number.isSafeInteger(attempts) && attempts > 0 ? attempts : 1;
  return Math.min(MAX_BACKOFF_SECONDS, 30 * Math.pow(2, safeAttempts - 1));
}

// A permanent failure must never be retried forever. Subscription removal, VAPID
// rejection, a rejected endpoint and malformed payloads are permanent; timeouts,
// throttling, provider errors, DNS failures and network errors are retryable.
// Only a deterministic endpoint rejection revokes the stored subscription: a
// resolver failure must not delete a device that may work on the next attempt.
const PERMANENT_ENDPOINT_CODES = new Set([
  "PUSH_ENDPOINT_INVALID",
  "PUSH_ENDPOINT_INSECURE",
  "PUSH_ENDPOINT_PORT",
  "PUSH_ENDPOINT_CREDENTIALS",
  "PUSH_ENDPOINT_FRAGMENT",
  "PUSH_ENDPOINT_IP_LITERAL",
  "PUSH_ENDPOINT_LOCAL",
  "PUSH_ENDPOINT_HOST_NOT_ALLOWED",
  "PUSH_ENDPOINT_PRIVATE_ADDRESS",
]);

function isPermanentEndpointRejection(error) {
  return PERMANENT_ENDPOINT_CODES.has(String(error?.code || ""));
}

function classifyPushFailure(error) {
  const status = Number(error?.statusCode ?? error?.status);
  const code = String(error?.code || "");
  if (isPermanentEndpointRejection(error)) return { permanent: true, errorClass: "endpoint_rejected" };
  if (code === "PUSH_ENDPOINT_DNS" || code === "PUSH_ENDPOINT_DNS_EMPTY") {
    return { permanent: false, errorClass: "endpoint_unresolved" };
  }
  if (code === "PUSH_NOT_CONFIGURED") return { permanent: true, errorClass: "not_configured" };
  if (status === 404 || status === 410) return { permanent: true, errorClass: "subscription_gone" };
  if (status === 401 || status === 403) return { permanent: true, errorClass: "vapid_rejected" };
  if (status === 400 || status === 413) return { permanent: true, errorClass: "payload_rejected" };
  if (Number.isSafeInteger(status) && status >= 400 && status < 500 && !RETRYABLE_HTTP.has(status)) {
    return { permanent: true, errorClass: "request_rejected" };
  }
  if (code === "PUSH_TIMEOUT") return { permanent: false, errorClass: "timeout" };
  if (status === 429) return { permanent: false, errorClass: "throttled" };
  if (Number.isSafeInteger(status) && status >= 500) return { permanent: false, errorClass: "provider_error" };
  return { permanent: false, errorClass: "network_error" };
}

function pushPayload(job) {
  const orderId = job.order_id === null || job.order_id === undefined ? null : Number(job.order_id);
  return JSON.stringify({
    title: job.title,
    body: job.body,
    eventType: job.event_type,
    audience: job.audience,
    orderId,
    url: policyDefaults.safeLinkPath(job.link_path, job.audience, orderId),
    tag: `farmer-store-${job.event_type}-${orderId || "general"}`,
  });
}

function bounded(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < min || number > max) return fallback;
  return number;
}

// Expire work that can never be delivered. Processing rows are included: a
// crashed worker whose lease also outlived the TTL must not keep a row claimable.
async function expireOverdueJobs(db, now = new Date()) {
  const at = stamp(now);
  const result = await run(db, `UPDATE notification_delivery_jobs
    SET status='expired', error_class=COALESCE(error_class,'expired'), processing_lease_until=NULL,
        processing_worker=NULL, updated_at=?
    WHERE status IN ('pending','retrying','processing') AND expires_at<=?`,
  [at, at]);
  return result.changes;
}

async function expireJobsForQuota(db, { userId = null, count, reason }) {
  if (!Number.isSafeInteger(count) || count < 1) return 0;
  const at = stamp();
  // Only pending/retrying work is evicted. A job that is being sent right now is
  // never taken away from its worker. The oldest scheduled work goes first.
  const result = userId === null
    ? await run(db, `UPDATE notification_delivery_jobs
        SET status='expired', error_class=?, processing_lease_until=NULL, processing_worker=NULL, updated_at=?
      WHERE id IN (SELECT id FROM notification_delivery_jobs
        WHERE status IN ('pending','retrying') ORDER BY next_attempt_at,id LIMIT ?)`,
    [reason, at, count])
    : await run(db, `UPDATE notification_delivery_jobs
        SET status='expired', error_class=?, processing_lease_until=NULL, processing_worker=NULL, updated_at=?
      WHERE id IN (SELECT id FROM notification_delivery_jobs
        WHERE user_id=? AND status IN ('pending','retrying') ORDER BY next_attempt_at,id LIMIT ?)`,
    [reason, at, userId, count]);
  return result.changes;
}

async function enqueueForUser(db, {
  userId,
  eventKey,
  eventType,
  title,
  body,
  orderId = null,
  audience = "customer",
  linkPath = null,
  configured,
  now = new Date(),
  ttlMs,
  maxAttempts,
  policy,
} = {}) {
  if (typeof eventKey !== "string" || !eventKey || eventKey.length > 200) {
    throw new Error("A bounded idempotency key is required for notification jobs");
  }
  const target = Number(userId);
  if (!Number.isSafeInteger(target) || target < 1) return { queued: 0, reason: "no_recipient" };
  // `configured` lets the caller decide from one VAPID read per request. The
  // default keeps the queue truthful when it is called directly.
  const isConfigured = configured === undefined ? require("./pushTransport").readVapidConfig().enabled : Boolean(configured);
  if (!isConfigured) return { queued: 0, reason: "not_configured" };
  const limits = policy || policyDefaults.readPushPolicy();
  const decide = () => decideEnqueue(db, {
    target, eventKey, eventType, title, body, orderId, audience, linkPath,
    now, ttlMs, maxAttempts, limits,
  });
  // All reads that affect capacity and eviction happen only after this caller
  // owns the transaction. This avoids stale snapshots and prevents an unrelated
  // transaction on this SQLite connection from capturing these reads.
  if (inTransaction(db)) return savepoint(db, decide);
  return transaction(db, decide);
}

async function decideEnqueue(db, {
  target,
  eventKey,
  eventType,
  title,
  body,
  orderId = null,
  audience = "customer",
  linkPath = null,
  now = new Date(),
  ttlMs,
  maxAttempts,
  limits,
}) {
  // Inside the transaction the duplicate check is authoritative: the loser of a
  // same-key race observes the committed row before it expires anything.
  const duplicate = await get(db,
    "SELECT id FROM notification_delivery_jobs WHERE user_id=? AND event_key=? LIMIT 1",
    [target, eventKey]);
  if (duplicate) return { queued: 0, reason: "duplicate", evicted: 0 };

  const subscriptions = await all(db,
    `SELECT id FROM push_subscriptions WHERE user_id=?
     ORDER BY COALESCE(last_seen_at,created_at) DESC,id DESC LIMIT ?`,
    [target, limits.maxSubscriptionsPerUser]);
  if (!subscriptions.length) return { queued: 0, reason: "no_subscription" };

  const quota = Math.max(1, Number(limits.maxOutstandingJobsPerUser) || policyDefaults.DEFAULTS.maxOutstandingJobsPerUser);
  const userCounts = await get(db, `SELECT
      COALESCE(SUM(CASE WHEN status IN ('pending','retrying') THEN 1 ELSE 0 END),0) AS movable,
      COALESCE(SUM(CASE WHEN status='processing' THEN 1 ELSE 0 END),0) AS in_flight
    FROM notification_delivery_jobs WHERE user_id=?`, [target]);
  const movable = Number(userCounts?.movable || 0);
  const inFlight = Number(userCounts?.in_flight || 0);
  const need = subscriptions.length;
  const userCapacity = Math.max(0, quota - inFlight);
  const userTarget = Math.min(need, userCapacity);
  const globalCounts = await get(db, `SELECT
      COUNT(*) AS backlog,
      COALESCE(SUM(CASE WHEN status IN ('pending','retrying') THEN 1 ELSE 0 END),0) AS movable
    FROM notification_delivery_jobs WHERE status IN ('pending','retrying','processing')`);
  const backlog = Number(globalCounts?.backlog || 0);
  const globalMovable = Number(globalCounts?.movable || 0);
  const globalNonEvictable = backlog - globalMovable;
  const globalCapacity = Math.max(0, Number(limits.maxQueueSize) - globalNonEvictable);
  const toInsert = Math.min(userTarget, globalCapacity);
  const skipped = need - toInsert;

  // If the user's quota is fully occupied by processing jobs, retain the prior
  // owner-scoped cleanup of any already-over-quota scheduled rows. Global work
  // is never evicted when no insertion is possible.
  const quotaEviction = toInsert > 0
    ? Math.max(0, inFlight + movable + toInsert - quota)
    : (userTarget === 0 ? Math.max(0, inFlight + movable - quota) : 0);
  const safeQuotaEviction = Math.min(movable, quotaEviction);
  let evicted = 0;
  if (safeQuotaEviction > 0) {
    evicted += await expireJobsForQuota(db, {
      userId: target, count: safeQuotaEviction, reason: "queue_quota",
    });
  }
  if (toInsert === 0) {
    const reason = userTarget === 0 ? "queue_quota_exhausted" : "queue_capacity_exhausted";
    return { queued: 0, reason, evicted, skipped: need, partial: false };
  }

  // Preflight the exact global eviction after quota cleanup. Processing jobs
  // remain non-evictable. The capacity calculation above guarantees enough
  // eligible rows; retain this count check as a fail-closed guard before any
  // unrelated rows are changed.
  const globalEviction = Math.max(0, backlog - safeQuotaEviction + toInsert - Number(limits.maxQueueSize));
  const eligibleGlobal = Math.max(0, globalMovable - safeQuotaEviction);
  if (globalEviction > eligibleGlobal) {
    return { queued: 0, reason: "queue_capacity_exhausted", evicted, skipped: need, partial: false };
  }
  if (globalEviction > 0) {
    evicted += await expireJobsForQuota(db, { count: globalEviction, reason: "queue_backlog" });
  }

  const createdAt = stamp(now);
  const attemptLimit = bounded(maxAttempts, limits.maxAttempts, 1, 50);
  const ttl = bounded(ttlMs, limits.jobTtlMs, 1, 720 * 60 * 60 * 1000);
  const expiresAt = stamp(new Date(new Date(now).getTime() + ttl));
  const safeAudience = audience === "farmer" || audience === "admin" ? audience : "customer";
  const storedLink = policyDefaults.safeLinkPath(linkPath, safeAudience, orderId);
  let queued = 0;
  // Every insert re-checks both bounds inside the same statement, so two
  // concurrent enqueues cannot pass the same capacity check and then overflow
  // the quota. SQLite evaluates the subqueries atomically with the insert.
  for (const subscription of subscriptions.slice(0, toInsert)) {
    const insertSql = isPostgres(db)
      ? `INSERT INTO notification_delivery_jobs
      (user_id,order_id,subscription_id,event_key,event_type,audience,title,body,link_path,
       status,attempts,max_attempts,next_attempt_at,expires_at,created_at,updated_at)
      SELECT ?,?,?,?,?,?,?,?,?,'pending',0,?,?,?,?,?
      WHERE (SELECT COUNT(*) FROM notification_delivery_jobs
             WHERE user_id=? AND status IN ('pending','retrying','processing')) < ?
        AND (SELECT COUNT(*) FROM notification_delivery_jobs
             WHERE status IN ('pending','retrying','processing')) < ?
      ON CONFLICT (subscription_id, event_key) DO NOTHING`
      : `INSERT OR IGNORE INTO notification_delivery_jobs
      (user_id,order_id,subscription_id,event_key,event_type,audience,title,body,link_path,
       status,attempts,max_attempts,next_attempt_at,expires_at,created_at,updated_at)
      SELECT ?,?,?,?,?,?,?,?,?,'pending',0,?,?,?,?,?
      WHERE (SELECT COUNT(*) FROM notification_delivery_jobs
             WHERE user_id=? AND status IN ('pending','retrying','processing')) < ?
        AND (SELECT COUNT(*) FROM notification_delivery_jobs
             WHERE status IN ('pending','retrying','processing')) < ?`;
    const inserted = await run(db, insertSql,
    [target, orderId === null ? null : Number(orderId), subscription.id, eventKey, eventType, safeAudience,
      String(title).slice(0, 120), String(body).slice(0, 300), storedLink,
      attemptLimit, createdAt, expiresAt, createdAt, createdAt,
      target, quota, limits.maxQueueSize]);
    queued += inserted.changes;
  }
  if (queued === 0) {
    const stillExisting = await get(db,
      "SELECT id FROM notification_delivery_jobs WHERE user_id=? AND event_key=? LIMIT 1", [target, eventKey]);
    if (stillExisting) return { queued: 0, reason: "duplicate", evicted: 0 };
    throw new Error("Notification queue capacity changed during an atomic insert");
  }
  const partial = queued < need;
  const result = { queued, reason: partial ? "partial_capacity" : "queued", evicted };
  if (partial) {
    result.skipped = need - queued;
    result.partial = true;
  }
  return result;
}

// The selection query and the compare-and-set update both enforce the TTL and
// the attempt limit, so an expired or exhausted job is never claimed even if a
// lease expired at the same moment.
function claimable(prefix = "") {
  return `${prefix}expires_at>? AND ${prefix}attempts<${prefix}max_attempts
  AND ((${prefix}status IN ('pending','retrying') AND ${prefix}next_attempt_at<=?)
       OR (${prefix}status='processing' AND (${prefix}processing_lease_until IS NULL OR ${prefix}processing_lease_until<=?)))`;
}

async function claimNextJob(db, { workerId, leaseMs = DEFAULT_LEASE_MS, now = new Date() } = {}) {
  const at = stamp(now);
  const leaseUntil = stamp(new Date(new Date(now).getTime() + leaseMs));
  let claimed = null;
  await transaction(db, async () => {
    // Fairness: the user whose most recent delivery attempt is oldest goes
    // first. A user with a large backlog cannot starve everyone else.
    const fairnessOrder = isPostgres(db)
      ? "COALESCE((SELECT MAX(COALESCE(u.last_attempt_at, '1970-01-01 00:00:00+00'::timestamptz)) FROM notification_delivery_jobs u WHERE u.user_id = j.user_id), '1970-01-01 00:00:00+00'::timestamptz)"
      : "COALESCE((SELECT MAX(COALESCE(u.last_attempt_at, '')) FROM notification_delivery_jobs u WHERE u.user_id = j.user_id), '')";
    const row = await get(db, `SELECT j.id FROM notification_delivery_jobs j
      WHERE ${claimable("j.")}
      ORDER BY ${fairnessOrder} ASC, j.next_attempt_at, j.id
      LIMIT 1`, [at, at, at]);
    if (!row) return;
    const updated = await run(db, `UPDATE notification_delivery_jobs
      SET status='processing', attempts=attempts+1, last_attempt_at=?, processing_worker=?,
          processing_lease_until=?, updated_at=?
      WHERE id=? AND ${claimable()}`,
    [at, workerId, leaseUntil, at, row.id, at, at, at]);
    if (updated.changes === 1) claimed = row.id;
  });
  if (claimed === null) return null;
  const job = await get(db, "SELECT * FROM notification_delivery_jobs WHERE id=?", [claimed]);
  if (!job) return null;
  if (String(job.expires_at) <= at || Number(job.attempts) > Number(job.max_attempts)) {
    // Defense in depth for a row written before these limits existed.
    await finishJob(db, {
      job, workerId, now: new Date(), status: "expired", errorClass: "expired",
      lastError: "The notification expired before delivery",
    });
    return null;
  }
  return job;
}

async function finishJob(db, { job, workerId, now, status, errorClass = null, lastError = null, nextAttemptAt = null }) {
  const at = stamp(now);
  const updated = await run(db, `UPDATE notification_delivery_jobs
    SET status=?, delivered_at=CASE WHEN ?='delivered' THEN ? ELSE delivered_at END,
        next_attempt_at=COALESCE(?,next_attempt_at), last_error=?, error_class=?,
        processing_lease_until=NULL, processing_worker=NULL, updated_at=?
    WHERE id=? AND status='processing' AND processing_worker=? AND processing_lease_until>?`,
  [status, status, at, nextAttemptAt, lastError ? String(lastError).slice(0, 500) : null, errorClass,
    at, job.id, workerId, at]);
  return updated.changes === 1;
}

// A revoked device is deleted for its owner only. When `userId` is supplied the
// update and the delete are scoped to that owner, so a wrong job-to-owner mapping
// can never remove another account's device. Repeating the call is harmless.
async function revokeSubscription(db, { subscriptionId, userId = null, now = new Date(), reason = "subscription_gone" }) {
  if (!subscriptionId) return 0;
  const at = stamp(now);
  const owner = userId === null ? "" : " AND user_id=?";
  const ownerParams = userId === null ? [] : [Number(userId)];
  // Other jobs for the same device can never succeed. Fail them now instead of
  // spending the remaining retry budget on a dead endpoint.
  await run(db, `UPDATE notification_delivery_jobs
    SET status='failed', error_class=?, last_error=?, processing_lease_until=NULL,
        processing_worker=NULL, updated_at=?
    WHERE subscription_id=?${owner} AND status IN ('pending','retrying')`,
  [reason, "The push subscription is no longer valid", at, subscriptionId, ...ownerParams]);
  const removed = await run(db, `DELETE FROM push_subscriptions WHERE id=?${owner}`,
    [subscriptionId, ...ownerParams]);
  return removed.changes;
}

async function deliverJob(db, transport, job, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const workerId = job.processing_worker;
  if (!transport?.configured) {
    await finishJob(db, {
      job, workerId, now: new Date(), status: "expired", errorClass: "not_configured",
      lastError: "Push delivery is not configured on this server",
    });
    return true;
  }
  const subscription = job.subscription_id
    ? await get(db, "SELECT id,endpoint,p256dh,auth FROM push_subscriptions WHERE id=?", [job.subscription_id])
    : null;
  if (!subscription) {
    await finishJob(db, {
      job, workerId, now: new Date(), status: "failed", errorClass: "subscription_missing",
      lastError: "The push subscription is no longer registered",
    });
    return true;
  }
  // Revalidate the stored endpoint before every delivery. DNS is validated again
  // by the guarded connection, so a stored hostname cannot be re-pointed later.
  try {
    require("./pushEndpoint").inspectPushEndpoint(subscription.endpoint);
  } catch (error) {
    await finishJob(db, {
      job, workerId, now: new Date(), status: "failed", errorClass: "endpoint_rejected",
      lastError: "The stored push endpoint is not a supported push service",
    });
    await revokeSubscription(db, {
      subscriptionId: job.subscription_id,
      userId: job.user_id,
      reason: "endpoint_rejected",
    });
    return true;
  }
  let failure = null;
  try {
    await transport.send({
      subscription: { endpoint: subscription.endpoint, keys: { p256dh: subscription.p256dh, auth: subscription.auth } },
      payload: pushPayload(job),
    });
  } catch (error) {
    failure = error;
  }
  const finishedAt = new Date();
  if (!failure) {
    await finishJob(db, { job, workerId, now: finishedAt, status: "delivered" });
    return true;
  }
  const classification = classifyPushFailure(failure);
  const attempts = Number(job.attempts) || 1;
  const maxAttempts = Number(job.max_attempts) || DEFAULT_MAX_ATTEMPTS;
  const nextAt = new Date(finishedAt.getTime() + backoffSeconds(attempts) * 1000);
  const expired = nextAt.toISOString().slice(0, 19).replace("T", " ") > String(job.expires_at);
  let status = "retrying";
  if (classification.permanent || attempts >= maxAttempts) status = "failed";
  else if (expired) status = "expired";
  await finishJob(db, {
    job, workerId, now: finishedAt, status,
    errorClass: classification.errorClass,
    lastError: failure?.body || failure?.message || "Push delivery failed",
    nextAttemptAt: status === "retrying" ? stamp(nextAt) : null,
  });
  if (classification.errorClass === "subscription_gone") {
    await revokeSubscription(db, { subscriptionId: job.subscription_id, userId: job.user_id, now: finishedAt });
  }
  // A connect-time endpoint rejection is permanent: the device row is revoked
  // exactly like a stored-endpoint revalidation failure, for the owning user
  // only. The failed job keeps its `endpoint_rejected` classification.
  if (classification.errorClass === "endpoint_rejected") {
    await revokeSubscription(db, {
      subscriptionId: job.subscription_id,
      userId: job.user_id,
      now: finishedAt,
      reason: "endpoint_rejected",
    });
  }
  return true;
}

async function processOne(db, transport, {
  workerId = `push-${process.pid}`,
  leaseMs = DEFAULT_LEASE_MS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  now = new Date(),
} = {}) {
  await expireOverdueJobs(db, now);
  const job = await claimNextJob(db, { workerId, leaseMs, now });
  if (!job) return false;
  await deliverJob(db, transport, job, { timeoutMs });
  return true;
}

// Bounded concurrency: claims stay sequential and atomic, sends run in parallel
// with at most `concurrency` sockets open per batch.
async function processBatch(db, transport, {
  workerId = `push-${process.pid}`,
  leaseMs = DEFAULT_LEASE_MS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  concurrency = DEFAULT_CONCURRENCY,
  now = new Date(),
} = {}) {
  await expireOverdueJobs(db, now);
  const limit = bounded(concurrency, DEFAULT_CONCURRENCY, 1, 20);
  const claimed = [];
  for (let index = 0; index < limit; index += 1) {
    const job = await claimNextJob(db, { workerId, leaseMs, now });
    if (!job) break;
    claimed.push(job);
  }
  if (!claimed.length) return 0;
  await Promise.all(claimed.map((job) => deliverJob(db, transport, job, { timeoutMs })));
  return claimed.length;
}

function startWorker(db, {
  transport,
  intervalMs = 5000,
  batchSize = 20,
  leaseMs = DEFAULT_LEASE_MS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  concurrency = DEFAULT_CONCURRENCY,
  onError = () => {},
} = {}) {
  let stopped = false;
  let running = false;
  let inFlight = null;
  const tick = async () => {
    if (stopped || running) return;
    running = true;
    inFlight = (async () => {
      try {
        for (let processed = 0; processed < batchSize && !stopped; processed += 1) {
          const count = await processBatch(db, transport, {
            leaseMs, timeoutMs, concurrency, now: new Date(),
          });
          if (!count) break;
          processed += count - 1;
        }
      } catch (error) {
        onError(error);
      }
    })().finally(() => { running = false; inFlight = null; });
    await inFlight;
  };
  const handle = setInterval(() => { void tick(); }, intervalMs);
  handle.unref?.();
  const ready = tick();
  return {
    ready,
    stop: async () => {
      stopped = true;
      clearInterval(handle);
      if (inFlight) await inFlight.catch(() => {});
    },
  };
}

async function deliveryStatusForOrder(db, orderId, limit = 50) {
  return all(db, `SELECT id,user_id,event_key,event_type,audience,status,attempts,max_attempts,
      next_attempt_at,last_attempt_at,delivered_at,expires_at,error_class,last_error,created_at
    FROM notification_delivery_jobs WHERE order_id=? ORDER BY created_at,id LIMIT ?`,
  [orderId, Math.max(1, Math.min(200, Number(limit) || 50))]);
}

module.exports = {
  DEFAULT_CONCURRENCY,
  DEFAULT_LEASE_MS,
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_TTL_MS,
  MAX_BACKOFF_SECONDS,
  backoffSeconds,
  claimNextJob,
  classifyPushFailure,
  deliverJob,
  deliveryStatusForOrder,
  enqueueForUser,
  expireOverdueJobs,
  expireJobsForQuota,
  processBatch,
  processOne,
  pushPayload,
  revokeSubscription,
  stamp,
  startWorker,
};
