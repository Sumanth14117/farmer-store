import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { JSDOM } from "jsdom";

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const {
  buildMarketplaceSearch,
  canonicalMarketplaceSearch,
  marketplaceRequestParams,
  parseMarketplaceSearch
} = await import("../src/marketplaceDiscovery.js");

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function product(id, name = `Product ${id}`) {
  return { id, name, description: "Fresh produce", price: 20 + id, unit: "kg", quantity: 5, available: true, category: "Vegetables", farmer_name: "Green Farm", primary_image: null, attributes: {} };
}

const categories = [
  { id: 1, name: "Vegetables", depth: 0, parent_id: null, product_count: 3, effective_attribute_schema: [] },
  { id: 2, name: "Fruits", depth: 0, parent_id: null, product_count: 1, effective_attribute_schema: [] }
];

async function createDom(t) {
  const dom = new JSDOM("<!doctype html><html><body><div id=\"root\"></div></body></html>", { url: "http://localhost/" });
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    fetch: globalThis.fetch,
    Event: globalThis.Event,
    InputEvent: globalThis.InputEvent,
    KeyboardEvent: globalThis.KeyboardEvent,
    MouseEvent: globalThis.MouseEvent,
    BroadcastChannel: globalThis.BroadcastChannel,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.Event = dom.window.Event;
  globalThis.InputEvent = dom.window.InputEvent;
  globalThis.KeyboardEvent = dom.window.KeyboardEvent;
  globalThis.MouseEvent = dom.window.MouseEvent;
  globalThis.BroadcastChannel = undefined;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  dom.window.matchMedia = () => ({ matches: false, media: "", addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} });
  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const act = React.act;
  const vite = await createServer({
    root: frontendRoot,
    configFile: false,
    esbuild: { jsx: "automatic" },
    cacheDir: path.join(os.tmpdir(), `farmer-phase518c-vite-${Math.random().toString(36).slice(2)}`),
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
  const flush = async (times = 3) => {
    for (let index = 0; index < times; index += 1) {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    }
  };
  const wait = async (ms) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });
  const waitFor = async (check, message, attempts = 80) => {
    for (let index = 0; index < attempts; index += 1) {
      if (check()) return;
      await flush(1);
    }
    throw new Error(message);
  };
  return { dom, vite, React, act, createRoot, flush, wait, waitFor, setRoot(value) { root = value; } };
}

async function setInput(dom, act, input, value) {
  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value").set;
  await act(async () => {
    setter.call(input, value);
    input._valueTracker?.setValue("__stale__");
    input.dispatchEvent(new dom.window.InputEvent("input", { bubbles: true, data: value, inputType: "insertText" }));
    input.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  });
}

async function setSelect(dom, act, select, value) {
  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, "value").set;
  await act(async () => {
    setter.call(select, value);
    select.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  });
}

async function mountStore(t, initialEntry, handler, { authUser = null } = {}) {
  const env = await createDom(t);
  const { dom, vite, React, act, createRoot, setRoot } = env;
  const requests = [];
  globalThis.fetch = async (url, options = {}) => {
    requests.push({ url: String(url), options });
    return handler(String(url), options);
  };
  const [{ default: FarmerStore }, { WishlistProvider }, { AuthContext }] = await Promise.all([
    vite.ssrLoadModule("/src/FarmerStore.jsx"),
    vite.ssrLoadModule("/src/WishlistContext.jsx"),
    vite.ssrLoadModule("/src/authContext.js")
  ]);
  const { MemoryRouter, useLocation, useNavigate } = await import("react-router-dom");
  const probe = { location: null, navigate: null };
  function Probe() {
    probe.location = useLocation();
    probe.navigate = useNavigate();
    return null;
  }
  const container = dom.window.document.getElementById("root");
  const root = createRoot(container);
  setRoot(root);
  const auth = { user: authUser, loading: false, login() {}, logout() {}, setUser() {} };
  await act(async () => {
    root.render(React.createElement(AuthContext.Provider, { value: auth },
      React.createElement(WishlistProvider, null,
        React.createElement(MemoryRouter, { initialEntries: [initialEntry] },
          React.createElement(FarmerStore, { cart: [], setCart() {} }),
          React.createElement(Probe)
        )
      )
    ));
  });
  return { ...env, requests, probe, container, root };
}

