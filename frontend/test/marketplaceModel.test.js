import test from "node:test";
import assert from "node:assert/strict";
import { locationSummary, lowestPriceOffer, marketplaceState, priceLabel, proximityExplanation, proximityLabel, validateDiscoveryInput } from "../src/marketplaceModel.js";
import { getNearbyFarmers, getPriceComparison, getProductOffers } from "../src/api.js";

test("discovery input validation mirrors the locality-only server rules", () => {
  assert.equal(validateDiscoveryInput({ location: "Mysuru" }), "");
  assert.equal(validateDiscoveryInput({ location: "ಬೆಂಗಳೂರು" }), "");
  assert.equal(validateDiscoveryInput({ location: "मैसूरु" }), "");
  assert.equal(validateDiscoveryInput({ location: "மைசூரு" }), "");
  assert.equal(validateDiscoveryInput({ location: "హైదరాబాద్" }), "");
  assert.equal(validateDiscoveryInput({ location: "Mysuru ಬೆಂಗಳೂರು" }), "");
  assert.equal(validateDiscoveryInput({ location: "570001", sort: "proximity" }), "");
  assert.match(validateDiscoveryInput({ location: "Mysuru\u0000Bad" }), /control characters/);
  assert.match(validateDiscoveryInput({ location: "12345" }), /six-digit PIN/);
  assert.match(validateDiscoveryInput({ location: "" }), /Enter a city/);
  assert.match(validateDiscoveryInput({ location: "M" }), /at least two/);
  assert.match(validateDiscoveryInput({ location: "Mysuru", latitude: 12.9, longitude: 76.6 }), /Coordinate search is not available/);
  assert.match(validateDiscoveryInput({ location: "Mysuru", latitude: 12.9 }), /Coordinate search is not available/);
  assert.match(validateDiscoveryInput({ location: "Mysuru", sort: "distance" }), /Invalid sort option/);
  assert.match(validateDiscoveryInput({ location: "  Mysuru" }), /extra spaces/);
  assert.match(validateDiscoveryInput({ location: "x".repeat(101) }), /100 characters/);
});

test("proximity labels describe administrative-area matches, never distances", () => {
  assert.equal(proximityLabel({ proximity: { match: "pincode", label: "Same PIN code" } }), "Same PIN code");
  assert.equal(proximityLabel({ proximity: { match: "city" } }), "Same city or village");
  assert.equal(proximityLabel({ proximity: { match: "district" } }), "Same district");
  assert.equal(proximityLabel({ proximity: { match: "state" } }), "Same state");
  assert.equal(proximityLabel({}), "Location match unavailable");
  assert.match(proximityExplanation({ proximity: { match: "pincode" } }), /public PIN code/);
  assert.match(proximityExplanation({ proximity: { match: "city" } }), /administrative-area match, not a distance/);
  assert.match(proximityExplanation({ proximity: { match: "district" } }), /public district/);
  assert.match(proximityExplanation({ proximity: { match: "state" } }), /public state/);
  assert.equal(proximityExplanation({}), "The public location for this farm is unavailable.");
  assert.equal(locationSummary({ city: "Mysuru", district: "Mysuru", state: "Karnataka" }), "Mysuru, Mysuru, Karnataka");
  assert.equal(locationSummary({}), "Location not published");
  assert.equal(priceLabel(25, "kg"), "₹25.00 / kg");
  assert.equal(priceLabel("bad", "kg"), "Price unavailable");
});

test("marketplace view state distinguishes loading, error, empty and ready", () => {
  assert.equal(marketplaceState({ loading: true, error: "", count: 0 }), "loading");
  assert.equal(marketplaceState({ loading: false, error: "Failed", count: 0 }), "error");
  assert.equal(marketplaceState({ loading: false, error: "", count: 0 }), "empty");
  assert.equal(marketplaceState({ loading: false, error: "", count: 2 }), "ready");
});

test("cheapest offer selection is price-based", () => {
  const offers = [{ product_id: 1, price: 30 }, { product_id: 2, price: 20 }, { product_id: 3, price: 10 }];
  assert.equal(lowestPriceOffer(offers).product_id, 3);
  assert.equal(lowestPriceOffer([]), null);
});

test("M5.2 API clients target locality and comparison endpoints without tokens or coordinates", async () => {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), options });
    return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
  };
  try {
    await getNearbyFarmers({ location: "Mysuru", sort: "proximity", limit: 12, offset: 0 });
    await getPriceComparison({ q: "Tomato", sort: "price_asc", limit: 10 });
    await getProductOffers(7, { limit: 25 });
    assert.match(calls[0].url, /\/marketplace\/farmers\?location=Mysuru&sort=proximity&limit=12&offset=0$/);
    assert.equal(calls[0].url.includes("latitude"), false);
    assert.equal(calls[0].url.includes("longitude"), false);
    assert.match(calls[1].url, /\/marketplace\/price-comparison\?q=Tomato&sort=price_asc&limit=10$/);
    assert.match(calls[2].url, /\/marketplace\/products\/7\/offers\?limit=25$/);
    assert.equal(calls[0].options.headers.get("Authorization"), null);
    assert.equal(calls[1].options.headers.get("Authorization"), null);
    assert.equal(calls[2].options.headers.get("Authorization"), null);
  } finally {
    globalThis.fetch = original;
  }
});
