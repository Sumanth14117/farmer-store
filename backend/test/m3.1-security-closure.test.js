"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-m31-"));
process.env.NODE_ENV = "test";
process.env.DEPLOYMENT_ENV = "test";
process.env.M3_TEST_SECURITY_BYPASS = "false";
process.env.AUTH_RATE_LIMIT_HMAC_SECRET = "test-only-m31-hmac-key-for-isolated-tests";
process.env.EMAIL_OUTBOX_ENCRYPTION_KEY = "ab".repeat(32);
process.env.ENV_FILE = path.join(root, "absent.env");
process.env.DB_FILE = path.join(root, "default.sqlite");
process.env.JWT_SECRET = "m31-regression-only-jwt-secret-never-use-outside-tests";

const database = require("../db");
const { get, run } = require("../sqlite");
const SRL = require("../securityRateLimit");
const EO = require("../emailOutbox");
const PR = require("../passwordRecovery");
const PS = require("../passwordService");
const { validateSecurityMode } = require("../securityMode");

test("security mode rejects unknown, production test mode, and bypass outside explicit test mode", () => {
  assert.throws(() => validateSecurityMode({ NODE_ENV: "production", DEPLOYMENT_ENV: "prod", M3_TEST_SECURITY_BYPASS: "false" }));
  assert.throws(() => validateSecurityMode({ NODE_ENV: "test", DEPLOYMENT_ENV: "production", M3_TEST_SECURITY_BYPASS: "false" }));
  assert.throws(() => validateSecurityMode({ NODE_ENV: "development", DEPLOYMENT_ENV: "development", M3_TEST_SECURITY_BYPASS: "true" }));
  assert.throws(() => validateSecurityMode({ NODE_ENV: "production", DEPLOYMENT_ENV: "production", M3_TEST_SECURITY_BYPASS: "true" }));
  assert.throws(() => validateSecurityMode({ NODE_ENV: "test", DEPLOYMENT_ENV: "development", M3_TEST_SECURITY_BYPASS: "false" }));
  assert.throws(() => validateSecurityMode({ NODE_ENV: "development", DEPLOYMENT_ENV: "test", M3_TEST_SECURITY_BYPASS: "false" }));
  assert.equal(validateSecurityMode({ NODE_ENV: "test", DEPLOYMENT_ENV: "test", M3_TEST_SECURITY_BYPASS: "false" }).testSecurityBypass, false);
  assert.equal(validateSecurityMode({ NODE_ENV: "test", DEPLOYMENT_ENV: "test", M3_TEST_SECURITY_BYPASS: "true" }).testSecurityBypass, true);
  assert.equal(validateSecurityMode({ NODE_ENV: "development", DEPLOYMENT_ENV: "development" }).testSecurityBypass, false);
});

test("composite persistent rate admission is atomic under concurrent requests", async (t) => {
  const db = database.createDatabase(path.join(root, "rate.sqlite"));
  await db.ready;
  t.after(() => db.closeAsync());
  process.env.AUTH_RL_IP_MAX = "4";
  process.env.AUTH_RL_IP_WINDOW_MS = "60000";
  const results = await Promise.all(Array.from({ length: 16 }, () => SRL.admitComposite(db, [
    { scope: "ip", key: "198.51.100.8" },
    { scope: "account", key: "atomic@example.test" },
  ], 1_800_000_000_000)));
  assert.equal(results.filter((result) => result.allowed).length, 4);
  assert.equal(results.filter((result) => !result.allowed).length, 12);
  const row = await get(db, "SELECT count FROM auth_rate_limits WHERE scope='ip'");
  assert.equal(row.count, 4);
  delete process.env.AUTH_RL_IP_MAX;
  delete process.env.AUTH_RL_IP_WINDOW_MS;
});

