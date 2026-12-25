const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "fs-google-oauth-fix-"));
process.env.NODE_ENV = "test";
process.env.DEPLOYMENT_ENV = "test";
process.env.M3_TEST_SECURITY_BYPASS = "false";
process.env.JWT_SECRET = "google-oauth-fix-test-secret-not-used-in-production-123";
process.env.MFA_ENCRYPTION_KEY = "56".repeat(32);
process.env.OAUTH_FLOW_ENCRYPTION_KEY = "78".repeat(32);
process.env.DB_FILE = path.join(root, "oauth.sqlite");
process.env.ENV_FILE = path.join(root, "missing.env");
process.env.AUTH_RATE_LIMIT_MAX = "1000";
delete process.env.FRONTEND_BASE_URL;
delete process.env.GOOGLE_CALLBACK_URL;
delete process.env.CORS_ALLOWED_ORIGINS;

const database = require("../db");
const { createApp } = require("../index");
const { get, run } = require("../sqlite");
const { oauthStateCookieName } = require("../authRoutes");
const { wrapSqliteConnection } = require("../databaseHandle");
const { translateSqliteSqlToPostgres } = require("../sqliteToPostgres");

const hash = (value) => crypto.createHash("sha256").update(value).digest("hex");

let db;
let server;
let base;
let tokenMode = "valid";
let identityFor = () => ({});
let lastTokenRequest = null;
let safeRelayRedirect = null;
const optionsByState = new Map();
const capturedSql = [];

const googleClient = {
  async generateCodeVerifierAsync() { return { codeVerifier: "verifier-for-tests", codeChallenge: "s256-challenge" }; },
  generateAuthUrl(options) {
    optionsByState.set(options.state, options);
    return `https://accounts.google.test/oauth?state=${encodeURIComponent(options.state)}`;
  },
  async getToken(options) {
    lastTokenRequest = options;
    if (tokenMode === "invalid") throw new Error("invalid_grant");
    return { tokens: { id_token: "mock-id-token" } };
  },
  async verifyIdToken() {
    return { getPayload: () => identityFor() };
  },
};

function cookieJar() {
  return {
    values: {},
    headers: {},
    header() { return Object.entries(this.values).filter(([, value]) => value !== "").map(([name, value]) => `${name}=${value}`).join("; "); },
    capture(setCookies) {
      for (const line of setCookies || []) {
        const [pair] = String(line).split(";");
        const index = pair.indexOf("=");
        if (index < 0) continue;
        const name = pair.slice(0, index).trim();
        if (!name.startsWith("fs_")) continue;
        const value = pair.slice(index + 1).trim();
        this.headers[name] = line;
        if (value === "") delete this.values[name];
        else this.values[name] = value;
      }
    },
  };
}

async function request(pathname, { method = "GET", body, cookies, headers = {}, redirect = "manual" } = {}) {
  const h = { ...headers };
  if (body !== undefined) h["Content-Type"] = "application/json";
  if (cookies?.header()) {
    h.Cookie = cookies.header();
    if (cookies.values.fs_csrf) h["X-CSRF-Token"] = decodeURIComponent(cookies.values.fs_csrf);
  }
  const response = await fetch(`${base}${pathname}`, {
    method,
    headers: h,
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect,
  });
  const setCookies = typeof response.headers.getSetCookie === "function"
    ? response.headers.getSetCookie()
    : [response.headers.get("set-cookie")].filter(Boolean);
  cookies?.capture(setCookies);
  let data = {};
  try { data = await response.json(); } catch {}
  return { response, data, setCookies };
}

async function startFlow(cookies = cookieJar()) {
  const started = await request("/auth/google/start", { cookies });
  assert.equal(started.response.status, 302);
  const location = started.response.headers.get("location");
  assert.match(location, /^https:\/\/accounts\.google\.test\/oauth\?state=/);
  const state = new URL(location).searchParams.get("state");
  const options = optionsByState.get(state);
  return { cookies, state, nonce: options.nonce, cookieName: oauthStateCookieName(state), setCookies: started.setCookies };
}

function identityForFlow(flow, overrides = {}) {
  return {
    nonce: flow.nonce,
    email_verified: true,
    email: overrides.email || "oauth-user@example.test",
    sub: overrides.sub || "oauth-sub-default",
    name: "OAuth User",
    ...overrides,
  };
}

