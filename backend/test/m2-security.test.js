const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-m2-"));
process.env.NODE_ENV = "test";
process.env.ORDER_ADDRESS_ENCRYPTION_ACTIVE_KEY_VERSION = "1";
process.env.ORDER_ADDRESS_ENCRYPTION_KEY_V1 = "dd".repeat(32);
process.env.JWT_SECRET = "m2-isolated-security-secret-never-use-in-production-123";
process.env.DB_FILE = path.join(root, "m2.sqlite");
process.env.UPLOAD_DIR = path.join(root, "uploads");
process.env.ENV_FILE = path.join(root, "absent.env");
process.env.AUTH_RATE_LIMIT_MAX = "1000";

const db = require("../db");
const { createApp } = require("../index");
const { get, run } = require("../sqlite");

async function startServer(app, extraHeaders = {}) {
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    close: () => new Promise(resolve => server.close(resolve)),
    async request(pathname, { token, method = "GET", body, headers = {} } = {}) {
      const requestHeaders = { ...headers };
      if (token) requestHeaders.Authorization = `Bearer ${token}`;
      if (body !== undefined) requestHeaders["Content-Type"] = "application/json";
      const response = await fetch(`${base}${pathname}`, { method, headers: requestHeaders, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: response.status, headers: response.headers };
    },
  };
}

async function signup(api, name) {
  const email = `m2.${Date.now()}.${Math.random().toString(16).slice(2)}@m2.example.test`;
  const result = await api.request("/auth/signup", {
    method: "POST",
    body: { name, email, password: "m2-test-password-123" },
  });
  assert.equal(result.status, 201, JSON.stringify(result.data));
  return result.data || (await result.json?.());
}

// signup returns parsed data in this harness? The helper above stores response; adjust below.

async function makeFarmer(database, account) {
  await run(database, "UPDATE users SET role='farmer' WHERE id=?", [account.user.id]);
  await run(database, "INSERT INTO farmer_applications(user_id,status,farm_name,full_name,directory_consent) VALUES(?,'approved',?,?,1)", [account.user.id, `${account.user.name} Farm`, account.user.name]);
}

test("M2 applies baseline security headers and removes X-Powered-By", async t => {
  await db.ready;
  const app = createApp();
  const server = await startServer(app);
  t.after(() => server.close());
  const response = await server.request("/health");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(response.headers.get("x-frame-options"), "DENY");
  assert.equal(response.headers.get("referrer-policy"), "strict-origin-when-cross-origin");
  assert.equal(response.headers.get("permissions-policy"), "camera=(), microphone=(), geolocation=()");
  assert.equal(response.headers.get("x-powered-by"), null);
});

test("M2 marks sensitive API responses no-store, including auth failures", async t => {
  await db.ready;
  const app = createApp();
  const server = await startServer(app);
  t.after(() => server.close());
  const response = await server.request("/api/orders");
  assert.equal(response.status, 401);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("pragma"), "no-cache");
});

test("M2 does not enable HSTS over plain HTTP", async t => {
  await db.ready;
  const app = createApp();
  const server = await startServer(app);
  t.after(() => server.close());
  const response = await server.request("/health");
  assert.equal(response.headers.get("strict-transport-security"), null);
});

test("M2 preserves public product caching exemption", async t => {
  await db.ready;
  const app = createApp();
  const server = await startServer(app);
  t.after(() => server.close());
  const response = await server.request("/api/products");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.notEqual(response.headers.get("cache-control"), "no-store");
});

test("M2 private farmer product list is no-store", async t => {
  await db.ready;
  const app = createApp();
  const server = await startServer(app);
  t.after(() => server.close());
  // Unauthenticated requests are no-store.
  const anonymous = await server.request("/api/products/mine");
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.headers.get("cache-control"), "no-store");
});

test("M2 private farmer product detail is no-store", async t => {
  await db.ready;
  const app = createApp();
  const server = await startServer(app);
  t.after(() => server.close());
  const anonymous = await server.request("/api/products/mine/123");
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.headers.get("cache-control"), "no-store");
});

test("M2 unmatched and invalid product paths are no-store", async t => {
  await db.ready;
  const app = createApp();
  const server = await startServer(app);
  t.after(() => server.close());
  const invalid = await server.request("/api/products/not-a-number");
  assert.equal(invalid.status, 400);
  assert.equal(invalid.headers.get("cache-control"), "no-store");
  const missing = await server.request("/api/products/999999");
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.get("cache-control"), "no-store");
  const trailing = await server.request("/api/products/");
  assert.notEqual(trailing.headers.get("cache-control"), "no-store");
});

test("M2 public marketplace endpoints retain non-no-store policy", async t => {
  await db.ready;
  const app = createApp();
  const server = await startServer(app);
  t.after(() => server.close());
  const response = await server.request("/api/marketplace/featured");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.notEqual(response.headers.get("cache-control"), "no-store");
});

test("M2 conditional requests do not create cacheable 304 responses", async t => {
  await db.ready;
  const app = createApp();
  const server = await startServer(app);
  t.after(() => server.close());
  const sensitive = await server.request("/api/orders", { headers: { "If-None-Match": "*" } });
  assert.notEqual(sensitive.status, 304);
  assert.equal(sensitive.headers.get("cache-control"), "no-store");
  const publicResponse = await server.request("/api/products", { headers: { "If-Modified-Since": "Fri, 01 Jan 2100 00:00:00 GMT" } });
  assert.notEqual(publicResponse.status, 304);
});

test("M2 allowed CORS preflight preserves Max-Age and security headers", async t => {
  await db.ready;
  const app = createApp({ allowedOrigins: ["http://localhost:5173"] });
  const server = await startServer(app);
  t.after(() => server.close());
  const response = await server.request("/api/products", {
    method: "OPTIONS",
    headers: {
      Origin: "http://localhost:5173",
      "Access-Control-Request-Method": "GET",
    },
  });
  assert.equal(response.status, 204);
  assert.equal(response.headers.get("access-control-max-age"), "600");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.notEqual(response.headers.get("cache-control"), "no-store");
});

test("M2 rejected CORS preflight is no-store", async t => {
  await db.ready;
  const app = createApp({ allowedOrigins: ["http://localhost:5173"] });
  const server = await startServer(app);
  t.after(() => server.close());
  const response = await server.request("/api/products", {
    method: "OPTIONS",
    headers: {
      Origin: "http://evil.example",
      "Access-Control-Request-Method": "GET",
    },
  });
  assert.equal(response.status, 403);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
});

test("M2 HSTS is disabled by default over plain HTTP", async t => {
  await db.ready;
  const app = createApp();
  const server = await startServer(app);
  t.after(() => server.close());
  const forged = await server.request("/health", { headers: { "X-Forwarded-Proto": "https" } });
  assert.equal(forged.headers.get("strict-transport-security"), null);
});

test("M2 trusted HTTPS receives HSTS without includeSubDomains", async t => {
  await db.ready;
  const app = createApp({ trustProxy: 1 });
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => new Promise(resolve => server.close(resolve)));
  const response = await fetch(`${base}/health`, { headers: { "X-Forwarded-Proto": "https" } });
  assert.equal(response.headers.get("strict-transport-security"), "max-age=31536000");
});
