import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { createServer } from "vite";
import { JSDOM } from "jsdom";

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const emptyWishlist = { products: [], unavailable_count: 0, unavailable_product_ids: [] };

function wishlistResponse(body = emptyWishlist) {
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
}

test("WishlistPage exposes loading, error, retry and account-scoped state", async t => {
  const dom = new JSDOM("<!doctype html><html><body><div id=\"root\"></div></body></html>", { url: "http://localhost/" });
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    fetch: globalThis.fetch,
    BroadcastChannel: globalThis.BroadcastChannel,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  // The browser API uses BroadcastChannel for cross-tab auth; the Node native
  // implementation keeps the test event loop alive unless it is disabled.
  globalThis.BroadcastChannel = undefined;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  const responses = [];
  globalThis.fetch = async () => {
    const next = responses.shift();
    if (!next) throw new Error("unexpected wishlist request");
    if (next instanceof Error) throw next;
    return next;
  };

  const vite = await createServer({
    root: frontendRoot,
    server: { middlewareMode: true },
    appType: "custom",
    logLevel: "silent"
  });
  t.after(async () => {
    await vite.close();
    dom.window.close();
    for (const [key, value] of Object.entries(previous)) globalThis[key] = value;
  });

  const { WishlistProvider } = await vite.ssrLoadModule("/src/WishlistContext.jsx");
  const { WishlistPage } = await vite.ssrLoadModule("/src/MarketplaceExperience.jsx");
  const { AuthContext } = await vite.ssrLoadModule("/src/authContext.js");
  const { MemoryRouter } = await import("react-router-dom");

  const container = dom.window.document.getElementById("root");
  let root = createRoot(container);
  const account = (id, name) => ({ id, name, role: "customer" });
  function element(user) {
    return React.createElement(AuthContext.Provider, {
      value: { user, loading: false, login() {}, logout() {}, setUser() {} }
    }, React.createElement(WishlistProvider, null,
      React.createElement(MemoryRouter, { initialEntries: ["/wishlist"] },
        React.createElement(WishlistPage, { onAdd() {} })
      )
    ));
  }
  async function render(user) {
    await act(async () => { root.render(element(user)); });
    await act(async () => { await Promise.resolve(); });
  }
  function retryButton() {
    return [...dom.window.document.querySelectorAll("button")].find(button => button.textContent.trim() === "Retry");
  }

  // An initial failure must end loading and expose the error plus Retry control.
  responses.push(new Error("network unavailable"));
  await render(account(1, "Account One"));
  assert.match(dom.window.document.body.textContent, /network unavailable/);
  assert.equal(!!retryButton(), true, "Retry must be visible after the initial failure");
  assert.doesNotMatch(dom.window.document.body.textContent, /Loading your wishlist/);

  // Retry must perform a fresh request and replace the error with a successful state.
  responses.push(wishlistResponse());
  await act(async () => {
    retryButton().dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  assert.match(dom.window.document.body.textContent, /Your wishlist is empty/);
  assert.equal(retryButton(), undefined);

  // A successful initial load and an account switch must never expose the first
  // account's cached rows while the new account's request is in flight.
  await act(async () => { root.unmount(); });
  root = createRoot(container);
  responses.push(wishlistResponse({ products: [{ id: 10, name: "Account One Apple", description: "", price: 1, unit: "kg", quantity: 1, category: "Fruit", farmer_name: "One Farm", image: null, primary_image: null }], unavailable_count: 0, unavailable_product_ids: [] }));
  await render(account(1, "Account One"));
  assert.match(dom.window.document.body.textContent, /Account One Apple/);

  responses.push(wishlistResponse({ products: [{ id: 11, name: "Account Two Bean", description: "", price: 2, unit: "kg", quantity: 1, category: "Vegetable", farmer_name: "Two Farm", image: null, primary_image: null }], unavailable_count: 0, unavailable_product_ids: [] }));
  await render(account(2, "Account Two"));
  assert.match(dom.window.document.body.textContent, /Account Two Bean/);
  assert.doesNotMatch(dom.window.document.body.textContent, /Account One Apple/);

  // Logout clears the customer-specific view instead of retaining the last account.
  await render(null);
  assert.doesNotMatch(dom.window.document.body.textContent, /Account Two Bean/);
  assert.match(dom.window.document.body.textContent, /Your wishlist is empty/);

  await act(async () => { root.unmount(); });
});
