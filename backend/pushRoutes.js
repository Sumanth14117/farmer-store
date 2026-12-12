"use strict";

const express = require("express");
const push = require("./pushService");
const config = require("./config");
const { createWriteLimiter } = require("./writeLimits");

const PUBLIC_ERROR = "The push subscription is not valid for this server";

function safeErrorMessage(error) {
  // Endpoint failures carry a stable code. Any other failure is reported with a
  // generic message so a database or DNS detail is not reflected to the client.
  const code = typeof error?.code === "string" && /^PUSH_ENDPOINT_[A-Z_]+$/.test(error.code) ? error.code : null;
  if (code) return { error: error.message || PUBLIC_ERROR, code };
  if (error?.message && /^The push (endpoint|subscription)/.test(error.message)) {
    return { error: error.message, code: null };
  }
  return { error: PUBLIC_ERROR, code: null };
}

function createPushRouter({ db, auth }) {
  const router = express.Router();
  const writeLimit = createWriteLimiter({
    name: "push subscription",
    max: config.productWriteRateLimitMax,
    windowMs: config.productWriteRateLimitWindowMs,
    maxBuckets: config.rateLimitMaxBuckets,
  });
  router.use((_req, res, next) => { res.set("Cache-Control", "no-store"); next(); });

  // Public: lets an anonymous visitor decide whether to ask for permission.
  // `enabled` is operational delivery, not merely a configured transport: a
  // disabled or failed worker makes it false even when the VAPID keys are valid.
  // `status` is `ready` only for the same operational state. The public key is
  // still served once the transport accepted the keys, so a browser can subscribe
  // for later delivery, but nothing advertises delivery that cannot happen. Only
  // reason codes are exposed, never private key material or internal errors.
  router.get("/config", (_req, res) => {
    const status = push.getPushStatus();
    res.json({
      enabled: status.deliveryOperational,
      publicKey: status.configured ? push.readPushConfig().publicKey : "",
      status: status.status,
      reason: status.deliveryReason,
    });
  });

  router.use(auth);

  router.get("/subscriptions", async (req, res) => {
    try {
      const rows = await push.listSubscriptions(db, req.user.id);
      res.json({
        subscriptions: rows.map((row) => ({ id: row.id, createdAt: row.created_at, lastSeenAt: row.last_seen_at })),
      });
    } catch {
      res.status(500).json({ error: "Unable to load push subscriptions" });
    }
  });

  router.post("/subscribe", writeLimit, async (req, res) => {
    if (req.body?.endpoint === undefined && req.body?.subscription === undefined) {
      return res.status(400).json({ error: "A push subscription is required" });
    }
    try {
      const subscription = req.body?.subscription ?? req.body;
      const result = await push.saveSubscription(db, {
        userId: req.user.id,
        subscription,
        userAgent: req.get("user-agent"),
      });
      return res.json({
        ok: true,
        id: result.endpointHash,
        evicted: result.evicted,
        maxSubscriptions: result.maxSubscriptions,
      });
    } catch (error) {
      return res.status(400).json(safeErrorMessage(error));
    }
  });

  router.delete("/subscribe", writeLimit, async (req, res) => {
    try {
      const endpoint = req.body?.endpoint;
      const result = await push.removeSubscription(db, { userId: req.user.id, endpoint });
      if (result.invalid) return res.status(400).json({ error: PUBLIC_ERROR, code: "PUSH_ENDPOINT_INVALID" });
      return res.json({ ok: true, removed: result.removed });
    } catch {
      return res.status(400).json({ error: "Invalid push subscription request" });
    }
  });

  return router;
}

module.exports = { createPushRouter, safeErrorMessage };
