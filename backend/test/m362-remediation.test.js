"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "m362-remediation-"));
process.env.NODE_ENV = "test";
process.env.DEPLOYMENT_ENV = "test";
process.env.M3_TEST_SECURITY_BYPASS = "false";
process.env.ENABLE_PERSISTENT_RATE_LIMITS = "true";
process.env.AUTH_RATE_LIMIT_HMAC_SECRET = "ab".repeat(32);
process.env.MFA_ENCRYPTION_KEY = "56".repeat(32);
process.env.OAUTH_FLOW_ENCRYPTION_KEY = "78".repeat(32);
process.env.EMAIL_OUTBOX_ENCRYPTION_KEY = "34".repeat(32);
process.env.EMAIL_PROVIDER = "none";
process.env.JWT_SECRET = "m362-remediation-test-secret-never-use-in-production";
process.env.DB_FILE = path.join(root, "default.sqlite");
process.env.ENV_FILE = path.join(root, "absent.env");
process.env.FRONTEND_BASE_URL = "http://localhost:5173";
delete process.env.MAX_CONCURRENT_SESSIONS;

const database = require("../db");
const { all, get, run } = require("../sqlite");
const SRL = require("../securityRateLimit");
const AS = require("../authSessions");

let db;
let userSeq = 0;

function setRateLimits({ maxRows = "20000", cleanup = "500", max = "100", window = "60000" } = {}) {
  process.env.AUTH_RL_MAX_ROWS_PER_SCOPE = maxRows;
  process.env.AUTH_RL_CLEANUP_BATCH_SIZE = cleanup;
  process.env.AUTH_RL_PASSWORD_RESET_MAX = max;
  process.env.AUTH_RL_PASSWORD_RESET_WINDOW_MS = window;
}

async function resetRateLimits() {
  await run(db, "DELETE FROM auth_rate_limits");
  setRateLimits();
}

async function countRows(scope = null) {
  return scope
    ? (await get(db, "SELECT COUNT(*) AS n FROM auth_rate_limits WHERE scope=?", [scope])).n
    : (await get(db, "SELECT COUNT(*) AS n FROM auth_rate_limits")).n;
}

async function createUser() {
  const email = `m362-user-${++userSeq}@example.test`;
  const insert = await run(db, "INSERT INTO users(name,email,password,password_hash,role,status,email_verified) VALUES('M362 User',?,?,?,'customer','active',1)", [email, email, email]);
  return { id: insert.lastID, email, role: "customer", status: "active" };
}

function reqStub() {
  return {
    ip: "127.0.0.1",
    get(name) {
      return name === "user-agent" ? "M362 Test Agent" : undefined;
    },
  };
}

async function insertActiveSession(userId, id, ageMs) {
  const created = new Date(Date.now() - ageMs).toISOString();
  await run(
    db,
    "INSERT INTO sessions(id,user_id,refresh_token_hash,csrf_token,created_at,last_used_at,expires_at) VALUES(?,?,?,?,?,?,?)",
    [id, userId, id.padEnd(64, "r").slice(0, 64), `csrf-${id}`, created, created, new Date(Date.now() + 86_400_000).toISOString()]
  );
}

test.before(async () => {
  db = database.createDatabase(path.join(root, "m362.sqlite"));
  await db.ready;
});

test.after(async () => {
  if (db) await db.closeAsync().catch(() => {});
  await database.closeAsync().catch(() => {});
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test.beforeEach(async () => {
  delete process.env.MAX_CONCURRENT_SESSIONS;
  await run(db, "DELETE FROM session_refresh_tokens");
  await run(db, "DELETE FROM sessions");
  await resetRateLimits();
});

test("legacy increment blocks a new row at capacity but increments an active row", async () => {
  setRateLimits({ maxRows: "2" });
  const scope = "password_reset_token";

  const first = await SRL.increment(db, { scope, key: "legacy-a" });
  const second = await SRL.increment(db, { scope, key: "legacy-b" });
  assert.equal(first.allowed, true);
  assert.equal(first.count, 1);
  assert.equal(second.allowed, true);
  assert.equal(await countRows(scope), 2);

  const blocked = await SRL.increment(db, { scope, key: "legacy-c" });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.reason, "capacity");
  // Capacity failures report the scope's current occupancy, not a meaningless zero.
  assert.equal(blocked.count, 2);
  assert.equal(blocked.max, 2);
  assert.equal(await countRows(scope), 2);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM auth_rate_limits WHERE scope=? AND key_hash=?", [scope, SRL.hmacKey(`${scope}:legacy-c`)])).n, 0);

  const atCapacity = await SRL.increment(db, { scope, key: "legacy-a" });
  assert.equal(atCapacity.allowed, true);
  assert.equal(atCapacity.count, 2);
  assert.equal(await countRows(scope), 2);
});

test("legacy increment still denies attempts above the rate threshold", async () => {
  setRateLimits({ maxRows: "10", max: "2" });
  const scope = "password_reset_token";
  assert.equal((await SRL.increment(db, { scope, key: "threshold" })).allowed, true);
  assert.equal((await SRL.increment(db, { scope, key: "threshold" })).allowed, true);
  const blocked = await SRL.increment(db, { scope, key: "threshold" });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.reason, "rate_limit");
  assert.equal(blocked.count, 2);
  assert.equal(await countRows(scope), 1);
});

