import test from "node:test";
import assert from "node:assert/strict";
import { buildFarmerAttentionItems, hasAttentionItems } from "../src/farmerAttentionModel.js";

test("attention model returns an empty list when nothing needs action", () => {
  const items = buildFarmerAttentionItems({
    productSummary: { total: 2, approved: 2, pending: 0, rejected: 0, unavailable: 0 },
    orders: [],
    analyticsSummary: { excludedOrders: 0 },
  });
  assert.deepEqual(items, []);
  assert.equal(hasAttentionItems(items), false);
});

test("attention model derives deterministic priority order and valid destinations", () => {
  const items = buildFarmerAttentionItems({
    productSummary: { total: 5, approved: 2, pending: 1, rejected: 1, unavailable: 1 },
    orders: [
      {
        order: { id: 1, paymentStatus: "paid" },
        fulfillment: { id: 10, status: "confirmed", acceptedAt: null, delivery: { etaState: "stale" } },
        cancellationRequests: [{ id: 2, status: "pending" }],
      },
    ],
    analyticsSummary: { excludedOrders: 2 },
  });
  assert.ok(items.length >= 6);
  assert.equal(items[0].id, "orders-awaiting-acceptance");
  assert.equal(items[0].to, "/farmer/orders");
  assert.equal(items[1].id, "cancellation-requests");
  assert.equal(items[2].id, "delivery-estimates");
  const productItems = items.filter((item) => item.to === "/farmer/products");
  assert.ok(productItems.length >= 3);
  const analyticsItem = items.find((item) => item.id === "excluded-analytics-orders");
  assert.ok(analyticsItem);
  assert.equal(analyticsItem.to, "/farmer/analytics");
});

test("attention model ignores fabricated analytics data", () => {
  const items = buildFarmerAttentionItems({
    productSummary: { total: 1, approved: 1, pending: 0, rejected: 0, unavailable: 0 },
    orders: [],
    analyticsSummary: null,
  });
  assert.equal(items.some((item) => item.id === "excluded-analytics-orders"), false);
});
