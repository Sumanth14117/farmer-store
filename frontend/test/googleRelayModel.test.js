import test from "node:test";
import assert from "node:assert/strict";
import {
  buildRelayCallbackEndpoint,
  buildRelayRequestBody,
  parseRelayFragment,
  safeRelayRedirect
} from "../src/googleRelayModel.js";

test("relay fragment parsing reads state and code from the hash", () => {
  assert.deepEqual(parseRelayFragment("#state=p.abc&code=code-1"), {
    state: "p.abc",
    code: "code-1",
    error: ""
  });
  assert.deepEqual(parseRelayFragment("#state=p.abc&error=access_denied"), {
    state: "p.abc",
    code: "",
    error: "access_denied"
  });
});

test("relay fragment parsing rejects malformed, missing, and oversized values", () => {
  for (const hash of [
    "",
    "state=p.abc&code=code-1",
    "#code=only-code",
    "#state=p.abc",
    "#state=&code=code-1",
    `#state=${"a".repeat(4097)}&code=code-1`,
    `#state=p.abc&code=${"b".repeat(4097)}`,
  ]) {
    assert.equal(parseRelayFragment(hash), null, `must reject ${hash.slice(0, 40)}`);
  }
});

test("relay callback uses a same-origin API path with no OAuth values in the URL", () => {
  const endpoint = buildRelayCallbackEndpoint("/api");
  assert.equal(endpoint, "/api/auth/google/callback");
  assert.equal(endpoint.includes("?"), false, "the relay request URL has no query string");
  assert.equal(endpoint.includes("code"), false);
  assert.equal(endpoint.includes("state"), false);
  assert.equal(buildRelayCallbackEndpoint("/api/"), "/api/auth/google/callback");
  assert.equal(buildRelayCallbackEndpoint(), "/api/auth/google/callback");
});

test("relay POST body carries state, code, or error as JSON", () => {
  assert.deepEqual(JSON.parse(buildRelayRequestBody({ state: "p.abc", code: "code-1", error: "" })), {
    state: "p.abc",
    code: "code-1"
  });
  assert.deepEqual(JSON.parse(buildRelayRequestBody({ state: "p.abc", code: "", error: "access_denied" })), {
    state: "p.abc",
    error: "access_denied"
  });
});

test("relay redirects stay on an internal frontend path", () => {
  assert.equal(safeRelayRedirect("/auth/callback?google=success"), "/auth/callback?google=success");
  assert.equal(safeRelayRedirect("/login#mfa_challenge=abc"), "/login#mfa_challenge=abc");
  assert.equal(safeRelayRedirect("https://evil.test/auth/callback"), null);
  assert.equal(safeRelayRedirect("https://farmer-store.pages.dev/auth/callback?google=success"), null, "proxy JSON redirects must be internal paths, not absolute URLs");
  assert.equal(safeRelayRedirect("//evil.test/auth/callback"), null);
  assert.equal(safeRelayRedirect("/\\evil.test"), null);
  assert.equal(safeRelayRedirect("/auth/callback\r\nX-Test: 1"), null);
  assert.equal(safeRelayRedirect(""), null);
  assert.equal(safeRelayRedirect(null), null);
});
