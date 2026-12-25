import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { createServer } from "vite";
import { JSDOM } from "jsdom";
import { getFarmerProducts, getFarmerProfile } from "../src/api.js";
import {
  emptyListingMessage, farmSizeLabel, farmerProfilePath, farmingTypeLabel, isPurchasable, isValidFarmerPublicId,
  listingQuery, locationLabel, productDetailHref, productStatusLabel, profileViewState,
  yearsExperienceLabel,
} from "../src/farmerProfileModel.js";

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FARMER_ID = "3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b";
const MISSING_ID = "9a8b7c6d-5e4f-4a3b-9c8d-7e6f5a4b3c2d";

function source(name) {
  return readFileSync(path.join(frontendRoot, "src", name), "utf8");
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

test("M18 API helpers target the public farmer endpoints without a token", async () => {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), options });
    return jsonResponse({});
  };
  try {
    await getFarmerProfile(FARMER_ID);
    await getFarmerProducts(FARMER_ID, { limit: 12, offset: 24, sort: "price_asc", availability: "all", blank: "" });
    await getFarmerProfile("a b/c");
    await getFarmerProducts("x y", {});
    assert.match(calls[0].url, new RegExp(`/marketplace/farmers/${FARMER_ID}$`));
    assert.match(calls[1].url, /\/marketplace\/farmers\/[^/]+\/products\?limit=12&offset=24&sort=price_asc&availability=all$/);
    assert.match(calls[2].url, /\/marketplace\/farmers\/a%20b%2Fc$/);
    assert.match(calls[3].url, /\/marketplace\/farmers\/x%20y\/products$/);
    assert.ok(calls.every(call => call.options.headers.get("Authorization") === null), "public requests must not send a bearer token");
    assert.ok(calls.every(call => call.options.credentials === "include"));
  } finally {
    globalThis.fetch = original;
  }
});

test("M18 API helpers reject network failures instead of inventing a profile", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => { throw new TypeError("Failed to fetch"); };
  try {
    await assert.rejects(getFarmerProfile(FARMER_ID), /Failed to fetch/);
    await assert.rejects(getFarmerProducts(FARMER_ID, {}), /Failed to fetch/);
  } finally {
    globalThis.fetch = original;
  }
});

test("public farm identifiers must be lowercase v4 UUIDs", () => {
  assert.equal(isValidFarmerPublicId(FARMER_ID), true);
  assert.equal(isValidFarmerPublicId(FARMER_ID.toUpperCase()), false);
  assert.equal(isValidFarmerPublicId("1"), false);
  assert.equal(isValidFarmerPublicId("123"), false);
  assert.equal(isValidFarmerPublicId("00000000-0000-1000-8000-000000000000"), false, "v1 identifiers are rejected");
  assert.equal(isValidFarmerPublicId(null), false);
  assert.equal(isValidFarmerPublicId(42), false);
  assert.equal(isValidFarmerPublicId(`${FARMER_ID} `), false);
  assert.equal(farmerProfilePath(FARMER_ID), `/farmers/${FARMER_ID}`);
  assert.equal(farmerProfilePath("123"), null);
  assert.equal(farmerProfilePath(undefined), null);
});

