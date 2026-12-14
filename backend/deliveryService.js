"use strict";

const { all, get } = require("./sqlite");
const { decryptDeliveryPayload, encryptDeliveryPayload } = require("./deliveryLocationCrypto");
const {
  calculateEtaRange,
  haversineDistanceMeters,
  pinCoverage,
  radiusCoverage,
  readEtaConfiguration,
  roundDistanceMeters,
  validateCoordinatePair,
} = require("./deliveryModel");

function groupItemsByFarmer(items, products) {
  const groups = new Map();
  for (const item of items) {
    const product = products.get(Number(item.productId));
    if (!product) throw Object.assign(new Error("A product is unavailable"), { code: "PRODUCT_UNAVAILABLE" });
    const farmerUserId = product.owner_user_id === null ? null : Number(product.owner_user_id);
    const groupKey = farmerUserId === null ? "platform" : `farmer:${farmerUserId}`;
    if (!groups.has(groupKey)) groups.set(groupKey, { groupKey, farmerUserId, productIds: [], items: [] });
    groups.get(groupKey).productIds.push(Number(item.productId));
    groups.get(groupKey).items.push(item);
  }
  return [...groups.values()];
}

async function loadFarmerProfile(db, farmerUserId) {
  if (!farmerUserId) return null;
  const profile = await get(db, "SELECT * FROM farmer_delivery_profiles WHERE farmer_user_id=?", [farmerUserId]);
  if (!profile || Number(profile.configured) !== 1) return null;
  const pins = profile.coverage_mode === "pincode"
    ? (await all(db, "SELECT pin_code FROM farmer_delivery_pincodes WHERE farmer_user_id=? ORDER BY pin_code", [farmerUserId])).map((row) => row.pin_code)
    : [];
  let privatePayload = {};
  if (profile.location_payload_ciphertext) {
    privatePayload = decryptDeliveryPayload({
      keyVersion: profile.key_version,
      nonce: profile.location_payload_nonce,
      ciphertext: profile.location_payload_ciphertext,
      authenticationTag: profile.location_payload_tag,
    }, { purpose: "farmer-profile" });
  }
  // Treat decrypted coordinates as untrusted persisted input too. This keeps
  // malformed legacy/corrupt payloads from reaching distance calculations.
  const serviceCoordinates = validateCoordinatePair(privatePayload.latitude, privatePayload.longitude);
  return { ...profile, supportedPins: pins, privatePayload, serviceCoordinates };
}

