import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import React, { act } from "react";
import { createServer } from "vite";
import { JSDOM } from "jsdom";
import postcss from "postcss";
import { cartStorageKey, readCartFrom, writeCartTo } from "../src/offlineModel.js";
import { addCartLine } from "../src/cartFeedback.js";

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const tomatoLow = {
  offer_id: 101,
  product_id: 101,
  name: "Tomato",
  price: 40,
  unit: "kg",
  quantity: 8,
  available: true,
  farmer_name: "Green Valley Farm",
  farmer_public_id: "farmer-low",
  farmer_location: "Test Village, Test District",
};
const tomatoHigh = {
  offer_id: 102,
  product_id: 102,
  name: "Tomato",
  price: 58.5,
  unit: "kg",
  quantity: 2,
  available: true,
  farmer_name: "Sunrise Organics",
  farmer_public_id: "farmer-high",
  farmer_location: "North Village, Test State",
};
const riceOffer = {
  offer_id: 103,
  product_id: 103,
  name: "Basmati Rice",
  price: 95,
  unit: "kg",
  quantity: 20,
  available: true,
  farmer_name: "River Grain Farm",
  farmer_public_id: "farmer-rice",
  farmer_location: "River District",
};

function shoppingData() {
  return {
    total: 3,
    total_catalogue: 3,
    limit: 24,
    offset: 0,
    has_more: false,
    offer_limit: 10,
    categories: [
      { slug: "vegetables", name: "Vegetables", count: 1 },
      { slug: "grains-cereals", name: "Grains & Cereals", count: 1 },
      { slug: "oilseeds", name: "Oilseeds", count: 1 },
    ],
    offer_policy: "Every catalogue product is shown. Selling prices, stock and sellers appear only for eligible linked farmer offers; catalogue information alone is not an offer.",
    products: [
      {
        slug: "tomato",
        name: "Tomato",
        category: "Vegetables",
        category_slug: "vegetables",
        subcategory: "Fruiting vegetables",
        description: "Firm, sweet tomatoes picked from local farms for everyday cooking.",
        image: { url: "/api/catalogue-images/tomato.webp" },
        offers: [tomatoLow, tomatoHigh],
        available_offer_count: 2,
      },
      {
        slug: "basmati-rice",
        name: "Basmati Rice",
        category: "Grains & Cereals",
        category_slug: "grains-cereals",
        subcategory: "Rice",
        description: "Long-grain aromatic rice grown in the river belt.",
        image: { url: "/api/catalogue-images/basmati-rice.webp" },
        offers: [riceOffer],
        available_offer_count: 1,
      },
      {
        slug: "safflower",
        name: "Safflower",
        category: "Oilseeds",
        category_slug: "oilseeds",
        subcategory: "Oilseed crops",
        description: "A hardy oilseed crop with bright orange flowers and edible seeds.",
        image: null,
        offers: [],
        available_offer_count: 0,
      },
    ],
  };
}

function validatedProduct(offer, overrides = {}) {
  return {
    id: offer.product_id,
    name: offer.name,
    price: offer.price,
    unit: offer.unit,
    quantity: offer.quantity,
    available: true,
    approved: true,
    is_demo: 0,
    farmer_name: offer.farmer_name,
    farmer_public_id: offer.farmer_public_id,
    farmer_location: offer.farmer_location,
    category: "Vegetables",
    description: "Fresh farm offer",
    ...overrides,
  };
}

