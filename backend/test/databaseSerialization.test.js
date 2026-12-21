"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  normalizeIntegerId,
  normalizeBooleanFlag,
  normalizeMoney,
  normalizeMinorUnits,
  normalizeTimestamp,
  normalizeJsonValue,
  normalizeNull,
  normalizeRow,
  parsePostgresInteger,
  parsePostgresNumeric,
  parsePostgresJson,
  parsePostgresTimestamp,
  normalizeDatabaseError,
  registerPostgresTypeParsers,
} = require("../databaseSerialization");

test("normalizeIntegerId preserves safe integers and rejects unsafe", () => {
  assert.equal(normalizeIntegerId(42), 42);
  assert.equal(normalizeIntegerId("7"), 7);
  assert.equal(normalizeIntegerId(null), null);
  assert.throws(() => normalizeIntegerId(1.5), /safe integer/);
  assert.throws(() => normalizeIntegerId(Number.MAX_SAFE_INTEGER + 1), /safe integer/);
});

test("normalizeBooleanFlag handles 0/1 and booleans", () => {
  assert.equal(normalizeBooleanFlag(1), 1);
  assert.equal(normalizeBooleanFlag(0), 0);
  assert.equal(normalizeBooleanFlag(true), 1);
  assert.equal(normalizeBooleanFlag(false), 0);
  assert.equal(normalizeBooleanFlag(null), null);
  assert.throws(() => normalizeBooleanFlag(2), /0 or 1/);
});

test("normalizeMoney rounds to 2 decimals", () => {
  assert.equal(normalizeMoney(10.005), 10.01);
  assert.equal(normalizeMoney("3.14159"), 3.14);
  assert.equal(normalizeMoney(null), null);
  assert.throws(() => normalizeMoney(Infinity), /finite/);
});

test("normalizeMinorUnits validates safe integer range", () => {
  assert.equal(normalizeMinorUnits(100), 100);
  assert.equal(normalizeMinorUnits(null), null);
  assert.throws(() => normalizeMinorUnits(1.5), /safe integer/);
  assert.throws(() => normalizeMinorUnits(-1), /out of allowed range/);
});

test("normalizeTimestamp handles SQLite and ISO formats", () => {
  assert.equal(normalizeTimestamp("2026-01-02 03:04:05"), "2026-01-02T03:04:05.000Z");
  assert.equal(normalizeTimestamp("2026-01-02T03:04:05.000Z"), "2026-01-02T03:04:05.000Z");
  assert.equal(normalizeTimestamp(null), null);
  const d = new Date("2026-01-02T03:04:05Z");
  assert.equal(normalizeTimestamp(d), "2026-01-02T03:04:05.000Z");
  assert.throws(() => normalizeTimestamp("not-a-date"), /Invalid timestamp/);
});

test("normalizeJsonValue validates and preserves JSON", () => {
  assert.equal(normalizeJsonValue('{"a":1}'), '{"a":1}');
  assert.equal(normalizeJsonValue({ a: 1 }), '{"a":1}');
  assert.equal(normalizeJsonValue(null), null);
  assert.throws(() => normalizeJsonValue("{bad}"), /Expected property name/);
});

test("normalizeNull and normalizeRow", () => {
  assert.equal(normalizeNull(undefined), null);
  assert.deepEqual(normalizeRow({ a: 1, b: null }), { a: 1, b: null });
  assert.throws(() => normalizeRow([1, 2]), /Row must be an object/);
});

test("parsePostgresInteger handles null and numbers", () => {
  assert.equal(parsePostgresInteger(null), null);
  assert.equal(parsePostgresInteger("42"), 42);
  assert.throws(() => parsePostgresInteger("1.5"), /safe integer/);
});

test("parsePostgresNumeric handles null and finite numbers", () => {
  assert.equal(parsePostgresNumeric(null), null);
  assert.equal(parsePostgresNumeric("3.14"), 3.14);
  assert.throws(() => parsePostgresNumeric("NaN"), /not finite/);
});

test("parsePostgresJson returns parsed value", () => {
  assert.equal(parsePostgresJson(null), null);
  assert.deepEqual(parsePostgresJson('{"a":1}'), { a: 1 });
  assert.deepEqual(parsePostgresJson({ a: 1 }), { a: 1 });
});

test("parsePostgresTimestamp normalizes", () => {
  assert.equal(parsePostgresTimestamp("2026-01-02 03:04:05"), "2026-01-02 03:04:05");
  assert.equal(parsePostgresTimestamp(null), null);
});

test("parsePostgresTimestamp returns SQLite-compatible UTC text for offsets and fractional seconds", () => {
  assert.equal(parsePostgresTimestamp("2026-01-02 03:04:05+00"), "2026-01-02 03:04:05");
  assert.equal(parsePostgresTimestamp("2026-01-02 08:34:05.789+05:30"), "2026-01-02 03:04:05");
  assert.equal(parsePostgresTimestamp("2026-01-02T03:04:05.123Z"), "2026-01-02 03:04:05");
  assert.equal(parsePostgresTimestamp("2026-01-02 03:04:05-06:00"), "2026-01-02 09:04:05");
});

test("parsePostgresJson preserves SQL NULL, JSON null and nested values", () => {
  assert.equal(parsePostgresJson(null), null);
  assert.equal(parsePostgresJson("null"), null);
  assert.equal(parsePostgresJson(""), null);
  assert.deepEqual(parsePostgresJson('{"a":[1,{"b":true}]}'), { a: [1, { b: true }] });
  assert.deepEqual(parsePostgresJson("[1,2,3]"), [1, 2, 3]);
});

test("normalizeDatabaseError maps SQLSTATE and redacts", () => {
  const err = { code: "23505", message: "duplicate key value violates unique constraint" };
  const norm = normalizeDatabaseError(err);
  assert.equal(norm.code, "UNIQUE_VIOLATION");
  assert.equal(norm.sqlState, "23505");
  assert.equal(norm.retryable, false);
  assert.equal(norm.message.includes("duplicate"), false);

  const retryErr = { code: "40001", message: "serialization failure" };
  assert.equal(normalizeDatabaseError(retryErr).retryable, true);

  const unknown = normalizeDatabaseError({ code: "ECONNREFUSED", message: "conn refused" });
  assert.equal(unknown.code, "DATABASE_ERROR");
  assert.equal(unknown.sqlState, undefined);
  assert.equal(unknown.driverCode, "ECONNREFUSED");

  const nullErr = normalizeDatabaseError(null);
  assert.equal(nullErr.code, "UNKNOWN_ERROR");
});

test("registerPostgresTypeParsers does not throw", () => {
  assert.doesNotThrow(() => registerPostgresTypeParsers());
});
