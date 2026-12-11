const express = require("express");
const { all, get, run, transaction } = require("./sqlite");
const { requireAdmin } = require("./middleware");
const config = require("./config");
const { createWriteLimiter } = require("./writeLimits");
const { appendAdminAuditEvent } = require("./adminAudit");
const {
  MAX_MINOR,
  normalizeCouponCode,
  normalizeTimestamp,
  safeCoupon,
  safeMinor,
} = require("./couponService");

const INPUT_FIELDS = new Set([
  "code", "discountType", "value", "minimumSubtotalMinor", "maximumDiscountMinor",
  "maxRedemptions", "maxRedemptionsPerUser", "farmerUserId", "startsAt", "expiresAt",
  "active", "productIds", "categoryIds",
]);

async function relatedIds(db, table, ids) {
  if (!ids.length) return [];
  const rows = await all(db, `SELECT id FROM ${table} WHERE id IN (${ids.map(() => "?").join(",")})`, ids);
  return rows.map((row) => Number(row.id));
}

function parseIdList(value, field) {
  if (!Array.isArray(value) || value.length > 200) throw new Error(`${field} must be an array of at most 200 IDs`);
  const ids = [];
  for (const id of value) {
    if (!Number.isSafeInteger(id) || id < 1 || ids.includes(id)) throw new Error(`${field} must contain unique positive integer IDs`);
    ids.push(id);
  }
  return ids;
}

async function normalizeInput(db, input, existing = null) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Provide coupon details");
  if (Object.keys(input).some((key) => !INPUT_FIELDS.has(key))) throw new Error("Coupon contains unsupported fields");
  const value = { ...(existing || {}), ...input };
  const normalizedCode = normalizeCouponCode(value.code);
  if (!normalizedCode) throw new Error("Code must be 3–40 letters, numbers, underscores or hyphens");
  if (!["percentage", "fixed"].includes(value.discountType)) throw new Error("Choose percentage or fixed discount");
  if (!Number.isSafeInteger(value.value) || value.value < 1
    || (value.discountType === "percentage" && value.value > 10000)
    || (value.discountType === "fixed" && value.value > MAX_MINOR)) {
    throw new Error(value.discountType === "percentage"
      ? "Percentage value must be between 0.01% and 100% in hundredths of a percent"
      : "Fixed discount must be a positive amount in minor currency units");
  }
  const minimumSubtotalMinor = value.minimumSubtotalMinor ?? 0;
  if (!safeMinor(minimumSubtotalMinor, { allowZero: true })) throw new Error("Minimum subtotal must be a non-negative integer in minor units");
  const maximumDiscountMinor = value.maximumDiscountMinor ?? null;
  if (maximumDiscountMinor !== null && !safeMinor(maximumDiscountMinor)) throw new Error("Maximum discount must be a positive integer in minor units");
  const maxRedemptions = value.maxRedemptions ?? null;
  if (maxRedemptions !== null && (!Number.isSafeInteger(maxRedemptions) || maxRedemptions < 1 || maxRedemptions > 1000000000)) throw new Error("Global redemption limit must be a positive whole number");
  const maxRedemptionsPerUser = value.maxRedemptionsPerUser === undefined ? 1 : value.maxRedemptionsPerUser;
  if (maxRedemptionsPerUser !== null && (!Number.isSafeInteger(maxRedemptionsPerUser) || maxRedemptionsPerUser < 1 || maxRedemptionsPerUser > 1000000000)) throw new Error("Per-customer redemption limit must be a positive whole number");
  const farmerUserId = value.farmerUserId ?? null;
  if (farmerUserId !== null) {
    if (!Number.isSafeInteger(farmerUserId) || farmerUserId < 1) throw new Error("Farmer must be a valid farmer account ID");
    const farmer = await get(db, `SELECT u.id FROM users u JOIN farmer_applications a ON a.user_id=u.id
      WHERE u.id=? AND u.role='farmer' AND u.status='active' AND a.status='approved'`, [farmerUserId]);
    if (!farmer) throw new Error("Choose an active, approved farmer");
  }
  const startsAt = normalizeTimestamp(value.startsAt, "Start date");
  const expiresAt = normalizeTimestamp(value.expiresAt, "Expiry date");
  if (startsAt && expiresAt && expiresAt <= startsAt) throw new Error("Expiry must be later than the start date");
  if (typeof value.active !== "boolean") throw new Error("Active must be true or false");
  const productIds = parseIdList(value.productIds ?? [], "Product restrictions");
  const categoryIds = parseIdList(value.categoryIds ?? [], "Category restrictions");
  if ((await relatedIds(db, "products", productIds)).length !== productIds.length) throw new Error("One or more restricted products do not exist");
  const categories = await all(db, `SELECT id FROM product_categories WHERE id IN (${categoryIds.map(() => "?").join(",")}) AND active=1`, categoryIds);
  if (categories.length !== categoryIds.length) throw new Error("One or more restricted categories are missing or inactive");
  return {
    code: normalizedCode,
    normalizedCode,
    discountType: value.discountType,
    value: value.value,
    minimumSubtotalMinor,
    maximumDiscountMinor,
    maxRedemptions,
    maxRedemptionsPerUser,
    farmerUserId,
    startsAt,
    expiresAt,
    active: value.active ? 1 : 0,
    productIds,
    categoryIds,
  };
}

