"use strict";

const { insertAdminAuditEvent } = require("./adminAuditRepository");
const {
  MAX_MINOR,
  normalizeCouponCode,
  normalizeTimestamp,
  safeCoupon,
  safeMinor,
} = require("../couponService");

const INPUT_FIELDS = new Set([
  "code", "discountType", "value", "minimumSubtotalMinor", "maximumDiscountMinor",
  "maxRedemptions", "maxRedemptionsPerUser", "farmerUserId", "startsAt", "expiresAt",
  "active", "productIds", "categoryIds",
]);

function ph(db, n) {
  return db.client === "postgres" ? `$${n}` : "?";
}

function validationError(message) {
  const error = new Error(message);
  error.code = "COUPON_VALIDATION";
  return error;
}

function utcText(value) {
  if (value === null || value === undefined) return value;
  if (value instanceof Date) return value.toISOString().slice(0, 19).replace("T", " ");
  return value;
}

// SQL UTC text -> PostgreSQL timestamptz parameter. Keeps UTC independent of
// the PostgreSQL session timezone.
function timestampParam(db, value) {
  if (value === null || value === undefined) return null;
  return db.client === "postgres" ? new Date(`${String(value).replace(" ", "T")}Z`) : value;
}

function flagValue(db, value) {
  return db.client === "postgres" ? Boolean(value) : (value ? 1 : 0);
}

function normalizeCouponRow(row, db) {
  if (!row || db.client !== "postgres") return row;
  return {
    ...row,
    starts_at: utcText(row.starts_at),
    expires_at: utcText(row.expires_at),
    archived_at: utcText(row.archived_at),
    created_at: utcText(row.created_at),
    updated_at: utcText(row.updated_at),
  };
}

async function relatedIds(db, table, ids) {
  if (!ids.length) return [];
  const marks = ids.map((_, index) => ph(db, index + 1)).join(",");
  const result = await db.query(`SELECT id FROM ${table} WHERE id IN (${marks})`, ids);
  return (result.rows || []).map((row) => Number(row.id));
}

function parseIdList(value, field) {
  if (!Array.isArray(value) || value.length > 200) throw validationError(`${field} must be an array of at most 200 IDs`);
  const ids = [];
  for (const id of value) {
    if (!Number.isSafeInteger(id) || id < 1 || ids.includes(id)) throw validationError(`${field} must contain unique positive integer IDs`);
    ids.push(id);
  }
  return ids;
}

