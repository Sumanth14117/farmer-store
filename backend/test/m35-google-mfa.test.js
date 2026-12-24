const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const jwt = require("jsonwebtoken");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "m35-google-mfa-"));
process.env.NODE_ENV = "test";
process.env.DEPLOYMENT_ENV = "test";
process.env.M3_TEST_SECURITY_BYPASS = "false";
process.env.ENABLE_PERSISTENT_RATE_LIMITS = "false";
process.env.JWT_SECRET = "m35-google-mfa-test-secret-never-use-in-production";
process.env.MFA_ENCRYPTION_KEY = "56".repeat(32);
process.env.OAUTH_FLOW_ENCRYPTION_KEY = "78".repeat(32);
process.env.DB_FILE = path.join(root, "m35-google.sqlite");
process.env.ENV_FILE = path.join(root, "absent.env");
process.env.AUTH_RATE_LIMIT_MAX = "1000";
process.env.FRONTEND_BASE_URL = "http://localhost:5173";

const database = require("../db");
const { createApp } = require("../index");
const { get, run } = require("../sqlite");
const MFA = require("../mfaService");

function cookieJar() {
  return {
    values: {},
    header() { return Object.entries(this.values).map(([name, value]) => `${name}=${value}`).join("; "); },
    capture(header) {
      for (const match of String(header || "").matchAll(/(?:^|,\s*)([^=;,\s]+)=([^;,]*)/g)) {
        if (match[1].startsWith("fs_")) this.values[match[1]] = match[2];
      }
    },
  };
}

let db;
let server;
let base;
let authOptions;
let payload;
let currentSub = "";
let currentEmail = "";

const googleClient = {
  async generateCodeVerifierAsync() { return { codeVerifier: "m35-verifier", codeChallenge: "m35-challenge" }; },
  generateAuthUrl(options) { authOptions = options; return "https://accounts.google.test/oauth"; },
  async getToken({ code }) { return { tokens: { id_token: `m35-id-token-${code}` } }; },
  async verifyIdToken() {
    return {
      getPayload: () => ({
        nonce: authOptions.nonce,
        email: currentEmail,
        email_verified: true,
        sub: currentSub,
        name: "Google MFA User",
        auth_time: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 600,
      }),
    };
  },
};

test.before(async () => {
  db = database.createDatabase(path.join(root, "m35-google.sqlite"));
  await db.ready;
  const app = createApp({
    database: db,
    secret: process.env.JWT_SECRET,
    googleClient,
    rateLimit: (_req, _res, next) => next(),
  });
  server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}/api`;
});

test.after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  if (db) await db.closeAsync().catch(() => {});
  await database.closeAsync().catch(() => {});
  fs.rmSync(root, { recursive: true, force: true });
});

async function request(pathname, { method = "GET", body, token, cookies, redirect } = {}) {
  const headers = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (token) headers.Authorization = `Bearer ${token}`;
  if (cookies?.header()) {
    headers.Cookie = cookies.header();
    if (cookies.values.fs_csrf) headers["X-CSRF-Token"] = decodeURIComponent(cookies.values.fs_csrf);
  }
  const response = await fetch(`${base}${pathname}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect,
  });
  cookies?.capture(response.headers.get("set-cookie"));
  let data = {};
  try { data = await response.json(); } catch {}
  return { response, data };
}

async function begin(cookies = cookieJar()) {
  const started = await request("/auth/google/start", { method: "POST", body: {}, cookies });
  assert.equal(started.response.status, 200);
  return { cookies, state: authOptions.state, nonce: authOptions.nonce };
}

async function callback(flow, identity = {}) {
  currentSub = identity.sub ?? flow.sub;
  currentEmail = identity.email ?? flow.email;
  return request(`/auth/google/callback?state=${encodeURIComponent(flow.state)}&code=${encodeURIComponent(identity.code || "m35-code")}`, {
    cookies: flow.cookies,
    redirect: "manual",
  });
}

