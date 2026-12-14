import test from "node:test";
import assert from "node:assert/strict";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { createServer } from "vite";
import { JSDOM } from "jsdom";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const baseSettings = {
  configured: true,
  deliveryEnabled: false,
  pickupEnabled: false,
  coverageMode: null,
  radiusMeters: null,
  supportedPinCodes: [],
  serviceLatitude: null,
  serviceLongitude: null,
  preparationMinMinutes: 20,
  preparationMaxMinutes: 40,
  pickupAddress: "",
  pickupInstructions: "",
  deliveryLocationConsent: true,
};

async function mountSettings(t, initialSettings) {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost/" });
  const previous = {
    window: globalThis.window, document: globalThis.document, fetch: globalThis.fetch,
    BroadcastChannel: globalThis.BroadcastChannel, IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.BroadcastChannel = undefined;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    const method = String(options.method || "GET").toUpperCase();
    calls.push({ url: String(url), method, body: options.body ? JSON.parse(options.body) : null });
    if (method === "GET") return Response.json({ settings: initialSettings });
    return Response.json({ settings: { configured: true, deliveryEnabled: false, pickupEnabled: false } });
  };
  const vite = await createServer({
    root: frontendRoot,
    configFile: false,
    esbuild: { jsx: "automatic" },
    cacheDir: path.join(os.tmpdir(), `farmer-pickup-settings-${Math.random().toString(36).slice(2)}`),
    server: { middlewareMode: true },
    appType: "custom",
    logLevel: "silent",
  });
  let root;
  t.after(async () => {
    try { if (root) act(() => root.unmount()); } catch { /* Cleanup after a failed render. */ }
    await vite.close();
    dom.window.close();
    for (const [key, value] of Object.entries(previous)) globalThis[key] = value;
  });
  const [{ default: Component }, api] = await Promise.all([
    vite.ssrLoadModule("/src/FarmerDeliverySettings.jsx"),
    vite.ssrLoadModule("/src/api.js"),
  ]);
  api.setAccessToken("farmer-pickup-settings-token", { broadcast: false });
  const container = dom.window.document.getElementById("root");
  root = createRoot(container);
  const flush = async (times = 3) => {
    for (let index = 0; index < times; index += 1) {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    }
  };
  await act(async () => { root.render(React.createElement(Component)); });
  await flush(2);
  return {
    container, flush, calls,
    async submit() {
      await act(async () => {
        container.querySelector("form").dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
      });
      await flush(1);
    },
  };
}

test("pickup enabled requires both private fields and never sends an invalid save", async (t) => {
  const view = await mountSettings(t, {
    ...baseSettings, pickupEnabled: true, pickupAddress: "   ", pickupInstructions: "",
  });
  assert.equal(view.container.querySelector('input[name="pickupEnabled"]').checked, true);
  await view.submit();
  assert.match(view.container.textContent, /Pickup address is required when pickup is enabled/);
  assert.match(view.container.textContent, /Pickup instructions are required when pickup is enabled/);
  assert.equal(view.calls.filter((call) => call.method === "PATCH").length, 0);
});

test("pickup disabled saves without requiring pickup details", async (t) => {
  const view = await mountSettings(t, { ...baseSettings, pickupEnabled: false });
  await view.submit();
  assert.doesNotMatch(view.container.textContent, /required when pickup is enabled/);
  const saves = view.calls.filter((call) => call.method === "PATCH");
  assert.equal(saves.length, 1);
  assert.equal(saves[0].body.pickupEnabled, false);
  assert.equal(saves[0].body.pickupAddress, "");
  assert.equal(saves[0].body.pickupInstructions, "");
});
