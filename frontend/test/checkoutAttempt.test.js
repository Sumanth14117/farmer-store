import test from "node:test";
import assert from "node:assert/strict";
import {
  CHECKOUT_ATTEMPT_STORAGE_KEY,
  clearCheckoutAttempt,
  getOrCreateCheckoutAttempt,
  isDefinitiveCheckoutFailure
} from "../src/checkoutAttempt.js";

function createStorage() {
  const values = new Map();
  return {
    getItem(key) { return values.get(key) ?? null; },
    setItem(key, value) { values.set(key, String(value)); },
    removeItem(key) { values.delete(key); }
  };
}

test("checkout attempt key survives a page reload and is reused for retries", () => {
  const storage = createStorage();
  let generated = 0;
  const createKey = () => `attempt-${++generated}`;
  const firstPage = getOrCreateCheckoutAttempt(storage, createKey);
  const reloadedPage = getOrCreateCheckoutAttempt(storage, createKey);
  assert.equal(reloadedPage, firstPage);
  assert.equal(generated, 1);
  assert.equal(storage.getItem(CHECKOUT_ATTEMPT_STORAGE_KEY), firstPage);
});

test("ambiguous network failures retain the key; definitive failures clear it", () => {
  const storage = createStorage();
  const first = getOrCreateCheckoutAttempt(storage, () => "attempt-ambiguous");
  const networkFailure = new TypeError("fetch failed");
  assert.equal(isDefinitiveCheckoutFailure(networkFailure), false);
  assert.equal(getOrCreateCheckoutAttempt(storage, () => "attempt-new"), first);

  const clientFailure = Object.assign(new Error("out of stock"), { status: 409 });
  assert.equal(isDefinitiveCheckoutFailure(clientFailure), true);
  assert.equal(clearCheckoutAttempt(storage), true);
  assert.equal(getOrCreateCheckoutAttempt(storage, () => "attempt-after-failure"), "attempt-after-failure");
});

test("successful completion clears the old key before the next order attempt", () => {
  const storage = createStorage();
  assert.equal(getOrCreateCheckoutAttempt(storage, () => "attempt-complete"), "attempt-complete");
  assert.equal(clearCheckoutAttempt(storage), true);
  assert.equal(getOrCreateCheckoutAttempt(storage, () => "attempt-next"), "attempt-next");
});

test("checkout refuses to submit if browser storage cannot retain an attempt key", () => {
  const storage = {
    getItem() { throw new Error("storage disabled"); },
    setItem() { throw new Error("storage disabled"); },
    removeItem() { throw new Error("storage disabled"); }
  };
  assert.throws(() => getOrCreateCheckoutAttempt(storage), /could not save the checkout attempt/i);
  assert.equal(clearCheckoutAttempt(storage), false);
});
