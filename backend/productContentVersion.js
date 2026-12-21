"use strict";

const crypto = require("node:crypto");

// Fields hashed for the admin moderation content version. The fixed order is
// kept for compatibility with versions issued before milestone 4K.
const SNAPSHOT_FIELDS = Object.freeze([
  "id", "name", "description", "price", "price_minor", "location", "category_id",
  "attributes_json", "unit", "quantity", "harvest_date", "available",
  "approval_status", "archived_at", "primary_image_id", "primary_external_image_id",
]);

// Deterministic JSON text: object keys are sorted recursively, array order is
// preserved, and scalar values use standard JSON escaping. Undefined object
// properties are omitted like JSON.stringify; explicit null is kept.
function canonicalJson(value) {
  if (value === null) return "null";
  const type = typeof value;
  if (type === "string" || type === "boolean") return JSON.stringify(value);
  if (type === "number") {
    if (!Number.isFinite(value)) return "null";
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => (entry === undefined ? "null" : canonicalJson(entry))).join(",")}]`;
  }
  if (type === "object") {
    const parts = [];
    for (const key of Object.keys(value).sort()) {
      if (value[key] === undefined) continue;
      parts.push(`${JSON.stringify(key)}:${canonicalJson(value[key])}`);
    }
    return `{${parts.join(",")}}`;
  }
  return "null";
}

// Serialize a stored JSON value canonically without silently turning invalid
// JSON text into an empty object. Valid text (SQLite TEXT) and parsed values
// (PostgreSQL JSONB) go through the same canonical serializer. Invalid text is
// preserved verbatim so it stays visibly distinct from {} / [].
function canonicalizeStoredJson(value) {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    try {
      return canonicalJson(JSON.parse(value));
    } catch {
      return value;
    }
  }
  return canonicalJson(value);
}

function buildSnapshot(product, images, canonicalAttributes) {
  const snapshot = Object.fromEntries(SNAPSHOT_FIELDS.map((key) => [key, product?.[key] ?? null]));
  if (canonicalAttributes) {
    snapshot.attributes_json = canonicalizeStoredJson(snapshot.attributes_json);
  }
  snapshot.images = (Array.isArray(images) ? images : []).map(({ id, source, storage_key, mime_type, file_size, sort_order, provider, provider_asset_id, image_url, source_url, creator, attribution_text, attribution_url, license_name, license_url, rights_status }) =>
    ({ id, source, storage_key, mime_type, file_size, sort_order, provider, provider_asset_id, image_url, source_url, creator, attribution_text, attribution_url, license_name, license_url, rights_status }));
  return snapshot;
}

function hashSnapshot(snapshot) {
  return crypto.createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
}

// Canonical content version: same logical attributes produce the same hash from
// SQLite JSON text and PostgreSQL JSONB regardless of object key ordering.
function productContentVersion(product, images) {
  return hashSnapshot(buildSnapshot(product, images, true));
}

// Pre-4K algorithm retained only to verify client submissions issued before the
// canonicalization change. New responses always issue the canonical hash.
function legacyProductContentVersion(product, images) {
  return hashSnapshot(buildSnapshot(product, images, false));
}

function contentVersionMatches(product, images, expectedVersion) {
  if (typeof expectedVersion !== "string") return false;
  if (expectedVersion === productContentVersion(product, images)) return true;
  return expectedVersion === legacyProductContentVersion(product, images);
}

module.exports = {
  SNAPSHOT_FIELDS,
  canonicalJson,
  canonicalizeStoredJson,
  productContentVersion,
  legacyProductContentVersion,
  contentVersionMatches,
};
