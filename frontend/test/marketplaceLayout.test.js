import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { createServer } from "vite";
import { JSDOM } from "jsdom";
import postcss from "postcss";

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sampleProducts = [
  {
    id: 1,
    name: "Vine Tomatoes",
    description: "Firm, sweet tomatoes picked this morning and ready for curries, salads and sauces.",
    price: 40,
    unit: "kg",
    quantity: 12,
    category: "Vegetables",
    farmer_name: "Green Valley Farm",
    image: "tomatoes.svg",
    primary_image: null
  },
  {
    id: 2,
    name: "Farm Fresh Seasonal Vegetable Basket with Herbs",
    description: "A generous mixed basket of seasonal vegetables and fresh herbs.",
    price: 399,
    unit: "basket",
    quantity: 3,
    category: "Vegetables",
    farmer_name: "Sunrise Organics",
    image: null,
    primary_image: null
  }
];
const sampleCategories = [
  { id: 1, name: "Vegetables", depth: 0, parent_id: null, product_count: 2, effective_attribute_schema: [] },
  { id: 2, name: "Fruits", depth: 0, parent_id: null, product_count: 0, effective_attribute_schema: [] }
];

function jsonResponse(body) {
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
}

async function flush() {
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
}

async function waitFor(check, message) {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (check()) return;
    await flush();
  }
  throw new Error(message);
}