test("profile states and labels never invent data", () => {
  assert.equal(profileViewState({ loading: true }), "loading");
  assert.equal(profileViewState({ loading: false, notFound: true }), "not-found");
  assert.equal(profileViewState({ loading: false, error: "x" }), "error");
  assert.equal(profileViewState({ loading: false, farmer: null }), "not-found");
  assert.equal(profileViewState({ loading: false, farmer: { farm_name: "A" } }), "ready");
  assert.deepEqual(listingQuery({ page: 2, pageSize: 12, sort: "price_desc", availability: "all" }), { limit: 12, offset: 24, sort: "price_desc", availability: "all" });
  assert.deepEqual(listingQuery({ page: -4, sort: "bogus", availability: "bogus" }), { limit: 12, offset: 0, sort: "name", availability: "available" });
  assert.equal(farmSizeLabel({ farm_size: 2.5, farm_size_unit: "acre" }), "2.5 acres");
  assert.equal(farmSizeLabel({ farm_size: 1, farm_size_unit: "hectare" }), "1 hectare");
  assert.equal(farmingTypeLabel({ farming_type: "family_owned_farm" }), "Family-owned farm");
  assert.equal(farmingTypeLabel({ farming_type: "custom value" }), "custom value");
  assert.equal(farmingTypeLabel({}), "Not published");
  assert.equal(farmSizeLabel({ farm_size: 0 }), "");
  assert.equal(farmSizeLabel({ farm_size: null }), "");
  assert.equal(yearsExperienceLabel({ years_experience: 1 }), "1 year");
  assert.equal(yearsExperienceLabel({ years_experience: 12 }), "12 years");
  assert.equal(yearsExperienceLabel({ years_experience: null }), "");
  assert.equal(locationLabel({ city: "Mysuru", district: "Mysuru", state: "Karnataka" }), "Mysuru, Mysuru, Karnataka");
  assert.equal(locationLabel({}), "Location not published");
  assert.match(emptyListingMessage("available"), /no products available/i);
  assert.match(emptyListingMessage("all"), /no approved listings/i);
});

test("only a purchasable server listing can open a detail page or enter a cart", () => {
  assert.equal(isPurchasable({ available: true, quantity: 3 }), true);
  assert.equal(isPurchasable({ available: true, quantity: 0 }), false);
  assert.equal(isPurchasable({ available: false, quantity: 9 }), false);
  assert.equal(productDetailHref({ id: 7, available: true, quantity: 2 }), "/products/7");
  assert.equal(productDetailHref({ id: 7, available: false, quantity: 2 }), null);
  assert.equal(productStatusLabel({ available: true, quantity: 2 }), "In stock");
  assert.equal(productStatusLabel({ available: false, quantity: 0 }), "Sold out");
});

const farmer = {
  public_id: FARMER_ID,
  farm_name: "Green Valley Farm",
  description: "Leafy greens grown without synthetic pesticides.",
  city: "Mysuru", district: "Mysuru", state: "Karnataka", pincode: "570001",
  location: "Mysuru, Mysuru, Karnataka", location_basis: "pincode",
  farming_type: "Organic mixed farm",
  primary_crops: "Spinach, tomato",
  additional_crop_info: "Seasonal rotation with legumes.",
  farm_size: 2.5, farm_size_unit: "acres", years_experience: 12,
  farming_practices: "Mulching and drip irrigation.",
  product_count: 1, listed_product_count: 2,
  products: [], distance: null, distance_available: false,
};
const availableProduct = { id: 1, name: "Vine Tomatoes", price: 40, unit: "kg", quantity: 12, available: true, availability: "available", category: "Vegetables", image: "tomatoes.svg", description: "Firm and sweet.", farmer_name: "Green Valley Farm", farmer_public_id: FARMER_ID };
const soldOutProduct = { id: 2, name: "Old Potatoes", price: 30, unit: "kg", quantity: 0, available: false, availability: "unavailable", category: "Vegetables", image: null, description: "" };

