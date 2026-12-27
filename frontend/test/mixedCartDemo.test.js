import test from "node:test";
import assert from "node:assert/strict";
import { validateOfferForCart } from "../src/cartFeedback.js";

function mockFetch(product) {
  const old = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ product }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
  return () => { globalThis.fetch = old; };
}

function product(overrides = {}) {
  return {
    id: 1,
    name: "Tomato",
    approved: true,
    price: 10,
    quantity: 5,
    available: true,
    farmer_name: "Farmer",
    farmer_public_id: "farmer-1",
    is_demo: false,
    farmer_is_demo: false,
    ...overrides,
  };
}

test("mixed demo and genuine products are rejected when adding to cart", async () => {
  const restore = mockFetch(product({ is_demo: true, farmer_is_demo: true }));
  try {
    const cart = [{ productId: 2, is_demo: false, farmer_is_demo: false }];
    await assert.rejects(
      validateOfferForCart({ id: 1 }, cart),
      /cannot be mixed/i
    );
  } finally {
    restore();
  }
});

test("cart contents are preserved when an incompatible item is rejected", async () => {
  const restore = mockFetch(product({ is_demo: false, farmer_is_demo: false }));
  try {
    const cart = [{ productId: 2, is_demo: true, farmer_is_demo: true }];
    const before = JSON.stringify(cart);
    await assert.rejects(validateOfferForCart({ id: 1 }, cart));
    assert.equal(JSON.stringify(cart), before);
  } finally {
    restore();
  }
});