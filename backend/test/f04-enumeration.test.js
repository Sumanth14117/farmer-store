const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "fs-f04-"));
process.env.NODE_ENV = "test";
process.env.OAUTH_FLOW_ENCRYPTION_KEY = "78".repeat(32);
process.env.JWT_SECRET = "f04-test-secret-not-a-real-credential-123456";
process.env.DB_FILE = path.join(temp, "test.sqlite");
process.env.ENV_FILE = path.join(temp, "missing-env");
process.env.M3_TEST_SECURITY_BYPASS = "true";
process.env.EMAIL_OUTBOX_ENCRYPTION_KEY = "7b".repeat(32);
const db = require("../db");
const { createApp } = require("../index");
const {
  DEFAULT_ENUMERATION_DELAY_MS,
  MAX_ENUMERATION_DELAY_MS,
  boundedEnumerationDelayMs,
  waitForEnumerationMitigation,
} = require("../enumerationTiming");
const { get, all, run } = require("../sqlite");
function jar() {
  return {
    values: {},
    header() { return Object.entries(this.values).map(([k, v]) => `${k}=${v}`).join("; "); },
    capture(h) {
      for (const m of h.matchAll(/(?:^|,\s*)([^=;,\s]+)=([^;]*)/g)) if (m[1].startsWith("fs_")) this.values[m[1]] = m[2];
    },
  };
}
async function makeServer({ enumerationTimer } = {}) {
  await db.ready;
  const server = createApp({ database: db, secret: process.env.JWT_SECRET, allowedOrigins: ["http://localhost:5173"], enumerationTimer }).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  return { server, base: `http://127.0.0.1:${server.address().port}/api` };
}
async function request(base, p, { method = "GET", body, token, cookies, headers = {} } = {}) {
  const h = { ...headers };
  if (body !== undefined) h["Content-Type"] = "application/json";
  if (token) h.Authorization = `Bearer ${token}`;
  if (cookies?.header()) h.Cookie = cookies.header();
  if (cookies?.values?.fs_csrf) h["X-CSRF-Token"] = decodeURIComponent(cookies.values.fs_csrf);
  const response = await fetch(base + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const set = response.headers.get("set-cookie");
  if (set && cookies) cookies.capture(set);
  let data = {};
  try { data = await response.json(); } catch {}
  return { response, data, set };
}
test("F-04 signup duplicate is normalized and creates no account or session", async (t) => {
  const mitigationCalls = [];
  const { server, base } = await makeServer({ enumerationTimer: (callback, delayMs) => { mitigationCalls.push(delayMs); queueMicrotask(callback); return 1; } });
  t.after(() => new Promise((r) => server.close(r)));
  const beforeUsers = (await get(db, "SELECT COUNT(*) AS c FROM users")).c;
  const beforeEvents = (await get(db, "SELECT COUNT(*) AS c FROM security_events")).c;
  const cookies = jar();
  const signup = await request(base, "/auth/signup", { method: "POST", body: { name: "F04 User", email: "f04@example.test", password: "password-1234567890" }, cookies });
  assert.equal(signup.response.status, 201);
  assert.ok(signup.data.accessToken);
  const afterSignupUsers = (await get(db, "SELECT COUNT(*) AS c FROM users")).c;
  assert.equal(afterSignupUsers, beforeUsers + 1);
  const duplicate = await request(base, "/auth/signup", { method: "POST", body: { name: "Other", email: "F04@EXAMPLE.TEST", password: "password-1234567890" }, cookies: jar() });
  assert.equal(duplicate.response.status, 400);
  assert.equal(duplicate.data.error, "Unable to create account");
  assert.equal(duplicate.data.accessToken, undefined);
  assert.equal(duplicate.data.user, undefined);
  assert.equal(duplicate.set, null);
  assert.equal((await get(db, "SELECT COUNT(*) AS c FROM users")).c, afterSignupUsers);
  assert.equal((await get(db, "SELECT COUNT(*) AS c FROM security_events")).c, beforeEvents + 1);
  assert.deepEqual(mitigationCalls, [DEFAULT_ENUMERATION_DELAY_MS]);
});
test("F-04 email-change duplicate is normalized and changes no ownership or side effects", async (t) => {
  const mitigationCalls = [];
  const { server, base } = await makeServer({ enumerationTimer: (callback, delayMs) => { mitigationCalls.push(delayMs); queueMicrotask(callback); return 1; } });
  t.after(() => new Promise((r) => server.close(r)));
  const ownerCookies = jar();
  const owner = await request(base, "/auth/signup", { method: "POST", body: { name: "Owner", email: "owner@example.test", password: "password-1234567890" }, cookies: ownerCookies });
  assert.equal(owner.response.status, 201);
  const otherCookies = jar();
  const other = await request(base, "/auth/signup", { method: "POST", body: { name: "Other", email: "other@example.test", password: "password-1234567890" }, cookies: otherCookies });
  assert.equal(other.response.status, 201);
  const ownerRow = await get(db, "SELECT id FROM users WHERE email='owner@example.test'");
  await run(db, "UPDATE users SET email_verified=1, email_verified_at=CURRENT_TIMESTAMP WHERE id=?", [ownerRow.id]);
  const beforePending = (await get(db, "SELECT pending_email FROM users WHERE id=?", [ownerRow.id])).pending_email;
  const beforeEvents = (await get(db, "SELECT COUNT(*) AS c FROM security_events WHERE user_id=?", [ownerRow.id])).c;
  const beforeOutbox = (await get(db, "SELECT COUNT(*) AS c FROM email_outbox")).c;
  const duplicate = await request(base, "/auth/email-change", {
    method: "POST",
    body: { newEmail: "other@example.test", currentPassword: "password-1234567890" },
    token: owner.data.accessToken,
    cookies: ownerCookies,
    headers: { "X-CSRF-Token": decodeURIComponent(ownerCookies.values.fs_csrf) },
  });
  assert.equal(duplicate.response.status, 200);
  assert.equal(duplicate.data.ok, true);
  assert.deepEqual(mitigationCalls, [DEFAULT_ENUMERATION_DELAY_MS]);
  assert.equal((await get(db, "SELECT pending_email FROM users WHERE id=?", [ownerRow.id])).pending_email, beforePending);
  assert.equal((await get(db, "SELECT email FROM users WHERE id=?", [ownerRow.id])).email, "owner@example.test");
  assert.equal((await get(db, "SELECT COUNT(*) AS c FROM security_events WHERE user_id=?", [ownerRow.id])).c, beforeEvents);
  assert.equal((await get(db, "SELECT COUNT(*) AS c FROM email_outbox")).c, beforeOutbox);
  await run(db, "UPDATE users SET pending_email='pending-target@example.test' WHERE email='other@example.test'");
  const pendingDuplicate = await request(base, "/auth/email-change", {
    method: "POST",
    body: { newEmail: "pending-target@example.test", currentPassword: "password-1234567890" },
    token: owner.data.accessToken,
    cookies: ownerCookies,
  });
  assert.equal(pendingDuplicate.response.status, 200);
  assert.equal(pendingDuplicate.data.ok, true);
  assert.deepEqual(mitigationCalls, [DEFAULT_ENUMERATION_DELAY_MS, DEFAULT_ENUMERATION_DELAY_MS]);
  const ok = await request(base, "/auth/email-change", {
    method: "POST",
    body: { newEmail: "fresh@example.test", currentPassword: "password-1234567890" },
    token: owner.data.accessToken,
    cookies: ownerCookies,
    headers: { "X-CSRF-Token": decodeURIComponent(ownerCookies.values.fs_csrf) },
  });
  assert.equal(ok.response.status, 200);
  assert.equal(ok.data.ok, true);
  assert.equal((await get(db, "SELECT pending_email FROM users WHERE id=?", [ownerRow.id])).pending_email, "fresh@example.test");
  const events = await all(db, "SELECT event_type, metadata_json FROM security_events WHERE user_id=?", [ownerRow.id]);
  assert.ok(events.some((e) => e.event_type === "email_change_requested"));
  const metadataText = JSON.stringify(events);
  assert.doesNotMatch(metadataText, /fresh@example\.test|other@example\.test|password/i);
});
test("F-04 email-change requires CSRF", async (t) => {
  const { server, base } = await makeServer();
  t.after(() => new Promise((r) => server.close(r)));
  const cookies = jar();
  const signup = await request(base, "/auth/signup", { method: "POST", body: { name: "CSRF User", email: "csrf@example.test", password: "password-1234567890" }, cookies });
  assert.equal(signup.response.status, 201);
  const row = await get(db, "SELECT id FROM users WHERE email='csrf@example.test'");
  await run(db, "UPDATE users SET email_verified=1, email_verified_at=CURRENT_TIMESTAMP WHERE id=?", [row.id]);
  delete cookies.values.fs_csrf;
  const res = await request(base, "/auth/email-change", { method: "POST", body: { newEmail: "new@example.test", currentPassword: "password-1234567890" }, token: signup.data.accessToken, cookies });
  assert.equal(res.response.status, 403);
});
test("F-04 concurrent duplicate signup requests cannot create duplicates", async (t) => {
  const mitigationCalls = [];
  const { server, base } = await makeServer({ enumerationTimer: (callback, delayMs) => { mitigationCalls.push(delayMs); queueMicrotask(callback); return 1; } });
  t.after(() => new Promise((r) => server.close(r)));
  const email = "concurrent@example.test";
  await request(base, "/auth/signup", { method: "POST", body: { name: "First", email, password: "password-1234567890" } });
  const before = (await get(db, "SELECT COUNT(*) AS c FROM users WHERE email=? COLLATE NOCASE", [email])).c;
  const results = await Promise.all(Array.from({ length: 5 }, () => request(base, "/auth/signup", { method: "POST", body: { name: "Dup", email: email.toUpperCase(), password: "password-1234567890" } })));
  assert.ok(results.every((r) => r.response.status === 400));
  assert.ok(results.every((r) => r.data.error === "Unable to create account"));
  assert.equal(mitigationCalls.length, results.length);
  assert.ok(mitigationCalls.every((delayMs) => delayMs === DEFAULT_ENUMERATION_DELAY_MS));
  const after = (await get(db, "SELECT COUNT(*) AS c FROM users WHERE email=? COLLATE NOCASE", [email])).c;
  assert.equal(after, before);
});

test("F-04 concurrent signup creation races mitigate every uniqueness loser", async (t) => {
  const mitigationCalls = [];
  const { server, base } = await makeServer({ enumerationTimer: (callback, delayMs) => { mitigationCalls.push(delayMs); queueMicrotask(callback); return 1; } });
  t.after(() => new Promise((r) => server.close(r)));
  const email = "first-write-race@example.test";
  const results = await Promise.all(Array.from({ length: 5 }, (_, index) => request(base, "/auth/signup", {
    method: "POST",
    body: { name: `Race ${index}`, email, password: "password-1234567890" },
  })));
  assert.equal(results.filter((r) => r.response.status === 201).length, 1);
  const duplicates = results.filter((r) => r.response.status === 400);
  assert.ok(duplicates.every((r) => r.data.error === "Unable to create account"));
  assert.equal(mitigationCalls.length, duplicates.length);
  assert.ok(mitigationCalls.every((delayMs) => delayMs === DEFAULT_ENUMERATION_DELAY_MS));
  assert.equal((await get(db, "SELECT COUNT(*) AS c FROM users WHERE email=? COLLATE NOCASE", [email])).c, 1);
});

test("F-04 enumeration delay uses a safe bounded default", () => {
  assert.equal(boundedEnumerationDelayMs(), DEFAULT_ENUMERATION_DELAY_MS);
  assert.equal(boundedEnumerationDelayMs(0), 0);
  assert.equal(boundedEnumerationDelayMs(DEFAULT_ENUMERATION_DELAY_MS), DEFAULT_ENUMERATION_DELAY_MS);
  assert.equal(boundedEnumerationDelayMs(MAX_ENUMERATION_DELAY_MS), MAX_ENUMERATION_DELAY_MS);
  assert.equal(boundedEnumerationDelayMs(MAX_ENUMERATION_DELAY_MS + 1), MAX_ENUMERATION_DELAY_MS);
  assert.equal(boundedEnumerationDelayMs(Number.MAX_SAFE_INTEGER), MAX_ENUMERATION_DELAY_MS);
  assert.equal(boundedEnumerationDelayMs(Number.POSITIVE_INFINITY), DEFAULT_ENUMERATION_DELAY_MS);
  assert.equal(boundedEnumerationDelayMs(Number.NaN), DEFAULT_ENUMERATION_DELAY_MS);
});

test("F-04 timer receives a capped duration", async () => {
  const scheduled = [];
  await waitForEnumerationMitigation(MAX_ENUMERATION_DELAY_MS + 1000000, (callback, delayMs) => {
    scheduled.push(delayMs);
    queueMicrotask(callback);
    return 1;
  });
  await waitForEnumerationMitigation(Number.POSITIVE_INFINITY, (callback, delayMs) => {
    scheduled.push(delayMs);
    queueMicrotask(callback);
    return 2;
  });
  assert.deepEqual(scheduled, [MAX_ENUMERATION_DELAY_MS, DEFAULT_ENUMERATION_DELAY_MS]);
});
