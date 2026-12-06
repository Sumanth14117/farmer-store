"use strict";

const EARTH_RADIUS_METERS = 6371008.8;
const DISTANCE_DISPLAY_INCREMENT_METERS = 100;
const ETA_MODEL_VERSION_PATTERN = /^[A-Za-z0-9._-]{1,40}$/;

function validateCoordinatePair(latitude, longitude, { allowMissing = true } = {}) {
  const missingLatitude = latitude === undefined || latitude === null;
  const missingLongitude = longitude === undefined || longitude === null;
  if (missingLatitude && missingLongitude) {
    return allowMissing
      ? { valid: true, available: false, reason: "coordinates_missing" }
      : { valid: false, available: false, reason: "coordinates_required" };
  }
  if (missingLatitude !== missingLongitude) {
    return { valid: false, available: false, reason: "coordinate_pair_required" };
  }
  if (typeof latitude !== "number" || !Number.isFinite(latitude)
    || typeof longitude !== "number" || !Number.isFinite(longitude)) {
    return { valid: false, available: false, reason: "coordinates_must_be_finite_numbers" };
  }
  if (latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
    return { valid: false, available: false, reason: "coordinates_out_of_range" };
  }
  return {
    valid: true,
    available: true,
    latitude,
    longitude,
    confirmationWarning: latitude === 0 && longitude === 0,
  };
}

function haversineDistanceMeters(first, second) {
  const firstCoordinates = validateCoordinatePair(first?.latitude, first?.longitude, { allowMissing: false });
  const secondCoordinates = validateCoordinatePair(second?.latitude, second?.longitude, { allowMissing: false });
  if (!firstCoordinates.valid || !secondCoordinates.valid) {
    throw new TypeError("Haversine distance requires two valid coordinate pairs");
  }
  const radians = (degrees) => degrees * Math.PI / 180;
  const latitudeDelta = radians(second.latitude - first.latitude);
  const longitudeDelta = radians(second.longitude - first.longitude);
  const firstLatitude = radians(first.latitude);
  const secondLatitude = radians(second.latitude);
  const haversine = Math.sin(latitudeDelta / 2) ** 2
    + Math.cos(firstLatitude) * Math.cos(secondLatitude) * Math.sin(longitudeDelta / 2) ** 2;
  return 2 * EARTH_RADIUS_METERS * Math.asin(Math.sqrt(Math.min(1, haversine)));
}

function roundDistanceMeters(distanceMeters) {
  if (typeof distanceMeters !== "number" || !Number.isFinite(distanceMeters) || distanceMeters < 0) {
    throw new TypeError("Distance must be a non-negative finite number of metres");
  }
  return Math.round(distanceMeters / DISTANCE_DISPLAY_INCREMENT_METERS) * DISTANCE_DISPLAY_INCREMENT_METERS;
}

function radiusCoverage(distanceMeters, radiusMeters) {
  if (!Number.isSafeInteger(radiusMeters) || radiusMeters < 1 || radiusMeters > 500000
    || typeof distanceMeters !== "number" || !Number.isFinite(distanceMeters) || distanceMeters < 0) {
    return { covered: false, reason: "invalid_coverage_input" };
  }
  return { covered: distanceMeters <= radiusMeters, reason: distanceMeters <= radiusMeters ? "within_radius" : "outside_radius" };
}

function normalizePinCode(value) {
  if (typeof value !== "string") return null;
  const pin = value.trim();
  return /^\d{6}$/.test(pin) ? pin : null;
}

function pinCoverage(destinationPin, supportedPins) {
  const pin = normalizePinCode(destinationPin);
  if (!pin || !Array.isArray(supportedPins)) return { covered: false, reason: "pincode_unavailable" };
  const normalized = new Set(supportedPins.map(normalizePinCode).filter(Boolean));
  return { covered: normalized.has(pin), reason: normalized.has(pin) ? "pincode_supported" : "outside_supported_pincodes" };
}

