const { all, get } = require("./sqlite");
const { PUBLIC_PRODUCT_PREDICATE, demoProductPredicate } = require("./productVisibility");
const { toSqlUtc } = require("./orderLifecycle");

const CODE_PATTERN = /^[A-Z0-9][A-Z0-9_-]{2,39}$/;
const MAX_MINOR = 1000000000000;

function normalizeCouponCode(value) {
  if (typeof value !== "string") return null;
  const code = value.trim().toUpperCase();
  return CODE_PATTERN.test(code) ? code : null;
}

function safeMinor(value, { allowZero = false, max = MAX_MINOR } = {}) {
  return Number.isSafeInteger(value) && value >= (allowZero ? 0 : 1) && value <= max;
}

function normalizeTimestamp(value, field) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/.test(value)) {
    throw new Error(`${field} must be an ISO timestamp with a timezone`);
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new Error(`${field} must be a valid timestamp`);
  const datePart = value.slice(0, 10);
  if (new Date(`${datePart}T00:00:00Z`).toISOString().slice(0, 10) !== datePart) throw new Error(`${field} must be a valid timestamp`);
  return toSqlUtc(date);
}

function safeCoupon(coupon) {
  return {
    id: Number(coupon.id),
    code: coupon.code,
    discountType: coupon.discount_type,
    value: Number(coupon.value),
    minimumSubtotalMinor: Number(coupon.minimum_subtotal_minor),
    maximumDiscountMinor: coupon.maximum_discount_minor === null ? null : Number(coupon.maximum_discount_minor),
    maxRedemptions: coupon.max_redemptions === null ? null : Number(coupon.max_redemptions),
    maxRedemptionsPerUser: coupon.max_redemptions_per_user === null ? null : Number(coupon.max_redemptions_per_user),
    farmerUserId: coupon.farmer_user_id === null ? null : Number(coupon.farmer_user_id),
    startsAt: coupon.starts_at,
    expiresAt: coupon.expires_at,
    active: Boolean(coupon.active),
    archivedAt: coupon.archived_at,
  };
}

async function loadCartProducts(db, items, demoMode = false) {
  if (!Array.isArray(items) || items.length < 1 || items.length > 50) throw new Error("Order must contain between 1 and 50 items");
  const ids = [];
  const seen = new Set();
  for (const item of items) {
    if (!item || !Number.isSafeInteger(item.productId) || item.productId < 1
      || !Number.isSafeInteger(item.quantity) || item.quantity < 1 || item.quantity > 10000
      || seen.has(item.productId)) throw new Error("Each item must have a unique product ID and positive whole-number quantity");
    seen.add(item.productId);
    ids.push(item.productId);
  }
  const marks = ids.map(() => "?").join(",");
  const rows = await all(db, `SELECT p.id,p.name,p.price,p.price_minor,p.owner_user_id,p.quantity,p.available,
      p.approval_status,p.archived_at,p.category_id,u.role AS owner_role,u.status AS owner_status,
      a.status AS farmer_status
    FROM products p
    LEFT JOIN users u ON u.id=p.owner_user_id
    LEFT JOIN farmer_applications a ON a.user_id=u.id
    WHERE p.id IN (${marks}) AND ${demoMode ? demoProductPredicate(db) : `${PUBLIC_PRODUCT_PREDICATE} AND p.is_demo = FALSE`}`, ids);
  const byId = new Map(rows.map((row) => [Number(row.id), row]));
  if (byId.size !== ids.length) throw Object.assign(new Error("One or more products are unavailable"), { reason: "unavailable" });
  for (const item of items) {
    if (Number(byId.get(item.productId).quantity) < item.quantity) {
      throw Object.assign(new Error("Insufficient stock for one or more products"), { reason: "stock" });
    }
  }
  return byId;
}

