"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "m361-rate-limiter-"));
process.env.NODE_ENV = "test";
process.env.DEPLOYMENT_ENV = "test";
process.env.M3_TEST_SECURITY_BYPASS = "false";
process.env.ENABLE_PERSISTENT_RATE_LIMITS = "true";
process.env.AUTH_RATE_LIMIT_HMAC_SECRET = "ab".repeat(32);
process.env.MFA_ENCRYPTION_KEY = "56".repeat(32);
process.env.OAUTH_FLOW_ENCRYPTION_KEY = "78".repeat(32);
process.env.EMAIL_OUTBOX_ENCRYPTION_KEY = "34".repeat(32);
process.env.EMAIL_PROVIDER = "none";
process.env.JWT_SECRET = "m361-rate-limiter-test-secret-never-use-in-production";
process.env.DB_FILE = path.join(root, "default.sqlite");
process.env.ENV_FILE = path.join(root, "absent.env");
process.env.FRONTEND_BASE_URL = "http://localhost:5173";
process.env.PASSWORD_RESET_HASH_MAX_CONCURRENCY = "1";
process.env.AUTH_RL_MAX_ROWS_PER_SCOPE = "20000";
process.env.AUTH_RL_CLEANUP_BATCH_SIZE = "500";

const database = require("../db");
const { all, get, run } = require("../sqlite");
const PS = require("../passwordService");
const PR = require("../passwordRecovery");
const SRL = require("../securityRateLimit");
const HASH_LIMITER = require("../passwordResetHashLimiter");
const { createApp } = require("../index");

const OLD_PASSWORD = "m361-old-password-is-long-enough-12345";
const NEW_PASSWORD = "m361-new-password-is-long-enough-12345";
let db;
let mainServer;
let mainBase;
let hashedOldPassword;
let resetPasswordCalls;
let userSeq = 0;

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
async function waitFor(predicate, timeoutMs = 2000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await sleep(5);
  }
  throw new Error("condition was not reached");
}

function setLimits({ ipMax = "100", ipWindow = "60000", tokenMax = "100", tokenWindow = "60000", maxRows = "20000", cleanup = "500" } = {}) {
  process.env.AUTH_RL_IP_MAX = ipMax;
  process.env.AUTH_RL_IP_WINDOW_MS = ipWindow;
  process.env.AUTH_RL_PASSWORD_RESET_MAX = tokenMax;
  process.env.AUTH_RL_PASSWORD_RESET_WINDOW_MS = tokenWindow;
  process.env.AUTH_RL_MAX_ROWS_PER_SCOPE = maxRows;
  process.env.AUTH_RL_CLEANUP_BATCH_SIZE = cleanup;
}

async function createUser() {
  const email = `m361-reset-${++userSeq}@example.test`;
  const insert = await run(db, "INSERT INTO users(name,email,password,password_hash,role,status,email_verified) VALUES('M361 Reset User',?,?,?,'customer','active',1)", [email, hashedOldPassword, hashedOldPassword]);
  return insert.lastID;
}

async function issue(userId) {
  return PR.issueResetToken(db, { userId, ipHash: "m361-test-ip" });
}

