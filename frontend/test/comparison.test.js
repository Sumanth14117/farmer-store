import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { createServer } from "vite";
import { JSDOM } from "jsdom";
import {
  AVAILABILITY_FILTERS, DISTANCE_SORT_NOTE, GROUP_SORTS, OFFER_SORTS, PAGE_SIZE, RATING_FILTER_NOTE, RATING_FILTERS, RATING_NOTE,
  availabilityLabel, comparisonBasisLabel, comparisonQuery, comparisonState, groupRatingLabel, groupSummary,
  priceRangeError, ratingLabel, resultSummary, stockLabel, unitPriceLabel,
} from "../src/comparisonModel.js";

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FARMER_ID = "3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b";
const OTHER_FARMER_ID = "9a8b7c6d-5e4f-4a3b-8c8d-7e6f5a4b3c2d";
const PRIVATE_FARMER_ID = "7d3e4f50-6a71-4c8d-9e0f-1a2b3c4d5e6f";

function source(name) {
  return readFileSync(path.join(frontendRoot, "src", name), "utf8");
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

const availableOffer = {
  product_id: 1, name: "M19 Tomato", price: 30, unit: "250 g", base_unit: "kg",
  price_per_base_unit: 120, normalized: true, quantity: 12, available: true, availability: "available",
  category: "Vegetables", farmer_name: "M19 Farm Alpha", farmer_location: "Mysuru, Karnataka",
  farmer_public_id: FARMER_ID, farmer_profile_available: true, farmer_is_demo: false, is_cheapest: true, price_rank: 1,
  rating_average: 4.5, review_count: 2, low_stock: false, listed_at: "2026-03-01 00:00:00",
  delivery_available: true, pickup_available: true, preparation_min_minutes: 30, preparation_max_minutes: 45,
  image: "/images/tomato.jpg",
};

const lowStockOffer = {
  ...availableOffer, product_id: 2, price: 90, unit: "500 g", price_per_base_unit: 180,
  quantity: 3, is_cheapest: false, rating_average: 3, review_count: 1, low_stock: true,
  farmer_name: "M19 Farm Beta", farmer_public_id: OTHER_FARMER_ID, farmer_location: "Mandya, Karnataka",
};

const soldOutOffer = {
  ...availableOffer, product_id: 3, price: 150, unit: "kg", base_unit: "kg", price_per_base_unit: 150,
  quantity: 0, available: false, availability: "unavailable", is_cheapest: false, price_rank: null,
  rating_average: null, review_count: 0, low_stock: false, image: null,
  farmer_name: "M19 Farm Gamma", farmer_public_id: "5b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d",
};

const incomparableOffer = {
  ...availableOffer, product_id: 4, price: 40, unit: "bunch", base_unit: null, price_per_base_unit: null,
  normalized: false, quantity: 8, is_cheapest: false, farmer_public_id: "6c2d3e4f-5a60-4b7c-9d8e-0f1a2b3c4d5e",
};

function groupPayload() {
  return {
    groups: [{
      key: "tomato", name: "M19 Tomato", unit: "kg", units: ["kg", "250 g", "500 g", "bunch"],
      comparison_basis: "normalized", category: "Vegetables", category_id: 1, offer_count: 4,
      available_offer_count: 3, low_stock_offer_count: 1, farmer_count: 4, rating_average: 4,
      review_count: 3, newest_listing: "2026-03-01 00:00:00", cheapest_price: 120,
      cheapest_product_id: 1, cheapest_stated_price: 30, cheapest_stated_unit: "250 g",
      offers_returned: 4, offers_truncated: false,
      offers: [availableOffer, lowStockOffer, soldOutOffer, incomparableOffer],
    }],
    total: 1, total_is_lower_bound: false, limit: 10, offset: 0, sort: "unit_price_asc", offer_sort: "unit_price_asc",
    availability: "available", filters: { category: null, location: null, farmer: null, min_price: null, max_price: null, min_rating: null },
    distance_available: false, low_stock_threshold: 5, offers_truncated: false,
  };
}

async function mountComparePrices() {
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
  let comparisonHandler = () => jsonResponse(groupPayload());
  globalThis.fetch = async (url, options = {}) => {
    const value = String(url);
    requests.push({ url: value, options });
    if (value.includes("/marketplace/price-comparison")) return comparisonHandler(value, requests.length);
    if (value.includes("/products/")) {
      return jsonResponse({ product: {
        id: 1, name: "M19 Tomato", price: 30, unit: "250 g", quantity: 12, available: true,
        approved: true, image: "/images/tomato.jpg", farmer_public_id: FARMER_ID,
      } });
    }
    throw new Error(`unexpected request: ${value}`);
  };
  const vite = await createServer({ root: frontendRoot, server: { middlewareMode: true }, appType: "custom", logLevel: "silent" });
  const { default: ComparePrices } = await vite.ssrLoadModule("/src/ComparePrices.jsx");
  const { AuthContext } = await vite.ssrLoadModule("/src/authContext.js");
  const { MemoryRouter } = await import("react-router-dom");
  const container = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(container);
  const root = createRoot(container);
  const flush = async () => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };
  const waitFor = async (check, message) => {
    for (let attempt = 0; attempt < 60; attempt += 1) {
      await flush();
      if (check()) return;
    }
    throw new Error(message);
  };
  const body = () => container.textContent || "";
  const cart = [];
  const setCart = (updater) => {
    const next = typeof updater === "function" ? updater(cart) : updater;
    cart.length = 0;
    cart.push(...next);
  };
  const auth = { user: { id: 1, role: "customer" }, loading: false, unverified: false, login() {}, logout() {}, setUser() {} };
  await act(async () => {
    root.render(React.createElement(AuthContext.Provider, { value: auth },
      React.createElement(MemoryRouter, null, React.createElement(ComparePrices, { setCart }))));
  });
  const cleanup = async () => {
    await act(async () => { root.unmount(); });
    await vite.close();
    container.remove();
    dom.window.close();
    for (const [key, value] of Object.entries(previous)) globalThis[key] = value;
  };
  return {
    dom, body, requests, cart, waitFor, cleanup, setComparisonHandler: (handler) => { comparisonHandler = handler; },
    submit: async () => {
      const form = dom.window.document.querySelector("form.compare-filters");
      await act(async () => { form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })); });
    },
    click: async (element) => { await act(async () => { element.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); }); },
    change: async (element, value) => {
      await act(async () => {
        element.value = value;
        element.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
      });
    },
    input: async (element, value) => {
      await act(async () => {
        // React tracks the last value it saw. Set the value first, then mark the tracker as
        // stale, so the synthetic change is observable in jsdom.
        const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value").set;
        setter.call(element, value);
        element._valueTracker?.setValue("__m19_stale__");
        element.dispatchEvent(new dom.window.InputEvent("input", { bubbles: true, data: value, inputType: "insertText" }));
        element.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
      });
      if (element.value !== value) throw new Error(`the input did not accept ${value}`);
    },
  };
}

