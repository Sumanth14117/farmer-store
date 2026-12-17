import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { createServer } from "vite";
import { JSDOM } from "jsdom";

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

let dom;
let vite;
let Cart;
let ProductCard;
let MemoryRouter;
let AuthContext;
let WishlistContext;
let previous;

before(async () => {
  dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/cart" });
  previous = {
    window: globalThis.window,
    document: globalThis.document,
    BroadcastChannel: globalThis.BroadcastChannel,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.BroadcastChannel = undefined;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  vite = await createServer({
    root: frontendRoot,
    configFile: false,
    esbuild: { jsx: "automatic" },
    server: { middlewareMode: true },
    appType: "custom",
    logLevel: "silent"
  });
  const modules = await Promise.all([
    vite.ssrLoadModule("/src/Cart.jsx"),
    vite.ssrLoadModule("/src/components/ProductCard.jsx"),
    import("react-router-dom"),
    vite.ssrLoadModule("/src/authContext.js"),
    vite.ssrLoadModule("/src/wishlistContextValue.js")
  ]);
  Cart = modules[0].default;
  ProductCard = modules[1].default;
  MemoryRouter = modules[2].MemoryRouter;
  AuthContext = modules[3].AuthContext;
  WishlistContext = modules[4].WishlistContext;
});

after(async () => {
  if (vite) await vite.close();
  if (dom) dom.window.close();
  for (const [key, value] of Object.entries(previous)) globalThis[key] = value;
});

function click(target) {
  target.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
}

async function renderCart(initialCart) {
  const container = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(container);
  function Harness() {
    const [cart, setCart] = React.useState(initialCart);
    return React.createElement("div", null,
      React.createElement(Cart, { cart, setCart }),
      React.createElement("output", { "data-cart-json": "" }, JSON.stringify(cart)));
  }
  const root = createRoot(container);
  await act(async () => {
    root.render(React.createElement(MemoryRouter, { initialEntries: ["/cart"] }, React.createElement(Harness)));
  });
  return {
    container,
    cart: () => JSON.parse(container.querySelector("[data-cart-json]").textContent),
    async cleanup() {
      await act(async () => root.unmount());
      container.remove();
    }
  };
}

function control(container, label) {
  const match = [...container.querySelectorAll(".quantity-control button")].find(button => button.getAttribute("aria-label") === label);
  assert.ok(match, `expected quantity button labelled "${label}"`);
  return match;
}

test("cart quantity control enforces a minimum of one and disables decrease at one", async () => {
  const view = await renderCart([{ productId: 9, name: "Milk", price: 2, qty: 1, quantity: 5 }]);
  try {
    const decrease = control(view.container, "Decrease quantity for Milk");
    const increase = control(view.container, "Increase quantity for Milk");
    assert.equal(view.container.querySelector(".quantity-value").textContent, "1");
    assert.equal(decrease.disabled, true, "decrease is disabled at the minimum quantity");
    assert.equal(increase.disabled, false);
    await act(async () => click(decrease));
    assert.equal(view.container.querySelector(".quantity-value").textContent, "1");
    assert.equal(view.cart()[0].qty, 1, "the cart can never fall below one");
    assert.match(view.container.querySelector(".quantity-control").getAttribute("aria-label"), /Quantity for Milk/);
  } finally {
    await view.cleanup();
  }
});

test("cart quantity control enforces stock and rapid clicks cannot exceed available stock", async () => {
  const view = await renderCart([{ productId: 9, name: "Milk", price: 2, qty: 1, quantity: 3 }]);
  try {
    const increase = control(view.container, "Increase quantity for Milk");
    await act(async () => {
      for (let index = 0; index < 8; index += 1) click(increase);
    });
    assert.equal(view.container.querySelector(".quantity-value").textContent, "3");
    assert.equal(view.cart()[0].qty, 3, "eight rapid clicks stop at the three available units");
    assert.equal(control(view.container, "Increase quantity for Milk").disabled, true, "increase is disabled at maximum stock");
    assert.match(view.container.querySelector(".quantity-limit").textContent, /Max 3 available/);
    assert.match(view.container.querySelector(".cart-summary").textContent, /₹6\.00/);
  } finally {
    await view.cleanup();
  }
});

test("cart quantity control decreases predictably and keeps totals in sync", async () => {
  const view = await renderCart([{ productId: 9, name: "Milk", price: 2, qty: 2, quantity: 5 }]);
  try {
    const decrease = control(view.container, "Decrease quantity for Milk");
    await act(async () => click(decrease));
    assert.equal(view.container.querySelector(".quantity-value").textContent, "1");
    assert.equal(view.cart()[0].qty, 1);
    assert.equal(control(view.container, "Decrease quantity for Milk").disabled, true);
    assert.match(view.container.querySelector(".cart-summary").textContent, /₹2\.00/);
  } finally {
    await view.cleanup();
  }
});

test("guest add-to-cart redirect result never shows a false added state", async () => {
  const container = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(React.createElement(AuthContext.Provider, { value: { user: null, unverified: false, logout() {}, login() {}, setUser() {} } },
        React.createElement(WishlistContext.Provider, { value: { savedIds: new Set(), pending: new Set(), toggle() {} } },
          React.createElement(MemoryRouter, null, React.createElement(ProductCard, {
            product: { id: 42, name: "Vine Tomatoes", price: 40, unit: "kg", quantity: 8, available: true },
            onAdd: async () => false
          })))));
    });
    const button = container.querySelector(".add-to-cart-button");
    await act(async () => click(button));
    assert.match(button.textContent, /Add to cart/);
    assert.doesNotMatch(button.textContent, /Added/);
    assert.doesNotMatch(button.className, /is-added/);
    assert.equal(container.querySelector("[role=\"status\"]").textContent, "");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("Phase 5.10B quantity CSS is premium, accessible, theme-aware and motion-safe", () => {
  const css = readFileSync(path.join(frontendRoot, "src", "marketplace.css"), "utf8");
  assert.match(css, /\.quantity-control\s*\{[\s\S]*?grid-template-columns:\s*44px minmax\(38px, auto\) 44px/);
  assert.match(css, /\.quantity-control \.quantity-button\s*\{[\s\S]*?width:\s*44px;[\s\S]*?height:\s*44px;/);
  assert.match(css, /\.quantity-control \.quantity-button:focus-visible\s*\{[\s\S]*?outline:\s*3px solid var\(--focus-ring\)/);
  assert.match(css, /\.quantity-control \.quantity-button:disabled[\s\S]*?background:\s*var\(--surface-muted\)/);
  assert.match(css, /\[data-theme="dark"\] \.quantity-control/);
  assert.match(css, /@keyframes quantity-value-pop/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)\s*\{[\s\S]*?\.quantity-control \.quantity-value\s*\{[\s\S]*?animation:\s*none !important/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)\s*\{[\s\S]*?\.product-card:hover,\s*\.product-card:hover \.product-image\s*\{\s*transform:\s*none;/);
});