async function request(base, pathname, body, headers = {}) {
  const response = await fetch(`${base}${pathname}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  let data = {};
  try { data = await response.json(); } catch {}
  return { response, data };
}

async function startExtraApp(options = {}) {
  const app = createApp({
    database: db,
    secret: process.env.JWT_SECRET,
    rateLimit: (_req, _res, next) => next(),
    resetPasswordFn: async () => ({ ok: false, reason: "invalid" }),
    ...options,
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  return {
    server,
    base: `http://127.0.0.1:${server.address().port}/api`,
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

async function resetTestState() {
  await run(db, "DELETE FROM auth_rate_limits");
  await run(db, "DELETE FROM password_reset_tokens");
  await run(db, "DELETE FROM email_outbox");
  resetPasswordCalls = 0;
  setLimits();
}

test.before(async () => {
  db = database.createDatabase(path.join(root, "m361.sqlite"));
  await db.ready;
  hashedOldPassword = await PS.hashPassword(OLD_PASSWORD);
  const app = createApp({
    database: db,
    secret: process.env.JWT_SECRET,
    rateLimit: (_req, _res, next) => next(),
    resetPasswordFn: async (args) => {
      resetPasswordCalls += 1;
      return PR.resetPassword(db, args);
    },
  });
  mainServer = app.listen(0, "127.0.0.1");
  await new Promise(resolve => mainServer.once("listening", resolve));
  mainBase = `http://127.0.0.1:${mainServer.address().port}/api`;
});

test.after(async () => {
  if (mainServer) await new Promise(resolve => mainServer.close(resolve));
  if (db) await db.closeAsync().catch(() => {});
  await database.closeAsync().catch(() => {});
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test.beforeEach(resetTestState);

test("per-scope capacity blocks new rows without evicting active counters", async () => {
  setLimits({ maxRows: "2" });
  const scope = [{ scope: "password_reset_token", key: "capacity-a" }];
  assert.equal((await SRL.admitComposite(db, scope)).allowed, true);
  assert.equal((await SRL.admitComposite(db, [{ scope: "password_reset_token", key: "capacity-second" }])).allowed, true);
  const blocked = await SRL.admitComposite(db, [{ scope: "password_reset_token", key: "capacity-b" }]);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.reason, "capacity");
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM auth_rate_limits WHERE scope='password_reset_token'")).n, 2);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM auth_rate_limits WHERE scope='password_reset_ip'")).n, 0);
  // Incrementing an already-present active row is allowed even at the row cap.
  assert.equal((await SRL.admitComposite(db, scope)).allowed, true);
});

test("expired rows are reclaimed in bounded batches and capacity is recovered", async () => {
  setLimits({ maxRows: "1", cleanup: "2" });
  const now = Date.now();
  for (let i = 0; i < 5; i++) {
    await run(db, "INSERT INTO auth_rate_limits(scope,key_hash,window_start,window_ms,count,expires_at) VALUES('password_reset_token',?,?,?,1,?)", [`e${i}`.padEnd(64, "0"), now - 100000 - i, 60000, now - 1000]);
  }
  assert.equal(await SRL.cleanup(db, now), 2);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM auth_rate_limits")).n, 3);
  assert.equal(await SRL.cleanup(db, now), 2);
  assert.equal(await SRL.cleanup(db, now), 1);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM auth_rate_limits")).n, 0);

  await run(db, "INSERT INTO auth_rate_limits(scope,key_hash,window_start,window_ms,count,expires_at) VALUES('password_reset_token',?,?,?,1,?)", ["expired".padEnd(64, "0"), now - 100000, 60000, now - 1]);
  const admitted = await SRL.admitComposite(db, [{ scope: "password_reset_token", key: "after-expiry" }]);
  assert.equal(admitted.allowed, true);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM auth_rate_limits WHERE scope='password_reset_token'")).n, 1);
});

test("concurrent insertions cannot exceed the per-scope row cap", async () => {
  setLimits({ maxRows: "3" });
  const results = await Promise.all(Array.from({ length: 10 }, (_, i) =>
    SRL.admitComposite(db, [{ scope: "password_reset_token", key: `concurrent-cap-${i}` }])
  ));
  assert.equal(results.filter(result => result.allowed).length, 3);
  assert.equal(results.filter(result => result.reason === "capacity").length, 7);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM auth_rate_limits WHERE scope='password_reset_token'")).n, 3);
});

test("storage exhaustion fails closed before reset and preserves the valid token", async () => {
  setLimits({ maxRows: "1" });
  const userId = await createUser();
  const issued = await issue(userId);
  const now = Date.now();
  await run(db, "INSERT INTO auth_rate_limits(scope,key_hash,window_start,window_ms,count,expires_at) VALUES('password_reset_token',?,?,?,1,?)", ["blocking-row".padEnd(64, "0"), now, 60000, now + 60000]);
  const result = await request(mainBase, "/auth/reset-password", { token: issued.token, newPassword: NEW_PASSWORD });
  assert.equal(result.response.status, 503);
  assert.equal(resetPasswordCalls, 0);
  assert.equal((await get(db, "SELECT used_at FROM password_reset_tokens WHERE user_id=?", [userId])).used_at, null);
});

