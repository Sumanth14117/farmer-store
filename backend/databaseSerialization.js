"use strict";

// Canonical type and serialization contract for Farmer Store 2.0.
// This module provides:
//  - pure conversion helpers used by both drivers,
//  - PostgreSQL type-parser registration for pg,
//  - SQLSTATE-based error normalization.
//
// SQLite remains the default driver. PostgreSQL is opt-in via
// DATABASE_CLIENT=postgres. No cloud resources are created here.

const { types } = require("pg");

// ---------- Pure conversion helpers ----------

function isNullish(value) {
  return value === null || value === undefined;
}

function normalizeNull(value) {
  return isNullish(value) ? null : value;
}

function normalizeIntegerId(value) {
  if (isNullish(value)) return null;
  const number = Number(value);
  if (!Number.isSafeInteger(number)) {
    throw new Error("ID must be a safe integer.");
  }
  return number;
}

function normalizeBooleanFlag(value) {
  if (isNullish(value)) return null;
  if (value === true) return 1;
  if (value === false) return 0;
  const number = Number(value);
  if (number !== 0 && number !== 1) {
    throw new Error("Boolean flag must be 0 or 1.");
  }
  return number;
}

function normalizeMoney(value) {
  if (isNullish(value)) return null;
  const number = Number(value);
  if (!Number.isFinite(number)) {
    throw new Error("Monetary value must be finite.");
  }
  // Round to 2 decimals to protect against float drift; callers should
  // still store minor units as integers where possible.
  return Math.round(number * 100) / 100;
}

function normalizeMinorUnits(value) {
  if (isNullish(value)) return null;
  const number = Number(value);
  if (!Number.isSafeInteger(number)) {
    throw new Error("Minor-unit value must be a safe integer.");
  }
  if (number < 0 || number > 9007199254740991) {
    throw new Error("Minor-unit value out of allowed range.");
  }
  return number;
}

function normalizeTimestamp(value) {
  if (isNullish(value)) return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw new Error("Invalid date.");
    return value.toISOString();
  }
  const text = String(value).trim();
  if (text === "") return null;
  // Accept SQLite 'YYYY-MM-DD HH:MM:SS' and ISO-8601.
  // Normalize space separator to 'T' and append 'Z' if no zone.
  let normalized = text;
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(normalized)) {
    normalized = normalized.replace(" ", "T");
  }
  // PostgreSQL timestamptz text can end with a short offset like "+00".
  // Node's Date parser needs "+00:00", so expand it.
  const shortOffset = normalized.match(/^(.*[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?)([+-]\d{2})$/);
  if (shortOffset) {
    normalized = `${shortOffset[1]}${shortOffset[2]}:00`;
  }
  if (!/[zZ]|[+-]\d{2}:?\d{2}$/.test(normalized)) {
    normalized = `${normalized}Z`;
  }
  const date = new Date(normalized);
  if (Number.isNaN(date.getTime())) {
    throw new Error("Invalid timestamp.");
  }
  return date.toISOString();
}

function timestampMs(value) {
  if (value === null || value === undefined) return NaN;
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number") return Number.isFinite(value) ? value : NaN;
  const text = String(value).trim();
  if (text === "") return NaN;
  try {
    const normalized = normalizeTimestamp(text);
    if (normalized === null) return NaN;
    const ms = Date.parse(normalized);
    return Number.isFinite(ms) ? ms : NaN;
  } catch (_) {
    const ms = Date.parse(text);
    return Number.isFinite(ms) ? ms : NaN;
  }
}

function normalizeJsonValue(value) {
  if (isNullish(value)) return null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "") return null;
    // Validate JSON structure without re-serializing (preserves key order).
    JSON.parse(trimmed);
    return trimmed;
  }
  // Objects/arrays: serialize canonically.
  return JSON.stringify(value);
}

function normalizeRow(row) {
  if (isNullish(row)) return null;
  if (typeof row !== "object" || Array.isArray(row)) {
    throw new Error("Row must be an object.");
  }
  const result = {};
  for (const [key, value] of Object.entries(row)) {
    result[key] = value;
  }
  return result;
}

// ---------- PostgreSQL type parsers ----------

function parsePostgresInteger(value) {
  if (value === null) return null;
  const number = Number(value);
  if (!Number.isSafeInteger(number)) {
    throw new Error("PostgreSQL integer is not a safe integer.");
  }
  return number;
}