async function normalizeInput(db, input, existing = null) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw validationError("Provide coupon details");
  if (Object.keys(input).some((key) => !INPUT_FIELDS.has(key))) throw validationError("Coupon contains unsupported fields");
  const value = { ...(existing || {}), ...input };
  const normalizedCode = normalizeCouponCode(value.code);
  if (!normalizedCode) throw validationError("Code must be 3–40 letters, numbers, underscores or hyphens");
  if (!["percentage", "fixed"].includes(value.discountType)) throw validationError("Choose percentage or fixed discount");
  if (!Number.isSafeInteger(value.value) || value.value < 1
    || (value.discountType === "percentage" && value.value > 10000)
    || (value.discountType === "fixed" && value.value > MAX_MINOR)) {
    throw validationError(value.discountType === "percentage"
      ? "Percentage value must be between 0.01% and 100% in hundredths of a percent"
      : "Fixed discount must be a positive amount in minor currency units");
  }
  const minimumSubtotalMinor = value.minimumSubtotalMinor ?? 0;
  if (!safeMinor(minimumSubtotalMinor, { allowZero: true })) throw validationError("Minimum subtotal must be a non-negative integer in minor units");
  const maximumDiscountMinor = value.maximumDiscountMinor ?? null;
  if (maximumDiscountMinor !== null && !safeMinor(maximumDiscountMinor)) throw validationError("Maximum discount must be a positive integer in minor units");
  const maxRedemptions = value.maxRedemptions ?? null;
  if (maxRedemptions !== null && (!Number.isSafeInteger(maxRedemptions) || maxRedemptions < 1 || maxRedemptions > 1000000000)) throw validationError("Global redemption limit must be a positive whole number");
  const maxRedemptionsPerUser = value.maxRedemptionsPerUser === undefined ? 1 : value.maxRedemptionsPerUser;
  if (maxRedemptionsPerUser !== null && (!Number.isSafeInteger(maxRedemptionsPerUser) || maxRedemptionsPerUser < 1 || maxRedemptionsPerUser > 1000000000)) throw validationError("Per-customer redemption limit must be a positive whole number");
  const farmerUserId = value.farmerUserId ?? null;
  if (farmerUserId !== null) {
    if (!Number.isSafeInteger(farmerUserId) || farmerUserId < 1) throw validationError("Farmer must be a valid farmer account ID");
    const farmer = await db.queryOne(`SELECT u.id FROM users u JOIN farmer_applications a ON a.user_id=u.id
      WHERE u.id=${ph(db, 1)} AND u.role='farmer' AND u.status='active' AND a.status='approved'`, [farmerUserId]);
    if (!farmer) throw validationError("Choose an active, approved farmer");
  }
  let startsAt, expiresAt;
  try {
    startsAt = normalizeTimestamp(value.startsAt, "Start date");
    expiresAt = normalizeTimestamp(value.expiresAt, "Expiry date");
  } catch (error) {
    throw validationError(error.message);
  }
  if (startsAt && expiresAt && expiresAt <= startsAt) throw validationError("Expiry must be later than the start date");
  if (typeof value.active !== "boolean") throw validationError("Active must be true or false");
  const productIds = parseIdList(value.productIds ?? [], "Product restrictions");
  const categoryIds = parseIdList(value.categoryIds ?? [], "Category restrictions");
  if ((await relatedIds(db, "products", productIds)).length !== productIds.length) throw validationError("One or more restricted products do not exist");
  let categories = { rows: [] };
  if (categoryIds.length) {
    const marks = categoryIds.map((_, index) => ph(db, index + 1)).join(",");
    const activeClause = db.client === "postgres" ? "active=true" : "active=1";
    categories = await db.query(`SELECT id FROM product_categories WHERE id IN (${marks}) AND ${activeClause}`, categoryIds);
  }
  if ((categories.rows || []).length !== categoryIds.length) throw validationError("One or more restricted categories are missing or inactive");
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
    db.query(`SELECT product_id FROM coupon_products WHERE coupon_id=${ph(db, 1)} ORDER BY product_id`, [row.id]),
    db.query(`SELECT category_id FROM coupon_categories WHERE coupon_id=${ph(db, 1)} ORDER BY category_id`, [row.id]),
    db.queryOne(`SELECT COUNT(*) AS total,SUM(CASE WHEN status='reserved' THEN 1 ELSE 0 END) AS reserved,
      SUM(CASE WHEN status='consumed' THEN 1 ELSE 0 END) AS consumed
      FROM coupon_redemptions WHERE coupon_id=${ph(db, 1)}`, [row.id]),
  ]);
  return {
    ...safeCoupon(row),
    farmerName: row.farmer_name || null,
    productIds: (products.rows || []).map((entry) => Number(entry.product_id)),
    categoryIds: (categories.rows || []).map((entry) => Number(entry.category_id)),
    usage: { reserved: Number(usage.reserved || 0), consumed: Number(usage.consumed || 0), total: Number(usage.total || 0) },
  };
}

async function replaceRestrictions(db, couponId, productIds, categoryIds) {
  await db.run(`DELETE FROM coupon_products WHERE coupon_id=${ph(db, 1)}`, [couponId]);
  await db.run(`DELETE FROM coupon_categories WHERE coupon_id=${ph(db, 1)}`, [couponId]);
  for (const id of productIds) {
    await db.run(`INSERT INTO coupon_products(coupon_id,product_id) VALUES(${ph(db, 1)},${ph(db, 2)})`, [couponId, id]);
  }
  for (const id of categoryIds) {
    await db.run(`INSERT INTO coupon_categories(coupon_id,category_id) VALUES(${ph(db, 1)},${ph(db, 2)})`, [couponId, id]);
  }
}

async function insertCouponRow(db, input, actorUserId) {
  const marks = Array.from({ length: 13 }, (_, index) => ph(db, index + 1)).join(",");
  const params = [input.code, input.normalizedCode, input.discountType, input.value, input.minimumSubtotalMinor,
    input.maximumDiscountMinor, input.maxRedemptions, input.maxRedemptionsPerUser, input.farmerUserId,
    timestampParam(db, input.startsAt), timestampParam(db, input.expiresAt), flagValue(db, input.active), actorUserId];
  const columns = `(code,normalized_code,discount_type,value,minimum_subtotal_minor,maximum_discount_minor,
    max_redemptions,max_redemptions_per_user,farmer_user_id,starts_at,expires_at,active,created_by)`;
  if (db.client === "postgres") {
    const row = await db.queryOne(`INSERT INTO coupons ${columns} VALUES(${marks}) RETURNING id`, params);
    return Number(row.id);
  }
  const result = await db.run(`INSERT INTO coupons ${columns} VALUES(${marks})`, params);
  return result.lastId;
}

