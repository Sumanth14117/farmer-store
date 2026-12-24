const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "fs-google-oauth-proxy-flow-"));
process.env.NODE_ENV = "test";
process.env.DEPLOYMENT_ENV = "test";
process.env.M3_TEST_SECURITY_BYPASS = "false";
process.env.JWT_SECRET = "google-oauth-proxy-flow-test-secret-not-used-in-production";
process.env.MFA_ENCRYPTION_KEY = "56".repeat(32);
process.env.OAUTH_FLOW_ENCRYPTION_KEY = "78".repeat(32);
process.env.DB_FILE = path.join(root, "oauth-proxy.sqlite");
process.env.ENV_FILE = path.join(root, "missing.env");
process.env.AUTH_RATE_LIMIT_MAX = "1000";
process.env.FRONTEND_BASE_URL = "https://farmer-store.pages.dev";
process.env.CORS_ALLOWED_ORIGINS = "https://farmer-store.pages.dev";
process.env.SESSION_COOKIE_SAME_SITE = "none";
process.env.COOKIE_SECURE = "true";
delete process.env.COOKIE_DOMAIN;
delete process.env.GOOGLE_CALLBACK_URL;

const database = require("../db");
const { createApp } = require("../index");
const { get, run } = require("../sqlite");
const { wrapSqliteConnection } = require("../databaseHandle");
const { parsePostgresTimestamp } = require("../databaseSerialization");
const MFA = require("../mfaService");

const FRONTEND_ORIGIN = "https://farmer-store.pages.dev";

let db;
let server;
let backendOrigin;
let backendBase;
let pagesProxy;
let relayModel;
let authOptions;
let identityPayload;
let lastTokenRequest;
let postgresAuthTimestamps = false;

const googleClient = {
  async generateCodeVerifierAsync() {
    return { codeVerifier: "proxy-flow-verifier", codeChallenge: "proxy-flow-challenge" };
  },
  generateAuthUrl(options) {
    authOptions = options;
    return `https://accounts.google.test/oauth?state=${encodeURIComponent(options.state)}`;
  },
  async getToken(options) {
    lastTokenRequest = options;
    return { tokens: { id_token: `mock-id-token-${options.code}` } };
  },
  async verifyIdToken() {
    return { getPayload: () => identityPayload };
  },
};

function parseCookieLine(line) {
  const [pair, ...rawAttributes] = String(line).split(";").map((part) => part.trim());
  const index = pair.indexOf("=");
  if (index <= 0) return null;
  const attributes = {};
  for (const raw of rawAttributes) {
    if (!raw) continue;
    const equals = raw.indexOf("=");
    const name = (equals < 0 ? raw : raw.slice(0, equals)).toLowerCase();
    attributes[name] = equals < 0 ? true : raw.slice(equals + 1);
  }
  return {
    name: pair.slice(0, index).trim(),
    value: pair.slice(index + 1).trim(),
    raw: line,
    path: attributes.path || "/",
    httpOnly: Boolean(attributes.httponly),
    secure: Boolean(attributes.secure),
    sameSite: attributes.samesite || "",
    domain: attributes.domain,
    maxAge: attributes["max-age"],
  };
}

function cookieMatchesPath(cookiePath, requestPath) {
  if (requestPath === cookiePath) return true;
  if (!requestPath.startsWith(cookiePath)) return false;
  if (cookiePath.endsWith("/")) return true;
  return requestPath.charAt(cookiePath.length) === "/";
}

// Minimal browser cookie jar: stores forwarded Set-Cookie headers and sends
// only cookies whose Path matches the request, as a browser does.
function createCookieJar() {
  const cookies = new Map();
  return {
    store(setCookies) {
      for (const line of setCookies || []) {
        const parsed = parseCookieLine(line);
        if (!parsed) continue;
        if (parsed.value === "" || parsed.maxAge === "0") cookies.delete(parsed.name);
        else cookies.set(parsed.name, parsed);
      }
    },
    names() {
      return [...cookies.keys()].sort();
    },
    get(name) {
      return cookies.get(name);
    },
    headerFor(pathname) {
      return [...cookies.values()]
        .filter((cookie) => cookieMatchesPath(cookie.path, pathname))
        .map((cookie) => `${cookie.name}=${cookie.value}`)
        .join("; ");
    },
  };
}

