"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "fs-auth-refresh-race-"));
process.env.NODE_ENV = "test";
process.env.DEPLOYMENT_ENV = "test";
process.env.M3_TEST_SECURITY_BYPASS = "false";
process.env.ENABLE_PERSISTENT_RATE_LIMITS = "false";
process.env.JWT_SECRET = "auth-refresh-race-test-secret-never-use-in-production";
process.env.MFA_ENCRYPTION_KEY = "56".repeat(32);
process.env.OAUTH_FLOW_ENCRYPTION_KEY = "78".repeat(32);
process.env.DB_FILE = path.join(root, "auth-refresh-race.sqlite");
process.env.ENV_FILE = path.join(root, "absent.env");
process.env.AUTH_RATE_LIMIT_MAX = "1000";

const database = require("../db");
const { createApp } = require("../index");
const { get, run } = require("../sqlite");

let db;
let server;
let base;

function createJar() {
  const cookies = new Map();
  return {
    get(name) { return cookies.get(name); },
    set(name, value) { cookies.set(name, value); },
    header() { return [...cookies.entries()].map(([name, value]) => `${name}=${value}`).join("; "); },
    apply(setCookies) {
      for (const line of setCookies) {
        const pair = String(line).split(";")[0].trim();
        const index = pair.indexOf("=");
        if (index <= 0) continue;
        const name = pair.slice(0, index), value = pair.slice(index + 1);
        if (!value) cookies.delete(name);
        else cookies.set(name, value);
      }
    },
  };
}

async function request(pathname, { method = "GET", body, cookies, csrf, capture = true, headers: extraHeaders = {} } = {}) {
  const headers = { ...extraHeaders };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (cookies?.header()) headers.Cookie = cookies.header();
  if (method !== "GET" && method !== "HEAD") {
    const proof = csrf === false ? null : (typeof csrf === "string" ? csrf : cookies?.get("fs_csrf"));
    if (proof) headers["X-CSRF-Token"] = proof;
  }
  const response = await fetch(`${base}${pathname}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const setCookies = typeof response.headers.getSetCookie === "function"
    ? response.headers.getSetCookie()
    : [response.headers.get("set-cookie")].filter(Boolean);
  if (capture && cookies) cookies.apply(setCookies);
  let data = {};
  try { data = await response.json(); } catch {}
  return { response, data, setCookies };
}

async function signup(email) {
  const cookies = createJar();
  const result = await request("/auth/signup", {
    method: "POST",
    cookies,
    body: { name: "Race User", email, password: "race-password-1234567890" },
  });
  assert.equal(result.response.status, 201);
  return { cookies, ...result };
}

test.before(async () => {
  db = database.createDatabase(path.join(root, "auth-refresh-race.sqlite"));
  await db.ready;
  const app = createApp({
    database: db,
    secret: process.env.JWT_SECRET,
    allowedOrigins: ["http://localhost:5173"],
    rateLimit: (_req, _res, next) => next(),
  });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}/api`;
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (db) await db.closeAsync().catch(() => {});
  await database.closeAsync().catch(() => {});
  fs.rmSync(root, { recursive: true, force: true });
});