async function couponWithDetails(db, row) {
  const [products, categories, usage] = await Promise.all([
    all(db, "SELECT product_id FROM coupon_products WHERE coupon_id=? ORDER BY product_id", [row.id]),
    all(db, "SELECT category_id FROM coupon_categories WHERE coupon_id=? ORDER BY category_id", [row.id]),
    get(db, "SELECT COUNT(*) AS total,SUM(CASE WHEN status='reserved' THEN 1 ELSE 0 END) AS reserved,SUM(CASE WHEN status='consumed' THEN 1 ELSE 0 END) AS consumed FROM coupon_redemptions WHERE coupon_id=?", [row.id]),
  ]);
  return {
    ...safeCoupon(row),
    farmerName: row.farmer_name || null,
    productIds: products.map((entry) => Number(entry.product_id)),
    categoryIds: categories.map((entry) => Number(entry.category_id)),
    usage: { reserved: Number(usage.reserved || 0), consumed: Number(usage.consumed || 0), total: Number(usage.total || 0) },
  };
}

async function replaceRestrictions(db, couponId, productIds, categoryIds) {
  await run(db, "DELETE FROM coupon_products WHERE coupon_id=?", [couponId]);
  await run(db, "DELETE FROM coupon_categories WHERE coupon_id=?", [couponId]);
  for (const id of productIds) await run(db, "INSERT INTO coupon_products(coupon_id,product_id) VALUES(?,?)", [couponId, id]);
  for (const id of categoryIds) await run(db, "INSERT INTO coupon_categories(coupon_id,category_id) VALUES(?,?)", [couponId, id]);
}