function readEtaConfiguration(env = process.env) {
  const integer = (name, minimum, maximum) => {
    const raw = env[name];
    if (typeof raw !== "string" || !/^\d+$/.test(raw)) return null;
    const value = Number(raw);
    return Number.isSafeInteger(value) && value >= minimum && value <= maximum ? value : null;
  };
  const decimal = (name, minimum, maximum) => {
    const raw = env[name];
    if (typeof raw !== "string" || !/^(?:\d+)(?:\.\d+)?$/.test(raw)) return null;
    const value = Number(raw);
    return Number.isFinite(value) && value >= minimum && value <= maximum ? value : null;
  };

  const values = {
    preparationMinMinutes: integer("DELIVERY_ETA_PREP_MIN_MINUTES", 1, 10080),
    preparationMaxMinutes: integer("DELIVERY_ETA_PREP_MAX_MINUTES", 1, 10080),
    travelSpeedMinKmh: decimal("DELIVERY_ETA_SPEED_MIN_KMH", 0.1, 200),
    travelSpeedMaxKmh: decimal("DELIVERY_ETA_SPEED_MAX_KMH", 0.1, 200),
    straightLineRoadFactor: decimal("DELIVERY_ETA_ROAD_FACTOR", 0.1, 10),
    bufferMinutes: integer("DELIVERY_ETA_BUFFER_MINUTES", 0, 10080),
    roundingIntervalMinutes: integer("DELIVERY_ETA_ROUNDING_MINUTES", 1, 1440),
    modelVersion: env.DELIVERY_ETA_MODEL_VERSION,
  };
  const requiredValuesPresent = Object.values(values).every((value) => value !== null && value !== undefined && value !== "");
  const valid = requiredValuesPresent
    && values.preparationMinMinutes <= values.preparationMaxMinutes
    && values.travelSpeedMinKmh <= values.travelSpeedMaxKmh
    && typeof values.modelVersion === "string"
    && ETA_MODEL_VERSION_PATTERN.test(values.modelVersion);
  return valid
    ? { enabled: true, ...values }
    : { enabled: false, reason: requiredValuesPresent ? "invalid_eta_configuration" : "eta_configuration_missing" };
}

function calculateEtaRange({ distanceMeters, preparationMinMinutes, preparationMaxMinutes, now = new Date(), configuration }) {
  if (!configuration?.enabled) return { available: false, reason: configuration?.reason || "eta_configuration_missing" };
  if (typeof distanceMeters !== "number" || !Number.isFinite(distanceMeters) || distanceMeters < 0
    || !Number.isSafeInteger(preparationMinMinutes) || !Number.isSafeInteger(preparationMaxMinutes)
    || preparationMinMinutes < configuration.preparationMinMinutes
    || preparationMaxMinutes > configuration.preparationMaxMinutes
    || preparationMinMinutes > preparationMaxMinutes) {
    return { available: false, reason: "eta_inputs_unavailable" };
  }
  const anchor = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(anchor.getTime())) return { available: false, reason: "invalid_eta_anchor" };
  const modeledDistanceKm = distanceMeters / 1000 * configuration.straightLineRoadFactor;
  const travelMin = modeledDistanceKm / configuration.travelSpeedMaxKmh * 60;
  const travelMax = modeledDistanceKm / configuration.travelSpeedMinKmh * 60;
  const interval = configuration.roundingIntervalMinutes;
  const earliestMinutes = Math.floor((preparationMinMinutes + travelMin + configuration.bufferMinutes) / interval) * interval;
  const latestMinutes = Math.ceil((preparationMaxMinutes + travelMax + configuration.bufferMinutes) / interval) * interval;
  const earliestAt = new Date(anchor.getTime() + earliestMinutes * 60000);
  const latestAt = new Date(anchor.getTime() + latestMinutes * 60000);
  if (!Number.isFinite(earliestAt.getTime()) || !Number.isFinite(latestAt.getTime())) {
    return { available: false, reason: "eta_out_of_range" };
  }
  return {
    available: true,
    earliestAt: earliestAt.toISOString(),
    latestAt: latestAt.toISOString(),
    earliestDurationMinutes: earliestMinutes,
    latestDurationMinutes: latestMinutes,
    modelVersion: configuration.modelVersion,
  };
}

module.exports = {
  DISTANCE_DISPLAY_INCREMENT_METERS,
  EARTH_RADIUS_METERS,
  calculateEtaRange,
  haversineDistanceMeters,
  normalizePinCode,
  pinCoverage,
  radiusCoverage,
  readEtaConfiguration,
  roundDistanceMeters,
  validateCoordinatePair,
};
