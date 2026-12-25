"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "m37-account-hardening-"));
process.env.NODE_ENV = "production";
process.env.DEPLOYMENT_ENV = "production";
process.env.M3_TEST_SECURITY_BYPASS = "false";
process.env.JWT_SECRET = "m37-production-signup-test-secret-not-real-1234567890";
process.env.MFA_ENCRYPTION_KEY = "11".repeat(32);
process.env.OAUTH_FLOW_ENCRYPTION_KEY = "22".repeat(32);
process.env.AUTH_RATE_LIMIT_HMAC_SECRET = "33".repeat(32);
process.env.EMAIL_OUTBOX_ENCRYPTION_KEY = "44".repeat(32);
process.env.ORDER_ADDRESS_ENCRYPTION_ACTIVE_KEY_VERSION = "1";
process.env.ORDER_ADDRESS_ENCRYPTION_KEY_V1 = "55".repeat(32);
process.env.EMAIL_PROVIDER = "resend";
process.env.RESEND_API_KEY = "m37-test-resend-key-not-real";
process.env.EMAIL_FROM = "Farmer Store <no-reply@example.test>";
process.env.CORS_ALLOWED_ORIGINS = "https://store.example.test";
process.env.FRONTEND_BASE_URL = "https://store.example.test";
process.env.DB_FILE = path.join(root, "default.sqlite");
process.env.UPLOAD_DIR = path.join(root, "uploads");
process.env.TRUST_PROXY = "1";
process.env.ENV_FILE = path.join(root, "absent.env");
delete process.env.MAX_CONCURRENT_SESSIONS;

const database = require("../db");
const { createApp } = require("../index");
const { get, all, run } = require("../sqlite");
const EO = require("../emailOutbox");
const PR = require("../passwordRecovery");
const PS = require("../passwordService");
const ipPrivacy = require("../ipPrivacy");

const PASSWORD = "m37-password-is-long-enough-12345";
let db;
let server;
let base;
let hashedPassword;

function jar() {
  return {
    values: {},
    capture(response) {
      const cookies = typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : [];
      for (const cookie of cookies) {
        const pair = cookie.split(";", 1)[0];
        const index = pair.indexOf("=");
        if (index > 0) this.values[pair.slice(0, index)] = pair.slice(index + 1);
      }
    },
    header() { return Object.entries(this.values).map(([k, v]) => `${k}=${v}`).join("; "); },
  };
}

async function request(pathname, { method = "GET", body, cookies, token, csrf = false } = {}) {
  const headers = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (token) headers.Authorization = `Bearer ${token}`;
  if (cookies?.header()) headers.Cookie = cookies.header();
  if (csrf && cookies?.values?.fs_csrf) headers["X-CSRF-Token"] = decodeURIComponent(cookies.values.fs_csrf);
  const response = await fetch(base + pathname, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (cookies) cookies.capture(response);
  let data = {};
  try { data = await response.json(); } catch {}
  return { response, data };
}

async function createUser(email, verified = 1) {
  const hashed = await PS.hashPassword(PASSWORD);
  const insert = await run(
    db,
    "INSERT INTO users(name,email,password,password_hash,role,status,email_verified) VALUES('M37 User',?,?,?,'customer','active',?)",
    [email, hashed, hashed, verified]
  );
  return insert.lastID;
}

async function login(email) {
  const cookies = jar();
  const result = await request("/api/auth/login", { method: "POST", body: { email, password: PASSWORD }, cookies });
  assert.equal(result.response.status, 200, JSON.stringify(result.data));
  return { token: result.data.accessToken, cookies, userId: result.data.user.id };
}

test.before(async () => {
  db = database.createDatabase(path.join(root, "app.sqlite"));
  await db.ready;
  const app = createApp({
    database: db,
    secret: process.env.JWT_SECRET,
    allowedOrigins: ["http://localhost:5173"],
    // Keep admission deterministic; CSRF, authentication and the atomic write path
    // remain fully exercised.
    emailChangeAdmit: async () => ({ allowed: true }),
  });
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

test("production signup returns one generic no-session response for new and duplicate addresses", async () => {
  const email = "new-prod-signup@example.test";
  const beforeOutbox = (await get(db, "SELECT COUNT(*) AS n FROM email_outbox")).n;
  const firstCookies = jar();
  const first = await request("/api/auth/signup", {
    method: "POST",
    body: { name: "Production New", email, password: PASSWORD },
    cookies: firstCookies,
  });
  assert.equal(first.response.status, 200);
  assert.equal(first.data.ok, true);
  assert.equal(first.data.otpRequired, true);
  assert.equal(first.data.email, email);
  assert.equal(first.data.expiresInSeconds, 600);
  assert.equal(first.data.resendAfterSeconds, 60);
  assert.equal(first.data.accessToken, undefined);
  assert.equal(first.data.user, undefined);
  assert.equal(first.response.headers.get("set-cookie"), null);
  assert.equal(firstCookies.header(), "");
  const created = await get(db, "SELECT id,email_verified FROM users WHERE email=?", [email]);
  assert.ok(created);
  assert.equal(created.email_verified, 0);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM registration_otp_challenges WHERE user_id=? AND used_at IS NULL", [created.id])).n, 1);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM email_verification_tokens WHERE user_id=?", [created.id])).n, 0);
  const afterOutbox = (await get(db, "SELECT COUNT(*) AS n FROM email_outbox")).n;
  assert.equal(afterOutbox, beforeOutbox + 1);

  const duplicate = await request("/api/auth/signup", {
    method: "POST",
    body: { name: "Production Duplicate", email: email.toUpperCase(), password: PASSWORD },
    cookies: jar(),
  });
  assert.equal(duplicate.response.status, 200);
  assert.deepEqual(duplicate.data, first.data);
  assert.equal(duplicate.response.headers.get("set-cookie"), null);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM users WHERE email=? COLLATE NOCASE", [email])).n, 1);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM email_outbox")).n, afterOutbox);
});

