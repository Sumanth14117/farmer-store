import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import { Buffer } from "node:buffer";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const moduleUrl = pathToFileURL(path.join(here, "..", "functions", "api", "[[path]].js")).href;
const { onRequest, resolveBackendOrigin } = await import(moduleUrl);

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

test("pages proxy restricts BACKEND_ORIGIN to a plain http(s) origin", () => {
  assert.equal(resolveBackendOrigin("https://farmer-api.onrender.com/"), "https://farmer-api.onrender.com");
  assert.equal(resolveBackendOrigin("http://127.0.0.1:4000"), "http://127.0.0.1:4000");
  for (const value of ["", "not a url", "ftp://example.test", "https://user:pass@example.test", "https://example.test/path", "https://example.test?x=1"]) {
    assert.equal(resolveBackendOrigin(value), null, `must reject ${value}`);
  }
});

test("pages proxy forwards method, query, body, cookies and set-cookie to the configured backend", async () => {
  const received = [];
  const backend = await listen((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      received.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() });
      res.writeHead(201, {
        "content-type": "application/json",
        "set-cookie": ["refresh=abc; HttpOnly; Secure; SameSite=Lax", "csrf=xyz; Secure; SameSite=Lax"],
      });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  try {
    const origin = `http://127.0.0.1:${backend.address().port}`;
    const request = new Request("https://store.pages.dev/api/orders?page=2", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: "session=one", authorization: "Bearer token" },
      body: JSON.stringify({ productId: 3 }),
    });
    const response = await onRequest({ request, env: { BACKEND_ORIGIN: origin } });
    assert.equal(response.status, 201);
    assert.deepEqual(await response.json(), { ok: true });
    assert.equal(received.length, 1);
    assert.equal(received[0].method, "POST");
    assert.equal(received[0].url, "/api/orders?page=2");
    assert.equal(received[0].body, JSON.stringify({ productId: 3 }));
    assert.equal(received[0].headers.cookie, "session=one");
    assert.equal(received[0].headers.authorization, "Bearer token");
    const cookies = response.headers.getSetCookie();
    assert.equal(cookies.length, 2, "both Set-Cookie headers are preserved independently");
    assert.ok(cookies.some((value) => value.startsWith("refresh=abc")));
    assert.ok(cookies.some((value) => value.startsWith("csrf=xyz")), "the second Set-Cookie header is preserved");
  } finally {
    await new Promise((resolve) => backend.close(resolve));
  }
});

test("pages proxy forwards the Google relay POST JSON body, state cookie, and multiple Set-Cookie headers", async () => {
  const received = [];
  const backend = await listen((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      received.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() });
      res.writeHead(200, {
        "content-type": "application/json",
        "set-cookie": [
          "fs_refresh=opaque-refresh-value; Path=/api; HttpOnly; Secure; SameSite=None",
          "fs_csrf=opaque-csrf-value; Path=/api; Secure; SameSite=None",
          "fs_oauth_state_p.abc=; Path=/api/auth/google; Max-Age=0; Secure; SameSite=Lax",
        ],
      });
      res.end(JSON.stringify({ redirect: "/auth/callback?google=success" }));
    });
  });
  try {
    const origin = `http://127.0.0.1:${backend.address().port}`;
    const payload = JSON.stringify({ state: "p.abc", code: "relay-code-1" });
    const request = new Request("https://store.pages.dev/api/auth/google/callback", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://store.pages.dev", cookie: "fs_oauth_state_p.abc=p.abc" },
      body: payload,
    });
    const response = await onRequest({ request, env: { BACKEND_ORIGIN: origin } });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { redirect: "/auth/callback?google=success" });
    assert.equal(received.length, 1);
    assert.equal(received[0].method, "POST");
    assert.equal(received[0].url, "/api/auth/google/callback", "the relay callback has no OAuth query string");
    assert.equal(received[0].body, payload, "the JSON body is forwarded unchanged");
    assert.equal(received[0].headers.cookie, "fs_oauth_state_p.abc=p.abc", "the state cookie is forwarded");
    assert.equal(received[0].headers.origin, "https://store.pages.dev", "the browser Origin header is forwarded for CSRF validation");
    const cookies = response.headers.getSetCookie();
    assert.equal(cookies.length, 3, "refresh, CSRF, and state-clear Set-Cookie headers survive");
    assert.ok(cookies.some((value) => value.startsWith("fs_refresh=opaque-refresh-value;") && /Path=\/api/i.test(value) && /HttpOnly/i.test(value) && /Secure/i.test(value) && /SameSite=None/i.test(value) && !/Domain=/i.test(value)));
    assert.ok(cookies.some((value) => value.startsWith("fs_csrf=opaque-csrf-value;") && /Path=\/api/i.test(value) && !/HttpOnly/i.test(value) && /Secure/i.test(value) && /SameSite=None/i.test(value) && !/Domain=/i.test(value)));
    assert.ok(cookies.some((value) => value.startsWith("fs_oauth_state_p.abc=;")));
  } finally {
    await new Promise((resolve) => backend.close(resolve));
  }
});

