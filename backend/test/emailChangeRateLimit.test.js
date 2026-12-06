const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "email-change-rate-limit-"));
process.env.NODE_ENV = "test";
process.env.DEPLOYMENT_ENV = "test";
process.env.M3_TEST_SECURITY_BYPASS = "true";
process.env.ENABLE_PERSISTENT_RATE_LIMITS = "true";
process.env.AUTH_RL_EMAIL_CHANGE_ACCOUNT_MAX = "2";
process.env.AUTH_RL_EMAIL_CHANGE_ACCOUNT_WINDOW_MS = "60000";
process.env.AUTH_RL_EMAIL_CHANGE_IP_MAX = "20";
process.env.AUTH_RL_EMAIL_CHANGE_IP_WINDOW_MS = "60000";
process.env.AUTH_RL_SIGNUP_MAX = "1000";
process.env.JWT_SECRET = "email-change-rate-limit-tests-not-a-secret-123456";
process.env.OAUTH_FLOW_ENCRYPTION_KEY = "79".repeat(32);
process.env.EMAIL_OUTBOX_ENCRYPTION_KEY = "7a".repeat(32);
process.env.DB_FILE = path.join(temp, "test.sqlite");
process.env.ENV_FILE = path.join(temp, "missing.env");

const db = require("../db");
const { createApp } = require("../index");
const { get, all, run } = require("../sqlite");
const SRL = require("../securityRateLimit");
const PS = require("../passwordService");