test("the farmer profile renders public fields, filters, pagination and cart rules", async t => {
  const dom = new JSDOM("<!doctype html><html><body><div id=\"root\"></div></body></html>", { url: "http://localhost/" });
  const previous = {
    window: globalThis.window, document: globalThis.document, fetch: globalThis.fetch,
    BroadcastChannel: globalThis.BroadcastChannel, IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.BroadcastChannel = undefined;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  const requests = [];
  globalThis.fetch = async url => {
    const value = String(url);
    requests.push(value);
    if (value.includes(`/marketplace/farmers/${MISSING_ID}`)) return jsonResponse({ error: "Farmer not found" }, 404);
    if (value.includes(`/marketplace/farmers/${FARMER_ID}/products`)) {
      const all = value.includes("availability=all");
      return jsonResponse({ farmer: { public_id: FARMER_ID, farm_name: farmer.farm_name }, products: all ? [availableProduct, soldOutProduct] : [availableProduct], total: 13 });
    }
    if (value.includes(`/marketplace/farmers/${FARMER_ID}`)) return jsonResponse({ farmer });
    if (value.includes("/products/1")) return jsonResponse({ product: { ...availableProduct, approved: true } });
    if (value.includes("/products/2")) return jsonResponse({ error: "Product not found" }, 404);
    throw new Error(`unexpected request: ${value}`);
  };

  const vite = await createServer({ root: frontendRoot, server: { middlewareMode: true }, appType: "custom", logLevel: "silent" });
  t.after(async () => {
    await vite.close();
    dom.window.close();
    for (const [key, value] of Object.entries(previous)) globalThis[key] = value;
  });

  const { default: FarmerProfile } = await vite.ssrLoadModule("/src/FarmerProfile.jsx");
  const { MemoryRouter, Routes, Route } = await import("react-router-dom");
  let root = null;
  let container = null;
  let cart = [];
  const setCart = updater => { cart = typeof updater === "function" ? updater(cart) : updater; };
  const flush = async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); };
  const waitFor = async (check, message) => {
    for (let attempt = 0; attempt < 60; attempt += 1) { if (check()) return; await flush(); }
    throw new Error(message);
  };
  const body = () => dom.window.document.body.textContent;
  const authUser = { id: 1, role: "customer" };
  async function mountAt(entry, user = authUser) {
    if (root) {
      await act(async () => { root.unmount(); });
      container.remove();
    }
    container = dom.window.document.createElement("div");
    dom.window.document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root.render(React.createElement(MemoryRouter, { initialEntries: [entry] },
        React.createElement(Routes, null, React.createElement(Route, { path: "/farmers/:publicId", element: React.createElement(FarmerProfile, { cart, setCart, user }) }))));
    });
  }

  await mountAt(`/farmers/${FARMER_ID}`);
  await waitFor(() => body().includes("Green Valley Farm"), "profile did not render");

  assert.match(body(), /Leafy greens grown without synthetic pesticides/);
  assert.match(body(), /Mysuru, Mysuru, Karnataka/);
  assert.match(body(), /Organic mixed farm/);
  assert.match(body(), /Spinach, tomato/);
  assert.match(body(), /Seasonal rotation with legumes/);
  assert.match(body(), /2\.5 acres/);
  assert.match(body(), /12 years/);
  assert.match(body(), /Mulching and drip irrigation/);
  assert.match(body(), /1 available listing · 2 approved listings total/);
  // Private account and address data must never appear.
  assert.doesNotMatch(body(), /@/, "no email address may be rendered");
  assert.doesNotMatch(body(), /contact_phone|contact_email|farm_address|full_name|latitude|longitude/i);
  assert.doesNotMatch(body(), /570001/, "the PIN code is not part of the public profile UI");

  assert.match(body(), /Vine Tomatoes/);
  const cards = () => [...dom.window.document.querySelectorAll(".product-card")];
  assert.equal(cards().length, 1);
  assert.ok(cards()[0].textContent.includes("Add to cart"));
  assert.ok(cards()[0].querySelector('a[href="/products/1"]'), "an available listing keeps its detail link");

  const add = [...cards()[0].querySelectorAll("button")].find(button => button.textContent.includes("Add to cart"));
  await act(async () => { add.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
  await waitFor(() => cart.length === 1, "adding a fresh listing did not reach the cart");
  assert.equal(cart[0].productId, 1);
  assert.equal(cart[0].qty, 1);
  assert.match(body(), /Vine Tomatoes was added to your cart/);

  const availability = [...dom.window.document.querySelectorAll(".storefront-toolbar select")][1];
  await act(async () => {
    availability.value = "all";
    availability.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  });
  await waitFor(() => body().includes("Old Potatoes"), "the all-listings filter did not render the sold-out product");
  assert.ok(requests.some(url => url.includes("availability=all")), "the availability filter must reach the API");

  const soldOutCard = cards().find(card => card.textContent.includes("Old Potatoes"));
  assert.match(soldOutCard.textContent, /Sold out/);
  assert.equal([...soldOutCard.querySelectorAll("button")].length, 0, "a sold-out listing cannot be added to the cart");
  assert.equal(soldOutCard.querySelector('a[href="/products/2"]'), null, "a sold-out listing has no public detail link");
  assert.match(soldOutCard.textContent, /cannot be added to the cart/);

  const next = [...dom.window.document.querySelectorAll(".farmer-pagination button")].find(button => button.textContent === "Next");
  await act(async () => { next.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
  await waitFor(() => requests.some(url => url.includes("offset=12")), "pagination did not advance");

  // A signed-out visitor can read the same profile and listings, but cannot add to cart.
  await mountAt(`/farmers/${FARMER_ID}`, null);
  await waitFor(() => body().includes("Green Valley Farm"), "a guest could not read the profile");
  assert.match(body(), /Vine Tomatoes/, "a guest can read the public listings");
  assert.equal([...dom.window.document.querySelectorAll("button")].some(button => button.textContent.includes("Add to cart")), false, "a guest must not get an add-to-cart button");
  const signIn = [...dom.window.document.querySelectorAll("a")].find(link => link.textContent === "Sign in to add to cart");
  assert.ok(signIn, "a guest is offered a sign-in action instead");
  assert.equal(signIn.getAttribute("href"), "/login");
  assert.equal(cart.length, 1, "a guest cannot change the cart");

  // A malformed identifier never becomes a request and shows the not-found screen.
  const before = requests.length;
  await mountAt("/farmers/123");
  await waitFor(() => body().includes("Farmer not found"), "an invalid identifier must show the not-found screen");
  assert.equal(requests.length, before, "an invalid identifier must not call the API");

  // A well-formed but hidden farm answers 404 and gets the same screen.
  await mountAt(`/farmers/${MISSING_ID}`);
  await waitFor(() => body().includes("Farmer not found"), "a hidden farm must show the not-found screen");
  await act(async () => { root.unmount(); });
  container.remove();
});

test("profile errors offer a retry and the empty catalogue is explained", () => {
  const profile = source("FarmerProfile.jsx");
  assert.match(profile, /Unable to load this farm/, "a profile error message is shown");
  assert.match(profile, /onClick=\{retryProfile\}/);
  assert.match(profile, /onClick=\{retryListings\}/);
  assert.match(profile, /setListingsReload\(current => current \+ 1\)/);
  assert.match(profile, /\[publicId, validId, page, sort, availability, listingsReload\]/, "the retry counter must re-run the listings effect");
  assert.match(profile, /profileVersion/, "a stale profile response is ignored");
  assert.match(profile, /emptyListingMessage\(availability\)/);
  assert.match(profile, /profileViewState\(profile\)/);
  assert.match(profile, /aria-busy/, "the loading state is announced");
  assert.match(profile, /role="alert"/);
});

test("a failed listings request is retried and recovers", async t => {
  const dom = new JSDOM("<!doctype html><html><body><div id=\"root\"></div></body></html>", { url: "http://localhost/" });
  const previous = {
    window: globalThis.window, document: globalThis.document, fetch: globalThis.fetch,
    BroadcastChannel: globalThis.BroadcastChannel, IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.BroadcastChannel = undefined;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  let productsCalls = 0;
  globalThis.fetch = async url => {
    const value = String(url);
    if (value.includes(`/marketplace/farmers/${FARMER_ID}/products`)) {
      productsCalls += 1;
      if (productsCalls === 1) return jsonResponse({ error: "Unable to load farmer products" }, 500);
      return jsonResponse({ products: [availableProduct], total: 1 });
    }
    if (value.includes(`/marketplace/farmers/${FARMER_ID}`)) return jsonResponse({ farmer });
    throw new Error(`unexpected request: ${value}`);
  };

  const vite = await createServer({ root: frontendRoot, server: { middlewareMode: true }, appType: "custom", logLevel: "silent" });
  t.after(async () => {
    await vite.close();
    dom.window.close();
    for (const [key, value] of Object.entries(previous)) globalThis[key] = value;
  });

  const { default: FarmerProfile } = await vite.ssrLoadModule("/src/FarmerProfile.jsx");
  const { MemoryRouter, Routes, Route } = await import("react-router-dom");
  const container = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(container);
  const root = createRoot(container);
  const flush = async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); };
  const waitFor = async (check, message) => {
    for (let attempt = 0; attempt < 60; attempt += 1) { if (check()) return; await flush(); }
    throw new Error(message);
  };
  const body = () => dom.window.document.body.textContent;

  await act(async () => {
    root.render(React.createElement(MemoryRouter, { initialEntries: [`/farmers/${FARMER_ID}`] },
      React.createElement(Routes, null, React.createElement(Route, { path: "/farmers/:publicId", element: React.createElement(FarmerProfile, { cart: [], setCart() {}, user: { id: 1, role: "customer" } }) }))));
  });
  await waitFor(() => body().includes("Unable to load farmer products"), "the listings error did not render");
  assert.equal(productsCalls, 1);
  const retry = [...dom.window.document.querySelectorAll("button")].find(button => button.textContent === "Retry");
  assert.ok(retry, "the listings error must offer a Retry control");
  await act(async () => { retry.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
  await waitFor(() => body().includes("Vine Tomatoes"), "the retried listings did not render");
  assert.equal(productsCalls, 2, "Retry must send a new products request");
  assert.doesNotMatch(body(), /Unable to load farmer products/, "the error must disappear after a successful retry");
  await act(async () => { root.unmount(); });
  container.remove();
});

test("a failed profile request is retried without reloading the listings", async t => {
  const dom = new JSDOM("<!doctype html><html><body><div id=\"root\"></div></body></html>", { url: "http://localhost/" });
  const previous = {
    window: globalThis.window, document: globalThis.document, fetch: globalThis.fetch,
    BroadcastChannel: globalThis.BroadcastChannel, IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.BroadcastChannel = undefined;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  let profileCalls = 0;
  let listingsCalls = 0;
  let failProfile = false;
  globalThis.fetch = async url => {
    const value = String(url);
    if (value.includes(`/marketplace/farmers/${FARMER_ID}/products`)) {
      listingsCalls += 1;
      return jsonResponse({ products: [availableProduct], total: 1 });
    }
    if (value.includes(`/marketplace/farmers/${FARMER_ID}`)) {
      profileCalls += 1;
      if (failProfile) return jsonResponse({ error: "Unable to load farmer profile" }, 500);
      return jsonResponse({ farmer });
    }
    throw new Error(`unexpected request: ${value}`);
  };

  const vite = await createServer({ root: frontendRoot, server: { middlewareMode: true }, appType: "custom", logLevel: "silent" });
  t.after(async () => {
    await vite.close();
    dom.window.close();
    for (const [key, value] of Object.entries(previous)) globalThis[key] = value;
  });

  const { default: FarmerProfile } = await vite.ssrLoadModule("/src/FarmerProfile.jsx");
  const { MemoryRouter, Routes, Route } = await import("react-router-dom");
  let root = null;
  let container = null;
  const flush = async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); };
  const waitFor = async (check, message) => {
    for (let attempt = 0; attempt < 60; attempt += 1) { if (check()) return; await flush(); }
    throw new Error(message);
  };
  const body = () => dom.window.document.body.textContent;
  async function mount() {
    if (root) { await act(async () => { root.unmount(); }); container.remove(); }
    container = dom.window.document.createElement("div");
    dom.window.document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root.render(React.createElement(MemoryRouter, { initialEntries: [`/farmers/${FARMER_ID}`] },
        React.createElement(Routes, null, React.createElement(Route, { path: "/farmers/:publicId", element: React.createElement(FarmerProfile, { cart: [], setCart() {}, user: { id: 1, role: "customer" } }) }))));
    });
  }

  // First load: the profile and its listings both succeed.
  await mount();
  await waitFor(() => body().includes("Green Valley Farm") && body().includes("Vine Tomatoes"), "the profile and listings did not load");
  assert.equal(profileCalls, 1);
  assert.equal(listingsCalls, 1);

  // Force the profile endpoint to fail and load the page again. The listings still load, but
  // the profile error replaces the page until the user retries.
  failProfile = true;
  await mount();
  await waitFor(() => body().includes("Unable to load farmer profile"), "the profile error did not render");
  await waitFor(() => listingsCalls === 2, "the listings request did not run with the failed profile");
  assert.equal(profileCalls, 2);
  const listingsBeforeRetry = listingsCalls;

  const retry = [...dom.window.document.querySelectorAll("button")].find(button => button.textContent === "Retry");
  assert.ok(retry, "the profile error must offer a Retry control");
  failProfile = false;
  await act(async () => { retry.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
  await waitFor(() => body().includes("Green Valley Farm"), "the retried profile did not render");

  assert.equal(profileCalls, 3, "Retry must send a new profile request");
  assert.equal(listingsCalls, listingsBeforeRetry, "Retry must not reload the listings");
  assert.doesNotMatch(body(), /Unable to load farmer profile/, "the error must disappear after a successful retry");
  assert.match(body(), /Vine Tomatoes/, "the listings stay visible after the profile retry");
  await act(async () => { root.unmount(); });
  container.remove();
});

test("farm names link from discovery and comparison only through a public identifier", () => {
  const nearby = source("NearbyFarmers.jsx");
  assert.match(nearby, /import \{ farmerProfilePath \} from "\.\/farmerProfileModel"/);
  assert.match(nearby, /farmerProfilePath\(farmer\.public_id\)/);
  assert.match(nearby, /profileHref \? <Link className="farmer-name-link"/);
  assert.match(nearby, /discovery-privacy/, "the privacy explanation is preserved");

  const compare = source("ComparePrices.jsx");
  assert.match(compare, /farmerProfilePath\(offer\.farmer_public_id\)/);
  assert.doesNotMatch(compare, /offer\.owner_user_id|offer\.user_id/, "internal identifiers are never linked");
  // M19 renamed the local values but kept the same guarantees: the availability filter reaches
  // the API, a sold-out offer has no working action, and only an available cheapest offer is marked.
  assert.match(compare, /comparisonQuery\(\{ \.\.\.next, page: pageIndex \}\)/, "every filter reaches the API through the shared query builder");
  assert.match(compare, /update\("availability", event\.target\.value, \{ immediate: true \}\)/, "the availability filter applies at once");
  assert.match(compare, /offer-row-unavailable/);
  assert.match(compare, /Sold out/);
  assert.match(compare, /No public listing page/);
  assert.match(compare, /disabled=\{!purchasable \|\| addingId === offer\.product_id\}/);
  assert.match(compare, /offer\.is_cheapest && purchasable/);
  assert.match(compare, /cheapest_price == null/);
  assert.match(compare, /offer-actions/);

  const app = source("App.jsx");
  assert.match(app, /path="\/farmers\/:publicId" element=\{<Shell cart=\{cart\} setCart=\{setCart\} unverified=\{unverified\}><FarmerProfile cart=\{cart\} setCart=\{setCart\} user=\{user\} \/><\/Shell>\}/, "the profile route must be outside ProtectedRoute");
  assert.doesNotMatch(app, /page\(<FarmerProfile/, "the profile must not use the authenticated page wrapper");
  assert.match(app, /path="\/cart" element=\{page\(<Cart/, "the cart stays protected");
  assert.match(app, /path="\/checkout" element=\{page\(<Checkout/, "checkout stays protected");
});

test("M18 styles reuse theme tokens and reduced-motion support", () => {
  const css = source("index.css");
  assert.match(css, /\.profile-hero \{[^}]*var\(--surface\)/);
  assert.match(css, /\.profile-facts[^}]*var\(--surface-soft\)/);
  assert.match(css, /\.sold-out-pill[^}]*var\(--color-warning-soft\)/);
  assert.match(css, /\.offer-row-unavailable td \{[^}]*var\(--surface-muted\)/);
  assert.match(css, /\.profile-skeleton span \{ animation: none; \}/);
  assert.match(css, /\.product-card\.is-unavailable \.product-image \{ filter: grayscale\(1\)/, "the sold-out selector must match the rendered card");
  assert.doesNotMatch(css, /\.farmer-product-card\.is-unavailable/);
});
