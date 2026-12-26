import test from "node:test";
import assert from "node:assert/strict";
import React, { act } from "react";
import { MemoryRouter } from "react-router-dom";
import { createRoot } from "react-dom/client";
import { createServer } from "vite";
import { JSDOM } from "jsdom";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function mountPanel(t, fetchImpl, initialCart) {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost/" });
  const previous = { window: globalThis.window, document: globalThis.document, fetch: globalThis.fetch, BroadcastChannel: globalThis.BroadcastChannel, IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.BroadcastChannel = undefined;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.fetch = fetchImpl;
  const vite = await createServer({
    root: frontendRoot,
    configFile: false,
    esbuild: { jsx: "automatic" },
    cacheDir: path.join(os.tmpdir(), `farmer-delivery-coverage-${Math.random().toString(36).slice(2)}`),
    server: { middlewareMode: true },
    appType: "custom",
    logLevel: "silent",
  });
  const container = dom.window.document.getElementById("root");
  let root;
  t.after(async () => {
    try { if (root) act(() => root.unmount()); } catch { /* Cleanup after a failed render. */ }
    await vite.close();
    dom.window.close();
    for (const [key, value] of Object.entries(previous)) globalThis[key] = value;
  });
  const [{ default: DeliveryCoveragePanel }, api] = await Promise.all([
    vite.ssrLoadModule("/src/DeliveryCoveragePanel.jsx"),
    vite.ssrLoadModule("/src/api.js"),
  ]);
  api.setAccessToken("delivery-coverage-test-token", { broadcast: false });
  root = createRoot(container);
  const user = { role: "customer" };
  const flush = async (times = 1) => {
    for (let index = 0; index < times; index += 1) {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    }
  };
  await act(async () => { root.render(React.createElement(MemoryRouter, null, React.createElement(DeliveryCoveragePanel, { cart: initialCart, user, unverified: false }))); });
  return { dom, container, flush, root, user, Component: DeliveryCoveragePanel };
}

test("DeliveryCoveragePanel checks delivery only when cart contents change", async (t) => {
  const deliveryCalls = [];
  const fetchImpl = async (url, options = {}) => {
    const parsed = new URL(String(url));
    if (parsed.pathname === "/api/customer/addresses") {
      return Response.json({ addresses: [{ id: 1, name: "Home", street: "Street", city: "City", pincode: "123456", isDefault: true }] });
    }
    if (parsed.pathname === "/api/orders/delivery-options") {
      deliveryCalls.push(JSON.parse(options.body || "{}"));
      return Response.json({ groups: [{ productIds: [1], availableMethods: ["delivery"], coverage: "inside", selectedMethod: "delivery", legacyUnconfigured: false, distanceMeters: 1000, eta: null }] });
    }
    throw new Error(`Unexpected request: ${parsed.pathname}`);
  };

  const initialCart = [{ productId: 1, name: "Milk", price: 2, qty: 2 }];
  const { flush, root, user, Component } = await mountPanel(t, fetchImpl, initialCart);
  await flush(6);
  assert.equal(deliveryCalls.length, 1, "initial cart triggers one delivery check");

  const sameContentsCart = [{ productId: 1, name: "Milk", price: 2, qty: 2 }];
  await act(async () => { root.render(React.createElement(MemoryRouter, null, React.createElement(Component, { cart: sameContentsCart, user, unverified: false }))); });
  await flush(6);
  assert.equal(deliveryCalls.length, 1, "an equivalent cart array does not trigger another check");

  const changedCart = [{ productId: 1, name: "Milk", price: 2, qty: 3 }];
  await act(async () => { root.render(React.createElement(MemoryRouter, null, React.createElement(Component, { cart: changedCart, user, unverified: false }))); });
  await flush(6);
  assert.equal(deliveryCalls.length, 2, "a quantity change triggers a fresh delivery check");
});

test("DeliveryCoveragePanel ignores a stale delivery response", async (t) => {
  let resolveFirst;
  const firstPromise = new Promise((resolve) => { resolveFirst = resolve; });
  const fetchImpl = async (url, options = {}) => {
    const parsed = new URL(String(url));
    if (parsed.pathname === "/api/customer/addresses") {
      return Response.json({ addresses: [{ id: 1, name: "Home", street: "Street", city: "City", pincode: "123456", isDefault: true }] });
    }
    if (parsed.pathname === "/api/orders/delivery-options") {
      const body = JSON.parse(options.body || "{}");
      if (body.items?.[0]?.quantity === 2) {
        return firstPromise.then(() => Response.json({ groups: [{ productIds: [1], availableMethods: ["delivery"], coverage: "outside", selectedMethod: "delivery", legacyUnconfigured: false, distanceMeters: 1000, eta: null }] }));
      }
      return Response.json({ groups: [{ productIds: [1], availableMethods: ["delivery"], coverage: "inside", selectedMethod: "delivery", legacyUnconfigured: false, distanceMeters: 1000, eta: null }] });
    }
    throw new Error(`Unexpected request: ${parsed.pathname}`);
  };

  const initialCart = [{ productId: 1, name: "Milk", price: 2, qty: 2 }];
  const { flush, root, container, user, Component } = await mountPanel(t, fetchImpl, initialCart);
  await flush(4);

  const changedCart = [{ productId: 1, name: "Milk", price: 2, qty: 3 }];
  await act(async () => { root.render(React.createElement(MemoryRouter, null, React.createElement(Component, { cart: changedCart, user, unverified: false }))); });
  await flush(4);
  assert.match(container.textContent, /Delivery is available to this address/);

  resolveFirst();
  await flush(4);
  assert.doesNotMatch(container.textContent, /outside this farmer's delivery area/);
});
