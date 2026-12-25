import test from "node:test";
import assert from "node:assert/strict";
import {
  ApiError,
  clearAccessToken,
  getProducts,
  initializeSession,
  isAuthRejection,
  isRefreshRejection,
  isUnavailableError,
  setAccessToken,
  setSessionTrust,
  apiRequest,
  logoutUser,
  OFFLINE_SESSION_ERROR,
} from "../src/api.js";
import { AUTH_SIGNAL_KEY } from "../src/authSignal.js";

function jsonResponse(body, status) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function reset() {
  clearAccessToken({ broadcast: false });
  setSessionTrust("anonymous");
}

function installStorage() {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const data = new Map();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key) => (data.has(key) ? data.get(key) : null),
      setItem: (key, value) => { data.set(key, String(value)); },
      removeItem: (key) => { data.delete(key); },
    },
  });
  return {
    dump: () => Object.fromEntries(data),
    restore: () => {
      if (descriptor) Object.defineProperty(globalThis, "localStorage", descriptor);
      else delete globalThis.localStorage;
    },
  };
}

test("only an explicit 401 is an authentication rejection", () => {
  assert.equal(isAuthRejection(new ApiError("Unauthorized", 401, {})), true);
  assert.equal(isAuthRejection(new ApiError("Forbidden", 403, {})), false);
  assert.equal(isAuthRejection(new ApiError("Server error", 500, {})), false);
  assert.equal(isAuthRejection(new TypeError("Failed to fetch")), false);
  assert.equal(isAuthRejection(new ApiError("Timeout", 408, {})), false);
});

test("a refresh rejection covers 401 and 403", () => {
  assert.equal(isRefreshRejection(new ApiError("Unauthorized", 401, {})), true);
  assert.equal(isRefreshRejection(new ApiError("CSRF validation failed", 403, {})), true);
  assert.equal(isRefreshRejection(new ApiError("Bad gateway", 502, {})), false);
  assert.equal(isRefreshRejection(new TypeError("Failed to fetch")), false);
});

test("network, timeout and server errors count as unavailable", () => {
  assert.equal(isUnavailableError(new TypeError("Failed to fetch")), true);
  assert.equal(isUnavailableError(new DOMException("The operation was aborted.", "AbortError")), true);
  assert.equal(isUnavailableError(new ApiError("Timeout", 408, {})), true);
  assert.equal(isUnavailableError(new ApiError("Bad gateway", 502, {})), true);
  assert.equal(isUnavailableError(new ApiError("Service unavailable", 503, {})), true);
  assert.equal(isUnavailableError(new ApiError("Unauthorized", 401, {})), false);
  assert.equal(isUnavailableError(new ApiError("Forbidden", 403, {})), false);
});

function hangingFetch(signals) {
  return (_url, options) => new Promise((_resolve, reject) => {
    signals.push(Boolean(options.signal));
    if (!options.signal) {
      reject(new Error("the request must carry an abort signal"));
      return;
    }
    options.signal.addEventListener("abort", () => reject(new DOMException("The operation was aborted.", "AbortError")));
  });
}

test("a hung authentication fetch times out as unavailable, not signed out", async () => {
  const oldFetch = globalThis.fetch;
  const oldWindow = globalThis.window;
  const storage = installStorage();
  const events = [];
  const signals = [];
  globalThis.window = { dispatchEvent: (event) => events.push(event.type) };
  try {
    setAccessToken("keep-me");
    globalThis.fetch = hangingFetch(signals);
    assert.deepEqual(await initializeSession({ timeoutMs: 20 }), { unavailable: true });
    assert.deepEqual(signals, [true], "the auth request is bounded");
    assert.deepEqual(events, [], "a timeout is not a sign-out");
    assert.equal(storage.dump()[AUTH_SIGNAL_KEY], undefined, "other tabs are not signed out");
    let seenToken = "not-checked";
    globalThis.fetch = async (_url, options) => {
      seenToken = options.headers.get("Authorization");
      return jsonResponse({}, 200);
    };
    await apiRequest("/products", { auth: false });
    assert.equal(seenToken, "Bearer keep-me", "the token survives a timeout");
  } finally {
    globalThis.fetch = oldFetch;
    globalThis.window = oldWindow;
    storage.restore();
    reset();
  }
});

