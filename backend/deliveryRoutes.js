"use strict";

const express = require("express");
const { all, get, run, transaction } = require("./sqlite");
const config = require("./config");
const { createWriteLimiter } = require("./writeLimits");
const authSessions = require("./authSessions");
const securityMode = require("./securityMode");
const { decryptDeliveryPayload, encryptDeliveryPayload } = require("./deliveryLocationCrypto");
const { normalizePinCode, validateCoordinatePair } = require("./deliveryModel");
const { buildDeliveryOptions } = require("./deliveryService");
const { loadCartProducts } = require("./couponService");

function onlyKeys(value, allowed) {
  return value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).every((key) => allowed.includes(key));
}

function addressTextIsValid(value) {
  return typeof value?.name === "string" && value.name.trim().length >= 2 && value.name.trim().length <= 100
    && typeof value?.phone === "string" && /^\+?[0-9 ()-]{8,20}$/.test(value.phone.trim())
    && typeof value?.street === "string" && value.street.trim().length >= 3 && value.street.trim().length <= 240
    && typeof value?.city === "string" && value.city.trim().length >= 2 && value.city.trim().length <= 100
    && typeof value?.pincode === "string" && /^[A-Za-z0-9 -]{4,12}$/.test(value.pincode.trim());
}

function normalizeAddressPayload(value) {
  if (!onlyKeys(value, ["name", "phone", "street", "city", "pincode", "latitude", "longitude", "isDefault"])
    || !addressTextIsValid(value)) return null;
  const coordinates = validateCoordinatePair(value.latitude, value.longitude);
  if (!coordinates.valid) return null;
  if (value.isDefault !== undefined && typeof value.isDefault !== "boolean") return null;
  return {
    name: value.name.trim(),
    phone: value.phone.trim(),
    street: value.street.trim(),
    city: value.city.trim(),
    pincode: value.pincode.trim(),
    latitude: coordinates.available ? coordinates.latitude : null,
    longitude: coordinates.available ? coordinates.longitude : null,
    isDefault: value.isDefault === true,
  };
}