test("production signup and OTP resend fail closed when email delivery is unavailable", async () => {
  const email = "no-email-provider@example.test";
  const previous = process.env.EMAIL_PROVIDER;
  process.env.EMAIL_PROVIDER = "none";
  try {
    const beforeUsers = (await get(db, "SELECT COUNT(*) AS n FROM users")).n;
    const beforeOutbox = (await get(db, "SELECT COUNT(*) AS n FROM email_outbox")).n;
    const cookies = jar();
    const signup = await request("/api/auth/signup", {
      method: "POST",
      body: { name: "No Provider", email, password: PASSWORD },
      cookies,
    });
    assert.equal(signup.response.status, 503);
    assert.deepEqual(signup.data, { error: "Email verification is temporarily unavailable. No account was created; try again later." });
    assert.equal(signup.response.headers.get("set-cookie"), null);
    assert.equal(cookies.header(), "");
    assert.equal((await get(db, "SELECT COUNT(*) AS n FROM users WHERE email=?", [email])).n, 0);
    assert.equal((await get(db, "SELECT COUNT(*) AS n FROM users")).n, beforeUsers);
    assert.equal((await get(db, "SELECT COUNT(*) AS n FROM email_outbox")).n, beforeOutbox);

    const resend = await request("/api/auth/register/otp/resend", { method: "POST", body: { email } });
    assert.equal(resend.response.status, 503);
    assert.deepEqual(resend.data, { error: "Email verification is temporarily unavailable. Try again later." });
    assert.equal((await get(db, "SELECT COUNT(*) AS n FROM email_outbox")).n, beforeOutbox);
  } finally {
    process.env.EMAIL_PROVIDER = previous;
  }
});