test("concurrent legacy increments cannot exceed the per-scope row cap", async () => {
  setRateLimits({ maxRows: "3" });
  const scope = "password_reset_token";
  const results = await Promise.all(Array.from({ length: 12 }, (_, i) =>
    SRL.increment(db, { scope, key: `legacy-concurrent-${i}` })
  ));
  assert.equal(results.filter(result => result.allowed).length, 3);
  assert.equal(results.filter(result => result.reason === "capacity").length, 9);
  assert.equal(await countRows(scope), 3);
});

test("legacy composite admission is atomic and all-or-nothing at capacity", async () => {
  setRateLimits({ maxRows: "1" });
  const scope = "password_reset_token";

  const blocked = await SRL.incrementComposite(db, [
    { scope, key: "composite-a" },
    { scope, key: "composite-b" },
  ]);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.reason, "capacity");
  assert.equal(await countRows(scope), 0);

  const first = await SRL.incrementComposite(db, [{ scope, key: "composite-a" }]);
  assert.equal(first.allowed, true);
  assert.equal(first.scopes[0].count, 1);
  const atCapacity = await SRL.incrementComposite(db, [{ scope, key: "composite-a" }]);
  assert.equal(atCapacity.allowed, true);
  assert.equal(atCapacity.scopes[0].count, 2);
  assert.equal(await countRows(scope), 1);
});

test("legacy composite rollback leaves no partial counter rows", async () => {
  setRateLimits({ maxRows: "10" });
  const failingScope = "password_reset_token";
  const failingKey = "rollback-fail";
  const failingHash = SRL.hmacKey(`${failingScope}:${failingKey}`);
  await run(db, `CREATE TRIGGER m362_rollback_guard BEFORE INSERT ON auth_rate_limits WHEN NEW.scope='${failingScope}' AND NEW.key_hash='${failingHash}' BEGIN SELECT RAISE(ABORT, 'synthetic rollback'); END`);
  try {
    await assert.rejects(
      SRL.incrementComposite(db, [
        { scope: "ip", key: "rollback-ok" },
        { scope: failingScope, key: failingKey },
      ]),
      /synthetic rollback/
    );
    assert.equal(await countRows(), 0);
  } finally {
    await run(db, "DROP TRIGGER IF EXISTS m362_rollback_guard");
  }
});

test("capacity reclamation is rolled back when admission later fails", async () => {
  setRateLimits({ maxRows: "1", cleanup: "10" });
  const scope = "password_reset_token";
  const now = Date.now();
  const expiredKey = "expired-rollback".padEnd(64, "0");
  await run(
    db,
    "INSERT INTO auth_rate_limits(scope,key_hash,window_start,window_ms,count,expires_at) VALUES(?,?,?,?,1,?)",
    [scope, expiredKey, now - 100000, 60000, now - 1]
  );
  const failingKey = "rollback-after-cleanup";
  const failingHash = SRL.hmacKey(`${scope}:${failingKey}`);
  await run(db, `CREATE TRIGGER m362_cleanup_rollback BEFORE INSERT ON auth_rate_limits WHEN NEW.scope='${scope}' AND NEW.key_hash='${failingHash}' BEGIN SELECT RAISE(ABORT, 'synthetic post-cleanup failure'); END`);
  try {
    await assert.rejects(
      SRL.admitComposite(db, [{ scope, key: failingKey }], now),
      /synthetic post-cleanup failure/
    );
    // The expired row was deleted inside the transaction and then restored by the
    // rollback; capacity reclamation must never destroy state on a failed write.
    assert.equal((await get(db, "SELECT COUNT(*) AS n FROM auth_rate_limits WHERE scope=?", [scope])).n, 1);
    assert.equal((await get(db, "SELECT COUNT(*) AS n FROM auth_rate_limits WHERE scope=? AND key_hash=?", [scope, expiredKey])).n, 1);
  } finally {
    await run(db, "DROP TRIGGER IF EXISTS m362_cleanup_rollback");
  }
});

test("expired-only reclamation keeps active legacy counters", async () => {
  setRateLimits({ maxRows: "1", cleanup: "10" });
  const scope = "password_reset_token";
  const now = Date.now();
  await run(
    db,
    "INSERT INTO auth_rate_limits(scope,key_hash,window_start,window_ms,count,expires_at) VALUES(?,?,?,?,1,?)",
    [scope, "expired".padEnd(64, "0"), now - 100000, 60000, now - 1]
  );

  const admitted = await SRL.increment(db, { scope, key: "after-expiry" });
  assert.equal(admitted.allowed, true);
  assert.equal(await countRows(scope), 1);

  const blocked = await SRL.increment(db, { scope, key: "another-new-key" });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.reason, "capacity");
  assert.equal(await countRows(scope), 1);
});