function publicAddress(row, payload) {
  return {
    id: Number(row.id),
    ...payload,
    isDefault: Number(row.is_default) === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function decodeAddress(row) {
  return decryptDeliveryPayload({
    keyVersion: row.key_version,
    nonce: row.encryption_nonce,
    ciphertext: row.encrypted_payload,
    authenticationTag: row.authentication_tag,
  }, { purpose: "customer-address" });
}

function encryptionUnavailable(res) {
  return res.status(503).json({ error: "Saved delivery locations are temporarily unavailable" });
}

function installIdentity(router, auth, role) {
  router.use(auth);
  router.use((req, res, next) => {
    if (!req.user?.email_verified) return res.status(403).json({ error: "Email verification required" });
    if (role && req.user?.role !== role) return res.status(403).json({ error: `${role} access required` });
    next();
  });
  router.use((_req, res, next) => { res.set("Cache-Control", "no-store"); next(); });
}

function requireCsrf(db) {
  return async (req, res, next) => {
    try {
      if (securityMode.testSecurityBypass || await authSessions.ensureCsrf(req, res, db)) return next();
      return res.status(403).json({ error: "CSRF validation failed" });
    } catch {
      return res.status(403).json({ error: "CSRF validation failed" });
    }
  };
}

function createCustomerAddressRouter({ db, auth }) {
  const router = express.Router();
  const writeLimit = createWriteLimiter({ name: "delivery address writes", max: config.orderRateLimitMax, windowMs: config.orderRateLimitWindowMs, maxBuckets: config.rateLimitMaxBuckets });
  installIdentity(router, auth, "customer");

  router.get("/", async (req, res) => {
    try {
      const rows = await all(db, `SELECT * FROM customer_delivery_addresses
        WHERE customer_user_id=? AND deleted_at IS NULL ORDER BY is_default DESC,created_at DESC,id DESC`, [req.user.id]);
      return res.json({ addresses: rows.map((row) => publicAddress(row, decodeAddress(row))) });
    } catch (error) {
      if (error.code === "DELIVERY_LOCATION_KEY_UNAVAILABLE") return encryptionUnavailable(res);
      return res.status(503).json({ error: "Saved delivery locations could not be decrypted" });
    }
  });

  router.post("/", writeLimit, requireCsrf(db), async (req, res) => {
    const payload = normalizeAddressPayload(req.body);
    if (!payload) return res.status(400).json({ error: "Provide a valid address and optional numeric coordinate pair" });
    let encrypted;
    try { encrypted = encryptDeliveryPayload(payload, { purpose: "customer-address" }); }
    catch (error) {
      if (error.code === "DELIVERY_LOCATION_KEY_UNAVAILABLE") return encryptionUnavailable(res);
      return res.status(400).json({ error: "Delivery address payload is invalid" });
    }
    try {
      const address = await transaction(db, async () => {
        const current = await get(db, "SELECT COUNT(*) AS count FROM customer_delivery_addresses WHERE customer_user_id=? AND deleted_at IS NULL", [req.user.id]);
        const isDefault = payload.isDefault || Number(current.count) === 0;
        if (isDefault) await run(db, "UPDATE customer_delivery_addresses SET is_default=FALSE,updated_at=CURRENT_TIMESTAMP WHERE customer_user_id=? AND deleted_at IS NULL", [req.user.id]);
        const inserted = await run(db, `INSERT INTO customer_delivery_addresses
          (customer_user_id,encrypted_payload,encryption_nonce,authentication_tag,key_version,is_default)
          VALUES(?,?,?,?,?,?)`,
        [req.user.id, encrypted.ciphertext, encrypted.nonce, encrypted.authenticationTag, encrypted.keyVersion, isDefault ? 1 : 0]);
        return await get(db, "SELECT * FROM customer_delivery_addresses WHERE id=? AND customer_user_id=?", [inserted.lastID, req.user.id]);
      });
      return res.status(201).json({ address: publicAddress(address, payload) });
    } catch {
      return res.status(500).json({ error: "Unable to save delivery address" });
    }
  });

  router.patch("/:id", writeLimit, requireCsrf(db), async (req, res) => {
    const id = /^[1-9]\d*$/.test(req.params.id) ? Number(req.params.id) : 0;
    const allowed = ["name", "phone", "street", "city", "pincode", "latitude", "longitude", "isDefault"];
    if (!id || !onlyKeys(req.body, allowed) || !Object.keys(req.body).length) return res.status(400).json({ error: "Invalid address update" });
    try {
      const updated = await transaction(db, async () => {
        const row = await get(db, "SELECT * FROM customer_delivery_addresses WHERE id=? AND customer_user_id=? AND deleted_at IS NULL", [id, req.user.id]);
        if (!row) return null;
        const merged = { ...decodeAddress(row), ...req.body, isDefault: req.body.isDefault === undefined ? Number(row.is_default) === 1 : req.body.isDefault };
        const payload = normalizeAddressPayload(merged);
        if (!payload) throw Object.assign(new Error("invalid_address"), { code: "INVALID_ADDRESS" });
        const encrypted = encryptDeliveryPayload(payload, { purpose: "customer-address" });
        if (payload.isDefault) await run(db, "UPDATE customer_delivery_addresses SET is_default=FALSE,updated_at=CURRENT_TIMESTAMP WHERE customer_user_id=? AND deleted_at IS NULL AND id<>?", [req.user.id, id]);
        const result = await run(db, `UPDATE customer_delivery_addresses SET encrypted_payload=?,encryption_nonce=?,
          authentication_tag=?,key_version=?,is_default=?,updated_at=CURRENT_TIMESTAMP
          WHERE id=? AND customer_user_id=? AND deleted_at IS NULL`,
        [encrypted.ciphertext, encrypted.nonce, encrypted.authenticationTag, encrypted.keyVersion, payload.isDefault ? 1 : 0, id, req.user.id]);
        return result.changes === 1 ? { row: await get(db, "SELECT * FROM customer_delivery_addresses WHERE id=? AND customer_user_id=?", [id, req.user.id]), payload } : null;
      });
      if (!updated) return res.status(404).json({ error: "Delivery address not found" });
      return res.json({ address: publicAddress(updated.row, updated.payload) });
    } catch (error) {
      if (error.code === "DELIVERY_LOCATION_KEY_UNAVAILABLE") return encryptionUnavailable(res);
      if (error.code === "INVALID_ADDRESS") return res.status(400).json({ error: "Provide a valid address and optional numeric coordinate pair" });
      return res.status(500).json({ error: "Unable to update delivery address" });
    }
  });

  router.delete("/:id", writeLimit, requireCsrf(db), async (req, res) => {
    const id = /^[1-9]\d*$/.test(req.params.id) ? Number(req.params.id) : 0;
    if (!id || !onlyKeys(req.body || {}, [])) return res.status(400).json({ error: "Invalid address request" });
    try {
      const deleted = await transaction(db, async () => {
        const row = await get(db, "SELECT id,is_default FROM customer_delivery_addresses WHERE id=? AND customer_user_id=? AND deleted_at IS NULL", [id, req.user.id]);
        if (!row) return false;
        const stamp = new Date().toISOString();
        const result = await run(db, `UPDATE customer_delivery_addresses
          SET is_default=FALSE,deleted_at=?,updated_at=? WHERE id=? AND customer_user_id=? AND deleted_at IS NULL`,
        [stamp, stamp, id, req.user.id]);
        if (result.changes === 1 && Number(row.is_default) === 1) {
          const next = await get(db, "SELECT id FROM customer_delivery_addresses WHERE customer_user_id=? AND deleted_at IS NULL ORDER BY created_at DESC,id DESC LIMIT 1", [req.user.id]);
          if (next) await run(db, "UPDATE customer_delivery_addresses SET is_default=TRUE,updated_at=? WHERE id=? AND customer_user_id=? AND deleted_at IS NULL", [stamp, next.id, req.user.id]);
        }
        return result.changes === 1;
      });
      return deleted ? res.status(204).end() : res.status(404).json({ error: "Delivery address not found" });
    } catch {
      return res.status(500).json({ error: "Unable to delete delivery address" });
    }
  });
  return router;
}

function normalizeFarmerSettings(value) {
  const fields = ["deliveryEnabled", "pickupEnabled", "coverageMode", "radiusMeters", "supportedPinCodes",
    "serviceLatitude", "serviceLongitude", "preparationMinMinutes", "preparationMaxMinutes",
    "pickupAddress", "pickupInstructions", "deliveryLocationConsent"];
  if (!value || typeof value !== "object" || Array.isArray(value) || !onlyKeys(value, fields)) return null;
  // Pickup is only useful when a customer can be told where to collect the order and how.
  // Validate the two private fields before the general presence check so a missing value
  // identifies the exact field instead of a generic settings error.
  if (value.pickupEnabled === true) {
    const pickupAddress = typeof value.pickupAddress === "string" ? value.pickupAddress.trim() : "";
    if (!pickupAddress) return { error: "Pickup address is required when pickup is enabled" };
    const pickupInstructions = typeof value.pickupInstructions === "string" ? value.pickupInstructions.trim() : "";
    if (!pickupInstructions) return { error: "Pickup instructions are required when pickup is enabled" };
  }
  if (fields.some((field) => !Object.hasOwn(value, field))) return null;
  if (typeof value.deliveryEnabled !== "boolean" || typeof value.pickupEnabled !== "boolean"
    || typeof value.deliveryLocationConsent !== "boolean"
    || (!value.deliveryEnabled && !value.pickupEnabled)
    || !Number.isSafeInteger(value.preparationMinMinutes) || value.preparationMinMinutes < 1 || value.preparationMinMinutes > 10080
    || !Number.isSafeInteger(value.preparationMaxMinutes) || value.preparationMaxMinutes < value.preparationMinMinutes || value.preparationMaxMinutes > 10080
    || value.deliveryLocationConsent !== true
    || typeof value.pickupAddress !== "string" || value.pickupAddress.length > 240
    || typeof value.pickupInstructions !== "string" || value.pickupInstructions.length > 500) return null;
  if (value.deliveryEnabled && !["radius", "pincode"].includes(value.coverageMode)) return null;
  if (!value.deliveryEnabled && value.coverageMode !== null) return null;
  if (value.coverageMode === "radius"
    && (!Number.isSafeInteger(value.radiusMeters) || value.radiusMeters < 1 || value.radiusMeters > 500000)) return null;
  if (value.coverageMode !== "radius" && value.radiusMeters !== null) return null;
  const coordinates = validateCoordinatePair(value.serviceLatitude, value.serviceLongitude);
  if (!coordinates.valid || (value.coverageMode === "radius" && !coordinates.available)) return null;
  let pins = [];
  if (value.coverageMode === "pincode") {
    if (!Array.isArray(value.supportedPinCodes) || value.supportedPinCodes.length < 1 || value.supportedPinCodes.length > 500) return null;
    pins = [...new Set(value.supportedPinCodes.map(normalizePinCode))];
    if (pins.includes(null) || pins.length !== value.supportedPinCodes.length) return null;
  } else if (!Array.isArray(value.supportedPinCodes) || value.supportedPinCodes.length !== 0) return null;
  return {
    ...value,
    pickupAddress: value.pickupAddress.trim(),
    pickupInstructions: value.pickupInstructions.trim(),
    pins,
    latitude: coordinates.available ? coordinates.latitude : null,
    longitude: coordinates.available ? coordinates.longitude : null,
  };
}

function createFarmerDeliverySettingsRouter({ db, auth }) {
  const router = express.Router();
  const writeLimit = createWriteLimiter({ name: "farmer delivery settings", max: config.productWriteRateLimitMax, windowMs: config.productWriteRateLimitWindowMs, maxBuckets: config.rateLimitMaxBuckets });
  installIdentity(router, auth, "farmer");

  async function activeFarmer(userId) {
    return get(db, `SELECT u.id FROM users u JOIN farmer_applications a ON a.user_id=u.id
      WHERE u.id=? AND u.role='farmer' AND u.status='active' AND a.status='approved'`, [userId]);
  }

  router.get("/", async (req, res) => {
    try {
      if (!await activeFarmer(req.user.id)) return res.status(403).json({ error: "An active approved farmer account is required" });
      const row = await get(db, "SELECT * FROM farmer_delivery_profiles WHERE farmer_user_id=?", [req.user.id]);
      if (!row) return res.json({ settings: { configured: false } });
      const pins = row.coverage_mode === "pincode"
        ? (await all(db, "SELECT pin_code FROM farmer_delivery_pincodes WHERE farmer_user_id=? ORDER BY pin_code", [req.user.id])).map((entry) => entry.pin_code)
        : [];
      let privatePayload = {};
      if (row.location_payload_ciphertext) privatePayload = decryptDeliveryPayload({
        keyVersion: row.key_version, nonce: row.location_payload_nonce,
        ciphertext: row.location_payload_ciphertext, authenticationTag: row.location_payload_tag,
      }, { purpose: "farmer-profile" });
      return res.json({ settings: {
        configured: Number(row.configured) === 1,
        deliveryEnabled: Number(row.delivery_enabled) === 1,
        pickupEnabled: Number(row.pickup_enabled) === 1,
        coverageMode: row.coverage_mode,
        radiusMeters: row.service_radius_meters === null ? null : Number(row.service_radius_meters),
        supportedPinCodes: pins,
        serviceLatitude: privatePayload.latitude ?? null,
        serviceLongitude: privatePayload.longitude ?? null,
        preparationMinMinutes: row.preparation_min_minutes === null ? null : Number(row.preparation_min_minutes),
        preparationMaxMinutes: row.preparation_max_minutes === null ? null : Number(row.preparation_max_minutes),
        pickupAddress: privatePayload.pickupAddress || "",
        pickupInstructions: privatePayload.pickupInstructions || "",
        deliveryLocationConsent: Number(row.delivery_location_consent) === 1,
      } });
    } catch (error) {
      if (error.code === "DELIVERY_LOCATION_KEY_UNAVAILABLE") return encryptionUnavailable(res);
      return res.status(503).json({ error: "Farmer delivery settings are temporarily unavailable" });
    }
  });

  router.patch("/", writeLimit, requireCsrf(db), async (req, res) => {
    const settings = normalizeFarmerSettings(req.body);
    if (!settings) return res.status(400).json({ error: "Provide valid delivery coverage, preparation, pickup, and location-consent settings" });
    if (settings.error) return res.status(400).json({ error: settings.error });
    let encrypted = null;
    const privatePayload = {
      latitude: settings.latitude,
      longitude: settings.longitude,
      pickupAddress: settings.pickupAddress,
      pickupInstructions: settings.pickupInstructions,
    };
    if (settings.latitude !== null || settings.pickupAddress || settings.pickupInstructions) {
      try { encrypted = encryptDeliveryPayload(privatePayload, { purpose: "farmer-profile" }); }
      catch (error) {
        if (error.code === "DELIVERY_LOCATION_KEY_UNAVAILABLE") return encryptionUnavailable(res);
        return res.status(400).json({ error: "Private delivery location settings are invalid" });
      }
    }
    try {
      if (!await activeFarmer(req.user.id)) return res.status(403).json({ error: "An active approved farmer account is required" });
      await transaction(db, async () => {
        await run(db, `INSERT INTO farmer_delivery_profiles
          (farmer_user_id,configured,delivery_enabled,pickup_enabled,coverage_mode,service_radius_meters,
           preparation_min_minutes,preparation_max_minutes,location_payload_ciphertext,location_payload_nonce,
           location_payload_tag,key_version,delivery_location_consent,updated_at)
          VALUES(?,TRUE,?,?,?,?,?,?,?,?,?,?,TRUE,CURRENT_TIMESTAMP)
          ON CONFLICT(farmer_user_id) DO UPDATE SET configured=TRUE,delivery_enabled=excluded.delivery_enabled,
            pickup_enabled=excluded.pickup_enabled,coverage_mode=excluded.coverage_mode,
            service_radius_meters=excluded.service_radius_meters,
            preparation_min_minutes=excluded.preparation_min_minutes,
            preparation_max_minutes=excluded.preparation_max_minutes,
            location_payload_ciphertext=excluded.location_payload_ciphertext,
            location_payload_nonce=excluded.location_payload_nonce,
            location_payload_tag=excluded.location_payload_tag,key_version=excluded.key_version,
            delivery_location_consent=TRUE,updated_at=CURRENT_TIMESTAMP`,
        [req.user.id, settings.deliveryEnabled ? 1 : 0, settings.pickupEnabled ? 1 : 0,
          settings.coverageMode, settings.radiusMeters, settings.preparationMinMinutes,
          settings.preparationMaxMinutes, encrypted?.ciphertext || null, encrypted?.nonce || null,
          encrypted?.authenticationTag || null, encrypted?.keyVersion || null]);
        await run(db, "DELETE FROM farmer_delivery_pincodes WHERE farmer_user_id=?", [req.user.id]);
        for (const pin of settings.pins) await run(db, "INSERT INTO farmer_delivery_pincodes(farmer_user_id,pin_code) VALUES(?,?)", [req.user.id, pin]);
      });
      return res.json({ settings: { configured: true, deliveryEnabled: settings.deliveryEnabled, pickupEnabled: settings.pickupEnabled } });
    } catch {
      return res.status(500).json({ error: "Unable to save farmer delivery settings" });
    }
  });
  return router;
}

function createDeliveryOptionsRouter({ db, auth }) {
  const router = express.Router();
  const quoteLimit = createWriteLimiter({ name: "delivery options", max: config.orderRateLimitMax, windowMs: config.orderRateLimitWindowMs, maxBuckets: config.rateLimitMaxBuckets });
  router.use(auth);
  router.use((req, res, next) => {
    if (!req.user?.email_verified || req.user.role !== "customer") return res.status(403).json({ error: "Verified customer access required" });
    res.set("Cache-Control", "no-store");
    next();
  });
  router.post("/", quoteLimit, requireCsrf(db), async (req, res) => {
    if (!onlyKeys(req.body, ["items", "address", "addressId", "deliveryChoices", "demo", "demoCheckout", "demoMode", "isDemo"])
      || (req.body.addressId !== undefined && (!Number.isSafeInteger(req.body.addressId) || req.body.addressId < 1))
      || (req.body.addressId !== undefined && req.body.address !== undefined)
      || (req.body.address !== undefined && (!onlyKeys(req.body.address, ["name", "phone", "street", "city", "pincode", "latitude", "longitude"]) || !addressTextIsValid(req.body.address)))
      || (req.body.deliveryChoices !== undefined && (!req.body.deliveryChoices || typeof req.body.deliveryChoices !== "object" || Array.isArray(req.body.deliveryChoices)
        || Object.keys(req.body.deliveryChoices).length > 50
        || Object.entries(req.body.deliveryChoices).some(([productId, method]) => !/^[1-9]\d*$/.test(productId) || !["delivery", "pickup"].includes(method))))) {
      return res.status(400).json({ error: "Invalid delivery options request" });
    }
    const items = req.body.items;
    if (!Array.isArray(items) || items.length < 1 || items.length > 50
      || items.some((item) => !item || !Number.isSafeInteger(item.productId) || item.productId < 1
        || !Number.isSafeInteger(item.quantity) || item.quantity < 1)) return res.status(400).json({ error: "Invalid checkout items" });
    if (req.body.deliveryChoices && Object.keys(req.body.deliveryChoices).some((productId) => !items.some((item) => String(item.productId) === productId))) {
      return res.status(400).json({ error: "Delivery choices must match products in this checkout" });
    }
    try {
      let destination = req.body.address || null;
      if (req.body.addressId) {
        const row = await get(db, "SELECT * FROM customer_delivery_addresses WHERE id=? AND customer_user_id=? AND deleted_at IS NULL", [req.body.addressId, req.user.id]);
        if (!row) return res.status(404).json({ error: "Delivery address not found" });
        destination = decodeAddress(row);
      }
      if (!destination) return res.status(400).json({ error: "Provide a delivery address" });
      const demoMode = Boolean(req.body?.demo || req.body?.demoCheckout || req.body?.demoMode || req.body?.isDemo);
      const products = await loadCartProducts(db, items, demoMode);
      for (const item of items) {
        const product = products.get(item.productId);
        if (product.owner_user_id !== null && Number(product.owner_user_id) === Number(req.user.id)) return res.status(403).json({ error: "You cannot order a product that you own" });
      }
      const groups = await buildDeliveryOptions(db, {
        items,
        products,
        destination,
        choices: req.body.deliveryChoices || null,
        now: new Date(),
      });
      return res.json({ groups: groups.map((group) => ({
        productIds: group.productIds,
        availableMethods: group.availableMethods,
        selectedMethod: group.selectedMethod,
        coverage: group.coverage,
        legacyUnconfigured: group.legacyUnconfigured,
        distanceMeters: group.distanceMetersRounded,
        distanceType: group.distanceMetersRounded === null ? null : "straight-line",
        eta: group.eta.available ? {
          earliestAt: group.eta.earliestAt,
          latestAt: group.eta.latestAt,
          approximate: true,
          modelVersion: group.eta.modelVersion,
        } : null,
        etaUnavailableReason: group.eta.available ? null : group.eta.reason,
        pickupAvailable: group.availableMethods.includes("pickup"),
        zeroCoordinatesConfirmationRequired: Boolean(group.destinationCoordinates.confirmationWarning),
      })) });
    } catch (error) {
      if (error.code === "DELIVERY_LOCATION_KEY_UNAVAILABLE") return encryptionUnavailable(res);
      if (error.code === "INVALID_COORDINATES") return res.status(400).json({ error: "Delivery coordinates must be a valid numeric pair" });
      if (error.code === "PRODUCT_UNAVAILABLE") return res.status(409).json({ error: "One or more products are unavailable" });
      if (error.code === "INVALID_DELIVERY_CHOICE" || error.code === "DELIVERY_METHOD_UNAVAILABLE" || error.code === "NO_DELIVERY_METHOD") {
        return res.status(409).json({ error: error.message });
      }
      return res.status(500).json({ error: "Unable to calculate delivery options" });
    }
  });
  return router;
}

module.exports = {
  createCustomerAddressRouter,
  createDeliveryOptionsRouter,
  createFarmerDeliverySettingsRouter,
  normalizeAddressPayload,
  normalizeFarmerSettings,
};
