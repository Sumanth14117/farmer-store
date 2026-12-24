import test from "node:test";
import assert from "node:assert/strict";
import {
  apiRequest,
  clearAccessToken,
  getSessionGeneration,
  getSessionTrust,
  initializeSession,
  logoutUser,
  setAccessToken,
  setSessionTrust,
} from "../src/api.js";
import { AUTH_SIGNAL_KEY } from "../src/authSignal.js";
import { readAuthSummary } from "../src/authSummary.js";
import { allowSessionRecovery } from "../src/sessionReset.js";
import { restoreSession } from "../src/sessionRestore.js";

const USER = { id: 41, name: "Asha", role: "customer" };

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => { data.set(key, String(value)); },
    removeItem: (key) => { data.delete(key); },
  };
}

async function waitFor(condition) {
  for (let i = 0; i < 200; i += 1) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("condition was not met in time");
}

test.beforeEach(() => {
  clearAccessToken({ broadcast: false });
  allowSessionRecovery();
  setSessionTrust("anonymous");
});

test("a refresh that completes after a logout does not restore a token", async () => {
  const oldFetch = globalThis.fetch;
  let releaseRefresh;
  const gate = new Promise((resolve) => { releaseRefresh = resolve; });
  let refreshStarted;
  const started = new Promise((resolve) => { refreshStarted = resolve; });
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/auth/csrf")) return jsonResponse({ csrfToken: "csrf" });
    refreshStarted();
    await gate;
    return jsonResponse({ accessToken: "late-token", user: USER, csrfToken: "csrf" });
  };
  try {
    const pending = initializeSession();
    await started;
    clearAccessToken({ broadcast: false });
    releaseRefresh();
    assert.equal(await pending, null);
    assert.equal(getSessionTrust(), "anonymous");
    let seen = "not-checked";
    globalThis.fetch = async (_url, options) => {
      seen = options.headers.get("Authorization");
      return jsonResponse({});
    };
    await apiRequest("/orders");
    assert.equal(seen, null, "the late refresh must not authenticate the tab");
  } finally {
    globalThis.fetch = oldFetch;
  }
});

test("a restore that completes after a logout writes no summary", async () => {
  const storage = memoryStorage();
  allowSessionRecovery();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let restoreStarted;
  const started = new Promise((resolve) => { restoreStarted = resolve; });
  let tokenWrites = 0;
  const session = {
    initializeSession: async () => {
      restoreStarted();
      await gate;
      return { accessToken: "late-token", user: USER };
    },
    setAccessToken: () => { tokenWrites += 1; },
    setSessionTrust: () => {},
    getCurrentUser: async () => ({ user: USER }),
  };
  const pending = restoreSession({ storage, session });
  await started;
  clearAccessToken({ broadcast: false });
  release();
  const result = await pending;
  assert.equal(result.status, "unchanged");
  assert.equal(tokenWrites, 0, "the stale restore must not set a token");
  assert.equal(readAuthSummary(storage), null, "the stale restore must not write a summary");
});

test("a stale refresh cannot overwrite a newer sign-in", async () => {
  const oldFetch = globalThis.fetch;
  let releaseRefresh;
  const gate = new Promise((resolve) => { releaseRefresh = resolve; });
  let refreshStarted;
  const started = new Promise((resolve) => { refreshStarted = resolve; });
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/auth/csrf")) return jsonResponse({ csrfToken: "csrf" });
    refreshStarted();
    await gate;
    return jsonResponse({ accessToken: "late-token", user: USER, csrfToken: "csrf" });
  };
  try {
    const pending = initializeSession();
    await started;
    setAccessToken("login-token");
    releaseRefresh();
    assert.equal(await pending, null);
    assert.equal(getSessionTrust(), "verified");
    let seen = "not-checked";
    globalThis.fetch = async (_url, options) => {
      seen = options.headers.get("Authorization");
      return jsonResponse({});
    };
    await apiRequest("/orders");
    assert.equal(seen, "Bearer login-token", "the new sign-in wins");
  } finally {
    globalThis.fetch = oldFetch;
  }
});

