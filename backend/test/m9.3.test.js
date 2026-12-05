const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// Every M9.3 case runs against disposable databases created under the OS temp
// directory. Nothing in this file opens the workspace database.
const root = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-m93-"));
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "m93-isolated-analytics-secret-never-use-in-production-123";
process.env.DB_FILE = path.join(root, "m93.sqlite");
process.env.UPLOAD_DIR = path.join(root, "uploads");
process.env.ENV_FILE = path.join(root, "absent.env");
process.env.AUTH_RATE_LIMIT_MAX = "1000";

const db = require("../db");
const { createApp } = require("../index");
const { get, run } = require("../sqlite");
const {
  statusKey,
  statusKeySql,
  statusLabel,
  EXCLUDED_ORDER_STATUSES,
} = require("../farmerAnalytics");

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
    body: { name, email: `m93.${emailSequence}.${Date.now()}@m93.example.test`, password: "m93-test-password-123" },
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

async function makeProduct(database, farmerId, name, price, { quantity = 500 } = {}) {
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

async function makeHarness(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-m93-case-"));
  const database = db.createDatabase(path.join(directory, "case.sqlite"));
  await database.ready;
  const app = createApp({ database, secret: process.env.JWT_SECRET, allowedOrigins: ["http://localhost:5173"] });
  const api = await startServer(app);
  t.after(async () => {
    await api.close();
    await database.closeAsync().catch(() => {});
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return { api, database };
}

const spaces = count => " ".repeat(count);
const underscores = count => "_".repeat(count);

// Runs the real SQL canonicaliser and the JavaScript one over the same input and
// returns both, so every case asserts parity rather than a copy of the algorithm.
async function canonicalKeys(database, value) {
  const row = await get(database, `SELECT ${statusKeySql("v")} AS status_key FROM (SELECT ? AS status) v`, [value]);
  return { sql: row.status_key, js: statusKey(value) };
}

test("M9.3 status canonicalisation has no pass limit and SQL agrees with JavaScript at every boundary", async () => {
  await db.ready;
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-m93-key-"));
  const database = db.createDatabase(path.join(directory, "keys.sqlite"));
  await database.ready;
  try {
    const expectKey = async (value, expected, label) => {
      const keys = await canonicalKeys(database, value);
      assert.equal(keys.sql, expected, `${label}: SQL canonicalisation`);
      assert.equal(keys.js, expected, `${label}: JavaScript canonicalisation`);
      assert.equal(keys.sql, keys.js, `${label}: SQL and JavaScript must agree`);
      return keys.sql;
    };

    // Single-space and widening runs of spaces between words. The 200/256/257/
    // 512/1024 cases are the ones a fixed eight-pass collapse would get wrong;
    // each must collapse to exactly one space between the words.
    await expectKey(`Partially${spaces(1)}Refunded`, "partially refunded", "1 space");
    await expectKey(`Partially${spaces(2)}Refunded`, "partially refunded", "2 spaces");
    await expectKey(`Partially${spaces(200)}Refunded`, "partially refunded", "200 spaces");
    await expectKey(`Partially${spaces(256)}Refunded`, "partially refunded", "256 spaces");
    await expectKey(`Partially${spaces(257)}Refunded`, "partially refunded", "257 spaces");
    await expectKey(`Partially${spaces(512)}Refunded`, "partially refunded", "512 spaces");
    await expectKey(`Partially${spaces(1024)}Refunded`, "partially refunded", "1024 spaces");
    // Far beyond any realistic status, still exact: no pass count is involved.
    await expectKey(`Partially${spaces(8192)}Refunded`, "partially refunded", "8192 spaces");

    // Pure runs trim away completely, whatever their length.
    for (const count of [1, 2, 200, 256, 257, 512, 1024]) {
      await expectKey(spaces(count), "", `${count} spaces only`);
    }

    // 256 spaces followed by one underscore, and 257 underscores: underscores are
    // spaces, so both are whitespace-only and canonicalise to the empty key.
    await expectKey(`${spaces(256)}_`, "", "256 spaces then underscore");
    await expectKey(underscores(257), "", "257 underscores");
    await expectKey(underscores(3), "", "3 underscores");

    // Mixed whitespace kinds are folded before collapsing, so a tab or a CRLF pair
    // between long runs of spaces still leaves a single space.
    await expectKey(`${spaces(200)}\t${spaces(200)}`, "", "200 spaces, tab, 200 spaces");
    await expectKey(`Partially${spaces(300)}\t${spaces(300)}Refunded`, "partially refunded", "tab between long runs");
    await expectKey(`Payment${spaces(256)}\r\n${spaces(256)}Failed`, "payment failed", "CRLF between long runs");
    await expectKey(`Payment${spaces(257)}\n${spaces(257)}Failed`, "payment failed", "LF between long runs");
    await expectKey(`Partially${underscores(257)}Refunded`, "partially refunded", "257 underscores between words");
    await expectKey(`Partially\t\r\n\v\f_${underscores(300)}Refunded`, "partially refunded", "mixed whitespace and underscores");

    // Leading and trailing whitespace of every ASCII kind, plus padding around a
    // long internal run.
    await expectKey(`   Placed   `, "placed", "leading and trailing spaces");
    await expectKey("\t\n Placed \r\n\v\f", "placed", "leading and trailing mixed whitespace");
    await expectKey(`${spaces(512)}Delivered${spaces(512)}`, "delivered", "long padding");

    // Valid statuses keep their words.
    await expectKey("Placed", "placed", "Placed");
    await expectKey("PLACED", "placed", "PLACED");
    await expectKey("Out for delivery", "out for delivery", "unknown but valid status");
    await expectKey("out_for_delivery", "out for delivery", "underscored unknown status");
    await expectKey("out   __   for delivery", "out for delivery", "underscores and spaces");

    // Both spellings of cancelled fold onto one key, with one label.
    for (const variant of ["Cancelled", "cancelled", "CANCELLED", "cAnCeLlEd", "canceled", "CANCELED", `  ${spaces(257)}cancelled  `]) {
      await expectKey(variant, "canceled", `cancelled alias ${JSON.stringify(variant)}`);
      assert.equal(statusLabel(variant), "Cancelled");
    }

    // Near misses stay distinct from the excluded statuses and from each other.
    const nearMisses = [
      ["payment failedx", "payment failedx"],
      ["payment failure", "payment failure"],
      ["partially refundedx", "partially refundedx"],
      ["partially refund", "partially refund"],
      ["refundedx", "refundedx"],
      ["refund pendingx", "refund pendingx"],
      ["failedx", "failedx"],
      ["voidedx", "voidedx"],
      ["cancelledx", "cancelledx"],
      ["canceledx", "canceledx"],
      ["not refunded", "not refunded"],
      ["unfailed", "unfailed"],
    ];
    for (const [value, expected] of nearMisses) {
      const key = await expectKey(value, expected, `near miss ${value}`);
      assert.equal(EXCLUDED_ORDER_STATUSES.includes(key), false, `${value} must stay eligible`);
    }
    const distinct = new Set();
    for (const [value] of nearMisses) distinct.add(await canonicalKeys(database, value).then(keys => keys.sql));
    assert.equal(distinct.size, nearMisses.length, "every near miss keeps its own key");

    // Non-ASCII characters are deliberately left alone by both implementations:
    // SQLite's trim()/lower() are ASCII-only, so JavaScript must not use Unicode
    // trim() or toLowerCase() and silently produce a different key.
    const nbsp = "\u00a0";
    const unicodeKeys = await canonicalKeys(database, `${nbsp}${nbsp}Placed${nbsp}${nbsp}`);
    assert.equal(unicodeKeys.sql, unicodeKeys.js, "non-ASCII padding must canonicalise identically");
    assert.equal(unicodeKeys.sql, `${nbsp}${nbsp}placed${nbsp}${nbsp}`, "non-ASCII padding is preserved by both");
    const dotted = await canonicalKeys(database, "PLACED\u0130");
    assert.equal(dotted.sql, dotted.js, "non-ASCII letters must canonicalise identically");

    // Every excluded status, in long-whitespace form, is recognised by the deny
    // list itself: the canonical key is compared, not a fixed number of passes.
    const denyMarks = EXCLUDED_ORDER_STATUSES.map(() => "?").join(",");
    const longVariants = [
      `${spaces(1024)}Partially${spaces(1024)}Refunded`,
      `${spaces(512)}payment${spaces(512)}failed`,
      `${spaces(256)}\t${spaces(256)}refund${spaces(256)}pending`,
      `${spaces(1024)}refunded`,
      `${spaces(1024)}failed`,
      `${spaces(1024)}voided`,
      `${spaces(1024)}cancelled`,
      `${spaces(1024)}canceled`,
    ];
    for (const variant of longVariants) {
      const row = await get(database, `SELECT (${statusKeySql("v")}) IN (${denyMarks}) AS excluded FROM (SELECT ? AS status) v`,
        [...EXCLUDED_ORDER_STATUSES, variant]);
      assert.equal(Number(row.excluded), 1, `${JSON.stringify(variant.slice(0, 24))}… must be excluded`);
    }
  } finally {
    await database.closeAsync().catch(() => {});
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("M9.3 long-whitespace excluded statuses never inflate any of the five endpoints", async t => {
  await db.ready;
  const { api, database } = await makeHarness(t);
  const farmer = await makeFarmer(api, database, "M9.3 Financial Farmer");
  const customer = await signup(api, "M9.3 Financial Customer");
  const wheat = await makeProduct(database, farmer.user.id, "M9.3 Wheat", 10);
  const barley = await makeProduct(database, farmer.user.id, "M9.3 Barley", 10);

  // Eligible lines: 2 + 1 units of wheat at 10, plus a near-miss status that must
  // stay eligible (7 units), so a wrongly excluded near miss is visible as well as
  // a wrongly included refund.
  await addOrder(database, customer.user.id, [{ productId: wheat, name: "M9.3 Wheat", price: 10, qty: 2 }], { status: "Placed", days: 5 });
  await addOrder(database, customer.user.id, [{ productId: wheat, name: "M9.3 Wheat", price: 10, qty: 1 }], { status: "Delivered", days: 4 });
  await addOrder(database, customer.user.id, [{ productId: wheat, name: "M9.3 Wheat", price: 10, qty: 7 }], { status: "payment failedx", days: 3 });

  // Excluded lines: 5 units of wheat each, written with the whitespace shapes that
  // eight fixed collapse passes could not normalise.
  const excludedFixtures = [
    [`${spaces(1024)}Partially${spaces(1024)}Refunded`, "Partially refunded"],
    [`${spaces(200)}\t${spaces(200)}payment${spaces(200)}failed`, "Payment failed"],
    [`${" \t\r\n".repeat(200)}refunded`, "Refunded"],
    [`${spaces(512)}cancelled${spaces(512)}`, "Cancelled"],
  ];
  for (const [status] of excludedFixtures) {
    await addOrder(database, customer.user.id, [{ productId: wheat, name: "M9.3 Wheat", price: 10, qty: 5 }], { status, days: 2 });
  }
  // A product sold only through an excluded order: it must not be ranked, charted
  // or credited, but it must still be listed with zero figures.
  await addOrder(database, customer.user.id, [{ productId: barley, name: "M9.3 Barley", price: 10, qty: 9 }], { status: `${spaces(1024)}refunded`, days: 1 });

  const excludedCount = excludedFixtures.length + 1;
  const summary = await api.request("/farmer/analytics/summary?period=30d", { token: farmer.accessToken });
  assert.equal(summary.status, 200, JSON.stringify(summary.data));
  assert.deepEqual(summary.data.totals, { orders: 3, salesValue: 100, units: 10, averageOrderValue: 33.33 },
    "eligible counts, units and value exclude every long-whitespace refund");
  assert.equal(summary.data.excludedOrders, excludedCount, "every malformed excluded status is recognised");
  assert.equal(summary.data.malformedLines, 0);
  assert.equal(summary.data.bestSeller.name, "M9.3 Wheat");
  assert.equal(summary.data.bestSeller.units, 10);
  assert.equal(summary.data.bestSeller.salesValue, 100);
  assert.equal(summary.data.bestSeller.orderCount, 3);

  const sales = await api.request("/farmer/analytics/sales?period=30d", { token: farmer.accessToken });
  assert.equal(sales.status, 200, JSON.stringify(sales.data));
  assert.equal(sales.data.totals.units, 10);
  assert.equal(sales.data.totals.salesValue, 100);
  assert.equal(sales.data.series.reduce((sum, row) => sum + row.units, 0), 10, "no excluded unit reaches the sales series");
  assert.equal(Math.round(sales.data.series.reduce((sum, row) => sum + row.salesValue, 0) * 100) / 100, 100);

  const orders = await api.request("/farmer/analytics/orders?period=30d", { token: farmer.accessToken });
  assert.equal(orders.status, 200, JSON.stringify(orders.data));
  assert.equal(orders.data.totals.orders, 3);
  assert.equal(orders.data.totals.units, 10);
  assert.equal(orders.data.series.reduce((sum, row) => sum + row.orders, 0), 3);
  assert.deepEqual(
    Object.fromEntries(orders.data.statuses.map(row => [row.status, row.count])),
    {
      Placed: 1,
      Delivered: 1,
      "Payment failedx": 1,
      "Partially refunded": 1,
      "Payment failed": 1,
      // Two refunded orders: the wheat one with mixed whitespace and the
      // barley-only one padded with 1,024 spaces.
      Refunded: 2,
      Cancelled: 1,
    },
    "long-whitespace variants share the label of their canonical status without merging near misses",
  );
  const labelKeys = orders.data.statuses.map(row => row.key);
  assert.equal(new Set(labelKeys).size, labelKeys.length, "one canonical key per status row");
  for (const row of orders.data.statuses) {
    assert.equal(/\s{2}/.test(row.key), false, `${row.key} has no doubled space`);
    assert.equal(row.status.includes("_"), false, `${row.status} is a display label`);
  }

  const products = await api.request("/farmer/analytics/products?period=30d", { token: farmer.accessToken });
  assert.equal(products.status, 200, JSON.stringify(products.data));
  assert.equal(products.data.totals.units, 10);
  assert.equal(products.data.totals.salesValue, 100);
  assert.equal(products.data.totals.orderCount, 3);
  assert.equal(products.data.totals.productsWithSales, 1, "the refunded-only product has no eligible sale");
  const wheatRow = products.data.products.find(row => row.name === "M9.3 Wheat");
  const barleyRow = products.data.products.find(row => row.name === "M9.3 Barley");
  assert.ok(wheatRow);
  assert.ok(barleyRow, "a listed product with no eligible sale is still listed");
  assert.deepEqual({ units: wheatRow.units, salesValue: wheatRow.salesValue, orderCount: wheatRow.orderCount }, { units: 10, salesValue: 100, orderCount: 3 });
  assert.deepEqual({ units: barleyRow.units, salesValue: barleyRow.salesValue, orderCount: barleyRow.orderCount }, { units: 0, salesValue: 0, orderCount: 0 },
    "an excluded-only product is neither ranked nor credited");
  assert.deepEqual(products.data.charts.byQuantity.map(row => row.name), ["M9.3 Wheat"]);
  assert.equal(products.data.charts.byQuantity[0].units, 10);
  assert.deepEqual(products.data.charts.byValue.map(row => row.name), ["M9.3 Wheat"]);
  assert.equal(products.data.charts.byValue[0].salesValue, 100);

  const activity = await api.request("/farmer/analytics/activity?period=30d&limit=20", { token: farmer.accessToken });
  assert.equal(activity.status, 200, JSON.stringify(activity.data));
  assert.equal(activity.data.orders.length, 3 + excludedCount, "activity still lists every order");
  const eligible = activity.data.orders.filter(order => order.eligible);
  const ineligible = activity.data.orders.filter(order => !order.eligible);
  assert.equal(eligible.length, 3);
  assert.equal(ineligible.length, excludedCount);
  assert.equal(eligible.reduce((sum, order) => sum + order.units, 0), 10);
  const activityLabels = new Set(activity.data.orders.map(order => order.status));
  for (const expected of ["Payment failedx", "Partially refunded", "Payment failed", "Refunded", "Cancelled"]) {
    assert.equal(activityLabels.has(expected), true, `activity shows ${expected}`);
  }
});

test("M9.3 an empty product collection reports a fully empty page at every offset", async t => {
  await db.ready;
  const { api, database } = await makeHarness(t);
  const empty = await makeFarmer(api, database, "M9.3 Empty Farmer");
  const populated = await makeFarmer(api, database, "M9.3 Populated Farmer");
  const customer = await signup(api, "M9.3 Page Customer");

  const first = await makeProduct(database, populated.user.id, "M9.3 Page Alpha", 10);
  await makeProduct(database, populated.user.id, "M9.3 Page Bravo", 10);
  await makeProduct(database, populated.user.id, "M9.3 Page Charlie", 10);
  await addOrder(database, customer.user.id, [{ productId: first, name: "M9.3 Page Alpha", price: 10, qty: 2 }], { days: 2 });

  const page = async (token, query) => {
    const response = await api.request(`/farmer/analytics/products?period=30d${query}`, { token });
    assert.equal(response.status, 200, JSON.stringify(response.data));
    return response.data;
  };

  const emptyPage = { offset: 0, limit: 50, total: 0, totalPages: 0, hasMore: false, hasPrevious: false, showingFrom: 0, showingTo: 0 };
  for (const offset of [0, 25, 1000000]) {
    const data = await page(empty.accessToken, `&offset=${offset}`);
    assert.deepEqual(data.page, { ...emptyPage, offset }, `empty collection at offset ${offset}`);
    assert.deepEqual(data.products, [], `empty collection at offset ${offset} returns no rows`);
    assert.equal(data.page.hasPrevious, false, "an empty collection has no previous page");
    assert.equal(data.page.hasMore, false, "an empty collection has no next page");
    assert.equal(data.page.showingFrom, 0);
    assert.equal(data.page.showingTo, 0);
    assert.equal(data.page.totalPages, 0);
  }

  // Non-empty behaviour is unchanged, including an out-of-range offset.
  assert.deepEqual((await page(populated.accessToken, "&limit=2&offset=0")).page,
    { offset: 0, limit: 2, total: 3, totalPages: 2, hasMore: true, hasPrevious: false, showingFrom: 1, showingTo: 2 });
  assert.deepEqual((await page(populated.accessToken, "&limit=2&offset=2")).page,
    { offset: 2, limit: 2, total: 3, totalPages: 2, hasMore: false, hasPrevious: true, showingFrom: 3, showingTo: 3 });
  assert.deepEqual((await page(populated.accessToken, "&limit=2&offset=3")).page,
    { offset: 3, limit: 2, total: 3, totalPages: 2, hasMore: false, hasPrevious: true, showingFrom: 0, showingTo: 0 });
  assert.deepEqual((await page(populated.accessToken, "&limit=2&offset=4")).page,
    { offset: 4, limit: 2, total: 3, totalPages: 2, hasMore: false, hasPrevious: true, showingFrom: 0, showingTo: 0 });
  assert.deepEqual((await page(populated.accessToken, "&offset=1000000")).page,
    { offset: 1000000, limit: 50, total: 3, totalPages: 1, hasMore: false, hasPrevious: true, showingFrom: 0, showingTo: 0 });
  const full = await page(populated.accessToken, "&limit=5&offset=0");
  assert.deepEqual(full.page, { offset: 0, limit: 5, total: 3, totalPages: 1, hasMore: false, hasPrevious: false, showingFrom: 1, showingTo: 3 });
  assert.equal(full.products.length, 3);
});

test("M9.3 canonicalisation and the five endpoints stay correct across a realistic order volume", async t => {
  await db.ready;
  const { api, database } = await makeHarness(t);
  const farmer = await makeFarmer(api, database, "M9.3 Volume Farmer");
  const customer = await signup(api, "M9.3 Volume Customer");
  const wheat = await makeProduct(database, farmer.user.id, "M9.3 Volume Wheat", 10, { quantity: 5000 });

  // 600 orders: 300 eligible (1 unit each) and 300 excluded with long whitespace
  // runs, over several days so the series, rankings and activity all have work.
  const eligibleOrders = 300;
  const excludedOrders = 300;
  for (let index = 0; index < eligibleOrders; index += 1) {
    await addOrder(database, customer.user.id, [{ productId: wheat, name: "M9.3 Volume Wheat", price: 10, qty: 1 }],
      { status: index % 2 === 0 ? "Placed" : "Delivered", days: (index % 20) + 1 });
  }
  for (let index = 0; index < excludedOrders; index += 1) {
    const padding = spaces(256 + (index % 3) * 256);
    await addOrder(database, customer.user.id, [{ productId: wheat, name: "M9.3 Volume Wheat", price: 10, qty: 4 }],
      { status: `${padding}Partially${padding}Refunded`, days: (index % 20) + 1 });
  }

  const started = process.hrtime.bigint();
  const summary = await api.request("/farmer/analytics/summary?period=30d", { token: farmer.accessToken });
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
  assert.equal(summary.status, 200, JSON.stringify(summary.data));
  assert.equal(summary.data.totals.orders, eligibleOrders);
  assert.equal(summary.data.totals.units, eligibleOrders);
  assert.equal(summary.data.totals.salesValue, eligibleOrders * 10);
  assert.equal(summary.data.excludedOrders, excludedOrders);
  assert.equal(summary.data.bestSeller.units, eligibleOrders);
  t.diagnostic(`summary over 600 orders (${excludedOrders} with 256–768-space statuses) took ${elapsedMs.toFixed(1)} ms`);
  assert.ok(elapsedMs < 10000, `summary should stay well under 10 s, took ${elapsedMs.toFixed(1)} ms`);

  const [sales, orders, products] = await Promise.all([
    api.request("/farmer/analytics/sales?period=30d", { token: farmer.accessToken }),
    api.request("/farmer/analytics/orders?period=30d&limit=20", { token: farmer.accessToken }),
    api.request("/farmer/analytics/products?period=30d", { token: farmer.accessToken }),
  ]);
  assert.equal(sales.data.totals.units, eligibleOrders);
  assert.equal(sales.data.series.reduce((sum, row) => sum + row.units, 0), eligibleOrders);
  assert.equal(orders.data.totals.orders, eligibleOrders);
  assert.equal(orders.data.series.reduce((sum, row) => sum + row.orders, 0), eligibleOrders);
  assert.deepEqual(Object.fromEntries(orders.data.statuses.map(row => [row.status, row.count])),
    { Placed: 150, Delivered: 150, "Partially refunded": excludedOrders });
  assert.equal(products.data.totals.units, eligibleOrders);
  assert.equal(products.data.totals.orderCount, eligibleOrders);
  assert.equal(products.data.charts.byQuantity[0].units, eligibleOrders);
});