test("marketplace puts products first and keeps discovery below the catalogue", async t => {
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
  globalThis.BroadcastChannel = undefined;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  let catalogue = sampleProducts;
  const requests = [];
  globalThis.fetch = async url => {
    const value = String(url);
    requests.push(value);
    if (value.includes("/products/categories")) return jsonResponse({ categories: sampleCategories });
    if (value.includes("/products?")) return jsonResponse({ products: catalogue, total: catalogue.length, limit: 12, offset: 0 });
    if (value.includes("/marketplace/featured")) return jsonResponse({ products: [] });
    if (value.includes("/marketplace/trending")) return jsonResponse({ products: [], basis: "" });
    if (value.includes("/customer-experience/wishlist")) return jsonResponse({ products: [], unavailable_count: 0, unavailable_product_ids: [] });
    throw new Error(`unexpected request: ${value}`);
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

  const { default: FarmerStore } = await vite.ssrLoadModule("/src/FarmerStore.jsx");
  const { WishlistProvider } = await vite.ssrLoadModule("/src/WishlistContext.jsx");
  const { AuthContext } = await vite.ssrLoadModule("/src/authContext.js");
  const { MemoryRouter } = await import("react-router-dom");

  const container = dom.window.document.getElementById("root");
  const root = createRoot(container);
  const auth = { user: null, loading: false, login() {}, logout() {}, setUser() {} };
  await act(async () => {
    root.render(React.createElement(AuthContext.Provider, { value: auth },
      React.createElement(WishlistProvider, null,
        React.createElement(MemoryRouter, { initialEntries: ["/store"] },
          React.createElement(FarmerStore, { cart: [], setCart() {} })
        )
      )
    ));
  });
  await waitFor(() => dom.window.document.body.textContent.includes("Vine Tomatoes"), "products did not render");

  const page = dom.window.document.querySelector(".store-page");
  const toolbar = page.querySelector(".market-toolbar");
  const categoryStrip = page.querySelector(".category-strip");
  const results = page.querySelector(".market-results-heading");
  const grid = [...page.children].find(child => child.classList.contains("product-grid"));
  const discovery = page.querySelector(".store-discovery");
  assert.ok(toolbar && categoryStrip && results && grid && discovery);
  assert.ok(page.children.length > 0);
  assert.ok([...page.children].indexOf(toolbar) < [...page.children].indexOf(grid), "search toolbar must lead the catalogue");
  assert.ok([...page.children].indexOf(categoryStrip) < [...page.children].indexOf(grid), "category navigation must lead the catalogue");
  assert.ok([...page.children].indexOf(results) < [...page.children].indexOf(grid), "result summary must lead the catalogue");
  assert.ok([...page.children].indexOf(grid) < [...page.children].indexOf(discovery), "featured and trending discovery must follow the catalogue");

  const cards = grid.querySelectorAll(".product-card");
  assert.equal(cards.length, 2);
  assert.equal(grid.querySelectorAll(".review-box").length, 0, "main marketplace cards must not embed the full review form");
  assert.match(grid.textContent, /In stock/);
  assert.match(grid.textContent, /12 kg available/);
  assert.match(grid.textContent, /₹40\.00/);
  assert.match(grid.textContent, /Product details/);
  assert.equal(cards[0].querySelectorAll(".product-meta > span").length, 2, "category and availability must be separate elements");
  assert.equal(page.querySelector(".farmer-pagination"), null, "pagination is hidden when every result fits on one page");
  assert.match(cards[1].textContent, /Farm Fresh Seasonal Vegetable Basket with Herbs/);
  const cardChildren = [...cards[0].querySelector(".product-content").children];
  assert.ok(cardChildren.indexOf(cards[0].querySelector(".product-price-row")) < cardChildren.indexOf(cards[0].querySelector(".product-description")), "price must appear before the optional description");

  const image = cards[0].querySelector("img");
  assert.match(image.src, /\/images\/tomatoes\.svg$/);
  await act(async () => {
    image.dispatchEvent(new dom.window.Event("error", { bubbles: false }));
  });
  await flush();
  assert.match(image.src, /\/images\/fallback\.svg$/);
  assert.match(image.className, /product-image-fallback/);

  const vegetables = [...categoryStrip.querySelectorAll("button")].find(button => button.textContent.trim() === "Vegetables");
  assert.ok(vegetables);
  await act(async () => {
    vegetables.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  });
  await waitFor(() => requests.some(url => url.includes("category=1")), "category chip did not apply the category filter");
  await waitFor(() => dom.window.document.body.textContent.includes("Matching products"), "filtered result summary did not render");
  assert.ok([...dom.window.document.querySelectorAll("button")].some(button => button.textContent.trim() === "Clear all filters"));

  catalogue = [];
  const clear = [...dom.window.document.querySelectorAll("button")].find(button => button.textContent.trim() === "Clear all filters");
  await act(async () => {
    clear.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  });
  await waitFor(() => dom.window.document.body.textContent.includes("No products are available yet"), "empty catalogue state did not render");
  assert.doesNotMatch(dom.window.document.body.textContent, /No products match these filters/);

  await act(async () => { root.unmount(); });
});

test("product cards clamp long copy and experience grids stay compact", () => {
  const root = postcss.parse(readFileSync(fileURLToPath(new URL("../src/index.css", import.meta.url)), "utf8"));
  const declarations = new Map();
  root.walkRules(rule => rule.walkDecls(declaration => declarations.set(`${rule.selector}:${declaration.prop}`, declaration.value)));
  assert.match(declarations.get(".product-image:aspect-ratio"), /4 \/ 3/);
  assert.equal(declarations.get(".product-content h2:-webkit-line-clamp"), "2");
  assert.equal(declarations.get(".product-description:-webkit-line-clamp"), "2");

  function columnsAt(selector, width) {
    let columns;
    root.walkRules(rule => {
      if (!rule.selectors?.includes(selector)) return;
      let active = true;
      for (let parent = rule.parent; parent && parent.type !== "root"; parent = parent.parent) {
        if (parent.type !== "atrule" || parent.name !== "media") continue;
        const maxWidth = /max-width:\s*(\d+(?:\.\d+)?)px/.exec(parent.params);
        if (maxWidth && width > Number(maxWidth[1])) active = false;
      }
      if (active) rule.walkDecls("grid-template-columns", declaration => { columns = declaration.value; });
    });
    return columns;
  }
  assert.match(columnsAt(".experience-section .product-grid", 1280), /repeat\(3,/);
  assert.match(columnsAt(".experience-section .product-grid", 768), /repeat\(2,/);
  assert.equal(columnsAt(".experience-section .product-grid", 390), "1fr");
});