async function loadCouponRow(db, couponId) {
  const row = await db.queryOne(`SELECT c.*,COALESCE(a.farm_name,u.name) AS farmer_name FROM coupons c
    LEFT JOIN users u ON u.id=c.farmer_user_id LEFT JOIN farmer_applications a ON a.user_id=u.id
    WHERE c.id=${ph(db, 1)}`, [couponId]);
  return normalizeCouponRow(row, db);
}

async function listCouponOptions(db) {
  const order = db.client === "postgres" ? "ORDER BY lower(name),name" : "ORDER BY name COLLATE NOCASE";
  const activeClause = db.client === "postgres" ? "active=true" : "active=1";
  const [farmers, categories] = await Promise.all([
    db.query(`SELECT u.id,COALESCE(a.farm_name,u.name) AS name FROM users u
      JOIN farmer_applications a ON a.user_id=u.id
      WHERE u.role='farmer' AND u.status='active' AND a.status='approved' ${order}`),
    db.query(`SELECT id,name FROM product_categories WHERE ${activeClause} ${order}`),
  ]);
  return { farmers: farmers.rows || [], categories: categories.rows || [] };
}

async function listCoupons(db, { query = "", status = "", limit = 200, offset = 0 } = {}) {
  const where = [];
  const params = [];
  if (query) {
    const mark = ph(db, params.length + 1);
    where.push(db.client === "postgres"
      ? `lower(c.code) LIKE lower(${mark}) ESCAPE '\\'`
      : `c.code LIKE ${mark} ESCAPE '\\'`);
    params.push(`%${query.replace(/[\\%_]/g, "\\$&")}%`);
  }
  const active = db.client === "postgres" ? "c.active=true" : "c.active=1";
  const inactive = db.client === "postgres" ? "c.active=false" : "c.active=0";
  if (status === "active") where.push(`${active} AND c.archived_at IS NULL AND (c.starts_at IS NULL OR c.starts_at<=CURRENT_TIMESTAMP) AND (c.expires_at IS NULL OR c.expires_at>CURRENT_TIMESTAMP)`);
  if (status === "scheduled") where.push(`${active} AND c.archived_at IS NULL AND c.starts_at>CURRENT_TIMESTAMP`);
  if (status === "inactive") where.push(`${inactive} AND c.archived_at IS NULL`);
  if (status === "expired") where.push("c.archived_at IS NULL AND c.expires_at<=CURRENT_TIMESTAMP");
  if (status === "archived") where.push("c.archived_at IS NOT NULL");
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const limitMark = ph(db, params.length + 1);
  const offsetMark = ph(db, params.length + 2);
  const rowsResult = await db.query(`SELECT c.*,COALESCE(a.farm_name,u.name) AS farmer_name FROM coupons c
    LEFT JOIN users u ON u.id=c.farmer_user_id LEFT JOIN farmer_applications a ON a.user_id=u.id
    ${whereSql}
    ORDER BY c.created_at DESC,c.id DESC LIMIT ${limitMark} OFFSET ${offsetMark}`, [...params, limit, offset]);
  const count = await db.queryOne(`SELECT COUNT(*) AS total FROM coupons c ${whereSql}`, params);
  const rows = rowsResult.rows || [];
  const coupons = await Promise.all(rows.map((row) => couponWithDetails(db, normalizeCouponRow(row, db))));
  const total = Number(count.total);
  return { coupons, pagination: { limit, offset, total, hasMore: offset + rows.length < total } };
}

// Creates a coupon, its restriction rows and the coupon.created audit event in
// one transaction.
async function createCoupon(db, { input, actorUserId, requestId = null } = {}) {
  return db.transaction(async (tx) => {
    const normalized = await normalizeInput(tx, input);
    const couponId = await insertCouponRow(tx, normalized, actorUserId);
    await replaceRestrictions(tx, couponId, normalized.productIds, normalized.categoryIds);
    const row = await loadCouponRow(tx, couponId);
    const detail = await couponWithDetails(tx, row);
    await insertAdminAuditEvent(tx, {
      actorUserId,
      action: "coupon.created",
      entityType: "coupon",
      entityId: couponId,
      metadata: { discountType: normalized.discountType, active: Boolean(normalized.active) },
      requestId,
    });
    return detail;
  });
}