test("per-scope capacity remains isolated between legacy increments", async () => {
  setRateLimits({ maxRows: "1" });
  assert.equal((await SRL.increment(db, { scope: "password_reset_token", key: "isolated-a" })).allowed, true);
  assert.equal((await SRL.increment(db, { scope: "password_reset_token", key: "isolated-b" })).reason, "capacity");
  assert.equal((await SRL.increment(db, { scope: "password_reset_ip", key: "isolated-c" })).allowed, true);
  assert.equal(await countRows("password_reset_token"), 1);
  assert.equal(await countRows("password_reset_ip"), 1);
});

test("legacy increment stores HMAC-derived keys, not raw identifiers", async () => {
  setRateLimits();
  const scope = "password_reset_token";
  const key = "raw-key-that-must-not-be-stored";
  await SRL.increment(db, { scope, key });
  const row = await get(db, "SELECT key_hash FROM auth_rate_limits WHERE scope=?", [scope]);
  assert.match(row.key_hash, /^[0-9a-f]{64}$/);
  assert.equal(row.key_hash, SRL.hmacKey(`${scope}:${key}`));
  assert.equal(row.key_hash.includes(key), false);
});

test("MAX_CONCURRENT_SESSIONS parses only strict bounded decimal integers", () => {
  assert.equal(AS.parseMaxConcurrentSessions(undefined), 5);
  assert.equal(AS.parseMaxConcurrentSessions("1"), 1);
  assert.equal(AS.parseMaxConcurrentSessions("100"), 100);
  for (const raw of ["", "abc", "5.5", "-1", "0", "+5", " 5", "5 ", "1e2", "101", "9007199254740993"]) {
    assert.throws(() => AS.parseMaxConcurrentSessions(raw), /MAX_CONCURRENT_SESSIONS/);
  }
});

test("the default concurrent-session limit revokes the oldest active session", async () => {
  delete process.env.MAX_CONCURRENT_SESSIONS;
  const user = await createUser();
  for (let i = 0; i < 5; i += 1) await insertActiveSession(user.id, `default-session-${i}`, (5 - i) * 1000);

  const created = await AS.createSessionInTransaction(db, user, reqStub(), process.env.JWT_SECRET);
  assert.ok(created.refresh);

  const active = await all(db, "SELECT id FROM sessions WHERE user_id=? AND revoked_at IS NULL", [user.id]);
  assert.equal(active.length, 5);
  const revoked = await all(db, "SELECT id FROM sessions WHERE user_id=? AND revoked_at IS NOT NULL", [user.id]);
  assert.deepEqual(revoked.map(row => row.id), ["default-session-0"]);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM sessions WHERE user_id=?", [user.id])).n, 6);
});

test("a configured concurrent-session limit is enforced and malformed values fail closed", async () => {
  process.env.MAX_CONCURRENT_SESSIONS = "2";
  const user = await createUser();
  for (let i = 0; i < 3; i += 1) await insertActiveSession(user.id, `limited-session-${i}`, (3 - i) * 1000);

  await AS.createSessionInTransaction(db, user, reqStub(), process.env.JWT_SECRET);
  const active = await all(db, "SELECT id FROM sessions WHERE user_id=? AND revoked_at IS NULL", [user.id]);
  assert.equal(active.length, 2);
  const revoked = await all(db, "SELECT id FROM sessions WHERE user_id=? AND revoked_at IS NOT NULL ORDER BY id", [user.id]);
  assert.deepEqual(revoked.map(row => row.id), ["limited-session-0", "limited-session-1"]);

  const before = (await get(db, "SELECT COUNT(*) AS n FROM sessions WHERE user_id=?", [user.id])).n;
  process.env.MAX_CONCURRENT_SESSIONS = "abc";
  await assert.rejects(
    AS.createSessionInTransaction(db, user, reqStub(), process.env.JWT_SECRET),
    /MAX_CONCURRENT_SESSIONS/
  );
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM sessions WHERE user_id=?", [user.id])).n, before);

  process.env.MAX_CONCURRENT_SESSIONS = "";
  assert.throws(() => AS.validateConfig(), /MAX_CONCURRENT_SESSIONS/);
});

test("startup session-limit validation rejects malformed values and accepts defaults", () => {
  const check = (value) => spawnSync(
    process.execPath,
    ["-e", "require('./authSessions').validateConfig()"],
    { cwd: path.resolve(__dirname, ".."), env: { ...process.env, MAX_CONCURRENT_SESSIONS: value }, encoding: "utf8" }
  );
  assert.notEqual(check("abc").status, 0);
  assert.notEqual(check("").status, 0);
  assert.notEqual(check("0").status, 0);
  assert.notEqual(check("5.5").status, 0);
  assert.notEqual(check("101").status, 0);
  assert.equal(check("5").status, 0);
});
