"use strict";
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-mfa-blockers-"));
Object.assign(process.env, {
  NODE_ENV: "test", DEPLOYMENT_ENV: "test", M3_TEST_SECURITY_BYPASS: "false",
  DB_FILE: path.join(root, "default.sqlite"), ENV_FILE: path.join(root, "absent.env"),
  JWT_SECRET: "test-only-mfa-blockers-secret-12345678901234567890",
  MFA_ENCRYPTION_KEY: "56".repeat(32), OAUTH_FLOW_ENCRYPTION_KEY: "78".repeat(32),
  ENABLE_PERSISTENT_RATE_LIMITS: "false", AUTH_RATE_LIMIT_MAX: "1000",
});
const database = require("../db");
const { createApp } = require("../index");
const { get, run, transaction } = require("../sqlite");
const S = require("../authSessions");
const PS = require("../passwordService");
const MFA = require("../mfaService");
const password = "test-only-strong-password-12345";
const flows = new Map();
const google = {
  async generateCodeVerifierAsync() { return { codeVerifier: "test-verifier", codeChallenge: "test-challenge" }; },
  generateAuthUrl(options) {
    flows.set(options.state, { nonce: options.nonce });
    return "https://accounts.google.test/?state=" + encodeURIComponent(options.state);
  },
  async getToken({ code }) { return { tokens: { id_token: code } }; },
  async verifyIdToken({ idToken }) { return { getPayload: () => flows.get(idToken)?.identity }; },
};

