const express = require("express");
const { all, get, run, transaction } = require("./sqlite");
const config = require("./config");
const { createWriteLimiter } = require("./writeLimits");
const { PUBLIC_PRODUCT_PREDICATE, publicProductPredicate, activeCategoryAncestryPredicateFor, demoProductPredicate } = require("./productVisibility");
const { loadCartProducts, normalizeCouponCode, quoteCoupon } = require("./couponService");
const { recordOrderEvent } = require("./orderTrackingService");
const { buildDeliveryOptions, encryptPickupPayload, quoteModelInputs } = require("./deliveryService");
const { decryptDeliveryPayload, fingerprintDeliveryPayload } = require("./deliveryLocationCrypto");
const { assertOrderAddressWriteReady, encryptOrderAddress, readOrderAddress } = require("./orderAddressCrypto");
const { validateCoordinatePair } = require("./deliveryModel");
const {
  ORDER_STATUS,
  PAYMENT_STATUS,
  toSqlUtc,
  restoreReservedStock,
  releaseCouponReservation,
} = require("./orderLifecycle");

function parseJson(value, fallback) {
  if (value === null || value === undefined) return fallback;
  if (typeof value === "object") return value;
  try { return value ? JSON.parse(value) : fallback; } catch { return fallback; }
}
function decodeOrder(row) {
  const stored = parseJson(row.items, []);
  const rawItems = Array.isArray(stored) ? stored : Array.isArray(stored?.items) ? stored.items : [];
  const items = rawItems.filter((item) => item && typeof item === "object").map((item) => ({
    productId: Number.isSafeInteger(Number(item.productId ?? item.id)) ? Number(item.productId ?? item.id) : null,
    name: String(item.name || "Item"),
    price: Number.isFinite(Number(item.price)) ? Number(item.price) : 0,
    qty: Number.isSafeInteger(Number(item.qty ?? item.quantity)) && Number(item.qty ?? item.quantity) > 0 ? Number(item.qty ?? item.quantity) : 1,
    lineSubtotalMinor: Number.isSafeInteger(Number(item.lineSubtotalMinor)) ? Number(item.lineSubtotalMinor) : null,
    lineDiscountMinor: Number.isSafeInteger(Number(item.lineDiscountMinor)) ? Number(item.lineDiscountMinor) : 0,
  }));
  const paymentStatus = row.payment_status ?? null;
  return {
    id: row.id,
    total: Number(row.total),
    status: row.status,
    createdAt: row.created_at,
    address: readOrderAddress(row, { expectedOrderId: row.id }),
    items,
    // Additive lifecycle fields. `status` keeps its existing meaning and raw value
    // ('pending_payment' for new orders, historical values for legacy orders).
    paymentStatus,
    currency: row.currency || "INR",
    paymentIntentId: row.payment_intent_id ?? null,
    paymentReference: row.payment_reference ?? null,
    reservationExpiresAt: row.reservation_expires_at ?? null,
    paidAt: row.paid_at ?? null,
    legacy: Number(row.legacy) === 1,
    canCancel: row.status === ORDER_STATUS.PENDING_PAYMENT
      && paymentStatus === PAYMENT_STATUS.PENDING
      && Number(row.legacy) === 0
      && Number(row.inventory_reserved) === 1,
    subtotalMinor: Number.isSafeInteger(Number(row.subtotal_minor)) ? Number(row.subtotal_minor) : Math.round(Number(row.total) * 100),
    discountMinor: Number(row.discount_minor) || 0,
    couponCode: row.coupon_code_snapshot || null,
    couponSnapshot: parseJson(row.coupon_snapshot_json, null),
  };
}
function validateAddress(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (Object.keys(value).some((key) => !["name", "phone", "street", "city", "pincode", "latitude", "longitude"].includes(key))) return null;
  const address = {};
  for (const key of ["name", "phone", "street", "city", "pincode"]) {
    if (typeof value[key] !== "string") return null;
    address[key] = value[key].trim();
  }
  if (address.name.length < 2 || address.name.length > 100) return null;
  if (!/^\+?[0-9 ()-]{8,20}$/.test(address.phone)) return null;
  if (address.street.length < 3 || address.street.length > 240) return null;
  if (address.city.length < 2 || address.city.length > 100) return null;
  if (!/^[A-Za-z0-9 -]{4,12}$/.test(address.pincode)) return null;
  const coordinates = validateCoordinatePair(value.latitude, value.longitude);
  if (!coordinates.valid) return null;
  if (coordinates.available) address.coordinates = { latitude: coordinates.latitude, longitude: coordinates.longitude };
  return address;
}

function parseCheckoutItems(input) {
  if (!Array.isArray(input) || input.length < 1 || input.length > 50) return null;
  const items = [];
  const seen = new Set();
  for (const item of input) {
    const productId = item && Object.hasOwn(item, "productId") ? item.productId : item?.id;
    const quantity = item && Object.hasOwn(item, "quantity") ? item.quantity : item?.qty;
    if (!Number.isSafeInteger(productId) || productId <= 0
      || !Number.isSafeInteger(quantity) || quantity <= 0 || quantity > 10000
      || seen.has(productId)) return null;
    seen.add(productId);
    items.push({ productId, quantity });
  }
  return items;
}