// Updates an active coupon, replaces restrictions and writes coupon.updated in
// one transaction. The conditional UPDATE preserves the existing rule that an
// archived coupon cannot be updated, including concurrent archive requests.
async function updateCoupon(db, { couponId, input, actorUserId, requestId = null } = {}) {
  return db.transaction(async (tx) => {
    const rawCurrent = await tx.queryOne(`SELECT * FROM coupons WHERE id=${ph(tx, 1)} AND archived_at IS NULL`, [couponId]);
    if (!rawCurrent) return { outcome: "missing" };
    const current = normalizeCouponRow(rawCurrent, tx);
    const products = await tx.query(`SELECT product_id FROM coupon_products WHERE coupon_id=${ph(tx, 1)}`, [couponId]);
    const categories = await tx.query(`SELECT category_id FROM coupon_categories WHERE coupon_id=${ph(tx, 1)}`, [couponId]);
    const existing = {
      code: current.code, discountType: current.discount_type, value: Number(current.value),
      minimumSubtotalMinor: Number(current.minimum_subtotal_minor),
      maximumDiscountMinor: current.maximum_discount_minor === null ? null : Number(current.maximum_discount_minor),
      maxRedemptions: current.max_redemptions === null ? null : Number(current.max_redemptions),
      maxRedemptionsPerUser: current.max_redemptions_per_user === null ? null : Number(current.max_redemptions_per_user),
      farmerUserId: current.farmer_user_id === null ? null : Number(current.farmer_user_id),
      startsAt: current.starts_at ? `${current.starts_at.replace(" ", "T")}Z` : null,
      expiresAt: current.expires_at ? `${current.expires_at.replace(" ", "T")}Z` : null,
      active: Boolean(current.active),
      productIds: (products.rows || []).map((entry) => Number(entry.product_id)),
      categoryIds: (categories.rows || []).map((entry) => Number(entry.category_id)),
    };
    const normalized = await normalizeInput(tx, input, existing);
    const marks = Array.from({ length: 13 }, (_, index) => ph(tx, index + 1)).join(",");
    const updated = await tx.run(
      `UPDATE coupons SET code=${ph(tx, 1)},normalized_code=${ph(tx, 2)},discount_type=${ph(tx, 3)},value=${ph(tx, 4)},
        minimum_subtotal_minor=${ph(tx, 5)},maximum_discount_minor=${ph(tx, 6)},max_redemptions=${ph(tx, 7)},
        max_redemptions_per_user=${ph(tx, 8)},farmer_user_id=${ph(tx, 9)},starts_at=${ph(tx, 10)},expires_at=${ph(tx, 11)},
        active=${ph(tx, 12)},updated_at=CURRENT_TIMESTAMP WHERE id=${ph(tx, 13)} AND archived_at IS NULL`,
      [normalized.code, normalized.normalizedCode, normalized.discountType, normalized.value, normalized.minimumSubtotalMinor,
        normalized.maximumDiscountMinor, normalized.maxRedemptions, normalized.maxRedemptionsPerUser, normalized.farmerUserId,
        timestampParam(tx, normalized.startsAt), timestampParam(tx, normalized.expiresAt), flagValue(tx, normalized.active), couponId]);
    if (updated.rowCount !== 1) return { outcome: "missing" };
    await replaceRestrictions(tx, couponId, normalized.productIds, normalized.categoryIds);
    const row = await loadCouponRow(tx, couponId);
    await insertAdminAuditEvent(tx, {
      actorUserId,
      action: "coupon.updated",
      entityType: "coupon",
      entityId: couponId,
      metadata: { discountType: normalized.discountType, active: Boolean(normalized.active) },
      requestId,
    });
    const detail = await couponWithDetails(tx, row);
    return { outcome: "updated", coupon: detail };
  });
}

// Archives an active coupon and writes coupon.archived in one transaction.
async function archiveCoupon(db, { couponId, actorUserId, requestId = null } = {}) {
  return db.transaction(async (tx) => {
    const updated = await tx.run(
      `UPDATE coupons SET active=${ph(tx, 1)},archived_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP
       WHERE id=${ph(tx, 2)} AND archived_at IS NULL`,
      [flagValue(tx, false), couponId]
    );
    if (updated.rowCount !== 1) return false;
    await insertAdminAuditEvent(tx, {
      actorUserId,
      action: "coupon.archived",
      entityType: "coupon",
      entityId: couponId,
      metadata: {},
      requestId,
    });
    return true;
  });
}

module.exports = {
  normalizeInput,
  listCouponOptions,
  listCoupons,
  createCoupon,
  updateCoupon,
  archiveCoupon,
};
