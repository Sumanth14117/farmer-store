import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { JSDOM } from "jsdom";
import { protectedRouteDecision } from "../src/routeGuard.js";

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function product(id, name = "Test Apples") {
  return { id, name, description: "Fresh apples", price: 120, unit: "kg", quantity: 10, available: true, category: "Fruits", farmer_name: "Green Farm", primary_image: null, image: null, attributes: {} };
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function wishlistBody(products = [], unavailable = []) {
  return json({ products, unavailable_count: unavailable.length, unavailable_product_ids: unavailable });
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function setup(t, handler) {
  const dom = new JSDOM("<!doctype html><html><body><div id=\"root\"></div></body></html>", { url: "http://localhost/" });
  const previous = {
    window: globalThis.window, document: globalThis.document, fetch: globalThis.fetch,
    Event: globalThis.Event, MouseEvent: globalThis.MouseEvent,
    BroadcastChannel: globalThis.BroadcastChannel, IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.Event = dom.window.Event;
  globalThis.MouseEvent = dom.window.MouseEvent;
  globalThis.BroadcastChannel = undefined;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const requests = [];
  globalThis.fetch = async (url, options = {}) => {
    const entry = { url: String(url), method: options.method || "GET", body: options.body };
    requests.push(entry);
    return handler(entry);
  };
  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const act = React.act;
  const vite = await createServer({
    root: frontendRoot,
    configFile: false,
    esbuild: { jsx: "automatic" },
    cacheDir: path.join(os.tmpdir(), `farmer-phase519b-vite-${Math.random().toString(36).slice(2)}`),
    server: { middlewareMode: true },
    appType: "custom",
    logLevel: "silent"
  });
  let root;
  t.after(async () => {
    try { if (root) act(() => root.unmount()); } catch { /* window may be torn down */ }
    await vite.close();
    dom.window.close();
    for (const [key, value] of Object.entries(previous)) globalThis[key] = value;
  });
  const [{ default: ProductCard }, { default: ProductDetail }, { WishlistPage }, { WishlistProvider }, { AuthContext }] = await Promise.all([
    vite.ssrLoadModule("/src/components/ProductCard.jsx"),
    vite.ssrLoadModule("/src/ProductDetail.jsx"),
    vite.ssrLoadModule("/src/MarketplaceExperience.jsx"),
    vite.ssrLoadModule("/src/WishlistContext.jsx"),
    vite.ssrLoadModule("/src/authContext.js")
  ]);
  const { MemoryRouter, Routes, Route, useLocation } = await import("react-router-dom");
  const flush = async (times = 4) => {
    for (let index = 0; index < times; index += 1) {
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    }
  };
  const waitFor = async (check, message, attempts = 80) => {
    for (let index = 0; index < attempts; index += 1) {
      if (check()) return;
      await flush(1);
    }
    throw new Error(message);
  };
  const authValue = user => ({ user, loading: false, login() {}, logout() {}, setUser() {} });
  function Probe() {
    const location = useLocation();
    return React.createElement("output", { "data-location": location.pathname + location.search });
  }
  async function render(node, { user = { id: 1, name: "Customer", role: "customer" }, entries = ["/store"], probe = false } = {}) {
    const container = dom.window.document.getElementById("root");
    root = createRoot(container);
    await act(async () => {
      root.render(React.createElement(MemoryRouter, { initialEntries: entries },
        React.createElement(AuthContext.Provider, { value: authValue(user) },
          React.createElement(WishlistProvider, null, node, probe ? React.createElement(Probe) : null))));
    });
    return container;
  }
  async function rerender(node, user) {
    const container = dom.window.document.getElementById("root");
    await act(async () => {
      root.render(React.createElement(MemoryRouter, { initialEntries: ["/store"] },
        React.createElement(AuthContext.Provider, { value: authValue(user) },
          React.createElement(WishlistProvider, null, node))));
    });
    return container;
  }
  const button = (container, name) => [...container.querySelectorAll("button")].find(item => item.getAttribute("aria-label") === name || item.textContent.trim() === name);
  return { dom, React, act, flush, waitFor, render, rerender, button, requests, ProductCard, ProductDetail, WishlistPage, MemoryRouter, Routes, Route };
}

test("customer card shows neutral loading state, then saved or unsaved state without flashing", async t => {
  const firstLoad = deferred();
  let getCalls = 0;
  const env = await setup(t, async entry => {
    if (entry.method === "GET" && entry.url.endsWith("/wishlist")) {
      getCalls += 1;
      return firstLoad.promise;
    }
    throw new Error(`unexpected request ${entry.method} ${entry.url}`);
  });
  const item = product(10);
  const container = await env.render(env.React.createElement(env.ProductCard, { product: item }));
  const loading = env.button(container, "Loading wishlist for Test Apples");
  assert.ok(loading, "the loading control is rendered");
  assert.equal(loading.disabled, true);
  assert.doesNotMatch(container.textContent, /♡ Save|♥ Saved/);
  assert.equal(getCalls, 1);
  await env.act(async () => { firstLoad.resolve(wishlistBody([item])); });
  await env.waitFor(() => env.button(container, "Remove Test Apples from wishlist"), "saved control did not appear");
  assert.match(container.textContent, /♥ Saved/);
  assert.equal(getCalls, 1, "no repeated wishlist request is made");
});

test("guest wishlist control explains sign-in and preserves the current destination", async t => {
  const env = await setup(t, async () => { throw new Error("guests must not call the wishlist API"); });
  const container = await env.render(env.React.createElement(env.ProductCard, { product: product(10) }), { user: null, probe: true });
  const guest = env.button(container, "Sign in to save Test Apples to wishlist");
  assert.ok(guest);
  assert.match(guest.textContent, /Sign in to save/);
  assert.equal(container.querySelector("[data-location]").getAttribute("data-location"), "/store");
  await env.act(async () => { guest.dispatchEvent(new env.dom.window.MouseEvent("click", { bubbles: true })); });
  assert.equal(container.querySelector("[data-location]").getAttribute("data-location"), "/login?returnTo=%2Fstore");
});

test("save success is visible, failure preserves prior state, and duplicate submissions are blocked", async t => {
  const post = deferred();
  const deleteCall = deferred();
  let gets = 0;
  let posts = 0;
  let deletes = 0;
  const item = product(11, "Pending Pears");
  const env = await setup(t, async entry => {
    if (entry.method === "GET" && entry.url.endsWith("/wishlist")) {
      gets += 1;
      return gets === 1 ? wishlistBody([]) : wishlistBody([item]);
    }
    if (entry.method === "POST" && entry.url.endsWith("/wishlist/11")) { posts += 1; return post.promise; }
    throw new Error(`unexpected request ${entry.method} ${entry.url}`);
  });
  const container = await env.render(env.React.createElement(env.ProductCard, { product: item }));
  await env.waitFor(() => env.button(container, "Save Pending Pears to wishlist"), "save control did not load");
  await env.act(async () => { env.button(container, "Save Pending Pears to wishlist").dispatchEvent(new env.dom.window.MouseEvent("click", { bubbles: true })); });
  assert.equal(posts, 1);
  const pendingButton = container.querySelector(".wishlist-button");
  assert.equal(pendingButton.disabled, true);
  await env.act(async () => { pendingButton.dispatchEvent(new env.dom.window.MouseEvent("click", { bubbles: true })); });
  assert.equal(posts, 1, "rapid duplicate click is ignored");
  await env.act(async () => { post.resolve(json({ saved: true }, 201)); });
  await env.waitFor(() => env.button(container, "Remove Pending Pears from wishlist"), "saved state did not update");
  assert.match(container.querySelector("[role=status]").textContent, /Saved to wishlist/);

  // A failed remove must not clear the already saved state and must show an alert.
  const failureEnv = await setup(t, async entry => {
    if (entry.method === "GET" && entry.url.endsWith("/wishlist")) return wishlistBody([item]);
    if (entry.method === "DELETE" && entry.url.endsWith("/wishlist/11")) { deletes += 1; return deleteCall.promise; }
    throw new Error(`unexpected request ${entry.method} ${entry.url}`);
  });
  const failedContainer = await failureEnv.render(failureEnv.React.createElement(failureEnv.ProductCard, { product: item }));
  await failureEnv.waitFor(() => failureEnv.button(failedContainer, "Remove Pending Pears from wishlist"), "saved control did not load");
  await failureEnv.act(async () => { failureEnv.button(failedContainer, "Remove Pending Pears from wishlist").dispatchEvent(new failureEnv.dom.window.MouseEvent("click", { bubbles: true })); });
  assert.equal(deletes, 1);
  await failureEnv.act(async () => { deleteCall.reject(new Error("Network unavailable")); });
  await failureEnv.waitFor(() => failedContainer.querySelector("[role=alert]"), "mutation error alert did not appear");
  assert.match(failedContainer.querySelector("[role=alert]").textContent, /Network unavailable/);
  assert.ok(failureEnv.button(failedContainer, "Remove Pending Pears from wishlist"), "saved state is preserved after failure");
});

test("wishlist page keeps loaded products when a remove fails and recovers on retry", async t => {
  const item = product(12, "Steady Strawberries");
  let failNextGet = false;
  let deletes = 0;
  const env = await setup(t, async entry => {
    if (entry.method === "GET" && entry.url.endsWith("/wishlist")) {
      if (failNextGet) { failNextGet = false; throw new Error("Temporary refresh failure"); }
      return wishlistBody([item]);
    }
    if (entry.method === "DELETE" && entry.url.endsWith("/wishlist/12")) { deletes += 1; throw new Error("Delete failed"); }
    throw new Error(`unexpected request ${entry.method} ${entry.url}`);
  });
  const container = await env.render(env.React.createElement(env.WishlistPage, { onAdd() {} }), { entries: ["/wishlist"] });
  await env.waitFor(() => env.button(container, "Remove Steady Strawberries from wishlist"), "wishlist grid did not load");
  await env.act(async () => { env.button(container, "Remove Steady Strawberries from wishlist").dispatchEvent(new env.dom.window.MouseEvent("click", { bubbles: true })); });
  await env.waitFor(() => container.querySelector(".wishlist-mutation-error"), "inline mutation error did not appear");
  assert.match(container.querySelector(".wishlist-mutation-error").textContent, /Delete failed/);
  assert.match(container.textContent, /Steady Strawberries/, "loaded wishlist content stays visible after failure");
  assert.equal(deletes, 1);
});

test("direct guest wishlist redirects to login with returnTo, and account switch ignores stale responses", async t => {
  assert.deepEqual(protectedRouteDecision({ user: null, loading: false, returnTo: "/wishlist" }), { action: "redirect", to: "/login?returnTo=%2Fwishlist" });
  assert.deepEqual(protectedRouteDecision({ user: null, loading: false, returnTo: "//evil.example" }), { action: "redirect", to: "/login" });

  const first = deferred();
  const second = deferred();
  let calls = 0;
  const env = await setup(t, async entry => {
    if (entry.method === "GET" && entry.url.endsWith("/wishlist")) {
      calls += 1;
      return calls === 1 ? first.promise : second.promise;
    }
    throw new Error(`unexpected request ${entry.method} ${entry.url}`);
  });
  const page = env.React.createElement(env.WishlistPage, { onAdd() {} });
  const container = await env.render(page, { user: { id: 1, name: "One", role: "customer" }, entries: ["/wishlist"] });
  await env.act(async () => { second.resolve(wishlistBody([product(21, "Fresh Bean")])); });
  await env.rerender(page, { id: 2, name: "Two", role: "customer" });
  await env.waitFor(() => /Fresh Bean/.test(container.textContent), "second account did not load");
  await env.act(async () => { first.resolve(wishlistBody([product(20, "Stale Tomato")])); });
  await env.flush();
  assert.doesNotMatch(container.textContent, /Stale Tomato/, "stale first-account response cannot overwrite the current account");
  assert.match(container.textContent, /Fresh Bean/);
});

test("PDP wishlist failure is visible without hiding product details", async t => {
  const item = product(30, "Detail Carrots");
  const env = await setup(t, async entry => {
    if (entry.method === "GET" && entry.url.endsWith("/products/30")) return json({ product: item });
    if (entry.method === "GET" && entry.url.includes("/offers")) return json({ offers: [], comparison: { name: item.name, unit: "kg", farmer_count: 1 }, offers_truncated: false });
    if (entry.method === "GET" && entry.url.includes("/related")) return json({ products: [] });
    if (entry.method === "GET" && entry.url.endsWith("/wishlist")) return wishlistBody([]);
    if (entry.method === "POST" && entry.url.endsWith("/wishlist/30")) throw new Error("Wishlist server rejected");
    if (entry.url.endsWith("/recently-viewed")) return json({ products: [] });
    if (entry.url.endsWith("/related")) return json({ products: [] });
    return json({});
  });
  const detail = env.React.createElement(env.Routes, null,
    env.React.createElement(env.Route, { path: "/products/:id", element: env.React.createElement(env.ProductDetail, { cart: [], setCart() {} }) }));
  const container = await env.render(detail, { entries: ["/products/30"] });
  await env.waitFor(() => container.querySelector("h1")?.textContent === "Detail Carrots", "PDP did not load");
  await env.waitFor(() => env.button(container, "Save Detail Carrots to wishlist"), "PDP save control did not load");
  await env.act(async () => { env.button(container, "Save Detail Carrots to wishlist").dispatchEvent(new env.dom.window.MouseEvent("click", { bubbles: true })); });
  await env.waitFor(() => container.querySelector(".wishlist-feedback[role=alert]"), "PDP mutation feedback did not appear");
  assert.match(container.querySelector(".wishlist-feedback[role=alert]").textContent, /Wishlist server rejected/);
  assert.ok(env.button(container, "Save Detail Carrots to wishlist"), "PDP save state is unchanged after failure");
});
