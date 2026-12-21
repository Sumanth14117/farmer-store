"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "m37-verify-email-generic-"));
process.env.NODE_ENV = "production";
process.env.DEPLOYMENT_ENV = "production";
process.env.M3_TEST_SECURITY_BYPASS = "false";
process.env.JWT_SECRET = "m37-verify-email-generic-test-secret-not-real-1234567890";
process.env.MFA_ENCRYPTION_KEY = "11".repeat(32);
process.env.OAUTH_FLOW_ENCRYPTION_KEY = "22".repeat(32);
process.env.AUTH_RATE_LIMIT_HMAC_SECRET = "33".repeat(32);
process.env.EMAIL_OUTBOX_ENCRYPTION_KEY = "44".repeat(32);
process.env.ORDER_ADDRESS_ENCRYPTION_ACTIVE_KEY_VERSION = "1";
process.env.ORDER_ADDRESS_ENCRYPTION_KEY_V1 = "55".repeat(32);
process.env.EMAIL_PROVIDER = "none";
process.env.CORS_ALLOWED_ORIGINS = "https://store.example.test";
process.env.FRONTEND_BASE_URL = "https://store.example.test";
process.env.UPLOAD_DIR = path.join(root, "uploads");
process.env.TRUST_PROXY = "1";
process.env.DB_FILE = path.join(root, "default.sqlite");
process.env.ENV_FILE = path.join(root, "absent.env");

const database = require("../db");
const { createApp } = require("../index");
const { get, run } = require("../sqlite");
const EV = require("../emailVerification");
const PS = require("../passwordService");

let db;
let server;
let base;

async function request(body) {
  const response = await fetch(base + "/api/auth/verify-email", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  let data = {};
  try { data = await response.json(); } catch {}
  return { response, data };
}

test.before(async () => {
  db = database.createDatabase(path.join(root, "app.sqlite"));
  await db.ready;
  const app = createApp({ database: db, secret: process.env.JWT_SECRET, allowedOrigins: ["http://localhost:5173"] });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (db) await db.closeAsync().catch(() => {});
  await database.closeAsync().catch(() => {});
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

async function createUser() {
  const email = `u-${Date.now()}-${Math.random().toString(36).slice(2)}@example.test`;
  const hashed = await PS.hashPassword("m37-verify-email-generic-password-is-long-enough");
  const insert = await run(db, "INSERT INTO users(name,email,password,password_hash,role,status,email_verified) VALUES('U',?,?,?,'customer','active',0)", [email, hashed, hashed]);
  return insert.lastID;
}

test("invalid, used, and expired verification tokens return one generic response", async () => {
  const userId = await createUser();

  // Invalid token.
  const invalid = await request({ token: "not-a-real-token", purpose: "signup" });
  assert.equal(invalid.response.status, 400);
  assert.deepEqual(invalid.data, { error: "Verification failed" });

  // Used token: issue, consume once, then reuse.
  const issuedUsed = await EV.issueVerificationToken(db, { userId, purpose: "signup", expiresInMs: 60 * 60 * 1000, inTransaction: false });
  const first = await request({ token: issuedUsed.token, purpose: "signup" });
  assert.equal(first.response.status, 200);
  const reused = await request({ token: issuedUsed.token, purpose: "signup" });
  assert.equal(reused.response.status, 400);
  assert.deepEqual(reused.data, { error: "Verification failed" });

  // Expired token.
  const issuedExpired = await EV.issueVerificationToken(db, { userId, purpose: "signup", expiresInMs: -60 * 1000, inTransaction: false });
  const expired = await request({ token: issuedExpired.token, purpose: "signup" });
  assert.equal(expired.response.status, 400);
  assert.deepEqual(expired.data, { error: "Verification failed" });
});

test("concurrent use of one token yields one success and one generic failure", async () => {
  const userId = await createUser();
  const issued = await EV.issueVerificationToken(db, { userId, purpose: "signup", expiresInMs: 60 * 60 * 1000, inTransaction: false });
  const [a, b] = await Promise.all([
    request({ token: issued.token, purpose: "signup" }),
    request({ token: issued.token, purpose: "signup" }),
  ]);
  const statuses = [a.response.status, b.response.status].sort();
  assert.deepEqual(statuses, [200, 400]);
  const failure = a.response.status === 400 ? a : b;
  assert.deepEqual(failure.data, { error: "Verification failed" });
});