function storeResponses(url, products, extra = {}) {
  if (url.includes("/products/categories")) return json({ categories });
  if (url.includes("/products?")) return json({ products, total: products.length, limit: 12, offset: 0, totalPages: products.length ? 1 : 0, hasMore: false, ...extra });
  if (url.includes("/marketplace/featured")) return json({ products: [] });
  if (url.includes("/marketplace/trending")) return json({ products: [], basis: "" });
  if (url.includes("/customer-experience/wishlist")) return json({ products: [], unavailable_count: 0, unavailable_product_ids: [] });
  return json({});
}

test("marketplace discovery URL helpers initialize, validate, canonicalize and omit defaults", () => {
  const valid = parseMarketplaceSearch("?q=Tomatoes&category=2&minPrice=10&maxPrice=50&availability=available&farmer=Green%20Farm&sort=price_asc&attr_grade=A&page=3");
  assert.equal(valid.filters.q, "Tomatoes");
  assert.equal(valid.filters.category, "2");
  assert.equal(valid.filters.minPrice, "10");
  assert.equal(valid.filters.maxPrice, "50");
  assert.equal(valid.filters.availability, "available");
  assert.equal(valid.filters.sort, "price_asc");
  assert.equal(valid.filters.farmer, "Green Farm");
  assert.equal(valid.filters.attributes.grade, "A");
  assert.equal(valid.page, 3);
  assert.equal(valid.notice, "");
  assert.equal(valid.needsReplace, false);

  const defaults = parseMarketplaceSearch("?q=&category=&minPrice=&maxPrice=&availability=&sort=newest&page=1");
  assert.equal(defaults.search, "");
  assert.equal(defaults.page, 1);
  assert.equal(defaults.filters.sort, "newest");
  assert.equal(defaults.filters.category, "");
  assert.equal(defaults.needsReplace, true, "empty and default parameters are removed");

  const invalid = parseMarketplaceSearch("?category=abc&minPrice=50&maxPrice=10&availability=out&sort=bogus&page=-2&attr_size=large&utm_source=x");
  assert.equal(invalid.filters.category, "");
  assert.equal(invalid.filters.minPrice, "");
  assert.equal(invalid.filters.maxPrice, "");
  assert.equal(invalid.filters.availability, "");
  assert.equal(invalid.filters.sort, "newest");
  assert.deepEqual(invalid.filters.attributes, {});
  assert.equal(invalid.page, 1);
  assert.match(invalid.notice, /invalid or unsupported/);
  assert.match(invalid.notice, /price range/);
  assert.match(invalid.notice, /Attribute filters/);
  assert.match(invalid.notice, /page was invalid/);
  assert.equal(invalid.search, "");

  const noCategoryAttributes = parseMarketplaceSearch("?attr_size=large");
  assert.deepEqual(noCategoryAttributes.filters.attributes, {});
  assert.match(noCategoryAttributes.notice, /need a category/);

  const draft = buildMarketplaceSearch({
    q: "  Fresh   Greens ", category: "1", minPrice: "05.50", maxPrice: "20", availability: "available",
    sort: "name", farmer: " Green   Farm ", attributes: { size: ["Large", "Small"] }
  }, 2);
  assert.equal(draft.filters.q, "Fresh Greens");
  assert.equal(draft.filters.minPrice, "5.5");
  assert.equal(draft.filters.farmer, "Green Farm");
  assert.equal(draft.page, 2);
  assert.equal(draft.search, "?q=Fresh+Greens&category=1&minPrice=5.5&maxPrice=20&availability=available&farmer=Green+Farm&sort=name&attr_size=Large%2CSmall&page=2");
  assert.equal(canonicalMarketplaceSearch(draft.filters, 2).toString(), draft.signature);

  const params = marketplaceRequestParams(draft.filters, 2);
  assert.deepEqual(params, {
    q: "Fresh Greens", category: "1", minPrice: "5.5", maxPrice: "20", availability: "available",
    farmer: "Green Farm", sort: "name", attr_size: "Large,Small", limit: 12, offset: 12
  });
});

