import test from "node:test";
import assert from "node:assert/strict";
import { ApiError } from "../src/api.js";
import { AUTH_SUMMARY_KEY } from "../src/authSummary.js";
import { endSession, restoreSession, revalidateSession } from "../src/sessionRestore.js";

function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => { data.set(key, String(value)); },
    removeItem: (key) => { data.delete(key); },
    dump: () => Object.fromEntries(data),
  };
}

const CACHED = { id: 4, name: "Asha", role: "customer" };

function cachedStorage() {
  return memoryStorage({ [AUTH_SUMMARY_KEY]: JSON.stringify(CACHED) });
}

function fakeSession(overrides = {}) {
  const calls = [];
  const session = {
    calls,
    initializeSession: async () => null,
    getCurrentUser: async () => ({ user: { id: 4, name: "Asha", role: "customer" } }),
    setAccessToken: (token) => calls.push({ token }),
    setSessionTrust: (state) => calls.push({ trust: state }),
    ...overrides,
  };
  return session;
}

test("online restoration confirms the session and refreshes the stored summary", async () => {
  const storage = memoryStorage();
  const session = fakeSession({
    initializeSession: async () => ({ accessToken: "access-1", user: { id: 4, name: "Old name", role: "customer" } }),
    getCurrentUser: async () => ({ user: { id: 4, name: "Asha", role: "customer" } }),
  });
  const result = await restoreSession({ storage, session });
  assert.equal(result.status, "verified");
  assert.equal(result.user.name, "Asha");
  assert.deepEqual(session.calls, [{ token: "access-1" }, { trust: "verified" }]);
  assert.deepEqual(JSON.parse(storage.dump()[AUTH_SUMMARY_KEY]), CACHED);
});

test("offline reload restores the cached identity as unverified and sets no token", async () => {
  const storage = cachedStorage();
  const session = fakeSession({
    initializeSession: async () => ({ unavailable: true }),
    getCurrentUser: async () => { throw new Error("/auth/me must not run offline"); },
  });
  const result = await restoreSession({ storage, session });
  assert.equal(result.status, "unverified");
  assert.deepEqual(result.user, CACHED);
  assert.deepEqual(session.calls, [{ trust: "unverified" }], "no access token is created offline");
  assert.deepEqual(JSON.parse(storage.dump()[AUTH_SUMMARY_KEY]), CACHED);
});

test("an unreachable backend without a saved summary stays signed out", async () => {
  const storage = memoryStorage();
  const session = fakeSession({ initializeSession: async () => ({ unavailable: true }) });
  const result = await restoreSession({ storage, session });
  assert.equal(result.status, "anonymous");
  assert.equal(result.user, undefined);
  assert.deepEqual(session.calls, [{ trust: "anonymous" }]);
});

test("a network failure during /auth/me keeps the verified user and the token", async () => {
  const storage = memoryStorage();
  const session = fakeSession({
    initializeSession: async () => ({ accessToken: "access-2", user: CACHED }),
    getCurrentUser: async () => { throw new TypeError("Failed to fetch"); },
  });
  const result = await restoreSession({ storage, session });
  assert.equal(result.status, "verified");
  assert.deepEqual(result.user, CACHED);
  assert.deepEqual(session.calls, [{ token: "access-2" }, { trust: "verified" }]);
  assert.deepEqual(JSON.parse(storage.dump()[AUTH_SUMMARY_KEY]), CACHED);
});

test("a 401 during /auth/me clears the authenticated session and the summary", async () => {
  const storage = cachedStorage();
  const session = fakeSession({
    initializeSession: async () => ({ accessToken: "access-3", user: CACHED }),
    getCurrentUser: async () => { throw new ApiError("Unauthorized", 401, {}); },
  });
  const result = await restoreSession({ storage, session });
  assert.equal(result.status, "anonymous");
  assert.equal(storage.dump()[AUTH_SUMMARY_KEY], undefined);
  assert.deepEqual(session.calls.at(-1), { trust: "anonymous" });
});

test("a 403 during /auth/me keeps the verified user and summary", async () => {
  const storage = memoryStorage();
  const session = fakeSession({
    initializeSession: async () => ({ accessToken: "access-4", user: CACHED }),
    getCurrentUser: async () => { throw new ApiError("Insufficient permissions", 403, {}); },
  });
  const result = await restoreSession({ storage, session });
  assert.equal(result.status, "verified");
  assert.deepEqual(result.user, CACHED);
  assert.deepEqual(JSON.parse(storage.dump()[AUTH_SUMMARY_KEY]), CACHED);
});

test("a rejected refresh (401 or 403) clears the cached identity", async () => {
  // initializeSession returns null for a rejected session and { unavailable: true }
  // for an unreachable server; the API layer is covered in authApiFailure.test.js.
  const storage = cachedStorage();
  const session = fakeSession({ initializeSession: async () => null });
  const result = await restoreSession({ storage, session });
  assert.equal(result.status, "anonymous");
  assert.equal(storage.dump()[AUTH_SUMMARY_KEY], undefined);
  assert.deepEqual(session.calls, [{ trust: "anonymous" }]);
});

test("a network failure during revalidation keeps the cached identity", async () => {
  const storage = cachedStorage();
  const session = fakeSession({
    getCurrentUser: async () => { throw new TypeError("Failed to fetch"); },
  });
  const result = await revalidateSession({ storage, session });
  assert.equal(result.status, "unverified");
  assert.deepEqual(result.user, CACHED);
  assert.deepEqual(session.calls, [{ trust: "unverified" }]);
});

test("a 403 during revalidation keeps the verified identity, not the offline one", async () => {
  const storage = cachedStorage();
  const session = fakeSession({
    getCurrentUser: async () => { throw new ApiError("Insufficient permissions", 403, {}); },
  });
  const result = await revalidateSession({ storage, session });
  assert.equal(result.status, "verified");
  assert.deepEqual(result.user, CACHED);
  assert.deepEqual(session.calls, [{ trust: "verified" }], "a permission refusal is not a network failure");
});

test("revalidation without a summary reports unreachable and changes nothing", async () => {
  const storage = memoryStorage();
  const session = fakeSession({
    getCurrentUser: async () => { throw new TypeError("Failed to fetch"); },
  });
  const result = await revalidateSession({ storage, session });
  assert.equal(result.status, "unreachable");
  assert.deepEqual(session.calls, []);
});

test("returning connectivity revalidates the session", async () => {
  const storage = cachedStorage();
  const session = fakeSession({
    getCurrentUser: async () => ({ user: { id: 4, name: "Asha", role: "customer" } }),
  });
  const result = await revalidateSession({ storage, session });
  assert.equal(result.status, "verified");
  assert.deepEqual(session.calls, [{ trust: "verified" }]);
});

test("an explicit sign-out clears the summary even when the server is offline", async () => {
  const storage = cachedStorage();
  const session = fakeSession();
  await endSession({ storage, session, signOut: async () => { throw new TypeError("Failed to fetch"); } });
  assert.equal(storage.dump()[AUTH_SUMMARY_KEY], undefined);
  assert.deepEqual(session.calls, [{ trust: "anonymous" }]);
});
