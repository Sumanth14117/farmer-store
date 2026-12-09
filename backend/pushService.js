"use strict";

const crypto = require("node:crypto");
const { get, run, all } = require("./sqlite");

// Web Push is opt-in and disabled by default. Without a complete VAPID
// configuration the server stores no keys and cannot deliver. The public key is
// safe to expose; the private key never leaves the server.
function readPushConfig() {
  const publicKey = String(process.env.PUSH_VAPID_PUBLIC_KEY || "").trim();
  const privateKey = String(process.env.PUSH_VAPID_PRIVATE_KEY || "").trim();
  const subject = String(process.env.PUSH_VAPID_SUBJECT || "").trim();
  const enabled = Boolean(publicKey && privateKey && /^mailto:|^https:\/\//.test(subject));
  return { enabled, publicKey: enabled ? publicKey : "", privateKey: enabled ? privateKey : "", subject: enabled ? subject : "" };
}

function isPushConfigured() {
  return readPushConfig().enabled;
}

function endpointHash(endpoint) {
  return crypto.createHash("sha256").update(String(endpoint)).digest("hex");
}

function normalizeSubscription(value) {
  if (!value || typeof value !== "object") throw new Error("A push subscription is required");
  const endpoint = typeof value.endpoint === "string" ? value.endpoint.trim() : "";
  if (endpoint.length < 20 || endpoint.length > 2048) throw new Error("The push endpoint is invalid");
  let url;
  try { url = new URL(endpoint); } catch { throw new Error("The push endpoint is invalid"); }
  if (url.protocol !== "https:") throw new Error("The push endpoint must use HTTPS");
  const keys = value.keys;
  if (!keys || typeof keys !== "object") throw new Error("The push subscription keys are missing");
  const p256dh = typeof keys.p256dh === "string" ? keys.p256dh : "";
  const auth = typeof keys.auth === "string" ? keys.auth : "";
  if (!/^[A-Za-z0-9_-]{40,200}={0,2}$/.test(p256dh)) throw new Error("The push subscription public key is invalid");
  if (!/^[A-Za-z0-9_-]{8,100}={0,2}$/.test(auth)) throw new Error("The push subscription auth secret is invalid");
  return { endpoint, p256dh, auth };
}

// Subscription endpoints and their p256dh/auth keys are sensitive subscription
// data. They are stored server-side in push_subscriptions, scoped to the owning
// user, never returned by the list endpoint, and never placed in a public cache.
// No message is sent until a real sender and valid VAPID configuration exist.
async function saveSubscription(db, { userId, subscription, userAgent = null, now = new Date() } = {}) {
  if (!Number.isSafeInteger(Number(userId)) || Number(userId) < 1) throw new Error("A user is required");
  const normalized = normalizeSubscription(subscription);
  const hash = endpointHash(normalized.endpoint);
  const stamp = now.toISOString();
  await run(db, `INSERT INTO push_subscriptions(user_id,endpoint,endpoint_hash,p256dh,auth,user_agent,created_at,last_seen_at)
    VALUES(?,?,?,?,?,?,?,?)
    ON CONFLICT(user_id,endpoint_hash) DO UPDATE SET
      endpoint=excluded.endpoint,p256dh=excluded.p256dh,auth=excluded.auth,
      user_agent=excluded.user_agent,last_seen_at=excluded.last_seen_at`,
  [userId, normalized.endpoint, hash, normalized.p256dh, normalized.auth,
    userAgent ? String(userAgent).slice(0, 500) : null, stamp, stamp]);
  return { endpointHash: hash };
}

async function removeSubscription(db, { userId, endpoint } = {}) {
  if (!Number.isSafeInteger(Number(userId)) || Number(userId) < 1) throw new Error("A user is required");
  if (typeof endpoint !== "string" || endpoint.length < 20 || endpoint.length > 2048) {
    return { removed: 0 };
  }
  const removed = await run(db, "DELETE FROM push_subscriptions WHERE user_id=? AND endpoint_hash=?",
    [userId, endpointHash(endpoint)]);
  return { removed: removed.changes };
}

async function listSubscriptions(db, userId) {
  return all(db, "SELECT id,created_at,last_seen_at FROM push_subscriptions WHERE user_id=? ORDER BY id DESC", [userId]);
}

// Event hook for future delivery. It is deliberately a no-op unless a complete
// VAPID configuration and a sender implementation exist, so the application
// never claims that a push was delivered.
async function notifyPush(db, { userId, eventType, title, body } = {}) {
  if (!isPushConfigured()) return { skipped: true, reason: "not_configured" };
  const subscriptions = await all(db, "SELECT id FROM push_subscriptions WHERE user_id=?", [userId]);
  if (!subscriptions.length) return { skipped: true, reason: "no_subscription" };
  return { skipped: true, reason: "sender_not_implemented", eventType, title, body };
}

module.exports = {
  isPushConfigured,
  listSubscriptions,
  normalizeSubscription,
  notifyPush,
  readPushConfig,
  removeSubscription,
  saveSubscription,
};
