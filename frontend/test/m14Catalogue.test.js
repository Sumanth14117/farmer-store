import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { JSDOM } from "jsdom";

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const catalogueProduct = {
  catalogue_id: "m14:tomato",
  slug: "tomato",
  name: "Tomato",
  category: "Vegetables",
  category_slug: "vegetables",
  subcategory: "Fruiting Vegetables",
  subcategory_slug: "fruiting-vegetables",
  description: "Tomato is a widely grown fruiting vegetable consumed fresh and used in cooked dishes, sauces and preserves. Market types differ in shape, size, skin colour and firmness.",
  varieties: ["Desi round types", "Hybrid slicing types"],
  quality_grading: "Grade on firmness, smooth unbroken skin, uniform colour, size and freedom from cracks, bruises and decay.",
  storage_handling: "Harvest at the breaker to ripe stage for transport. Keep in ventilated crates away from direct sun and cool ripe fruit.",
  uses: "Used in salads, curries, chutneys, soups, sauces and paste. Firm slicing types suit fresh sale.",
  keywords: ["tomato", "tamatar", "vegetable", "salad"],
  unit: "kg",
  attributes: { botanical_name: "Solanum lycopersicum", plant_part: "fruit", primary_use: "culinary" },
  image: {
    url: "/api/catalogue-images/tomato.webp",
    creator: "Example Photographer",
    license_name: "CC BY-SA 4.0",
    license_url: "https://creativecommons.org/licenses/by-sa/4.0/",
    source_url: "https://commons.wikimedia.org/wiki/File:Tomatoes.jpg",
    attribution_text: "Example Photographer — Tomatoes (CC BY-SA 4.0)",
  },
  offers: [],
};