test("reset token, password update, and session revocation are atomic and single-use", async (t) => {
  const db = database.createDatabase(path.join(root, "reset.sqlite"));
  await db.ready;
  t.after(() => db.closeAsync());
  const oldPassword = await PS.hashPassword("old-account-password-is-long-enough-234");
  await run(db, "INSERT INTO users(name,email,password,password_hash,role,status,email_verified) VALUES('Reset User','reset-m31@example.test',?,?,'customer','active',1)", [oldPassword, oldPassword]);
  const user = await get(db, "SELECT id FROM users WHERE email='reset-m31@example.test'");
  await run(db, "INSERT INTO sessions(id,user_id,refresh_token_hash,csrf_token,created_at,last_used_at,expires_at) VALUES('reset-session',?,?,?,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,datetime('now','+1 day'))", [user.id, "r".repeat(64), "csrf"]);
  const issued = await PR.issueResetToken(db, { userId: user.id, ipHash: "test-ip" });
  const results = await Promise.all([
    PR.resetPassword(db, { token: issued.token, newPassword: "new-account-password-is-long-enough-234", secret: process.env.JWT_SECRET }),
    PR.resetPassword(db, { token: issued.token, newPassword: "new-account-password-is-long-enough-234", secret: process.env.JWT_SECRET }),
  ]);
  assert.equal(results.filter((result) => result.ok).length, 1);
  assert.equal((await get(db, "SELECT used_at FROM password_reset_tokens WHERE user_id=?", [user.id])).used_at !== null, true);
  assert.equal((await get(db, "SELECT revoked_at FROM sessions WHERE id='reset-session'")).revoked_at !== null, true);
  const updated = await get(db, "SELECT password_hash FROM users WHERE id=?", [user.id]);
  assert.equal((await PS.verifyPassword("new-account-password-is-long-enough-234", updated.password_hash)).ok, true);
});

test("outbox stores encrypted payloads and atomically claims once across workers", async (t) => {
  const db = database.createDatabase(path.join(root, "outbox-claim.sqlite"));
  await db.ready;
  t.after(() => db.closeAsync());
  const secretBody = "https://example.test/reset?token=never-store-plaintext";
  const id = await EO.enqueue(db, { to: "recipient@example.test", category: "password_reset", subject: "Reset", body: secretBody });
  const stored = await get(db, "SELECT payload_ciphertext,status FROM email_outbox WHERE id=?", [id]);
  assert.equal(stored.payload_ciphertext.includes(secretBody), false);
  let sent = 0;
  const provider = { async send() { sent += 1; return { ok: true }; } };
  await Promise.all([
    EO.processOne(db, provider, { workerId: "claim-a", leaseMs: 1000, timeoutMs: 500 }),
    EO.processOne(db, provider, { workerId: "claim-b", leaseMs: 1000, timeoutMs: 500 }),
  ]);
  assert.equal(sent, 1);
  assert.equal((await get(db, "SELECT status,payload_ciphertext FROM email_outbox WHERE id=?", [id])).status, "delivered");
  assert.equal((await get(db, "SELECT payload_ciphertext FROM email_outbox WHERE id=?", [id])).payload_ciphertext, null);
});

test("outbox recovers an expired lease and retries provider failure with backoff", async (t) => {
  const db = database.createDatabase(path.join(root, "outbox-recovery.sqlite"));
  await db.ready;
  t.after(() => db.closeAsync());
  const id = await EO.enqueue(db, { to: "recipient@example.test", category: "verification", subject: "Verify", body: "token-content" });
  await run(db, "UPDATE email_outbox SET status='processing',processing_worker='dead-worker',processing_lease_until=? WHERE id=?", [new Date(Date.now() - 1).toISOString(), id]);
  await EO.processOne(db, { async send() { throw new Error("provider unavailable"); } }, { workerId: "recovery-worker", leaseMs: 1000, timeoutMs: 500 });
  const row = await get(db, "SELECT status,attempts,last_error,next_attempt_at FROM email_outbox WHERE id=?", [id]);
  assert.equal(row.status, "pending");
  assert.equal(row.attempts, 1);
  assert.equal(row.last_error, "provider unavailable");
  assert.ok(row.next_attempt_at);
});