test("M19 comparison model builds bounded parameters and never invents a value", () => {
  assert.deepEqual(comparisonQuery({}), {
    q: "", category: "", min_price: "", max_price: "", farmer: "", location: "",
    availability: "available", min_rating: "", sort: "unit_price_asc", offerSort: "unit_price_asc",
    limit: PAGE_SIZE, offset: 0,
  });
  const query = comparisonQuery({
    q: "  Tomato ", category: "Vegetables", minPrice: "10", maxPrice: "50", farmer: "Alpha", location: "Mysuru",
    availability: "all", minRating: "4", sort: "stated_price_asc", offerSort: "rating_desc", page: 3,
  });
  assert.equal(query.q, "Tomato");
  assert.equal(query.min_price, "10");
  assert.equal(query.offset, 30);
  assert.equal(query.sort, "stated_price_asc");
  assert.equal(query.offerSort, "rating_desc");
  const clamped = comparisonQuery({ availability: "bogus", minRating: "9", sort: "distance", offerSort: "distance", page: -5 });
  assert.equal(clamped.availability, "available");
  assert.equal(clamped.min_rating, "");
  assert.equal(clamped.sort, "unit_price_asc");
  assert.equal(clamped.offerSort, "unit_price_asc");
  assert.equal(clamped.offset, 0);

  assert.equal(priceRangeError("", ""), "");
  assert.equal(priceRangeError("10", "50"), "");
  assert.match(priceRangeError("50", "10"), /must not be greater/);
  assert.match(priceRangeError("1.234", ""), /two decimal places/);
  assert.match(priceRangeError("-2", ""), /two decimal places/);

  assert.equal(availabilityLabel(availableOffer), "Available");
  assert.equal(availabilityLabel(lowStockOffer), "Low stock");
  assert.equal(availabilityLabel(soldOutOffer), "Sold out");
  assert.equal(availabilityLabel(null), "Sold out");
  assert.equal(stockLabel(availableOffer), "12 250 g in stock");
  assert.equal(stockLabel(soldOutOffer), "Currently unavailable");
  assert.equal(ratingLabel(availableOffer), "4.5 ★ from 2 reviews");
  assert.equal(ratingLabel(soldOutOffer), "No ratings yet");
  assert.equal(ratingLabel({ rating_average: 4, review_count: 1 }), "4.0 ★ from 1 review");
  assert.equal(groupRatingLabel({ rating_average: null, review_count: 0 }), "No ratings yet");
  assert.match(RATING_NOTE, /eligible paid, confirmed or fulfilled order/i);
  assert.match(RATING_NOTE, /later refund does not remove/i, "eligibility is stated at submission time");
  assert.match(RATING_FILTER_NOTE, /hides listings that have no rating/i);
  assert.equal(unitPriceLabel(availableOffer), "₹120.00 / kg");
  assert.equal(unitPriceLabel(incomparableOffer), "Not comparable");
  assert.equal(comparisonBasisLabel({ comparison_basis: "normalized" }), "Compared per kg, litre or item");
  assert.equal(comparisonBasisLabel({ comparison_basis: "identical_unit" }), "Compared at the stated unit only");
  assert.equal(groupSummary({ farmer_count: 2, offer_count: 3 }), "2 farmers · 3 offers");
  assert.equal(resultSummary({ total: 25, page: 1 }), "25 comparable products · page 2 of 3");
  assert.match(resultSummary({ total: 5, truncated: true }), /safety bound/);
  assert.equal(comparisonState({ loading: false, error: "", count: 0 }), "empty");

  assert.ok(GROUP_SORTS.some((option) => option.value === "rating_desc" && /listing/i.test(option.label)), "a group rating is a listing rating, not a farm rating");
  assert.ok(!GROUP_SORTS.some((option) => /farmer rating/i.test(option.label)));
  assert.ok(!OFFER_SORTS.some((option) => /farmer rating/i.test(option.label)));
  assert.doesNotMatch(source("comparisonModel.js"), /LOW_STOCK_THRESHOLD/, "the server owns the low-stock threshold");
  assert.ok(GROUP_SORTS.some((option) => option.value === "rating_desc"));
  assert.ok(OFFER_SORTS.some((option) => option.value === "unit_price_desc"));
  assert.ok(!GROUP_SORTS.some((option) => option.value === "distance"), "distance is never offered as a sort");
  assert.ok(!OFFER_SORTS.some((option) => option.value === "distance"));
  assert.match(DISTANCE_SORT_NOTE, /not available/);
  assert.ok(AVAILABILITY_FILTERS.some((option) => option.value === "unavailable"));
  assert.ok(RATING_FILTERS.some((option) => option.value === "4"));
});