function createAdminCouponRouter({ db, auth }) {
  const router = express.Router();
  router.use(auth, requireAdmin);
  const writeLimit = createWriteLimiter({
    name: "coupon management",
    max: config.orderRateLimitMax,
    windowMs: config.orderRateLimitWindowMs,
    maxBuckets: config.rateLimitMaxBuckets,
  });

  router.get("/options", async (_req, res) => {
    try {
      const [farmers, categories] = await Promise.all([
        all(db, `SELECT u.id,COALESCE(a.farm_name,u.name) AS name FROM users u
          JOIN farmer_applications a ON a.user_id=u.id
          WHERE u.role='farmer' AND u.status='active' AND a.status='approved' ORDER BY name COLLATE NOCASE`),
        all(db, "SELECT id,name FROM product_categories WHERE active=1 ORDER BY name COLLATE NOCASE"),
      ]);
      return res.json({ farmers, categories });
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
    const where = [], params = [];
    if (query) { where.push("c.code LIKE ? ESCAPE '\\'"); params.push(`%${query.replace(/[\\%_]/g, "\\$&")}%`); }
    if (status === "active") where.push("c.active=1 AND c.archived_at IS NULL AND (c.starts_at IS NULL OR c.starts_at<=CURRENT_TIMESTAMP) AND (c.expires_at IS NULL OR c.expires_at>CURRENT_TIMESTAMP)");
    if (status === "scheduled") where.push("c.active=1 AND c.archived_at IS NULL AND c.starts_at>CURRENT_TIMESTAMP");
    if (status === "inactive") where.push("c.active=0 AND c.archived_at IS NULL");
    if (status === "expired") where.push("c.archived_at IS NULL AND c.expires_at<=CURRENT_TIMESTAMP");
    if (status === "archived") where.push("c.archived_at IS NOT NULL");
    try {
      const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
      const [rows, count] = await Promise.all([all(db, `SELECT c.*,COALESCE(a.farm_name,u.name) AS farmer_name FROM coupons c
        LEFT JOIN users u ON u.id=c.farmer_user_id LEFT JOIN farmer_applications a ON a.user_id=u.id
        ${whereSql}
        ORDER BY c.created_at DESC,c.id DESC LIMIT ? OFFSET ?`, [...params, limit, offset]),
      get(db, `SELECT COUNT(*) AS total FROM coupons c ${whereSql}`, params)]);
      return res.json({
        coupons: await Promise.all(rows.map((row) => couponWithDetails(db, row))),
        pagination: { limit, offset, total: Number(count.total), hasMore: offset + rows.length < Number(count.total) },
      });
    } catch {
      return res.status(500).json({ error: "Unable to load coupons" });
    }
  });

  router.post("/", writeLimit, async (req, res) => {
    let input;
    try { input = await normalizeInput(db, req.body); }
    catch (error) { return res.status(400).json({ error: error.message }); }
    try {
      const result = await transaction(db, async () => {
        const inserted = await run(db, `INSERT INTO coupons(code,normalized_code,discount_type,value,minimum_subtotal_minor,
          maximum_discount_minor,max_redemptions,max_redemptions_per_user,farmer_user_id,starts_at,expires_at,active,created_by)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [input.code, input.normalizedCode, input.discountType, input.value, input.minimumSubtotalMinor,
          input.maximumDiscountMinor, input.maxRedemptions, input.maxRedemptionsPerUser, input.farmerUserId,
          input.startsAt, input.expiresAt, input.active, req.user.id]);
        await replaceRestrictions(db, inserted.lastID, input.productIds, input.categoryIds);
        const row = await get(db, "SELECT * FROM coupons WHERE id=?", [inserted.lastID]);
        const detail = await couponWithDetails(db, row);
        detail.farmerName = input.farmerUserId === null ? null : (await get(db, "SELECT COALESCE(a.farm_name,u.name) AS name FROM users u LEFT JOIN farmer_applications a ON a.user_id=u.id WHERE u.id=?", [input.farmerUserId]))?.name || null;
        await appendAdminAuditEvent(db, { actorUserId: req.user.id, action: "coupon.created", entityType: "coupon", entityId: inserted.lastID, metadata: { discountType: input.discountType, active: Boolean(input.active) }, requestId: req.id });
        return detail;
      });
      return res.status(201).json({ coupon: result });
    } catch (error) {
      if (error.code === "SQLITE_CONSTRAINT_UNIQUE") return res.status(409).json({ error: "A coupon with this code already exists" });
      return res.status(500).json({ error: "Unable to create coupon" });
    }
  });

  router.patch("/:id", writeLimit, async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: "Invalid coupon ID" });
    try {
      const result = await transaction(db, async () => {
        const current = await get(db, "SELECT * FROM coupons WHERE id=? AND archived_at IS NULL", [id]);
        if (!current) return null;
        const [products, categories] = await Promise.all([
          all(db, "SELECT product_id FROM coupon_products WHERE coupon_id=?", [id]),
          all(db, "SELECT category_id FROM coupon_categories WHERE coupon_id=?", [id]),
        ]);
        const existing = {
          code: current.code, discountType: current.discount_type, value: Number(current.value),
          minimumSubtotalMinor: Number(current.minimum_subtotal_minor),
          maximumDiscountMinor: current.maximum_discount_minor === null ? null : Number(current.maximum_discount_minor),
          maxRedemptions: current.max_redemptions === null ? null : Number(current.max_redemptions),
          maxRedemptionsPerUser: current.max_redemptions_per_user === null ? null : Number(current.max_redemptions_per_user),
          farmerUserId: current.farmer_user_id === null ? null : Number(current.farmer_user_id),
          startsAt: current.starts_at ? `${current.starts_at.replace(" ", "T")}Z` : null,
          expiresAt: current.expires_at ? `${current.expires_at.replace(" ", "T")}Z` : null,
          active: Boolean(current.active), productIds: products.map((entry) => Number(entry.product_id)),
          categoryIds: categories.map((entry) => Number(entry.category_id)),
        };
        const input = await normalizeInput(db, req.body, existing);
        await run(db, `UPDATE coupons SET code=?,normalized_code=?,discount_type=?,value=?,minimum_subtotal_minor=?,
          maximum_discount_minor=?,max_redemptions=?,max_redemptions_per_user=?,farmer_user_id=?,starts_at=?,expires_at=?,
          active=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND archived_at IS NULL`,
        [input.code, input.normalizedCode, input.discountType, input.value, input.minimumSubtotalMinor,
          input.maximumDiscountMinor, input.maxRedemptions, input.maxRedemptionsPerUser, input.farmerUserId,
          input.startsAt, input.expiresAt, input.active, id]);
        await replaceRestrictions(db, id, input.productIds, input.categoryIds);
        const row = await get(db, `SELECT c.*,COALESCE(a.farm_name,u.name) AS farmer_name FROM coupons c
          LEFT JOIN users u ON u.id=c.farmer_user_id LEFT JOIN farmer_applications a ON a.user_id=u.id WHERE c.id=?`, [id]);
        await appendAdminAuditEvent(db, { actorUserId: req.user.id, action: "coupon.updated", entityType: "coupon", entityId: id, metadata: { discountType: input.discountType, active: Boolean(input.active) }, requestId: req.id });
        return couponWithDetails(db, row);
      });
      if (!result) return res.status(404).json({ error: "Coupon not found" });
      return res.json({ coupon: result });
    } catch (error) {
      if (error instanceof Error && !error.code) return res.status(400).json({ error: error.message });
      if (error.code === "SQLITE_CONSTRAINT_UNIQUE") return res.status(409).json({ error: "A coupon with this code already exists" });
      return res.status(500).json({ error: "Unable to update coupon" });
    }
  });

  router.post("/:id/archive", writeLimit, async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: "Invalid coupon ID" });
    try {
      const result = await transaction(db, async () => {
        const updated = await run(db, "UPDATE coupons SET active=0,archived_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE id=? AND archived_at IS NULL", [id]);
        if (updated.changes !== 1) return false;
        await appendAdminAuditEvent(db, { actorUserId: req.user.id, action: "coupon.archived", entityType: "coupon", entityId: id, metadata: {}, requestId: req.id });
        return true;
      });
      if (!result) return res.status(404).json({ error: "Coupon not found" });
      return res.json({ archived: true });
    } catch {
      return res.status(500).json({ error: "Unable to archive coupon" });
    }
  });

  return router;
}

module.exports = { createAdminCouponRouter };
