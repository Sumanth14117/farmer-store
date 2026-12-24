"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const jwt = require("jsonwebtoken");
const { createAuthMiddleware, timestampMs } = require("../middleware");
const { parsePostgresTimestamp } = require("../databaseSerialization");

const secret = "timestamp-regression-test-secret-not-for-production";
const token = jwt.sign({ sub: "1", sid: "test-session" }, secret, {
  algorithm: "HS256", issuer: "farmer-store", audience: "farmer-store-api",
});

async function authenticateWithTimes(idle, absolute) {
  let revoked = false, accepted = false, status;
  const db = {
    client: "postgres",
    async get() {
      return { id: 1, role: "customer", status: "active", session_id: "test-session",
        idle_expires_at: idle, absolute_expires_at: absolute };
    },
    async run() { revoked = true; return { changes: 1 }; },
  };
  const req = { get: () => `Bearer ${token}` };
  const res = { status(code) { status = code; return this; }, json() { return this; } };
  await createAuthMiddleware(db, secret)(req, res, () => { accepted = true; });
  return { accepted, revoked, status };
}

test("PostgreSQL UTC text for a future session is accepted without revocation", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2030-06-10T12:00:00Z") });
  const idle = parsePostgresTimestamp("2030-06-10T12:30:00Z");
  const absolute = parsePostgresTimestamp("2030-06-17T12:00:00Z");
  assert.deepEqual(await authenticateWithTimes(idle, absolute), { accepted: true, revoked: false, status: undefined });
});

test("expired PostgreSQL and ISO session deadlines still revoke access", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2030-06-10T12:00:00Z") });
  for (const idle of ["2030-06-10 11:59:59", "2030-06-10T11:59:59.000Z"]) {
    assert.deepEqual(await authenticateWithTimes(idle, null), { accepted: false, revoked: true, status: 401 });
  }
});

test("invalid deadlines deny access without revoking; expired deadlines revoke", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2030-06-10T12:00:00Z") });
  assert.deepEqual(await authenticateWithTimes("2030-06-10 12:30:00", "invalid"),
    { accepted: false, revoked: false, status: 401 });
  assert.deepEqual(await authenticateWithTimes("2030-06-10 12:30:00", "2030-06-10 12:00:00"),
    { accepted: false, revoked: true, status: 401 });
  assert.deepEqual(await authenticateWithTimes("2030-06-10 11:59:59", "2030-02-30 12:00:00"),
    { accepted: false, revoked: false, status: 401 });
});

test("strict session timestamps reject invalid calendar and offset components", () => {
  for (const value of [
    "2030-02-30 12:00:00", "2029-02-29T12:00:00Z", "1900-02-29T12:00:00Z",
    "0000-01-01T00:00:00Z", "2030-00-01 00:00:00", "2030-13-01 00:00:00",
    "2030-04-31 00:00:00", "2030-01-00 00:00:00", "2030-01-01T24:00:00Z",
    "2030-01-01T12:60:00Z", "2030-01-01T12:00:60Z",
    "2030-01-01T12:00:00+24:00", "2030-01-01T12:00:00-12:60",
    "2030-01-01T12:00:00+99:00", "invalid", "", null, undefined,
  ]) assert.ok(Number.isNaN(timestampMs(value)), String(value));
});

test("valid leap days and UTC and offset timestamps resolve to the same instant", () => {
  const expected = Date.UTC(2000, 1, 29, 12, 30, 15, 123);
  for (const value of [
    "2000-02-29 12:30:15.123", "2000-02-29T12:30:15.123Z",
    "2000-02-29T18:00:15.123+05:30", "2000-02-29T08:30:15.123-04:00",
    "2000-02-29 14:30:15.123+02",
  ]) assert.equal(timestampMs(value), expected, value);
  assert.equal(timestampMs("2024-02-29T00:00:00Z"), Date.UTC(2024, 1, 29));
});

test("optional deadlines and exact expiry boundary retain their behavior", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2030-06-10T12:00:00Z") });
  assert.deepEqual(await authenticateWithTimes(null, undefined),
    { accepted: true, revoked: false, status: undefined });
  assert.deepEqual(await authenticateWithTimes("2030-06-10T12:00:00.001Z", null),
    { accepted: true, revoked: false, status: undefined });
  assert.deepEqual(await authenticateWithTimes("2030-06-10T12:00:00.000Z", null),
    { accepted: false, revoked: true, status: 401 });
});