async function createHarness(t, { user = { id: 1, role: "customer", name: "Asha" }, storage = null, routes = false, shopping = shoppingData(), unmatched = { offers: [], total: 0 } } = {}) {
  const dom = new JSDOM("<!doctype html><html><body><div id=\"root\"></div></body></html>", { url: "http://localhost/marketplace" });
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    fetch: globalThis.fetch,
    Event: globalThis.Event,
    BroadcastChannel: globalThis.BroadcastChannel,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.Event = dom.window.Event;
  globalThis.BroadcastChannel = undefined;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  dom.window.matchMedia = () => ({
    matches: false,
    media: "",
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
  });
  dom.window.scrollTo = () => {};

  if (storage) {
    for (const [key, value] of Object.entries(storage)) writeCartTo(dom.window.localStorage, key, value);
  }

  const requests = [];
  globalThis.fetch = async (url, options = {}) => {
    const parsedUrl = new URL(String(url), "http://localhost");
    const pathname = parsedUrl.pathname;
    requests.push({ pathname, search: parsedUrl.search, method: options.method || "GET" });
    if (pathname.endsWith("/catalogue/shopping-home/unmatched")) {
      const q = (parsedUrl.searchParams.get("q") || "").trim().toLowerCase();
      const category = parsedUrl.searchParams.get("category") || "";
      const limit = Math.min(60, Math.max(1, Number(parsedUrl.searchParams.get("limit")) || 12));
      const cursor = parsedUrl.searchParams.get("cursor") || "";
      const cursorMatch = /^opaque-unmatched-(\d+)$/.exec(cursor);
      if (cursor && !cursorMatch) {
        return json({ error: "Invalid or mismatched pagination cursor" }, 400);
      }
      const offset = cursorMatch ? Number(cursorMatch[1]) : 0;
      const allUnmatched = Array.isArray(unmatched.offers) ? unmatched.offers : [];
      const filtered = allUnmatched.filter((offer) => {
        if (category && offer.category_slug && offer.category_slug !== category) return false;
        if (!q) return true;
        return [offer.name, offer.farmer_name, offer.category_name].filter(Boolean).join(" ").toLowerCase().includes(q);
      });
      const page = filtered.slice(offset, offset + limit);
      const hasMore = offset + page.length < filtered.length;
      const nextCursor = hasMore ? `opaque-unmatched-${offset + page.length}` : null;
      return json({ offers: page, total: filtered.length, limit, has_more: hasMore, next_cursor: nextCursor });
    }
    if (pathname.endsWith("/catalogue/shopping-home")) {
      const q = (parsedUrl.searchParams.get("q") || "").trim().toLowerCase();
      const category = parsedUrl.searchParams.get("category") || "";
      const limit = Math.min(60, Math.max(1, Number(parsedUrl.searchParams.get("limit")) || 24));
      const offset = Math.max(0, Number(parsedUrl.searchParams.get("offset")) || 0);
      const filtered = shopping.products.filter((product) => {
        if (category && product.category_slug !== category) return false;
        if (!q) return true;
        return [product.name, product.category, product.subcategory, product.description].filter(Boolean).join(" ").toLowerCase().includes(q);
      });
      const page = filtered.slice(offset, offset + limit);
      return json({
        ...shopping,
        products: page,
        total: filtered.length,
        total_catalogue: shopping.total_catalogue ?? shopping.products.length,
        limit,
        offset,
        has_more: offset + page.length < filtered.length,
      });
    }
    if (pathname.endsWith("/products/101")) return json({ product: validatedProduct(tomatoLow) });
    if (pathname.endsWith("/products/102")) return json({ product: validatedProduct(tomatoHigh) });
    if (pathname.endsWith("/products/103")) return json({ product: validatedProduct(riceOffer) });
    const productMatch = /\/products\/(\d+)$/.exec(pathname);
    if (productMatch) {
      const knownOffers = [
        ...shopping.products.flatMap((product) => product.offers || []),
        ...(unmatched.offers || []),
      ];
      const known = knownOffers.find((offer) => Number(offer.product_id) === Number(productMatch[1]) || Number(offer.offer_id) === Number(productMatch[1]));
      if (known) return json({ product: validatedProduct(known) });
    }
    throw new Error(`unexpected request ${pathname}`);
  };

  const vite = await createServer({
    root: frontendRoot,
    configFile: false,
    esbuild: { jsx: "automatic" },
    cacheDir: path.join(os.tmpdir(), `farmer-shopping-home-${Math.random().toString(36).slice(2)}`),
    server: { middlewareMode: true },
    appType: "custom",
    logLevel: "silent",
  });
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.window.document.getElementById("root"));
  t.after(async () => {
    try { await act(async () => root.unmount()); } catch { /* window may already be torn down */ }
    await vite.close();
    dom.window.close();
    globalThis.fetch = previous.fetch;
    globalThis.window = previous.window;
    globalThis.document = previous.document;
    globalThis.Event = previous.Event;
    globalThis.BroadcastChannel = previous.BroadcastChannel;
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous.IS_REACT_ACT_ENVIRONMENT;
  });

  async function flush() {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
  }
  async function waitFor(check, message, attempts = 100) {
    for (let index = 0; index < attempts; index += 1) {
      if (check()) return;
      await flush();
    }
    throw new Error(`Timed out waiting for ${message}`);
  }

  const [{ default: ShoppingHome }, { AuthContext }, { cartCount }, router] = await Promise.all([
    vite.ssrLoadModule("/src/ShoppingHome.jsx"),
    vite.ssrLoadModule("/src/authContext.js"),
    import("../src/offlineModel.js"),
    import("react-router-dom"),
  ]);
  const { MemoryRouter, Routes, Route, useLocation } = router;
  const auth = {
    user,
    loading: false,
    unverified: false,
    login() {},
    logout() {},
    setUser() {},
  };

  async function mount({ withCartStorage = false } = {}) {
    const key = cartStorageKey(user?.id);
    const initialCart = withCartStorage ? readCartFrom(dom.window.localStorage, key) : [];
    let setCartCalls = 0;
    function Harness() {
      const [cart, setCartState] = React.useState(initialCart);
      const updateCart = (updater) => {
        setCartCalls += 1;
        setCartState((current) => {
          const next = typeof updater === "function" ? updater(current) : updater;
          writeCartTo(dom.window.localStorage, key, next);
          return next;
        });
      };
      const totalQty = cartCount(cart);
      return React.createElement("div", null,
        React.createElement(ShoppingHome, { cart, setCart: updateCart }),
        React.createElement("output", { "data-cart-count": "" }, String(totalQty)));
    }
    function LocationProbe() {
      const location = useLocation();
      return React.createElement("div", { "data-destination": location.pathname, "data-search": location.search }, location.pathname);
    }
    await act(async () => {
      root.render(React.createElement(AuthContext.Provider, { value: auth },
        React.createElement(MemoryRouter, { initialEntries: ["/marketplace"] },
          routes
            ? React.createElement(Routes, null,
              React.createElement(Route, { path: "/marketplace", element: React.createElement(Harness) }),
              React.createElement(Route, { path: "/login", element: React.createElement(LocationProbe) }))
            : React.createElement(Harness))));
    });
    return { getSetCartCalls: () => setCartCalls };
  }

  return { dom, vite, root, requests, waitFor, flush, mount };
}

function click(dom, element) {
  return act(async () => {
    element.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  });
}