test("IPv4 normalization is exact and IPv4-mapped IPv6 collapses to IPv4", () => {
  assert.equal(SRL.normalizeIpForRateLimit("192.0.2.1"), "v4:192.0.2.1");
  assert.equal(SRL.normalizeIpForRateLimit("192.0.2.2"), "v4:192.0.2.2");
  assert.notEqual(SRL.normalizeIpForRateLimit("192.0.2.1"), SRL.normalizeIpForRateLimit("192.0.2.2"));
  assert.equal(SRL.normalizeIpForRateLimit("::ffff:192.0.2.1"), "v4:192.0.2.1");
  assert.equal(SRL.normalizeIpForRateLimit("::ffff:c000:201"), "v4:192.0.2.1");
});

test("IPv6 clients are grouped by /64 and separate prefixes remain separate", () => {
  const sameA = SRL.normalizeIpForRateLimit("2001:db8:abcd:1::1");
  const sameB = SRL.normalizeIpForRateLimit("2001:db8:abcd:1::2");
  const other = SRL.normalizeIpForRateLimit("2001:db8:abcd:2::1");
  assert.equal(sameA, "v6:2001:db8:abcd:1::/64");
  assert.equal(sameA, sameB);
  assert.notEqual(sameA, other);
});

test("reset IP admission shares one counter inside a /64 and separates other /64 prefixes", async () => {
  setLimits();
  const now = Date.now();
  for (const address of ["2001:db8:abcd:1::1", "2001:db8:abcd:1::2", "2001:db8:abcd:1::3"]) {
    const result = await SRL.admitComposite(db, [{ scope: "password_reset_ip", key: SRL.resetIpKey({ ip: address }) }], now);
    assert.equal(result.allowed, true);
  }
  const samePrefixRows = await all(db, "SELECT count FROM auth_rate_limits WHERE scope='password_reset_ip'");
  assert.equal(samePrefixRows.length, 1);
  assert.equal(samePrefixRows[0].count, 3);
  const other = await SRL.admitComposite(db, [{ scope: "password_reset_ip", key: SRL.resetIpKey({ ip: "2001:db8:abcd:2::1" }) }], now);
  assert.equal(other.allowed, true);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM auth_rate_limits WHERE scope='password_reset_ip'")).n, 2);
});

test("trusted forwarded address is used, untrusted forwarded address is ignored", async () => {
  const forwarded = "198.51.100.77";
  await run(db, "DELETE FROM auth_rate_limits");
  const untrusted = await startExtraApp({ trustProxy: 0 });
  try {
    const result = await request(untrusted.base, "/auth/reset-password", { token: "not-valid", newPassword: NEW_PASSWORD }, { "X-Forwarded-For": forwarded });
    assert.equal(result.response.status, 400);
    const row = await get(db, "SELECT key_hash FROM auth_rate_limits WHERE scope='password_reset_ip'");
    const expected = SRL.hmacKey(`password_reset_ip:${SRL.resetIpKey({ ip: "::ffff:127.0.0.1" })}`);
    assert.equal(row.key_hash, expected);
    assert.notEqual(row.key_hash, SRL.hmacKey(`password_reset_ip:${SRL.resetIpKey({ ip: forwarded })}`));
  } finally {
    await untrusted.close();
  }

  await run(db, "DELETE FROM auth_rate_limits");
  const trusted = await startExtraApp({ trustProxy: 1 });
  try {
    const result = await request(trusted.base, "/auth/reset-password", { token: "not-valid", newPassword: NEW_PASSWORD }, { "X-Forwarded-For": forwarded });
    assert.equal(result.response.status, 400);
    const row = await get(db, "SELECT key_hash FROM auth_rate_limits WHERE scope='password_reset_ip'");
    assert.equal(row.key_hash, SRL.hmacKey(`password_reset_ip:${SRL.resetIpKey({ ip: forwarded })}`));
  } finally {
    await trusted.close();
  }
});