test("a timed-out /auth/me keeps the access token and emits no expiry", async () => {
  const oldFetch = globalThis.fetch;
  const oldWindow = globalThis.window;
  const signals = [];
  const events = [];
  globalThis.window = { dispatchEvent: (event) => events.push(event.type) };
  try {
    setAccessToken("keep-me");
    globalThis.fetch = hangingFetch(signals);
    await assert.rejects(apiRequest("/auth/me", { timeoutMs: 20 }), (error) => error.name === "AbortError");
    assert.deepEqual(events, []);
    let seenToken = "not-checked";
    globalThis.fetch = async (_url, options) => {
      seenToken = options.headers.get("Authorization");
      return jsonResponse({}, 200);
    };
    await apiRequest("/auth/me");
    assert.equal(seenToken, "Bearer keep-me");
  } finally {
    globalThis.fetch = oldFetch;
    globalThis.window = oldWindow;
    reset();
  }
});

test("a network failure during /auth/csrf or /auth/refresh reports unavailable, not signed out", async () => {
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new TypeError("Failed to fetch"); };
  try {
    const result = await initializeSession();
    assert.deepEqual(result, { unavailable: true });
  } finally {
    globalThis.fetch = oldFetch;
    reset();
  }
});

test("a 503 during /auth/refresh reports unavailable, not signed out", async () => {
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async () => jsonResponse({ error: "Service unavailable" }, 503);
  try {
    assert.deepEqual(await initializeSession(), { unavailable: true });
  } finally {
    globalThis.fetch = oldFetch;
    reset();
  }
});

test("a 401 during /auth/refresh ends the session and signals other tabs", async () => {
  const oldFetch = globalThis.fetch;
  const storage = installStorage();
  try {
    setAccessToken("stale-token");
    globalThis.fetch = async () => jsonResponse({ error: "Session expired" }, 401);
    assert.equal(await initializeSession(), null);
    const marker = JSON.parse(storage.dump()[AUTH_SIGNAL_KEY]);
    assert.equal(marker.type, "logout", "a confirmed expiry reaches other tabs");
  } finally {
    globalThis.fetch = oldFetch;
    storage.restore();
    reset();
  }
});

test("a 403 during /auth/refresh is not a global session expiry", async () => {
  const oldFetch = globalThis.fetch;
  const oldWindow = globalThis.window;
  const storage = installStorage();
  const events = [];
  globalThis.window = { dispatchEvent: (event) => events.push(event.type) };
  try {
    setAccessToken("stale-token");
    globalThis.fetch = async () => jsonResponse({ error: "CSRF validation failed" }, 403);
    assert.equal(await initializeSession(), null, "the refresh is unsuccessful");
    assert.deepEqual(events, ["auth:refresh-rejected"], "a 403 refresh notifies this tab without a cross-tab logout");
    assert.equal(storage.dump()[AUTH_SIGNAL_KEY], undefined, "other tabs are not signed out");
    let seenToken = "not-checked";
    globalThis.fetch = async (_url, options) => {
      seenToken = options.headers.get("Authorization");
      return jsonResponse({}, 200);
    };
    await apiRequest("/products", { auth: false });
    assert.equal(seenToken, null, "the unusable token is dropped locally");
  } finally {
    globalThis.fetch = oldFetch;
    globalThis.window = oldWindow;
    storage.restore();
    reset();
  }
});

test("a network failure during a protected request keeps the access token", async () => {
  const oldFetch = globalThis.fetch;
  let seenToken;
  try {
    setAccessToken("keep-me");
    globalThis.fetch = async () => { throw new TypeError("Failed to fetch"); };
    await assert.rejects(apiRequest("/orders"), TypeError);
    globalThis.fetch = async (_url, options) => {
      seenToken = options.headers.get("Authorization");
      return jsonResponse({ orders: [] }, 200);
    };
    await apiRequest("/orders");
    assert.equal(seenToken, "Bearer keep-me", "the token survives a network failure");
  } finally {
    globalThis.fetch = oldFetch;
    reset();
  }
});

