"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "d1-health-"));
Object.assign(process.env, {
  NODE_ENV: "test",
  DEPLOYMENT_ENV: "test",
  M3_TEST_SECURITY_BYPASS: "false",
  JWT_SECRET: "d1-health-test-secret-not-real-1234567890",
  MFA_ENCRYPTION_KEY: "ab".repeat(32),
  OAUTH_FLOW_ENCRYPTION_KEY: "cd".repeat(32),
  AUTH_RATE_LIMIT_HMAC_SECRET: "ef".repeat(32),
  DB_FILE: path.join(root, "health.sqlite"),
  ENV_FILE: path.join(root, "absent.env"),
});

const database = require("../db");
const { createApp } = require("../index");

test("d1-health: /healthz returns liveness without secrets", async (t) => {
  const db = database.createDatabase(process.env.DB_FILE);
  await db.ready;
  t.after(async () => { await db.closeAsync().catch(() => {}); });
  const app = createApp({ database: db, secret: process.env.JWT_SECRET, allowedOrigins: ["http://localhost:5173"] });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;
  const res = await fetch(`http://127.0.0.1:${port}/healthz`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.status, "live");
  const text = JSON.stringify(body);
  assert.equal(text.includes(process.env.JWT_SECRET), false);
});

test("d1-health: /health returns 200 when DB is reachable", async (t) => {
  const db = database.createDatabase(process.env.DB_FILE);
  await db.ready;
  t.after(async () => { await db.closeAsync().catch(() => {}); });
  const app = createApp({ database: db, secret: process.env.JWT_SECRET, allowedOrigins: ["http://localhost:5173"] });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;
  const res = await fetch(`http://127.0.0.1:${port}/health`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
});

test.after(async () => {
  await database.closeAsync().catch(() => {});
  fs.rmSync(root, { recursive: true, force: true });
});