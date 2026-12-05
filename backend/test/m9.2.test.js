const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// Every M9.2 case runs against disposable databases created under the OS temp
// directory. Nothing in this file opens the workspace database.
const root = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-m92-"));
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "m92-isolated-analytics-secret-never-use-in-production-123";
process.env.DB_FILE = path.join(root, "m92.sqlite");
process.env.UPLOAD_DIR = path.join(root, "uploads");
process.env.ENV_FILE = path.join(root, "absent.env");
process.env.AUTH_RATE_LIMIT_MAX = "1000";

const db = require("../db");
const { createApp } = require("../index");
const { get, run } = require("../sqlite");
const { createWriteLimiter } = require("../writeLimits");
const { statusKey, statusKeySql, statusLabel } = require("../farmerAnalytics");

async function startServer(app) {
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  return {
    close: () => new Promise(resolve => server.close(resolve)),
    async request(url, { token, method = "GET", body } = {}) {
      const headers = {};
      if (token) headers.Authorization = `Bearer ${token}`;
      if (body !== undefined) headers["Content-Type"] = "application/json";
      const response = await fetch(`${base}${url}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: response.status, headers: response.headers, data: response.status === 204 ? null : await response.json().catch(() => null) };
    }
  };
}

let emailSequence = 0;
async function signup(api, name) {
  emailSequence += 1;
  const result = await api.request("/auth/signup", {
    method: "POST",
    body: { name, email: `m92.${emailSequence}.${Date.now()}@m92.example.test`, password: "m92-test-password-123" },
  });
  assert.equal(result.status, 201, JSON.stringify(result.data));
  return result.data;
}

async function makeFarmer(api, database, name) {
  const account = await signup(api, name);
  await run(database, "UPDATE users SET role='farmer' WHERE id=?", [account.user.id]);
  await run(database, "INSERT INTO farmer_applications(user_id,status,farm_name,full_name) VALUES(?,'approved',?,?)", [account.user.id, `${name} Farm`, name]);
  return account;
}

let cachedCategoryId = null;
async function categoryId(database) {
  if (cachedCategoryId === null) {
    cachedCategoryId = (await get(database, "SELECT id FROM product_categories WHERE active=1 ORDER BY id LIMIT 1")).id;
  }
  return cachedCategoryId;
}

async function makeProduct(database, farmerId, name, price, { quantity = 50 } = {}) {
  const category = await categoryId(database);
  const inserted = await run(database, `INSERT INTO products(owner_user_id,name,normalized_name,description,price,price_minor,unit,normalized_unit,quantity,available,approval_status,category_id,updated_at)
    VALUES(?,?,?,'',?,?,'kg','kg',?,1,'approved',?,CURRENT_TIMESTAMP)`,
  [farmerId, name, name.toLowerCase(), price, Math.round(price * 100), quantity, category]);
  return inserted.lastID;
}

function sqlUtc(date) {
  return date.toISOString().slice(0, 19).replace("T", " ");
}
function utcDaysAgo(days, hour = 12) {
  const date = new Date(Date.now() - days * 86400000);
  date.setUTCHours(hour, 0, 0, 0);
  return sqlUtc(date);
}

const ADDRESS = { name: "Private Customer Name", phone: "9999999999", street: "1 Secret Street", city: "Mysuru", pincode: "570001" };

async function addOrder(database, customerId, items, { status = "Placed", days = 1 } = {}) {
  const lined = items.map(item => ({ productId: item.productId, name: item.name || "Item", price: item.price, qty: item.qty }));
  const total = lined.reduce((sum, item) => sum + (Number(item.price) || 0) * (Number(item.qty) || 0), 0);
  // Realised-revenue fixtures are paid, non-legacy orders (M1.1.3 order lifecycle).
  const inserted = await run(database, "INSERT INTO orders(user_id,items,total,status,payment_status,address,created_at) VALUES(?,?,?,?,'paid',?,?)",
    [customerId, JSON.stringify(lined), total, status, JSON.stringify(ADDRESS), utcDaysAgo(days)]);
  return inserted.lastID;
}

async function makeHarness(t, options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-m92-case-"));
  const database = db.createDatabase(path.join(directory, "case.sqlite"));
  await database.ready;
  const app = createApp({ database, secret: process.env.JWT_SECRET, allowedOrigins: ["http://localhost:5173"], ...options });
  const api = await startServer(app);
  t.after(async () => {
    await api.close();
    await database.closeAsync().catch(() => {});
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return { api, database };
}

// The excluded variants named in the M9.2 audit: case, repeated internal spaces,
// underscores and both spellings of cancelled must all reach the same category.
const EXCLUDED_VARIANTS = [
  "Partially Refunded",
  "partially refunded",
  "Partially  Refunded",
  "partially_refunded",
  "payment failed",
  "payment  failed",
  "PAYMENT failed",
  "payment_failed",
  "Cancelled",
  "cancelled",
  "CANCELED",
  "canceled",
];

test("M9.2 canonicalises status whitespace, underscores and cancelled spellings identically in SQL and JavaScript", async () => {
  await db.ready;
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-m92-key-"));
  const database = db.createDatabase(path.join(directory, "keys.sqlite"));
  await database.ready;
  try {
    const variants = [
      ...EXCLUDED_VARIANTS,
      "Placed",
      "placed",
      "  PLACED  ",
      " PLACED\t",
      "Delivered",
      "on_hold",
      "On   Hold",
      "",
      "   ",
      "Refund\tPending",
      "refund\npending",
      "refund\r\npending",
      "voided",
      "failed",
      "refunded",
    ];
    for (const variant of variants) {
      const row = await get(database, `SELECT ${statusKeySql("v")} AS status_key FROM (SELECT ? AS status) v`, [variant]);
      assert.equal(row.status_key, statusKey(variant), `SQL and JavaScript disagree for ${JSON.stringify(variant)}`);
    }

    // Repeated internal whitespace of every kind collapses to a single space, and
    // underscores, case and padding cannot change the category.
    const expectKey = async (status, expected) => {
      const row = await get(database, `SELECT ${statusKeySql("v")} AS status_key FROM (SELECT ? AS status) v`, [status]);
      assert.equal(row.status_key, expected, `${JSON.stringify(status)} must canonicalise to ${expected}`);
      assert.equal(statusKey(status), expected, `${JSON.stringify(status)} must canonicalise identically in JavaScript`);
    };
    await expectKey("Partially Refunded", "partially refunded");
    await expectKey("partially refunded", "partially refunded");
    await expectKey("Partially  Refunded", "partially refunded");
    await expectKey("Partially   Refunded", "partially refunded");
    await expectKey("partially_refunded", "partially refunded");
    await expectKey("partially \t _ refunded", "partially refunded");
    await expectKey("payment failed", "payment failed");
    await expectKey("payment  failed", "payment failed");
    await expectKey("PAYMENT failed", "payment failed");
    await expectKey("payment_failed", "payment failed");
    await expectKey("PAYMENT___FAILED", "payment failed");
    await expectKey("refund pending", "refund pending");
    await expectKey("refund  pending", "refund pending");
    await expectKey("refund_pending", "refund pending");
    await expectKey("failed", "failed");
    await expectKey("voided", "voided");
    await expectKey("refunded", "refunded");

    // cancelled and canceled are one semantic category, so both spellings share
    // one canonical key and one display label.
    for (const variant of ["Cancelled", "cancelled", "CANCELLED", "CANCELED", "canceled", "  canceled  "]) {
      const row = await get(database, `SELECT ${statusKeySql("v")} AS status_key FROM (SELECT ? AS status) v`, [variant]);
      assert.equal(row.status_key, "canceled", `${JSON.stringify(variant)} must fold onto the canceled key`);
      assert.equal(statusKey(variant), "canceled");
      assert.equal(statusLabel(variant), "Cancelled");
    }

    // A long run of spaces still collapses to one space (eight halving passes),
    // which is far beyond any realistic status value.
    const longRun = `${" ".repeat(200)}Partially${" ".repeat(200)}Refunded${" ".repeat(200)}`;
    const longRow = await get(database, `SELECT ${statusKeySql("v")} AS status_key FROM (SELECT ? AS status) v`, [longRun]);
    assert.equal(longRow.status_key, "partially refunded");
    assert.equal(/\s{2}/.test(longRow.status_key), false, "no doubled space survives canonicalisation");

    // Unknown statuses keep their words instead of losing spaces, and genuinely
    // different statuses never merge.
    assert.equal(statusKey("on_hold"), "on hold");
    assert.equal(statusKey("On   Hold"), "on hold");
    assert.equal(statusLabel("on_hold"), "On hold");
    assert.equal(statusLabel(""), "Unknown");
    const placed = await get(database, `SELECT ${statusKeySql("v")} AS status_key FROM (SELECT 'placed' AS status) v`);
    const packed = await get(database, `SELECT ${statusKeySql("v")} AS status_key FROM (SELECT 'packed' AS status) v`);
    assert.notEqual(placed.status_key, packed.status_key);
  } finally {
    await database.closeAsync().catch(() => {});
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("M9.2 keeps every excluded status variant out of totals, rankings, charts and activity", async t => {
  await db.ready;
  const { api, database } = await makeHarness(t);
  const farmer = await makeFarmer(api, database, "M9.2 Status Farmer");
  const customer = await signup(api, "M9.2 Status Customer");
  const wheat = await makeProduct(database, farmer.user.id, "M9.2 Status Wheat", 10);

  // Two genuinely eligible orders: one Placed (2 units) and one Delivered (1 unit).
  await addOrder(database, customer.user.id, [{ productId: wheat, name: "M9.2 Status Wheat", price: 10, qty: 2 }], { status: "Placed", days: 4 });
  await addOrder(database, customer.user.id, [{ productId: wheat, name: "M9.2 Status Wheat", price: 10, qty: 1 }], { status: "Delivered", days: 3 });
  // Every excluded variant carries 3 units, so a single leak would triple the
  // expected units and sales value instead of hiding inside rounding.
  for (const status of EXCLUDED_VARIANTS) {
    await addOrder(database, customer.user.id, [{ productId: wheat, name: "M9.2 Status Wheat", price: 10, qty: 3 }], { status, days: 2 });
  }

  const summary = await api.request("/farmer/analytics/summary?period=30d", { token: farmer.accessToken });
  assert.equal(summary.status, 200, JSON.stringify(summary.data));
  assert.deepEqual(summary.data.totals, { orders: 2, salesValue: 30, units: 3, averageOrderValue: 15 }, "only the Placed and Delivered orders count");
  assert.equal(summary.data.excludedOrders, EXCLUDED_VARIANTS.length, "every excluded variant is recognised");
  assert.equal(summary.data.excludedOrders + summary.data.totals.orders, 2 + EXCLUDED_VARIANTS.length);
  assert.equal(summary.data.malformedLines, 0);
  assert.equal(summary.data.bestSeller.name, "M9.2 Status Wheat");
  assert.equal(summary.data.bestSeller.units, 3, "the best seller ignores every excluded variant");
  assert.equal(summary.data.bestSeller.salesValue, 30);
  assert.equal(summary.data.bestSeller.orderCount, 2);

  const sales = await api.request("/farmer/analytics/sales?period=30d", { token: farmer.accessToken });
  assert.equal(sales.status, 200);
  assert.equal(sales.data.totals.units, 3);
  assert.equal(sales.data.totals.salesValue, 30);
  assert.equal(sales.data.series.reduce((sum, row) => sum + row.units, 0), 3, "no excluded unit reaches the daily series");
  assert.equal(Math.round(sales.data.series.reduce((sum, row) => sum + row.salesValue, 0) * 100) / 100, 30);

  const orders = await api.request("/farmer/analytics/orders?period=30d", { token: farmer.accessToken });
  assert.equal(orders.status, 200);
  assert.equal(orders.data.totals.orders, 2);
  assert.equal(orders.data.totals.units, 3);
  assert.equal(orders.data.series.reduce((sum, row) => sum + row.orders, 0), 2);
  // One category per semantic status: four partial-refund variants, four payment
  // failures and four cancelled spellings must each collapse into a single row.
  assert.deepEqual(
    Object.fromEntries(orders.data.statuses.map(row => [row.status, row.count])),
    { Delivered: 1, "Partially refunded": 4, "Payment failed": 4, Placed: 1, Cancelled: 4 },
  );
  const labels = orders.data.statuses.map(row => row.status);
  assert.equal(new Set(labels).size, labels.length, "the status chart never shows two rows with the same label");
  assert.deepEqual(orders.data.statuses.filter(row => row.status === "Cancelled").map(row => row.key), ["canceled"], "cancelled and canceled share one key");
  for (const label of labels) {
    assert.equal(/[A-Z]/.test(label.charAt(0)), true, `${label} is readable`);
    assert.equal(label.includes("_"), false, `${label} is not an internal key`);
    assert.equal(/\s{2}/.test(label), false, `${label} has no doubled spaces`);
  }

  const products = await api.request("/farmer/analytics/products?period=30d", { token: farmer.accessToken });
  assert.equal(products.status, 200);
  assert.equal(products.data.totals.units, 3);
  assert.equal(products.data.totals.salesValue, 30);
  assert.equal(products.data.totals.orderCount, 2);
  assert.equal(products.data.products.length, 1);
  assert.equal(products.data.products[0].units, 3);
  assert.equal(products.data.products[0].salesValue, 30);
  assert.equal(products.data.products[0].orderCount, 2);
  assert.equal(products.data.charts.byQuantity.length, 1);
  assert.equal(products.data.charts.byQuantity[0].units, 3, "no excluded unit reaches the quantity chart");
  assert.equal(products.data.charts.byValue[0].salesValue, 30, "no excluded value reaches the sales-value chart");

  const activity = await api.request("/farmer/analytics/activity?period=30d&limit=20", { token: farmer.accessToken });
  assert.equal(activity.status, 200);
  assert.equal(activity.data.orders.length, 2 + EXCLUDED_VARIANTS.length, "activity still lists the excluded orders");
  assert.equal(activity.data.orders.filter(order => order.eligible).length, 2);
  assert.equal(activity.data.orders.filter(order => !order.eligible).length, EXCLUDED_VARIANTS.length);
  assert.equal(activity.data.orders.filter(order => order.eligible).reduce((sum, order) => sum + order.units, 0), 3);
  const activityStatuses = new Set(activity.data.orders.map(order => order.status));
  for (const status of activityStatuses) {
    assert.equal(/[A-Z]/.test(status.charAt(0)), true, `${status} must be a display label`);
    assert.equal(status.includes("_"), false);
  }
  assert.equal(activityStatuses.has("Cancelled"), true);
  assert.equal(activityStatuses.has("Partially refunded"), true);
  assert.equal(activityStatuses.has("Payment failed"), true);
});

test("M9.2 sends Cache-Control: no-store for 401, 403, 429 and 200 on all five endpoints", async t => {
  await db.ready;
  // A limiter that allows exactly five requests lets each endpoint answer once
  // before the sixth request is throttled.
  const { api, database } = await makeHarness(t, {
    farmerAnalyticsLimit: createWriteLimiter({ name: "farmer analytics", max: 5, windowMs: 60000, maxBuckets: 100 }),
  });
  const farmer = await makeFarmer(api, database, "M9.2 Cache Farmer");
  const customer = await signup(api, "M9.2 Cache Customer");
  const admin = await signup(api, "M9.2 Cache Admin");
  await run(database, "UPDATE users SET role='admin', is_admin=1 WHERE id=?", [admin.user.id]);

  const routes = ["summary", "sales", "orders", "products", "activity"];
  const cacheControl = response => response.headers.get("cache-control");

  for (const route of routes) {
    const anonymous = await api.request(`/farmer/analytics/${route}`);
    assert.equal(anonymous.status, 401, `${route} must reject anonymous callers`);
    assert.equal(cacheControl(anonymous), "no-store", `${route} 401 must be uncacheable`);

    const asCustomer = await api.request(`/farmer/analytics/${route}`, { token: customer.accessToken });
    assert.equal(asCustomer.status, 403, `${route} must reject customers`);
    assert.equal(cacheControl(asCustomer), "no-store", `${route} 403 (customer) must be uncacheable`);

    const asAdmin = await api.request(`/farmer/analytics/${route}`, { token: admin.accessToken });
    assert.equal(asAdmin.status, 403, `${route} must reject admins`);
    assert.equal(cacheControl(asAdmin), "no-store", `${route} 403 (admin) must be uncacheable`);
  }

  // Five successful farmer reads exhaust the limiter.
  for (const route of routes) {
    const ok = await api.request(`/farmer/analytics/${route}?period=30d`, { token: farmer.accessToken });
    assert.equal(ok.status, 200, `${route} must succeed for a farmer: ${JSON.stringify(ok.data)}`);
    assert.equal(cacheControl(ok), "no-store", `${route} 200 must be uncacheable`);
    assert.equal(ok.data.period, "30d");
  }

  for (const route of routes) {
    const limited = await api.request(`/farmer/analytics/${route}?period=30d`, { token: farmer.accessToken });
    assert.equal(limited.status, 429, `${route} must be rate limited`);
    assert.equal(cacheControl(limited), "no-store", `${route} 429 must be uncacheable`);
    assert.equal(limited.headers.get("retry-after") !== null, true);
    // Error responses carry no analytics payload.
    assert.deepEqual(Object.keys(limited.data), ["error"]);
  }
});

test("M9.2 reports internally consistent pagination metadata at every boundary", async t => {
  await db.ready;
  const { api, database } = await makeHarness(t);
  const farmer = await makeFarmer(api, database, "M9.2 Page Farmer");
  const single = await makeFarmer(api, database, "M9.2 Single Farmer");
  const empty = await makeFarmer(api, database, "M9.2 Empty Farmer");
  const customer = await signup(api, "M9.2 Page Customer");

  const alpha = await makeProduct(database, farmer.user.id, "M9.2 Alpha", 10);
  await makeProduct(database, farmer.user.id, "M9.2 Bravo", 10);
  await makeProduct(database, farmer.user.id, "M9.2 Charlie", 10);
  await addOrder(database, customer.user.id, [{ productId: alpha, name: "M9.2 Alpha", price: 10, qty: 2 }], { days: 2 });
  await makeProduct(database, single.user.id, "M9.2 Only Listing", 10);

  const page = async (token, query) => {
    const response = await api.request(`/farmer/analytics/products?period=30d${query}`, { token });
    assert.equal(response.status, 200, JSON.stringify(response.data));
    return response.data;
  };
  const assertPage = (data, expected, label) => {
    assert.deepEqual(data.page, expected, label);
    if (data.page.showingTo === 0) {
      assert.equal(data.products.length, 0, `${label}: an empty range must mean an empty page`);
    } else {
      assert.equal(data.products.length, data.page.showingTo - data.page.showingFrom + 1, `${label}: the range matches the rows returned`);
      assert.equal(data.page.showingFrom <= data.page.showingTo, true, `${label}: the range is never inverted`);
    }
  };

  // Normal first page.
  assertPage(await page(farmer.accessToken, "&limit=2&offset=0"),
    { offset: 0, limit: 2, total: 3, totalPages: 2, hasMore: true, hasPrevious: false, showingFrom: 1, showingTo: 2 },
    "first page");
  // Last partial page.
  assertPage(await page(farmer.accessToken, "&limit=2&offset=2"),
    { offset: 2, limit: 2, total: 3, totalPages: 2, hasMore: false, hasPrevious: true, showingFrom: 3, showingTo: 3 },
    "last partial page");
  // Offset equal to the total: an empty page, never "4–3".
  assertPage(await page(farmer.accessToken, "&limit=2&offset=3"),
    { offset: 3, limit: 2, total: 3, totalPages: 2, hasMore: false, hasPrevious: true, showingFrom: 0, showingTo: 0 },
    "offset equal to total");
  // Offset beyond the total.
  assertPage(await page(farmer.accessToken, "&limit=2&offset=4"),
    { offset: 4, limit: 2, total: 3, totalPages: 2, hasMore: false, hasPrevious: true, showingFrom: 0, showingTo: 0 },
    "offset beyond total");
  // Maximum accepted offset is still a valid empty page.
  const maximum = await page(farmer.accessToken, "&offset=1000000");
  assertPage(maximum,
    { offset: 1000000, limit: 50, total: 3, totalPages: 1, hasMore: false, hasPrevious: true, showingFrom: 0, showingTo: 0 },
    "maximum offset");
  assert.deepEqual(maximum.products, []);
  // One large page holds the whole collection.
  assertPage(await page(farmer.accessToken, "&limit=5&offset=0"),
    { offset: 0, limit: 5, total: 3, totalPages: 1, hasMore: false, hasPrevious: false, showingFrom: 1, showingTo: 3 },
    "single page");
  // One-product collection.
  assertPage(await page(single.accessToken, ""),
    { offset: 0, limit: 50, total: 1, totalPages: 1, hasMore: false, hasPrevious: false, showingFrom: 1, showingTo: 1 },
    "one-product collection");
  // Empty collection at offset 0.
  const emptyFirst = await page(empty.accessToken, "");
  assertPage(emptyFirst,
    { offset: 0, limit: 50, total: 0, totalPages: 0, hasMore: false, hasPrevious: false, showingFrom: 0, showingTo: 0 },
    "empty collection");
  assert.deepEqual(emptyFirst.products, []);
  // An empty collection with a non-zero offset stays consistent too: an empty
  // collection has no page to move between, so neither direction is offered
  // (M9.3 tightened `hasPrevious` for this case).
  assertPage(await page(empty.accessToken, "&offset=25"),
    { offset: 25, limit: 50, total: 0, totalPages: 0, hasMore: false, hasPrevious: false, showingFrom: 0, showingTo: 0 },
    "empty collection with offset");

  // Validation and the maximum limit are unchanged.
  assert.equal((await api.request("/farmer/analytics/products?offset=1000001", { token: farmer.accessToken })).status, 400);
  assert.equal((await api.request("/farmer/analytics/products?offset=-1", { token: farmer.accessToken })).status, 400);
  assert.equal((await api.request("/farmer/analytics/products?offset=1.5", { token: farmer.accessToken })).status, 400);
  assert.equal((await api.request("/farmer/analytics/products?limit=101", { token: farmer.accessToken })).status, 400);
  const maximumLimit = await page(farmer.accessToken, "&limit=100&offset=0");
  assert.equal(maximumLimit.limit, 100);
  assert.equal(maximumLimit.page.showingTo, 3);

  // Totals and charts never depend on which page was requested.
  const first = await page(farmer.accessToken, "&limit=1&offset=0");
  const second = await page(farmer.accessToken, "&limit=1&offset=1");
  const beyond = await page(farmer.accessToken, "&limit=1&offset=9");
  assert.deepEqual(first.totals, second.totals);
  assert.deepEqual(first.totals, beyond.totals);
  assert.deepEqual(first.charts, beyond.charts);
  assert.equal(beyond.page.total, 3, "the total survives an out-of-range page");
});
