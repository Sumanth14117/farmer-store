"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "m36-password-reset-"));
process.env.NODE_ENV = "test";
process.env.DEPLOYMENT_ENV = "test";
process.env.M3_TEST_SECURITY_BYPASS = "false";
process.env.ENABLE_PERSISTENT_RATE_LIMITS = "true";
process.env.AUTH_RATE_LIMIT_HMAC_SECRET = "ab".repeat(32);
process.env.MFA_ENCRYPTION_KEY = "56".repeat(32);
process.env.OAUTH_FLOW_ENCRYPTION_KEY = "78".repeat(32);
process.env.EMAIL_OUTBOX_ENCRYPTION_KEY = "34".repeat(32);
process.env.EMAIL_PROVIDER = "none";
process.env.JWT_SECRET = "m36-reset-rate-limit-test-secret-never-use-in-production";
process.env.DB_FILE = path.join(root, "default.sqlite");
process.env.ENV_FILE = path.join(root, "absent.env");
process.env.FRONTEND_BASE_URL = "http://localhost:5173";

const database = require("../db");
const { all, get, run } = require("../sqlite");
const PS = require("../passwordService");
const PR = require("../passwordRecovery");
const SRL = require("../securityRateLimit");
const { createApp } = require("../index");

const NEW_PASSWORD = "m36-new-password-is-long-enough-12345";
const OLD_PASSWORD = "m36-old-password-is-long-enough-12345";
let db;
let server;
let base;
let hashedOldPassword;
let resetPasswordCalls;
let resetPasswordImpl;
let admitImpl;
let userSeq = 0;

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

function setLimits({ ipMax = "100", ipWindow = "60000", tokenMax = "100", tokenWindow = "60000" } = {}) {
  process.env.AUTH_RL_IP_MAX = ipMax;
  process.env.AUTH_RL_IP_WINDOW_MS = ipWindow;
  process.env.AUTH_RL_PASSWORD_RESET_MAX = tokenMax;
  process.env.AUTH_RL_PASSWORD_RESET_WINDOW_MS = tokenWindow;
}

async function request(pathname, body) {
  const response = await fetch(`${base}${pathname}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  let data = {};
  try { data = await response.json(); } catch {}
  return { response, data };
}

async function createUser(email = `m36-reset-${++userSeq}@example.test`) {
  const insert = await run(db, "INSERT INTO users(name,email,password,password_hash,role,status,email_verified) VALUES('M36 Reset User',?,?,?,'customer','active',1)", [email, hashedOldPassword, hashedOldPassword]);
  return insert.lastID;
}

async function issue(userId) {
  return PR.issueResetToken(db, { userId, ipHash: "m36-test-ip" });
}

async function addSession(userId, id) {
  await run(db, "INSERT INTO sessions(id,user_id,refresh_token_hash,csrf_token,created_at,last_used_at,expires_at) VALUES(?,?,?,?,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,datetime('now','+1 day'))", [id, userId, id.padEnd(64, "r").slice(0, 64), "csrf-m36"]);
}

async function resetTestState() {
  await run(db, "DELETE FROM auth_rate_limits");
  await run(db, "DELETE FROM password_reset_tokens");
  await run(db, "DELETE FROM email_outbox");
  resetPasswordCalls = 0;
  resetPasswordImpl = (args) => PR.resetPassword(db, args);
  admitImpl = null;
  setLimits();
}

test.before(async () => {
  db = database.createDatabase(path.join(root, "m36.sqlite"));
  await db.ready;
  hashedOldPassword = await PS.hashPassword(OLD_PASSWORD);
  const app = createApp({
    database: db,
    secret: process.env.JWT_SECRET,
    rateLimit: (_req, _res, next) => next(),
    resetPasswordFn: (args) => {
      resetPasswordCalls += 1;
      return resetPasswordImpl(args);
    },
    passwordResetAdmit: (scopes) => admitImpl ? admitImpl(scopes) : SRL.admitComposite(db, scopes),
  });
  server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}/api`;
});