function setInput(dom, element, value) {
  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value").set;
  return act(async () => {
    setter.call(element, value);
    element.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    element.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  });
}

test("shopping home renders all catalogue products with real offer prices, multiple offers and honest unavailable cards", async (t) => {
  const env = await createHarness(t);
  const { dom, waitFor } = env;
  await env.mount();
  await waitFor(() => dom.window.document.querySelectorAll(".shopping-card").length === 3, "all catalogue product cards");

  const document = dom.window.document;
  assert.equal(document.querySelectorAll(".shopping-card").length, 3);
  assert.ok(env.requests.some((request) => request.pathname.endsWith("/catalogue/shopping-home")));

  const tomato = document.querySelector('.shopping-card[data-slug="tomato"]');
  assert.ok(tomato);
  assert.match(tomato.querySelector("img").src, /\/api\/catalogue-images\/tomato\.webp$/);
  assert.equal(tomato.querySelector("h2").textContent, "Tomato");
  const tomatoOffers = [...tomato.querySelectorAll(".shopping-offer")];
  assert.equal(tomatoOffers.length, 2, "both real farmer offers are represented");
  assert.match(tomatoOffers[0].textContent, /\u20b940\.00/);
  assert.match(tomatoOffers[0].textContent, /8 kg in stock/);
  assert.match(tomatoOffers[0].textContent, /Green Valley Farm/);
  assert.match(tomatoOffers[1].textContent, /\u20b958\.50/);
  assert.match(tomatoOffers[1].textContent, /Only 2 kg left/);
  assert.match(tomatoOffers[1].textContent, /Sunrise Organics/);
  for (const offerRow of tomatoOffers) {
    const addButton = offerRow.querySelector(".add-to-cart-button");
    assert.ok(addButton);
    assert.equal(addButton.disabled, false);
    assert.match(addButton.textContent, /Add to cart/);
  }

  const rice = document.querySelector('.shopping-card[data-slug="basmati-rice"]');
  assert.ok(rice);
  assert.match(rice.querySelector(".shopping-offer").textContent, /\u20b995\.00/);
  assert.match(rice.querySelector(".shopping-offer").textContent, /20 kg in stock/);

  const safflower = document.querySelector('.shopping-card[data-slug="safflower"]');
  assert.ok(safflower);
  assert.match(safflower.className, /is-unavailable/);
  assert.equal(safflower.querySelectorAll(".shopping-offer").length, 0);
  assert.ok(safflower.querySelector(".shopping-card-no-image"));
  assert.match(safflower.textContent, /No farmers currently have Safflower available/);
  const unavailableButton = safflower.querySelector(".add-to-cart-button");
  assert.ok(unavailableButton, "unavailable product keeps a visible Add to cart button");
  assert.equal(unavailableButton.disabled, true, "unavailable product Add to cart is disabled");
  assert.match(unavailableButton.textContent, /Add to cart/);
  assert.doesNotMatch(safflower.textContent, /\u20b9/, "no price is invented for a product without offers");

  const search = document.querySelector("#market-search");
  await setInput(dom, search, "rice");
  await waitFor(() => document.querySelectorAll(".shopping-card").length === 1, "search to filter catalogue products");
  assert.equal(document.querySelector(".shopping-card").dataset.slug, "basmati-rice");
  await click(dom, [...document.querySelectorAll("button")].find((button) => button.textContent === "Clear filters"));
  await waitFor(() => document.querySelectorAll(".shopping-card").length === 3, "clear filters to restore all products");

  const oilseeds = [...document.querySelectorAll(".category-chip")].find((button) => button.textContent.includes("Oilseeds"));
  assert.ok(oilseeds);
  await click(dom, oilseeds);
  await waitFor(() => document.querySelectorAll(".shopping-card").length === 1, "category chip to filter products");
  assert.equal(document.querySelector(".shopping-card").dataset.slug, "safflower");
});

