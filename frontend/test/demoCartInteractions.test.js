import test from "node:test";
import assert from "node:assert/strict";
import { addCartQuantity, addCartLine, validOfferPrice } from "../src/cartFeedback.js";

function offer(overrides = {}) {
  return {
    productId: 10,
    id: 10,
    name: "Tomato",
    price: 35,
    quantity: 4,
    unit: "kg",
    ...overrides,
  };
}

test("addCartQuantity adds a new line", () => {
  const next = addCartQuantity([], offer(), 1);
  assert.equal(next.length, 1);
  assert.equal(next[0].qty, 1);
  assert.equal(next[0].productId, 10);
});

test("addCartQuantity increases an existing line", () => {
  const first = addCartLine([], offer());
  const next = addCartQuantity(first, offer(), 2);
  assert.equal(next.length, 1);
  assert.equal(next[0].qty, 3);
});

test("addCartQuantity caps quantity at stock", () => {
  const first = addCartLine([], offer({ quantity: 2 }));
  const next = addCartQuantity(first, offer({ quantity: 2 }), 5);
  assert.equal(next[0].qty, 2);
});

test("addCartQuantity does not exceed stock on repeated adds", () => {
  let cart = [];
  cart = addCartQuantity(cart, offer({ quantity: 3 }), 1);
  cart = addCartQuantity(cart, offer({ quantity: 3 }), 1);
  cart = addCartQuantity(cart, offer({ quantity: 3 }), 1);
  cart = addCartQuantity(cart, offer({ quantity: 3 }), 1);
  assert.equal(cart[0].qty, 3);
});

test("cart total calculation uses positive offer prices", () => {
  const cart = [
    { productId: 1, price: 35, qty: 2 },
    { productId: 2, price: 60, qty: 1 },
  ];
  const total = cart.reduce((sum, item) => sum + (Number(item.price) || 0) * (Number(item.qty) || 0), 0);
  assert.equal(total, 130);
});

test("addCartQuantity merges duplicate lines and keeps other products separate", () => {
  const current = [
    { productId: 10, qty: 2, price: 35, name: "Tomato" },
    { productId: 99, qty: 1, price: 10, name: "Onion" },
    { id: 10, qty: 1, price: 30, name: "Older Tomato" },
  ];
  const next = addCartQuantity(current, offer({ quantity: 5 }), 1);
  const tomatoLines = next.filter((item) => Number(item.productId ?? item.id) === 10);
  assert.equal(tomatoLines.length, 1);
  assert.equal(tomatoLines[0].qty, 4);
  assert.equal(next.filter((item) => Number(item.productId ?? item.id) === 99).length, 1);
});

test("addCartQuantity caps merged duplicate lines at the offer stock", () => {
  const current = [
    { productId: 10, qty: 4, price: 35, name: "Tomato" },
    { productId: 10, qty: 2, price: 35, name: "Tomato" },
  ];
  const next = addCartQuantity(current, offer({ quantity: 5 }), 1);
  assert.equal(next.length, 1);
  assert.equal(next[0].qty, 5);
});

test("validOfferPrice rejects non-positive prices", () => {
  assert.equal(validOfferPrice(0), null);
  assert.equal(validOfferPrice(-5), null);
  assert.equal(validOfferPrice("abc"), null);
  assert.equal(validOfferPrice(12.5), 12.5);
});