test.after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  if (db) await db.closeAsync().catch(() => {});
  await database.closeAsync().catch(() => {});
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test.beforeEach(resetTestState);

test("reset-password admits requests and successful reset updates the password and revokes sessions", async () => {
  const userId = await createUser();
  await addSession(userId, "m36-session");
  const issued = await issue(userId);

  const result = await request("/auth/reset-password", { token: issued.token, newPassword: NEW_PASSWORD });
  assert.equal(result.response.status, 200);
  assert.equal(result.data.ok, true);
  assert.equal(resetPasswordCalls, 1);

  const stored = await get(db, "SELECT password_hash FROM users WHERE id=?", [userId]);
  assert.equal((await PS.verifyPassword(NEW_PASSWORD, stored.password_hash)).ok, true);
  assert.notEqual((await get(db, "SELECT used_at FROM password_reset_tokens WHERE user_id=?", [userId])).used_at, null);
  assert.notEqual((await get(db, "SELECT revoked_at FROM sessions WHERE id='m36-session'")).revoked_at, null);
});

test("per-IP admission rejects the third attempt, sets Retry-After, and does not call reset/hash", async () => {
  setLimits({ ipMax: "2", tokenMax: "100" });
  const userId = await createUser();
  for (let i = 0; i < 2; i++) {
    const result = await request("/auth/reset-password", { token: `invalid-token-${i}`, newPassword: NEW_PASSWORD });
    assert.equal(result.response.status, 400);
  }
  assert.equal(resetPasswordCalls, 2);
  const blocked = await request("/auth/reset-password", { token: "invalid-token-third", newPassword: NEW_PASSWORD });
  assert.equal(blocked.response.status, 429);
  assert.match(blocked.response.headers.get("retry-after"), /^\d+$/);
  assert.ok(Number(blocked.response.headers.get("retry-after")) >= 1);
  assert.equal(resetPasswordCalls, 2);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM password_reset_tokens WHERE user_id=?", [userId])).n, 0);
});

test("token-hash admission is keyed by the submitted token and is independent of a different token", async () => {
  setLimits({ ipMax: "100", tokenMax: "2" });
  const userId = await createUser();
  for (let i = 0; i < 2; i++) {
    const result = await request("/auth/reset-password", { token: "same-invalid-token", newPassword: NEW_PASSWORD });
    assert.equal(result.response.status, 400);
  }
  assert.equal(resetPasswordCalls, 2);
  const blocked = await request("/auth/reset-password", { token: "same-invalid-token", newPassword: NEW_PASSWORD });
  assert.equal(blocked.response.status, 429);
  assert.equal(resetPasswordCalls, 2);

  const different = await request("/auth/reset-password", { token: "different-invalid-token", newPassword: NEW_PASSWORD });
  assert.equal(different.response.status, 400);
  assert.equal(resetPasswordCalls, 3);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM password_reset_tokens WHERE user_id=?", [userId])).n, 0);
});

test("concurrent admission is atomic across the IP scope", async () => {
  setLimits({ ipMax: "3", tokenMax: "100" });
  await createUser();
  const attempts = await Promise.all(Array.from({ length: 10 }, (_, i) =>
    request("/auth/reset-password", { token: `concurrent-invalid-${i}`, newPassword: NEW_PASSWORD })
  ));
  assert.equal(attempts.filter(x => x.response.status === 400).length, 3);
  assert.equal(attempts.filter(x => x.response.status === 429).length, 7);
  assert.equal(resetPasswordCalls, 3);
});

test("expired rate-limit window recovers deterministically", async () => {
  const baseNow = 1_800_000_000_000;
  process.env.AUTH_RL_IP_MAX = "1";
  process.env.AUTH_RL_IP_WINDOW_MS = "1000";
  const scopes = [{ scope: "ip", key: "m36-window-test" }];
  const first = await SRL.admitComposite(db, scopes, baseNow);
  const blocked = await SRL.admitComposite(db, scopes, baseNow);
  const recovered = await SRL.admitComposite(db, scopes, baseNow + 1000);
  assert.equal(first.allowed, true);
  assert.equal(blocked.allowed, false);
  assert.equal(recovered.allowed, true);
});