test("shopping home validates offers before adding, preserves existing cart state and persists cart count", async (t) => {
  const env = await createHarness(t, {
    storage: { "cart:user:1": [{ productId: 900, name: "Existing Item", price: 10, qty: 2 }] },
  });
  const { dom, waitFor } = env;
  await env.mount({ withCartStorage: true });
  await waitFor(() => dom.window.document.querySelectorAll(".shopping-card").length === 3, "shopping cards");

  const document = dom.window.document;
  const count = () => document.querySelector("[data-cart-count]").textContent;
  assert.equal(count(), "2", "existing cart state is preserved on the shopping home");
  const tomatoLowButton = document.querySelector('.shopping-card[data-slug="tomato"] .shopping-offer[data-product-id="101"] .add-to-cart-button');
  assert.ok(tomatoLowButton);
  await click(dom, tomatoLowButton);
  await waitFor(() => count() === "3", "validated offer to increase cart count");
  assert.ok(env.requests.some((request) => request.pathname.endsWith("/products/101")), "offer is revalidated through the product endpoint before adding");
  const savedAfterAdd = readCartFrom(dom.window.localStorage, "cart:user:1");
  assert.equal(savedAfterAdd.length, 2, "existing line remains alongside the new offer");
  assert.equal(savedAfterAdd.find((item) => item.productId === 101).qty, 1);
  assert.equal(savedAfterAdd.find((item) => item.productId === 900).qty, 2);
  assert.match(tomatoLowButton.textContent, /Added to cart/);

  await click(dom, tomatoLowButton);
  await waitFor(() => count() === "4", "adding the same offer again increments quantity");
  assert.equal(readCartFrom(dom.window.localStorage, "cart:user:1").find((item) => item.productId === 101).qty, 2);

  // Simulate a stale page snapshot: the backend revalidation reports the rice offer is out of stock.
  const originalFetch = globalThis.fetch;
  let riceRevalidationCalls = 0;
  globalThis.fetch = async (url, options = {}) => {
    const pathname = new URL(String(url), "http://localhost").pathname;
    if (pathname.endsWith("/catalogue/shopping-home")) return json(shoppingData());
    if (pathname.endsWith("/products/103")) {
      riceRevalidationCalls += 1;
      return json({ product: validatedProduct(riceOffer, { quantity: 0, available: false }) });
    }
    return originalFetch(url, options);
  };
  const beforeFailedAdd = count();
  const riceButton = document.querySelector('.shopping-card[data-slug="basmati-rice"] .shopping-offer .add-to-cart-button');
  await click(dom, riceButton);
  await waitFor(() => document.querySelector('.shopping-card[data-slug="basmati-rice"] [role="alert"]'), "stale offer validation error");
  assert.match(document.querySelector('.shopping-card[data-slug="basmati-rice"] [role="alert"]').textContent, /out of stock/i);
  assert.equal(count(), beforeFailedAdd, "failed validation never changes the cart");
  assert.equal(riceRevalidationCalls, 1, "the stale offer is revalidated with the backend before changing the cart");
  assert.match(riceButton.textContent, /Add to cart/);
  assert.doesNotMatch(riceButton.textContent, /Added to cart/);

  const saved = JSON.parse(dom.window.localStorage.getItem("cart:user:1"));
  assert.equal(saved.find((item) => item.productId === 103), undefined, "out of stock offer is never written to the cart");
});

test("shopping home keeps a linked offer and an exact legacy listing from the same farmer independently purchasable", async (t) => {
  const legacyOffer = {
    offer_id: 104,
    product_id: 104,
    name: "Tomato",
    price: 35.25,
    unit: "kg",
    quantity: 5,
    available: true,
    farmer_name: "Green Valley Farm",
    farmer_public_id: "farmer-low",
    farmer_location: "Test Village, Test District",
  };
  const shopping = shoppingData();
  shopping.products[0].offers = [tomatoLow, legacyOffer];
  shopping.products[0].available_offer_count = 2;
  const env = await createHarness(t, { shopping });
  const { dom, waitFor } = env;
  await env.mount({ withCartStorage: true });
  const document = dom.window.document;
  await waitFor(() => document.querySelectorAll('.shopping-card[data-slug="tomato"] .shopping-offer').length === 2, "both same-farmer offers");
  const card = document.querySelector('.shopping-card[data-slug="tomato"]');
  const linkedButton = card.querySelector('.shopping-offer[data-product-id="101"] .add-to-cart-button');
  const legacyButton = card.querySelector('.shopping-offer[data-product-id="104"] .add-to-cart-button');
  assert.ok(linkedButton && legacyButton);
  assert.match(card.querySelector('.shopping-offer[data-product-id="101"]').textContent, /\u20b940\.00/);
  assert.match(card.querySelector('.shopping-offer[data-product-id="104"]').textContent, /\u20b935\.25/);
  assert.match(card.querySelector(".shopping-offers-summary").textContent, /2 eligible farmer offers/);

  const count = () => document.querySelector("[data-cart-count]").textContent;
  await click(dom, linkedButton);
  await waitFor(() => count() === "1", "linked offer added");
  await click(dom, legacyButton);
  await waitFor(() => count() === "2", "legacy listing added separately");
  const saved = readCartFrom(dom.window.localStorage, "cart:user:1");
  assert.equal(saved.length, 2, "the two listings stay as separate cart lines");
  assert.deepEqual(saved.map((item) => [item.productId, item.price, item.qty]).sort((a, b) => a[0] - b[0]), [
    [101, 40, 1],
    [104, 35.25, 1],
  ]);
  assert.ok(saved.every((item) => item.farmer_name === "Green Valley Farm"));
});

test("shopping home sends guests to login with a safe returnTo instead of adding to cart", async (t) => {
  const env = await createHarness(t, { user: null, routes: true });
  const { dom, waitFor } = env;
  await env.mount();
  await waitFor(() => dom.window.document.querySelector(".shopping-card .add-to-cart-button"), "shopping offer button");
  assert.equal(dom.window.document.querySelector("[data-cart-count]").textContent, "0");
  await click(dom, dom.window.document.querySelector('.shopping-card[data-slug="tomato"] .shopping-offer .add-to-cart-button'));
  await waitFor(() => dom.window.document.querySelector('[data-destination="/login"]'), "guest add to redirect to login");
  assert.equal(dom.window.document.querySelector("[data-destination]").getAttribute("data-search"), "?returnTo=%2Fmarketplace");
  assert.equal(env.requests.some((request) => request.pathname.includes("/products/")), false, "guest add does not validate or mutate cart");
  assert.equal(dom.window.document.querySelector("[data-cart-count]"), null, "login route replaces the shopping page");
});