test("marketplace initializes from URL, uses server filters, pagination metadata and browser history", async (t) => {
  const requests = [];
  const handler = async (url) => {
    requests.push(url);
    if (url.includes("/products/categories")) return json({ categories });
    if (url.includes("/products?")) {
      const query = new URL(url, "http://localhost").searchParams;
      const offset = Number(query.get("offset") || 0);
      const total = 30;
      return json({
        products: [product(offset + 1, `Server Product ${offset + 1}`), product(offset + 2, `Server Product ${offset + 2}`)],
        total, limit: 12, offset, totalPages: 3, hasMore: offset + 2 < total,
        filters: { q: query.get("q"), category: query.get("category") }, sort: query.get("sort")
      });
    }
    return storeResponses(url, []);
  };
  const { dom, act, requests: rawRequests, probe, container, waitFor, root } = await mountStore(t, "/store?q=Tomatoes&category=1&minPrice=10&maxPrice=50&availability=available&sort=price_asc&page=2", handler);
  const initial = rawRequests.find(request => request.url.includes("/products?"));
  assert.ok(initial, "initial URL state triggered a product request");
  for (const fragment of ["q=Tomatoes", "category=1", "minPrice=10", "maxPrice=50", "availability=available", "sort=price_asc", "limit=12", "offset=12"]) {
    assert.ok(initial.url.includes(fragment), `initial request includes ${fragment}`);
  }
  await waitFor(() => container.textContent.includes("Server Product 13"), "page 2 results did not render");
  assert.match(container.textContent, /Showing 13–14 of 30 available products/);
  assert.match(container.querySelector(".farmer-pagination").textContent, /Page 2 of 3 · 30 products/);
  const paginationElement = () => container.querySelector(".farmer-pagination");
  const pageButtons = () => [...paginationElement().querySelectorAll(".pagination-page")];
  const navButton = label => [...paginationElement().querySelectorAll("button")].find(button => button.textContent.trim() === label);
  assert.deepEqual(pageButtons().map(button => button.textContent.trim()), ["1", "2", "3"], "numbered pagination renders every page for three pages");
  assert.equal(pageButtons().find(button => button.getAttribute("aria-current") === "page").textContent.trim(), "2");
  assert.equal(navButton("Previous").disabled, false);
  assert.equal(navButton("Next").disabled, false);

  await act(async () => { navButton("Next").dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
  await waitFor(() => probe.location.search.includes("page=3"), "next page updated the URL");
  await waitFor(() => container.textContent.includes("Server Product 25"), "page 3 results did not render");
  assert.match(paginationElement().textContent, /Page 3 of 3 · 30 products/);
  assert.equal(pageButtons().find(button => button.getAttribute("aria-current") === "page").textContent.trim(), "3");
  assert.equal(navButton("Next").disabled, true, "next is disabled on the last page");

  const categorySelect = container.querySelector(".market-toolbar select");
  await setSelect(dom, act, categorySelect, "2");
  await waitFor(() => probe.location.search.includes("category=2") && !probe.location.search.includes("page="), "category change reset pagination in the URL");
  assert.ok(probe.location.search.includes("q=Tomatoes"));
  assert.ok(probe.location.search.includes("sort=price_asc"));
  const categoryRequest = rawRequests.filter(request => request.url.includes("/products?")).at(-1).url;
  const categoryParams = new URL(categoryRequest, "http://localhost").searchParams;
  assert.equal(categoryParams.get("category"), "2");
  assert.equal(categoryParams.get("offset"), "0");

  const selects = container.querySelectorAll(".market-toolbar select");
  await setSelect(dom, act, selects[1], "name");
  await waitFor(() => probe.location.search.includes("sort=name"), "sort change updated the URL");
  await waitFor(() => rawRequests.some(request => request.url.includes("/products?") && request.url.includes("sort=name")), "sort reached the API");
  assert.match(rawRequests.filter(request => request.url.includes("/products?")).at(-1).url, /sort=name/);

  const beforeBack = probe.location.search;
  await act(async () => { probe.navigate(-1); });
  await waitFor(() => probe.location.search !== beforeBack && probe.location.search.includes("sort=price_asc"), "browser back restored the previous URL state");
  await waitFor(() => rawRequests.some(request => request.url.includes("/products?") && request.url.includes("category=2") && request.url.includes("sort=price_asc")), "back trigger reached the API");
  await act(async () => { probe.navigate(1); });
  await waitFor(() => probe.location.search.includes("sort=name"), "browser forward restored the newer URL state");

  await act(async () => { root.unmount(); });
});

test("marketplace ignores stale responses and avoids duplicate requests for equivalent URLs", async (t) => {
  const pending = {};
  const handler = (url) => {
    if (url.includes("/products/categories")) return json({ categories });
    if (url.includes("/products?")) {
      const query = new URL(url, "http://localhost").searchParams;
      const q = query.get("q");
      if (!q) return json({ products: [product(1, "Initial Product")], total: 1, limit: 12, offset: 0, totalPages: 1, hasMore: false });
      return new Promise(resolve => { pending[q] = resolve; });
    }
    return storeResponses(url, []);
  };
  const { dom, act, requests, container, waitFor, flush, root } = await mountStore(t, "/store", handler);
  await waitFor(() => container.textContent.includes("Initial Product"), "initial products did not render");
  const input = container.querySelector("#market-search");
  const form = container.querySelector(".market-toolbar");
  await setInput(dom, act, input, "slow");
  await act(async () => { form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })); });
  await waitFor(() => typeof pending.slow === "function", "first search was not requested");
  await setInput(dom, act, input, "fast");
  await act(async () => { form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })); });
  await waitFor(() => typeof pending.fast === "function", "second search was not requested");

  await act(async () => { pending.fast(json({ products: [product(2, "Fast Product")], total: 1, limit: 12, offset: 0, totalPages: 1, hasMore: false })); });
  await waitFor(() => container.textContent.includes("Fast Product"), "newer response did not render");
  await act(async () => { pending.slow(json({ products: [product(3, "Slow Product")], total: 1, limit: 12, offset: 0, totalPages: 1, hasMore: false })); });
  await flush(6);
  assert.ok(container.textContent.includes("Fast Product"));
  assert.ok(!container.textContent.includes("Slow Product"), "older response must not overwrite newer results");

  const before = requests.filter(request => request.url.includes("/products?") && request.url.includes("q=fast")).length;
  await act(async () => { form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })); });
  await flush(4);
  const after = requests.filter(request => request.url.includes("/products?") && request.url.includes("q=fast")).length;
  assert.equal(after, before, "submitting an equivalent URL state must not duplicate the request");
  await act(async () => { root.unmount(); });
});

