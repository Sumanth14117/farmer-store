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
let productStock = 3;
let productPrice = 2;

before(async () => {
  dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/cart" });
  previous = {
    window: globalThis.window,
    document: globalThis.document,
    BroadcastChannel: globalThis.BroadcastChannel,
    fetch: globalThis.fetch,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.BroadcastChannel = undefined;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.fetch = async (url) => {
    const id = Number(/\/products\/(\d+)$/.exec(String(url))?.[1]);
    if (id === 9) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          product: {
            id: 9,
            name: "Milk",
            price: productPrice,
            unit: "litre",
            quantity: productStock,
            available: true,
            approved: true,
            is_demo: 0,
            farmer_name: "Test Farm",
            farmer_public_id: "test-farm",
          },
        }),
      };
    }
    throw new Error(`unexpected fetch ${url}`);
  };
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

async function clickAndSettle(target) {
  await act(async () => {
    click(target);
    await new Promise((resolve) => setTimeout(resolve, 15));
  });
}

async function renderCart(initialCart) {
  const container = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(container);
  let updateCartExternally;
  function HarnessWithSetter() {
    const [cart, setCart] = React.useState(initialCart);
    React.useEffect(() => { updateCartExternally = setCart; }, [setCart]);
    return React.createElement("div", null,
      React.createElement(Cart, { cart, setCart }),
      React.createElement("output", { "data-cart-json": "" }, JSON.stringify(cart)));
  }
  const root = createRoot(container);
  await act(async () => {
    root.render(React.createElement(MemoryRouter, { initialEntries: ["/cart"] }, React.createElement(HarnessWithSetter)));
  });
  return {
    container,
    cart: () => JSON.parse(container.querySelector("[data-cart-json]").textContent),
    setCart: async (updater) => {
      await act(async () => { updateCartExternally(updater); });
    },
    setCartDirect: (updater) => { updateCartExternally(updater); },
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

test("cart quantity control enforces fresh stock and repeated clicks cannot exceed available stock", async () => {
  productStock = 3;
  productPrice = 2;
  const view = await renderCart([{ productId: 9, name: "Milk", price: 2, qty: 1, quantity: 3 }]);
  try {
    for (let index = 0; index < 8; index += 1) {
      const increase = control(view.container, "Increase quantity for Milk");
      if (increase.disabled) break;
      await clickAndSettle(increase);
    }
    assert.equal(view.container.querySelector(".quantity-value").textContent, "3");
    assert.equal(view.cart()[0].qty, 3, "repeated clicks stop at the three fresh available units");
    assert.equal(control(view.container, "Increase quantity for Milk").disabled, true, "increase is disabled at maximum stock");
    assert.match(view.container.querySelector(".quantity-limit").textContent, /Max 3 available/);
    assert.match(view.container.querySelector(".cart-summary").textContent, /₹6\.00/);
  } finally {
    await view.cleanup();
  }
});

test("cart increase rechecks fresh server stock when stock drops after the page loaded", async () => {
  productStock = 3;
  productPrice = 2;
  const view = await renderCart([{ productId: 9, name: "Milk", price: 2, unit: "litre", qty: 1, quantity: 5 }]);
  try {
    productStock = 1;
    const increase = control(view.container, "Increase quantity for Milk");
    assert.equal(increase.disabled, false, "the saved stock ceiling alone is not used as the decision");
    await clickAndSettle(increase);
    assert.equal(view.cart()[0].qty, 1, "cart quantity stays at one when fresh stock is only one");
    const alert = view.container.querySelector(".quantity-control-wrap [role=\"alert\"]");
    assert.ok(alert, "a clear stock message is shown");
    assert.match(alert.textContent, /Only 1 litre of Milk available\. Your cart already has 1\./);
    assert.equal(control(view.container, "Increase quantity for Milk").disabled, true);
  } finally {
    await view.cleanup();
  }
});

test("cart increase stays safe and explains when fresh stock cannot be fetched", async () => {
  productStock = 3;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("offline"); };
  const view = await renderCart([{ productId: 9, name: "Milk", price: 2, unit: "litre", qty: 1, quantity: 5 }]);
  try {
    await clickAndSettle(control(view.container, "Increase quantity for Milk"));
    assert.equal(view.cart()[0].qty, 1, "quantity is not increased when fresh stock is unknown");
    assert.equal(view.cart()[0].price, 2, "price is not changed when fresh stock cannot be fetched");
    assert.match(view.container.querySelector(".quantity-control-wrap [role=\"alert\"]").textContent, /Could not check current stock\. Try again\./);
    assert.equal(control(view.container, "Increase quantity for Milk").disabled, false, "the customer can retry");
  } finally {
    globalThis.fetch = originalFetch;
    await view.cleanup();
  }
});

test("cart increase refreshes the displayed price and totals when the fresh price rises", async () => {
  productStock = 5;
  productPrice = 2;
  const view = await renderCart([{ productId: 9, name: "Milk", price: 2, unit: "litre", qty: 1, quantity: 5 }]);
  try {
    productPrice = 3.5;
    await clickAndSettle(control(view.container, "Increase quantity for Milk"));
    assert.equal(view.cart()[0].qty, 2);
    assert.equal(view.cart()[0].price, 3.5, "the fresh server price replaces the cached price");
    assert.match(view.container.querySelector(".cart-unit-price").textContent, /₹3\.50 \/ litre/);
    assert.match(view.container.querySelector(".cart-row-controls strong").textContent, /₹7\.00/);
    assert.match(view.container.querySelector(".cart-summary").textContent, /₹7\.00/);
  } finally {
    productPrice = 2;
    await view.cleanup();
  }
});

test("cart increase refreshes the displayed price and totals when the fresh price falls", async () => {
  productStock = 5;
  productPrice = 4;
  const view = await renderCart([{ productId: 9, name: "Milk", price: 4, unit: "litre", qty: 1, quantity: 5 }]);
  try {
    productPrice = 1.25;
    await clickAndSettle(control(view.container, "Increase quantity for Milk"));
    assert.equal(view.cart()[0].qty, 2);
    assert.equal(view.cart()[0].price, 1.25);
    assert.match(view.container.querySelector(".cart-row-controls strong").textContent, /₹2\.50/);
    assert.match(view.container.querySelector(".cart-summary").textContent, /₹2\.50/);
  } finally {
    productPrice = 2;
    await view.cleanup();
  }
});

test("cart increase refreshes price while a simultaneous stock drop caps the quantity", async () => {
  productStock = 5;
  productPrice = 2;
  const view = await renderCart([{ productId: 9, name: "Milk", price: 2, unit: "litre", qty: 1, quantity: 5 }]);
  try {
    productStock = 2;
    productPrice = 4.5;
    await clickAndSettle(control(view.container, "Increase quantity for Milk"));
    assert.equal(view.cart()[0].qty, 2, "quantity stops at the fresh stock ceiling");
    assert.equal(view.cart()[0].price, 4.5, "the fresh price is still applied");
    assert.match(view.container.querySelector(".cart-row-controls strong").textContent, /₹9\.00/);
    assert.equal(control(view.container, "Increase quantity for Milk").disabled, true, "increase is disabled at the fresh ceiling");
    assert.match(view.container.querySelector(".quantity-limit").textContent, /Max 2 available/);
  } finally {
    productPrice = 2;
    await view.cleanup();
  }
});

test("cart increase rejects a malformed or non-positive fresh price without increasing quantity", async () => {
  for (const badPrice of [0, -5, "not-a-number", null]) {
    productStock = 5;
    productPrice = badPrice;
    const view = await renderCart([{ productId: 9, name: "Milk", price: 2, unit: "litre", qty: 1, quantity: 5 }]);
    try {
      await clickAndSettle(control(view.container, "Increase quantity for Milk"));
      assert.equal(view.cart()[0].qty, 1, `quantity stays unchanged for price ${String(badPrice)}`);
      assert.equal(view.cart()[0].price, 2, "the cached price is not overwritten by an invalid price");
      assert.match(view.container.querySelector(".quantity-control-wrap [role=\"alert\"]").textContent, /no valid price right now/);
    } finally {
      await view.cleanup();
    }
  }
  productPrice = 2;
});

test("a stale stock response cannot overwrite a newer cart update", async () => {
  productStock = 5;
  productPrice = 2;
  const originalFetch = globalThis.fetch;
  let resolveFresh;
  globalThis.fetch = async () => new Promise((resolve) => { resolveFresh = resolve; });
  const view = await renderCart([{ productId: 9, name: "Milk", price: 2, unit: "litre", qty: 1, quantity: 5 }]);
  try {
    await clickAndSettle(control(view.container, "Increase quantity for Milk"));
    await view.setCart((current) => current.map((entry) => ({ ...entry, price: 2.25, qty: Math.min(entry.quantity, 4) })));
    assert.equal(view.cart()[0].qty, 4, "a newer cart update lands while the request is pending");
    await act(async () => {
      resolveFresh({
        ok: true,
        status: 200,
        json: async () => ({
          product: {
            id: 9,
            name: "Milk",
            price: 3,
            unit: "litre",
            quantity: 5,
            available: true,
            approved: true,
            is_demo: 0,
            farmer_name: "Test Farm",
            farmer_public_id: "test-farm",
          },
        }),
      });
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
    assert.equal(view.cart()[0].qty, 5, "the functional update increments the latest quantity, not the stale render");
    assert.equal(view.cart()[0].price, 3, "the fresh authoritative price is applied");
    assert.match(view.container.querySelector(".cart-row-controls strong").textContent, /₹15\.00/);
  } finally {
    globalThis.fetch = originalFetch;
    productPrice = 2;
    await view.cleanup();
  }
});

test("a stale stock response does not overwrite a newer decrease at the stock cap", async () => {
  productStock = 4;
  productPrice = 2;
  const originalFetch = globalThis.fetch;
  let resolveFresh;
  globalThis.fetch = async () => new Promise((resolve) => { resolveFresh = resolve; });
  const view = await renderCart([{ productId: 9, name: "Milk", price: 2, unit: "litre", qty: 4, quantity: 5 }]);
  try {
    await clickAndSettle(control(view.container, "Increase quantity for Milk"));
    await act(async () => {
      resolveFresh({
        ok: true,
        status: 200,
        json: async () => {
          view.setCartDirect((current) => current.map((entry) => ({ ...entry, qty: 2 })));
          return {
            product: {
              id: 9,
              name: "Milk",
              price: 3,
              unit: "litre",
              quantity: 4,
              available: true,
              approved: true,
              is_demo: 0,
              farmer_name: "Test Farm",
              farmer_public_id: "test-farm",
            },
          };
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
    assert.equal(view.cart()[0].qty, 3, "the increase applies to the latest quantity instead of overwriting it with freshMax");
    assert.equal(view.cart()[0].price, 3, "the fresh authoritative price is applied");
    assert.equal(view.container.querySelector(".quantity-control-wrap [role=\"alert\"]"), null, "no false cap warning is shown when the latest quantity is below stock");
  } finally {
    globalThis.fetch = originalFetch;
    productStock = 3;
    productPrice = 2;
    await view.cleanup();
  }
});

test("a stale stock response warns with the latest quantity at the stock cap", async () => {
  productPrice = 2;
  const originalFetch = globalThis.fetch;
  let resolveFresh;
  globalThis.fetch = async () => new Promise((resolve) => { resolveFresh = resolve; });
  const view = await renderCart([{ productId: 9, name: "Milk", price: 2, unit: "litre", qty: 6, quantity: 10 }]);
  try {
    await clickAndSettle(control(view.container, "Increase quantity for Milk"));
    await act(async () => {
      resolveFresh({
        ok: true,
        status: 200,
        json: async () => {
          view.setCartDirect((current) => current.map((entry) => ({ ...entry, qty: Math.min(entry.quantity, 5) })));
          return {
            product: {
              id: 9,
              name: "Milk",
              price: 3,
              unit: "litre",
              quantity: 4,
              available: true,
              approved: true,
              is_demo: 0,
              farmer_name: "Test Farm",
              farmer_public_id: "test-farm",
            },
          };
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
    assert.equal(view.cart()[0].qty, 4, "the fresh stock cap is still applied");
    assert.equal(view.cart()[0].price, 3, "the fresh authoritative price is applied");
    const alert = view.container.querySelector(".quantity-control-wrap [role=\"alert\"]");
    assert.ok(alert, "a stock warning is shown when the latest quantity is above the cap");
    assert.match(alert.textContent, /Only 4 litre of Milk available\. Your cart already has 5\./);
  } finally {
    globalThis.fetch = originalFetch;
    productPrice = 2;
    await view.cleanup();
  }
});

test("cart decrease clears a stock warning once combined quantity falls below the fresh cap", async () => {
  productStock = 4;
  productPrice = 2;
  const view = await renderCart([{ productId: 9, name: "Milk", price: 2, unit: "litre", qty: 5, quantity: 10 }]);
  try {
    await clickAndSettle(control(view.container, "Increase quantity for Milk"));
    assert.equal(view.cart()[0].qty, 4);
    const alert = view.container.querySelector(".quantity-control-wrap [role=\"alert\"]");
    assert.ok(alert, "a stock warning is shown after the stock check");
    assert.match(alert.textContent, /Only 4 litre of Milk available\. Your cart already has 5\./);
    await clickAndSettle(control(view.container, "Decrease quantity for Milk"));
    assert.equal(view.cart()[0].qty, 3);
    assert.equal(Boolean(view.container.querySelector(".quantity-control-wrap [role=\"alert\"]")), false, "the warning clears once quantity is below the fresh cap");
  } finally {
    productStock = 3;
    productPrice = 2;
    await view.cleanup();
  }
});

test("cart decrease keeps a stock warning while duplicate rows still meet the fresh cap", async () => {
  productStock = 4;
  productPrice = 2;
  const view = await renderCart([{ productId: 9, name: "Milk", price: 2, unit: "litre", qty: 5, quantity: 10 }]);
  try {
    await clickAndSettle(control(view.container, "Increase quantity for Milk"));
    const capAlert = view.container.querySelector(".quantity-control-wrap [role=\"alert\"]");
    assert.ok(capAlert, "a stock warning is shown after the stock check");
    assert.match(capAlert.textContent, /Your cart already has 5\./);
    await view.setCart((current) => [
      { ...current[0], qty: 3 },
      { ...current[0], qty: 2 },
    ]);
    assert.equal(view.cart().length, 2);
    await clickAndSettle(control(view.container, "Decrease quantity for Milk"));
    assert.equal(view.cart().length, 1);
    assert.equal(view.cart()[0].qty, 4);
    const alert = view.container.querySelector(".quantity-control-wrap [role=\"alert\"]");
    assert.ok(alert, "the warning remains because combined quantity 4 is still at the fresh cap");
    assert.match(alert.textContent, /Only 4 litre of Milk available\. Your cart already has 5\./);
  } finally {
    productStock = 3;
    productPrice = 2;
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

test("cart decrease merges duplicate rows and reduces the combined quantity once", async () => {
  const view = await renderCart([
    { productId: 9, name: "Milk", price: 2, qty: 2, quantity: 5 },
    { productId: 9, name: "Milk", price: 2, qty: 1, quantity: 5 },
  ]);
  try {
    await act(async () => click(control(view.container, "Decrease quantity for Milk")));
    assert.equal(view.cart().length, 1);
    assert.equal(view.cart()[0].qty, 2);
    assert.match(view.container.querySelector(".cart-summary").textContent, /₹4\.00/);
  } finally {
    await view.cleanup();
  }
});

test("cart increase merges duplicate rows without exceeding fresh stock", async () => {
  productStock = 4;
  productPrice = 2;
  const view = await renderCart([
    { productId: 9, name: "Milk", price: 2, unit: "litre", qty: 2, quantity: 4 },
    { productId: 9, name: "Milk", price: 2, unit: "litre", qty: 1, quantity: 4 },
  ]);
  try {
    await clickAndSettle(control(view.container, "Increase quantity for Milk"));
    assert.equal(view.cart().length, 1);
    assert.equal(view.cart()[0].qty, 4);
    assert.match(view.container.querySelector(".quantity-limit").textContent, /Max 4 available/);
  } finally {
    productStock = 3;
    productPrice = 2;
    await view.cleanup();
  }
});

test("cart increase merges duplicate rows and caps them when their total already exceeds stock", async () => {
  productStock = 5;
  productPrice = 2;
  const view = await renderCart([
    { productId: 9, name: "Milk", price: 2, unit: "litre", qty: 4, quantity: 5 },
    { productId: 9, name: "Milk", price: 2, unit: "litre", qty: 2, quantity: 5 },
  ]);
  try {
    await clickAndSettle(control(view.container, "Increase quantity for Milk"));
    assert.equal(view.cart().length, 1);
    assert.equal(view.cart()[0].qty, 5);
    assert.match(view.container.querySelector(".quantity-control-wrap [role=\"alert\"]").textContent, /Your cart already has 6/);
  } finally {
    productStock = 3;
    productPrice = 2;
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
