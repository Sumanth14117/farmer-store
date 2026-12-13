"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { decryptDeliveryPayload, encryptDeliveryPayload } = require("../deliveryLocationCrypto");
const { describeDeliveryEta } = require("../etaTransparency");
const {
  EARTH_RADIUS_METERS,
  calculateEtaRange,
  haversineDistanceMeters,
  pinCoverage,
  radiusCoverage,
  readEtaConfiguration,
  roundDistanceMeters,
  validateCoordinatePair,
} = require("../deliveryModel");

const etaConfig = {
  enabled: true,
  preparationMinMinutes: 10,
  preparationMaxMinutes: 240,
  travelSpeedMinKmh: 20,
  travelSpeedMaxKmh: 40,
  straightLineRoadFactor: 1.5,
  bufferMinutes: 15,
  roundingIntervalMinutes: 15,
  modelVersion: "m12-test-v1",
};

test("coordinate pairs reject partial, coerced, non-finite, and out-of-range values", () => {
  assert.equal(validateCoordinatePair(null, null).valid, true);
  assert.equal(validateCoordinatePair(1, null).valid, false);
  assert.equal(validateCoordinatePair("1", 2).valid, false);
  assert.equal(validateCoordinatePair(" 1 ", 2).valid, false);
  assert.equal(validateCoordinatePair(NaN, 2).valid, false);
  assert.equal(validateCoordinatePair(Infinity, 2).valid, false);
  assert.equal(validateCoordinatePair(91, 2).valid, false);
  assert.equal(validateCoordinatePair(1, 181).valid, false);
  assert.equal(validateCoordinatePair(-90, -180).valid, true);
  assert.equal(validateCoordinatePair(90, 180).valid, true);
  assert.equal(validateCoordinatePair(0, 0).confirmationWarning, true);
});

test("delivery payload encryption fails closed and binds ciphertext to its purpose", () => {
  const env = { DELIVERY_LOCATION_ENCRYPTION_KEY: "a".repeat(64) };
  const encrypted = encryptDeliveryPayload({ latitude: 0, longitude: 0 }, { env, purpose: "customer-address" });
  assert.deepEqual(decryptDeliveryPayload(encrypted, { env, purpose: "customer-address" }), { latitude: 0, longitude: 0 });
  assert.throws(() => decryptDeliveryPayload(encrypted, { env, purpose: "farmer-profile" }));
  assert.throws(() => encryptDeliveryPayload({ latitude: 1 }, { env: {}, purpose: "customer-address" }), {
    code: "DELIVERY_LOCATION_KEY_UNAVAILABLE",
  });
});

test("Haversine uses a documented earth radius and radius checks use unrounded distance", () => {
  const distance = haversineDistanceMeters({ latitude: 0, longitude: 0 }, { latitude: 0, longitude: 1 });
  assert.ok(Math.abs(distance - EARTH_RADIUS_METERS * Math.PI / 180) < 0.001);
  assert.equal(radiusCoverage(distance, Math.floor(distance)).covered, false);
  assert.equal(radiusCoverage(distance, Math.ceil(distance)).covered, true);
  assert.equal(roundDistanceMeters(149), 100);
});

test("PIN coverage normalizes and rejects malformed destination PINs", () => {
  assert.deepEqual(pinCoverage(" 570001 ", ["570001"]), { covered: true, reason: "pincode_supported" });
  assert.equal(pinCoverage("57A001", ["570001"]).covered, false);
  assert.equal(pinCoverage("570002", ["570001"]).reason, "outside_supported_pincodes");
});

test("ETA configuration requires every explicit value and validates ordered bounds", () => {
  const env = {
    DELIVERY_ETA_PREP_MIN_MINUTES: "10",
    DELIVERY_ETA_PREP_MAX_MINUTES: "240",
    DELIVERY_ETA_SPEED_MIN_KMH: "20",
    DELIVERY_ETA_SPEED_MAX_KMH: "40",
    DELIVERY_ETA_ROAD_FACTOR: "1.5",
    DELIVERY_ETA_BUFFER_MINUTES: "15",
    DELIVERY_ETA_ROUNDING_MINUTES: "15",
    DELIVERY_ETA_MODEL_VERSION: "m12-test-v1",
  };
  assert.equal(readEtaConfiguration(env).enabled, true);
  assert.equal(readEtaConfiguration({ ...env, DELIVERY_ETA_SPEED_MIN_KMH: "41" }).enabled, false);
  assert.equal(readEtaConfiguration({ ...env, DELIVERY_ETA_ROAD_FACTOR: "" }).reason, "eta_configuration_missing");
  assert.equal(readEtaConfiguration({ ...env, DELIVERY_ETA_MODEL_VERSION: "bad version" }).enabled, false);
});