async function createDom(t) {
  const dom = new JSDOM("<!doctype html><html><body><div id=\"root\"></div></body></html>", { url: "http://localhost/" });
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    fetch: globalThis.fetch,
    Event: globalThis.Event,
    AbortController: globalThis.AbortController,
    BroadcastChannel: globalThis.BroadcastChannel,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.Event = dom.window.Event;
  globalThis.BroadcastChannel = undefined;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const act = React.act;
  const vite = await createServer({
    root: frontendRoot,
    configFile: false,
    esbuild: { jsx: "automatic" },
    cacheDir: path.join(os.tmpdir(), `farmer-m14-catalogue-vite-${Math.random().toString(36).slice(2)}`),
    server: { middlewareMode: true },
    appType: "custom",
    logLevel: "silent",
  });
  let root;
  t.after(async () => {
    try { if (root) act(() => root.unmount()); } catch { /* window may be torn down */ }
    await vite.close();
    dom.window.close();
    for (const [key, value] of Object.entries(previous)) globalThis[key] = value;
  });
  const flush = async (times = 4) => {
    for (let index = 0; index < times; index += 1) {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    }
  };
  return { dom, vite, React, act, createRoot, flush, setRoot(value) { root = value; } };
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

test("catalogue image URLs resolve only valid verified asset paths", async () => {
  const vite = await createServer({
    root: frontendRoot,
    configFile: false,
    cacheDir: path.join(os.tmpdir(), `farmer-m14-url-vite-${Math.random().toString(36).slice(2)}`),
    server: { middlewareMode: true },
    appType: "custom",
    logLevel: "silent",
  });
  try {
    const { catalogueImageUrl } = await vite.ssrLoadModule("/src/imageUrlModel.js");
    assert.equal(catalogueImageUrl("/api/catalogue-images/tomato.webp", "/api", "http://localhost"), "http://localhost/api/catalogue-images/tomato.webp");
    assert.equal(catalogueImageUrl("/api/catalogue-images/../secret.webp", "/api", "http://localhost"), "/images/fallback.svg");
    assert.equal(catalogueImageUrl("https://example.com/tomato.webp", "/api", "http://localhost"), "/images/fallback.svg");
    assert.equal(catalogueImageUrl("/api/catalogue-images/tomato.jpg", "/api", "http://localhost"), "/images/fallback.svg");
  } finally {
    await vite.close();
  }
});

test("catalogue detail renders product characteristics and never invents an offer", async (t) => {
  const { dom, vite, React, act, createRoot, flush, setRoot } = await createDom(t);
  globalThis.fetch = async (url) => {
    const value = String(url);
    if (value.endsWith("/api/catalogue/tomato")) return json({ catalogue_product: catalogueProduct, offer_policy: "Seller, price and stock details appear only for eligible farmer offers linked to this catalogue product." });
    return json({ error: "not found" }, 404);
  };
  const [{ default: CatalogueDetail }] = await Promise.all([vite.ssrLoadModule("/src/CatalogueDetail.jsx")]);
  const { MemoryRouter, Routes, Route } = await import("react-router-dom");
  const container = dom.window.document.getElementById("root");
  const root = createRoot(container);
  setRoot(root);
  await act(async () => {
    root.render(React.createElement(MemoryRouter, { initialEntries: ["/catalogue/tomato"] },
      React.createElement(Routes, null, React.createElement(Route, { path: "/catalogue/:slug", element: React.createElement(CatalogueDetail) }))));
  });
  for (let attempt = 0; attempt < 60 && !container.querySelector("article.catalogue-detail"); attempt += 1) await flush(1);
  const article = container.querySelector("article.catalogue-detail");
  assert.ok(article, "detail article renders");
  assert.equal(article.querySelector("h1").textContent, "Tomato");
  assert.match(article.textContent, /No farmers are currently selling this product\. Check back soon\./);
  assert.match(article.textContent, /Common varieties/);
  assert.match(article.textContent, /Quality and grading/);
  assert.match(article.textContent, /Storage and handling/);
  assert.match(article.textContent, /Common uses/);
  assert.match(article.textContent, /Fruiting Vegetables/);
  assert.equal(article.querySelectorAll("button").length, 0, "catalogue guide has no purchase controls");
  assert.equal(article.querySelector(".product-price"), null);
  const image = article.querySelector(".catalogue-detail-media img");
  assert.ok(image);
  assert.ok(image.getAttribute("src").endsWith("/api/catalogue-images/tomato.webp"));
  assert.equal(image.getAttribute("alt"), "Tomato");
  const links = [...article.querySelectorAll(".image-attribution a")].map((link) => link.getAttribute("href"));
  assert.ok(links.includes("https://creativecommons.org/licenses/by-sa/4.0/"));
  assert.ok(links.includes("https://commons.wikimedia.org/wiki/File:Tomatoes.jpg"));
});

test("catalogue detail renders linked eligible offer details only in the offers section", async (t) => {
  const { dom, vite, React, act, createRoot, flush, setRoot } = await createDom(t);
  const offeredProduct = {
    ...catalogueProduct,
    offers: [{
      offer_id: 77,
      product_id: 77,
      name: "Tomato",
      price: 40,
      unit: "kg",
      quantity: 5,
      available: true,
      farmer_name: "Example Farm",
      farmer_public_id: "11111111-1111-4111-8111-111111111111",
      farmer_location: "Test Village, Test District",
    }],
  };
  globalThis.fetch = async () => json({ catalogue_product: offeredProduct, offer_policy: "Seller, price and stock details appear only for eligible farmer offers linked to this catalogue product." });
  const [{ default: CatalogueDetail }] = await Promise.all([vite.ssrLoadModule("/src/CatalogueDetail.jsx")]);
  const { MemoryRouter, Routes, Route } = await import("react-router-dom");
  const container = dom.window.document.getElementById("root");
  const root = createRoot(container);
  setRoot(root);
  await act(async () => {
    root.render(React.createElement(MemoryRouter, { initialEntries: ["/catalogue/tomato"] },
      React.createElement(Routes, null, React.createElement(Route, { path: "/catalogue/:slug", element: React.createElement(CatalogueDetail) }))));
  });
  for (let attempt = 0; attempt < 60 && !container.querySelector("article.catalogue-detail"); attempt += 1) await flush(1);
  const article = container.querySelector("article.catalogue-detail");
  assert.ok(article);
  assert.doesNotMatch(article.textContent, /No farmers are currently selling this product/);
  const offers = article.querySelector(".catalogue-offers");
  assert.match(offers.textContent, /Example Farm/);
  assert.match(offers.textContent, /₹40\.00/);
  assert.match(offers.textContent, /In stock: 5 kg/);
  assert.equal(offers.querySelector('a[href="/products/77"]')?.textContent, "View farmer offer");
  assert.equal(article.querySelectorAll("button").length, 0, "even linked offers do not add purchase controls here");
});

test("catalogue detail reports a missing verified photograph without presenting an image", async (t) => {
  const { dom, vite, React, act, createRoot, flush, setRoot } = await createDom(t);
  const missingImageProduct = { ...catalogueProduct, slug: "safflower", name: "Safflower", image: null };
  globalThis.fetch = async () => json({ catalogue_product: missingImageProduct, offer_policy: "Catalogue information alone is not an offer." });
  const [{ default: CatalogueDetail }] = await Promise.all([vite.ssrLoadModule("/src/CatalogueDetail.jsx")]);
  const { MemoryRouter, Routes, Route } = await import("react-router-dom");
  const container = dom.window.document.getElementById("root");
  const root = createRoot(container);
  setRoot(root);
  await act(async () => {
    root.render(React.createElement(MemoryRouter, { initialEntries: ["/catalogue/safflower"] },
      React.createElement(Routes, null, React.createElement(Route, { path: "/catalogue/:slug", element: React.createElement(CatalogueDetail) }))));
  });
  for (let attempt = 0; attempt < 60 && !container.querySelector("article.catalogue-detail"); attempt += 1) await flush(1);
  const article = container.querySelector("article.catalogue-detail");
  assert.ok(article);
  assert.equal(article.querySelector(".catalogue-detail-media img"), null, "missing image is not rendered as present");
  assert.match(article.textContent, /No verified photograph is available for this product yet\./);
  assert.match(article.textContent, /No farmers are currently selling this product\. Check back soon\./);
});

test("catalogue page requests search and category filters and renders guide cards without prices", async (t) => {
  const { dom, vite, React, act, createRoot, flush, setRoot } = await createDom(t);
  const requests = [];
  globalThis.fetch = async (url) => {
    const value = String(url);
    requests.push(value);
    if (value.includes("/api/catalogue/categories")) {
      return json({ total_products: 120, categories: [{ name: "Vegetables", slug: "vegetables", count: 26, subcategories: [] }, { name: "Oilseeds", slug: "oilseeds", count: 10, subcategories: [] }] });
    }
    if (value.includes("/api/catalogue?")) {
      return json({ products: [catalogueProduct], total: 1, limit: 24, offset: 0, query: "tomato", category: "vegetables" });
    }
    return json({}, 404);
  };
  const [{ default: Catalogue }] = await Promise.all([vite.ssrLoadModule("/src/Catalogue.jsx")]);
  const { MemoryRouter, Routes, Route } = await import("react-router-dom");
  const container = dom.window.document.getElementById("root");
  const root = createRoot(container);
  setRoot(root);
  await act(async () => {
    root.render(React.createElement(MemoryRouter, { initialEntries: ["/catalogue?q=tomato&category=vegetables"] },
      React.createElement(Routes, null, React.createElement(Route, { path: "/catalogue", element: React.createElement(Catalogue) }))));
  });
  for (let attempt = 0; attempt < 60 && !container.querySelector(".catalogue-card"); attempt += 1) await flush(1);
  const card = container.querySelector(".catalogue-card");
  assert.ok(card, "catalogue card renders");
  assert.equal(card.querySelector("h2").textContent, "Tomato");
  assert.match(card.textContent, /Vegetables · Fruiting Vegetables/);
  assert.doesNotMatch(card.textContent, /₹|Add to cart|In stock/);
  assert.equal(card.querySelector(".product-title-link")?.textContent, "Tomato");
  assert.ok(card.querySelector(".catalogue-card-image").getAttribute("src").endsWith("/api/catalogue-images/tomato.webp"));
  const input = container.querySelector("#catalogue-search");
  assert.equal(input.value, "tomato");
  const listRequest = requests.find((url) => /\/api\/catalogue\?/.test(url) && !url.includes("categories"));
  assert.ok(listRequest, "catalogue list was requested");
  const params = new URL(listRequest, "http://localhost").searchParams;
  assert.equal(params.get("q"), "tomato");
  assert.equal(params.get("category"), "vegetables");
  assert.equal(params.get("limit"), "24");
  assert.equal(params.get("offset"), "0");
  assert.equal([...container.querySelectorAll("button")].filter((button) => button.textContent.includes("Add to cart")).length, 0);
});