async function buildDeliveryOptions(db, {
  items,
  products,
  destination,
  choices = null,
  requireSelection = false,
  now = new Date(),
  etaConfiguration = readEtaConfiguration(),
} = {}) {
  const destinationCoordinates = validateCoordinatePair(destination?.latitude, destination?.longitude);
  if (!destinationCoordinates.valid) {
    throw Object.assign(new Error("Delivery coordinates must be supplied as a valid numeric pair"), { code: "INVALID_COORDINATES" });
  }
  const groups = groupItemsByFarmer(items, products);
  const optionGroups = [];
  for (const group of groups) {
    const profile = await loadFarmerProfile(db, group.farmerUserId);
    let coverage = "unknown";
    let rawDistanceMeters = null;
    let availableMethods = [];
    let pickupPayload = null;
    let isLegacyUnconfigured = !profile;

    if (profile) {
      const pickupAddress = typeof profile.privatePayload.pickupAddress === "string"
        ? profile.privatePayload.pickupAddress.trim() : "";
      const pickupInstructions = typeof profile.privatePayload.pickupInstructions === "string"
        ? profile.privatePayload.pickupInstructions.trim() : "";
      const hasPickupDetails = Boolean(pickupAddress && pickupInstructions);
      if (hasPickupDetails) pickupPayload = { pickupAddress, pickupInstructions };
      if (profile.coverage_mode === "radius" && destinationCoordinates.available
        && profile.serviceCoordinates.available) {
        rawDistanceMeters = haversineDistanceMeters(
          { latitude: profile.serviceCoordinates.latitude, longitude: profile.serviceCoordinates.longitude },
          { latitude: destinationCoordinates.latitude, longitude: destinationCoordinates.longitude },
        );
        const radiusResult = radiusCoverage(rawDistanceMeters, profile.service_radius_meters);
        coverage = radiusResult.reason === "invalid_coverage_input"
          ? "unknown"
          : radiusResult.covered ? "covered" : "outside";
      } else if (profile.coverage_mode === "pincode") {
        const result = pinCoverage(destination?.pincode, profile.supportedPins);
        coverage = result.reason === "pincode_unavailable" ? "unknown" : result.covered ? "covered" : "outside";
        if (destinationCoordinates.available && profile.serviceCoordinates.available) {
          rawDistanceMeters = haversineDistanceMeters(
            { latitude: profile.serviceCoordinates.latitude, longitude: profile.serviceCoordinates.longitude },
            { latitude: destinationCoordinates.latitude, longitude: destinationCoordinates.longitude },
          );
        }
      }
      if (Number(profile.delivery_enabled) === 1 && coverage === "covered") availableMethods.push("delivery");
      if (Number(profile.pickup_enabled) === 1 && hasPickupDetails) availableMethods.push("pickup");
    } else {
      // Legacy farmers remain orderable during the separately-approved grace period.
      availableMethods = ["delivery"];
      coverage = "unknown";
      isLegacyUnconfigured = true;
    }

    const requestedMethods = group.productIds.map((productId) => choices?.[String(productId)]).filter((value) => value !== undefined);
    const distinctRequested = [...new Set(requestedMethods)];
    const mustSelectMethod = requireSelection && !isLegacyUnconfigured;
    if (distinctRequested.some((method) => !["delivery", "pickup"].includes(method))
      || (distinctRequested.length > 1)
      || (mustSelectMethod && distinctRequested.length !== 1)) {
      throw Object.assign(new Error("Choose one delivery method for each farmer group"), { code: "INVALID_DELIVERY_CHOICE" });
    }
    let selectedMethod = distinctRequested[0] || null;
    if (!selectedMethod) {
      selectedMethod = availableMethods.includes("delivery") ? "delivery"
        : null;
    }
    if (selectedMethod && !availableMethods.includes(selectedMethod)) {
      throw Object.assign(new Error(coverage === "outside"
        ? "Delivery is outside this farmer's service coverage"
        : "The selected delivery method is unavailable"), { code: "DELIVERY_METHOD_UNAVAILABLE" });
    }
    if (mustSelectMethod && !selectedMethod) {
      throw Object.assign(new Error("No delivery method is available for this farmer group"), { code: "NO_DELIVERY_METHOD" });
    }

    const selectedCoverage = selectedMethod === "pickup" ? "not_required" : coverage;
    let eta = { available: false, reason: "eta_configuration_missing" };
    if (selectedMethod === "delivery" && rawDistanceMeters !== null && profile && etaConfiguration.enabled) {
      eta = calculateEtaRange({
        distanceMeters: rawDistanceMeters,
        preparationMinMinutes: Number(profile.preparation_min_minutes),
        preparationMaxMinutes: Number(profile.preparation_max_minutes),
        now,
        configuration: etaConfiguration,
      });
    } else if (selectedMethod === "delivery" && !etaConfiguration.enabled) {
      eta = { available: false, reason: etaConfiguration.reason };
    } else if (selectedMethod === "delivery" && rawDistanceMeters === null) {
      eta = { available: false, reason: "distance_unavailable" };
    } else if (selectedMethod === "pickup") {
      eta = { available: false, reason: "pickup_selected" };
    }

    optionGroups.push({
      ...group,
      availableMethods,
      selectedMethod,
      coverage: selectedCoverage,
      legacyUnconfigured: isLegacyUnconfigured,
      rawDistanceMeters,
      distanceMetersRounded: rawDistanceMeters === null ? null : roundDistanceMeters(rawDistanceMeters),
      eta,
      profile,
      pickupPayload: selectedMethod === "pickup" ? pickupPayload : null,
      destinationCoordinates,
      etaConfiguration,
    });
  }
  return optionGroups;
}

function quoteModelInputs(group) {
  const config = group.etaConfiguration?.enabled ? group.etaConfiguration : null;
  const profile = group.profile;
  return {
    preparationMinMinutes: profile ? Number(profile.preparation_min_minutes) : null,
    preparationMaxMinutes: profile ? Number(profile.preparation_max_minutes) : null,
    travelSpeedMinKmh: config?.travelSpeedMinKmh ?? null,
    travelSpeedMaxKmh: config?.travelSpeedMaxKmh ?? null,
    straightLineRoadFactor: config?.straightLineRoadFactor ?? null,
    deliveryBufferMinutes: config?.bufferMinutes ?? null,
    displayRoundingMinutes: config?.roundingIntervalMinutes ?? null,
    modelVersion: config?.modelVersion ?? null,
  };
}

function encryptPickupPayload(group) {
  if (!group.pickupPayload) return null;
  return encryptDeliveryPayload({
    pickupInstructions: group.pickupPayload.pickupInstructions || "",
    pickupAddress: group.pickupPayload.pickupAddress || "",
  }, { purpose: "order-pickup" });
}

module.exports = {
  buildDeliveryOptions,
  encryptPickupPayload,
  groupItemsByFarmer,
  loadFarmerProfile,
  quoteModelInputs,
};