function parsePostgresNumeric(value) {
  if (value === null) return null;
  const number = Number(value);
  if (!Number.isFinite(number)) {
    throw new Error("PostgreSQL numeric is not finite.");
  }
  return number;
}

function parsePostgresJson(value) {
  if (value === null) return null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "") return null;
    try { return JSON.parse(trimmed); } catch (_) { return value; }
  }
  return value;
}

function parsePostgresTimestamp(value) {
  if (value === null) return null;
  const iso = normalizeTimestamp(value);
  if (iso === null) return null;
  // Return SQLite-compatible UTC text so the PG adapter matches SQLite output.
  return iso.slice(0, 19).replace("T", " ");
}

function registerPostgresTypeParsers() {
  // int8 / bigint
  types.setTypeParser(types.builtins.INT8, parsePostgresInteger);
  // numeric
  types.setTypeParser(types.builtins.NUMERIC, parsePostgresNumeric);
  // json / jsonb -> keep raw JSON text
  types.setTypeParser(types.builtins.JSON, parsePostgresJson);
  types.setTypeParser(types.builtins.JSONB, parsePostgresJson);
  // timestamps -> ISO-8601 strings
  types.setTypeParser(types.builtins.TIMESTAMP, parsePostgresTimestamp);
  types.setTypeParser(types.builtins.TIMESTAMPTZ, parsePostgresTimestamp);
}

// ---------- Error normalization ----------

const SQLSTATE_MAP = Object.freeze({
  "23505": "UNIQUE_VIOLATION",
  "23503": "FOREIGN_KEY_VIOLATION",
  "23514": "CHECK_VIOLATION",
  "23001": "RESTRICT_VIOLATION",
  "23502": "NOT_NULL_VIOLATION",
  "40001": "SERIALIZATION_FAILURE",
  "40P01": "DEADLOCK_DETECTED",
  "57014": "QUERY_CANCELED",
  "08006": "CONNECTION_FAILURE",
  "08003": "CONNECTION_DOES_NOT_EXIST",
  "28P01": "INVALID_PASSWORD",
  "3D000": "INVALID_CATALOG_NAME",
  "42P01": "UNDEFINED_TABLE",
  "42703": "UNDEFINED_COLUMN",
});

const RETRYABLE_SQLSTATES = new Set(["40001", "40P01", "08006", "57014"]);

function normalizeDatabaseError(error) {
  if (!error) {
    return { code: "UNKNOWN_ERROR", message: "Unknown database error.", retryable: false };
  }
  const driverCode = typeof error.code === "string" ? error.code : undefined;
  const sqlState = driverCode && /^[0-9A-Z]{5}$/.test(driverCode) ? driverCode : undefined;
  const semanticCode = sqlState ? (SQLSTATE_MAP[sqlState] || "DATABASE_ERROR") : "DATABASE_ERROR";
  const retryable = sqlState ? RETRYABLE_SQLSTATES.has(sqlState) : false;
  // Redact: never include connection strings or credentials.
  let message = "Database operation failed.";
  if (error.message && typeof error.message === "string") {
    // Keep a generic message; do not echo raw driver text that may contain secrets.
    message = `${semanticCode}: database operation failed.`;
  }
  return Object.freeze({
    code: semanticCode,
    sqlState,
    driverCode,
    retryable,
    message,
  });
}

module.exports = {
  // pure helpers
  isNullish,
  normalizeNull,
  normalizeIntegerId,
  normalizeBooleanFlag,
  normalizeMoney,
  normalizeMinorUnits,
  normalizeTimestamp,
  timestampMs,
  toTimestampMs: timestampMs,
  timestampToMs: timestampMs,
  toMs: timestampMs,
  asTimestampMs: timestampMs,
  parseTimestampMs: timestampMs,
  timestampToMilliseconds: timestampMs,
  toTimestampMilliseconds: timestampMs,
  normalizeTimestampMs: timestampMs,
  normalizeTimestampToMs: timestampMs,
  normalizeTimestampToMilliseconds: timestampMs,
  normalizeJsonValue,
  normalizeRow,
  // postgres parsers
  parsePostgresInteger,
  parsePostgresNumeric,
  parsePostgresJson,
  parsePostgresTimestamp,
  registerPostgresTypeParsers,
  // error normalization
  normalizeDatabaseError,
  SQLSTATE_MAP,
  RETRYABLE_SQLSTATES,
};
