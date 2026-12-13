import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { clearRefundIdempotencyKey, deliveryStatusExplanation, etaSourceLabel, etaStateLabel,
  etaStaleReasonLabel, formatOrderTimestamp, getRefundIdempotencyKey, orderTimeline, trackingStatusLabel } from "../src/orderTrackingModel.js";

function createStorage() {
  const values = new Map();
  return {
    getItem: key => values.get(key) || null,
    setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key),
  };
}

test("order timeline sorts old-to-new and preserves id order for identical timestamps", () => {
  const events = [
    { id: 3, created_at: "2026-04-04 10:00:00" },
    { id: 2, created_at: "2026-04-04 09:00:00" },
    { id: 1, created_at: "2026-04-04 09:00:00" },
  ];
  assert.deepEqual(orderTimeline(events).map(event => event.id), [1, 2, 3]);
  assert.deepEqual(orderTimeline(null), []);
});

test("known lifecycle states receive readable labels while unknown states remain visible", () => {
  assert.equal(trackingStatusLabel("out_for_delivery"), "Out for delivery");
  assert.equal(trackingStatusLabel("a_future_state"), "a future state");
});

test("tracking timestamps handle SQLite values and invalid input safely", () => {
  assert.notEqual(formatOrderTimestamp("2026-04-04 10:00:00"), "Time unavailable");
  assert.equal(formatOrderTimestamp("not-a-date"), "Time unavailable");
  assert.equal(formatOrderTimestamp(null), "Time not recorded");
});

test("refund idempotency key is reused for equivalent retries and cleared after success", async () => {
  const storage = createStorage();
  const payload = { orderId: 17, fulfillmentId: 31, amountMinor: 1250, reason: "Damaged produce" };

  const first = await getRefundIdempotencyKey(payload, { storage, cryptoProvider: webcrypto });
  const retry = await getRefundIdempotencyKey({ ...payload, reason: " Damaged produce " }, { storage, cryptoProvider: webcrypto });
  assert.equal(retry.key, first.key);
  assert.equal(retry.storageKey, first.storageKey);

  clearRefundIdempotencyKey(first.storageKey, storage);
  const nextRequest = await getRefundIdempotencyKey(payload, { storage, cryptoProvider: webcrypto });
  assert.notEqual(nextRequest.key, first.key);
});

test("refund idempotency key changes when the logical request payload changes", async () => {
  const storage = createStorage();
  const first = await getRefundIdempotencyKey({
    orderId: 17, fulfillmentId: 31, amountMinor: 1250, reason: "Damaged produce",
  }, { storage, cryptoProvider: webcrypto });
  const changed = await getRefundIdempotencyKey({
    orderId: 17, fulfillmentId: 31, amountMinor: 1000, reason: "Damaged produce",
  }, { storage, cryptoProvider: webcrypto });

  assert.notEqual(changed.key, first.key);
});

test("refund submission refuses to proceed when secure retry storage is unavailable", async () => {
  await assert.rejects(getRefundIdempotencyKey(
    { orderId: 17, fulfillmentId: 31, amountMinor: 1250, reason: "Damaged produce" },
    { storage: null, cryptoProvider: null },
  ), /cannot be retried safely/);
});


test("ETA presentation labels distinguish freshness, source, and self-reported delivery status", () => {
  assert.equal(etaStateLabel("current"), "Current approximate estimate");
  assert.equal(etaStateLabel("invalid"), "Estimate unavailable");
  assert.equal(etaSourceLabel("farmer_reported"), "Reported by the responsible farmer");
  assert.match(etaStaleReasonLabel("responsibility_changed"), /Responsibility changed/);
  assert.match(etaStaleReasonLabel("delivery_exception"), /delivery exception/i);
  assert.match(deliveryStatusExplanation("delivered"), /not independent proof of physical receipt/);
  assert.match(deliveryStatusExplanation("in_transit"), /not confirmed by a carrier/);
});