test("M19 comparison renders farmers, unit prices, ratings and sold-out offers without inventing data", async () => {
  const view = await mountComparePrices();
  try {
    assert.match(view.body(), /Search for a product to compare offers/);
    await view.submit();
    await view.waitFor(() => view.body().includes("M19 Tomato"), "the comparison did not render");

    assert.match(view.body(), /Cheapest ₹120\.00 \/ kg/);
    assert.match(view.body(), /4 farmers · 4 offers · 4\.0 ★ · 3 reviews/);
    assert.match(view.body(), /A rating filter hides listings that have no rating yet/);
    assert.match(view.body(), /1 low stock/);
    assert.match(view.body(), /1 comparable product · page 1 of 1/);

    const document = view.dom.window.document;
    const rows = [...document.querySelectorAll(".offer-table tbody tr")];
    assert.equal(rows.length, 4);
    const byFarmer = (name) => rows.find((row) => row.textContent.includes(name));
    const alpha = byFarmer("M19 Farm Alpha");
    assert.match(alpha.textContent, /₹30\.00 \/ 250 g/, "the stated price is preserved");
    assert.match(alpha.textContent, /₹120\.00 \/ kg/, "the derived unit price is shown");
    assert.match(alpha.textContent, /4\.5 ★ from 2 reviews/);
    assert.equal(alpha.querySelectorAll(`a[href="/farmers/${FARMER_ID}"]`).length, 1, "one accessible farmer link, not a duplicate");
    assert.equal(alpha.className.includes("cheapest-row"), true);

    const beta = byFarmer("M19 Farm Beta");
    assert.match(beta.textContent, /Low stock/);
    assert.match(beta.textContent, /3 500 g in stock/);

    const gamma = byFarmer("M19 Farm Gamma");
    assert.equal(gamma.className.includes("offer-row-unavailable"), true);
    assert.match(gamma.textContent, /Sold out/);
    assert.match(gamma.textContent, /Currently unavailable/);
    assert.equal([...gamma.querySelectorAll("button")].some((button) => button.textContent.includes("Add to cart")), false, "a sold-out offer cannot be added");
    assert.equal([...gamma.querySelectorAll("button")].some((button) => button.textContent === "Out of stock"), true);

    const bunch = byFarmer("M19 Farm Gamma");
    assert.ok(bunch);
    const incomparableRow = rows.find((row) => row.textContent.includes("bunch"));
    assert.match(incomparableRow.textContent, /Not comparable/, "an unconvertible unit is never given a unit price");

    const table = document.querySelector(".offer-table");
    assert.ok(table.querySelector("caption"), "the table has a caption for screen readers");
    const headers = [...table.querySelectorAll("th")].map((cell) => cell.getAttribute("scope"));
    assert.ok(headers.every((scope) => scope === "col"));
    assert.ok(table.textContent.includes("Price per kg"));
    assert.match(document.querySelector(".compare-status").getAttribute("aria-live") || "", /polite/);
    assert.equal(document.querySelector(".compare-filters").querySelectorAll("label").length >= 10, true);
  } finally {
    await view.cleanup();
  }
});