function hasClientDiscount(body) {
  return ["discount", "discountMinor", "discount_minor", "total", "payableMinor", "payable_minor"]
    .some((key) => Object.hasOwn(body || {}, key));
}

// Phase 5.20 order history filters. These are additive query options on the existing
// customer list endpoint; ownership stays scoped by user_id in the base query.
const ORDER_HISTORY_STATUSES = new Set(["all", "pending_payment", "confirmed", "fulfilled", "cancelled", "expired"]);
const ORDER_HISTORY_PAYMENT_STATUSES = new Set(["all", "pending", "paid", "failed", "refunded"]);
const ORDER_HISTORY_METHODS = new Set(["all", "delivery", "pickup"]);
const ORDER_HISTORY_MAX_LIMIT = 50;
const ORDER_HISTORY_DEFAULT_LIMIT = 20;
const ACTIVE_TRACKING_STATUSES = new Set(["confirmed", "processing", "packed", "dispatched", "in_transit", "out_for_delivery", "partially_fulfilled"]);

function parseHistoryInteger(value, { fallback, min, max }) {
  if (value === undefined || value === "") return fallback;
  if (typeof value !== "string" || !/^\d{1,9}$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= min && parsed <= max ? parsed : null;
}

function aggregateOrderTrackingStatus(status, fulfillmentStatuses) {
  if (!fulfillmentStatuses.length) return status;
  if (fulfillmentStatuses.every((entry) => entry === "delivered")) return "delivered";
  if (fulfillmentStatuses.every((entry) => ["cancelled", "rejected"].includes(entry))) return "cancelled";
  if (fulfillmentStatuses.some((entry) => ["cancelled", "rejected"].includes(entry))) return "partially_fulfilled";
  const sequence = ["confirmed", "processing", "packed", "dispatched", "in_transit", "out_for_delivery", "delivered"];
  return sequence[Math.min(...fulfillmentStatuses.map((entry) => sequence.indexOf(entry)).filter((index) => index >= 0))] || status;
}

function orderSummaryGroup(order) {
  if (order.status === "cancelled" || order.status === "expired" || order.trackingStatus === "cancelled") return "cancelled";
  if (order.status === "fulfilled" || order.status === "delivered" || order.trackingStatus === "delivered") return "completed";
  if (order.status === "pending_payment" || order.status === "pending") return "pendingPayment";
  if (order.status === "confirmed" || ACTIVE_TRACKING_STATUSES.has(order.trackingStatus)) return "inProgress";
  return "other";
}

function matchesHistorySearch(order, term) {
  if (!term) return true;
  const idTerm = term.replace(/^#/, "");
  if (/^\d+$/.test(idTerm) && String(order.id) === idTerm) return true;
  const lowered = term.toLowerCase();
  return order.items.some((item) => String(item.name || "").toLowerCase().includes(lowered));
}

function orderMethodsFromSnapshot(row) {
  const stored = parseJson(row.items, []);
  const rawItems = Array.isArray(stored) ? stored : Array.isArray(stored?.items) ? stored.items : [];
  return [...new Set(rawItems
    .map((item) => item && typeof item === "object" ? item.deliveryMethod : null)
    .filter((method) => method === "delivery" || method === "pickup"))];
}

async function chunkedRows(db, column, ids, sql) {
  const rows = [];
  for (let index = 0; index < ids.length; index += 200) {
    const slice = ids.slice(index, index + 200);
    const marks = slice.map(() => "?").join(",");
    rows.push(...await all(db, sql(marks), slice));
  }
  return rows;
}

function isDemoCheckoutRequest(request) {
  const body = request?.body || {};
  return Boolean(body.demo || body.demoCheckout || body.demoMode || body.isDemo
    || request?.query?.demo === "true" || request?.query?.demo === "1");
}

function createOrderRouter({ db, auth, reservationTtlMs, now = () => new Date() }) {
  const router = express.Router();
  // Sensitive order/payment data must never be cached by intermediaries or browsers.
  router.use((_req, res, next) => { res.set("Cache-Control", "no-store"); next(); });
  const ttlMs = Number.isSafeInteger(reservationTtlMs) && reservationTtlMs > 0 ? reservationTtlMs : config.orderReservationTtlMs;
  const cancelWriteLimit = createWriteLimiter({ name: "order cancellation", max: config.orderCancelRateLimitMax, windowMs: config.orderRateLimitWindowMs, maxBuckets: config.rateLimitMaxBuckets });
  // Checkout is a write against inventory: limit per customer, but high enough that normal
  // retries (including idempotent replays) keep working.
  const checkoutWriteLimit = createWriteLimiter({ name: "checkout", max: config.orderRateLimitMax, windowMs: config.orderRateLimitWindowMs, maxBuckets: config.rateLimitMaxBuckets });
  router.post("/coupons/validate", auth, checkoutWriteLimit, async (req, res) => {
    if (hasClientDiscount(req.body)) return res.status(400).json({ error: "Discounts are calculated by the server" });
    const items = parseCheckoutItems(req.body?.items);
    if (!items) return res.status(400).json({ error: "Provide between 1 and 50 unique products with whole-number quantities" });
    const code = normalizeCouponCode(req.body?.code);
    if (!code) return res.status(400).json({ error: "Enter a valid coupon code" });
    try {
      const products = await loadCartProducts(db, items);
      for (const item of items) {
        const product = products.get(item.productId);
        if (product.owner_user_id !== null && Number(product.owner_user_id) === Number(req.user.id)) {
          return res.status(403).json({ error: "You cannot order a product that you own" });
        }
      }
      const quote = await quoteCoupon(db, { code, userId: req.user.id, items, products, now: now() });
      if (!quote.valid) return res.status(422).json({ error: quote.message, reason: quote.reason });
      return res.json({ quote: {
        code: quote.coupon.code,
        discountType: quote.coupon.discountType,
        value: quote.coupon.value,
        subtotalMinor: quote.subtotalMinor,
        eligibleSubtotalMinor: quote.eligibleSubtotalMinor,
        discountMinor: quote.discountMinor,
        payableMinor: quote.payableMinor,
      } });
    } catch (error) {
      if (error.reason === "unavailable" || error.reason === "stock") return res.status(409).json({ error: error.message });
      return res.status(500).json({ error: "Unable to validate coupon" });
    }
  });

  async function placeOrder(req, res, demoMode = false) {
    demoMode = Boolean(demoMode);

    const addressId = req.body?.addressId;
    const inlineAddress = req.body?.address === undefined ? null : validateAddress(req.body.address);
    if ((addressId !== undefined && (!Number.isSafeInteger(addressId) || addressId < 1))
      || (addressId !== undefined && req.body.address !== undefined)
      || (addressId === undefined && !inlineAddress)) return res.status(400).json({ error: "A valid saved or one-off delivery address is required" });
    const allowedCheckoutKeys = ["address", "addressId", "items", "couponCode", "idempotencyKey", "deliveryChoices", "demo", "demoCheckout", "demoMode", "isDemo"];
    if (Object.keys(req.body || {}).some((key) => !allowedCheckoutKeys.includes(key))) return res.status(400).json({ error: "Checkout contains unsupported fields" });
    if (hasClientDiscount(req.body)) return res.status(400).json({ error: "Discounts are calculated by the server" });
    const items = parseCheckoutItems(req.body?.items);
    if (!items) return res.status(400).json({ error: "Each order must contain 1–50 unique products with positive whole-number quantities" });
    const rawCouponCode = req.body?.couponCode;
    if (rawCouponCode !== undefined && rawCouponCode !== null && rawCouponCode !== "") {
      if (typeof rawCouponCode !== "string" || !normalizeCouponCode(rawCouponCode)) return res.status(400).json({ error: "Enter a valid coupon code" });
    }
    const couponCode = rawCouponCode ? normalizeCouponCode(rawCouponCode) : null;
    const deliveryChoices = req.body?.deliveryChoices ?? null;
    if (deliveryChoices !== null && (!deliveryChoices || typeof deliveryChoices !== "object" || Array.isArray(deliveryChoices)
      || Object.keys(deliveryChoices).length > 50
      || Object.entries(deliveryChoices).some(([productId, method]) => !/^[1-9]\d*$/.test(productId) || !["delivery", "pickup"].includes(method)))) {
      return res.status(400).json({ error: "Choose delivery or pickup using valid product IDs" });
    }
    if (deliveryChoices && Object.keys(deliveryChoices).some((productId) => !items.some((item) => String(item.productId) === productId))) {
      return res.status(400).json({ error: "Delivery choices must match products in this checkout" });
    }
    const idempotencyKey = req.get("Idempotency-Key") || req.body?.idempotencyKey || null;
    if (idempotencyKey !== null && (typeof idempotencyKey !== "string" || !/^[A-Za-z0-9_-]{8,100}$/.test(idempotencyKey))) return res.status(400).json({ error: "Invalid idempotency key" });

    try {
      const result = await transaction(db, async () => {
        const idempotentOrder = idempotencyKey
          ? await get(db, "SELECT * FROM orders WHERE user_id=? AND idempotency_key=?", [req.user.id, idempotencyKey])
          : null;
        let address = inlineAddress;
        if (addressId !== undefined) {
          const savedAddress = await get(db, `SELECT * FROM customer_delivery_addresses
            WHERE id=? AND customer_user_id=?`, [addressId, req.user.id]);
          if (!savedAddress) throw Object.assign(new Error("address_not_found"), { status: 404, publicMessage: "Delivery address not found" });
          try {
            const payload = decryptDeliveryPayload({
              keyVersion: savedAddress.key_version,
              nonce: savedAddress.encryption_nonce,
              ciphertext: savedAddress.encrypted_payload,
              authenticationTag: savedAddress.authentication_tag,
            }, { purpose: "customer-address" });
            address = {
              name: payload.name, phone: payload.phone, street: payload.street, city: payload.city, pincode: payload.pincode,
              ...(payload.latitude !== null && payload.longitude !== null
                ? { coordinates: { latitude: payload.latitude, longitude: payload.longitude } }
                : {}),
            };
          } catch (error) {
            if (error.code === "DELIVERY_LOCATION_KEY_UNAVAILABLE") throw Object.assign(error, { status: 503, publicMessage: "Saved delivery locations are temporarily unavailable" });
            throw Object.assign(new Error("address_decryption_failed"), { status: 503, publicMessage: "Saved delivery locations are temporarily unavailable" });
          }
          if (savedAddress.deleted_at && !idempotentOrder) throw Object.assign(new Error("address_not_found"), { status: 404, publicMessage: "Delivery address not found" });
          const flatAddress = { ...address, ...(address.coordinates || {}) };
          delete flatAddress.coordinates;
          if (!validateAddress(flatAddress)) throw Object.assign(new Error("invalid_saved_address"), { status: 409, publicMessage: "The saved delivery address is invalid. Update it before checkout." });
        }
        if (!address) throw Object.assign(new Error("invalid_address"), { status: 400, publicMessage: "A valid delivery address is required" });
        const addressCoordinates = address.coordinates || null;
        const addressSnapshot = {
          name: address.name, phone: address.phone, street: address.street, city: address.city, pincode: address.pincode,
        };
        let deliveryFingerprint = null;
        if (addressCoordinates) {
          try {
            deliveryFingerprint = fingerprintDeliveryPayload({
              coordinates: addressCoordinates,
              deliveryChoices: items.map(({ productId }) => [String(productId), deliveryChoices?.[String(productId)] || "delivery"])
                .sort(([a], [b]) => Number(a) - Number(b)),
            });
          }
          catch (error) {
            if (error.code === "DELIVERY_LOCATION_KEY_UNAVAILABLE") throw Object.assign(error, { status: 503, publicMessage: "Precise delivery locations are temporarily unavailable" });
            throw error;
          }
        }
        if (idempotencyKey) {
          const existing = idempotentOrder;
          if (existing) {
            const saved = decodeOrder(existing);
            const sameItems = saved.items.length === items.length && items.every(({ productId, quantity }) => saved.items.some(item => item.productId === productId && item.qty === quantity));
            const sameAddress = ["name", "phone", "street", "city", "pincode"].every(key => saved.address?.[key] === addressSnapshot[key]);
            const sameCoupon = (saved.couponCode || null) === couponCode;
            const sameSavedAddress = addressId === undefined ? existing.delivery_address_id === null : Number(existing.delivery_address_id) === addressId;
            const savedLines = parseJson(existing.items, []);
            const sameChoices = items.every(({ productId }) => {
              const prior = savedLines.find((line) => Number(line.productId) === productId);
              const requested = deliveryChoices?.[String(productId)] || "delivery";
              return prior && (prior.deliveryMethod || "delivery") === requested;
            });
            const sameCoordinates = (existing.delivery_request_fingerprint || null) === deliveryFingerprint;
            if (!sameItems || !sameAddress || !sameCoupon || !sameSavedAddress || !sameChoices || !sameCoordinates) {
              throw Object.assign(new Error("idempotency_conflict"), { status: 409, publicMessage: "This checkout key belongs to a different order attempt. Start a new checkout attempt." });
            }
            return { order: saved, replayed: true, demo: demoMode };
          }
        }
        const marks = items.map(() => "?").join(",");
        const visibilityPredicate = demoMode ? demoProductPredicate(db) : publicProductPredicate(db);
        const rows = await all(db, `SELECT p.id,p.name,p.price,p.price_minor,p.owner_user_id,p.category_id,p.quantity,p.reserved_quantity,p.available,p.auto_sold_out,p.approval_status,p.archived_at,u.role AS owner_role,u.status AS owner_status,a.status AS farmer_status,p.is_demo FROM products p LEFT JOIN users u ON u.id=p.owner_user_id LEFT JOIN farmer_applications a ON a.user_id=u.id WHERE p.id IN (${marks}) AND ${visibilityPredicate} AND p.is_demo = ?`, [...items.map((item) => item.productId), demoMode]);
        const byId = new Map(rows.map((row) => [Number(row.id), row]));
        if (byId.size !== items.length) throw Object.assign(new Error("unavailable"), { status: 400, publicMessage: "One or more products are unavailable" });
        for (const { productId, quantity } of items) {
          const p = byId.get(productId);
          if (p.archived_at || p.approval_status !== "approved" || !p.available || Number(p.quantity) <= 0 || (p.owner_user_id !== null && (p.owner_role !== "farmer" || p.owner_status !== "active" || p.farmer_status !== "approved"))) throw Object.assign(new Error("unavailable"), { status: 400, publicMessage: "One or more products are unavailable" });
          // Ownership is read from the product row inside this transaction, never
          // from the request body. Rejecting the whole cart keeps a mixed
          // self-order from reserving any stock or creating any order row.
          if (p.owner_user_id !== null && Number(p.owner_user_id) === Number(req.user.id)) throw Object.assign(new Error("self_order"), { status: 403, publicMessage: "You cannot order a product that you own" });
          if (Number(p.quantity) < quantity) throw Object.assign(new Error("stock"), { status: 409, publicMessage: `Insufficient stock for ${p.name}` });
        }
        let deliveryGroups;
        try {
          deliveryGroups = await buildDeliveryOptions(db, {
            items, products: byId, destination: { ...addressSnapshot, ...(addressCoordinates || {}) },
            choices: deliveryChoices, requireSelection: true, now: now(),
          });
        } catch (error) {
          if (error.code === "DELIVERY_LOCATION_KEY_UNAVAILABLE") throw Object.assign(error, { status: 503, publicMessage: "Delivery location data is temporarily unavailable" });
          const status = error.code === "INVALID_COORDINATES" ? 400 : 409;
          throw Object.assign(error, { status, publicMessage: error.message || "Unable to validate delivery options" });
        }
        const selectedByProduct = new Map();
        for (const group of deliveryGroups) for (const productId of group.productIds) selectedByProduct.set(productId, group.selectedMethod);
        const normalizedDeliveryChoices = Object.fromEntries([...selectedByProduct.entries()].map(([id, method]) => [String(id), method]));
        if (addressCoordinates) {
          try {
            deliveryFingerprint = fingerprintDeliveryPayload({
              coordinates: addressCoordinates,
              deliveryChoices: Object.entries(normalizedDeliveryChoices).sort(([a], [b]) => Number(a) - Number(b)),
            });
          } catch (error) {
            if (error.code === "DELIVERY_LOCATION_KEY_UNAVAILABLE") throw Object.assign(error, { status: 503, publicMessage: "Precise delivery locations are temporarily unavailable" });
            throw error;
          }
        }
        const couponQuote = couponCode ? await quoteCoupon(db, { code: couponCode, userId: req.user.id, items, products: byId, now: now() }) : null;
        if (couponQuote && !couponQuote.valid) throw Object.assign(new Error(couponQuote.reason), { status: couponQuote.reason === "limit_reached" || couponQuote.reason === "customer_limit_reached" ? 409 : 400, publicMessage: couponQuote.message });
        const allocations = new Map((couponQuote?.allocations || []).map((line) => [line.productId, line.discountMinor]));
        try { assertOrderAddressWriteReady(); }
        catch (error) {
          if (error.code === "ORDER_ADDRESS_KEY_UNAVAILABLE" || error.code === "ORDER_ADDRESS_KEY_VERSION_UNSUPPORTED") {
            throw Object.assign(error, { status: 503, publicMessage: "Order address storage is temporarily unavailable" });
          }
          throw error;
        }
        let totalPaise = 0;
        const orderItems = items.map(({ productId, quantity }) => {
          const product = byId.get(productId);
          const pricePaise = Number(product.price_minor ?? Math.round(Number(product.price) * 100));
          if (!Number.isSafeInteger(pricePaise) || pricePaise <= 0 || pricePaise * quantity > Number.MAX_SAFE_INTEGER) throw Object.assign(new Error("price"), { status: 400, publicMessage: "A product has an invalid price" });
          totalPaise += pricePaise * quantity;
          if (!Number.isSafeInteger(totalPaise)) throw Object.assign(new Error("total"), { status: 400, publicMessage: "Order total is too large" });
          return {
            productId,
            name: product.name,
            price: pricePaise / 100,
            qty: quantity,
            farmerUserId: Number.isSafeInteger(Number(product.owner_user_id)) && Number(product.owner_user_id) > 0
              ? Number(product.owner_user_id)
              : null,
            lineSubtotalMinor: pricePaise * quantity,
            lineDiscountMinor: allocations.get(productId) || 0,
            deliveryMethod: selectedByProduct.get(productId),
          };
        });
        const discountPaise = couponQuote?.discountMinor || 0;
        const payablePaise = totalPaise - discountPaise;
        const total = payablePaise / 100;
        // Stock is reserved, not sold. The conditional decrement moves units
        // from available stock into reserved stock in the same atomic UPDATE,
        // and marks the listing automatically sold out only when checkout itself
        // drained the last available unit. The order records when the unpaid
        // reservation expires so the worker can release it exactly once.
        for (const { productId, quantity } of items) {
          const update = await run(
            db,
            `UPDATE products
                SET quantity = quantity - ?,
                    reserved_quantity = reserved_quantity + ?,
                    available = CASE WHEN quantity - ? = 0 THEN FALSE ELSE available END,
                    auto_sold_out = CASE WHEN quantity - ? = 0 THEN TRUE ELSE auto_sold_out END,
                    updated_at = CURRENT_TIMESTAMP
              WHERE id = ? AND quantity >= ? AND available = TRUE AND archived_at IS NULL AND approval_status = 'approved'`,
            [quantity, quantity, quantity, quantity, productId, quantity],
          );
          if (update.changes !== 1) throw Object.assign(new Error("stock"), { status: 409, publicMessage: "Product stock changed. Refresh your cart and try again." });
        }
        const createdAt = now();
        const expiresAt = toSqlUtc(new Date(createdAt.getTime() + ttlMs));
        const couponSnapshot = couponQuote ? {
          code: couponQuote.coupon.code,
          discountType: couponQuote.coupon.discountType,
          value: couponQuote.coupon.value,
          eligibleSubtotalMinor: couponQuote.eligibleSubtotalMinor,
          discountMinor: couponQuote.discountMinor,
          appliedAt: toSqlUtc(createdAt),
        } : null;
        const inserted = await run(db, `INSERT INTO orders(user_id,items,total,status,payment_status,currency,address,
          order_address_ciphertext,order_address_nonce,order_address_authentication_tag,order_address_format_version,order_address_key_version,idempotency_key,
          reservation_expires_at,inventory_reserved,legacy,subtotal_minor,discount_minor,payable_minor,coupon_id,coupon_code_snapshot,coupon_snapshot_json,
          delivery_address_id,delivery_request_fingerprint)
          VALUES(?,?,?,?,?,'INR','{}',NULL,NULL,NULL,NULL,NULL,?,?,TRUE,FALSE,?,?,?,?,?,?,?,?) RETURNING id`,
        [req.user.id, JSON.stringify(orderItems), total, ORDER_STATUS.PENDING_PAYMENT, PAYMENT_STATUS.PENDING,
          idempotencyKey, expiresAt, totalPaise, discountPaise, payablePaise,
          couponQuote?.coupon.id ?? null, couponQuote?.coupon.code ?? null, couponSnapshot ? JSON.stringify(couponSnapshot) : null,
          addressId ?? null, deliveryFingerprint]);
        let encryptedOrderAddress;
        try { encryptedOrderAddress = encryptOrderAddress(addressSnapshot, { orderId: inserted.lastID }); }
        catch (error) {
          if (error.code === "ORDER_ADDRESS_KEY_UNAVAILABLE" || error.code === "ORDER_ADDRESS_KEY_VERSION_UNSUPPORTED") {
            throw Object.assign(error, { status: 503, publicMessage: "Order address storage is temporarily unavailable" });
          }
          throw error;
        }
        const addressStored = await run(db, `UPDATE orders SET order_address_ciphertext=?,order_address_nonce=?,
          order_address_authentication_tag=?,order_address_format_version=?,order_address_key_version=?
          WHERE id=? AND order_address_ciphertext IS NULL`, [encryptedOrderAddress.ciphertext, encryptedOrderAddress.nonce,
          encryptedOrderAddress.authenticationTag, encryptedOrderAddress.formatVersion, encryptedOrderAddress.keyVersion, inserted.lastID]);
        if (addressStored.changes !== 1) throw new Error("Unable to persist encrypted order address");
        for (const group of deliveryGroups) {
          const inputs = quoteModelInputs(group);
          const pickup = encryptPickupPayload(group);
          await run(db, `INSERT INTO order_delivery_quotes
            (order_id,farmer_user_id,farmer_group_key,selected_method,available_methods_json,coverage_result,
             distance_meters_rounded,eta_earliest_at,eta_latest_at,eta_earliest_duration_minutes,
             eta_latest_duration_minutes,preparation_min_minutes,preparation_max_minutes,travel_speed_min_kmh,
             travel_speed_max_kmh,straight_line_road_factor,delivery_buffer_minutes,display_rounding_minutes,
             model_version,pickup_payload_ciphertext,pickup_payload_nonce,pickup_payload_tag,key_version,
             destination_fingerprint,quoted_at)
            VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [inserted.lastID, group.farmerUserId, group.groupKey, group.selectedMethod, JSON.stringify(group.availableMethods),
            group.coverage, group.selectedMethod === "delivery" ? group.distanceMetersRounded : null,
            group.eta.available ? group.eta.earliestAt : null, group.eta.available ? group.eta.latestAt : null,
            group.eta.available ? group.eta.earliestDurationMinutes : null, group.eta.available ? group.eta.latestDurationMinutes : null,
            inputs.preparationMinMinutes, inputs.preparationMaxMinutes, inputs.travelSpeedMinKmh,
            inputs.travelSpeedMaxKmh, inputs.straightLineRoadFactor, inputs.deliveryBufferMinutes,
            inputs.displayRoundingMinutes, inputs.modelVersion, pickup?.ciphertext || null, pickup?.nonce || null,
            pickup?.authenticationTag || null, pickup?.keyVersion || null, deliveryFingerprint, toSqlUtc(createdAt)]);
        }
        if (couponQuote) {
          await run(db, "INSERT INTO coupon_redemptions(coupon_id,order_id,customer_user_id,status,reserved_at) VALUES(?,?,?,'reserved',?)",
            [couponQuote.coupon.id, inserted.lastID, req.user.id, toSqlUtc(createdAt)]);
        }
        await recordOrderEvent(db, {
          eventKey: `order:${inserted.lastID}:placed`,
          orderId: inserted.lastID,
          actorUserId: req.user.id,
          actorRole: "customer",
          eventType: "order_placed",
          toStatus: ORDER_STATUS.PENDING_PAYMENT,
          recipients: [req.user.id],
          now: createdAt,
        });
        const row = await get(db, "SELECT * FROM orders WHERE id = ? AND user_id = ?", [inserted.lastID, req.user.id]);
        return { order: decodeOrder(row), replayed: false };
      });
      if (demoMode) result.demo = true;
      if (demoMode) result.paymentFlow = "demo";
      if (demoMode) result.paymentCapture = "disabled";
      return res.status(result.replayed ? 200 : 201).json(result);
    } catch (error) {
      if (error.status) return res.status(error.status).json({ error: error.publicMessage });
      if (error.code === "ORDER_ADDRESS_KEY_UNAVAILABLE") return res.status(503).json({ error: "Order address is temporarily unavailable" });
      return res.status(500).json({ error: "Unable to place order" });
    }
  }

  router.post("/", auth, checkoutWriteLimit, async (req, res) => placeOrder(req, res, isDemoCheckoutRequest(req)));
  router.post("/demo", auth, checkoutWriteLimit, async (req, res) => placeOrder(req, res, true));
  router.post("/demo-checkout", auth, checkoutWriteLimit, async (req, res) => placeOrder(req, res, true));

  router.get("/", auth, async (req, res) => {
    const pick = (key) => req.query[key] === undefined || req.query[key] === "" ? "all" : req.query[key];
    const status = pick("status");
    const paymentStatus = pick("paymentStatus");
    const method = pick("method");
    if (typeof status !== "string" || !ORDER_HISTORY_STATUSES.has(status)) return res.status(400).json({ error: "Invalid order status filter" });
    if (typeof paymentStatus !== "string" || !ORDER_HISTORY_PAYMENT_STATUSES.has(paymentStatus)) return res.status(400).json({ error: "Invalid payment status filter" });
    if (typeof method !== "string" || !ORDER_HISTORY_METHODS.has(method)) return res.status(400).json({ error: "Invalid fulfillment method filter" });
    if (req.query.q !== undefined && typeof req.query.q !== "string") return res.status(400).json({ error: "Search text must be a single value" });
    const term = typeof req.query.q === "string" ? req.query.q.trim() : "";
    if (term.length > 80) return res.status(400).json({ error: "Search text must be 80 characters or fewer" });
    const page = parseHistoryInteger(req.query.page, { fallback: 1, min: 1, max: 100000 });
    if (page === null) return res.status(400).json({ error: "Invalid page number" });
    const limit = parseHistoryInteger(req.query.limit, { fallback: ORDER_HISTORY_DEFAULT_LIMIT, min: 1, max: ORDER_HISTORY_MAX_LIMIT });
    if (limit === null) return res.status(400).json({ error: `Limit must be between 1 and ${ORDER_HISTORY_MAX_LIMIT}` });
    try {
      const rows = await all(db, "SELECT * FROM orders WHERE user_id = ? ORDER BY created_at DESC, id DESC", [req.user.id]);
      const decoded = rows.map(decodeOrder);
      const orderIds = rows.map((row) => Number(row.id));
      const quoteRows = orderIds.length
        ? await chunkedRows(db, "order_id", orderIds,
          (marks) => `SELECT order_id, selected_method FROM order_delivery_quotes WHERE order_id IN (${marks}) ORDER BY id`)
        : [];
      const fulfillmentRows = orderIds.length
        ? await chunkedRows(db, "order_id", orderIds,
          (marks) => `SELECT order_id, status FROM order_fulfillments WHERE order_id IN (${marks}) ORDER BY id`)
        : [];
      const methodsByOrder = new Map();
      for (const row of quoteRows) {
        const orderId = Number(row.order_id);
        const list = methodsByOrder.get(orderId) || [];
        if (!list.includes(row.selected_method)) list.push(row.selected_method);
        methodsByOrder.set(orderId, list);
      }
      const statusesByOrder = new Map();
      for (const row of fulfillmentRows) {
        const orderId = Number(row.order_id);
        const list = statusesByOrder.get(orderId) || [];
        list.push(row.status);
        statusesByOrder.set(orderId, list);
      }
      const enriched = decoded.map((order, index) => {
        const snapshotMethods = orderMethodsFromSnapshot(rows[index]);
        const methods = methodsByOrder.get(Number(order.id)) || snapshotMethods;
        const statuses = statusesByOrder.get(Number(order.id)) || [];
        const trackingStatus = aggregateOrderTrackingStatus(order.status, statuses);
        const statusCounts = {};
        for (const entry of statuses) statusCounts[entry] = (statusCounts[entry] || 0) + 1;
        return {
          ...order,
          itemCount: order.items.reduce((sum, item) => sum + (Number(item.qty) || 0), 0),
          methods,
          trackingStatus,
          fulfillmentSummary: {
            total: statuses.length,
            statuses: statusCounts,
            methods,
            hasMixedMethods: methods.length > 1,
          },
        };
      });
      const summary = { total: enriched.length, pendingPayment: 0, inProgress: 0, completed: 0, cancelled: 0, other: 0 };
      for (const order of enriched) summary[orderSummaryGroup(order)] += 1;
      const filtered = enriched.filter((order) => {
        if (status !== "all" && order.status !== status) return false;
        if (paymentStatus !== "all" && order.paymentStatus !== paymentStatus) return false;
        if (method !== "all" && !order.methods.includes(method)) return false;
        return matchesHistorySearch(order, term);
      });
      const total = filtered.length;
      const start = (page - 1) * limit;
      const pageRows = filtered.slice(start, start + limit);
      return res.json({
        orders: pageRows,
        page,
        limit,
        total,
        hasMore: start + pageRows.length < total,
        summary,
      });
    } catch {
      return res.status(500).json({ error: "Unable to load order history" });
    }
  });

  // Customer cancellation of their own unpaid order. The whole release happens
  // in one transaction: the order row is claimed with a conditional UPDATE, and
  // only the winner restores stock. A second cancellation therefore returns the
  // already-cancelled order (idempotent 200) without restocking again, and a
  // paid or otherwise ineligible order gets a clear 409 instead.
  router.post("/:id/cancel", auth, cancelWriteLimit, async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: "Invalid order ID" });
    try {
      const outcome = await transaction(db, async () => {
        const order = await get(db, "SELECT * FROM orders WHERE id = ? AND user_id = ?", [id, req.user.id]);
        if (!order) return { notFound: true };
        if (order.status === ORDER_STATUS.CANCELLED) return { order: decodeOrder(order), replayed: true };
        if (Number(order.legacy) === 1) return { conflict: true, message: "Legacy orders cannot be cancelled through this endpoint" };
        if (order.payment_status !== PAYMENT_STATUS.PENDING) return { conflict: true, message: "Paid orders cannot be cancelled before payment is refunded" };
        if (order.status !== ORDER_STATUS.PENDING_PAYMENT) return { conflict: true, message: "Only orders awaiting payment can be cancelled" };
        const stamp = toSqlUtc(now());
        const updated = await run(
          db,
          `UPDATE orders
              SET status = ?, cancelled_at = ?, inventory_reserved = FALSE, stock_restored_at = ?
            WHERE id = ? AND user_id = ? AND status = ? AND payment_status = ? AND inventory_reserved = TRUE AND legacy = FALSE`,
          [ORDER_STATUS.CANCELLED, stamp, stamp, id, req.user.id, ORDER_STATUS.PENDING_PAYMENT, PAYMENT_STATUS.PENDING],
        );
        if (updated.changes !== 1) {
          // Lost a race with the expiry worker or another cancellation: report the
          // current state without restoring stock.
          const current = await get(db, "SELECT * FROM orders WHERE id = ? AND user_id = ?", [id, req.user.id]);
          if (current?.status === ORDER_STATUS.CANCELLED) return { order: decodeOrder(current), replayed: true };
          return { conflict: true, message: "This order is no longer awaiting payment" };
        }
        await restoreReservedStock(db, order.items);
        await releaseCouponReservation(db, order, "customer_cancelled", stamp);
        await recordOrderEvent(db, {
          eventKey: `order:${id}:unpaid-cancelled`,
          orderId: id,
          actorUserId: req.user.id,
          actorRole: "customer",
          eventType: "order_cancelled",
          fromStatus: ORDER_STATUS.PENDING_PAYMENT,
          toStatus: ORDER_STATUS.CANCELLED,
          recipients: [req.user.id],
          now: stamp,
        });
        const fresh = await get(db, "SELECT * FROM orders WHERE id = ? AND user_id = ?", [id, req.user.id]);
        return { order: decodeOrder(fresh) };
      });
      if (outcome.notFound) return res.status(404).json({ error: "Order not found" });
      if (outcome.conflict) return res.status(409).json({ error: outcome.message });
      return res.json({ order: outcome.order, replayed: Boolean(outcome.replayed) });
    } catch (error) {
      if (error?.code?.startsWith("RESERVATION_") && Number.isSafeInteger(id)) {
        await run(db, "INSERT INTO inventory_reconciliation_events(order_id,product_id,reason,created_at) VALUES(?,?,?,CURRENT_TIMESTAMP)",
          [id, error.code === "RESERVATION_PRODUCT_MISSING" ? null : (Number.isSafeInteger(error.productId) ? error.productId : null), error.code]).catch(() => {});
      }
      return res.status(500).json({ error: "Unable to cancel order" });
    }
  });

  router.get("/:id", auth, async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: "Invalid order ID" });
    try {
      const row = await get(db, "SELECT * FROM orders WHERE id = ? AND user_id = ?", [id, req.user.id]);
      if (!row) return res.status(404).json({ error: "Order not found" });
      return res.json({ order: decodeOrder(row) });
    } catch {
      return res.status(500).json({ error: "Unable to load order" });
    }
  });
  return router;
}
module.exports = { createOrderRouter, decodeOrder, validateAddress, isDemoCheckoutRequest };