test("shopping home stops additions at fresh stock and explains exhausted stock", async (t) => {
  const env = await createHarness(t);
  const { dom, waitFor } = env;
  await env.mount();
  await waitFor(() => dom.window.document.querySelectorAll(".shopping-card").length === 3, "shopping cards");

  const document = dom.window.document;
  const count = () => document.querySelector("[data-cart-count]").textContent;
  const button = document.querySelector('.shopping-card[data-slug="tomato"] .shopping-offer[data-product-id="102"] .add-to-cart-button');
  assert.ok(button);
  await click(dom, button);
  await waitFor(() => count() === "1", "first unit added");
  await click(dom, button);
  await waitFor(() => count() === "2", "second unit added");
  await click(dom, button);
  await waitFor(() => document.querySelector('.shopping-card[data-slug="tomato"] .shopping-offer[data-product-id="102"] [role="alert"]'), "exhausted stock message");
  assert.match(document.querySelector('.shopping-card[data-slug="tomato"] .shopping-offer[data-product-id="102"] [role="alert"]').textContent, /Only 2 kg of Tomato available\. Your cart already has 2\./);
  assert.equal(count(), "2", "adding more than stock never changes the cart");
  assert.equal(readCartFrom(dom.window.localStorage, "cart:user:1").find((item) => item.productId === 102).qty, 2);

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    if (new URL(String(url), "http://localhost").pathname.endsWith("/products/102")) {
      return json({ product: validatedProduct({ ...tomatoHigh, quantity: 1 }) });
    }
    return originalFetch(url, options);
  };
  await click(dom, button);
  await waitFor(() => /Only 1 kg of Tomato available\. Your cart already has 2\./.test(document.querySelector('.shopping-card[data-slug="tomato"] .shopping-offer[data-product-id="102"] [role="alert"]')?.textContent || ""), "stale stock message");
  assert.equal(count(), "2", "stale stock cannot increase the cart");

  const capped = addCartLine([{ productId: 102, qty: 2, quantity: 2, name: "Tomato" }], { id: 102, productId: 102, quantity: 2, name: "Tomato" });
  assert.equal(capped[0].qty, 2, "addCartLine is capped even if a caller skips validation");
});

test("shopping home ignores rapid duplicate add clicks while one add is pending", async (t) => {
  const env = await createHarness(t);
  const { dom, waitFor } = env;
  await env.mount();
  await waitFor(() => dom.window.document.querySelectorAll(".shopping-card").length === 3, "shopping cards");
  const document = dom.window.document;
  const originalFetch = globalThis.fetch;
  let resolveProduct;
  let productCalls = 0;
  globalThis.fetch = async (url, options = {}) => {
    if (new URL(String(url), "http://localhost").pathname.endsWith("/products/102")) {
      productCalls += 1;
      await new Promise((resolve) => { resolveProduct = resolve; });
      return json({ product: validatedProduct(tomatoHigh) });
    }
    return originalFetch(url, options);
  };
  const button = document.querySelector('.shopping-card[data-slug="tomato"] .shopping-offer[data-product-id="102"] .add-to-cart-button');
  await act(async () => {
    button.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    button.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  });
  await waitFor(() => productCalls === 1, "one validation call for rapid clicks");
  await act(async () => {
    resolveProduct();
    await new Promise((resolve) => setTimeout(resolve, 5));
  });
  await waitFor(() => document.querySelector("[data-cart-count]").textContent === "1", "one unit added");
  assert.equal(productCalls, 1, "the second rapid click is ignored while the first add is pending");
  assert.equal(readCartFrom(dom.window.localStorage, "cart:user:1").find((item) => item.productId === 102).qty, 1);
});

test("shopping home loads additional pages without duplicate products", async (t) => {
  const paged = Array.from({ length: 26 }, (_, index) => ({
    slug: `product-${index + 1}`,
    name: `Product ${String(index + 1).padStart(2, "0")}`,
    category: "Vegetables",
    category_slug: "vegetables",
    subcategory: "Test",
    description: `Paged product ${index + 1}`,
    image: null,
    offers: [],
    available_offer_count: 0,
  }));
  const shopping = { total: 26, total_catalogue: 26, limit: 24, offset: 0, has_more: true, offer_limit: 10, categories: [{ slug: "vegetables", name: "Vegetables", count: 26 }], products: paged };
  const env = await createHarness(t, { shopping });
  const { dom, waitFor } = env;
  await env.mount();
  await waitFor(() => dom.window.document.querySelectorAll(".shopping-card").length === 24, "first page of products");
  const button = [...dom.window.document.querySelectorAll("button")].find((entry) => /Load more products/.test(entry.textContent));
  assert.ok(button);
  assert.match(button.textContent, /2 remaining/);
  await click(dom, button);
  await waitFor(() => dom.window.document.querySelectorAll(".shopping-card").length === 26, "second page of products");
  const slugs = [...dom.window.document.querySelectorAll(".shopping-card")].map((card) => card.dataset.slug);
  assert.equal(new Set(slugs).size, 26, "loaded pages have no duplicates");
  assert.ok(env.requests.some((request) => request.pathname.endsWith("/catalogue/shopping-home") && /offset=24/.test(request.search) && /limit=24/.test(request.search)));
  assert.equal([...dom.window.document.querySelectorAll("button")].some((entry) => /Load more products/.test(entry.textContent)), false);
});