test("database failure fails closed before reset/hash and leaves a valid token unused", async () => {
  const userId = await createUser();
  const issued = await issue(userId);
  admitImpl = async () => { throw new Error("rate-limit database unavailable"); };
  const result = await request("/auth/reset-password", { token: issued.token, newPassword: NEW_PASSWORD });
  assert.equal(result.response.status, 503);
  assert.equal(resetPasswordCalls, 0);
  assert.equal((await get(db, "SELECT used_at FROM password_reset_tokens WHERE user_id=?", [userId])).used_at, null);
});

test("invalid, expired and replayed tokens are rejected without invoking the password hasher", async () => {
  const userId = await createUser();
  let hashCalls = 0;
  const hashSpy = async (password) => { hashCalls += 1; return PS.hashPassword(password); };

  const invalid = await PR.resetPassword(db, { token: "not-a-real-token", newPassword: NEW_PASSWORD, hashPasswordFn: hashSpy });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.reason, "invalid");
  assert.equal(hashCalls, 0);

  const expiredToken = await issue(userId);
  await run(db, "UPDATE password_reset_tokens SET expires_at=? WHERE user_id=?", [new Date(Date.now() - 1000).toISOString(), userId]);
  const expired = await PR.resetPassword(db, { token: expiredToken.token, newPassword: NEW_PASSWORD, hashPasswordFn: hashSpy });
  assert.equal(expired.ok, false);
  assert.equal(expired.reason, "expired");
  assert.equal(hashCalls, 0);

  await run(db, "DELETE FROM password_reset_tokens WHERE user_id=?", [userId]);
  const usedToken = await issue(userId);
  await run(db, "UPDATE password_reset_tokens SET used_at=CURRENT_TIMESTAMP WHERE user_id=?", [userId]);
  const used = await PR.resetPassword(db, { token: usedToken.token, newPassword: NEW_PASSWORD, hashPasswordFn: hashSpy });
  assert.equal(used.ok, false);
  assert.equal(used.reason, "used");
  assert.equal(hashCalls, 0);

  await run(db, "DELETE FROM password_reset_tokens WHERE user_id=?", [userId]);
  const validToken = await issue(userId);
  const valid = await PR.resetPassword(db, { token: validToken.token, newPassword: NEW_PASSWORD, hashPasswordFn: hashSpy });
  assert.equal(valid.ok, true);
  assert.equal(hashCalls, 1);
});

test("invalid and expired tokens return the same generic reset error", async () => {
  const userId = await createUser();
  const invalid = await request("/auth/reset-password", { token: "missing-token", newPassword: NEW_PASSWORD });
  assert.equal(invalid.response.status, 400);
  assert.equal(invalid.data.error, "Invalid or expired reset token");

  const expiredToken = await issue(userId);
  await run(db, "UPDATE password_reset_tokens SET expires_at=? WHERE user_id=?", [new Date(Date.now() - 1000).toISOString(), userId]);
  const expired = await request("/auth/reset-password", { token: expiredToken.token, newPassword: NEW_PASSWORD });
  assert.equal(expired.response.status, 400);
  assert.deepEqual(expired.data, invalid.data);
});

test("a replayed successful reset is rejected without hashing again", async () => {
  const userId = await createUser();
  const issued = await issue(userId);
  const first = await request("/auth/reset-password", { token: issued.token, newPassword: NEW_PASSWORD });
  assert.equal(first.response.status, 200);
  const callsAfterSuccess = resetPasswordCalls;
  const replay = await request("/auth/reset-password", { token: issued.token, newPassword: "m36-other-password-is-long-enough-67890" });
  assert.equal(replay.response.status, 400);
  assert.equal(replay.data.error, "Invalid or expired reset token");
  assert.equal(resetPasswordCalls, callsAfterSuccess + 1);
  assert.equal((await get(db, "SELECT used_at FROM password_reset_tokens WHERE user_id=?", [userId])).used_at !== null, true);
});

