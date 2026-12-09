import test from "node:test";
import assert from "node:assert/strict";
import {
  AUTH_SIGNAL_KEY,
  isLogoutSignalEvent,
  readAuthSignal,
  writeAuthSignal,
} from "../src/authSignal.js";
import { clearAccessToken, setAccessToken, setSessionTrust } from "../src/api.js";

function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => { data.set(key, String(value)); },
    removeItem: (key) => { data.delete(key); },
    dump: () => Object.fromEntries(data),
  };
}

test("the sign-out marker carries no credentials", () => {
  const storage = memoryStorage();
  assert.equal(writeAuthSignal(storage), true);
  const raw = storage.dump()[AUTH_SIGNAL_KEY];
  const marker = JSON.parse(raw);
  assert.deepEqual(Object.keys(marker).sort(), ["at", "type"]);
  assert.equal(marker.type, "logout");
  assert.equal(/token|cookie|password|secret/i.test(raw), false);
});

test("malformed or unknown markers are ignored", () => {
  const storage = memoryStorage();
  assert.equal(readAuthSignal(storage), null);
  storage.setItem(AUTH_SIGNAL_KEY, "{not json");
  assert.equal(readAuthSignal(storage), null);
  storage.setItem(AUTH_SIGNAL_KEY, JSON.stringify({ type: "login", at: Date.now() }));
  assert.equal(readAuthSignal(storage), null, "a login marker is never applied");
  storage.setItem(AUTH_SIGNAL_KEY, JSON.stringify({ type: "logout", at: "soon" }));
  assert.equal(readAuthSignal(storage), null);
  assert.equal(writeAuthSignal(storage, "login"), false);
});

test("only a sign-out marker on the signal key reaches the tab", () => {
  const storage = memoryStorage();
  writeAuthSignal(storage);
  assert.equal(isLogoutSignalEvent({ key: AUTH_SIGNAL_KEY }, storage), true);
  assert.equal(isLogoutSignalEvent({ key: "auth:summary" }, storage), false, "summary changes do not sign out");
  assert.equal(isLogoutSignalEvent({ key: null }, storage), false);
  assert.equal(isLogoutSignalEvent(null, storage), false);
  storage.removeItem(AUTH_SIGNAL_KEY);
  assert.equal(isLogoutSignalEvent({ key: AUTH_SIGNAL_KEY }, storage), false);
});

test("the event value is preferred over stored state", () => {
  const storage = memoryStorage();
  writeAuthSignal(storage);
  assert.equal(
    isLogoutSignalEvent({ key: AUTH_SIGNAL_KEY, newValue: JSON.stringify({ type: "login", at: 1 }) }, storage),
    false,
    "a later login value hides the older stored marker",
  );
  assert.equal(isLogoutSignalEvent({ key: AUTH_SIGNAL_KEY, newValue: "{bad json" }, storage), false);
  storage.removeItem(AUTH_SIGNAL_KEY);
  assert.equal(
    isLogoutSignalEvent({ key: AUTH_SIGNAL_KEY, newValue: JSON.stringify({ type: "logout", at: 1 }) }, storage),
    true,
    "the event value works without a storage read",
  );
  assert.equal(isLogoutSignalEvent({ key: AUTH_SIGNAL_KEY, newValue: null }, storage), false, "a removed key is not a logout");
  storage.setItem(AUTH_SIGNAL_KEY, JSON.stringify({ type: "logout", at: 1 }));
  assert.equal(isLogoutSignalEvent({ key: AUTH_SIGNAL_KEY }, storage), true, "a missing event value falls back to storage");
});

test("events from another storage area are ignored", () => {
  const local = memoryStorage();
  const other = memoryStorage();
  writeAuthSignal(other);
  assert.equal(
    isLogoutSignalEvent({ key: AUTH_SIGNAL_KEY, newValue: other.getItem(AUTH_SIGNAL_KEY), storageArea: other }, local),
    false,
    "sessionStorage cannot sign out a tab",
  );
  writeAuthSignal(local);
  assert.equal(
    isLogoutSignalEvent({ key: AUTH_SIGNAL_KEY, newValue: local.getItem(AUTH_SIGNAL_KEY), storageArea: local }, local),
    true,
  );
});

test("unavailable storage is handled safely", () => {
  const throwing = {
    getItem() { throw new Error("blocked"); },
    setItem() { throw new Error("blocked"); },
    removeItem() { throw new Error("blocked"); },
  };
  assert.equal(writeAuthSignal(throwing), false);
  assert.equal(readAuthSignal(throwing), null);
  assert.equal(isLogoutSignalEvent({ key: AUTH_SIGNAL_KEY }, throwing), false);
  assert.equal(writeAuthSignal(null), false);
  assert.equal(readAuthSignal(null), null);
});

test("a session clear writes the cross-tab sign-out marker", () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const storage = memoryStorage();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
  try {
    setAccessToken("token");
    clearAccessToken();
    assert.equal(JSON.parse(storage.dump()[AUTH_SIGNAL_KEY]).type, "logout");
  } finally {
    if (descriptor) Object.defineProperty(globalThis, "localStorage", descriptor);
    else delete globalThis.localStorage;
    setSessionTrust("anonymous");
  }
});

test("a local-only clear does not signal other tabs", () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const storage = memoryStorage();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
  try {
    clearAccessToken({ broadcast: false });
    assert.equal(storage.dump()[AUTH_SIGNAL_KEY], undefined);
  } finally {
    if (descriptor) Object.defineProperty(globalThis, "localStorage", descriptor);
    else delete globalThis.localStorage;
    setSessionTrust("anonymous");
  }
});