test("GET /auth/csrf only returns a token for a live, unused refresh session", async () => {
  const active = await signup("csrf-active@example.test");
  const valid = await request("/auth/csrf", { cookies: active.cookies });
  assert.equal(valid.response.status, 200);
  assert.equal(valid.data.csrfToken, active.cookies.get("fs_csrf"));

  const stale = createJar();
  stale.set("fs_csrf", "stale-cookie-token");
  const staleOnly = await request("/auth/csrf", { cookies: stale });
  assert.equal(staleOnly.response.status, 200);
  assert.equal(staleOnly.data.csrfToken, null, "a csrf cookie without a valid refresh session is not returned");
  assert.equal(staleOnly.setCookies.length, 0, "invalid csrf reads do not write cookies");

  stale.set("fs_refresh", "invalid-refresh-token");
  assert.equal((await request("/auth/csrf", { cookies: stale })).data.csrfToken, null, "an invalid refresh token is rejected");

  const revoked = await signup("csrf-revoked@example.test");
  await run(db, "UPDATE sessions SET revoked_at=? WHERE user_id=?", [new Date().toISOString(), revoked.data.user.id]);
  assert.equal((await request("/auth/csrf", { cookies: revoked.cookies })).data.csrfToken, null, "a revoked session is rejected");

  const expired = await signup("csrf-expired@example.test");
  await run(db, "UPDATE sessions SET expires_at=? WHERE user_id=?", ["2000-01-01T00:00:00.000Z", expired.data.user.id]);
  assert.equal((await request("/auth/csrf", { cookies: expired.cookies })).data.csrfToken, null, "an expired session is rejected");

  const inactive = await signup("csrf-inactive@example.test");
  await run(db, "UPDATE users SET status='suspended' WHERE id=?", [inactive.data.user.id]);
  assert.equal((await request("/auth/csrf", { cookies: inactive.cookies })).data.csrfToken, null, "a suspended account is rejected");

  const consumed = await signup("csrf-consumed@example.test");
  const oldRefresh = consumed.cookies.get("fs_refresh");
  const csrf = consumed.cookies.get("fs_csrf");
  assert.equal((await request("/auth/refresh", { method: "POST", cookies: consumed.cookies, csrf })).response.status, 200);
  const oldJar = createJar();
  oldJar.set("fs_refresh", oldRefresh);
  oldJar.set("fs_csrf", csrf);
  const used = await request("/auth/csrf", { cookies: oldJar });
  assert.equal(used.data.csrfToken, null, "a consumed refresh token is not a live session");
});

test("normal refresh rotation succeeds and refresh-token reuse still revokes the session", async () => {
  const session = await signup("rotate-normal@example.test");
  const oldRefresh = session.cookies.get("fs_refresh");
  const oldCsrf = session.cookies.get("fs_csrf");

  const rotated = await request("/auth/refresh", { method: "POST", cookies: session.cookies, csrf: oldCsrf });
  assert.equal(rotated.response.status, 200);
  assert.ok(rotated.data.accessToken);
  assert.equal(rotated.data.csrfToken, oldCsrf, "rotation keeps the same CSRF token");
  assert.notEqual(session.cookies.get("fs_refresh"), oldRefresh, "rotation changes the refresh token");
  assert.equal(session.cookies.get("fs_csrf"), oldCsrf, "rotation writes a valid CSRF cookie");
  assert.equal((await request("/auth/me", { headers: { Authorization: `Bearer ${rotated.data.accessToken}` } })).response.status, 200);

  const replayJar = createJar();
  replayJar.set("fs_refresh", oldRefresh);
  replayJar.set("fs_csrf", oldCsrf);
  const replay = await request("/auth/refresh", { method: "POST", cookies: replayJar, csrf: oldCsrf, capture: false });
  assert.equal(replay.response.status, 401, "reuse of the old token is rejected");
  assert.equal(replay.setCookies.length, 0, "a stale replay response must not clear newer cookies");
  assert.equal((await request("/auth/me", { headers: { Authorization: `Bearer ${rotated.data.accessToken}` } })).response.status, 401, "reuse revokes the session");
});

