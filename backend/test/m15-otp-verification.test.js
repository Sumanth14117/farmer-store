"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "m15-otp-verification-"));
process.env.NODE_ENV = "test";
process.env.DEPLOYMENT_ENV = "test";
process.env.M3_TEST_SECURITY_BYPASS = "false";
process.env.ENABLE_PERSISTENT_RATE_LIMITS = "false";
process.env.JWT_SECRET = "m15-otp-verification-test-secret-not-real-1234567890";
process.env.MFA_ENCRYPTION_KEY = "11".repeat(32);
process.env.OAUTH_FLOW_ENCRYPTION_KEY = "22".repeat(32);
process.env.AUTH_RATE_LIMIT_HMAC_SECRET = "33".repeat(32);
process.env.EMAIL_OUTBOX_ENCRYPTION_KEY = "44".repeat(32);
process.env.EMAIL_PROVIDER = "none";
process.env.DB_FILE = path.join(root, "app.sqlite");
process.env.ENV_FILE = path.join(root, "absent.env");
process.env.FRONTEND_BASE_URL = "http://localhost:5173";
process.env.OTP_EXPIRY_MINUTES = "10";
process.env.OTP_MAX_ATTEMPTS = "5";
process.env.OTP_RESEND_COOLDOWN_SECONDS = "60";

const database = require("../db");
const { createApp } = require("../index");
const { get, run } = require("../sqlite");
const OTP = require("../otpService");
const EO = require("../emailOutbox");
const PS = require("../passwordService");

const PASSWORD = "m15-otp-password-1234567890";
let db;
let server;
let base;
let authOptions;
let currentSub = "";
let currentEmail = "";

const googleClient = {
  async generateCodeVerifierAsync() { return { codeVerifier: "m15-verifier", codeChallenge: "m15-challenge" }; },
  generateAuthUrl(options) { authOptions = options; return "https://accounts.google.test/oauth"; },
  async getToken({ code }) { return { tokens: { id_token: `m15-id-token-${code}` } }; },
  async verifyIdToken() {
    return {
      getPayload: () => ({
        nonce: authOptions.nonce,
        email: currentEmail,
        email_verified: true,
        sub: currentSub,
        name: "OTP Google User",
        auth_time: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 600,
      }),
    };
  },
};

function cookieJar() {
  return {
    values: {},
    header() { return Object.entries(this.values).map(([name, value]) => `${name}=${value}`).join("; "); },
    capture(response) {
      const cookies = typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : [];
      for (const cookie of cookies) {
        const pair = cookie.split(";", 1)[0];
        const index = pair.indexOf("=");
        if (index > 0) this.values[pair.slice(0, index)] = pair.slice(index + 1);
      }
    },
  };
}

async function request(pathname, { method = "GET", body, cookies, redirect } = {}) {
  const headers = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (cookies?.header()) headers.Cookie = cookies.header();
  const response = await fetch(base + pathname, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect,
  });
  cookies?.capture(response);
  let data = {};
  try { data = await response.json(); } catch {}
  return { response, data };
}

async function createUser(email, verified = 0) {
  const hashed = await PS.hashPassword(PASSWORD);
  const insert = await run(
    db,
    "INSERT INTO users(name,email,password,password_hash,role,status,email_verified) VALUES('OTP User',?,?,?,'customer','active',?)",
    [email, hashed, hashed, verified]
  );
  return insert.lastID;
}

async function issue(email, now) {
  const user = await get(db, "SELECT id,name FROM users WHERE email=? COLLATE NOCASE", [email]);
  assert.ok(user, `user ${email} must exist`);
  return OTP.issueRegistrationOtp(db, { userId: user.id, email, name: user.name, now });
}

async function latestOtp() {
  const row = await get(db, "SELECT payload_ciphertext FROM email_outbox WHERE category='verification' ORDER BY id DESC LIMIT 1");
  assert.ok(row, "an OTP email must be enqueued");
  const body = EO.decryptPayload(row.payload_ciphertext);
  const match = body.match(/\b(\d{6})\b/);
  assert.ok(match, `OTP email must contain a six-digit code: ${body}`);
  return match[1];
}

