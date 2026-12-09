import test from "node:test";
import assert from "node:assert/strict";
import {
  AUTH_SUMMARY_KEY,
  clearAuthSummary,
  readAuthSummary,
  toAuthSummary,
  writeAuthSummary,
} from "../src/authSummary.js";

function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => { data.set(key, String(value)); },
    removeItem: (key) => { data.delete(key); },
    dump: () => Object.fromEntries(data),
  };
}

test("the offline summary keeps only id, name and role", () => {
  const summary = toAuthSummary({
    id: 7,
    name: "Asha",
    role: "customer",
    email: "asha@example.test",
    accessToken: "secret-token",
    password: "secret-password",
  });
  assert.deepEqual(summary, { id: 7, name: "Asha", role: "customer" });
  assert.equal("accessToken" in summary, false);
  assert.equal("email" in summary, false);
});

test("the offline summary rejects unsafe or incomplete identities", () => {
  assert.equal(toAuthSummary(null), null);
  assert.equal(toAuthSummary({ name: "No id", role: "customer" }), null);
  assert.equal(toAuthSummary({ id: 0, name: "Zero", role: "customer" }), null);
  assert.equal(toAuthSummary({ id: 3, name: "Bad role", role: "superuser" }), null);
  assert.equal(toAuthSummary({ id: 3, name: "No role" }), null);
});

test("the offline summary is written, read and cleared", () => {
  const storage = memoryStorage();
  assert.equal(writeAuthSummary(storage, { id: 4, name: "Ravi", role: "farmer" }), true);
  assert.equal(storage.dump()[AUTH_SUMMARY_KEY], JSON.stringify({ id: 4, name: "Ravi", role: "farmer" }));
  assert.deepEqual(readAuthSummary(storage), { id: 4, name: "Ravi", role: "farmer" });
  assert.equal(clearAuthSummary(storage), true);
  assert.equal(readAuthSummary(storage), null);
});

test("malformed storage never restores an identity", () => {
  const storage = memoryStorage({ [AUTH_SUMMARY_KEY]: "{not json" });
  assert.equal(readAuthSummary(storage), null);
  storage.setItem(AUTH_SUMMARY_KEY, JSON.stringify({ id: "x", role: "admin" }));
  assert.equal(readAuthSummary(storage), null);
  storage.setItem(AUTH_SUMMARY_KEY, JSON.stringify({ id: 9, name: "Cached", role: "admin" }));
  assert.deepEqual(readAuthSummary(storage), { id: 9, name: "Cached", role: "admin" });
});

test("unavailable or blocked storage is handled safely", () => {
  const throwing = {
    getItem() { throw new Error("blocked"); },
    setItem() { throw new Error("blocked"); },
    removeItem() { throw new Error("blocked"); },
  };
  assert.equal(readAuthSummary(throwing), null);
  assert.equal(writeAuthSummary(throwing, { id: 1, name: "A", role: "customer" }), false);
  assert.equal(clearAuthSummary(throwing), false);
  assert.equal(readAuthSummary(null), null);
  assert.equal(writeAuthSummary(null, { id: 1, name: "A", role: "customer" }), false);
  assert.equal(clearAuthSummary(null), false);
});
