import test from "node:test";
import assert from "node:assert/strict";
import { collectSetCookies, onRequest } from "../functions/api/[[path]].js";

const cookies = [
  "fs_refresh=fixture; Expires=Wed, 21 Oct 2037 07:28:00 GMT; Path=/api; HttpOnly; Secure",
  "fs_csrf=fixture; Path=/api; Secure",
];

test("prefers Cloudflare getAll and preserves expiry commas", () => {
  assert.deepEqual(collectSetCookies({ getAll: name => {
    assert.equal(name, "Set-Cookie");
    return cookies;
  }, getSetCookie: () => { throw new Error("unexpected API"); } }), cookies);
});

test("supports getSetCookie when getAll is unavailable", () => {
  assert.deepEqual(collectSetCookies({ getSetCookie: () => cookies }), cookies);
});

test("rejects unavailable or folded cookie headers without splitting", () => {
  assert.deepEqual(collectSetCookies({ get: () => null }), []);
  assert.throws(() => collectSetCookies({ get: () => cookies.join(", ") }), /Cookie headers unavailable/);
  assert.throws(() => collectSetCookies({ getSetCookie: () => [cookies.join(", ")] }), /Invalid cookie headers/);
  assert.throws(() => collectSetCookies({ getAll: () => [cookies.join(", ")] }), /Invalid cookie headers/);
});

test("proxy gates diagnostic logs and preserves separate headers", async () => {
  const fetchBefore = globalThis.fetch;
  const infoBefore = console.info;
  const logs = [];
  try {
    console.info = (...args) => logs.push(args);
    globalThis.fetch = async () => new Response("{}", { headers: cookies.map(cookie => ["set-cookie", cookie]) });
    for (const flag of [undefined, "", "false", "TRUE", " true", "true"]) {
      const response = await onRequest({
        request: new Request("https://store.pages.dev/api/auth/google/callback", { method: "POST" }),
        env: { BACKEND_ORIGIN: "https://api.example.test", GOOGLE_OAUTH_DIAGNOSTICS: flag },
      });
      assert.equal(response.headers.getSetCookie().length, 2);
      assert.equal(logs.length, flag === "true" ? 1 : 0);
    }
    assert.deepEqual(logs, [["Google OAuth proxy diagnostic", {
      getAllAvailable: false, getSetCookieAvailable: true, upstreamCookieHeaders: 2, appendedCookieHeaders: 2,
    }]]);
  } finally {
    globalThis.fetch = fetchBefore;
    console.info = infoBefore;
  }
});

test("proxy fails closed when upstream cookies cannot be retrieved separately", async () => {
  const fetchBefore = globalThis.fetch;
  try {
    globalThis.fetch = async () => ({ headers: { get: () => cookies.join(", "), *[Symbol.iterator]() {} } });
    const response = await onRequest({
      request: new Request("https://store.pages.dev/api/auth/google/callback", { method: "POST" }),
      env: { BACKEND_ORIGIN: "https://api.example.test" },
    });
    assert.equal(response.status, 502);
    assert.equal(response.headers.get("set-cookie"), null);
  } finally {
    globalThis.fetch = fetchBefore;
  }
});