test("shopping home hides malformed offer prices and never renders NaN", async (t) => {
  const shopping = shoppingData();
  shopping.products[0].offers = [tomatoLow, { ...tomatoHigh, offer_id: 104, product_id: 104, price: null }];
  shopping.products[0].available_offer_count = 2;
  shopping.products[2].offers = [{ ...tomatoLow, offer_id: 105, product_id: 105, price: "not-a-number" }];
  shopping.products[2].available_offer_count = 1;
  const env = await createHarness(t, { shopping });
  const { dom, waitFor } = env;
  await env.mount();
  await waitFor(() => dom.window.document.querySelectorAll(".shopping-card").length === 3, "shopping cards");
  const document = dom.window.document;
  const tomato = document.querySelector('.shopping-card[data-slug="tomato"]');
  assert.equal(tomato.querySelectorAll(".shopping-offer").length, 1, "the malformed offer is hidden");
  assert.match(tomato.textContent, /\u20b940\.00/);
  assert.doesNotMatch(document.body.textContent, /NaN/);
  const safflower = document.querySelector('.shopping-card[data-slug="safflower"]');
  assert.match(safflower.className, /is-unavailable/);
  assert.equal(safflower.querySelectorAll(".shopping-offer").length, 0);
  assert.doesNotMatch(safflower.textContent, /\u20b9/);
});