test("verification and reset links use URL fragments and outbox stores no plaintext recipient", async () => {
  const email = "fragment-links@example.test";
  const userId = await createUser(email, 0);
  await EO.enqueue(db, { to: email, category: "verification", subject: "Verify", body: "body" });
  const row = await get(db, "SELECT to_email,recipient_ciphertext,payload_ciphertext FROM email_outbox ORDER BY id DESC LIMIT 1");
  assert.equal(row.to_email, null);
  assert.ok(row.recipient_ciphertext);
  assert.equal(EO.decryptPayload(row.recipient_ciphertext), email);

  const { sendVerificationEmail } = require("../emailVerification");
  await sendVerificationEmail(db, { userId, email, purpose: "signup", frontendBaseUrl: "http://localhost:5173" });
  const verification = await get(db, "SELECT payload_ciphertext FROM email_outbox WHERE category='verification' ORDER BY id DESC LIMIT 1");
  const verificationBody = EO.decryptPayload(verification.payload_ciphertext);
  assert.match(verificationBody, /\/verify-email#token=/);
  assert.doesNotMatch(verificationBody, /\/verify-email\?token=/);

  const forgot = await request("/api/auth/forgot-password", { method: "POST", body: { email } });
  assert.equal(forgot.response.status, 200);
  const reset = await get(db, "SELECT payload_ciphertext FROM email_outbox WHERE category='password_reset' ORDER BY id DESC LIMIT 1");
  const resetBody = EO.decryptPayload(reset.payload_ciphertext);
  assert.match(resetBody, /\/reset-password#token=/);
  assert.doesNotMatch(resetBody, /\/reset-password\?token=/);
});

test("concurrent email-change requests for one target admit exactly one pending owner", async () => {
  const target = "raced-target@example.test";
  const ownerAEmail = "race-owner-a@example.test";
  const ownerBEmail = "race-owner-b@example.test";
  await createUser(ownerAEmail);
  await createUser(ownerBEmail);
  const a = await login(ownerAEmail);
  const b = await login(ownerBEmail);
  const beforeOutbox = (await get(db, "SELECT COUNT(*) AS n FROM email_outbox")).n;

  const [first, second] = await Promise.all([
    request("/api/auth/email-change", { method: "POST", body: { newEmail: target, currentPassword: PASSWORD }, token: a.token, cookies: a.cookies, csrf: true }),
    request("/api/auth/email-change", { method: "POST", body: { newEmail: target, currentPassword: PASSWORD }, token: b.token, cookies: b.cookies, csrf: true }),
  ]);
  assert.equal(first.response.status, 200);
  assert.equal(second.response.status, 200);
  assert.deepEqual(first.data, { ok: true });
  assert.deepEqual(second.data, { ok: true });
  const pending = await all(db, "SELECT id FROM users WHERE pending_email=? COLLATE NOCASE", [target]);
  assert.equal(pending.length, 1);
  assert.ok([a.userId, b.userId].includes(pending[0].id));
  // Exactly one accepted change writes two emails: the old-address notice
  // (category email_change) and the new-address verification (category verification).
  const afterOutbox = (await get(db, "SELECT COUNT(*) AS n FROM email_outbox")).n;
  assert.equal(afterOutbox, beforeOutbox + 2, "only the accepted change is enqueued");
  const notices = await all(db, "SELECT id FROM email_outbox WHERE category='email_change' AND to_email IS NULL AND recipient_ciphertext IS NOT NULL");
  assert.equal(notices.length, 1);
});

test("migration 32 installs encrypted outbox recipient and case-insensitive pending uniqueness", async () => {
  const migrateDb = database.createDatabase(path.join(root, "migration.sqlite"));
  await migrateDb.ready;
  try {
    assert.equal((await get(migrateDb, "SELECT MAX(version) AS v FROM schema_migrations")).v, 47);
    const columns = new Map((await all(migrateDb, "PRAGMA table_info(email_outbox)")).map((c) => [c.name, c]));
    assert.ok(columns.has("recipient_ciphertext"));
    assert.equal(columns.get("to_email").notnull, 0);
    await run(migrateDb, "INSERT INTO users(name,email,password,password_hash,role,status) VALUES('A','a@example.test','x','x','customer','active')");
    await run(migrateDb, "INSERT INTO users(name,email,password,password_hash,role,status) VALUES('B','b@example.test','x','x','customer','active')");
    await run(migrateDb, "UPDATE users SET pending_email='Same@Example.Test' WHERE email='a@example.test'");
    await assert.rejects(
      run(migrateDb, "UPDATE users SET pending_email='same@example.test' WHERE email='b@example.test'"),
      /UNIQUE|constraint/i
    );
  } finally {
    await migrateDb.closeAsync().catch(() => {});
  }
});

test("security IP values are keyed HMACs and never unkeyed digests", () => {
  const hashed = ipPrivacy.hashIp("203.0.113.7");
  assert.match(hashed, /^[a-f0-9]{16}$/);
  const unkeyed = crypto.createHash("sha256").update("203.0.113.7").digest("hex").slice(0, 16);
  assert.notEqual(hashed, unkeyed);
  const previous = process.env.AUTH_RATE_LIMIT_HMAC_SECRET;
  delete process.env.AUTH_RATE_LIMIT_HMAC_SECRET;
  try {
    assert.equal(ipPrivacy.hashIp("203.0.113.7"), null, "no key means no stored IP-derived value");
  } finally {
    process.env.AUTH_RATE_LIMIT_HMAC_SECRET = previous;
  }
});

test("startup logs the real configuration failure instead of a generic message", () => {
  const backend = path.resolve(__dirname, "..");
  const env = { ...process.env, JWT_SECRET: "replace_with_a_weak_placeholder" };
  const result = spawnSync(process.execPath, ["index.js"], { cwd: backend, env, encoding: "utf8", timeout: 30000 });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /JWT_SECRET/);
  assert.doesNotMatch(result.stderr, /database initialization could not be completed/);
});