// PostgreSQL is opt-in and must be a loopback administrator of an isolated
// test cluster. Each run creates and removes only its uniquely named database.
const pgUrl = process.env.FARMER_MFA_PG_TEST_ADMIN_URL;
if (pgUrl) {
  const parsed = new URL(pgUrl);
  if (!["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname) || parsed.pathname !== "/postgres")
    throw new Error("PostgreSQL tests require a loopback postgres admin URL");
}

function suite(label, usePostgres) {
  let db, server, base, admin, dbName;
  const reqFixture = { get: () => "local test", ip: "127.0.0.1", socket: { remoteAddress: "127.0.0.1" } };
  before(async () => {
    if (usePostgres) {
      const { Pool } = require("pg");
      admin = new Pool({ connectionString: pgUrl, ssl: false });
      dbName = "farmer_mfa_test_" + crypto.randomBytes(8).toString("hex");
      await admin.query(`CREATE DATABASE "${dbName}"`);
      const url = new URL(pgUrl);
      url.pathname = "/" + dbName;
      const env = { ...process.env, DATABASE_CLIENT: "postgres", DATABASE_SSL: "disable", DATABASE_URL: url.toString() };
      const result = await require("../postgres/migrationRunner").runPostgresMigrations({ env });
      assert.ok(result.applied.some(m => m.version === 14), "migration 0014 applied");
      db = require("../databaseHandle").createDatabaseHandle({ env });
    } else {
      db = database.createDatabase(path.join(root, "test.sqlite"));
      await db.ready;
    }
    server = createApp({ database: db, secret: process.env.JWT_SECRET, googleClient: google,
      rateLimit: (_req, _res, next) => next() }).listen(0, "127.0.0.1");
    await new Promise(resolve => server.once("listening", resolve));
    base = `http://127.0.0.1:${server.address().port}/api`;
  });
  after(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    if (db?.closeAsync) await db.closeAsync();
    if (admin) {
      try { if (dbName) await admin.query(`DROP DATABASE IF EXISTS "${dbName}"`); }
      finally { await admin.end(); }
    }
  });
  async function request(route, { token, session, cookie, body, method = "GET" } = {}) {
    const headers = {};
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (token) headers.Authorization = "Bearer " + token;
    if (session) {
      headers.Cookie = `fs_refresh=${session.refresh}; fs_csrf=${session.csrf}`;
      headers["X-CSRF-Token"] = session.csrf;
    }
    if (cookie) headers.Cookie = cookie;
    const response = await fetch(base + route, { method, headers, redirect: "manual",
      body: body === undefined ? undefined : JSON.stringify(body) });
    let data = {};
    try { data = await response.json(); } catch {}
    return { response, data };
  }
  async function seed(email, verified = false) {
    const hash = await PS.hashPassword(password);
    const row = await run(db, "INSERT INTO users(name,email,password,password_hash,role,status,email_verified) VALUES(?,?,?,?,'customer','active',?) RETURNING id",
      ["Original name", email, hash, hash, verified]);
    return row.lastID;
  }
  async function sessionFor(id) {
    return transaction(db, async tx => S.createSessionInTransaction(tx || db,
      await get(tx || db, "SELECT * FROM users WHERE id=?", [id]), reqFixture, process.env.JWT_SECRET));
  }
  async function begin() {
    const start = await request("/auth/google/start", { method: "POST", body: {} });
    assert.equal(start.response.status, 200);
    const state = new URL(start.data.url).searchParams.get("state");
    const cookie = start.response.headers.getSetCookie().find(s => s.startsWith("fs_oauth_state_")).split(";")[0];
    return { state, cookie };
  }
  async function callback(flow, email, sub, extra = {}) {
    flows.get(flow.state).identity = { nonce: flows.get(flow.state).nonce, email, sub, email_verified: true, ...extra };
    return request(`/auth/google/callback?state=${encodeURIComponent(flow.state)}&code=${encodeURIComponent(flow.state)}`, { cookie: flow.cookie });
  }
  test(label + " pending registration loses attacker credentials and sessions", async () => {
    const id = await seed("pending@gmail.com");
    const old = await sessionFor(id);
    const before = await get(db, "SELECT password_hash FROM users WHERE id=?", [id]);
    const reset = await require("../passwordRecovery").issueResetToken(db, { userId: id });
    const result = await callback(await begin(), "pending@gmail.com", "pending-sub");
    assert.match(result.response.headers.get("location"), /google=success/);
    const account = await get(db, "SELECT * FROM users WHERE id=?", [id]);
    assert.equal(account.google_sub, "pending-sub");
    assert.ok(account.email_verified && !account.password_hash);
    assert.equal(account.name, "Original name");
    assert.equal((await request("/auth/login", { method: "POST", body: { email: "pending@gmail.com", password } })).response.status, 401);
    assert.equal((await request("/auth/me", { token: old.response.accessToken })).response.status, 401);
    assert.notEqual((await request("/auth/refresh", { method: "POST", body: {}, session: old })).response.status, 200);
    assert.equal((await request("/auth/reset-password", { method: "POST", body: {
      token: reset.token, newPassword: "attacker-new-password-123456" } })).response.status, 400);
    await assert.rejects(transaction(db, async tx => S.createSessionInTransaction(tx || db, { id }, reqFixture,
      process.env.JWT_SECRET, { expectedPasswordHash: before.password_hash })));
  });
  test(label + " verified and non-authoritative email accounts cannot be silently linked", async () => {
    const verified = await seed("verified@gmail.com", true);
    const pending = await seed("external@example.test");
    for (const [id, email, sub] of [[verified, "verified@gmail.com", "verified-sub"], [pending, "external@example.test", "external-sub"]]) {
      const result = await callback(await begin(), email, sub);
      assert.match(result.response.headers.get("location"), /link_from_account_settings/);
      const row = await get(db, "SELECT google_sub,password_hash FROM users WHERE id=?", [id]);
      assert.ok(!row.google_sub && row.password_hash);
    }
  });
  test(label + " explicit linking requires password and CSRF and revokes the old session", async () => {
    const id = await seed("explicit@gmail.com", true), session = await sessionFor(id);
    const token = session.response.accessToken;
    const start = body => request("/auth/google/link/start", { method: "POST", token, session, body });
    assert.equal((await request("/auth/google/link/start", { method: "POST", token, body: { currentPassword: password } })).response.status, 403);
    assert.equal((await start({ currentPassword: "wrong" })).response.status, 403);
    const result = await start({ currentPassword: password });
    assert.equal(result.response.status, 200);
    const state = new URL(result.data.url).searchParams.get("state");
    const cookie = result.response.headers.getSetCookie().find(s => s.startsWith("fs_oauth_state_")).split(";")[0];
    const linked = await callback({ state, cookie }, "explicit@gmail.com", "explicit-sub");
    assert.match(linked.response.headers.get("location"), /linked=1/);
    assert.equal((await request("/auth/me", { token })).response.status, 401);
    assert.notEqual((await request("/auth/refresh", { method: "POST", session, body: {} })).response.status, 200);
    const secondId = await seed("other-explicit@gmail.com", true), second = await sessionFor(secondId);
    const other = await request("/auth/google/link/start", { method: "POST", token: second.response.accessToken,
      session: second, body: { currentPassword: password } });
    assert.equal(other.response.status, 200);
    const otherState = new URL(other.data.url).searchParams.get("state");
    const otherCookie = other.response.headers.getSetCookie().find(s => s.startsWith("fs_oauth_state_")).split(";")[0];
    const collision = await callback({ state: otherState, cookie: otherCookie }, "explicit@gmail.com", "explicit-sub");
    assert.match(collision.response.headers.get("location"), /account_already_linked/);
    assert.equal((await get(db, "SELECT google_sub FROM users WHERE id=?", [secondId])).google_sub, null);
    const linkedSession = await sessionFor(id);
    const unlink = await request("/auth/google/link", { method: "DELETE", token: linkedSession.response.accessToken, session: linkedSession });
    assert.equal(unlink.response.status, 200);
    assert.equal((await request("/auth/me", { token: linkedSession.response.accessToken })).response.status, 401);
  });
  test(label + " verified owner can establish a new password through email reset", async () => {
    const id = await seed("new-password@gmail.com"), old = await sessionFor(id);
    const linked = await callback(await begin(), "new-password@gmail.com", "new-password-sub");
    assert.match(linked.response.headers.get("location"), /google=success/);
    const { token } = await require("../passwordRecovery").issueResetToken(db, { userId: id });
    const newPassword = "new-owner-password-123456789";
    const reset = await request("/auth/reset-password", { method: "POST", body: { token, newPassword } });
    assert.equal(reset.response.status, 200);
    assert.equal((await request("/auth/login", { method: "POST", body: { email: "new-password@gmail.com", password: newPassword } })).response.status, 200);
    assert.equal((await request("/auth/me", { token: old.response.accessToken })).response.status, 401);
  });
  test(label + " password change rotates the current session and revokes every old session", async () => {
    const id = await seed("password-rotation@gmail.com", true);
    const current = await sessionFor(id), other = await sessionFor(id);
    const changed = await request("/auth/password", { method: "POST", token: current.response.accessToken, session: current,
      body: { currentPassword: password, newPassword: "rotated-owner-password-123456" } });
    assert.equal(changed.response.status, 200);
    for (const old of [current, other]) {
      assert.equal((await request("/auth/me", { token: old.response.accessToken })).response.status, 401);
      assert.notEqual((await request("/auth/refresh", { method: "POST", session: old, body: {} })).response.status, 200);
    }
    assert.equal((await request("/auth/me", { token: changed.data.accessToken })).response.status, 200);
  });
  test(label + " concurrent callbacks cannot attach one subject to two accounts", async () => {
    const ids = [await seed("race-one@gmail.com"), await seed("race-two@gmail.com")];
    const attempts = await Promise.all([begin(), begin()]);
    const results = await Promise.all(attempts.map((flow, i) => callback(flow, ["race-one@gmail.com", "race-two@gmail.com"][i], "shared-sub")));
    assert.ok(results.some(r => /google=success/.test(r.response.headers.get("location"))));
    const count = await get(db, "SELECT COUNT(*) AS n FROM users WHERE google_sub=?", ["shared-sub"]);
    assert.equal(Number(count.n), 1);
    const rows = await Promise.all(ids.map(id => get(db, "SELECT google_sub,password_hash FROM users WHERE id=?", [id])));
    assert.ok(rows.filter(row => !row.google_sub).every(row => row.password_hash));
  });
  test(label + " a failed security event rolls back linking and session revocation", async () => {
    const id = await seed("rollback@gmail.com"), old = await sessionFor(id);
    if (usePostgres) {
      await run(db, `CREATE FUNCTION test_fail_link_event() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF NEW.event_type='google_linked' THEN RAISE EXCEPTION 'test failure'; END IF; RETURN NEW; END $$`);
      await run(db, "CREATE TRIGGER test_fail_link_event BEFORE INSERT ON security_events FOR EACH ROW EXECUTE FUNCTION test_fail_link_event()");
    } else {
      await run(db, "CREATE TRIGGER test_fail_link_event BEFORE INSERT ON security_events WHEN NEW.event_type='google_linked' BEGIN SELECT RAISE(ABORT,'test failure'); END");
    }
    try {
      const result = await callback(await begin(), "rollback@gmail.com", "rollback-sub");
      assert.match(result.response.headers.get("location"), /google_signin_failed/);
      const row = await get(db, "SELECT google_sub,password_hash,email_verified FROM users WHERE id=?", [id]);
      assert.ok(!row.google_sub && row.password_hash && !row.email_verified);
      assert.equal((await request("/auth/me", { token: old.response.accessToken })).response.status, 200);
    } finally {
      await run(db, usePostgres ? "DROP TRIGGER test_fail_link_event ON security_events" : "DROP TRIGGER test_fail_link_event");
      if (usePostgres) await run(db, "DROP FUNCTION test_fail_link_event()");
    }
  });
  test(label + " concurrent MFA enrollment, refresh and recovery regeneration", async () => {
    const id = await seed("mfa-concurrent@gmail.com", true);
    const session = await sessionFor(id);
    const token = session.response.accessToken;
    const setup = await request("/auth/mfa/setup", { method: "POST", token, session, body: { currentPassword: password } });
    assert.equal(setup.response.status, 200);
    const enable = () => request("/auth/mfa/verify-enable", { method: "POST", token, session, body: { code: MFA.totpCode(setup.data.secret) } });
    const [one, two, refresh] = await Promise.all([enable(), enable(), request("/auth/refresh", { method: "POST", session, body: {} })]);
    const winner = [one, two].find(r => r.response.status === 200);
    assert.ok(winner);
    assert.equal([one, two].filter(r => r.response.status === 200).length, 1);
    assert.equal((await request("/auth/me", { token })).response.status, 401);
    if (refresh.response.status === 200) assert.equal((await request("/auth/me", { token: refresh.data.accessToken })).response.status, 401);
    const login = await request("/auth/login", { method: "POST", body: { email: "mfa-concurrent@gmail.com", password } });
    assert.equal(login.response.status, 200, "password login must return an MFA challenge");
    assert.ok(login.data.challengeToken, "password login must issue a challenge");
    const verified = await request("/auth/mfa/verify-login", { method: "POST", body: {
      challengeToken: login.data.challengeToken, recoveryCode: winner.data.recoveryCodes[0] } });
    assert.equal(verified.response.status, 200);
    const cookies = verified.response.headers.getSetCookie();
    const cookieValue = name => cookies.find(c => c.startsWith(name + "=")).split(";")[0].slice(name.length + 1);
    const active = { refresh: cookieValue("fs_refresh"), csrf: cookieValue("fs_csrf") };
    const regenerate = recoveryCode => request("/auth/mfa/recovery-codes/regenerate", {
      method: "POST", token: verified.data.accessToken, session: active, body: { recoveryCode } });
    const race = await Promise.all(winner.data.recoveryCodes.slice(1, 3).map(regenerate));
    assert.deepEqual(race.map(r => r.response.status).sort(), [200, 400]);
    assert.equal((await regenerate(winner.data.recoveryCodes[3])).response.status, 400);
  });
  test(label + " enrollment security-event failure rolls back MFA and revocation", async () => {
    const id = await seed("enroll-rollback@gmail.com", true), session = await sessionFor(id);
    const token = session.response.accessToken;
    const setup = await request("/auth/mfa/setup", { method: "POST", token, session, body: { currentPassword: password } });
    assert.equal(setup.response.status, 200);
    if (usePostgres) {
      await run(db, `CREATE FUNCTION test_fail_enroll_event() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF NEW.event_type='mfa_enrolled' THEN RAISE EXCEPTION 'test failure'; END IF; RETURN NEW; END $$`);
      await run(db, "CREATE TRIGGER test_fail_enroll_event BEFORE INSERT ON security_events FOR EACH ROW EXECUTE FUNCTION test_fail_enroll_event()");
    } else {
      await run(db, "CREATE TRIGGER test_fail_enroll_event BEFORE INSERT ON security_events WHEN NEW.event_type='mfa_enrolled' BEGIN SELECT RAISE(ABORT,'test failure'); END");
    }
    try {
      const failed = await request("/auth/mfa/verify-enable", { method: "POST", token, session, body: { code: MFA.totpCode(setup.data.secret) } });
      assert.equal(failed.response.status, 500);
      const row = await get(db, "SELECT mfa_enabled,mfa_recovery_codes_json FROM users WHERE id=?", [id]);
      assert.ok(!row.mfa_enabled && !row.mfa_recovery_codes_json);
      assert.equal((await request("/auth/me", { token })).response.status, 200);
    } finally {
      await run(db, usePostgres ? "DROP TRIGGER test_fail_enroll_event ON security_events" : "DROP TRIGGER test_fail_enroll_event");
      if (usePostgres) await run(db, "DROP FUNCTION test_fail_enroll_event()");
    }
  });
}
suite("SQLite", false);
if (pgUrl) suite("PostgreSQL", true);
after(async () => {
  await database.closeAsync().catch(() => {});
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