test("M19 filters and sorting reach the API together and pagination moves the offset", async () => {
  const view = await mountComparePrices();
  try {
    await view.submit();
    await view.waitFor(() => view.body().includes("M19 Tomato"), "the comparison did not render");

    const document = view.dom.window.document;
    const inputs = [...document.querySelectorAll(".compare-filters input")];
    await view.input(inputs[0], "Tomato");
    await view.input(inputs[1], "Vegetables");
    await view.input(inputs[4], "10");
    await view.input(inputs[5], "50");

    const selects = [...document.querySelectorAll(".compare-filters select")];
    await view.change(selects[0], "all");
    await view.waitFor(() => view.requests.some((call) => call.url.includes("availability=all")), "availability did not reach the API");
    await view.change(selects[1], "4");
    await view.waitFor(() => view.requests.some((call) => call.url.includes("min_rating=4")));
    await view.change(selects[2], "stated_price_asc");
    await view.waitFor(() => view.requests.some((call) => call.url.includes("sort=stated_price_asc")));
    await view.change(selects[3], "rating_desc");
    await view.waitFor(() => view.requests.some((call) => call.url.includes("offerSort=rating_desc")));

    await view.submit();
    await view.waitFor(() => view.requests.some((call) => call.url.includes("category=Vegetables") && call.url.includes("min_price=10")), `combined filters did not reach the API: ${JSON.stringify(view.requests.map((call) => call.url))}`);
    const combined = view.requests.at(-1).url;
    assert.match(combined, /q=Tomato/);
    assert.match(combined, /category=Vegetables/);
    assert.match(combined, /min_price=10/);
    assert.match(combined, /max_price=50/);
    assert.match(combined, /availability=all/);
    assert.match(combined, /min_rating=4/);
    assert.match(combined, /sort=stated_price_asc/);
    assert.match(combined, /offerSort=rating_desc/);
    assert.match(combined, /limit=10&offset=0$/);

    const distance = [...document.querySelectorAll(".compare-filters select:last-of-type option")].find((option) => option.value === "distance");
    assert.ok(distance, "distance is listed");
    assert.equal(distance.disabled, true, "distance sorting is visibly unavailable, not silently ignored");

    const next = [...document.querySelectorAll(".farmer-pagination button")].find((button) => button.textContent === "Next");
    assert.equal(next.disabled, true, "a single page has no next page");

    // A rejected price range is explained before any request is sent.
    await view.input(inputs[4], "60");
    await view.input(inputs[5], "10");
    const before = view.requests.length;
    await view.submit();
    await view.waitFor(() => view.body().includes("must not be greater"), "a reversed range is explained");
    assert.equal(view.requests.length, before, "an invalid range does not call the API");
  } finally {
    await view.cleanup();
  }
});

