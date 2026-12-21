"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-4c-api-"));
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "4c-api-test-secret-never-use-in-production-123";
process.env.DB_FILE = path.join(root, "api.sqlite");
process.env.UPLOAD_DIR = path.join(root, "uploads");
process.env.ENV_FILE = path.join(root, "absent.env");
const db = require("../db");
const { createApp } = require("../index");
const { run } = require("../sqlite");

let server; let base;
async function request(pathname, { token, method = "GET", body } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(`${base}${pathname}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { response, data: await response.json().catch(() => null) };
}
async function signup(name, email, password) {
  const r = await request("/auth/signup", { method: "POST", body: { name, email, password } });
  assert.equal(r.response.status, 201);
  return r.data;
}
async function login(email, password) {
  const r = await request("/auth/login", { method: "POST", body: { email, password } });
  assert.equal(r.response.status, 200);
  return r.data;
}

test("4C farmer application /me API parity (sqlite)", async (t) => {
  await db.ready;
  const app = createApp({ database: db, secret: process.env.JWT_SECRET, allowedOrigins: ["http://localhost:5173"] });
  server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}/api`;
  t.after(async () => { await new Promise(resolve => server.close(resolve)); await db.closeAsync().catch(() => {}); fs.rmSync(root, { recursive: true, force: true }); });

  // unauthenticated
  const unauth = await request("/farmer-applications/me");
  assert.equal(unauth.response.status, 401);

  const customer = await signup("Cust", "c4c@example.test", "test-password-123");
  const custLogin = await login("c4c@example.test", "test-password-123");

  // empty result -> application null
  const empty = await request("/farmer-applications/me", { token: custLogin.accessToken });
  assert.equal(empty.response.status, 200);
  assert.equal(empty.data.application, null);

  // insufficient role: delivery partner (role check requires customer/farmer) -> 403
  const delivery = await signup("Del", "d4c@example.test", "test-password-123");
  await run(db, "UPDATE users SET role='delivery_partner' WHERE id=?", [delivery.user.id]);
  const delLogin = await login("d4c@example.test", "test-password-123");
  const forbidden = await request("/farmer-applications/me", { token: delLogin.accessToken });
  assert.ok(forbidden.response.status === 403 || forbidden.response.status === 401);
});