async function beginGoogle(cookies) {
  const started = await request("/auth/google/start", { method: "POST", body: {}, cookies });
  assert.equal(started.response.status, 200);
  return { cookies, state: authOptions.state, nonce: authOptions.nonce };
}

async function googleCallback(flow, identity = {}) {
  currentSub = identity.sub ?? "";
  currentEmail = identity.email ?? "";
  return request(`/auth/google/callback?state=${encodeURIComponent(flow.state)}&code=${encodeURIComponent(identity.code || "m15-code")}`, {
    cookies: flow.cookies,
    redirect: "manual",
  });
}

test.before(async () => {
  db = database.createDatabase(path.join(root, "app.sqlite"));
  await db.ready;
  const app = createApp({
    database: db,
    secret: process.env.JWT_SECRET,
    googleClient,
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

test("a valid OTP activates the pending registration exactly once", async () => {
  const email = "valid-otp@example.test";
  const userId = await createUser(email);
  const issued = await issue(email);
  const code = await latestOtp();

  const result = await OTP.verifyRegistrationOtp(db, { email, otp: code });
  assert.equal(result.ok, true);
  assert.equal(result.alreadyVerified, undefined);

  const user = await get(db, "SELECT email_verified FROM users WHERE id=?", [userId]);
  assert.equal(user.email_verified, 1);
  const challenge = await get(db, "SELECT used_at FROM registration_otp_challenges WHERE id=?", [issued.challengeId]);
  assert.ok(challenge.used_at);

  const replay = await OTP.verifyRegistrationOtp(db, { email, otp: code });
  assert.equal(replay.ok, false);
});

test("an invalid OTP is rejected and consumes an attempt", async () => {
  const email = "invalid-otp@example.test";
  const userId = await createUser(email);
  await issue(email);
  const code = await latestOtp();
  const wrong = code === "000000" ? "111111" : "000000";

  const result = await OTP.verifyRegistrationOtp(db, { email, otp: wrong });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "invalid");
  assert.equal(result.attemptsRemaining, 4);
  const user = await get(db, "SELECT email_verified FROM users WHERE id=?", [userId]);
  assert.equal(user.email_verified, 0);
});

test("an expired OTP is rejected", async () => {
  const email = "expired-otp@example.test";
  const userId = await createUser(email);
  const past = new Date(Date.now() - (Number(process.env.OTP_EXPIRY_MINUTES) + 1) * 60 * 1000);
  await issue(email, past);
  const code = await latestOtp();

  const result = await OTP.verifyRegistrationOtp(db, { email, otp: code });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "expired");
  const user = await get(db, "SELECT email_verified FROM users WHERE id=?", [userId]);
  assert.equal(user.email_verified, 0);
});

test("attempt exhaustion invalidates the OTP even when the correct code is later submitted", async () => {
  const email = "attempts-otp@example.test";
  const userId = await createUser(email);
  await issue(email);
  const code = await latestOtp();
  const wrong = code === "000000" ? "111111" : "000000";

  let result;
  for (let attempt = 0; attempt < Number(process.env.OTP_MAX_ATTEMPTS); attempt += 1) {
    result = await OTP.verifyRegistrationOtp(db, { email, otp: wrong });
    assert.equal(result.ok, false);
  }
  assert.equal(result.reason, "attempts");
  assert.equal(result.attemptsRemaining, 0);

  const correct = await OTP.verifyRegistrationOtp(db, { email, otp: code });
  assert.equal(correct.ok, false);
  const user = await get(db, "SELECT email_verified FROM users WHERE id=?", [userId]);
  assert.equal(user.email_verified, 0);
});

test("resend cooldown blocks early resends and allows a later one", async () => {
  const email = "resend-otp@example.test";
  await createUser(email);
  const start = new Date("2026-01-01T00:00:00.000Z");
  await issue(email, start);

  const early = await OTP.resendRegistrationOtp(db, { email, now: new Date(start.getTime() + 10 * 1000) });
  assert.equal(early.ok, true);
  assert.equal(early.resendAfterSeconds, 50);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM registration_otp_challenges c JOIN users u ON u.id=c.user_id WHERE u.email=?", [email])).n, 1);

  const later = await OTP.resendRegistrationOtp(db, { email, now: new Date(start.getTime() + 61 * 1000) });
  assert.equal(later.ok, true);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM registration_otp_challenges c JOIN users u ON u.id=c.user_id WHERE u.email=?", [email])).n, 2);
  const rows = await get(db, `SELECT
      SUM(CASE WHEN invalidated_at IS NOT NULL THEN 1 ELSE 0 END) AS invalidated,
      SUM(CASE WHEN invalidated_at IS NULL THEN 1 ELSE 0 END) AS active
    FROM registration_otp_challenges c JOIN users u ON u.id=c.user_id WHERE u.email=?`, [email]);
  assert.equal(rows.invalidated, 1);
  assert.equal(rows.active, 1);
});

test("concurrent verification attempts cannot both succeed", async () => {
  const email = "concurrent-otp@example.test";
  const userId = await createUser(email);
  const issued = await issue(email);
  const code = await latestOtp();

  const results = await Promise.all([
    OTP.verifyRegistrationOtp(db, { email, otp: code }),
    OTP.verifyRegistrationOtp(db, { email, otp: code }),
  ]);
  assert.equal(results.filter((result) => result.ok).length, 1);
  const user = await get(db, "SELECT email_verified FROM users WHERE id=?", [userId]);
  assert.equal(user.email_verified, 1);
  const challenge = await get(db, "SELECT used_at FROM registration_otp_challenges WHERE id=?", [issued.challengeId]);
  assert.ok(challenge.used_at);
});

test("Google verification invalidates an outstanding OTP challenge", async () => {
  const email = "google-otp@example.test";
  const userId = await createUser(email);
  const issued = await issue(email);
  const code = await latestOtp();

  const flow = await beginGoogle(cookieJar());
  const callback = await googleCallback(flow, { sub: "google-sub-otp-1", email, code: "google-otp-code" });
  assert.equal(callback.response.status, 302);
  assert.match(callback.response.headers.get("location"), /auth\/callback\?google=success$/);

  const user = await get(db, "SELECT email_verified,google_sub FROM users WHERE id=?", [userId]);
  assert.equal(user.email_verified, 1);
  assert.equal(user.google_sub, "google-sub-otp-1");
  const challenge = await get(db, "SELECT invalidated_at FROM registration_otp_challenges WHERE id=?", [issued.challengeId]);
  assert.ok(challenge.invalidated_at);

  const result = await OTP.verifyRegistrationOtp(db, { email, otp: code });
  assert.equal(result.ok, false);
});

test("an already-verified account cannot use an arbitrary OTP to obtain success", async () => {
  const email = "already-verified-otp@example.test";
  await createUser(email, 1);
  const beforeSessions = (await get(db, "SELECT COUNT(*) AS n FROM sessions")).n;
  const cookies = cookieJar();

  const arbitrary = await request("/auth/register/otp/verify", {
    method: "POST",
    body: { email, code: "123456" },
    cookies,
  });
  assert.equal(arbitrary.response.status, 400);
  assert.equal(arbitrary.data.code, "invalid");
  assert.equal(arbitrary.data.ok, undefined);
  assert.equal(arbitrary.data.alreadyVerified, undefined);
  assert.equal(arbitrary.response.headers.get("set-cookie"), null);
  assert.equal(cookies.header(), "");
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM sessions")).n, beforeSessions);

  const unknown = await request("/auth/register/otp/verify", {
    method: "POST",
    body: { email: "unknown-otp@example.test", code: "123456" },
    cookies: cookieJar(),
  });
  assert.equal(unknown.response.status, 400);
  assert.deepEqual(arbitrary.data, unknown.data, "verified and unknown addresses must look identical");
});

test("the none provider remains valid for non-production local workflows", async () => {
  assert.equal(EO.isEmailDeliveryConfigured(), true);
  assert.equal(EO.validateConfig(), true);
  const email = "local-none-otp@example.test";
  const userId = await createUser(email);
  await issue(email);
  const code = await latestOtp();
  const result = await OTP.verifyRegistrationOtp(db, { email, otp: code });
  assert.equal(result.ok, true);
  assert.equal((await get(db, "SELECT email_verified FROM users WHERE id=?", [userId])).email_verified, 1);
});