test("ETA windows cover zero distance, outward rounding, unavailable inputs and model version", () => {
  const now = new Date("2026-01-01T00:00:00.000Z");
  const zeroDistance = calculateEtaRange({
    distanceMeters: 0, preparationMinMinutes: 20, preparationMaxMinutes: 40, now, configuration: etaConfig,
  });
  assert.equal(zeroDistance.available, true);
  assert.equal(zeroDistance.earliestDurationMinutes, 30);
  assert.equal(zeroDistance.latestDurationMinutes, 60);
  assert.equal(zeroDistance.modelVersion, "m12-test-v1");
  assert.equal(calculateEtaRange({ distanceMeters: 1, preparationMinMinutes: 1, preparationMaxMinutes: 3, now, configuration: etaConfig }).available, false);
  assert.equal(calculateEtaRange({ distanceMeters: 1, preparationMinMinutes: 20, preparationMaxMinutes: 40, now, configuration: { enabled: false } }).available, false);
  assert.equal(calculateEtaRange({ distanceMeters: 1, preparationMinMinutes: 20, preparationMaxMinutes: 40, now: "invalid", configuration: etaConfig }).available, false);
  const updatedModel = calculateEtaRange({
    distanceMeters: 0, preparationMinMinutes: 20, preparationMaxMinutes: 40, now,
    configuration: { ...etaConfig, modelVersion: "m12-test-v2" },
  });
  assert.equal(updatedModel.modelVersion, "m12-test-v2");
});


test("ETA transparency distinguishes valid approximate, reported, stale, unavailable, invalid and completed states", () => {
  const common = {
    method: "delivery",
    earliestAt: "2026-12-12T12:00:00Z",
    latestAt: "2026-12-12T13:00:00Z",
    updatedAt: "2026-12-12T10:00:00Z",
    now: new Date("2026-12-12T11:00:00Z"),
  };
  assert.deepEqual(describeDeliveryEta({ ...common, updatedByRole: "system", modelVersion: "m12-v1", currentModelVersion: "m12-v1" }), {
    earliestAt: common.earliestAt, latestAt: common.latestAt, state: "current",
    source: "configured_approximation", lastUpdatedAt: common.updatedAt, staleReason: null,
  });
  assert.equal(describeDeliveryEta({ ...common, updatedByRole: "farmer" }).source, "farmer_reported");
  assert.equal(describeDeliveryEta({ ...common, updatedByRole: "admin" }).source, "admin_reported");
  assert.equal(describeDeliveryEta({ ...common, updatedByRole: "system", modelVersion: "m12-v1", currentModelVersion: "m12-v1",
    progressAt: "2026-12-12T10:01:00Z" }).staleReason, "progress_changed");
  assert.equal(describeDeliveryEta({ ...common, updatedByRole: "system", modelVersion: "m12-v1", currentModelVersion: "m12-v1",
    responsibilityChangedAt: "2026-12-12T10:01:00Z" }).staleReason, "responsibility_changed");
  assert.equal(describeDeliveryEta({ ...common, updatedByRole: "system", modelVersion: "m12-v1", currentModelVersion: "m12-v1",
    now: new Date("2026-12-12T13:01:00Z") }).staleReason, "window_elapsed");
  assert.equal(describeDeliveryEta({ method: "delivery", updatedAt: common.updatedAt }).state, "unavailable");
  assert.equal(describeDeliveryEta({ ...common, latestAt: "not-a-time", updatedByRole: "system", modelVersion: "m12-v1" }).state, "invalid");
  assert.equal(describeDeliveryEta({ ...common, earliestAt: "2026-02-31T12:00:00Z",
    updatedByRole: "system", modelVersion: "m12-v1" }).state, "invalid");
  assert.equal(describeDeliveryEta({ ...common, latestAt: "2026-12-12T13:00:00",
    updatedByRole: "system", modelVersion: "m12-v1" }).state, "invalid");
  assert.equal(describeDeliveryEta({ ...common, updatedByRole: "system", modelVersion: "m12-v1",
    now: new Date("invalid") }).state, "invalid");
  assert.equal(describeDeliveryEta({ ...common, updatedByRole: "system" }).state, "invalid");
  assert.equal(describeDeliveryEta({ ...common, updatedByRole: "system", modelVersion: "m12-v1",
    currentModelVersion: "m12-v2" }).staleReason, "model_changed");
  assert.equal(describeDeliveryEta({ ...common, updatedByRole: "system", modelVersion: "m12-v1", currentModelVersion: "m12-v1",
    fulfillmentStatus: "delivered" }).state, "completed");
  assert.equal(describeDeliveryEta({ ...common, method: "pickup" }).state, "not_applicable");
});