test("reset hashing has a bounded, immediately rejecting concurrency limit", async () => {
  setLimits();
  const users = [await createUser(), await createUser()];
  const tokens = [await issue(users[0]), await issue(users[1])];
  let releaseHash;
  const slowHash = () => new Promise(resolve => { releaseHash = resolve; });
  const first = PR.resetPassword(db, { token: tokens[0].token, newPassword: NEW_PASSWORD, hashPasswordFn: slowHash });
  await waitFor(() => HASH_LIMITER.stats().active === 1);
  const second = await PR.resetPassword(db, { token: tokens[1].token, newPassword: NEW_PASSWORD, hashPasswordFn: slowHash });
  assert.equal(second.overloaded, true);
  assert.equal(second.reason, "overloaded");
  assert.equal(HASH_LIMITER.stats().active, 1);
  releaseHash("m361-placeholder-hash");
  const firstResult = await first;
  assert.equal(firstResult.ok, true);
  assert.equal(HASH_LIMITER.stats().active, 0);
});

test("a hashing exception releases the permit", async () => {
  setLimits();
  const firstUser = await createUser();
  const secondUser = await createUser();
  const firstToken = await issue(firstUser);
  const secondToken = await issue(secondUser);
  await assert.rejects(PR.resetPassword(db, {
    token: firstToken.token,
    newPassword: NEW_PASSWORD,
    hashPasswordFn: async () => { throw new Error("synthetic hash failure"); },
  }), /synthetic hash failure/);
  assert.equal(HASH_LIMITER.stats().active, 0);
  const next = await PR.resetPassword(db, {
    token: secondToken.token,
    newPassword: NEW_PASSWORD,
    hashPasswordFn: async () => "m361-placeholder-hash",
  });
  assert.equal(next.ok, true);
  assert.equal(HASH_LIMITER.stats().active, 0);
});

test("reset route maps hashing overload to a temporary generic response", async () => {
  const app = createApp({
    database: db,
    secret: process.env.JWT_SECRET,
    rateLimit: (_req, _res, next) => next(),
    resetPasswordFn: async () => ({ ok: false, reason: "overloaded", overloaded: true }),
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  try {
    const result = await request(base, "/auth/reset-password", { token: "not-valid", newPassword: NEW_PASSWORD });
    assert.equal(result.response.status, 503);
    assert.equal(result.response.headers.get("retry-after"), "1");
    assert.deepEqual(result.data, { error: "Unable to process password reset" });
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test("numeric resource configuration is strict and production HMAC validation rejects missing secrets", () => {
  const previous = process.env.AUTH_RL_MAX_ROWS_PER_SCOPE;
  process.env.AUTH_RL_MAX_ROWS_PER_SCOPE = "1e2";
  assert.throws(() => SRL.validateConfig());
  process.env.AUTH_RL_MAX_ROWS_PER_SCOPE = "0";
  assert.throws(() => SRL.validateConfig());
  process.env.AUTH_RL_MAX_ROWS_PER_SCOPE = previous;

  const base = {
    ...process.env,
    NODE_ENV: "production",
    DEPLOYMENT_ENV: "production",
    M3_TEST_SECURITY_BYPASS: "false",
    ENV_FILE: path.join(root, "absent.env"),
    JWT_SECRET: "cd".repeat(32),
    AUTH_RATE_LIMIT_HMAC_SECRET: "",
    MFA_ENCRYPTION_KEY: "ef".repeat(32),
    OAUTH_FLOW_ENCRYPTION_KEY: "56".repeat(32),
    EMAIL_OUTBOX_ENCRYPTION_KEY: "34".repeat(32),
    EMAIL_PROVIDER: "none",
  };
  const execute = (env) => spawnSync(process.execPath, ["-e", "require('./securityRateLimit').validateConfig()"], { cwd: path.resolve(__dirname, ".."), env, encoding: "utf8" });
  assert.notEqual(execute(base).status, 0);
  assert.equal(execute({ ...base, AUTH_RATE_LIMIT_HMAC_SECRET: "12".repeat(32) }).status, 0);
});