test("outbox timeout is bounded even when provider ignores abort", async (t) => {
  const db = database.createDatabase(path.join(root, "outbox-timeout.sqlite"));
  await db.ready;
  t.after(() => db.closeAsync());
  let aborted = false;
  const promise = EO.sendBounded({ send: ({ signal }) => new Promise((resolve) => {
    signal.addEventListener("abort", () => { aborted = true; });
    setTimeout(resolve, 400);
  }) }, { to: "recipient@example.test" }, 100);
  await assert.rejects(promise, { code: "EMAIL_PROVIDER_TIMEOUT" });
  assert.equal(aborted, true);
});

test("outbox retries an ambiguous successful delivery after a simulated pre-ack crash", async (t) => {
  const db = database.createDatabase(path.join(root, "outbox-ambiguous.sqlite"));
  await db.ready;
  t.after(() => db.closeAsync());
  const id = await EO.enqueue(db, { to: "recipient@example.test", category: "password_reset", subject: "Reset", body: "sensitive token" });
  let externalDeliveries = 0;
  const provider = { async send() { externalDeliveries += 1; return { ok: true }; } };
  const originalRun = db.run;
  db.run = function (sql, params, callback) {
    if (/SET status='delivered'/.test(sql)) return callback(new Error("simulated process failure before delivery acknowledgment"));
    return originalRun.call(this, sql, params, callback);
  };
  await EO.processOne(db, provider, { workerId: "ambiguous-worker", leaseMs: 1000, timeoutMs: 500 });
  db.run = originalRun;
  assert.equal(externalDeliveries, 1);
  assert.equal((await get(db, "SELECT status FROM email_outbox WHERE id=?", [id])).status, "pending");
  await run(db, "UPDATE email_outbox SET next_attempt_at=CURRENT_TIMESTAMP WHERE id=?", [id]);
  await EO.processOne(db, provider, { workerId: "retry-worker", leaseMs: 1000, timeoutMs: 500 });
  assert.equal(externalDeliveries, 2, "at-least-once retry may duplicate an external delivery after an ambiguous crash");
  assert.equal((await get(db, "SELECT status FROM email_outbox WHERE id=?", [id])).status, "delivered");
});

test("outbox dead-letters at the maximum attempt count and shutdown waits only for the bounded timeout", async (t) => {
  const db = database.createDatabase(path.join(root, "outbox-bounds.sqlite"));
  await db.ready;
  t.after(() => db.closeAsync());
  const id = await EO.enqueue(db, { to: "recipient@example.test", category: "security_notification", subject: "Alert", body: "message" });
  await run(db, "UPDATE email_outbox SET max_attempts=1 WHERE id=?", [id]);
  await EO.processOne(db, { async send() { throw new Error("permanent provider failure"); } }, { workerId: "max-attempt-worker", leaseMs: 1000, timeoutMs: 500 });
  const dead = await get(db, "SELECT status,attempts FROM email_outbox WHERE id=?", [id]);
  assert.deepEqual(dead, { status: "dead", attempts: 1 });

  const shutdownId = await EO.enqueue(db, { to: "recipient@example.test", category: "verification", subject: "Verify", body: "message" });
  let started;
  const providerStarted = new Promise(resolve => { started = resolve; });
  let aborted = false;
  const worker = EO.startWorker(db, { intervalMs: 60_000, timeoutMs: 100, leaseMs: 100, provider: {
    send({ signal }) { started(); signal.addEventListener("abort", () => { aborted = true; }, { once: true }); return new Promise(() => {}); },
  } });
  await providerStarted;
  const began = Date.now();
  await worker.stop();
  assert.ok(Date.now() - began < 1500, "shutdown waits for the configured provider timeout, not indefinitely");
  assert.equal(aborted, true);
  assert.equal((await get(db, "SELECT status FROM email_outbox WHERE id=?", [shutdownId])).status, "pending");
});