async function callback(flow, { state = flow.state, code = "mock-code", error, identity } = {}) {
  identityFor = () => identityForFlow(flow, identity);
  const query = new URLSearchParams();
  if (state) query.set("state", state);
  if (code) query.set("code", code);
  if (error) query.set("error", error);
  return request(`/auth/google/callback?${query.toString()}`, { cookies: flow.cookies });
}

test.before(async () => {
  ({ safeRelayRedirect } = await import(pathToFileURL(path.join(__dirname, "..", "..", "frontend", "src", "googleRelayModel.js")).href));
  db = database.createDatabase(path.join(root, "oauth.sqlite"));
  await db.ready;
  const sqliteHandle = wrapSqliteConnection(db, { client: "sqlite" });
  const capturedHandle = {
    ...sqliteHandle,
    transaction: callback => sqliteHandle.transaction(tx => callback({
      ...tx,
      run: async (sql, params = []) => {
        capturedSql.push(sql);
        return tx.run(sql, params);
      },
      get: async (sql, params = []) => {
        capturedSql.push(sql);
        return tx.get(sql, params);
      },
    })),
    run: async (sql, params = []) => {
      capturedSql.push(sql);
      return sqliteHandle.run(sql, params);
    },
    get: async (sql, params = []) => {
      capturedSql.push(sql);
      return sqliteHandle.get(sql, params);
    },
  };
  const app = createApp({
    database: capturedHandle,
    secret: process.env.JWT_SECRET,
    rateLimit: (_req, _res, next) => next(),
    googleClient,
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

test("a new login attempt generates state, stores only its hash, and sets a secure host-only state cookie", async () => {
  const flow = await startFlow();
  assert.ok(flow.state.length >= 20, "state must be random and long");
  const row = await get(db, "SELECT state_hash, nonce_hash FROM oauth_flows WHERE state_hash=?", [hash(flow.state)]);
  assert.ok(row, "the flow is persisted by state hash");
  assert.notEqual(row.state_hash, flow.state, "the raw state is never stored");
  const cookieLine = flow.setCookies.find((line) => line.startsWith(`${flow.cookieName}=`));
  assert.ok(cookieLine, "the state cookie is set with a per-attempt name");
  assert.match(cookieLine, /HttpOnly/i);
  assert.match(cookieLine, /SameSite=Lax/i);
  assert.match(cookieLine, /Path=\/api\/auth\/google/i);
  assert.match(cookieLine, /Max-Age=600/i);
  assert.doesNotMatch(cookieLine, /Domain=/i, "the state cookie must stay host-only");
  assert.equal(flow.cookies.values.fs_oauth_state, undefined, "no fixed shared cookie name is used");
});

test("missing, incorrect, expired, and replayed states fail securely without a session", async () => {
  const before = (await get(db, "SELECT COUNT(*) AS n FROM sessions")).n;

  identityFor = () => identityForFlow({ nonce: "unused" });
  const missing = await request("/auth/google/callback?code=mock-code");
  assert.match(missing.response.headers.get("location"), /\/auth\/callback\?error=invalid_state$/);

  const flow = await startFlow();
  const wrong = await callback(flow, { state: "forged-state" });
  assert.match(wrong.response.headers.get("location"), /\/auth\/callback\?error=invalid_state$/);

  const expired = await startFlow();
  await run(db, "UPDATE oauth_flows SET expires_at=? WHERE state_hash=?", [new Date(Date.now() - 1000).toISOString(), hash(expired.state)]);
  const expiredResult = await callback(expired);
  assert.match(expiredResult.response.headers.get("location"), /\/auth\/callback\?error=expired_flow$/);

  const replay = await startFlow();
  const cookieLine = `${replay.cookieName}=${replay.state}`;
  const manualHeaders = { Cookie: cookieLine };
  identityFor = () => identityForFlow(replay, { sub: "oauth-replay-sub", email: "replay@example.test" });
  const query = `/auth/google/callback?state=${encodeURIComponent(replay.state)}&code=mock-code`;
  const first = await request(query, { headers: manualHeaders });
  assert.match(first.response.headers.get("location"), /\/auth\/callback\?google=success$/);
  const second = await request(query, { headers: manualHeaders });
  assert.match(second.response.headers.get("location"), /\/auth\/callback\?error=(expired_flow|invalid_state)$/);
  const sessions = await get(db, "SELECT COUNT(*) AS n FROM sessions s JOIN users u ON u.id=s.user_id WHERE u.google_sub=?", ["oauth-replay-sub"]);
  assert.equal(sessions.n, 1, "a replayed callback creates no second session");

  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM sessions")).n, before + 1);
});

test("parallel login attempts keep separate state cookies and cannot cross-authenticate", async () => {
  const cookies = cookieJar();
  const first = await startFlow(cookies);
  const second = await startFlow(cookies);
  assert.notEqual(first.state, second.state);
  assert.notEqual(first.cookieName, second.cookieName, "each attempt has its own cookie name");
  assert.equal(cookies.values[first.cookieName], first.state);
  assert.equal(cookies.values[second.cookieName], second.state);

  const crossedFlow = { ...first, cookies: { values: { [second.cookieName]: second.state }, header() { return `${second.cookieName}=${second.state}`; }, capture() {} } };
  const crossed = await callback(crossedFlow, { identity: { sub: "oauth-cross-sub", email: "cross@example.test" } });
  assert.match(crossed.response.headers.get("location"), /\/auth\/callback\?error=invalid_state$/, "another attempt's cookie must not validate this state");

  const firstResult = await callback(first, { identity: { sub: "oauth-parallel-a", email: "parallel-a@example.test" } });
  assert.match(firstResult.response.headers.get("location"), /\/auth\/callback\?google=success$/);
  const secondResult = await callback(second, { identity: { sub: "oauth-parallel-b", email: "parallel-b@example.test" } });
  assert.match(secondResult.response.headers.get("location"), /\/auth\/callback\?google=success$/);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM users WHERE google_sub='oauth-parallel-a'")).n, 1);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM users WHERE google_sub='oauth-parallel-b'")).n, 1);
});

test("Google authorization errors are handled separately from state failures and consume the flow", async () => {
  const flow = await startFlow();
  const cancelled = await callback(flow, { code: "", error: "access_denied" });
  assert.match(cancelled.response.headers.get("location"), /\/auth\/callback\?error=access_denied$/);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM oauth_flows WHERE state_hash=?", [hash(flow.state)])).n, 0, "the flow is consumed");
  assert.equal(flow.cookies.values.fs_refresh, undefined, "cancellation creates no session");

  const other = await startFlow();
  const failed = await callback(other, { code: "", error: "server_error" });
  assert.match(failed.response.headers.get("location"), /\/auth\/callback\?error=google_authorization_failed$/);

  identityFor = () => identityForFlow({ nonce: "unused" });
  const unauthenticated = await request("/auth/google/callback?state=forged&error=access_denied");
  assert.match(unauthenticated.response.headers.get("location"), /\/auth\/callback\?error=invalid_state$/);
});

test("code-exchange failures return a clear error and no session", async () => {
  const before = (await get(db, "SELECT COUNT(*) AS n FROM sessions")).n;
  const flow = await startFlow();
  tokenMode = "invalid";
  try {
    const result = await callback(flow, { identity: { sub: "oauth-exchange-sub", email: "exchange@example.test" } });
    assert.match(result.response.headers.get("location"), /\/auth\/callback\?error=google_signin_failed$/);
    assert.equal(flow.cookies.values.fs_refresh, undefined);
    assert.equal((await get(db, "SELECT COUNT(*) AS n FROM sessions")).n, before);
  } finally {
    tokenMode = "valid";
  }
});

test("successful authentication establishes a backend-confirmed session", async () => {
  const flow = await startFlow();
  assert.equal(flow.cookies.values.fs_refresh, undefined, "no session exists before the callback");
  const result = await callback(flow, { identity: { sub: "oauth-success-sub", email: "success@example.test" } });
  assert.equal(result.response.headers.get("location"), "http://127.0.0.1:5173/auth/callback?google=success", "direct GET OAuth keeps its absolute frontend redirect");
  assert.ok(flow.cookies.values.fs_refresh, "the callback sets the refresh cookie");
  assert.ok(flow.cookies.values.fs_csrf, "the callback sets the CSRF cookie");
  const refreshed = await request("/auth/refresh", { method: "POST", body: {}, cookies: flow.cookies });
  assert.equal(refreshed.response.status, 200);
  assert.ok(refreshed.data.accessToken);
  assert.equal(refreshed.data.user.email, "success@example.test");
  assert.equal(flow.cookies.headers.fs_refresh.includes("HttpOnly"), true);
});

test("proxy-started Google login relays through the frontend route and returns JSON only through the proxied callback", async () => {
  const cookies = cookieJar();
  const started = await request("/auth/google/start", { method: "POST", body: { oauth_proxy: true }, cookies });
  assert.equal(started.response.status, 200);
  const state = new URL(started.data.url).searchParams.get("state");
  assert.match(state, /^p\./);
  assert.equal(cookies.values[oauthStateCookieName(state)], state, "the proxy start sets the frontend state cookie");
  const options = optionsByState.get(state);
  const flow = { cookies, state, nonce: options.nonce, cookieName: oauthStateCookieName(state) };
  identityFor = () => identityForFlow(flow, { sub: "oauth-proxy-sub", email: "oauth-proxy@example.test" });

  const first = await request(`/auth/google/callback?state=${encodeURIComponent(state)}&code=mock-code`);
  assert.equal(first.response.status, 302);
  const relay = new URL(first.response.headers.get("location"));
  assert.equal(relay.pathname, "/auth/google-relay");
  assert.equal(relay.search, "", "the relay URL must not put code or state in the query string");
  assert.equal(relay.searchParams.get("state"), null);
  assert.equal(relay.searchParams.get("code"), null);
  const fragment = new URLSearchParams(relay.hash.replace(/^#/, ""));
  assert.equal(fragment.get("state"), state);
  assert.equal(fragment.get("code"), "mock-code");

  const withoutCookie = await request("/auth/google/callback", { method: "POST", body: { state, code: "mock-code" } });
  assert.equal(withoutCookie.response.status, 200);
  assert.equal(withoutCookie.data.redirect, "/auth/callback?error=invalid_state", "proxy error redirects use an internal path");
  assert.equal(safeRelayRedirect(withoutCookie.data.redirect), "/auth/callback?error=invalid_state");

  assert.equal(cookies.values.fs_refresh, undefined, "no session exists before the callback is validated");
  lastTokenRequest = null;
  const proxied = await request("/auth/google/callback", { method: "POST", body: { state, code: "mock-code" }, cookies });
  assert.equal(proxied.response.status, 200);
  assert.equal(proxied.data.redirect, "/auth/callback?google=success", "proxy JSON redirects use an internal path accepted by the frontend relay");
  assert.equal(safeRelayRedirect(proxied.data.redirect), "/auth/callback?google=success");
  assert.equal(lastTokenRequest?.code, "mock-code");
  assert.equal(lastTokenRequest?.codeVerifier, "verifier-for-tests", "the POST relay still uses the stored PKCE verifier");
  assert.match(lastTokenRequest?.redirect_uri, /\/api\/auth\/google\/callback$/);
  assert.ok(cookies.values.fs_refresh, "the proxied callback issues the refresh cookie");
  assert.ok(cookies.values.fs_csrf, "the proxied callback issues the CSRF cookie");
  const sessions = await get(db, "SELECT COUNT(*) AS n FROM sessions s JOIN users u ON u.id=s.user_id WHERE u.google_sub=?", ["oauth-proxy-sub"]);
  assert.equal(sessions.n, 1, "the relay creates one session, not a duplicate");

  const replay = await request("/auth/google/callback", { method: "POST", body: { state, code: "mock-code" } });
  assert.equal(replay.response.status, 200);
  assert.equal(replay.data.redirect, "/auth/callback?error=invalid_state");
  assert.equal(safeRelayRedirect(replay.data.redirect), "/auth/callback?error=invalid_state");
  const sessionsAfterReplay = await get(db, "SELECT COUNT(*) AS n FROM sessions s JOIN users u ON u.id=s.user_id WHERE u.google_sub=?", ["oauth-proxy-sub"]);
  assert.equal(sessionsAfterReplay.n, 1, "a replayed POST relay creates no second session");
});

test("proxy-started POST relay rejects an expired flow without creating a session", async () => {
  const cookies = cookieJar();
  const started = await request("/auth/google/start", { method: "POST", body: { oauth_proxy: true }, cookies });
  assert.equal(started.response.status, 200);
  const state = new URL(started.data.url).searchParams.get("state");
  await run(db, "UPDATE oauth_flows SET expires_at=? WHERE state_hash=?", [new Date(Date.now() - 1000).toISOString(), hash(state)]);
  const expired = await request("/auth/google/callback", { method: "POST", body: { state, code: "mock-code" }, cookies });
  assert.equal(expired.response.status, 200);
  assert.equal(expired.data.redirect, "/auth/callback?error=expired_flow");
  assert.equal(safeRelayRedirect(expired.data.redirect), "/auth/callback?error=expired_flow");
  assert.equal(cookies.values.fs_refresh, undefined, "an expired POST relay creates no session");
});

test("Google OAuth email verification SQL uses PostgreSQL-compatible Boolean values", async () => {
  capturedSql.length = 0;
  const signupFlow = await startFlow();
  const signup = await callback(signupFlow, { identity: { sub: "oauth-bool-new-sub", email: "oauth-bool-new@example.test" } });
  assert.match(signup.response.headers.get("location"), /\/auth\/callback\?google=success$/);
  const insert = capturedSql.find((sql) => /INSERT INTO users\b/i.test(sql) && /email_verified/i.test(sql));
  assert.ok(insert, "Google signup must insert a user");
  assert.match(insert, /,\s*TRUE\s*,\s*CURRENT_TIMESTAMP\s*\)/i, "Google signup must set email_verified with TRUE");
  assert.match(insert, /RETURNING\s+id/i, "Google signup insert must return its generated PostgreSQL id");
  assert.doesNotMatch(insert, /'customer'\s*,\s*'active'\s*,\s*\?\s*,\s*1\s*,/i, "Google signup must not use an integer for email_verified");
  assert.match(translateSqliteSqlToPostgres(insert), /,\s*TRUE\s*,\s*CURRENT_TIMESTAMP\s*\)/i);
  assert.match(translateSqliteSqlToPostgres(insert), /RETURNING\s+id/i);
  const inserted = await get(db, "SELECT email_verified, google_sub FROM users WHERE google_sub=?", ["oauth-bool-new-sub"]);
  assert.equal(Number(inserted.email_verified), 1, "SQLite accepts TRUE for the Boolean column");
  assert.equal(inserted.google_sub, "oauth-bool-new-sub");

  await run(db, "INSERT INTO users(name,email,password,password_hash,role,status,email_verified,email_verified_at) VALUES(?,?,?,?,?,'active',0,NULL)", ["Pending OAuth User", "oauth-bool-pending@gmail.com", "x", "x", "customer"]);
  capturedSql.length = 0;
  const linkFlow = await startFlow();
  const linked = await callback(linkFlow, { identity: { sub: "oauth-bool-link-sub", email: "oauth-bool-pending@gmail.com" } });
  assert.match(linked.response.headers.get("location"), /\/auth\/callback\?google=success$/);
  const update = capturedSql.find((sql) => /UPDATE users SET google_sub=\?/i.test(sql) && /email_verified/i.test(sql));
  assert.ok(update, "Google login must verify and link an existing pending account");
  assert.match(update, /email_verified\s*=\s*TRUE/i, "Google link must set email_verified with TRUE");
  assert.match(update, /email_verified\s*=\s*FALSE/i, "Google link must compare email_verified with FALSE");
  assert.doesNotMatch(update, /email_verified\s*=\s*[01]\b/i, "Google link must not use integer Boolean values");
  const translatedUpdate = translateSqliteSqlToPostgres(update);
  assert.match(translatedUpdate, /email_verified\s*=\s*TRUE/i);
  assert.match(translatedUpdate, /email_verified\s*=\s*FALSE/i);
  const linkedRow = await get(db, "SELECT email_verified, google_sub FROM users WHERE email=?", ["oauth-bool-pending@gmail.com"]);
  assert.equal(Number(linkedRow.email_verified), 1, "SQLite accepts TRUE and FALSE for the Boolean column");
  assert.equal(linkedRow.google_sub, "oauth-bool-link-sub");
});
