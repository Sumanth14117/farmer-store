import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { createServer } from "vite";
import { JSDOM } from "jsdom";
import postcss from "postcss";

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const product = {
  id: 42,
  name: "Vine Tomatoes",
  description: "Firm, sweet tomatoes picked this morning.",
  price: 40,
  unit: "kg",
  quantity: 8,
  category: "Vegetables",
  farmer_name: "Green Valley Farm",
  image: "tomatoes.svg",
  primary_image: null
};

async function setup(t) {
  const dom = new JSDOM("<!doctype html><html><body><div id=\"root\"></div></body></html>", { url: "http://localhost/store" });
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    BroadcastChannel: globalThis.BroadcastChannel,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.BroadcastChannel = undefined;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const vite = await createServer({
    root: frontendRoot,
    configFile: false,
    esbuild: { jsx: "automatic" },
    cacheDir: path.join(os.tmpdir(), `farmer-phase510a-vite-${Math.random().toString(36).slice(2)}`),
    server: { middlewareMode: true },
    appType: "custom",
    logLevel: "silent"
  });
  let root;
  t.after(async () => {
    try { if (root) await act(async () => root.unmount()); } catch { /* window may be closed */ }
    await vite.close();
    dom.window.close();
    for (const [key, value] of Object.entries(previous)) globalThis[key] = value;
  });
  const { MemoryRouter } = await import("react-router-dom");
  const modules = await Promise.all([
    vite.ssrLoadModule("/src/components/ProductCard.jsx"),
    vite.ssrLoadModule("/src/Navbar.jsx"),
    vite.ssrLoadModule("/src/authContext.js"),
    vite.ssrLoadModule("/src/wishlistContextValue.js"),
    vite.ssrLoadModule("/src/themeContext.js")
  ]);
  return {
    dom,
    vite,
    MemoryRouter,
    ProductCard: modules[0].default,
    Navbar: modules[1].default,
    AuthContext: modules[2].AuthContext,
    WishlistContext: modules[3].WishlistContext,
    ThemeContext: modules[4].ThemeContext,
    container: dom.window.document.getElementById("root"),
    setRoot(value) { root = value; }
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function click(element, dom) {
  await act(async () => {
    element.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  });
}

test("Add to cart updates the real cart only after backend success and blocks duplicate rapid clicks", async t => {
  const env = await setup(t);
  const { ProductCard, AuthContext, WishlistContext, MemoryRouter, container, dom } = env;
  const pending = deferred();
  let calls = 0;
  function Harness() {
    const [lines, setLines] = React.useState([]);
    return React.createElement("div", null,
      React.createElement(ProductCard, {
        product,
        onAdd: async () => {
          calls += 1;
          await pending.promise;
          setLines(current => current.length ? current.map(line => ({ ...line, qty: line.qty + 1 })) : [{ id: product.id, qty: 1 }]);
        }
      }),
      React.createElement("output", { "data-cart-qty": "" }, String(lines.reduce((sum, line) => sum + line.qty, 0))));
  }
  const cartQuantity = () => container.querySelector("[data-cart-qty]").textContent;
  const root = createRoot(container);
  env.setRoot(root);
  await act(async () => {
    root.render(React.createElement(AuthContext.Provider, { value: { user: { id: 1, role: "customer", name: "Asha" }, unverified: false, logout() {}, login() {}, setUser() {} } },
      React.createElement(WishlistContext.Provider, { value: { savedIds: new Set(), pending: new Set(), toggle() {} } },
        React.createElement(MemoryRouter, null, React.createElement(Harness)))));
  });
  const button = () => container.querySelector(".add-to-cart-button");
  assert.ok(button());
  assert.match(button().textContent, /Add to cart/);
  assert.ok(button().querySelector(".ui-icon"));
  assert.equal(cartQuantity(), "0", "cart starts empty");

  await click(button(), dom);
  await click(button(), dom);
  await click(button(), dom);
  assert.equal(calls, 1, "rapid clicks send one add request while the first is pending");
  assert.equal(button().disabled, true);
  assert.equal(button().getAttribute("aria-busy"), "true");
  assert.match(button().textContent, /Adding…/);
  assert.ok(button().querySelector(".add-to-cart-spinner"));
  assert.equal(cartQuantity(), "0", "no cart line is written before the backend confirms");

  await act(async () => {
    pending.resolve();
    await pending.promise;
  });
  assert.equal(cartQuantity(), "1", "the confirmed add reaches the real cart state");
  assert.match(button().textContent, /Added to cart/);
  assert.match(button().className, /is-added/);
  assert.match(container.querySelector("[role=\"status\"]").textContent, /Vine Tomatoes added to cart/);
  assert.equal(container.querySelector("[role=\"alert\"]"), null);
});

test("failed cart requests show an error, never a false success, and allow a retry", async t => {
  const env = await setup(t);
  const { ProductCard, AuthContext, WishlistContext, MemoryRouter, container, dom } = env;
  let attempts = 0;
  function Harness() {
    return React.createElement(ProductCard, {
      product,
      onAdd: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("Vine Tomatoes is out of stock.");
      }
    });
  }
  const root = createRoot(container);
  env.setRoot(root);
  await act(async () => {
    root.render(React.createElement(AuthContext.Provider, { value: { user: null, unverified: false, logout() {}, login() {}, setUser() {} } },
      React.createElement(WishlistContext.Provider, { value: { savedIds: new Set(), pending: new Set(), toggle() {} } },
        React.createElement(MemoryRouter, null, React.createElement(Harness)))));
  });
  const button = () => container.querySelector(".add-to-cart-button");
  await click(button(), dom);
  const alert = container.querySelector("[role=\"alert\"]");
  assert.ok(alert, "a failed request shows an error alert");
  assert.match(alert.textContent, /out of stock/);
  assert.match(button().textContent, /Add to cart/);
  assert.doesNotMatch(button().textContent, /Added/);
  assert.doesNotMatch(button().className, /is-added/);
  assert.equal(button().disabled, false, "the button returns to an enabled retry state");

  await click(button(), dom);
  assert.equal(attempts, 2);
  assert.match(button().textContent, /Added to cart/);
  assert.equal(container.querySelector("[role=\"alert\"]"), null, "a later success clears the previous error");
});

test("navbar groups secondary destinations in a More menu with active state, Escape and outside-click close", async t => {
  const env = await setup(t);
  const { Navbar, AuthContext, ThemeContext, MemoryRouter, container, dom } = env;
  const root = createRoot(container);
  env.setRoot(root);
  const auth = { user: { id: 2, role: "customer", name: "Asha Rao" }, unverified: false, logout() {}, login() {}, setUser() {} };
  await act(async () => {
    root.render(React.createElement(AuthContext.Provider, { value: auth },
      React.createElement(ThemeContext.Provider, { value: { theme: "light", preference: "light", setPreference() {} } },
        React.createElement(MemoryRouter, { initialEntries: ["/orders"] }, React.createElement(Navbar, { cart: [{ qty: 2 }] })))));
  });
  const toggle = container.querySelector(".nav-more-toggle");
  const panel = container.querySelector("#nav-more-panel");
  assert.ok(toggle && panel);
  assert.equal(toggle.getAttribute("aria-controls"), "nav-more-panel");
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  assert.match(toggle.className, /is-active/, "an active secondary route marks the More control");
  const links = [...container.querySelectorAll(".nav-links a")].map(link => link.getAttribute("href"));
  for (const destination of ["/marketplace", "/catalogue", "/nearby", "/compare", "/cart", "/orders", "/notifications", "/profile", "/wishlist", "/recently-viewed", "/farmer-application"]) {
    assert.ok(links.includes(destination), `navigation keeps ${destination}`);
  }
  assert.match(container.querySelector(".nav-more-panel .nav-group-label").textContent, /My account/);
  assert.equal(container.querySelector(".cart-count").textContent, "2");

  await click(toggle, dom);
  assert.equal(toggle.getAttribute("aria-expanded"), "true");
  assert.match(container.querySelector(".nav-more").className, /is-open/);

  await act(async () => {
    dom.window.document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  assert.equal(dom.window.document.activeElement, toggle, "Escape returns focus to the More control");

  await click(toggle, dom);
  const wishlist = container.querySelector("#nav-more-panel a[href=\"/wishlist\"]");
  assert.ok(wishlist);
  assert.doesNotMatch(wishlist.className, /is-active/);
  await click(wishlist, dom);
  assert.equal(toggle.getAttribute("aria-expanded"), "false", "choosing a destination closes the More menu");
  assert.match(container.querySelector("#nav-more-panel a[href=\"/wishlist\"]").className, /is-active/);
  assert.doesNotMatch(container.querySelector("#nav-more-panel a[href=\"/orders\"]").className, /is-active/);
});

test("guest navigation has no empty More menu and keeps the primary destinations", async t => {
  const env = await setup(t);
  const { Navbar, AuthContext, ThemeContext, MemoryRouter, container } = env;
  const root = createRoot(container);
  env.setRoot(root);
  await act(async () => {
    root.render(React.createElement(AuthContext.Provider, { value: { user: null, unverified: false, logout() {}, login() {}, setUser() {} } },
      React.createElement(ThemeContext.Provider, { value: { theme: "light", preference: "light", setPreference() {} } },
        React.createElement(MemoryRouter, { initialEntries: ["/store"] }, React.createElement(Navbar, { cart: [] })))));
  });
  assert.equal(container.querySelector(".nav-more"), null);
  const links = [...container.querySelectorAll(".nav-links a")].map(link => link.getAttribute("href"));
  assert.deepEqual(links, ["/marketplace", "/catalogue", "/nearby", "/compare", "/cart"]);
});

test("Phase 5.10A styles define premium cart motion, responsive grouping, reduced motion and dark theme surfaces", () => {
  const root = postcss.parse(readFileSync(path.join(frontendRoot, "src", "marketplace.css"), "utf8"));
  const css = readFileSync(path.join(frontendRoot, "src", "marketplace.css"), "utf8");
  assert.match(css, /\.add-to-cart-button\s*\{/);
  assert.match(css, /\.add-to-cart-button\.is-added/);
  assert.match(css, /@keyframes add-to-cart-spin/);
  assert.match(css, /@keyframes add-to-cart-pop/);
  assert.match(css, /prefers-reduced-motion: reduce/);
  assert.match(css, /\.store-page::before\s*\{/);
  assert.match(css, /\[data-theme="dark"\]\s*\{[\s\S]*--mk-page-bg/);
  assert.match(css, /@media \(min-width: 821px\) and \(max-width: 1180px\)/);
  const gradient = [];
  root.walkRules(rule => {
    if (rule.selector !== ".add-to-cart-button") return;
    rule.walkDecls("background", declaration => gradient.push(declaration.value));
  });
  assert.ok(gradient.some(value => /linear-gradient/.test(value)), "the primary button uses a refined forest-green gradient");
  const panelDisplay = new Map();
  root.walkRules(rule => {
    if (!rule.selectors?.includes(".navbar .nav-more-panel")) return;
    let active = true;
    for (let parent = rule.parent; parent && parent.type !== "root"; parent = parent.parent) {
      if (parent.type !== "atrule" || parent.name !== "media") continue;
      const max = /max-width:\s*(\d+)px/.exec(parent.params);
      const min = /min-width:\s*(\d+)px/.exec(parent.params);
      if ((max && 1440 > Number(max[1])) || (min && 1440 < Number(min[1]))) active = false;
    }
    if (active) rule.walkDecls("display", declaration => panelDisplay.set("desktop", declaration.value));
  });
  assert.equal(panelDisplay.get("desktop"), "none", "the More panel stays closed until opened on desktop");
  assert.ok(root.nodes.length > 0);
});