test("stale outbox lease owner cannot mark a newer worker lease delivered", async (t) => {
  const db = database.createDatabase(path.join(root, "outbox-stale.sqlite"));
  await db.ready;
  t.after(() => db.closeAsync());
  const id = await EO.enqueue(db, { to: "recipient@example.test", category: "security_notification", subject: "Notice", body: "message" });
  await run(db, "UPDATE email_outbox SET status='processing',attempts=1,processing_worker='crashed-worker',processing_lease_until=? WHERE id=?", [new Date(Date.now() - 1).toISOString(), id]);
  await EO.processOne(db, { async send() { return { ok: true }; } }, { workerId: "current-worker", leaseMs: 200, timeoutMs: 100 });
  const stale = await run(db, "UPDATE email_outbox SET status='delivered' WHERE id=? AND status='processing' AND processing_worker='crashed-worker' AND processing_lease_until>?", [id, new Date().toISOString()]);
  assert.equal(stale.changes, 0);
  const row = await get(db, "SELECT status,processing_worker FROM email_outbox WHERE id=?", [id]);
  assert.equal(row.status, "delivered");
  assert.equal(row.processing_worker, null);
});

test("production-only secret validators reject weak or missing independent keys", () => {
  const { spawnSync } = require("node:child_process");
  const backend = path.resolve(__dirname, "..");
  const base = {
    ...process.env,
    NODE_ENV: "production",
    DEPLOYMENT_ENV: "production",
    M3_TEST_SECURITY_BYPASS: "false",
    ENV_FILE: path.join(root, "absent.env"),
    JWT_SECRET: "cd".repeat(32),
    CORS_ALLOWED_ORIGINS: "https://store.example.test",
    FRONTEND_BASE_URL: "https://store.example.test",
    DB_FILE: path.join(root, "default.sqlite"),
    UPLOAD_DIR: path.join(root, "uploads"),
    TRUST_PROXY: "1",
    MFA_ENCRYPTION_KEY: "ef".repeat(32),
    OAUTH_FLOW_ENCRYPTION_KEY: "56".repeat(32),
    AUTH_RATE_LIMIT_HMAC_SECRET: "12".repeat(32),
    EMAIL_OUTBOX_ENCRYPTION_KEY: "34".repeat(32),
    ORDER_ADDRESS_ENCRYPTION_ACTIVE_KEY_VERSION: "1",
    ORDER_ADDRESS_ENCRYPTION_KEY_V1: "78".repeat(32),
    EMAIL_PROVIDER: "smtp",
    SMTP_HOST: "smtp.example.test",
    SMTP_PORT: "587",
    SMTP_SECURE: "false",
    EMAIL_FROM: "Farmer Store <no-reply@example.test>",
  };
  const execute = (env, expression) => spawnSync(process.execPath, ["-e", expression], { cwd: backend, env, encoding: "utf8" });
  assert.equal(execute(base, "require('./config'); require('./securityRateLimit').validateConfig(); require('./emailOutbox').validateConfig()").status, 0);
  for (const key of ["MFA_ENCRYPTION_KEY", "OAUTH_FLOW_ENCRYPTION_KEY", "AUTH_RATE_LIMIT_HMAC_SECRET", "EMAIL_OUTBOX_ENCRYPTION_KEY"]) {
    const env = { ...base, [key]: "weak" };
    const code = ["MFA_ENCRYPTION_KEY", "OAUTH_FLOW_ENCRYPTION_KEY"].includes(key) ? "require('./config')" : key === "AUTH_RATE_LIMIT_HMAC_SECRET" ? "require('./securityRateLimit').validateConfig()" : "require('./emailOutbox').validateConfig()";
    assert.notEqual(execute(env, code).status, 0, `${key} must reject malformed values`);
    const missing = { ...base }; delete missing[key];
    assert.notEqual(execute(missing, code).status, 0, `${key} must reject missing values`);
  }
  for (const provider of ["", "none", "dev", "test", "smtp-unknown"]) {
    const env = { ...base, EMAIL_PROVIDER: provider };
    assert.notEqual(execute(env, "require('./emailOutbox').validateConfig()").status, 0, `production must reject unsupported email provider '${provider || "unset"}'`);
  }
});

test.after(async () => {
  await database.closeAsync().catch(() => {});
  fs.rmSync(root, { recursive: true, force: true });
});
