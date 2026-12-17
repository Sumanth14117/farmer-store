import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { registerServiceWorker, unregisterDevelopmentServiceWorkers } from "../src/pwa.js";

function withEnvironment(t, { serviceWorker, caches } = {}) {
  const oldNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const oldCaches = Object.getOwnPropertyDescriptor(globalThis, "caches");
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { serviceWorker } });
  Object.defineProperty(globalThis, "caches", { configurable: true, value: caches });
  t.after(() => {
    if (oldNavigator) Object.defineProperty(globalThis, "navigator", oldNavigator);
    else delete globalThis.navigator;
    if (oldCaches) Object.defineProperty(globalThis, "caches", oldCaches);
    else delete globalThis.caches;
  });
}

test("development mode never registers a service worker and removes an existing one", async (t) => {
  const register = [];
  const unregistered = [];
  const deleted = [];
  withEnvironment(t, {
    serviceWorker: {
      async register(...args) { register.push(args); return {}; },
      async getRegistrations() { return [{ async unregister() { unregistered.push(true); } }]; },
    },
    caches: {
      async keys() { return ["farmer-store-shell-v1", "unrelated-app-cache"]; },
      async delete(key) { deleted.push(key); return true; },
    },
  });
  const result = await registerServiceWorker({ enabled: false });
  assert.equal(result, null);
  assert.deepEqual(register, [], "no worker may be registered in development");
  assert.equal(unregistered.length, 1, "an older development worker is removed");
  assert.deepEqual(deleted, ["farmer-store-shell-v1"], "only Farmer Store caches are removed");
});

test("production mode registers the service worker with root scope", async (t) => {
  const register = [];
  withEnvironment(t, {
    serviceWorker: {
      async register(...args) { register.push(args); return { scope: "/" }; },
      async getRegistrations() { return []; },
    },
    caches: { async keys() { return []; }, async delete() { return true; } },
  });
  const result = await registerServiceWorker({ enabled: true });
  assert.deepEqual(result, { scope: "/" });
  assert.deepEqual(register, [["/sw.js", { scope: "/" }]]);
});

test("unregistering development workers is safe when service workers are unsupported", async (t) => {
  withEnvironment(t, { serviceWorker: undefined, caches: undefined });
  assert.equal(await unregisterDevelopmentServiceWorkers(), false);
  assert.equal(await registerServiceWorker({ enabled: false }), null);
});

test("main entry only registers the worker through the production-aware helper", () => {
  const main = readFileSync(fileURLToPath(new URL("../src/main.jsx", import.meta.url)), "utf8");
  assert.match(main, /registerServiceWorker\(\)/);
  const pwa = readFileSync(fileURLToPath(new URL("../src/pwa.js", import.meta.url)), "utf8");
  assert.match(pwa, /import\.meta\.env\.PROD/);
  assert.match(pwa, /unregisterDevelopmentServiceWorkers/);
});