test("concurrent refresh calls share one request", async () => {
  const oldFetch = globalThis.fetch;
  const calls = { csrf: 0, refresh: 0 };
  globalThis.fetch = async (url) => {
    const path = String(url);
    await new Promise((resolve) => setTimeout(resolve, 10));
    if (path.endsWith("/auth/csrf")) {
      calls.csrf += 1;
      return jsonResponse({ csrfToken: "csrf" });
    }
    calls.refresh += 1;
    return jsonResponse({ accessToken: "shared", user: USER, csrfToken: "csrf" });
  };
  try {
    const [first, second] = await Promise.all([initializeSession(), initializeSession()]);
    assert.equal(calls.csrf, 1, "one CSRF request");
    assert.equal(calls.refresh, 1, "one refresh request");
    assert.equal(first.accessToken, "shared");
    assert.deepEqual(second, first);
  } finally {
    globalThis.fetch = oldFetch;
  }
});

test("a late 401 cannot start a refresh for a newer sign-in", async () => {
  const oldFetch = globalThis.fetch;
  const oldWindow = globalThis.window;
  const events = [];
  globalThis.window = { dispatchEvent: event => events.push(event.type) };
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const paths = [];
  globalThis.fetch = async url => {
    paths.push(String(url));
    await gate;
    return jsonResponse({ error: "Authentication required" }, 401);
  };
  try {
    setAccessToken("old-token");
    const pending = apiRequest("/orders");
    setAccessToken("new-token");
    release();
    await assert.rejects(pending, error => error.name === "StaleSessionError");
    assert.equal(paths.length, 1, "no CSRF or refresh request for the newer session");
    assert.deepEqual(events, []);
    assert.equal(getSessionTrust(), "verified");
    let authorization;
    globalThis.fetch = async (_url, options) => {
      authorization = options.headers.get("Authorization");
      return jsonResponse({});
    };
    await apiRequest("/orders");
    assert.equal(authorization, "Bearer new-token");
  } finally {
    globalThis.fetch = oldFetch;
    globalThis.window = oldWindow;
  }
});

test("a 401 retry that becomes stale does not clear a newer sign-in", async () => {
  const oldFetch = globalThis.fetch;
  const oldWindow = globalThis.window;
  const events = [];
  globalThis.window = { dispatchEvent: (event) => events.push(event.type) };
  let releaseRefresh;
  const gate = new Promise((resolve) => { releaseRefresh = resolve; });
  let refreshStarted;
  const started = new Promise((resolve) => { refreshStarted = resolve; });
  globalThis.fetch = async (url) => {
    const path = String(url);
    if (path.endsWith("/orders")) return jsonResponse({ error: "Authentication required" }, 401);
    if (path.endsWith("/auth/csrf")) return jsonResponse({ csrfToken: "csrf" });
    if (path.endsWith("/auth/refresh")) {
      refreshStarted();
      await gate;
      return jsonResponse({ accessToken: "late-token", user: USER, csrfToken: "csrf" });
    }
    return jsonResponse({});
  };
  try {
    setAccessToken("old-token");
    const pending = apiRequest("/orders");
    await started;
    setAccessToken("new-token");
    releaseRefresh();
    await assert.rejects(pending, (error) => error.name === "StaleSessionError");
    assert.equal(getSessionTrust(), "verified");
    assert.deepEqual(events, [], "no expiry event for the new session");
    let seen = "not-checked";
    globalThis.fetch = async (_url, options) => {
      seen = options.headers.get("Authorization");
      return jsonResponse({});
    };
    await apiRequest("/orders");
    assert.equal(seen, "Bearer new-token", "the new session stays valid");
  } finally {
    globalThis.fetch = oldFetch;
    globalThis.window = oldWindow;
  }
});