async function createMfaAdmin(email, sub) {
  const signup = await request("/auth/signup", {
    method: "POST",
    body: { name: "MFA Admin", email, password: "m35-password-1234567890" },
    cookies: cookieJar(),
  });
  assert.equal(signup.response.status, 201);
  const secret = MFA.generateSecret();
  const recoveryCode = "M35A-7B2C-9D4E-6F81";
  await run(db, "UPDATE users SET role='admin',is_admin=1,email_verified=1,google_sub=?,mfa_enabled=1,mfa_secret_ciphertext=?,mfa_recovery_codes_json=?,mfa_last_used_step=NULL WHERE id=?", [
    sub, MFA.encryptSecret(secret), JSON.stringify([MFA.hashRecoveryCode(recoveryCode)]), signup.data.user.id,
  ]);
  return { id: signup.data.user.id, email, sub, secret, recoveryCode, signupToken: signup.data.accessToken };
}

function challengeFrom(location) {
  const marker = "#mfa_challenge=";
  const index = String(location || "").indexOf(marker);
  assert.ok(index >= 0, `expected an MFA challenge redirect, got ${location}`);
  return decodeURIComponent(String(location).slice(index + marker.length));
}

async function googleMfaChallenge(account) {
  const flow = await begin();
  flow.sub = account.sub;
  flow.email = account.email;
  const result = await callback(flow, { sub: account.sub, email: account.email, code: `code-${account.id}-${Date.now()}` });
  const location = result.response.headers.get("location") || "";
  return { flow, result, location, challengeToken: challengeFrom(location) };
}

function futureCode(secret) {
  return MFA.totpCode(secret, Math.floor(Date.now() / 30_000) + 1);
}

test("normal Google login without MFA still creates a session and refresh remains functional", async () => {
  const cookies = cookieJar();
  currentSub = "m35-normal-sub";
  currentEmail = "m35-normal@example.test";
  const flow = await begin(cookies);
  const result = await callback(flow, { sub: currentSub, email: currentEmail });
  assert.equal(result.response.status, 302);
  assert.equal(result.response.headers.get("location"), "http://localhost:5173/auth/callback?google=success", "direct GET MFA flow keeps its absolute frontend redirect");
  assert.ok(cookies.values.fs_refresh, "normal Google login must still issue a refresh cookie");
  const user = await get(db, "SELECT id FROM users WHERE google_sub=?", [currentSub]);
  const session = await get(db, "SELECT mfa_completed_at FROM sessions WHERE user_id=? AND revoked_at IS NULL", [user.id]);
  assert.ok(session);
  assert.equal(session.mfa_completed_at, null, "a non-MFA login must not claim MFA completion");
  const refreshed = await request("/auth/refresh", { method: "POST", body: {}, cookies });
  assert.equal(refreshed.response.status, 200);
  assert.ok(refreshed.data.accessToken);
});

