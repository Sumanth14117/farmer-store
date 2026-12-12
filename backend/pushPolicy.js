"use strict";

// M22.1 bounded-resource policy for push notifications. Every value is read
// from the environment with a documented default and a hard upper bound. A
// malformed runtime value falls back to the default instead of throwing, so a
// bad deployment value cannot stop order processing. Startup validation in
// config.js rejects the same malformed values with a clear message.

const BOUNDS = Object.freeze({
  PUSH_MAX_SUBSCRIPTIONS_PER_USER: [1, 50],
  PUSH_MAX_OUTSTANDING_JOBS_PER_USER: [1, 1000],
  PUSH_NOTIFICATION_MAX_QUEUE_SIZE: [10, 100000],
  PUSH_NOTIFICATION_MAX_ATTEMPTS: [1, 50],
  PUSH_NOTIFICATION_JOB_TTL_HOURS: [1, 720],
  PUSH_SUBSCRIPTION_INACTIVE_DAYS: [0, 365],
  PUSH_NOTIFICATION_WORKER_CONCURRENCY: [1, 20],
});

const DEFAULTS = Object.freeze({
  maxSubscriptionsPerUser: 10,
  maxOutstandingJobsPerUser: 100,
  maxQueueSize: 5000,
  maxAttempts: 6,
  jobTtlHours: 168,
  inactiveDays: 30,
  workerConcurrency: 4,
});

function readInteger(name, fallback, env, invalid) {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const [min, max] = BOUNDS[name];
  if (!/^\d{1,7}$/.test(String(raw).trim())) {
    invalid.push(name);
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    invalid.push(name);
    return fallback;
  }
  return value;
}

function readPushPolicy(env = process.env) {
  const invalid = [];
  const policy = {
    maxSubscriptionsPerUser: readInteger("PUSH_MAX_SUBSCRIPTIONS_PER_USER", DEFAULTS.maxSubscriptionsPerUser, env, invalid),
    maxOutstandingJobsPerUser: readInteger("PUSH_MAX_OUTSTANDING_JOBS_PER_USER", DEFAULTS.maxOutstandingJobsPerUser, env, invalid),
    maxQueueSize: readInteger("PUSH_NOTIFICATION_MAX_QUEUE_SIZE", DEFAULTS.maxQueueSize, env, invalid),
    maxAttempts: readInteger("PUSH_NOTIFICATION_MAX_ATTEMPTS", DEFAULTS.maxAttempts, env, invalid),
    jobTtlHours: readInteger("PUSH_NOTIFICATION_JOB_TTL_HOURS", DEFAULTS.jobTtlHours, env, invalid),
    inactiveDays: readInteger("PUSH_SUBSCRIPTION_INACTIVE_DAYS", DEFAULTS.inactiveDays, env, invalid),
    workerConcurrency: readInteger("PUSH_NOTIFICATION_WORKER_CONCURRENCY", DEFAULTS.workerConcurrency, env, invalid),
  };
  policy.jobTtlMs = policy.jobTtlHours * 60 * 60 * 1000;
  policy.invalid = invalid;
  return Object.freeze(policy);
}

// Notification destinations are role-specific application paths. A stored path
// is re-derived from the audience, so a database row or a client payload can
// never redirect a recipient to an arbitrary page.
function linkPathFor(audience, orderId) {
  const id = Number(orderId);
  const hasOrder = Number.isSafeInteger(id) && id > 0;
  if (audience === "farmer") return "/farmer/orders";
  if (audience === "admin") return "/admin/orders";
  return hasOrder ? `/orders/${id}` : "/notifications";
}

function safeLinkPath(value, audience, orderId) {
  const expected = linkPathFor(audience, orderId);
  if (typeof value !== "string" || value !== expected) return expected;
  return expected;
}

module.exports = {
  BOUNDS,
  DEFAULTS,
  linkPathFor,
  readPushPolicy,
  safeLinkPath,
};