async function quoteCoupon(db, { code, userId, items, products, now = new Date() }) {
  const normalized = normalizeCouponCode(code);
  if (!normalized) return { valid: false, reason: "invalid_code", message: "Enter a valid coupon code." };
  const coupon = await get(db, "SELECT * FROM coupons WHERE normalized_code=? AND archived_at IS NULL", [normalized]);
  if (!coupon) return { valid: false, reason: "unknown_code", message: "This coupon code was not found." };
  const current = toSqlUtc(now);
  if (!coupon.active) return { valid: false, reason: "inactive", message: "This coupon is not active." };
  if (coupon.starts_at && coupon.starts_at > current) return { valid: false, reason: "not_started", message: "This coupon is not active yet." };
  if (coupon.expires_at && coupon.expires_at <= current) return { valid: false, reason: "expired", message: "This coupon has expired." };

  const globalUse = await get(db, "SELECT COUNT(*) AS count FROM coupon_redemptions WHERE coupon_id=? AND status IN ('reserved','consumed')", [coupon.id]);
  if (coupon.max_redemptions !== null && Number(globalUse.count) >= Number(coupon.max_redemptions)) {
    return { valid: false, reason: "limit_reached", message: "This coupon has reached its redemption limit." };
  }
  const customerUse = await get(db, "SELECT COUNT(*) AS count FROM coupon_redemptions WHERE coupon_id=? AND customer_user_id=? AND status IN ('reserved','consumed')", [coupon.id, userId]);
  if (coupon.max_redemptions_per_user !== null && Number(customerUse.count) >= Number(coupon.max_redemptions_per_user)) {
    return { valid: false, reason: "customer_limit_reached", message: "You have reached this coupon's use limit." };
  }

  const productMap = products || await loadCartProducts(db, items);
  const restrictedProducts = await all(db, "SELECT product_id FROM coupon_products WHERE coupon_id=?", [coupon.id]);
  const restrictedCategories = await all(db, "SELECT category_id FROM coupon_categories WHERE coupon_id=?", [coupon.id]);
  const productAllow = new Set(restrictedProducts.map((row) => Number(row.product_id)));
  const categoryAllow = new Set(restrictedCategories.map((row) => Number(row.category_id)));
  const qualifyingLines = [];
  let eligibleSubtotalMinor = 0, subtotalMinor = 0;
  for (const item of items) {
    const product = productMap.get(item.productId);
    if (!product) continue;
    const unitMinor = Number(product.price_minor ?? Math.round(Number(product.price) * 100));
    const lineMinor = unitMinor * item.quantity;
    if (!safeMinor(lineMinor) || !safeMinor(subtotalMinor + lineMinor)) {
      return { valid: false, reason: "amount_too_large", message: "The order value is too large to calculate safely." };
    }
    subtotalMinor += lineMinor;
    if (coupon.farmer_user_id !== null && Number(product.owner_user_id) !== Number(coupon.farmer_user_id)) continue;
    if (productAllow.size && !productAllow.has(item.productId)) continue;
    if (categoryAllow.size && !categoryAllow.has(Number(product.category_id))) continue;
    if (!safeMinor(eligibleSubtotalMinor + lineMinor)) return { valid: false, reason: "amount_too_large", message: "The eligible order value is too large to calculate safely." };
    eligibleSubtotalMinor += lineMinor;
    qualifyingLines.push({ productId: item.productId, quantity: item.quantity, lineSubtotalMinor: lineMinor });
  }
  if (!eligibleSubtotalMinor) return { valid: false, reason: "no_eligible_items", message: "Your cart has no items eligible for this coupon." };
  if (eligibleSubtotalMinor < Number(coupon.minimum_subtotal_minor)) {
    return { valid: false, reason: "minimum_not_met", message: "The eligible items do not meet this coupon's minimum subtotal." };
  }

  let discountMinor = coupon.discount_type === "percentage"
    ? Number((BigInt(eligibleSubtotalMinor) * BigInt(Number(coupon.value))) / 10000n)
    : Math.min(eligibleSubtotalMinor, Number(coupon.value));
  if (coupon.maximum_discount_minor !== null) discountMinor = Math.min(discountMinor, Number(coupon.maximum_discount_minor));
  discountMinor = Math.min(discountMinor, eligibleSubtotalMinor);
  if (!safeMinor(discountMinor)) return { valid: false, reason: "discount_too_small", message: "This coupon's discount is less than one minor currency unit for this order." };
  if (discountMinor >= subtotalMinor) {
    return { valid: false, reason: "zero_payable", message: "This coupon would make the order free; free orders are not supported at checkout." };
  }

  const allocations = qualifyingLines.map((line) => ({
    ...line,
    discountMinor: Number((BigInt(discountMinor) * BigInt(line.lineSubtotalMinor)) / BigInt(eligibleSubtotalMinor)),
  }));
  let unallocated = discountMinor - allocations.reduce((sum, line) => sum + line.discountMinor, 0);
  for (const line of allocations) {
    if (!unallocated) break;
    const room = line.lineSubtotalMinor - line.discountMinor;
    const extra = Math.min(room, unallocated);
    line.discountMinor += extra;
    unallocated -= extra;
  }
  return {
    valid: true,
    coupon: safeCoupon(coupon),
    eligibleSubtotalMinor,
    discountMinor,
    subtotalMinor,
    payableMinor: subtotalMinor - discountMinor,
    allocations,
  };
}

module.exports = {
  CODE_PATTERN,
  MAX_MINOR,
  loadCartProducts,
  normalizeCouponCode,
  normalizeTimestamp,
  quoteCoupon,
  safeCoupon,
  safeMinor,
};
