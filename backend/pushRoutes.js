"use strict";

const express = require("express");
const push = require("./pushService");
const config = require("./config");
const { createWriteLimiter } = require("./writeLimits");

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
  router.get("/config", (_req, res) => {
    const config = push.readPushConfig();
    res.json({ enabled: config.enabled, publicKey: config.publicKey });
  });

  router.use(auth);

  router.get("/subscriptions", async (req, res) => {
    try {
      const rows = await push.listSubscriptions(db, req.user.id);
      res.json({ subscriptions: rows.map((row) => ({ id: row.id, createdAt: row.created_at, lastSeenAt: row.last_seen_at })) });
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
      return res.json({ ok: true, id: result.endpointHash });
    } catch (error) {
      return res.status(400).json({ error: error.message || "Invalid push subscription" });
    }
  });

  router.delete("/subscribe", writeLimit, async (req, res) => {
    try {
      const endpoint = req.body?.endpoint;
      const result = await push.removeSubscription(db, { userId: req.user.id, endpoint });
      return res.json({ ok: true, removed: result.removed });
    } catch {
      return res.status(400).json({ error: "Invalid push subscription request" });
    }
  });

  return router;
}

module.exports = { createPushRouter };
