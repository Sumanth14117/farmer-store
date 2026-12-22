"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "fs-auth-ts-"));
process.env.NODE_ENV = "test";
process.env.DEPLOYMENT_ENV = "test";
process.env.M3_TEST_SECURITY_BYPASS = "false";
process.env.MFA_ENCRYPTION_KEY = "56".repeat(32);
process.env.OAUTH_FLOW_ENCRYPTION_KEY = "78".repeat(32);
process.env.JWT_SECRET = "auth-session-timestamp-test-secret-never-use-in-production";
process.env.DB_FILE = path.join(root, "auth-ts.sqlite");
process.env.ENV_FILE = path.join(root, "absent.env");

const database = require("../db");
const { get, run } = require("../sqlite");
const AS = require("../authSessions");

let db;

function pgText(value) {
  if (!value) return value;
  return String(value).slice(0, 19).replace("T", " ");
}

async function createUser() {
  const email = `ts-user-${Date.now()}-${Math.random().toString(16).slice(2)}@example.test`;
  const insert = await run(db, "INSERT INTO users(name,email,password,password_hash,role,status,email_verified) VALUES('TS User',?,?,?,'customer','active',1)", [email, email, email]);
  return { id: insert.lastID, email, role: "customer", status: "active" };
}

async function createSession() {
  const user = await createUser();
  const req = { ip: "127.0.0.1", get: (n) => (n === "user-agent" ? "TS Agent" : undefined) };
  const session = await AS.createSessionInTransaction(db, user, req, process.env.JWT_SECRET);
  return { user, session, refresh: session.refresh, csrf: session.csrf };
}

async function sessionIdForRefresh(refresh) {
  const row = await get(db, "SELECT s.id FROM sessions s JOIN session_refresh_tokens r ON r.session_id=s.id WHERE r.token_hash=?", [AS.hash(refresh)]);
  return row.id;
}

async function toPostgresTimestamps(sessionId) {
  const s = await get(db, "SELECT expires_at, idle_expires_at, absolute_expires_at FROM sessions WHERE id=?", [sessionId]);
  await run(db, "UPDATE sessions SET expires_at=?, idle_expires_at=?, absolute_expires_at=? WHERE id=?", [
    pgText(s.expires_at), pgText(s.idle_expires_at), pgText(s.absolute_expires_at), sessionId,
  ]);
  const r = await get(db, "SELECT expires_at FROM session_refresh_tokens WHERE session_id=?", [sessionId]);
  await run(db, "UPDATE session_refresh_tokens SET expires_at=? WHERE session_id=?", [pgText(r.expires_at), sessionId]);
}

function makeReq(refresh, csrf, origin) {
  return {
    cookies: { fs_refresh: refresh, fs_csrf: csrf },
    get(name) {
      if (name === "origin") return origin;
      if (name === "x-csrf-token") return csrf;
      if (name === "user-agent") return "TS Agent";
      return undefined;
    },
  };
}

function makeRes() {
  return { cookie() {}, clearCookie() {} };
}

test.before(async () => {
  db = database.createDatabase(path.join(root, "auth-ts.sqlite"));
  await db.ready;
});

test.after(async () => {
  if (db) await db.closeAsync().catch(() => {});
  await database.closeAsync().catch(() => {});
  fs.rmSync(root, { recursive: true, force: true });
});

test("ensureCsrfProof accepts valid PostgreSQL space-separated timestamps", async () => {
  const { refresh, csrf } = await createSession();
  await toPostgresTimestamps(await sessionIdForRefresh(refresh));
  const ok = await AS.ensureCsrfProof(makeReq(refresh, csrf), {}, db);
  assert.equal(ok, true);
});

test("ensureCsrf accepts valid PostgreSQL space-separated timestamps", async () => {
  const { refresh, csrf } = await createSession();
  await toPostgresTimestamps(await sessionIdForRefresh(refresh));
  const ok = await AS.ensureCsrf(makeReq(refresh, csrf), {}, db);
  assert.equal(ok, true);
});

test("genuinely expired PostgreSQL timestamps are rejected by ensureCsrfProof", async () => {
  const { refresh, csrf } = await createSession();
  const sessionId = await sessionIdForRefresh(refresh);
  const past = "2000-01-01 00:00:00";
  await run(db, "UPDATE sessions SET expires_at=?, idle_expires_at=?, absolute_expires_at=? WHERE id=?", [past, past, past, sessionId]);
  await run(db, "UPDATE session_refresh_tokens SET expires_at=? WHERE session_id=?", [past, sessionId]);
  const ok = await AS.ensureCsrfProof(makeReq(refresh, csrf), {}, db);
  assert.equal(ok, false);
});

test("refresh rotation succeeds with PostgreSQL-formatted absolute expiry", async () => {
  const { refresh, csrf } = await createSession();
  await toPostgresTimestamps(await sessionIdForRefresh(refresh));
  const result = await AS.rotate(db, makeReq(refresh, csrf), makeRes(), process.env.JWT_SECRET);
  assert.ok(result);
  assert.ok(result.accessToken);
  assert.equal(result.csrfToken, csrf);
});

test("existing SQLite timestamp behavior remains unchanged", async () => {
  const { refresh, csrf } = await createSession();
  const ok = await AS.ensureCsrfProof(makeReq(refresh, csrf), {}, db);
  assert.equal(ok, true);
});

test("timestampMs handles null, undefined, Date, SQLite, PostgreSQL", () => {
  assert.ok(Number.isNaN(AS.timestampMs(null)));
  assert.ok(Number.isNaN(AS.timestampMs(undefined)));
  const d = new Date("2026-01-02T03:04:05.000Z");
  assert.equal(AS.timestampMs(d), d.getTime());
  const msSqlite = AS.timestampMs("2026-01-02 03:04:05");
  const msPg = AS.timestampMs("2026-01-02 03:04:05");
  assert.equal(msSqlite, msPg);
  assert.ok(Number.isFinite(msSqlite));
  assert.ok(Number.isNaN(AS.timestampMs("not-a-date")));
});
