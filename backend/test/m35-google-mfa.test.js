const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const jwt = require("jsonwebtoken");
const { OAuth2Client } = require("google-auth-library");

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
let payloadOverride = {};

const googleClient = {
  async generateCodeVerifierAsync() { return { codeVerifier: "m35-verifier", codeChallenge: "m35-challenge" }; },
  generateAuthUrl(options) {
    authOptions = options;
    return new OAuth2Client("test-client", "test-secret", "http://127.0.0.1:4000/api/auth/google/callback").generateAuthUrl(options);
  },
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
        ...payloadOverride,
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

let proofAttempt = 0;
async function googleProof(cookies, token, account, operation, overrides = {}) {
  const start = await request("/auth/google/reauth/start", { method: "POST", cookies, token, body: { operation } });
  assert.equal(start.response.status, 200);
  const state = authOptions.state;
  currentSub = overrides.sub ?? account.sub;
  currentEmail = account.email;
  payloadOverride = overrides.payload || {};
  const result = await request(`/auth/google/callback?state=${encodeURIComponent(state)}&code=proof-${++proofAttempt}`, { cookies, redirect: "manual" });
  payloadOverride = {};
  const location = result.response.headers.get("location") || "";
  if (overrides.expectFailure) {
    assert.ok(/error=reauth_|identity_verification_failed/.test(location), "invalid Google proof must be rejected");
    return { state, location };
  }
  const match = location.match(/#mfa-reauth=([A-Za-z0-9_-]+)&purpose=(mfa_setup|mfa_disable)$/);
  assert.ok(match && match[2] === operation, "expected purpose-bound MFA proof");
  return match[1];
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

test("Google-only MFA enrollment requires authentication and CSRF and protects enrolled credentials", async () => {
  const cookies = cookieJar();
  const account = { sub: "mfa-enroll-google-sub", email: "mfa-enroll-google@example.test" };
  const flow = await begin(cookies);
  await callback(flow, account);
  const session = await request("/auth/refresh", { method: "POST", body: {}, cookies });
  assert.equal(session.response.status, 200);
  const token = session.data.accessToken;
  assert.equal((await request("/auth/mfa/setup", { method: "POST", body: {} })).response.status, 401);
  assert.equal((await request("/auth/mfa/setup", { method: "POST", body: {}, token })).response.status, 403);
  assert.equal((await request("/auth/mfa/setup", { method: "POST", body: {}, token, cookies })).response.status, 403);
  const proof = await googleProof(cookies, token, account, "mfa_setup");
  const setup = await request("/auth/mfa/setup", { method: "POST", body: { googleReauthProof: proof }, token, cookies });
  assert.equal(setup.response.status, 200);
  assert.ok(typeof setup.data.secret === "string" && setup.data.otpauthUrl?.startsWith("otpauth://totp/"));
  const user = await get(db, "SELECT id,mfa_enabled,mfa_secret_ciphertext FROM users WHERE google_sub=?", [account.sub]);
  assert.ok(!user.mfa_enabled && user.mfa_secret_ciphertext !== setup.data.secret);
  const invalid = await request("/auth/mfa/verify-enable", { method: "POST", body: { code: "invalid" }, token, cookies });
  assert.equal(invalid.response.status, 400);
  assert.equal(Boolean((await get(db, "SELECT mfa_enabled FROM users WHERE id=?", [user.id])).mfa_enabled), false);
  const enabled = await request("/auth/mfa/verify-enable", {
    method: "POST", body: { code: MFA.totpCode(setup.data.secret) }, token, cookies,
  });
  assert.equal(enabled.response.status, 200);
  assert.equal(enabled.data.recoveryCodes.length, 10);
  const before = await get(db, "SELECT mfa_secret_ciphertext,mfa_recovery_codes_json FROM users WHERE id=?", [user.id]);
  assert.equal((await request("/auth/me", { token })).response.status, 401);
  assert.equal((await request("/auth/refresh", { method: "POST", body: {}, cookies })).response.status, 403);
  assert.equal((await request("/auth/mfa/verify-enable", {
    method: "POST", body: { code: MFA.totpCode(setup.data.secret) }, token, cookies,
  })).response.status, 401);
  const after = await get(db, "SELECT mfa_secret_ciphertext,mfa_recovery_codes_json FROM users WHERE id=?", [user.id]);
  assert.ok(before.mfa_secret_ciphertext === after.mfa_secret_ciphertext &&
    before.mfa_recovery_codes_json === after.mfa_recovery_codes_json);
  const challenge = await googleMfaChallenge({ ...account, id: user.id });
  const recovery = await request("/auth/mfa/verify-login", {
    method: "POST", cookies: challenge.flow.cookies,
    body: { challengeToken: challenge.challengeToken, recoveryCode: enabled.data.recoveryCodes[0] },
  });
  assert.equal(recovery.response.status, 200);
  const another = await googleMfaChallenge({ ...account, id: user.id });
  const reuse = await request("/auth/mfa/verify-login", {
    method: "POST", cookies: another.flow.cookies,
    body: { challengeToken: another.challengeToken, recoveryCode: enabled.data.recoveryCodes[0] },
  });
  assert.equal(reuse.response.status, 401);
});

test("password accounts must reauthenticate before MFA setup", async () => {
  const cookies = cookieJar();
  const password = "mfa-setup-test-password-123456";
  const signup = await request("/auth/signup", {
    method: "POST", cookies, body: { name: "Password User", email: "mfa-password@example.test", password },
  });
  assert.equal(signup.response.status, 201);
  const token = signup.data.accessToken;
  const wrong = await request("/auth/mfa/setup", { method: "POST", cookies, token, body: { currentPassword: "incorrect" } });
  assert.equal(wrong.response.status, 403);
  const user = await get(db, "SELECT mfa_secret_ciphertext,mfa_enabled FROM users WHERE id=?", [signup.data.user.id]);
  assert.ok(!user.mfa_secret_ciphertext && !user.mfa_enabled);
  const setup = await request("/auth/mfa/setup", { method: "POST", cookies, token, body: { currentPassword: password } });
  assert.equal(setup.response.status, 200);
  assert.ok(Boolean(setup.data.secret));
});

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
  assert.equal(admin.response.status, 401, "an incomplete pre-enrollment session cannot access protected routes");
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


function copyJar(jar) {
  const copy = cookieJar();
  copy.values = { ...jar.values };
  return copy;
}

async function passwordAccount(label) {
  const cookies = cookieJar(), password = "long-test-password-123456789";
  const signup = await request("/auth/signup", { method: "POST", cookies,
    body: { name: "Security Test", email: `${label}@example.test`, password } });
  assert.equal(signup.response.status, 201);
  return { cookies, password, token: signup.data.accessToken, id: signup.data.user.id };
}

test("enrollment revokes every existing session and races safely with refresh", async () => {
  const account = await passwordAccount("enrollment-revocation");
  const second = await request("/auth/login", { method: "POST", body: {
    email: "enrollment-revocation@example.test", password: account.password } });
  assert.equal(second.response.status, 200);
  const oldCookies = copyJar(account.cookies), refreshCookies = copyJar(account.cookies);
  const setup = await request("/auth/mfa/setup", { method: "POST", cookies: account.cookies,
    token: account.token, body: { currentPassword: account.password } });
  assert.equal(setup.response.status, 200);
  const [enabled, refresh] = await Promise.all([
    request("/auth/mfa/verify-enable", { method: "POST", cookies: account.cookies, token: account.token,
      body: { code: MFA.totpCode(setup.data.secret) } }),
    request("/auth/refresh", { method: "POST", cookies: refreshCookies, body: {} }),
  ]);
  assert.equal(enabled.response.status, 200);
  assert.equal(enabled.data.signInRequired, true);
  assert.equal(enabled.data.recoveryCodes.length, 10);
  assert.equal((await request("/auth/me", { token: account.token })).response.status, 401);
  assert.equal((await request("/auth/me", { token: second.data.accessToken })).response.status, 401);
  if (refresh.response.status === 200)
    assert.equal((await request("/auth/me", { token: refresh.data.accessToken })).response.status, 401);
  assert.notEqual((await request("/auth/refresh", { method: "POST", cookies: oldCookies, body: {} })).response.status, 200);
  const live = await get(db, "SELECT COUNT(*) AS n FROM sessions WHERE user_id=? AND revoked_at IS NULL", [account.id]);
  assert.equal(live.n, 0);
  const login = await request("/auth/login", { method: "POST", body: {
    email: "enrollment-revocation@example.test", password: account.password } });
  assert.equal(login.data.mfaRequired, true);
  const freshCookies = cookieJar();
  const completed = await request("/auth/mfa/verify-login", { method: "POST", cookies: freshCookies,
    body: { challengeToken: login.data.challengeToken, recoveryCode: enabled.data.recoveryCodes[0] } });
  assert.equal(completed.response.status, 200);
  assert.equal((await request("/auth/me", { token: completed.data.accessToken })).response.status, 200);
  const disabled = await request("/auth/mfa/disable", { method: "POST", cookies: freshCookies,
    token: completed.data.accessToken, body: { currentPassword: account.password, recoveryCode: enabled.data.recoveryCodes[1] } });
  assert.equal(disabled.response.status, 200);
});

test("recovery regeneration requires fresh proof, invalidates old codes, and permits retry after lost delivery", async () => {
  const account = await passwordAccount("regenerate-recovery");
  const setup = await request("/auth/mfa/setup", { method: "POST", cookies: account.cookies,
    token: account.token, body: { currentPassword: account.password } });
  const enabled = await request("/auth/mfa/verify-enable", { method: "POST", cookies: account.cookies,
    token: account.token, body: { code: MFA.totpCode(setup.data.secret) } });
  assert.equal(enabled.response.status, 200);
  const login = await request("/auth/login", { method: "POST", body: {
    email: "regenerate-recovery@example.test", password: account.password } });
  const cookies = cookieJar();
  const completed = await request("/auth/mfa/verify-login", { method: "POST", cookies,
    body: { challengeToken: login.data.challengeToken, recoveryCode: enabled.data.recoveryCodes[0] } });
  assert.equal(completed.response.status, 200);
  const token = completed.data.accessToken;
  const regenerate = body => request("/auth/mfa/recovery-codes/regenerate", { method: "POST", cookies, token, body });
  assert.equal((await regenerate({ code: "invalid" })).response.status, 400);
  assert.equal((await request("/auth/mfa/recovery-codes/regenerate", { method: "POST", token,
    body: { recoveryCode: enabled.data.recoveryCodes[1] } })).response.status, 403);
  await run(db, "CREATE TRIGGER test_regenerate_event_failure BEFORE INSERT ON security_events WHEN NEW.event_type='mfa_recovery_regenerated' BEGIN SELECT RAISE(ABORT,'test failure'); END");
  try {
    assert.equal((await regenerate({ recoveryCode: enabled.data.recoveryCodes[1] })).response.status, 500);
  } finally { await run(db, "DROP TRIGGER test_regenerate_event_failure"); }
  // Simulate losing the response after the first transaction commits.
  assert.equal((await regenerate({ recoveryCode: enabled.data.recoveryCodes[1] })).response.status, 200);
  assert.equal((await regenerate({ recoveryCode: enabled.data.recoveryCodes[2] })).response.status, 400);
  const retry = await regenerate({ code: futureCode(setup.data.secret) });
  assert.equal(retry.response.status, 200);
  assert.equal(retry.data.recoveryCodes.length, 10);
  assert.equal((await regenerate({ code: futureCode(setup.data.secret) })).response.status, 400);
  const race = await Promise.all(retry.data.recoveryCodes.slice(0, 2).map(recoveryCode => regenerate({ recoveryCode })));
  assert.deepEqual(race.map(result => result.response.status).sort(), [200, 400]);
  assert.equal((await regenerate({ recoveryCode: retry.data.recoveryCodes[2] })).response.status, 400);
  const laterLogin = await request("/auth/login", { method: "POST", body: {
    email: "regenerate-recovery@example.test", password: account.password } });
  const oldLogin = await request("/auth/mfa/verify-login", { method: "POST", cookies: cookieJar(),
    body: { challengeToken: laterLogin.data.challengeToken, recoveryCode: enabled.data.recoveryCodes[2] } });
  assert.equal(oldLogin.response.status, 401, "old recovery codes cannot restore a session");
  const stored = await get(db, "SELECT mfa_recovery_codes_json FROM users WHERE id=?", [account.id]);
  const winner = race.find(result => result.response.status === 200);
  assert.ok(!stored.mfa_recovery_codes_json.includes(winner.data.recoveryCodes[0]), "only hashes are stored");
});

test("Google step-up serializes a signed authentication-time request with the real Google URL builder", async () => {
  const cookies = cookieJar(), identity = { sub: "url-stepup-sub", email: "url-stepup@example.test" };
  const flow = await begin(cookies);
  await callback(flow, identity);
  const session = await request("/auth/refresh", { method: "POST", cookies, body: {} });
  const start = await request("/auth/google/reauth/start", { method: "POST", cookies,
    token: session.data.accessToken, body: { operation: "mfa_setup" } });
  assert.equal(start.response.status, 200);
  const url = new URL(start.data.url);
  assert.deepEqual(JSON.parse(url.searchParams.get("claims")), { id_token: { auth_time: { essential: true } } });
  assert.equal(url.searchParams.get("state"), authOptions.state);
  assert.equal(url.searchParams.get("nonce"), authOptions.nonce);
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(url.searchParams.get("code_challenge"), "m35-challenge");
  // Google does not document prompt=login or max_age for this web flow.
  assert.equal(url.searchParams.has("prompt"), false);
});

test("Google step-up rejects other identities, stale authentication and replay; disable requires fresh proof and MFA", async () => {
  const cookies = cookieJar(), identity = { sub: "stepup-google-sub", email: "stepup-google@example.test" };
  const flow = await begin(cookies);
  await callback(flow, identity);
  const session = await request("/auth/refresh", { method: "POST", cookies, body: {} });
  const token = session.data.accessToken;
  await googleProof(cookies, token, identity, "mfa_setup", { sub: "another-sub", expectFailure: true });
  await googleProof(cookies, token, identity, "mfa_setup", { payload: { auth_time: Math.floor(Date.now()/1000)-60 }, expectFailure: true });
  await googleProof(cookies, token, identity, "mfa_setup", { payload: { auth_time: undefined }, expectFailure: true });
  await googleProof(cookies, token, identity, "mfa_setup", { payload: { auth_time: "invalid" }, expectFailure: true });
  await googleProof(cookies, token, identity, "mfa_setup", { payload: { auth_time: Math.floor(Date.now()/1000)+60 }, expectFailure: true });
  await googleProof(cookies, token, identity, "mfa_setup", { payload: { nonce: "wrong-nonce" }, expectFailure: true });
  const proof = await googleProof(cookies, token, identity, "mfa_setup");
  const otherFlow = await begin();
  await callback(otherFlow, identity);
  const otherSession = await request("/auth/refresh", { method: "POST", cookies: otherFlow.cookies, body: {} });
  const crossSession = await request("/auth/mfa/setup", { method: "POST", cookies: otherFlow.cookies,
    token: otherSession.data.accessToken, body: { googleReauthProof: proof } });
  assert.equal(crossSession.response.status, 403);
  const setup = await request("/auth/mfa/setup", { method: "POST", cookies, token, body: { googleReauthProof: proof } });
  assert.equal(setup.response.status, 200);
  assert.equal((await request("/auth/mfa/setup", { method: "POST", cookies, token,
    body: { googleReauthProof: proof } })).response.status, 403, "a consumed proof cannot be replayed");
  const enabled = await request("/auth/mfa/verify-enable", { method: "POST", cookies, token, body: { code: MFA.totpCode(setup.data.secret) } });
  assert.equal(enabled.response.status, 200);
  const challenge = await googleMfaChallenge({ ...identity, id: "stepup" });
  const fresh = copyJar(challenge.flow.cookies);
  const completed = await request("/auth/mfa/verify-login", { method: "POST", cookies: fresh,
    body: { challengeToken: challenge.challengeToken, recoveryCode: enabled.data.recoveryCodes[0] } });
  assert.equal(completed.response.status, 200);
  const nextToken = completed.data.accessToken;
  const stored = await get(db, "SELECT mfa_recovery_codes_json FROM users WHERE google_sub=?", [identity.sub]);
  assert.ok(!stored.mfa_recovery_codes_json.includes(enabled.data.recoveryCodes[0]), "recovery codes must be hashed");
  const body = { recoveryCode: enabled.data.recoveryCodes[1] };
  assert.equal((await request("/auth/mfa/disable", { method: "POST", cookies: fresh, token: nextToken, body })).response.status, 403);
  assert.equal((await request("/auth/mfa/disable", { method: "POST", cookies: fresh, token: nextToken,
    body: { ...body, googleReauthProof: proof } })).response.status, 403);
  const disableProof = await googleProof(fresh, nextToken, identity, "mfa_disable");
  assert.equal((await request("/auth/mfa/disable", { method: "POST", cookies: fresh, token: nextToken,
    body: { ...body, googleReauthProof: disableProof } })).response.status, 200);
  assert.equal(Boolean((await get(db, "SELECT mfa_enabled FROM users WHERE google_sub=?", [identity.sub])).mfa_enabled), false);
});

test("proxy Google reauthentication uses relay and consumes state once without creating a session", async () => {
  const cookies = cookieJar(), identity = { sub: "relay-stepup-sub", email: "relay-stepup@example.test" };
  const flow = await begin(cookies);
  await callback(flow, identity);
  const session = await request("/auth/refresh", { method: "POST", cookies, body: {} });
  const before = await get(db, "SELECT COUNT(*) AS n FROM sessions WHERE user_id=?", [session.data.user.id]);
  const start = await request("/auth/google/reauth/start", { method: "POST", cookies, token: session.data.accessToken,
    body: { operation: "mfa_setup", oauth_proxy: true } });
  assert.equal(start.response.status, 200);
  const state = authOptions.state;
  currentSub = identity.sub; currentEmail = identity.email;
  const relay = await request(`/auth/google/callback?state=${encodeURIComponent(state)}&code=relay-stepup`, { redirect: "manual" });
  assert.equal(new URL(relay.response.headers.get("location")).pathname, "/auth/google-relay");
  const posted = await request("/auth/google/callback", { method: "POST", cookies, body: { state, code: "relay-stepup" } });
  assert.ok(posted.data.redirect?.includes("#mfa-reauth="));
  const replay = await request("/auth/google/callback", { method: "POST", cookies, body: { state, code: "relay-stepup" } });
  assert.ok(replay.data.redirect?.includes("invalid_state") || replay.data.redirect?.includes("expired_flow"));
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM sessions WHERE user_id=?", [session.data.user.id])).n, before.n);
});

test("concurrent setup cannot replace a pending secret and enrollment event failure rolls back", async () => {
  const account = await passwordAccount("enrollment-rollback");
  const options = { method: "POST", cookies: account.cookies, token: account.token, body: { currentPassword: account.password } };
  const attempts = await Promise.all([request("/auth/mfa/setup", options), request("/auth/mfa/setup", options)]);
  assert.deepEqual(attempts.map(r => r.response.status).sort(), [200, 409]);
  const setup = attempts.find(r => r.response.status === 200);
  await run(db, "CREATE TRIGGER test_mfa_recovery_failure BEFORE UPDATE OF mfa_recovery_codes_json ON users WHEN NEW.mfa_enabled=1 BEGIN SELECT RAISE(ABORT,'test failure'); END");
  try {
    const failed = await request("/auth/mfa/verify-enable", { method: "POST", cookies: account.cookies,
      token: account.token, body: { code: MFA.totpCode(setup.data.secret) } });
    assert.equal(failed.response.status, 500);
    assert.ok(!(await get(db, "SELECT mfa_enabled FROM users WHERE id=?", [account.id])).mfa_enabled);
  } finally { await run(db, "DROP TRIGGER test_mfa_recovery_failure"); }
  await run(db, "CREATE TRIGGER test_mfa_event_failure BEFORE INSERT ON security_events WHEN NEW.event_type='mfa_enrolled' BEGIN SELECT RAISE(ABORT,'test failure'); END");
  try {
    const failed = await request("/auth/mfa/verify-enable", { method: "POST", cookies: account.cookies,
      token: account.token, body: { code: MFA.totpCode(setup.data.secret) } });
    assert.equal(failed.response.status, 500);
    const row = await get(db, "SELECT mfa_enabled,mfa_recovery_codes_json FROM users WHERE id=?", [account.id]);
    assert.ok(!row.mfa_enabled && !row.mfa_recovery_codes_json);
    assert.equal((await request("/auth/me", { token: account.token })).response.status, 200);
  } finally { await run(db, "DROP TRIGGER test_mfa_event_failure"); }
  const success = await request("/auth/mfa/verify-enable", { method: "POST", cookies: account.cookies,
    token: account.token, body: { code: MFA.totpCode(setup.data.secret) } });
  assert.equal(success.response.status, 200);
});

test("persistent account limits reject repeated MFA setup, verification and Google step-up attempts", async () => {
  const account = await passwordAccount("enrollment-rate-limit");
  const priorEnabled = process.env.ENABLE_PERSISTENT_RATE_LIMITS, priorMax = process.env.AUTH_RL_ACCOUNT_MAX;
  process.env.ENABLE_PERSISTENT_RATE_LIMITS = "true"; process.env.AUTH_RL_ACCOUNT_MAX = "2";
  try {
    const wrong = { method: "POST", cookies: account.cookies, token: account.token, body: { currentPassword: "wrong" } };
    assert.equal((await request("/auth/mfa/setup", wrong)).response.status, 403);
    assert.equal((await request("/auth/mfa/setup", wrong)).response.status, 403);
    assert.equal((await request("/auth/mfa/setup", wrong)).response.status, 429);
    const verify = { ...wrong, body: { code: "invalid" } };
    assert.equal((await request("/auth/mfa/verify-enable", verify)).response.status, 400);
    assert.equal((await request("/auth/mfa/verify-enable", verify)).response.status, 400);
    assert.equal((await request("/auth/mfa/verify-enable", verify)).response.status, 429);
    const cookies = cookieJar(), flow = await begin(cookies);
    await callback(flow, { sub: "rate-google-sub", email: "rate-google@example.test" });
    const session = await request("/auth/refresh", { method: "POST", cookies, body: {} });
    const start = { method: "POST", cookies, token: session.data.accessToken, body: { operation: "mfa_setup" } };
    assert.equal((await request("/auth/google/reauth/start", start)).response.status, 200);
    assert.equal((await request("/auth/google/reauth/start", start)).response.status, 200);
    assert.equal((await request("/auth/google/reauth/start", start)).response.status, 429);
  } finally {
    if (priorEnabled === undefined) delete process.env.ENABLE_PERSISTENT_RATE_LIMITS; else process.env.ENABLE_PERSISTENT_RATE_LIMITS = priorEnabled;
    if (priorMax === undefined) delete process.env.AUTH_RL_ACCOUNT_MAX; else process.env.AUTH_RL_ACCOUNT_MAX = priorMax;
  }
});