test("Google login with MFA issues only a bound challenge: no session, refresh cookie, or admin access before completion", async () => {
  const account = await createMfaAdmin("m35-admin-no-session@example.test", "m35-admin-no-session-sub");
  const before = await get(db, "SELECT COUNT(*) AS count FROM sessions WHERE user_id=?", [account.id]);
  const challenge = await googleMfaChallenge(account);
  assert.match(challenge.location, /\/login#mfa_challenge=/);
  assert.equal(challenge.flow.cookies.values.fs_refresh, undefined, "no refresh cookie may be issued before MFA");
  assert.ok(challenge.flow.cookies.values.fs_mfa_binding, "the Google challenge must be bound to a browser cookie");
  const after = await get(db, "SELECT COUNT(*) AS count FROM sessions WHERE user_id=?", [account.id]);
  assert.equal(after.count, before.count, "the Google callback must not create an application session before MFA");
  assert.equal((await request("/auth/refresh", { method: "POST", body: {}, cookies: challenge.flow.cookies })).response.status, 403, "refresh has no CSRF/session proof before MFA completion");
  const admin = await request("/admin/users", { token: account.signupToken });
  assert.equal(admin.response.status, 403);
  assert.equal(admin.data.error, "MFA verification required", "account-level mfa_enabled is not sufficient for an incomplete session");
});

test("TOTP and recovery verification create MFA-completed sessions; replay and refresh cannot upgrade an incomplete session", async () => {
  const account = await createMfaAdmin("m35-admin-totp@example.test", "m35-admin-totp-sub");
  const first = await googleMfaChallenge(account);
  const wrong = await request("/auth/mfa/verify-login", {
    method: "POST",
    cookies: first.flow.cookies,
    body: { challengeToken: first.challengeToken, code: MFA.totpCode(account.secret, Math.floor(Date.now() / 30_000)) === "000000" ? "000001" : "000000" },
  });
  assert.equal(wrong.response.status, 401);
  const sessionsAfterFailure = await get(db, "SELECT COUNT(*) AS count FROM sessions WHERE user_id=?", [account.id]);
  assert.equal(sessionsAfterFailure.count, 1, "a failed MFA attempt must not create a session");

  const verified = await request("/auth/mfa/verify-login", {
    method: "POST",
    cookies: first.flow.cookies,
    body: { challengeToken: first.challengeToken, code: futureCode(account.secret) },
  });
  assert.equal(verified.response.status, 200);
  assert.ok(verified.data.accessToken);
  assert.ok(first.flow.cookies.values.fs_refresh, "successful MFA must establish the application session");
  const claims = jwt.decode(verified.data.accessToken);
  const session = await get(db, "SELECT mfa_completed_at FROM sessions WHERE id=?", [claims.sid]);
  assert.ok(session.mfa_completed_at, "the session must store the trusted server-side MFA completion marker");
  assert.equal((await request("/admin/users", { token: verified.data.accessToken })).response.status, 200);

  const replay = await request("/auth/mfa/verify-login", {
    method: "POST",
    cookies: first.flow.cookies,
    body: { challengeToken: first.challengeToken, code: futureCode(account.secret) },
  });
  assert.equal(replay.response.status, 401, "a consumed challenge must not be replayed");

  const refreshed = await request("/auth/refresh", { method: "POST", body: {}, cookies: first.flow.cookies });
  assert.equal(refreshed.response.status, 200);
  assert.equal((await request("/admin/users", { token: refreshed.data.accessToken })).response.status, 200, "refresh must retain the existing completed marker");

  const recoveryChallenge = await googleMfaChallenge(account);
  const recovery = await request("/auth/mfa/verify-login", {
    method: "POST",
    cookies: recoveryChallenge.flow.cookies,
    body: { challengeToken: recoveryChallenge.challengeToken, recoveryCode: account.recoveryCode },
  });
  assert.equal(recovery.response.status, 200);
  const storedCodes = JSON.parse((await get(db, "SELECT mfa_recovery_codes_json FROM users WHERE id=?", [account.id])).mfa_recovery_codes_json);
  assert.equal(storedCodes.length, 0, "a recovery code must be single-use");
  const recoveryClaims = jwt.decode(recovery.data.accessToken);
  assert.ok((await get(db, "SELECT mfa_completed_at FROM sessions WHERE id=?", [recoveryClaims.sid])).mfa_completed_at);

  // Refresh rotation must not add the marker to a session created before MFA was enabled.
  const beforeRefresh = await request("/auth/refresh", { method: "POST", body: {}, cookies: cookieJar() });
  assert.equal(beforeRefresh.response.status, 403);
  const freshSignupToken = (await request("/auth/login", {
    method: "POST",
    body: { email: account.email, password: "m35-password-1234567890" },
  })).data;
  assert.equal(freshSignupToken.mfaRequired, true, "password login is still MFA-gated");
});

test("proxy-started Google MFA login keeps the binding cookie and still requires the authenticator step", async () => {
  const account = await createMfaAdmin("m35-proxy-mfa@example.test", "m35-proxy-mfa-sub");
  const cookies = cookieJar();
  const started = await request("/auth/google/start", { method: "POST", body: { oauth_proxy: true }, cookies });
  assert.equal(started.response.status, 200);
  assert.match(authOptions.state, /^p\./);
  currentSub = account.sub;
  currentEmail = account.email;
  const first = await request(`/auth/google/callback?state=${encodeURIComponent(authOptions.state)}&code=proxy-mfa-code`, { redirect: "manual" });
  const relay = new URL(first.response.headers.get("location"));
  assert.equal(relay.pathname, "/auth/google-relay");
  assert.equal(relay.search, "", "the relay URL must not put code or state in the query string");
  const fragment = new URLSearchParams(relay.hash.replace(/^#/, ""));
  assert.equal(fragment.get("state"), authOptions.state);
  assert.equal(fragment.get("code"), "proxy-mfa-code");
  assert.equal(cookies.values.fs_refresh, undefined, "no session exists before the callback");
  const proxied = await request("/auth/google/callback", { method: "POST", body: { state: authOptions.state, code: "proxy-mfa-code" }, cookies, redirect: "manual" });
  assert.equal(proxied.response.status, 200);
  assert.ok(typeof proxied.data.redirect === "string" && proxied.data.redirect.startsWith("/login#mfa_challenge="), "the proxy MFA redirect is an internal login path");
  assert.equal(proxied.data.redirect.includes("://"), false, "the proxy MFA redirect is not absolute");
  assert.equal(cookies.values.fs_refresh, undefined, "no session cookie may be issued before MFA");
  assert.ok(cookies.values.fs_mfa_binding, "the proxied callback sets the MFA browser binding cookie");
  const verified = await request("/auth/mfa/verify-login", {
    method: "POST",
    cookies,
    body: { challengeToken: challengeFrom(proxied.data.redirect), code: futureCode(account.secret) },
  });
  assert.equal(verified.response.status, 200);
  assert.ok(verified.data.accessToken);
  assert.ok(cookies.values.fs_refresh, "MFA verification through the proxy establishes the session");
});

test("invalid, expired, replayed, cross-account, cross-browser, and concurrent challenges fail closed", async () => {
  const account = await createMfaAdmin("m35-admin-races@example.test", "m35-admin-races-sub");
  const other = await createMfaAdmin("m35-other-admin@example.test", "m35-other-admin-sub");

  const crossAccountSource = await googleMfaChallenge(account);
  const sourceClaims = jwt.decode(crossAccountSource.challengeToken);
  const crossAccountToken = jwt.sign({
    sub: String(other.id), type: "mfa_challenge", cid: sourceClaims.cid, csecret: sourceClaims.csecret,
    purpose: "google", provider: "google", ctx: sourceClaims.ctx,
  }, process.env.JWT_SECRET, { expiresIn: "5m", issuer: "farmer-store", audience: "farmer-store-mfa" });
  const crossAccount = await request("/auth/mfa/verify-login", {
    method: "POST",
    cookies: crossAccountSource.flow.cookies,
    body: { challengeToken: crossAccountToken, code: futureCode(other.secret) },
  });
  assert.equal(crossAccount.response.status, 401, "a challenge record is bound to its account");

  const crossBrowserSource = await googleMfaChallenge(account);
  const crossBrowser = await request("/auth/mfa/verify-login", {
    method: "POST",
    cookies: cookieJar(),
    body: { challengeToken: crossBrowserSource.challengeToken, code: futureCode(account.secret) },
  });
  assert.equal(crossBrowser.response.status, 401, "the browser binding cookie is required");
  const sameBrowser = await request("/auth/mfa/verify-login", {
    method: "POST",
    cookies: crossBrowserSource.flow.cookies,
    body: { challengeToken: crossBrowserSource.challengeToken, code: futureCode(account.secret) },
  });
  assert.equal(sameBrowser.response.status, 200, "a failed binding attempt must not consume a valid challenge");

  const expiredSource = await googleMfaChallenge(account);
  const expiredClaims = jwt.decode(expiredSource.challengeToken);
  await run(db, "UPDATE mfa_challenges SET expires_at=? WHERE id=?", [new Date(Date.now() - 1000).toISOString(), expiredClaims.cid]);
  const expired = await request("/auth/mfa/verify-login", {
    method: "POST",
    cookies: expiredSource.flow.cookies,
    body: { challengeToken: expiredSource.challengeToken, code: futureCode(account.secret) },
  });
  assert.equal(expired.response.status, 401);

  await run(db, "UPDATE users SET mfa_last_used_step=NULL WHERE id=?", [account.id]);
  const concurrentSource = await googleMfaChallenge(account);
  const concurrentCode = futureCode(account.secret);
  const concurrent = await Promise.all([
    request("/auth/mfa/verify-login", { method: "POST", cookies: concurrentSource.flow.cookies, body: { challengeToken: concurrentSource.challengeToken, code: concurrentCode } }),
    request("/auth/mfa/verify-login", { method: "POST", cookies: concurrentSource.flow.cookies, body: { challengeToken: concurrentSource.challengeToken, code: concurrentCode } }),
  ]);
  assert.deepEqual(concurrent.map(result => result.response.status).sort(), [200, 401], "exactly one concurrent request may consume the challenge");
});
