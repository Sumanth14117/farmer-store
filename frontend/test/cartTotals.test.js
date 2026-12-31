import test from "node:test";
import assert from "node:assert/strict";
import { cartLineTotal, cartPrice, cartQuantity, cartTotals } from "../src/offlineModel.js";

test("cart totals calculate valid lines", () => {
  const result = cartTotals([
    { productId: 1, price: 35, qty: 2 },
    { productId: 2, price: 60.5, qty: 1 },
  ]);
  assert.deepEqual(result, { itemCount: 3, subtotal: 130.5, total: 130.5 });
  assert.equal(cartLineTotal({ price: 35, qty: 2 }), 70);
});

test("cart totals ignore negative and non-finite quantities", () => {
  const result = cartTotals([
    { productId: 1, price: 10, qty: -2 },
    { productId: 2, price: 10, qty: 0 },
    { productId: 3, price: 10, qty: Number.NaN },
    { productId: 4, price: 10, qty: Number.POSITIVE_INFINITY },
    { productId: 5, price: 10, qty: 1.5 },
    { productId: 6, price: 10, qty: 4 },
  ]);
  assert.deepEqual(result, { itemCount: 4, subtotal: 40, total: 40 });
  assert.equal(cartQuantity(-2), 0);
  assert.equal(cartQuantity(Number.NaN), 0);
  assert.equal(cartQuantity(1.5), 0);
});

test("cart totals ignore negative and non-finite prices", () => {
  const result = cartTotals([
    { productId: 1, price: -10, qty: 2 },
    { productId: 2, price: Number.NaN, qty: 2 },
    { productId: 3, price: Number.POSITIVE_INFINITY, qty: 2 },
    { productId: 4, price: 12.5, qty: 2 },
  ]);
  assert.deepEqual(result, { itemCount: 8, subtotal: 25, total: 25 });
  assert.equal(cartPrice(-10), 0);
  assert.equal(cartPrice(Number.NaN), 0);
});

test("cart totals handle missing, malformed, and non-array input safely", () => {
  assert.deepEqual(cartTotals(null), { itemCount: 0, subtotal: 0, total: 0 });
  assert.deepEqual(cartTotals(undefined), { itemCount: 0, subtotal: 0, total: 0 });
  assert.deepEqual(cartTotals([null, {}, { price: "abc", qty: "x" }]), { itemCount: 0, subtotal: 0, total: 0 });
  assert.equal(cartLineTotal(null), 0);
});