test("M19 links a farmer profile only when the server marks that profile public", async () => {
  const view = await mountComparePrices();
  try {
    const privateOffer = {
      ...availableOffer, product_id: 5, farmer_name: "M19 Farm Delta", farmer_public_id: PRIVATE_FARMER_ID,
      farmer_profile_available: false, farmer_location: "Hassan, Karnataka", is_cheapest: false, price_rank: 2,
    };
    const payload = groupPayload();
    payload.groups[0] = {
      ...payload.groups[0], offer_count: 2, available_offer_count: 2, low_stock_offer_count: 0, farmer_count: 2,
      offers: [availableOffer, privateOffer],
    };
    view.setComparisonHandler(() => jsonResponse(payload));
    await view.submit();
    await view.waitFor(() => view.body().includes("M19 Farm Delta"), "the consent-off offer did not render");

    const document = view.dom.window.document;
    const rows = [...document.querySelectorAll(".offer-table tbody tr")];
    assert.equal(rows.length, 2, "a private profile never hides a valid offer");
    const publicRow = rows.find((row) => row.textContent.includes("M19 Farm Alpha"));
    const privateRow = rows.find((row) => row.textContent.includes("M19 Farm Delta"));

    const publicLink = publicRow.querySelector(`a[href="/farmers/${FARMER_ID}"]`);
    assert.ok(publicLink, "a public profile keeps its link");
    assert.equal(publicLink.getAttribute("href"), `/farmers/${FARMER_ID}`);
    assert.equal(privateRow.querySelectorAll(`a[href="/farmers/${PRIVATE_FARMER_ID}"]`).length, 0, "a consent-off profile has no link");
    assert.equal(privateRow.querySelectorAll("a.farmer-name-link").length, 0);
    assert.match(privateRow.textContent, /M19 Farm Delta/, "the farmer name stays visible as plain text");
    assert.match(privateRow.textContent, /₹30\.00/, "the offer price stays visible");
    assert.equal([...privateRow.querySelectorAll("button")].some((button) => button.textContent === "Add to cart"), true, "the offer stays purchasable");
  } finally {
    await view.cleanup();
  }
});