test("a 5xx response does not emit auth:expired", async () => {
  const oldFetch = globalThis.fetch;
  const oldWindow = globalThis.window;
  const events = [];
  globalThis.window = { dispatchEvent: (event) => events.push(event.type) };
  globalThis.fetch = async () => jsonResponse({ error: "Bad gateway" }, 502);
  try {
    await assert.rejects(apiRequest("/orders"), { status: 502 });
    assert.deepEqual(events, []);
  } finally {
    globalThis.fetch = oldFetch;
    globalThis.window = oldWindow;
    reset();
  }
});

test("a 401 protected-request rejection clears the session and emits auth:expired", async () => {
  const oldFetch = globalThis.fetch;
  const oldWindow = globalThis.window;
  const events = [];
  globalThis.window = { dispatchEvent: (event) => events.push(event.type) };
  setAccessToken("rejected-token");
  globalThis.fetch = async () => jsonResponse({ error: "Invalid or expired session" }, 401);
  try {
    await assert.rejects(apiRequest("/orders"), { status: 401 });
    assert.deepEqual(events, ["auth:expired"]);
  } finally {
    globalThis.fetch = oldFetch;
    globalThis.window = oldWindow;
    reset();
  }
});

// A 403 is an authorization or policy decision, not a session decision. These
// bodies are the ones the backend actually sends.
async function expectForbiddenToPreserveSession(message) {
  const oldFetch = globalThis.fetch;
  const oldWindow = globalThis.window;
  const storage = installStorage();
  const events = [];
  globalThis.window = { dispatchEvent: (event) => events.push(event.type) };
  try {
    setAccessToken("keep-me");
    globalThis.fetch = async () => jsonResponse({ error: message }, 403);
    await assert.rejects(apiRequest("/orders"), { status: 403 });
    assert.deepEqual(events, [], `${message} must not expire the session`);
    assert.equal(storage.dump()[AUTH_SIGNAL_KEY], undefined, `${message} must not sign out other tabs`);
    let seenToken = "not-checked";
    globalThis.fetch = async (_url, options) => {
      seenToken = options.headers.get("Authorization");
      return jsonResponse({}, 200);
    };
    await apiRequest("/orders");
    assert.equal(seenToken, "Bearer keep-me", `${message} must keep the token`);
  } finally {
    globalThis.fetch = oldFetch;
    globalThis.window = oldWindow;
    storage.restore();
    reset();
  }
}

test("403 Insufficient permissions preserves authentication", async () => {
  await expectForbiddenToPreserveSession("Insufficient permissions");
});

test("403 CSRF validation failed preserves authentication", async () => {
  await expectForbiddenToPreserveSession("CSRF validation failed");
});

test("403 Origin not allowed preserves authentication", async () => {
  await expectForbiddenToPreserveSession("Origin not allowed");
});

test("403 Email verification required preserves authentication", async () => {
  await expectForbiddenToPreserveSession("Email verification required");
});

test("an unverified offline identity cannot call a protected endpoint", async () => {
  const oldFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; return jsonResponse({}, 200); };
  setSessionTrust("unverified");
  try {
    await assert.rejects(apiRequest("/orders"), { status: 0 });
    await assert.rejects(apiRequest("/orders", { method: "POST", body: "{}" }), { status: 0 });
    await assert.rejects(apiRequest("/admin/users"), (error) => error.message === OFFLINE_SESSION_ERROR && error.data.offline === true);
    assert.equal(calls, 0, "no protected request leaves the browser");
    const products = await getProducts({ limit: 1 });
    assert.deepEqual(products, {}, "the public storefront still works");
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = oldFetch;
    reset();
  }
});

test("signing out offline still clears the in-memory token", async () => {
  const oldFetch = globalThis.fetch;
  let seenToken = "not-checked";
  setAccessToken("sign-out-token");
  try {
    globalThis.fetch = async () => { throw new TypeError("Failed to fetch"); };
    await assert.rejects(logoutUser(), TypeError);
    globalThis.fetch = async (_url, options) => {
      seenToken = options.headers.get("Authorization");
      return jsonResponse({}, 200);
    };
    await apiRequest("/products", { auth: false });
    assert.equal(seenToken, null, "no token survives a local sign-out");
  } finally {
    globalThis.fetch = oldFetch;
    reset();
  }
});