async function proxyRequest(jar, pathname, { method = "GET", body, headers = {} } = {}) {
  const requestHeaders = new Headers(headers);
  const cookie = jar.headerFor(new URL(pathname, FRONTEND_ORIGIN).pathname);
  if (cookie) requestHeaders.set("cookie", cookie);
  if (method !== "GET" && method !== "HEAD") {
    if (!requestHeaders.has("origin")) requestHeaders.set("origin", FRONTEND_ORIGIN);
    if (body !== undefined && !requestHeaders.has("content-type")) requestHeaders.set("content-type", "application/json");
  }
  const request = new Request(`${FRONTEND_ORIGIN}${pathname}`, {
    method,
    headers: requestHeaders,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const response = await pagesProxy.onRequest({ request, env: { BACKEND_ORIGIN: backendOrigin } });
  const setCookies = typeof response.headers.getSetCookie === "function"
    ? response.headers.getSetCookie()
    : [response.headers.get("set-cookie")].filter(Boolean);
  jar.store(setCookies);
  let data = {};
  try { data = await response.json(); } catch {}
  return { response, data, setCookies };
}

function setIdentity(flow, { email, sub, name = "Proxy Flow User" }) {
  identityPayload = {
    nonce: flow.nonce,
    email_verified: true,
    email,
    sub,
    name,
    auth_time: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 600,
  };
}

async function startProxyFlow(jar) {
  const started = await proxyRequest(jar, "/api/auth/google/start", {
    method: "POST",
    body: { oauth_proxy: true },
  });
  assert.equal(started.response.status, 200);
  const state = new URL(started.data.url).searchParams.get("state");
  assert.match(state, /^p\./);
  const stateCookie = jar.names().find((name) => name.startsWith("fs_oauth_state_"));
  assert.ok(stateCookie, "the proxy start stores a per-attempt state cookie");
  return { jar, state, nonce: authOptions.nonce, stateCookie };
}

async function googleRedirectToRelay(flow, code) {
  const callback = await fetch(`${backendBase}/auth/google/callback?state=${encodeURIComponent(flow.state)}&code=${encodeURIComponent(code)}`, { redirect: "manual" });
  assert.equal(callback.status, 302);
  const relayLocation = new URL(callback.headers.get("location"));
  assert.equal(relayLocation.origin, FRONTEND_ORIGIN);
  assert.equal(relayLocation.pathname, "/auth/google-relay");
  assert.equal(relayLocation.search, "", "the relay URL keeps OAuth values out of the query string");
  const fragment = relayModel.parseRelayFragment(relayLocation.hash);
  assert.ok(fragment, "the relay fragment is parseable");
  assert.equal(fragment.state, flow.state);
  assert.equal(fragment.code, code);
  return fragment;
}

function relayBody(fragment) {
  return JSON.parse(relayModel.buildRelayRequestBody(fragment));
}

async function relayCallback(jar, fragment) {
  return proxyRequest(jar, relayModel.buildRelayCallbackEndpoint("/api"), {
    method: "POST",
    body: relayBody(fragment),
  });
}

async function captureCallbackDiagnostics(runCallback, flag) {
  const previousFlag = process.env.GOOGLE_OAUTH_DIAGNOSTICS;
  const previousInfo = console.info;
  const logs = [];
  try {
    if (flag === undefined) delete process.env.GOOGLE_OAUTH_DIAGNOSTICS;
    else process.env.GOOGLE_OAUTH_DIAGNOSTICS = flag;
    console.info = (...args) => logs.push(args);
    const response = await runCallback();
    return { response, logs };
  } finally {
    if (previousFlag === undefined) delete process.env.GOOGLE_OAUTH_DIAGNOSTICS;
    else process.env.GOOGLE_OAUTH_DIAGNOSTICS = previousFlag;
    console.info = previousInfo;
  }
}

test("callback diagnostics require the exact opt-in value", async () => {
  for (const flag of [undefined, "", "false", "TRUE", " true", "true"]) {
    const { logs } = await captureCallbackDiagnostics(() => proxyRequest(createCookieJar(), "/api/auth/google/callback", {
      method: "POST", body: {},
    }), flag);
    assert.equal(logs.length, flag === "true" ? 1 : 0);
    if (flag === "true") {
      assert.equal(logs[0][1].outcome, "error");
      assert.equal(logs[0][1].googleIdentityValidated, false);
      assert.equal(logs[0][1].sessionCreated, false);
    }
  }
});

function cookieNamesWithPrefix(jar, prefix) {
  return jar.names().filter((name) => name.startsWith(prefix));
}

test.before(async () => {
  pagesProxy = await import(pathToFileURL(path.join(__dirname, "..", "..", "frontend", "functions", "api", "[[path]].js")).href);
  relayModel = await import(pathToFileURL(path.join(__dirname, "..", "..", "frontend", "src", "googleRelayModel.js")).href);

  db = database.createDatabase(path.join(root, "oauth-proxy.sqlite"));
  await db.ready;
  const sqliteHandle = wrapSqliteConnection(db, { client: "sqlite" });
  // Exercise the production PostgreSQL driver's timestamp representation while
  // retaining the isolated local database and the real authentication routes.
  const databaseHandle = {
    ...sqliteHandle,
    async get(sql, params) {
      const row = await sqliteHandle.get(sql, params);
      if (postgresAuthTimestamps && row && sql.includes("s.id AS session_id")) {
        return { ...row, idle_expires_at: parsePostgresTimestamp(row.idle_expires_at),
          absolute_expires_at: parsePostgresTimestamp(row.absolute_expires_at) };
      }
      return row;
    },
  };
  const app = createApp({
    database: databaseHandle,
    secret: process.env.JWT_SECRET,
    rateLimit: (_req, _res, next) => next(),
    googleClient,
  });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  backendOrigin = `http://127.0.0.1:${server.address().port}`;
  backendBase = `${backendOrigin}/api`;
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (db) await db.closeAsync().catch(() => {});
  await database.closeAsync().catch(() => {});
  fs.rmSync(root, { recursive: true, force: true });
});

test("proxy Google OAuth returns an accepted internal redirect, keeps refresh cookies available to /api/auth/refresh, and restores the session through CSRF and refresh", async () => {
  const jar = createCookieJar();
  const flow = await startProxyFlow(jar);
  const stateCookie = jar.get(flow.stateCookie);
  assert.equal(stateCookie.path, "/api/auth/google");
  assert.equal(stateCookie.httpOnly, true);
  assert.equal(stateCookie.secure, true);
  assert.equal(stateCookie.sameSite, "Lax");
  assert.equal(stateCookie.domain, undefined, "the OAuth state cookie stays host-only");

  const code = "proxy-success-code";
  const fragment = await googleRedirectToRelay(flow, code);
  setIdentity(flow, { sub: "proxy-flow-success-sub", email: "proxy-flow-success@example.test" });

  const { response: proxied, logs } = await captureCallbackDiagnostics(() => relayCallback(jar, fragment), "true");
  assert.equal(logs[0][1].outcome, "success");
  assert.equal(logs[0][1].accountEligibility, "eligible");
  assert.equal(logs[0][1].sessionCreated, true);
  assert.equal(logs[0][1].refreshCookieIssued, true);
  assert.equal(logs[0][1].csrfCookieIssued, true);
  assert.equal(proxied.response.status, 200);
  assert.equal(proxied.data.redirect, "/auth/callback?google=success", "the proxy JSON redirect is an internal frontend path");
  assert.equal(relayModel.safeRelayRedirect(proxied.data.redirect), "/auth/callback?google=success", "the frontend relay validator accepts the backend redirect");
  assert.equal(lastTokenRequest.code, code);
  assert.equal(lastTokenRequest.codeVerifier, "proxy-flow-verifier", "PKCE verifier is preserved through the POST relay");

  assert.equal(cookieNamesWithPrefix(jar, "fs_oauth_state_").length, 0, "the state cookie is cleared");
  const refreshCookie = jar.get("fs_refresh");
  const csrfCookie = jar.get("fs_csrf");
  assert.ok(refreshCookie, "the callback forwards the refresh cookie");
  assert.ok(csrfCookie, "the callback forwards the CSRF cookie");
  assert.equal(refreshCookie.path, "/api");
  assert.equal(refreshCookie.httpOnly, true);
  assert.equal(refreshCookie.secure, true);
  assert.equal(refreshCookie.sameSite, "None");
  assert.equal(refreshCookie.domain, undefined);
  assert.match(refreshCookie.raw, /HttpOnly/i);
  assert.match(refreshCookie.raw, /Secure/i);
  assert.match(refreshCookie.raw, /SameSite=None/i);
  assert.match(refreshCookie.raw, /Path=\/api(?:;|$)/i);
  assert.doesNotMatch(refreshCookie.raw, /Domain=/i);
  assert.equal(csrfCookie.path, "/api");
  assert.equal(csrfCookie.httpOnly, false, "the CSRF cookie stays readable by the same-origin client");
  assert.equal(csrfCookie.secure, true);
  assert.equal(csrfCookie.sameSite, "None");
  assert.equal(csrfCookie.domain, undefined);

  const refreshHeader = jar.headerFor("/api/auth/refresh");
  assert.match(refreshHeader, /(?:^|; )fs_refresh=/);
  assert.match(refreshHeader, /(?:^|; )fs_csrf=/);
  assert.equal(jar.headerFor("/").includes("fs_refresh="), false, "the refresh cookie is scoped to /api");

  const replay = await relayCallback(jar, fragment);
  assert.equal(replay.response.status, 200);
  assert.equal(replay.data.redirect, "/auth/callback?error=invalid_state", "a replayed relay has no second session");
  assert.equal(relayModel.safeRelayRedirect(replay.data.redirect), "/auth/callback?error=invalid_state");
  const sessionCount = await get(db, "SELECT COUNT(*) AS n FROM sessions s JOIN users u ON u.id=s.user_id WHERE u.google_sub=?", ["proxy-flow-success-sub"]);
  assert.equal(sessionCount.n, 1, "the successful relay created exactly one session");

  const csrf = await proxyRequest(jar, "/api/auth/csrf");
  assert.equal(csrf.response.status, 200);
  assert.ok(csrf.data.csrfToken, "CSRF initialization returns a token for the stored session");
  assert.equal(cookieNamesWithPrefix(jar, "fs_refresh").length, 1);

  const refreshed = await proxyRequest(jar, "/api/auth/refresh", {
    method: "POST",
    body: {},
    headers: { "x-csrf-token": csrf.data.csrfToken },
  });
  assert.equal(refreshed.response.status, 200);
  assert.ok(refreshed.data.accessToken, "refresh returns a new access token");
  assert.equal(refreshed.data.user.email, "proxy-flow-success@example.test");
  assert.equal(cookieNamesWithPrefix(jar, "fs_refresh").length, 1);
  assert.equal(cookieNamesWithPrefix(jar, "fs_csrf").length, 1);

  const me = await proxyRequest(jar, "/api/auth/me", {
    headers: { authorization: `Bearer ${refreshed.data.accessToken}` },
  });
  assert.equal(me.response.status, 200);
  assert.equal(me.data.user.email, "proxy-flow-success@example.test");

  const rejected = await proxyRequest(jar, "/api/auth/refresh", {
    method: "POST",
    body: {},
    headers: { "x-csrf-token": "invalid-csrf-proof" },
  });
  assert.equal(rejected.response.status, 403, "refresh fails closed without a matching CSRF proof");
});

test("Google session survives authenticated requests with PostgreSQL-formatted deadlines", async () => {
  const jar = createCookieJar();
  const flow = await startProxyFlow(jar);
  const fragment = await googleRedirectToRelay(flow, "timestamp-regression-code");
  setIdentity(flow, { sub: "timestamp-regression-sub", email: "timestamp-regression@example.test" });
  assert.equal((await relayCallback(jar, fragment)).data.redirect, "/auth/callback?google=success");
  const csrf = await proxyRequest(jar, "/api/auth/csrf");
  assert.ok(csrf.data.csrfToken);
  const refreshed = await proxyRequest(jar, "/api/auth/refresh", {
    method: "POST", body: {}, headers: { "x-csrf-token": csrf.data.csrfToken },
  });
  assert.ok(refreshed.data.accessToken);
  postgresAuthTimestamps = true;
  try {
    for (let i = 0; i < 2; i += 1) {
      const me = await proxyRequest(jar, "/api/auth/me", {
        headers: { authorization: `Bearer ${refreshed.data.accessToken}` },
      });
      assert.equal(me.response.status, 200);
      assert.ok(me.data.user);
      assert.ok((await proxyRequest(jar, "/api/auth/csrf")).data.csrfToken);
    }
  } finally {
    postgresAuthTimestamps = false;
  }
});

test("proxy Google OAuth rejects invalid and expired state with accepted internal error redirects and no session", async () => {
  const invalidJar = createCookieJar();
  const invalid = await proxyRequest(invalidJar, "/api/auth/google/callback", {
    method: "POST",
    body: { state: "p.invalid-state", code: "unused-code" },
  });
  assert.equal(invalid.response.status, 200);
  assert.equal(invalid.data.redirect, "/auth/callback?error=invalid_state");
  assert.equal(relayModel.safeRelayRedirect(invalid.data.redirect), "/auth/callback?error=invalid_state");
  assert.equal(invalidJar.get("fs_refresh"), undefined);

  const expiredJar = createCookieJar();
  const expiredFlow = await startProxyFlow(expiredJar);
  await run(db, "UPDATE oauth_flows SET expires_at=? WHERE state_hash=?", [
    new Date(Date.now() - 1000).toISOString(),
    require("node:crypto").createHash("sha256").update(expiredFlow.state).digest("hex"),
  ]);
  const expired = await proxyRequest(expiredJar, "/api/auth/google/callback", {
    method: "POST",
    body: { state: expiredFlow.state, code: "expired-code" },
  });
  assert.equal(expired.response.status, 200);
  assert.equal(expired.data.redirect, "/auth/callback?error=expired_flow");
  assert.equal(relayModel.safeRelayRedirect(expired.data.redirect), "/auth/callback?error=expired_flow");
  assert.equal(expiredJar.get("fs_refresh"), undefined);
});

test("proxy Google MFA login returns an accepted challenge redirect and keeps the session gated until TOTP verification", async () => {
  const email = "proxy-flow-mfa@example.test";
  const sub = "proxy-flow-mfa-sub";
  const secret = MFA.generateSecret();
  const recoveryCode = "M35A-7B2C-9D4E-6F81";
  await run(db, "INSERT INTO users(name,email,password,password_hash,role,status,google_sub,email_verified,email_verified_at,mfa_enabled,mfa_secret_ciphertext,mfa_recovery_codes_json,mfa_last_used_step) VALUES(?,?,?,NULL,'admin','active',?,TRUE,CURRENT_TIMESTAMP,TRUE,?,?,NULL)", [
    "Proxy MFA User",
    email,
    "unused-password-placeholder",
    sub,
    MFA.encryptSecret(secret),
    JSON.stringify([MFA.hashRecoveryCode(recoveryCode)]),
  ]);

  const jar = createCookieJar();
  const flow = await startProxyFlow(jar);
  const fragment = await googleRedirectToRelay(flow, "proxy-mfa-code");
  setIdentity(flow, { email, sub, name: "Proxy MFA User" });

  const { response: proxied, logs } = await captureCallbackDiagnostics(() => relayCallback(jar, fragment), "true");
  assert.equal(logs[0][1].outcome, "mfa_challenge");
  assert.equal(logs[0][1].googleIdentityValidated, true);
  assert.equal(logs[0][1].sessionCreated, false);
  assert.equal(proxied.response.status, 200);
  assert.ok(typeof proxied.data.redirect === "string" && proxied.data.redirect.startsWith("/login#mfa_challenge="), "the MFA redirect is an internal login path with the challenge fragment");
  assert.equal(relayModel.safeRelayRedirect(proxied.data.redirect), proxied.data.redirect, "the frontend relay validator accepts the MFA redirect");
  assert.equal(jar.get("fs_refresh"), undefined, "no session cookie may be issued before MFA");
  assert.equal(jar.get("fs_csrf"), undefined, "no CSRF cookie may be issued before MFA");
  const binding = jar.get("fs_mfa_binding");
  assert.ok(binding, "the challenge is bound to this browser");
  assert.equal(binding.path, "/api/auth");
  assert.equal(binding.httpOnly, true);
  assert.equal(binding.secure, true);
  assert.equal(binding.sameSite, "None");

  const blocked = await proxyRequest(jar, "/api/auth/refresh", { method: "POST", body: {} });
  assert.equal(blocked.response.status, 403, "refresh cannot create or upgrade a session before MFA");

  const challengeMarker = "#mfa_challenge=";
  const challengeToken = decodeURIComponent(proxied.data.redirect.slice(proxied.data.redirect.indexOf(challengeMarker) + challengeMarker.length));
  const nextStep = Math.floor(Date.now() / 30_000) + 1;
  const verified = await proxyRequest(jar, "/api/auth/mfa/verify-login", {
    method: "POST",
    body: { challengeToken, code: MFA.totpCode(secret, nextStep) },
  });
  assert.equal(verified.response.status, 200);
  assert.ok(verified.data.accessToken, "MFA verification establishes an access token");
  assert.ok(jar.get("fs_refresh"), "MFA verification forwards the refresh cookie");
  assert.ok(jar.get("fs_csrf"), "MFA verification forwards the CSRF cookie");
  assert.equal(jar.get("fs_mfa_binding"), undefined, "the binding cookie is cleared after MFA");

  const me = await proxyRequest(jar, "/api/auth/me", {
    headers: { authorization: `Bearer ${verified.data.accessToken}` },
  });
  assert.equal(me.response.status, 200);
  assert.equal(me.data.user.email, email);
  assert.equal(me.data.user.mfa_enabled, true);
});
