import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { createServer } from "vite";
import { JSDOM } from "jsdom";

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const legacyMessage = "This saved item is no longer linked to a product. Remove it and add the current listing again.";

let dom;
let vite;
let Cart;
let MemoryRouter;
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
  // api.js only creates the cross-tab auth channel when BroadcastChannel exists; the
  // Node implementation would keep the test event loop alive.
  globalThis.BroadcastChannel = undefined;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  vite = await createServer({
    root: frontendRoot,
    server: { middlewareMode: true },
    appType: "custom",
    logLevel: "silent"
  });
  ({ default: Cart } = await vite.ssrLoadModule("/src/Cart.jsx"));
  ({ MemoryRouter } = await import("react-router-dom"));
});

after(async () => {
  if (vite) await vite.close();
  if (dom) dom.window.close();
  for (const [key, value] of Object.entries(previous)) globalThis[key] = value;
});

function element(initialCart) {
  function Harness() {
    const [cart, setCart] = React.useState(initialCart);
    return React.createElement(Cart, { cart, setCart });
  }
  return React.createElement(MemoryRouter, { initialEntries: ["/cart"] }, React.createElement(Harness));
}

async function renderCart(initialCart) {
  const container = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(element(initialCart)); });
  return {
    container,
    async cleanup() {
      await act(async () => { root.unmount(); });
      container.remove();
    }
  };
}

function rows(container) {
  return [...container.querySelectorAll("article.cart-row")];
}

function names(container) {
  return rows(container).map(row => row.querySelector("h2").textContent);
}

function button(container, label) {
  const match = [...container.querySelectorAll("button")].find(candidate => candidate.getAttribute("aria-label") === label);
  assert.ok(match, `expected a button labelled "${label}"`);
  return match;
}

async function click(target) {
  await act(async () => {
    target.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  });
}

async function finishRemoval() {
  await act(async () => {
    await new Promise(resolve => dom.window.setTimeout(resolve, 220));
  });
}

test("removes a product-backed row using its valid product id", async () => {
  const view = await renderCart([{ productId: 5, name: "Apple", price: 10, qty: 2 }]);
  try {
    assert.deepEqual(names(view.container), ["Apple"]);
    assert.doesNotMatch(view.container.textContent, /no longer linked to a product/);

    await click(button(view.container, "Remove Apple from cart"));
    assert.match(rows(view.container)[0].className, /is-removing/);
    await finishRemoval();

    assert.deepEqual(names(view.container), []);
    assert.match(view.container.textContent, /Your cart is empty/);
  } finally {
    await view.cleanup();
  }
});

test("removes a legacy row that has no product id", async () => {
  const view = await renderCart([{ name: "Heirloom Tomatoes", price: 4, qty: 1 }]);
  try {
    assert.deepEqual(names(view.container), ["Heirloom Tomatoes"]);
    assert.match(view.container.textContent, new RegExp(legacyMessage.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.equal(button(view.container, "Decrease quantity for Heirloom Tomatoes").disabled, true);
    assert.equal(button(view.container, "Increase quantity for Heirloom Tomatoes").disabled, true);

    await click(button(view.container, "Remove Heirloom Tomatoes from cart"));
    await finishRemoval();

    assert.deepEqual(names(view.container), []);
    assert.match(view.container.textContent, /Your cart is empty/);
  } finally {
    await view.cleanup();
  }
});

test("removes a legacy row whose product id is malformed", async () => {
  const view = await renderCart([{ productId: "not-a-number", name: "Broken Listing", price: 3, qty: 1 }]);
  try {
    assert.deepEqual(names(view.container), ["Broken Listing"]);
    assert.match(view.container.textContent, new RegExp(legacyMessage.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.equal(button(view.container, "Decrease quantity for Broken Listing").disabled, true);
    assert.equal(button(view.container, "Increase quantity for Broken Listing").disabled, true);

    await click(button(view.container, "Remove Broken Listing from cart"));
    await finishRemoval();

    assert.deepEqual(names(view.container), []);
  } finally {
    await view.cleanup();
  }
});

test("removes only the targeted row when several legacy rows are present", async () => {
  const view = await renderCart([
    { name: "Legacy A", price: 1, qty: 1 },
    { name: "Legacy B", price: 2, qty: 1 },
    { productId: 7, name: "Fresh Apple", price: 3, qty: 1 }
  ]);
  try {
    assert.deepEqual(names(view.container), ["Legacy A", "Legacy B", "Fresh Apple"]);

    await click(button(view.container, "Remove Legacy A from cart"));
    await finishRemoval();
    assert.deepEqual(names(view.container), ["Legacy B", "Fresh Apple"]);

    await click(button(view.container, "Remove Legacy B from cart"));
    await finishRemoval();
    assert.deepEqual(names(view.container), ["Fresh Apple"]);
  } finally {
    await view.cleanup();
  }
});

test("allows normal quantity changes for valid product rows", async () => {
  const view = await renderCart([{ productId: 9, name: "Milk", price: 2, qty: 2 }]);
  try {
    const quantity = () => rows(view.container)[0].querySelector(".quantity-control span").textContent;
    assert.equal(quantity(), "2");
    assert.equal(button(view.container, "Increase quantity for Milk").disabled, false);
    assert.equal(button(view.container, "Decrease quantity for Milk").disabled, false);

    await click(button(view.container, "Increase quantity for Milk"));
    assert.equal(quantity(), "3");

    await click(button(view.container, "Decrease quantity for Milk"));
    assert.equal(quantity(), "2");
  } finally {
    await view.cleanup();
  }
});
