import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { clearAccessToken, getSessionTrust, setAccessToken, setSessionTrust } from "../src/api.js";
import { AUTH_SIGNAL_KEY, isLogoutSignalEvent, writeAuthSignal } from "../src/authSignal.js";
import { readAuthSummary, writeAuthSummary } from "../src/authSummary.js";
import {
  allowSessionRecovery,
  isSessionRecoveryBlocked,
  resetTabSession,
} from "../src/sessionReset.js";
import { endSession, restoreSession, revalidateSession } from "../src/sessionRestore.js";

const USER = { id: 41, name: "Asha", role: "customer" };

function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => { data.set(key, String(value)); },
    removeItem: (key) => { data.delete(key); },
    dump: () => Object.fromEntries(data),
  };
}

test("a storage logout clears the token, identity and blocks a focus restore", async () => {
  const oldFetch = globalThis.fetch;
  const storage = memoryStorage();
  try {
    allowSessionRecovery();
    // 1. Tab B holds a valid token and a saved identity.
    setAccessToken("tab-b-token");
    writeAuthSummary(storage, USER);
    assert.equal(getSessionTrust(), "verified");

    // 2. Tab A signs out while BroadcastChannel is unavailable: only the marker exists.
    writeAuthSignal(storage);

    // 3. Tab B receives the storage event.
    const event = { key: AUTH_SIGNAL_KEY, newValue: storage.getItem(AUTH_SIGNAL_KEY) };
    assert.equal(isLogoutSignalEvent(event, storage), true);

    // 4. Tab B clears the module token, the saved identity and blocks recovery.
    resetTabSession({ storage });
    assert.equal(getSessionTrust(), "anonymous");
    assert.equal(readAuthSummary(storage), null);
    assert.equal(isSessionRecoveryBlocked(), true);

    // 5. A focus event revalidates the session.
    let fetchCalls = 0;
    globalThis.fetch = async () => {
      fetchCalls += 1;
      return new Response(JSON.stringify({ user: USER }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };
    const result = await revalidateSession({ storage });

    // 6. No request is sent and the old session is not restored.
    assert.equal(fetchCalls, 0, "no authenticated request leaves the browser");
    assert.equal(result.status, "anonymous");
    assert.equal(readAuthSummary(storage), null, "the identity is not rewritten");
  } finally {
    globalThis.fetch = oldFetch;
    allowSessionRecovery();
    setSessionTrust("anonymous");
  }
});

test("the resetting tab does not create another cross-tab signal", () => {
  const storage = memoryStorage();
  allowSessionRecovery();
  setAccessToken("tab-b-token");
  assert.equal(resetTabSession({ storage }), undefined);
  assert.equal(storage.dump()[AUTH_SIGNAL_KEY], undefined, "no signal loop");
  allowSessionRecovery();
  setSessionTrust("anonymous");
});

test("a new sign-in allows session recovery again", async () => {
  const oldFetch = globalThis.fetch;
  const storage = memoryStorage();
  try {
    resetTabSession({ storage });
    assert.equal(isSessionRecoveryBlocked(), true);
    allowSessionRecovery();
    setAccessToken("new-token");
    globalThis.fetch = async () => new Response(JSON.stringify({ user: USER }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
    const result = await revalidateSession({ storage });
    assert.equal(result.status, "verified");
    assert.deepEqual(readAuthSummary(storage), USER);
  } finally {
    globalThis.fetch = oldFetch;
    allowSessionRecovery();
    setSessionTrust("anonymous");
  }
});

test("an explicit sign-out also blocks silent recovery", async () => {
  const storage = memoryStorage();
  allowSessionRecovery();
  await endSession({ storage, session: { setSessionTrust }, signOut: async () => {} });
  assert.equal(isSessionRecoveryBlocked(), true);
  allowSessionRecovery();
});

test("a logout marker blocks startup recovery after a reload", async () => {
  const storage = memoryStorage();
  allowSessionRecovery();
  writeAuthSignal(storage);
  writeAuthSummary(storage, USER);
  let calls = 0;
  const session = {
    initializeSession: async () => {
      calls += 1;
      return { accessToken: "token", user: USER };
    },
    setAccessToken: () => {},
    setSessionTrust: () => {},
    getCurrentUser: async () => ({ user: USER }),
  };
  const result = await restoreSession({ storage, session });
  assert.equal(result.status, "anonymous");
  assert.equal(calls, 0, "no refresh request after a reload");
  assert.equal(readAuthSummary(storage), null, "the old identity is removed");
  assert.notEqual(storage.getItem(AUTH_SIGNAL_KEY), null, "the marker stays");
  allowSessionRecovery();
});

test("an explicit sign-in removes the logout marker", () => {
  const oldLocalStorage = globalThis.localStorage;
  globalThis.localStorage = memoryStorage();
  try {
    writeAuthSignal(globalThis.localStorage);
    assert.notEqual(globalThis.localStorage.getItem(AUTH_SIGNAL_KEY), null);
    setAccessToken("login-token");
    assert.equal(globalThis.localStorage.getItem(AUTH_SIGNAL_KEY), null, "the marker is gone");
  } finally {
    globalThis.localStorage = oldLocalStorage;
    clearAccessToken({ broadcast: false });
  }
});

test("logout keeps a newer sign-in visible", () => {
  const source = readFileSync(fileURLToPath(new URL("../src/AuthContext.jsx", import.meta.url)), "utf8");
  assert.match(source, /const generation = getSessionGeneration\(\);/);
  assert.match(source, /getSessionTrust\(\) === "verified"/);
  assert.match(source, /allowSessionRecovery\(\)/);
});

test("the auth context resets the tab session when it expires", () => {
  const source = readFileSync(fileURLToPath(new URL("../src/AuthContext.jsx", import.meta.url)), "utf8");
  assert.match(source, /resetTabSession\(\)/);
  assert.match(source, /sequence\.invalidate\(\)/);
  assert.match(source, /allowSessionRecovery\(\)/);
});