test("a logout in flight does not clear a newer sign-in", async () => {
  const oldFetch = globalThis.fetch;
  const oldLocalStorage = globalThis.localStorage;
  const storage = memoryStorage();
  globalThis.localStorage = storage;
  let releaseCsrf;
  const gate = new Promise((resolve) => { releaseCsrf = resolve; });
  let csrfStarted;
  const started = new Promise((resolve) => { csrfStarted = resolve; });
  const paths = [];
  globalThis.fetch = async (url) => {
    const path = String(url);
    paths.push(path);
    if (path.endsWith("/auth/csrf")) {
      csrfStarted();
      await gate;
      return jsonResponse({ csrfToken: "csrf" });
    }
    return jsonResponse({});
  };
  try {
    setAccessToken("old-token");
    const pending = logoutUser();
    await started;
    setAccessToken("new-token");
    releaseCsrf();
    await pending;
    assert.equal(getSessionTrust(), "verified");
    assert.equal(storage.getItem(AUTH_SIGNAL_KEY), null, "no logout marker");
    assert.equal(paths.some((path) => path.endsWith("/auth/logout")), false, "the old logout is not sent");
    let seen = "not-checked";
    globalThis.fetch = async (_url, options) => {
      seen = options.headers.get("Authorization");
      return jsonResponse({});
    };
    await apiRequest("/orders");
    assert.equal(seen, "Bearer new-token", "the new session stays valid");
  } finally {
    globalThis.fetch = oldFetch;
    globalThis.localStorage = oldLocalStorage;
  }
});

test("a normal logout clears the session and writes the marker", async () => {
  const oldFetch = globalThis.fetch;
  const oldLocalStorage = globalThis.localStorage;
  const storage = memoryStorage();
  globalThis.localStorage = storage;
  globalThis.fetch = async (url) => {
    const path = String(url);
    if (path.endsWith("/auth/csrf")) return jsonResponse({ csrfToken: "csrf" });
    return jsonResponse({});
  };
  try {
    setAccessToken("old-token");
    await logoutUser();
    assert.equal(getSessionTrust(), "anonymous");
    assert.notEqual(storage.getItem(AUTH_SIGNAL_KEY), null, "the marker is written");
    let seen = "not-checked";
    globalThis.fetch = async (_url, options) => {
      seen = options.headers.get("Authorization");
      return jsonResponse({});
    };
    await apiRequest("/products", { auth: false });
    assert.equal(seen, null, "the token is gone");
  } finally {
    globalThis.fetch = oldFetch;
    globalThis.localStorage = oldLocalStorage;
  }
});

test("a newer sign-in is not overwritten by an old logout", () => {
  clearAccessToken({ broadcast: false });
  setSessionTrust("anonymous");
  const before = getSessionGeneration();
  setAccessToken("login-token");
  const newerSignIn = before !== getSessionGeneration() && getSessionTrust() === "verified";
  assert.equal(newerSignIn, true, "a sign-in during logout is detected");
  clearAccessToken({ broadcast: false });
  const gen = getSessionGeneration();
  const normal = gen !== getSessionGeneration() && getSessionTrust() === "verified";
  assert.equal(normal, false, "a normal logout is not treated as a newer sign-in");
});

test("a late refresh does not drop a newer refresh", async () => {
  const oldFetch = globalThis.fetch;
  const pending = [];
  globalThis.fetch = async (url) => {
    const path = String(url);
    if (path.endsWith("/auth/csrf")) return jsonResponse({ csrfToken: "csrf" });
    const index = pending.length;
    return new Promise((resolve) => {
      pending.push(() => resolve(jsonResponse({
        accessToken: `token-${index + 1}`,
        user: USER,
        csrfToken: "csrf",
      })));
    });
  };
  try {
    const first = initializeSession();
    await waitFor(() => pending.length === 1);
    clearAccessToken({ broadcast: false });
    const second = initializeSession();
    await waitFor(() => pending.length === 2);
    // The stale refresh finishes first and must not clear the newer slot.
    pending[0]();
    assert.equal(await first, null);
    pending[1]();
    const result = await second;
    assert.equal(result.accessToken, "token-2", "the newer refresh still commits");
    assert.equal(getSessionTrust(), "verified");
  } finally {
    globalThis.fetch = oldFetch;
  }
});