function jar() {
  return { values: {}, header() { return Object.entries(this.values).map(([k, v]) => `${k}=${v}`).join("; "); }, capture(h) {
    for (const m of h.matchAll(/(?:^|,\s*)([^=;,\s]+)=([^;]*)/g)) if (m[1].startsWith("fs_")) this.values[m[1]] = m[2];
  } };
}
async function server(t, options = {}) {
  await db.ready;
  const app = createApp({ database: db, secret: process.env.JWT_SECRET, allowedOrigins: ["http://localhost:5173"], trustProxy: 1, ...options });
  const instance = app.listen(0, "127.0.0.1");
  await new Promise(resolve => instance.once("listening", resolve));
  t.after(() => new Promise(resolve => instance.close(resolve)));
  return `http://127.0.0.1:${instance.address().port}/api`;
}
async function request(base, url, { method = "GET", body, token, cookies, ip = "198.51.100.10", csrf = true } = {}) {
  const headers = { "X-Forwarded-For": ip };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (token) headers.Authorization = `Bearer ${token}`;
  if (cookies?.header()) headers.Cookie = cookies.header();
  if (csrf && cookies?.values.fs_csrf) headers["X-CSRF-Token"] = decodeURIComponent(cookies.values.fs_csrf);
  const response = await fetch(`${base}${url}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const setCookie = response.headers.get("set-cookie");
  if (setCookie && cookies) cookies.capture(setCookie);
  let data = {};
  try { data = await response.json(); } catch {}
  return { response, data };
}
async function makeUser(base, suffix) {
  // Keep test accounts isolated from the signup limiter, which is not under test here.
  await run(db, "DELETE FROM auth_rate_limits WHERE scope='signup'");
  const cookies = jar();
  const created = await request(base, "/auth/signup", { method: "POST", cookies, body: { name: `Limit ${suffix}`, email: `${suffix}@example.test`, password: "password-1234567890" } });
  assert.equal(created.response.status, 201, JSON.stringify(created.data));
  const row = await get(db, "SELECT id FROM users WHERE email=?", [`${suffix}@example.test`]);
  await run(db, "UPDATE users SET email_verified=1,email_verified_at=CURRENT_TIMESTAMP WHERE id=?", [row.id]);
  return { id: row.id, token: created.data.accessToken, cookies, email: `${suffix}@example.test` };
}
async function emailChange(base, user, { newEmail, ip, csrf = true, token = user.token, cookies = user.cookies } = {}) {
  return request(base, "/auth/email-change", { method: "POST", token, cookies, csrf, ip, body: { newEmail, currentPassword: "password-1234567890" } });
}
async function clearEmailLimits() {
  await db.ready;
  await run(db, "DELETE FROM auth_rate_limits WHERE scope IN ('email_change_account','email_change_ip')");
}
function setMax(scope, max) { process.env[`AUTH_RL_EMAIL_CHANGE_${scope}_MAX`] = String(max); }

test("email-change rate limit configuration has dedicated bounded scopes", () => {
  assert.deepEqual(SRL.threshold("email_change_account"), { max: 2, windowMs: 60000 });
  assert.deepEqual(SRL.threshold("email_change_ip"), { max: 20, windowMs: 60000 });
  process.env.AUTH_RL_EMAIL_CHANGE_ACCOUNT_MAX = "0";
  assert.throws(() => SRL.validateConfig(), /AUTH_RL_EMAIL_CHANGE_ACCOUNT_MAX/);
  process.env.AUTH_RL_EMAIL_CHANGE_ACCOUNT_MAX = "2";
});

test("normal email-change request passes and preserves existing flow", async t => {
  await clearEmailLimits(); const base = await server(t); const user = await makeUser(base, "normal-limit");
  const beforeOutbox = (await get(db, "SELECT COUNT(*) AS c FROM email_outbox")).c;
  const result = await emailChange(base, user, { newEmail: "normal-new@example.test" });
  assert.equal(result.response.status, 200);
  assert.equal((await get(db, "SELECT pending_email FROM users WHERE id=?", [user.id])).pending_email, "normal-new@example.test");
  assert.equal((await get(db, "SELECT COUNT(*) AS c FROM email_outbox")).c, beforeOutbox + 2);
});

test("account limit blocks repeated attempts before password verification or side effects", async t => {
  await clearEmailLimits(); setMax("ACCOUNT", 2); const base = await server(t); const user = await makeUser(base, "account-limit");
  assert.equal((await emailChange(base, user, { newEmail: "one@example.test" })).response.status, 200);
  assert.equal((await emailChange(base, user, { newEmail: "two@example.test" })).response.status, 200);
  const before = await get(db, "SELECT pending_email FROM users WHERE id=?", [user.id]);
  const beforeOutbox = (await get(db, "SELECT COUNT(*) AS c FROM email_outbox")).c;
  const beforeSessions = (await get(db, "SELECT COUNT(*) AS c FROM sessions WHERE user_id=?", [user.id])).c;
  let verifyCalls = 0; const original = PS.verifyPassword; PS.verifyPassword = async (...args) => { verifyCalls++; return original(...args); };
  try {
    const blocked = await emailChange(base, user, { newEmail: "blocked@example.test" });
    assert.equal(blocked.response.status, 429);
    assert.match(blocked.response.headers.get("retry-after"), /^\d+$/);
    assert.deepEqual(blocked.data, { error: "Too many requests. Try again later." });
  } finally { PS.verifyPassword = original; }
  assert.equal(verifyCalls, 0);
  assert.deepEqual(await get(db, "SELECT pending_email FROM users WHERE id=?", [user.id]), before);
  assert.equal((await get(db, "SELECT COUNT(*) AS c FROM email_outbox")).c, beforeOutbox);
  assert.equal((await get(db, "SELECT COUNT(*) AS c FROM sessions WHERE user_id=?", [user.id])).c, beforeSessions);
});

test("IP limit applies across different accounts and ignores request variation", async t => {
  await clearEmailLimits(); setMax("ACCOUNT", 20); setMax("IP", 2); const base = await server(t);
  const a = await makeUser(base, "ip-first"), b = await makeUser(base, "ip-second");
  assert.equal((await emailChange(base, a, { newEmail: "ip-a@example.test", ip: "198.51.100.22" })).response.status, 200);
  assert.equal((await emailChange(base, b, { newEmail: "ip-b@example.test", ip: "198.51.100.22" })).response.status, 200);
  const blocked = await emailChange(base, a, { newEmail: "variation@example.test", ip: "198.51.100.22" });
  assert.equal(blocked.response.status, 429);
  assert.equal((await get(db, "SELECT pending_email FROM users WHERE id=?", [a.id])).pending_email, "ip-a@example.test");
});

test("different sessions and IP addresses cannot bypass the account limit", async t => {
  await clearEmailLimits(); setMax("ACCOUNT", 1); setMax("IP", 20); const base = await server(t); const user = await makeUser(base, "session-account");
  await run(db, "DELETE FROM auth_rate_limits WHERE scope='signup'");
  const loggedInCookies = jar();
  const second = await request(base, "/auth/login", { method: "POST", body: { email: user.email, password: "password-1234567890" }, cookies: loggedInCookies, ip: "198.51.100.31" });
  assert.equal(second.response.status, 200);
  const alt = { id: user.id, email: user.email, token: second.data.accessToken, cookies: loggedInCookies };
  assert.equal((await emailChange(base, user, { newEmail: "first-change@example.test", ip: "198.51.100.32" })).response.status, 200);
  assert.equal((await emailChange(base, alt, { newEmail: "second-change@example.test", ip: "198.51.100.33" })).response.status, 429);
});

test("concurrent requests receive atomic composite admission", async t => {
  await clearEmailLimits(); setMax("ACCOUNT", 2); setMax("IP", 20); const base = await server(t); const user = await makeUser(base, "concurrent-account");
  const results = await Promise.all(Array.from({ length: 8 }, (_, i) => emailChange(base, user, { newEmail: `concurrent-${i}@example.test` })));
  assert.equal(results.filter(r => r.response.status === 200).length, 2);
  assert.equal(results.filter(r => r.response.status === 429).length, 6);
});

test("persistent limiter admits again after its configured window expires", async () => {
  const { admitComposite } = SRL;
  const scopes = [{ scope: "email_change_account", key: "window-expiry-test" }, { scope: "email_change_ip", key: "window-expiry-test" }];
  const { windowMs } = SRL.threshold("email_change_account");
  const baseNow = 1_900_000_000_000;
  const first = await admitComposite(db, scopes, baseNow);
  const second = await admitComposite(db, scopes, baseNow);
  const blocked = await admitComposite(db, scopes, baseNow);
  const afterExpiry = await admitComposite(db, scopes, baseNow + windowMs);
  assert.equal(first.allowed, true);
  assert.equal(second.allowed, true);
  assert.equal(blocked.allowed, false);
  assert.equal(afterExpiry.allowed, true);
});

test("limiter storage failure fails closed before password verification", async t => {
  await clearEmailLimits(); const base = await server(t, { emailChangeAdmit: async () => { throw new Error("storage unavailable"); } }); const user = await makeUser(base, "storage-failure");
  let verifyCalls = 0; const original = PS.verifyPassword; PS.verifyPassword = async (...args) => { verifyCalls++; return original(...args); };
  try {
    const result = await emailChange(base, user, { newEmail: "must-not-change@example.test" });
    assert.equal(result.response.status, 503);
    assert.deepEqual(result.data, { error: "Unable to process email change" });
  } finally { PS.verifyPassword = original; }
  assert.equal(verifyCalls, 0);
  assert.equal((await get(db, "SELECT pending_email FROM users WHERE id=?", [user.id])).pending_email, null);
});

test("authentication and CSRF checks remain ahead of limiter admission", async t => {
  await clearEmailLimits(); const base = await server(t); const user = await makeUser(base, "auth-csrf");
  const noAuth = await request(base, "/auth/email-change", { method: "POST", body: { newEmail: "x@example.test" }, ip: "198.51.100.80" });
  assert.equal(noAuth.response.status, 401);
  const noCsrf = await emailChange(base, user, { newEmail: "x@example.test", csrf: false, ip: "198.51.100.81" });
  assert.equal(noCsrf.response.status, 403);
  assert.equal((await all(db, "SELECT id FROM auth_rate_limits WHERE scope IN ('email_change_account','email_change_ip')")).length, 0);
});

test("rate-limit security events contain no submitted address, password or token", async t => {
  await clearEmailLimits(); setMax("ACCOUNT", 1); const base = await server(t); const user = await makeUser(base, "event-privacy");
  assert.equal((await emailChange(base, user, { newEmail: "first-event@example.test" })).response.status, 200);
  const blocked = await emailChange(base, user, { newEmail: "private-target@example.test" });
  assert.equal(blocked.response.status, 429);
  const events = await all(db, "SELECT event_type,metadata_json,ip_hash,user_agent FROM security_events WHERE user_id=? AND event_type='email_change_rate_limited'", [user.id]);
  assert.equal(events.length, 1);
  const stored = JSON.stringify(events);
  assert.doesNotMatch(stored, /private-target@example\.test|password-1234567890|Bearer|accessToken/i);
  assert.equal(events[0].metadata_json, '{"scope":"email_change_account"}');
  assert.match(events[0].ip_hash, /^[a-f0-9]{16}$/);
});