test("a rate-limited request does not consume a valid token and the token remains usable after the window", async () => {
  setLimits({ ipMax: "1", ipWindow: "1000", tokenMax: "100" });
  // Pin admission to a fixed point inside the current one-second window so two
  // back-to-back requests can never straddle a boundary. The earlier test slept
  // for 1100 ms, which was still racy when the first call landed near a boundary.
  let admitNow = Math.floor(Date.now() / 1000) * 1000 + 10;
  admitImpl = (scopes) => SRL.admitComposite(db, scopes, admitNow);
  const userId = await createUser();
  await addSession(userId, "m36-rate-limited-session");
  const issued = await issue(userId);

  // Simulate a reset path that runs but does not consume the token, so the first
  // admitted request spends the one allowed IP slot without invalidating the token.
  resetPasswordImpl = async () => ({ ok: false, reason: "simulated" });
  const first = await request("/auth/reset-password", { token: issued.token, newPassword: NEW_PASSWORD });
  assert.equal(first.response.status, 400);
  assert.equal(resetPasswordCalls, 1);
  assert.equal((await get(db, "SELECT used_at FROM password_reset_tokens WHERE user_id=?", [userId])).used_at, null);

  const blocked = await request("/auth/reset-password", { token: issued.token, newPassword: NEW_PASSWORD });
  assert.equal(blocked.response.status, 429);
  assert.equal(resetPasswordCalls, 1);
  assert.equal((await get(db, "SELECT used_at FROM password_reset_tokens WHERE user_id=?", [userId])).used_at, null);

  // Advance exactly one window without depending on wall-clock scheduling.
  admitNow += 1000;
  resetPasswordImpl = (args) => PR.resetPassword(db, args);
  const recovered = await request("/auth/reset-password", { token: issued.token, newPassword: NEW_PASSWORD });
  assert.equal(recovered.response.status, 200);
  assert.equal((await get(db, "SELECT used_at FROM password_reset_tokens WHERE user_id=?", [userId])).used_at !== null, true);
  assert.notEqual((await get(db, "SELECT revoked_at FROM sessions WHERE id='m36-rate-limited-session'")).revoked_at, null);
});

test("forgot-password remains functional and stores an encrypted outbox row without sending email", async () => {
  setLimits({ ipMax: "100", tokenMax: "100" });
  const userId = await createUser("m36-forgot@example.test");
  const result = await request("/auth/forgot-password", { email: "m36-forgot@example.test" });
  assert.equal(result.response.status, 200);
  assert.equal(result.data.ok, true);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM password_reset_tokens WHERE user_id=?", [userId])).n, 1);
  const outbox = await all(db, "SELECT status,payload_ciphertext FROM email_outbox");
  assert.equal(outbox.length, 1);
  assert.equal(outbox[0].status, "pending");
  assert.ok(outbox[0].payload_ciphertext);
});

test("rate-limit records do not contain raw tokens and use HMAC-derived keys", async () => {
  setLimits({ ipMax: "100", tokenMax: "100" });
  await createUser();
  const token = "raw-token-that-must-not-be-stored";
  const result = await request("/auth/reset-password", { token, newPassword: NEW_PASSWORD });
  assert.equal(result.response.status, 400);
  const rows = await all(db, "SELECT scope,key_hash FROM auth_rate_limits ORDER BY id");
  assert.ok(rows.length >= 2);
  for (const row of rows) {
    assert.match(row.key_hash, /^[0-9a-f]{64}$/);
    assert.equal(row.key_hash.includes(token), false);
  }
  assert.equal(rows.some(row => row.key_hash === PR.hashToken(token)), false);
});