test("shopping home grid has desktop, tablet and mobile layouts", () => {
  const css = readFileSync(fileURLToPath(new URL("../src/marketplace.css", import.meta.url)), "utf8");
  const root = postcss.parse(css);
  function columnsAt(selector, width) {
    let columns;
    root.walkRules((rule) => {
      if (!rule.selectors?.includes(selector)) return;
      let active = true;
      for (let parent = rule.parent; parent && parent.type !== "root"; parent = parent.parent) {
        if (parent.type !== "atrule" || parent.name !== "media") continue;
        const maxWidth = /max-width:\s*(\d+(?:\.\d+)?)px/.exec(parent.params);
        if (maxWidth && width > Number(maxWidth[1])) active = false;
      }
      if (active) rule.walkDecls("grid-template-columns", (declaration) => { columns = declaration.value; });
    });
    return columns;
  }
  assert.match(columnsAt(".shopping-grid", 1280), /repeat\(3,/, "desktop uses three product columns");
  assert.match(columnsAt(".shopping-grid", 768), /repeat\(2,/, "tablet uses two product columns");
  assert.equal(columnsAt(".shopping-grid", 390), "minmax(0, 1fr)", "mobile uses a single column");
  assert.match(css, /\.shopping-offer \.add-to-cart-button\s*\{[^}]*width:\s*100%/);
  assert.match(css, /\.shopping-card\.is-unavailable\s*\{[^}]*border-style:\s*dashed/);
});

test("shopping home shows unmatched eligible farmer listings separately with real details and a working Add to Cart", async (t) => {
  const unmatchedOffer = {
    offer_id: 201,
    product_id: 201,
    name: "Farm Fresh Cucumbers",
    price: 37,
    unit: "kg",
    quantity: 5,
    available: true,
    farmer_name: "Local Cucumber Farm",
    farmer_public_id: "local-cucumber-farm",
    farmer_location: "Test Village",
    category_name: "Vegetables",
    category_slug: "vegetables",
  };
  const env = await createHarness(t, { unmatched: { offers: [unmatchedOffer], total: 1 } });
  const { dom, waitFor } = env;
  await env.mount();
  await waitFor(() => dom.window.document.querySelectorAll(".shopping-card").length === 3 && dom.window.document.querySelectorAll(".unmatched-offer").length === 1, "catalogue cards and unmatched listing");
  const document = dom.window.document;
  const section = document.querySelector(".shopping-unmatched");
  assert.ok(section);
  assert.equal(section.querySelector("#more-from-local-farmers").textContent, "More from local farmers");
  assert.equal(document.querySelectorAll(".shopping-card .shopping-offer").length, 3, "unmatched listing is not guessed into catalogue cards");
  const row = section.querySelector('.unmatched-offer[data-product-id="201"]');
  assert.ok(row);
  assert.equal(row.querySelector("h3").textContent, "Farm Fresh Cucumbers");
  assert.match(row.textContent, /\u20b937\.00/);
  assert.match(row.textContent, /Only 5 kg left/);
  assert.match(row.textContent, /Local Cucumber Farm/);
  assert.equal(document.querySelector("[data-cart-count]").textContent, "0");
  await click(dom, row.querySelector(".add-to-cart-button"));
  await waitFor(() => document.querySelector("[data-cart-count]").textContent === "1", "unmatched listing added to cart");
  assert.ok(env.requests.some((request) => request.pathname.endsWith("/products/201")), "unmatched listing uses normal fresh product validation");
  assert.equal(readCartFrom(dom.window.localStorage, "cart:user:1").find((item) => item.productId === 201).name, "Farm Fresh Cucumbers");
  assert.ok(env.requests.some((request) => request.pathname.endsWith("/catalogue/shopping-home/unmatched")));
  for (const card of document.querySelectorAll(".shopping-card")) {
    const link = card.querySelector(".view-all-offers-link");
    assert.ok(link, "each catalogue shopping card has a View all offers action");
    assert.equal(link.getAttribute("href"), `/catalogue/${card.dataset.slug}/offers`);
    assert.match(link.textContent, /View all offers/);
  }
});

test("shopping home invalidates an in-flight Load more when category and search change and keeps pagination usable", async (t) => {
  const vegetables = Array.from({ length: 30 }, (_, index) => ({
    slug: `veg-${index + 1}`,
    name: `Tomato Product ${String(index + 1).padStart(2, "0")}`,
    category: "Vegetables",
    category_slug: "vegetables",
    subcategory: "Test",
    description: `Tomato vegetable product ${index + 1}`,
    image: null,
    offers: [],
    available_offer_count: 0,
  }));
  const fruits = Array.from({ length: 30 }, (_, index) => ({
    slug: `fruit-${index + 1}`,
    name: `Mango Product ${String(index + 1).padStart(2, "0")}`,
    category: "Fruits",
    category_slug: "fruits",
    subcategory: "Test",
    description: `Mango fruit product ${index + 1}`,
    image: null,
    offers: [],
    available_offer_count: 0,
  }));
  const shopping = {
    total: 60,
    total_catalogue: 60,
    limit: 24,
    offset: 0,
    has_more: true,
    offer_limit: 10,
    categories: [
      { slug: "vegetables", name: "Vegetables", count: 30 },
      { slug: "fruits", name: "Fruits", count: 30 },
    ],
    products: [...vegetables, ...fruits],
  };
  const env = await createHarness(t, { shopping });
  const { dom, waitFor } = env;
  await env.mount();
  const document = dom.window.document;
  await waitFor(() => document.querySelectorAll(".shopping-card").length === 24, "first page of products");

  const originalFetch = globalThis.fetch;
  let releaseStale;
  let staleStarted = false;
  globalThis.fetch = async (url, options = {}) => {
    const parsed = new URL(String(url), "http://localhost");
    if (parsed.pathname.endsWith("/catalogue/shopping-home")
      && parsed.searchParams.get("offset") === "24"
      && !parsed.searchParams.get("q")
      && !parsed.searchParams.get("category")) {
      staleStarted = true;
      await new Promise((resolve) => { releaseStale = resolve; });
      return json({ ...shopping, products: [{ ...vegetables[0], slug: "stale-product", name: "Stale Product" }], offset: 24, limit: 24, total: 60, has_more: true });
    }
    return originalFetch(url, options);
  };

  const loadMoreButton = [...document.querySelectorAll("button")].find((button) => /Load more products/.test(button.textContent));
  assert.ok(loadMoreButton);
  await click(dom, loadMoreButton);
  await waitFor(() => staleStarted, "stale Load more request starts");

  const vegetablesChip = [...document.querySelectorAll(".category-chip")].find((button) => button.textContent.includes("Vegetables"));
  assert.ok(vegetablesChip);
  await click(dom, vegetablesChip);
  await waitFor(() => env.requests.some((request) => request.pathname.endsWith("/catalogue/shopping-home") && /category=vegetables/.test(request.search) && /offset=0/.test(request.search)), "category change starts a new first page");
  await setInput(dom, document.querySelector("#market-search"), "Tomato");
  await waitFor(() => env.requests.some((request) => request.pathname.endsWith("/catalogue/shopping-home") && /q=Tomato/.test(request.search) && /category=vegetables/.test(request.search) && /offset=0/.test(request.search)), "search change starts another first page", 200);
  await waitFor(() => document.querySelectorAll(".shopping-card").length === 24 && document.querySelector(".shopping-results-heading").textContent.includes("of 30"), "filtered first page is ready");

  await act(async () => {
    releaseStale();
    await new Promise((resolve) => setTimeout(resolve, 25));
  });
  assert.equal(document.querySelector('.shopping-card[data-slug="stale-product"]'), null, "stale Load more response is discarded after filter changes");
  const usableButton = [...document.querySelectorAll("button")].find((button) => /Load more products/.test(button.textContent));
  assert.ok(usableButton, "Load more stays available for the new filter");
  assert.equal(usableButton.disabled, false, "Load more is not left permanently disabled");
  assert.match(usableButton.textContent, /6 remaining/);
  await click(dom, usableButton);
  await waitFor(() => document.querySelectorAll(".shopping-card").length === 30, "new filter loads its next page");
  const slugs = [...document.querySelectorAll(".shopping-card")].map((card) => card.dataset.slug);
  assert.equal(new Set(slugs).size, 30, "new pages preserve deduplication");
  assert.ok(slugs.every((slug) => slug.startsWith("veg-")));
});

test("shopping home does not load more unmatched listings when the cursor is missing", async (t) => {
  const unmatchedOffers = Array.from({ length: 13 }, (_, index) => ({
    offer_id: 300 + index,
    product_id: 300 + index,
    name: `Cursorless Unmatched ${index + 1}`,
    price: 10 + index,
    unit: "kg",
    quantity: 4,
    available: true,
    farmer_name: `Cursorless Farm ${index + 1}`,
    farmer_public_id: null,
    farmer_location: "Test Village",
    category_name: "Vegetables",
    category_slug: "vegetables",
  }));
  const env = await createHarness(t, { unmatched: { offers: unmatchedOffers, total: 13 } });
  const { dom, waitFor } = env;
  const originalFetch = globalThis.fetch;
  let unmatchedRequests = 0;
  globalThis.fetch = async (url, options = {}) => {
    const parsed = new URL(String(url), "http://localhost");
    if (parsed.pathname.endsWith("/catalogue/shopping-home/unmatched")) {
      unmatchedRequests += 1;
      return json({ offers: unmatchedOffers.slice(0, 12), total: 13, limit: 12, has_more: true, next_cursor: null });
    }
    return originalFetch(url, options);
  };
  try {
    await env.mount();
    await waitFor(() => dom.window.document.querySelectorAll(".unmatched-offer").length === 12, "first unmatched page");
    const button = [...dom.window.document.querySelectorAll("button")].find((entry) => /Load more farmer listings/.test(entry.textContent));
    assert.ok(button, "Load more is available");
    const before = unmatchedRequests;
    await click(dom, button);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(unmatchedRequests, before, "no unmatched request is made without a cursor");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("shopping home discards a stale unmatched Load more response after search changes", async (t) => {
  const vegetables = Array.from({ length: 14 }, (_, index) => ({
    offer_id: 400 + index,
    product_id: 400 + index,
    name: `Stale Veg Unmatched ${index + 1}`,
    price: 10 + index,
    unit: "kg",
    quantity: 4,
    available: true,
    farmer_name: `Stale Veg Farm ${index + 1}`,
    farmer_public_id: null,
    farmer_location: "Test Village",
    category_name: "Vegetables",
    category_slug: "vegetables",
  }));
  const fruits = Array.from({ length: 14 }, (_, index) => ({
    offer_id: 500 + index,
    product_id: 500 + index,
    name: `Stale Fruit Unmatched ${index + 1}`,
    price: 20 + index,
    unit: "kg",
    quantity: 4,
    available: true,
    farmer_name: `Stale Fruit Farm ${index + 1}`,
    farmer_public_id: null,
    farmer_location: "Test Village",
    category_name: "Fruits",
    category_slug: "fruits",
  }));
  const allUnmatched = [...vegetables, ...fruits];
  const shopping = shoppingData();
  const env = await createHarness(t, { shopping, unmatched: { offers: allUnmatched, total: allUnmatched.length } });
  const { dom, waitFor } = env;
  await env.mount();
  await waitFor(() => dom.window.document.querySelectorAll(".unmatched-offer").length === 12, "first unmatched page");

  const originalFetch = globalThis.fetch;
  let releaseStale;
  let staleStarted = false;
  globalThis.fetch = async (url, options = {}) => {
    const parsed = new URL(String(url), "http://localhost");
    if (parsed.pathname.endsWith("/catalogue/shopping-home/unmatched")
      && parsed.searchParams.get("cursor") === "opaque-unmatched-12"
      && !(parsed.searchParams.get("q") || "").trim()) {
      staleStarted = true;
      await new Promise((resolve) => { releaseStale = resolve; });
      return json({ offers: [vegetables[0]], total: allUnmatched.length, limit: 12, has_more: true, next_cursor: "opaque-unmatched-13" });
    }
    return originalFetch(url, options);
  };

  try {
    const loadMoreButton = [...dom.window.document.querySelectorAll("button")].find((entry) => /Load more farmer listings/.test(entry.textContent));
    assert.ok(loadMoreButton, "Load more is available");
    await click(dom, loadMoreButton);
    await waitFor(() => staleStarted, "stale unmatched request starts");

    const searchInput = dom.window.document.querySelector("#market-search");
    await setInput(dom, searchInput, "Fruit");
    await waitFor(() => dom.window.document.querySelectorAll(".unmatched-offer").length === 12
      && /Stale Fruit Unmatched 1/.test(dom.window.document.querySelector(".shopping-unmatched")?.textContent || ""), "filtered unmatched first page");

    await act(async () => {
      releaseStale();
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    const names = [...dom.window.document.querySelectorAll(".unmatched-offer h3")].map((node) => node.textContent);
    assert.ok(names.every((name) => name.startsWith("Stale Fruit Unmatched")), "stale previous-filter response is discarded");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("shopping home deduplicates repeated unmatched listing IDs across pages", async (t) => {
  const baseOffers = Array.from({ length: 13 }, (_, index) => ({
    offer_id: 600 + index,
    product_id: 600 + index,
    name: `Dedup Unmatched ${index + 1}`,
    price: 10 + index,
    unit: "kg",
    quantity: 4,
    available: true,
    farmer_name: `Dedup Farm ${index + 1}`,
    farmer_public_id: null,
    farmer_location: "Test Village",
    category_name: "Vegetables",
    category_slug: "vegetables",
  }));
  const extraNew = {
    offer_id: 700,
    product_id: 700,
    name: "Dedup Unmatched Extra",
    price: 99,
    unit: "kg",
    quantity: 4,
    available: true,
    farmer_name: "Dedup Extra Farm",
    farmer_public_id: null,
    farmer_location: "Test Village",
    category_name: "Vegetables",
    category_slug: "vegetables",
  };
  const allOffers = [...baseOffers, { ...baseOffers[0], name: "Duplicate Unmatched" }, extraNew];
  const env = await createHarness(t, { unmatched: { offers: allOffers, total: allOffers.length } });
  const { dom, waitFor } = env;
  await env.mount();
  await waitFor(() => dom.window.document.querySelectorAll(".unmatched-offer").length === 12, "first unmatched page");
  const loadMoreButton = [...dom.window.document.querySelectorAll("button")].find((entry) => /Load more farmer listings/.test(entry.textContent));
  assert.ok(loadMoreButton, "Load more is available");
  await click(dom, loadMoreButton);
  await waitFor(() => dom.window.document.querySelectorAll(".unmatched-offer").length === 14, "deduplicated second page");
  const ids = [...dom.window.document.querySelectorAll(".unmatched-offer")].map((node) => node.getAttribute("data-product-id"));
  assert.equal(new Set(ids).size, ids.length, "appended page has no duplicate listing IDs");
});
