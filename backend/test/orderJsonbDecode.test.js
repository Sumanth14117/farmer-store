const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-jsonb-test-"));
process.env.NODE_ENV = "test";
process.env.DB_FILE = path.join(root, "jsonb.sqlite");
process.env.ENV_FILE = path.join(root, "absent.env");
process.env.JWT_SECRET = "jsonb-test-secret-never-use-in-production-123456";
process.env.AUTH_RATE_LIMIT_MAX = "1000";

const { decodeOrder } = require("../orderRoutes");

function baseRow(items) {
  return {
    id: 1,
    total: 42.5,
    status: "pending_payment",
    created_at: "2026-12-27 10:00:00",
    items,
    payment_status: "pending",
    currency: "INR",
    payment_intent_id: null,
    payment_reference: null,
    reservation_expires_at: null,
    paid_at: null,
    legacy: 0,
    inventory_reserved: 1,
    subtotal_minor: 4250,
    discount_minor: 0,
    coupon_code_snapshot: null,
    coupon_snapshot_json: null,
  };
}

test("decodeOrder handles PostgreSQL JSONB object values", () => {
  const row = baseRow({ items: [{ productId: 7, name: "Apple", price: 2, qty: 3 }] });
  const order = decodeOrder(row);
  assert.equal(order.items.length, 1);
  assert.equal(order.items[0].name, "Apple");
  assert.equal(order.items[0].qty, 3);
  assert.equal(order.total, 42.5);
});

test("decodeOrder handles PostgreSQL JSONB array values", () => {
  const row = baseRow([{ productId: 7, name: "Apple", price: 2, qty: 3 }]);
  const order = decodeOrder(row);
  assert.equal(order.items.length, 1);
  assert.equal(order.items[0].name, "Apple");
  assert.equal(order.items[0].qty, 3);
});

test("decodeOrder handles SQLite JSON strings", () => {
  const row = baseRow(JSON.stringify([{ productId: 7, name: "Apple", price: 2, qty: 3 }]));
  const order = decodeOrder(row);
  assert.equal(order.items.length, 1);
  assert.equal(order.items[0].name, "Apple");
  assert.equal(order.items[0].qty, 3);
});

test("decodeOrder handles null, undefined, empty and malformed values", () => {
  assert.equal(decodeOrder(baseRow(null)).items.length, 0);
  assert.equal(decodeOrder(baseRow(undefined)).items.length, 0);
  assert.equal(decodeOrder(baseRow([])).items.length, 0);
  assert.equal(decodeOrder(baseRow("{bad json")).items.length, 0);
});

test("decodeOrder ignores unexpected primitive values", () => {
  assert.equal(decodeOrder(baseRow(42)).items.length, 0);
  assert.equal(decodeOrder(baseRow(true)).items.length, 0);
  assert.equal(decodeOrder(baseRow("apple")).items.length, 0);
});