test("marketplace search autocomplete chooses suggestions, closes on Escape and submits on Enter", async (t) => {
  const handler = (url) => {
    if (url.includes("/marketplace/suggestions")) return json({
      products: [{ id: 1, name: "Tomatoes" }], categories: [{ id: 1, name: "Vegetables" }], farmers: []
    });
    if (url.includes("/products/categories")) return json({ categories });
    if (url.includes("/products?")) return json({ products: [product(1, "Tomatoes")], total: 1, limit: 12, offset: 0, totalPages: 1, hasMore: false });
    return storeResponses(url, []);
  };
  const { dom, act, requests, probe, container, wait, waitFor, flush, root } = await mountStore(t, "/store", handler);
  await waitFor(() => container.textContent.includes("Tomatoes"), "initial products did not render");
  const input = container.querySelector("#market-search");
  await setInput(dom, act, input, "tomato");
  await wait(320);
  await waitFor(() => container.querySelector("#market-search-options"), "suggestions did not render");
  assert.match(container.querySelector(".search-suggestions").textContent, /Tomatoes/);

  await act(async () => { input.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  await flush(2);
  assert.equal(container.querySelector(".search-suggestions"), null, "Escape closes suggestions");

  await act(async () => { input.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })); });
  await act(async () => { input.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  await waitFor(() => probe.location.search === "?q=Tomatoes", "choosing a suggestion applied its query to the URL");
  await waitFor(() => requests.some(request => request.url.includes("/products?") && request.url.includes("q=Tomatoes")), "chosen suggestion reached server search");

  await flush(3);
  await setInput(dom, act, input, "beans");
  await act(async () => { input.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  await waitFor(() => probe.location.search === "?q=beans", "Enter submitted the typed search query");
  await waitFor(() => requests.some(request => request.url.includes("/products?") && request.url.includes("q=beans")), "typed search reached the API");
  await act(async () => { root.unmount(); });
});

test("marketplace sanitizes invalid URLs, clamps out-of-range pages and recovers from API errors", async (t) => {
  const firstHandler = (url) => {
    if (url.includes("/products/categories")) return json({ categories });
    if (url.includes("/products?")) {
      return json({ products: [product(7, "Valid Product")], total: 1, limit: 12, offset: 0, totalPages: 1, hasMore: false });
    }
    return storeResponses(url, []);
  };
  const invalidMount = await mountStore(t, "/store?category=abc&sort=bogus&page=zero", firstHandler);
  await invalidMount.waitFor(() => invalidMount.container.textContent.includes("Valid Product"), "sanitized URL results did not render");
  await invalidMount.waitFor(() => invalidMount.probe.location.search === "", "invalid URL was replaced with the canonical URL");
  const invalidRequest = invalidMount.requests.find(request => request.url.includes("/products?"));
  assert.ok(invalidRequest, "the sanitized URL triggered a product request");
  assert.ok(!invalidRequest.url.includes("category=abc"));
  assert.ok(!invalidRequest.url.includes("sort=bogus"));
  assert.ok(!invalidRequest.url.includes("page=zero"));
  assert.match(invalidMount.container.querySelector(".marketplace-notice").textContent, /invalid or unsupported/);
  await invalidMount.act(async () => { invalidMount.root.unmount(); });

  const clampedRequests = [];
  const clampHandler = (url) => {
    if (url.includes("/products/categories")) return json({ categories });
    if (url.includes("/products?")) {
      clampedRequests.push(url);
      const offset = Number(new URL(url, "http://localhost").searchParams.get("offset") || 0);
      return json({ products: [product(offset + 1, `Clamped ${offset + 1}`)], total: 25, limit: 12, offset, totalPages: 3, hasMore: offset + 1 < 25 });
    }
    return storeResponses(url, []);
  };
  const clamped = await mountStore(t, "/store?page=8", clampHandler);
  await clamped.waitFor(() => clamped.container.textContent.includes("Clamped 25"), "clamped page results did not render");
  await clamped.waitFor(() => clamped.probe.location.search === "?page=3", "out-of-range page was clamped to the last available page");
  assert.ok(clampedRequests[0].includes("offset=84"));
  assert.ok(clampedRequests.at(-1).includes("offset=24"));
  assert.match(clamped.container.querySelector(".marketplace-notice").textContent, /no longer available/i);
  await clamped.act(async () => { clamped.root.unmount(); });

  let attempts = 0;
  const errorHandler = (url) => {
    if (url.includes("/products/categories")) return json({ categories });
    if (url.includes("/products?")) {
      attempts += 1;
      if (attempts === 1) return json({ error: "Server exploded" }, 500);
      return json({ products: [], total: 0, limit: 12, offset: 0, totalPages: 0, hasMore: false });
    }
    return storeResponses(url, []);
  };
  const failed = await mountStore(t, "/store?q=Broken", errorHandler);
  await failed.waitFor(() => failed.container.querySelector(".state-error"), "API error state did not render");
  assert.match(failed.container.querySelector(".state-error").textContent, /Server exploded/);
  const retry = [...failed.container.querySelectorAll(".state-error button")].find(button => button.textContent.trim() === "Retry");
  assert.ok(retry);
  await failed.act(async () => { retry.dispatchEvent(new failed.dom.window.MouseEvent("click", { bubbles: true })); });
  await failed.waitFor(() => failed.container.textContent.includes("No products match these filters"), "retry did not show the empty result state");
  assert.equal(attempts, 2);
  assert.match(failed.container.textContent, /No matching products/);
  await failed.act(async () => { failed.root.unmount(); });
});

test("product detail integrates server related products with loading, error, retry, one and zero states", async (t) => {
  const { dom, vite, React, act, createRoot, flush, waitFor, setRoot } = await createDom(t);
  const detailProduct = product(1, "Main Tomatoes");
  let relatedMode = "error";
  const calls = [];
  globalThis.fetch = async (url) => {
    const value = String(url);
    calls.push(value);
    if (value.includes("/marketplace/products/1/offers")) return json({
      offers: [{ product_id: 1, farmer_name: "Green Farm", price: 21, unit: "kg", quantity: 5, available: true }],
      comparison: { name: "Main Tomatoes", unit: "kg", farmer_count: 1 }, offers_truncated: false
    });
    if (value.includes("/products/1/related")) {
      if (relatedMode === "error") return json({ error: "Related unavailable" }, 503);
      if (relatedMode === "zero") return json({ products: [], limit: 4 });
      if (relatedMode === "one") return json({ products: [product(2, "Related Two")], limit: 4 });
      return json({ products: [product(2, "Related Two"), product(3, "Related Three")], limit: 4 });
    }
    if (value.includes("/products/1")) return json({ product: detailProduct });
    return json({});
  };
  const [{ default: ProductDetail }, { AuthContext }, { WishlistContext }] = await Promise.all([
    vite.ssrLoadModule("/src/ProductDetail.jsx"),
    vite.ssrLoadModule("/src/authContext.js"),
    vite.ssrLoadModule("/src/wishlistContextValue.js")
  ]);
  const { MemoryRouter, Routes, Route } = await import("react-router-dom");
  const renderDetail = async () => {
    const container = dom.window.document.getElementById("root");
    const root = createRoot(container);
    setRoot(root);
    await act(async () => {
      root.render(React.createElement(AuthContext.Provider, { value: { user: null } },
        React.createElement(WishlistContext.Provider, { value: { savedIds: new Set(), pending: new Set(), toggle() {} } },
          React.createElement(MemoryRouter, { initialEntries: ["/products/1"] },
            React.createElement(Routes, null,
              React.createElement(Route, { path: "/products/:id", element: React.createElement(ProductDetail, { cart: [], setCart() {} }) })
            )
          )
        )
      ));
    });
    return { container, root };
  };

  const first = await renderDetail();
  await waitFor(() => first.container.querySelector(".pdp-related-state .state-error"), "related error state did not render");
  assert.match(first.container.querySelector(".pdp-related-state").textContent, /Related unavailable/);
  assert.ok(calls.some(url => url.includes("/products/1/related?limit=4")));
  relatedMode = "one";
  const retry = [...first.container.querySelectorAll(".pdp-related-state button")].find(button => button.textContent.trim() === "Retry");
  assert.ok(retry, "related error state offers Retry");
  await act(async () => { retry.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
  await waitFor(() => first.container.querySelector(".pdp-related .product-card"), "single related product did not render after retry");
  assert.equal(first.container.querySelectorAll(".pdp-related .product-card").length, 1);
  assert.match(first.container.querySelector(".pdp-related").textContent, /Related Two/);
  assert.ok(!first.container.querySelector(".pdp-related").textContent.includes("Main Tomatoes"));
  await act(async () => { first.root.unmount(); });
  await flush(2);

  relatedMode = "zero";
  const second = await renderDetail();
  await waitFor(() => second.container.querySelector(".pdp-related-empty"), "zero-related state did not render");
  assert.match(second.container.querySelector(".pdp-related-empty").textContent, /No related products are available/);
  assert.equal(second.container.querySelectorAll(".pdp-related .product-card").length, 0);
  await act(async () => { second.root.unmount(); });
});

test("farmer product management uses server filters, keeps the full-account summary and updates filtered pagination", async (t) => {
  const { dom, vite, React, act, createRoot, wait, waitFor, setRoot } = await createDom(t);
  const requests = [];
  const summary = { total: 30, approved: 20, pending: 5, rejected: 2, unavailable: 3 };
  globalThis.fetch = async (url) => {
    const value = String(url);
    requests.push(value);
    if (value.includes("/products/categories")) return json({ categories });
    if (value.includes("/products/mine")) {
      const query = new URL(value, "http://localhost").searchParams;
      const offset = Number(query.get("offset") || 0);
      return json({
        products: [product(offset + 1, `Mine ${offset + 1}`)],
        total: 26, limit: 25, offset, hasMore: offset + 1 < 26, totalPages: 2, summary
      });
    }
    return json({});
  };
  const [{ default: FarmerProducts }, api] = await Promise.all([
    vite.ssrLoadModule("/src/FarmerProducts.jsx"),
    vite.ssrLoadModule("/src/api.js")
  ]);
  api.setAccessToken("phase518c-farmer-token", { broadcast: false });
  const { MemoryRouter } = await import("react-router-dom");
  const container = dom.window.document.getElementById("root");
  const root = createRoot(container);
  setRoot(root);
  await act(async () => {
    root.render(React.createElement(MemoryRouter, { initialEntries: ["/farmer/products"] }, React.createElement(FarmerProducts)));
  });
  await waitFor(() => container.textContent.includes("Mine 1"), "farmer products did not render");
  const summaryText = container.querySelector(".farmer-summary").textContent;
  assert.match(summaryText, /Total30/);
  assert.match(container.textContent, /26 of 30 products shown/);
  assert.match(container.querySelector(".farmer-pagination").textContent, /Page 1 of 2 · 26 filtered products/);

  const paginationButtons = [...container.querySelectorAll(".farmer-pagination button")];
  await act(async () => { paginationButtons[1].dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
  await waitFor(() => requests.some(url => url.includes("/products/mine") && url.includes("offset=25")), "next farmer page reached the API");
  await waitFor(() => container.querySelector(".farmer-pagination").textContent.includes("Page 2 of 2"), "farmer pagination reflected the filtered total");
  assert.equal([...container.querySelectorAll(".farmer-pagination button")][1].disabled, true);

  const selects = container.querySelectorAll(".farmer-product-toolbar select");
  await setSelect(dom, act, selects[0], "1");
  await setSelect(dom, act, selects[1], "approved");
  await setSelect(dom, act, selects[2], "available");
  const searchInput = container.querySelector(".farmer-product-toolbar input[type=search]");
  await setInput(dom, act, searchInput, "Tomato");
  await wait(320);
  await waitFor(() => requests.some(url => url.includes("/products/mine") && url.includes("q=Tomato")), "farmer search filter did not reach the API");
  await waitFor(() => !container.textContent.includes("Loading your products"), "farmer filter loading did not finish");
  const filtered = new URL(requests.filter(url => url.includes("/products/mine")).at(-1), "http://localhost").searchParams;
  assert.equal(filtered.get("q"), "Tomato");
  assert.equal(filtered.get("category"), "1");
  assert.equal(filtered.get("status"), "approved");
  assert.equal(filtered.get("availability"), "available");
  assert.equal(filtered.get("offset"), "0");
  assert.match(container.querySelector(".farmer-summary").textContent, /Total30/, "full-account summary is preserved under filters");
  assert.match(container.querySelector(".farmer-pagination").textContent, /26 filtered products/);
  await act(async () => { root.unmount(); });
});
