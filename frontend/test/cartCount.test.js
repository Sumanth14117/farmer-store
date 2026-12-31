import test from "node:test";
import assert from "node:assert/strict";
import { cartCount, cartTotals } from "../src/offlineModel.js";

test("cartCount sums valid quantities", () => {
  assert.equal(cartCount([
    { productId: 1, qty: 2 },
    { productId: 2, qty: 3 },
    { productId: 3, qty: "4" },
  ]), 9);
});

test("cartCount ignores invalid, negative, fractional, and non-finite quantities", () => {
  assert.equal(cartCount([
    { productId: 1, qty: -2 },
    { productId: 2, qty: 0 },
    { productId: 3, qty: 1.5 },
    { productId: 4, qty: Number.NaN },
    { productId: 5, qty: Number.POSITIVE_INFINITY },
    { productId: 6, qty: "bad" },
    { productId: 7 },
    { productId: 8, qty: 4 },
  ]), 4);
});

test("cartCount handles missing and non-array input safely", () => {
  assert.equal(cartCount(null), 0);
  assert.equal(cartCount(undefined), 0);
  assert.equal(cartCount({}), 0);
  assert.equal(cartCount([null, {}, { qty: "abc" }]), 0);
});

test("cartCount matches the item count used by cartTotals", () => {
  const cart = [
    { productId: 1, price: 35, qty: 2 },
    { productId: 2, price: 60.5, qty: 1 },
    { productId: 3, price: 10, qty: -1 },
  ];
  assert.equal(cartCount(cart), cartTotals(cart).itemCount);
});
