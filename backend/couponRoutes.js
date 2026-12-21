const express = require("express");
const { requireAdmin } = require("./middleware");
const config = require("./config");
const { createWriteLimiter } = require("./writeLimits");
const {
  listCouponOptions,
  listCoupons,
  createCoupon,
  updateCoupon,
  archiveCoupon,
} = require("./repositories/couponRepository");

function isUniqueCouponError(error) {
  return Boolean(error) && (error.code === "SQLITE_CONSTRAINT_UNIQUE" || error.code === "23505"
    || (error.code === "SQLITE_CONSTRAINT" && /UNIQUE constraint failed/i.test(String(error.message || ""))));
}

function createAdminCouponRouter({ db, auth, sharedDb }) {
  const router = express.Router();
  router.use(auth, requireAdmin);
  const handle = () => sharedDb || require("./sharedDatabase").createSharedDatabase({ env: process.env, sqliteDb: db });
  const writeLimit = createWriteLimiter({
    name: "coupon management",
    max: config.orderRateLimitMax,
    windowMs: config.orderRateLimitWindowMs,
    maxBuckets: config.rateLimitMaxBuckets,
  });

  router.get("/options", async (_req, res) => {
    try {
      return res.json(await listCouponOptions(handle()));
    } catch {
      return res.status(500).json({ error: "Unable to load coupon options" });
    }
  });

  router.get("/", async (req, res) => {
    const query = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 40) : "";
    const status = typeof req.query.status === "string" ? req.query.status : "";
    if (status && !["active", "scheduled", "inactive", "expired", "archived"].includes(status)) return res.status(400).json({ error: "Invalid coupon status filter" });
    const parsePageValue = (value, fallback, maximum) => {
      if (value === undefined) return fallback;
      if (typeof value !== "string" || !/^\d+$/.test(value)) return null;
      const parsed = Number(value);
      return Number.isSafeInteger(parsed) && parsed <= maximum ? parsed : null;
    };
    const limit = parsePageValue(req.query.limit, 200, 200);
    const offset = parsePageValue(req.query.offset, 0, 1000000);
    if (!limit || limit < 1 || offset === null) return res.status(400).json({ error: "Invalid coupon pagination" });
    try {
      return res.json(await listCoupons(handle(), { query, status, limit, offset }));
    } catch {
      return res.status(500).json({ error: "Unable to load coupons" });
    }
  });

  router.post("/", writeLimit, async (req, res) => {
    try {
      const coupon = await createCoupon(handle(), { input: req.body, actorUserId: req.user.id, requestId: req.id });
      return res.status(201).json({ coupon });
    } catch (error) {
      if (error && error.code === "COUPON_VALIDATION") return res.status(400).json({ error: error.message });
      if (isUniqueCouponError(error)) return res.status(409).json({ error: "A coupon with this code already exists" });
      return res.status(500).json({ error: "Unable to create coupon" });
    }
  });

  router.patch("/:id", writeLimit, async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: "Invalid coupon ID" });
    try {
      const result = await updateCoupon(handle(), { couponId: id, input: req.body, actorUserId: req.user.id, requestId: req.id });
      if (result.outcome === "missing") return res.status(404).json({ error: "Coupon not found" });
      return res.json({ coupon: result.coupon });
    } catch (error) {
      if (error && (error.code === "COUPON_VALIDATION" || (error instanceof Error && !error.code))) return res.status(400).json({ error: error.message });
      if (isUniqueCouponError(error)) return res.status(409).json({ error: "A coupon with this code already exists" });
      return res.status(500).json({ error: "Unable to update coupon" });
    }
  });

  router.post("/:id/archive", writeLimit, async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: "Invalid coupon ID" });
    try {
      const archived = await archiveCoupon(handle(), { couponId: id, actorUserId: req.user.id, requestId: req.id });
      if (!archived) return res.status(404).json({ error: "Coupon not found" });
      return res.json({ archived: true });
    } catch {
      return res.status(500).json({ error: "Unable to archive coupon" });
    }
  });

  return router;
}

module.exports = { createAdminCouponRouter };