test("pages proxy forwards /api session cookies on refresh and returns rotated multiple Set-Cookie headers", async () => {
  const received = [];
  const backend = await listen((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      received.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() });
      res.writeHead(200, {
        "content-type": "application/json",
        "set-cookie": [
          "fs_refresh=opaque-rotated-refresh; Path=/api; HttpOnly; Secure; SameSite=None",
          "fs_csrf=opaque-rotated-csrf; Path=/api; Secure; SameSite=None",
        ],
      });
      res.end(JSON.stringify({ accessToken: "opaque-access", user: { id: 1, role: "customer" }, csrfToken: "opaque-rotated-csrf" }));
    });
  });
  try {
    const origin = `http://127.0.0.1:${backend.address().port}`;
    const request = new Request("https://store.pages.dev/api/auth/refresh", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://store.pages.dev",
        cookie: "fs_refresh=opaque-refresh; fs_csrf=opaque-csrf",
        "x-csrf-token": "opaque-csrf",
      },
      body: "{}",
    });
    const response = await onRequest({ request, env: { BACKEND_ORIGIN: origin } });
    assert.equal(response.status, 200);
    assert.equal(received.length, 1);
    assert.equal(received[0].method, "POST");
    assert.equal(received[0].url, "/api/auth/refresh");
    assert.equal(received[0].headers.cookie, "fs_refresh=opaque-refresh; fs_csrf=opaque-csrf", "both /api cookies reach the backend refresh route");
    assert.equal(received[0].headers["x-csrf-token"], "opaque-csrf", "the CSRF proof is forwarded unchanged");
    assert.equal(received[0].headers.origin, "https://store.pages.dev");
    const cookies = response.headers.getSetCookie();
    assert.equal(cookies.length, 2, "the rotated refresh and CSRF cookies are preserved independently");
    assert.ok(cookies.some((value) => value.startsWith("fs_refresh=opaque-rotated-refresh;") && /Path=\/api/i.test(value) && /HttpOnly/i.test(value) && /Secure/i.test(value) && /SameSite=None/i.test(value)));
    assert.ok(cookies.some((value) => value.startsWith("fs_csrf=opaque-rotated-csrf;") && /Path=\/api/i.test(value) && /SameSite=None/i.test(value)));
  } finally {
    await new Promise((resolve) => backend.close(resolve));
  }
});

test("pages proxy fails closed when BACKEND_ORIGIN is missing or the backend is unreachable", async () => {
  const missing = await onRequest({ request: new Request("https://store.pages.dev/api/health"), env: {} });
  assert.equal(missing.status, 503);
  assert.deepEqual(await missing.json(), { error: "Service unavailable" });

  const unreachable = await onRequest({ request: new Request("https://store.pages.dev/api/health"), env: { BACKEND_ORIGIN: "http://127.0.0.1:1" } });
  assert.equal(unreachable.status, 502);
  assert.deepEqual(await unreachable.json(), { error: "Service unavailable" });
});