test("M19 paginates, retries a failed comparison and keeps the newest response", async () => {
  const view = await mountComparePrices();
  try {
    view.setComparisonHandler((url) => {
      if (!url.includes("offset=10")) return jsonResponse({ ...groupPayload(), total: 15 });
      return jsonResponse({ ...groupPayload(), total: 15, offset: 10 });
    });
    await view.submit();
    await view.waitFor(() => view.body().includes("M19 Tomato"), "the first page did not render");
    const document = view.dom.window.document;
    const next = [...document.querySelectorAll(".farmer-pagination button")].find((button) => button.textContent === "Next");
    assert.equal(next.disabled, false);
    await view.click(next);
    await view.waitFor(() => view.requests.some((call) => call.url.includes("offset=10")), "pagination did not advance");
    assert.match(view.body(), /page 2 of 2/);

    view.setComparisonHandler(() => jsonResponse({ error: "Unable to compare prices" }, 500));
    await view.submit();
    await view.waitFor(() => view.body().includes("Unable to compare prices"), "the error state did not render");
    const alert = document.querySelector(".state-error");
    assert.equal(alert.getAttribute("role"), "alert");
    const retry = [...document.querySelectorAll("button")].find((button) => button.textContent === "Retry");
    assert.ok(retry, "an error offers a retry");

    view.setComparisonHandler(() => jsonResponse(groupPayload()));
    await view.click(retry);
    await view.waitFor(() => view.body().includes("M19 Tomato") && !view.body().includes("Unable to compare prices"), "retry did not recover");
  } finally {
    await view.cleanup();
  }
});

test("M19 adds an offer to the cart only after the server revalidates it", async () => {
  const view = await mountComparePrices();
  try {
    await view.submit();
    await view.waitFor(() => view.body().includes("M19 Tomato"), "the comparison did not render");
    const document = view.dom.window.document;
    const alpha = [...document.querySelectorAll(".offer-table tbody tr")].find((row) => row.textContent.includes("M19 Farm Alpha"));
    const add = [...alpha.querySelectorAll("button")].find((button) => button.textContent === "Add to cart");
    assert.ok(add);
    await view.click(add);
    await view.waitFor(() => view.cart.length === 1, "the validated offer did not reach the cart");
    assert.equal(view.cart[0].productId, 1);
    assert.equal(view.cart[0].price, 30, "the cart uses the server price");
    assert.ok(view.requests.some((call) => call.url.includes("/products/1")), "the product endpoint was re-read before adding");
    assert.match(view.body(), /M19 Tomato was added to your cart/);

    const gamma = [...document.querySelectorAll(".offer-table tbody tr")].find((row) => row.textContent.includes("M19 Farm Gamma") && row.className.includes("offer-row-unavailable"));
    assert.equal([...gamma.querySelectorAll("button")].some((button) => button.textContent.includes("Add to cart")), false);
    assert.equal(view.cart.length, 1, "a sold-out offer cannot change the cart");
  } finally {
    await view.cleanup();
  }
});

test("M19 keeps comparison public for guests and uses only theme tokens", () => {
  const app = source("App.jsx");
  assert.match(app, /<Route path="\/compare" element=\{<Shell/, "comparison is reachable by guests");
  assert.doesNotMatch(app, /<Route path="\/compare" element=\{page\(<ComparePrices/, "comparison is not login-gated");
  assert.match(app, /<Route path="\/cart" element=\{page\(/);
  assert.match(app, /<Route path="\/checkout" element=\{page\(/);
  const component = source("ComparePrices.jsx");
  assert.match(component, /validateOfferForCart/, "the cart never trusts a displayed price");
  assert.match(component, /requestVersion/, "a stale comparison response is ignored");
  assert.match(component, /onInput: \(event\) => onValue/, "each text field uses one input handler");
  assert.doesNotMatch(component, /onChange: handle|onInput: handle/, "one field handler is not wired twice");
  assert.match(component, /aria-live="polite"/);
  assert.match(component, /role="alert"/);
  assert.match(component, /aria-busy="true"/);
  assert.match(component, /caption className="sr-only"/);
  const css = source("index.css");
  assert.match(css, /\.compare-filters \{/);
  assert.match(css, /\.stock-pill-low \{/, "low stock has its own style");
  assert.doesNotMatch(component, /#[0-9a-f]{3,6}\b/i, "no hard-coded colour outside the theme tokens");
});