test("stale 403 and stale 401 refresh failures do not overwrite cookies for a newer session", async () => {
  const stale = await signup("stale-403@example.test");
  const newer = await signup("newer-403@example.test");
  const newerRefresh = newer.cookies.get("fs_refresh");
  const newerCsrf = newer.cookies.get("fs_csrf");

  const badCsrf = await request("/auth/refresh", {
    method: "POST",
    cookies: stale.cookies,
    csrf: "forged-csrf",
    capture: false,
  });
  assert.equal(badCsrf.response.status, 403);
  assert.equal(badCsrf.setCookies.length, 0, "a 403 from an old refresh must not clear cookies");
  assert.equal(newer.cookies.get("fs_refresh"), newerRefresh);
  assert.equal(newer.cookies.get("fs_csrf"), newerCsrf);

  const newerRefreshResult = await request("/auth/refresh", {
    method: "POST",
    cookies: newer.cookies,
    csrf: newerCsrf,
  });
  assert.equal(newerRefreshResult.response.status, 200, "the newer session still rotates normally");

  const old = await signup("stale-401@example.test");
  const oldRefresh = old.cookies.get("fs_refresh");
  const oldCsrf = old.cookies.get("fs_csrf");
  assert.equal((await request("/auth/refresh", { method: "POST", cookies: old.cookies, csrf: oldCsrf })).response.status, 200);
  const oldJar = createJar();
  oldJar.set("fs_refresh", oldRefresh);
  oldJar.set("fs_csrf", oldCsrf);
  const staleReplay = await request("/auth/refresh", { method: "POST", cookies: oldJar, csrf: oldCsrf, capture: false });
  assert.equal(staleReplay.response.status, 401);
  assert.equal(staleReplay.setCookies.length, 0, "a stale 401 must not clear cookies");
  assert.equal((await request("/auth/csrf", { cookies: newer.cookies })).response.status, 200);
  assert.ok((await request("/auth/csrf", { cookies: newer.cookies })).data.csrfToken);
});

test("an expired refresh session cannot issue CSRF or refresh tokens", async () => {
  const expired = await signup("expired-refresh@example.test");
  const csrf = expired.cookies.get("fs_csrf");
  await run(db, "UPDATE sessions SET expires_at=?, idle_expires_at=?, absolute_expires_at=? WHERE user_id=?", [
    "2000-01-01T00:00:00.000Z", "2000-01-01T00:00:00.000Z", "2000-01-01T00:00:00.000Z", expired.data.user.id,
  ]);
  const csrfRead = await request("/auth/csrf", { cookies: expired.cookies });
  assert.equal(csrfRead.data.csrfToken, null, "expired sessions receive no CSRF token");
  const refresh = await request("/auth/refresh", { method: "POST", cookies: expired.cookies, csrf });
  assert.equal(refresh.response.status, 403, "an expired session cannot refresh");
  assert.equal(refresh.setCookies.length, 0, "a stale 403 does not clear cookies");
  assert.equal((await request("/auth/me", { headers: { Authorization: `Bearer ${expired.data.accessToken}` } })).response.status, 401);
});

test("concurrent refresh of one token rotates once and a losing reuse revokes the session", async () => {
  const session = await signup("concurrent-refresh@example.test");
  const csrf = session.cookies.get("fs_csrf");
  const firstJar = createJar();
  const secondJar = createJar();
  firstJar.set("fs_refresh", session.cookies.get("fs_refresh"));
  firstJar.set("fs_csrf", csrf);
  secondJar.set("fs_refresh", session.cookies.get("fs_refresh"));
  secondJar.set("fs_csrf", csrf);
  const [first, second] = await Promise.all([
    request("/auth/refresh", { method: "POST", cookies: firstJar, csrf, capture: false }),
    request("/auth/refresh", { method: "POST", cookies: secondJar, csrf, capture: false }),
  ]);
  const statuses = [first.response.status, second.response.status].sort();
  assert.deepEqual(statuses, [200, 401], "one rotation wins and the concurrent reuse is rejected");
  const winner = first.response.status === 200 ? first : second;
  const loser = first.response.status === 401 ? first : second;
  assert.ok(winner.data.accessToken);
  assert.equal(loser.setCookies.length, 0, "the losing stale response must not clear rotated cookies");
  assert.equal((await request("/auth/me", { headers: { Authorization: `Bearer ${winner.data.accessToken}` } })).response.status, 401, "reuse revokes the session");
});
