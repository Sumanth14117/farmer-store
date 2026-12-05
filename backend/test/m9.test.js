const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-m9-"));
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "m9-isolated-analytics-secret-never-use-in-production-123";
process.env.DB_FILE = path.join(root, "m9.sqlite");
process.env.UPLOAD_DIR = path.join(root, "uploads");
process.env.ENV_FILE = path.join(root, "absent.env");
process.env.AUTH_RATE_LIMIT_MAX = "1000";

const db = require("../db");
const { createApp } = require("../index");
const { all, get, run } = require("../sqlite");
const {
  buildRange,
  statusKey,
  statusLabel,
  resolveProductName,
} = require("../farmerAnalytics");

async function startServer(app) {
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  return {
    server,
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
    body: { name, email: `m9.${emailSequence}.${Date.now()}@m9.example.test`, password: "m9-test-password-123" },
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

async function makeProduct(database, farmerId, name, price, { quantity = 50, available = 1, status = "approved", archived = false } = {}) {
  const category = await categoryId(database);
  const inserted = await run(database, `INSERT INTO products(owner_user_id,name,normalized_name,description,price,price_minor,unit,normalized_unit,quantity,available,approval_status,category_id,archived_at,updated_at)
    VALUES(?,?,?,'',?,?,'kg','kg',?,?,?,?,?,CURRENT_TIMESTAMP)`,
  [farmerId, name, name.toLowerCase(), price, Math.round(price * 100), quantity, available, status, category, archived ? "2026-01-01 00:00:00" : null]);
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
function startOfUtcToday() {
  const now = new Date();
  return sqlUtc(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())));
}
function nextUtcMidnight() {
  const now = new Date();
  return sqlUtc(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) + 86400000));
}
function afterNextMidnight(hours = 12) {
  const now = new Date();
  return sqlUtc(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) + 86400000 + hours * 3600000));
}

const ADDRESS = { name: "Private Customer Name", phone: "9999999999", street: "1 Secret Street", city: "Mysuru", pincode: "570001" };

async function addOrder(database, customerId, items, { status = "Placed", days = 1, createdAt, rawItems } = {}) {
  const lined = items.map(item => ({ productId: item.productId, name: item.name || "Item", price: item.price, qty: item.qty }));
  const total = lined.reduce((sum, item) => sum + (Number(item.price) || 0) * (Number(item.qty) || 0), 0);
  // Realised-revenue fixtures are paid, non-legacy orders (M1.1.3 order lifecycle).
  const inserted = await run(database, "INSERT INTO orders(user_id,items,total,status,payment_status,address,created_at) VALUES(?,?,?,?,'paid',?,?)",
    [customerId, rawItems ?? JSON.stringify(lined), total, status, JSON.stringify(ADDRESS), createdAt ?? utcDaysAgo(days)]);
  return inserted.lastID;
}

async function makeHarness(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-m9-case-"));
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

test("M9 analytics requires an authenticated farmer and never crosses farmer boundaries", async t => {
  await db.ready;
  const { api, database } = await makeHarness(t);
  const farmerA = await makeFarmer(api, database, "M9 Farmer A");
  const farmerB = await makeFarmer(api, database, "M9 Farmer B");
  const customer = await signup(api, "M9 Customer");
  const admin = await signup(api, "M9 Admin");
  await run(database, "UPDATE users SET role='admin', is_admin=1 WHERE id=?", [admin.user.id]);

  const productA = await makeProduct(database, farmerA.user.id, "M9 Secret Apples", 20);
  const productB = await makeProduct(database, farmerB.user.id, "M9 B Pears", 50);
  const orderA = await addOrder(database, customer.user.id, [{ productId: productA, name: "M9 Secret Apples", price: 20, qty: 3 }]);
  await addOrder(database, customer.user.id, [{ productId: productB, name: "M9 B Pears", price: 50, qty: 2 }]);

  // Unauthenticated and non-farmer callers are rejected before any query runs.
  assert.equal((await api.request("/farmer/analytics/summary")).status, 401);
  assert.equal((await api.request("/farmer/analytics/summary", { token: customer.accessToken })).status, 403);
  assert.equal((await api.request("/farmer/analytics/summary", { token: admin.accessToken })).status, 403);
  for (const route of ["sales", "orders", "products", "activity"]) {
    assert.equal((await api.request(`/farmer/analytics/${route}`, { token: customer.accessToken })).status, 403, `${route} must reject customers`);
    assert.equal((await api.request(`/farmer/analytics/${route}`, { token: admin.accessToken })).status, 403, `${route} must reject admins`);
  }

  const a = await api.request("/farmer/analytics/summary?period=30d", { token: farmerA.accessToken });
  assert.equal(a.status, 200, JSON.stringify(a.data));
  assert.equal(a.headers.get("cache-control"), "no-store", "per-farmer analytics must not be cached");
  assert.equal(a.data.totals.orders, 1);
  assert.equal(a.data.totals.units, 3);
  assert.equal(a.data.totals.salesValue, 60);
  assert.equal(a.data.bestSeller.name, "M9 Secret Apples");

  // A client-supplied farmer id is ignored; identity comes from the session only.
  const spoofed = await api.request(`/farmer/analytics/summary?period=30d&farmerId=${farmerB.user.id}&owner_user_id=${farmerB.user.id}`, { token: farmerA.accessToken });
  assert.equal(spoofed.status, 200);
  assert.equal(spoofed.data.totals.salesValue, 60);
  assert.equal(spoofed.data.bestSeller.name, "M9 Secret Apples");

  const b = await api.request("/farmer/analytics/summary?period=30d", { token: farmerB.accessToken });
  assert.equal(b.status, 200);
  assert.equal(b.data.totals.salesValue, 100);
  assert.equal(b.data.totals.units, 2);
  assert.equal(JSON.stringify(b.data).includes("Secret Apples"), false, "farmer B must not see farmer A's listings");

  // Product performance is scoped to the owner as well.
  const productsA = await api.request("/farmer/analytics/products?period=30d", { token: farmerA.accessToken });
  assert.equal(productsA.status, 200, JSON.stringify(productsA.data));
  assert.deepEqual(productsA.data.products.map(row => row.name), ["M9 Secret Apples"]);
  assert.equal(JSON.stringify(productsA.data).includes("M9 B Pears"), false);
  assert.equal(productsA.data.charts.byQuantity.length, 1);

  // Recent activity never exposes the customer's identity, address or contact details.
  const activity = await api.request("/farmer/analytics/activity?period=30d", { token: farmerA.accessToken });
  assert.equal(activity.status, 200);
  assert.equal(activity.data.orders.length, 1);
  assert.equal(activity.data.orders[0].orderId, orderA);
  const serialized = JSON.stringify(activity.data);
  for (const secret of ["Private Customer Name", "9999999999", "Secret Street", "570001", customer.user.email]) {
    assert.equal(serialized.includes(secret), false, `activity must not leak ${secret}`);
  }
});

test("M9 summary maths exclude cancelled and refunded orders without double counting", async t => {
  await db.ready;
  const { api, database } = await makeHarness(t);
  const farmer = await makeFarmer(api, database, "M9 Maths Farmer");
  const otherFarmer = await makeFarmer(api, database, "M9 Maths Other");
  const customer = await signup(api, "M9 Maths Customer");

  const apples = await makeProduct(database, farmer.user.id, "M9 Apples", 20);
  const corn = await makeProduct(database, farmer.user.id, "M9 Corn", 30);
  const archived = await makeProduct(database, farmer.user.id, "M9 Archived Pumpkin", 15, { archived: true });
  const foreign = await makeProduct(database, otherFarmer.user.id, "M9 Foreign Melon", 100);

  // One order mixing two farmers: only this farmer's lines are attributed, and the
  // order counts once even though it contributes two product lines.
  await addOrder(database, customer.user.id, [
    { productId: apples, name: "M9 Apples", price: 20, qty: 2 },
    { productId: foreign, name: "M9 Foreign Melon", price: 100, qty: 5 },
  ], { days: 2 });
  await addOrder(database, customer.user.id, [
    { productId: apples, name: "M9 Apples", price: 20, qty: 1 },
    { productId: corn, name: "M9 Corn", price: 30, qty: 3 },
  ], { days: 3 });
  await addOrder(database, customer.user.id, [{ productId: apples, name: "M9 Apples", price: 20, qty: 10 }], { status: "Cancelled", days: 1 });
  await addOrder(database, customer.user.id, [{ productId: apples, name: "M9 Apples", price: 20, qty: 7 }], { status: "Refunded", days: 1 });
  await addOrder(database, customer.user.id, [{ productId: corn, name: "M9 Corn", price: 30, qty: 4 }], { status: "Partially Refunded", days: 1 });
  await addOrder(database, customer.user.id, [{ productId: corn, name: "M9 Corn", price: 30, qty: 2 }], { status: "Delivered", days: 1 });
  await addOrder(database, customer.user.id, [{ productId: archived, name: "M9 Archived Pumpkin", price: 15, qty: 2 }], { days: 5 });

  const summary = await api.request("/farmer/analytics/summary?period=30d", { token: farmer.accessToken });
  assert.equal(summary.status, 200, JSON.stringify(summary.data));
  // Included: 2 apples + 1 apple + 3 corn + 2 corn + 2 pumpkin = 10 units over 4 orders.
  assert.equal(summary.data.totals.orders, 4, "one order with two of this farmer's products counts once");
  assert.equal(summary.data.totals.units, 10);
  assert.equal(summary.data.totals.salesValue, 40 + 20 + 90 + 60 + 30);
  assert.equal(summary.data.totals.averageOrderValue, 60);
  assert.equal(summary.data.excludedOrders, 3, "cancelled, refunded and partially refunded orders are excluded");
  assert.equal(summary.data.malformedLines, 0, "well-formed lines are not reported as malformed");
  assert.equal(summary.data.bestSeller.name, "M9 Corn");
  assert.equal(summary.data.bestSeller.units, 5);
  assert.equal(summary.data.bestSeller.orderCount, 2);
  // Active listings only: archived products are excluded from the count.
  assert.equal(summary.data.activeProducts, 2);
  assert.equal(summary.data.totalProducts, 2);
  assert.equal(summary.data.currency, "INR");

  // Archived listings keep their historical sales in the product table.
  const products = await api.request("/farmer/analytics/products?period=30d&sort=quantity", { token: farmer.accessToken });
  assert.equal(products.status, 200);
  const pumpkin = products.data.products.find(row => row.name === "M9 Archived Pumpkin");
  assert.ok(pumpkin);
  assert.equal(pumpkin.archived, true);
  assert.equal(pumpkin.units, 2);
  assert.equal(products.data.products.some(row => row.name === "M9 Foreign Melon"), false);

  // Status distribution lists every status including the excluded ones.
  const orders = await api.request("/farmer/analytics/orders?period=30d", { token: farmer.accessToken });
  assert.equal(orders.status, 200);
  const distribution = Object.fromEntries(orders.data.statuses.map(row => [row.status, row.count]));
  assert.deepEqual(distribution, { Placed: 3, Delivered: 1, Cancelled: 1, Refunded: 1, "Partially refunded": 1 });
  assert.equal(orders.data.totals.orders, 4);

  // Sales trend totals equal the summary for the same period.
  const sales = await api.request("/farmer/analytics/sales?period=30d", { token: farmer.accessToken });
  assert.equal(sales.status, 200);
  assert.equal(sales.data.totals.salesValue, summary.data.totals.salesValue);
  assert.equal(sales.data.series.length, 30);
  const seriesValue = Math.round(sales.data.series.reduce((sum, row) => sum + row.salesValue, 0) * 100) / 100;
  assert.equal(seriesValue, summary.data.totals.salesValue, "the daily series must sum to the period total");
  const todayUtc = new Date().toISOString().slice(0, 10);
  assert.equal(sales.data.series.at(-1).bucket, todayUtc, "the series ends with today in UTC");
  assert.match(sales.data.series.at(-1).label, /^\d{2} [A-Z][a-z]{2}$/);
});

test("M9 date filters, comparisons, validation, limits and rankings behave correctly", async t => {
  await db.ready;
  const { api, database } = await makeHarness(t);
  const farmer = await makeFarmer(api, database, "M9 Window Farmer");
  const customer = await signup(api, "M9 Window Customer");

  const cheap = await makeProduct(database, farmer.user.id, "M9 Cheap Onion", 10);
  const premium = await makeProduct(database, farmer.user.id, "M9 Premium Saffron", 100);
  const idle = await makeProduct(database, farmer.user.id, "M9 Idle Ginger", 25);

  // Recent: 2 days ago, 3 days ago, 20 days ago, 40 days ago.
  await addOrder(database, customer.user.id, [{ productId: cheap, name: "M9 Cheap Onion", price: 10, qty: 5 }], { days: 3 });
  await addOrder(database, customer.user.id, [{ productId: cheap, name: "M9 Cheap Onion", price: 10, qty: 1 }], { days: 2 });
  await addOrder(database, customer.user.id, [{ productId: cheap, name: "M9 Cheap Onion", price: 10, qty: 2 }], { days: 2 });
  await addOrder(database, customer.user.id, [{ productId: premium, name: "M9 Premium Saffron", price: 100, qty: 2 }], { days: 3 });
  await addOrder(database, customer.user.id, [{ productId: cheap, name: "M9 Cheap Onion", price: 10, qty: 1 }], { days: 20 });
  await addOrder(database, customer.user.id, [{ productId: premium, name: "M9 Premium Saffron", price: 100, qty: 1 }], { days: 40 });

  const detail = async (period, extra = "") => api.request(`/farmer/analytics/summary?period=${period}${extra}`, { token: farmer.accessToken });

  const week = await detail("7d");
  assert.equal(week.status, 200, JSON.stringify(week.data));
  // 7d window covers the last seven calendar days including today.
  assert.equal(week.data.totals.orders, 4);
  assert.equal(week.data.totals.units, 10);
  assert.equal(week.data.totals.salesValue, 50 + 10 + 20 + 200);
  assert.ok(week.data.previous, "a 7d query reports its preceding period");
  assert.equal(week.data.previous.totals.orders, 0, "nothing was ordered in the preceding week");
  assert.equal(week.data.change.orders, null, "no percentage is fabricated from a zero baseline");
  assert.equal(week.data.change.salesValue, null);

  const month = await detail("30d");
  assert.equal(month.data.totals.orders, 5);
  assert.equal(month.data.totals.units, 11);
  assert.equal(month.data.totals.salesValue, 290);
  // Preceding 30 days contains only the 40-day-old order (100).
  assert.equal(month.data.previous.totals.orders, 1);
  assert.equal(month.data.previous.totals.salesValue, 100);
  assert.equal(month.data.change.salesValue, 190);
  assert.equal(month.data.change.orders, 400);

  const quarter = await detail("90d");
  assert.equal(quarter.data.totals.orders, 6);
  assert.equal(quarter.data.totals.units, 12);
  assert.equal(quarter.data.totals.salesValue, 390);

  const all = await detail("all");
  assert.equal(all.data.totals.orders, 6);
  assert.equal(all.data.totals.salesValue, 390);
  assert.equal(all.data.previous, null, "all-time has no comparison period");
  assert.equal(all.data.change, null);
  assert.equal(all.data.range.from, null);
  assert.equal(all.data.range.to, nextUtcMidnight(), "all-time shares the same exclusive upper bound");
  const allSales = await api.request("/farmer/analytics/sales?period=all", { token: farmer.accessToken });
  assert.equal(allSales.data.grain, "month");
  assert.equal(allSales.data.series.length >= 2, true, "all-time series uses monthly buckets");

  // Rankings: quantity, sales value and order count each reorder the rows.
  const byQuantity = await api.request("/farmer/analytics/products?period=90d&sort=quantity", { token: farmer.accessToken });
  assert.deepEqual(byQuantity.data.products.map(row => row.name), ["M9 Cheap Onion", "M9 Premium Saffron", "M9 Idle Ginger"]);
  assert.equal(byQuantity.data.products.at(-1).units, 0, "a listing with no sales is reported honestly with zeros");
  assert.equal(byQuantity.data.products.at(-1).salesValue, 0);

  const byValue = await api.request("/farmer/analytics/products?period=90d&sort=value", { token: farmer.accessToken });
  assert.deepEqual(byValue.data.products.map(row => row.name), ["M9 Premium Saffron", "M9 Cheap Onion", "M9 Idle Ginger"]);
  assert.equal(byValue.data.products[0].salesValue, 300);

  const byOrders = await api.request("/farmer/analytics/products?period=90d&sort=orders", { token: farmer.accessToken });
  assert.deepEqual(byOrders.data.products.map(row => row.name), ["M9 Cheap Onion", "M9 Premium Saffron", "M9 Idle Ginger"]);
  assert.equal(byOrders.data.products[0].orderCount, 4);
  assert.equal(byOrders.data.totals.productsWithSales, 2);
  assert.equal(byOrders.data.totals.productsListed, 3);

  const limited = await api.request("/farmer/analytics/products?period=90d&limit=1", { token: farmer.accessToken });
  assert.equal(limited.data.products.length, 1);
  assert.equal(limited.data.limit, 1);
  assert.equal(limited.data.page.total, 3, "the page reports the full row count");
  assert.equal(limited.data.page.hasMore, true);
  assert.equal(limited.data.page.showingFrom, 1);
  assert.equal(limited.data.page.showingTo, 1);

  const secondPage = await api.request("/farmer/analytics/products?period=90d&limit=1&offset=1", { token: farmer.accessToken });
  assert.equal(secondPage.data.products.length, 1);
  assert.equal(secondPage.data.products[0].name, "M9 Premium Saffron");
  assert.equal(secondPage.data.page.hasPrevious, true);
  assert.equal(secondPage.data.page.showingFrom, 2);

  const beyondPage = await api.request("/farmer/analytics/products?period=90d&limit=5&offset=50", { token: farmer.accessToken });
  assert.deepEqual(beyondPage.data.products, []);
  assert.equal(beyondPage.data.page.total, 3);

  // Aggregate totals describe every row, never only the returned page.
  const pageOne = await api.request("/farmer/analytics/products?period=90d&limit=1", { token: farmer.accessToken });
  const pageAll = await api.request("/farmer/analytics/products?period=90d&limit=50", { token: farmer.accessToken });
  assert.deepEqual(pageOne.data.totals, pageAll.data.totals);

  // Invalid or unbounded parameters are rejected, never executed.
  for (const query of ["period=1y", "period=365", "period=2020-01-01", "period=7d%20OR%201=1"]) {
    assert.equal((await api.request(`/farmer/analytics/summary?${query}`, { token: farmer.accessToken })).status, 400, query);
  }
  assert.equal((await api.request("/farmer/analytics/products?sort=price", { token: farmer.accessToken })).status, 400);
  assert.equal((await api.request("/farmer/analytics/products?sort=units;DROP%20TABLE%20orders", { token: farmer.accessToken })).status, 400);
  assert.equal((await api.request("/farmer/analytics/products?limit=0", { token: farmer.accessToken })).status, 400);
  assert.equal((await api.request("/farmer/analytics/products?limit=101", { token: farmer.accessToken })).status, 400);
  assert.equal((await api.request("/farmer/analytics/products?limit=abc", { token: farmer.accessToken })).status, 400);
  assert.equal((await api.request("/farmer/analytics/products?offset=-1", { token: farmer.accessToken })).status, 400);
  assert.equal((await api.request("/farmer/analytics/products?offset=1000001", { token: farmer.accessToken })).status, 400);
  assert.equal((await api.request("/farmer/analytics/products?offset=1.5", { token: farmer.accessToken })).status, 400);
  assert.equal((await api.request("/farmer/analytics/activity?limit=21", { token: farmer.accessToken })).status, 400);
  assert.equal((await api.request("/farmer/analytics/activity?limit=2", { token: farmer.accessToken })).data.orders.length, 2);
});

test("M9 date windows share one exclusive UTC upper bound across every endpoint", async t => {
  await db.ready;
  const { api, database } = await makeHarness(t);
  const farmer = await makeFarmer(api, database, "M9 Boundary Farmer");
  const customer = await signup(api, "M9 Boundary Customer");
  const product = await makeProduct(database, farmer.user.id, "M9 Boundary Carrot", 10);

  const line = [{ productId: product, name: "M9 Boundary Carrot", price: 10, qty: 2 }];
  await addOrder(database, customer.user.id, line, { days: 3 });
  await addOrder(database, customer.user.id, line, { createdAt: startOfUtcToday() });
  await addOrder(database, customer.user.id, line, { createdAt: utcDaysAgo(2, 23) });
  // Exactly at the next UTC midnight is outside the half-open window, and so is
  // anything after it: these must not inflate totals or summaries.
  await addOrder(database, customer.user.id, [{ ...line[0], qty: 5 }], { createdAt: nextUtcMidnight() });
  await addOrder(database, customer.user.id, [{ ...line[0], qty: 7 }], { createdAt: afterNextMidnight(12) });
  await addOrder(database, customer.user.id, [{ ...line[0], qty: 9 }], { createdAt: afterNextMidnight(36) });

  for (const period of ["7d", "30d", "90d", "all"]) {
    const summary = await api.request(`/farmer/analytics/summary?period=${period}`, { token: farmer.accessToken });
    assert.equal(summary.status, 200, JSON.stringify(summary.data));
    assert.equal(summary.data.range.to, nextUtcMidnight(), `${period} must close at the next UTC midnight`);
    assert.equal(summary.data.totals.orders, 3, `${period} must count today's and historical orders only`);
    assert.equal(summary.data.totals.units, 6);
    assert.equal(summary.data.totals.salesValue, 60);
    assert.equal(summary.data.excludedOrders, 0);

    const sales = await api.request(`/farmer/analytics/sales?period=${period}`, { token: farmer.accessToken });
    assert.equal(sales.data.totals.orders, 3);
    assert.equal(sales.data.totals.salesValue, 60);
    const seriesSales = Math.round(sales.data.series.reduce((sum, row) => sum + row.salesValue, 0) * 100) / 100;
    const seriesUnits = sales.data.series.reduce((sum, row) => sum + row.units, 0);
    assert.equal(seriesSales, 60, "the series must sum to the same total as the summary");
    assert.equal(seriesUnits, 6);

    const orders = await api.request(`/farmer/analytics/orders?period=${period}`, { token: farmer.accessToken });
    assert.equal(orders.data.series.reduce((sum, row) => sum + row.orders, 0), 3);
    assert.equal(orders.data.series.reduce((sum, row) => sum + row.units, 0), 6);
    assert.deepEqual(orders.data.statuses, [{ status: "Placed", key: "placed", count: 3 }]);

    const products = await api.request(`/farmer/analytics/products?period=${period}`, { token: farmer.accessToken });
    assert.equal(products.data.totals.units, 6);
    assert.equal(products.data.totals.salesValue, 60);
    assert.equal(products.data.totals.orderCount, 3);
    assert.equal(products.data.charts.byQuantity.length, 1);
    assert.equal(products.data.charts.byQuantity[0].units, 6);

    const activity = await api.request(`/farmer/analytics/activity?period=${period}`, { token: farmer.accessToken });
    assert.equal(activity.data.orders.length, 3);
    assert.equal(activity.data.orders.every(order => order.createdAt < nextUtcMidnight()), true);
    assert.equal(activity.data.orders.reduce((sum, order) => sum + order.units, 0), 6);
  }

  // The range helper itself never produces a future-inclusive window.
  const now = new Date(Date.UTC(2026, 11, 3, 23, 45, 0));
  const range = buildRange("7d", now);
  assert.equal(range.to, "2026-12-04 00:00:00");
  assert.equal(range.from, "2026-11-27 00:00:00");
  assert.equal(range.previousTo, "2026-11-27 00:00:00");
  assert.equal(range.previousFrom, "2026-11-20 00:00:00");
  assert.equal(buildRange("all", now).to, "2026-12-04 00:00:00");
  assert.equal(buildRange("all", now).from, null);
  assert.equal(buildRange("bogus", now), null);
});

test("M9 skips zero, negative, missing, malformed and fractional quantities without inventing a sale", async t => {
  await db.ready;
  const { api, database } = await makeHarness(t);
  const farmer = await makeFarmer(api, database, "M9 Quantity Farmer");
  const customer = await signup(api, "M9 Quantity Customer");
  const product = await makeProduct(database, farmer.user.id, "M9 Quantity Beans", 10);

  const valid = qty => JSON.stringify([{ productId: product, name: "M9 Quantity Beans", price: 10, qty }]);

  await addOrder(database, customer.user.id, [], { rawItems: valid(3), days: 2 });          // valid, 3 units / 30
  await addOrder(database, customer.user.id, [], { rawItems: valid(0), days: 2 });          // zero
  await addOrder(database, customer.user.id, [], { rawItems: valid(-2), days: 2 });         // negative
  await addOrder(database, customer.user.id, [], { rawItems: JSON.stringify([{ productId: product, name: "M9 Quantity Beans", price: 10 }]), days: 2 }); // missing
  await addOrder(database, customer.user.id, [], { rawItems: JSON.stringify([{ productId: product, name: "M9 Quantity Beans", price: 10, qty: "3" }]), days: 2 }); // string
  await addOrder(database, customer.user.id, [], { rawItems: valid(2.5), days: 2 });        // fractional
  await addOrder(database, customer.user.id, [], { rawItems: JSON.stringify([{ productId: product, name: "M9 Quantity Beans", price: 10, qty: 2, quantity: 5 }]), days: 2 }); // qty wins
  await addOrder(database, customer.user.id, [], { rawItems: JSON.stringify([{ productId: product, name: "M9 Quantity Beans", price: 10, quantity: 4 }]), days: 2 }); // legacy fallback
  // One order with a valid and a malformed line: the order counts once and only
  // the valid line contributes units and value.
  await addOrder(database, customer.user.id, [], {
    rawItems: JSON.stringify([
      { productId: product, name: "M9 Quantity Beans", price: 10, qty: 1 },
      { productId: product, name: "M9 Quantity Beans", price: 10, qty: 0 },
    ]),
    days: 2,
  });

  const summary = await api.request("/farmer/analytics/summary?period=30d", { token: farmer.accessToken });
  assert.equal(summary.status, 200, JSON.stringify(summary.data));
  assert.equal(summary.data.totals.orders, 4, "only orders with an attributable positive quantity count");
  assert.equal(summary.data.totals.units, 3 + 2 + 4 + 1);
  assert.equal(summary.data.totals.salesValue, 30 + 20 + 40 + 10);
  assert.equal(summary.data.malformedLines, 6, "each skipped line is reported");
  assert.equal(summary.data.excludedOrders, 0, "malformed quantities are not excluded-status orders");
  assert.equal(summary.data.bestSeller.units, 10);

  const products = await api.request("/farmer/analytics/products?period=30d", { token: farmer.accessToken });
  assert.equal(products.data.products.length, 1);
  assert.equal(products.data.products[0].units, 10);
  assert.equal(products.data.products[0].salesValue, 100);
  assert.equal(products.data.products[0].orderCount, 4);
  assert.equal(products.data.totals.units, 10);
  assert.equal(products.data.charts.byQuantity[0].units, 10);
  assert.equal(products.data.charts.byValue[0].salesValue, 100);

  const orders = await api.request("/farmer/analytics/orders?period=30d", { token: farmer.accessToken });
  assert.equal(orders.data.totals.orders, 4);
  assert.equal(orders.data.totals.units, 10);
  assert.deepEqual(orders.data.statuses, [{ status: "Placed", key: "placed", count: 4 }]);

  const activity = await api.request("/farmer/analytics/activity?period=30d", { token: farmer.accessToken });
  assert.equal(activity.data.orders.length, 4);
  assert.equal(activity.data.orders.reduce((sum, order) => sum + order.units, 0), 10);
});

test("M9 normalises status case, padding and underscore variants without merging different statuses", async t => {
  await db.ready;
  const { api, database } = await makeHarness(t);
  const farmer = await makeFarmer(api, database, "M9 Status Farmer");
  const customer = await signup(api, "M9 Status Customer");
  const product = await makeProduct(database, farmer.user.id, "M9 Status Rice", 10);
  const line = [{ productId: product, name: "M9 Status Rice", price: 10, qty: 1 }];

  await addOrder(database, customer.user.id, line, { status: "Placed", days: 2 });
  await addOrder(database, customer.user.id, line, { status: "placed", days: 2 });
  await addOrder(database, customer.user.id, line, { status: "  PLACED  ", days: 2 });
  await addOrder(database, customer.user.id, line, { status: "Delivered", days: 2 });
  await addOrder(database, customer.user.id, line, { status: "delivered", days: 2 });
  await addOrder(database, customer.user.id, line, { status: "Packed", days: 2 });
  await addOrder(database, customer.user.id, line, { status: "Partially Refunded", days: 2 });
  await addOrder(database, customer.user.id, line, { status: "partially_refunded", days: 2 });
  await addOrder(database, customer.user.id, line, { status: "PAYMENT_FAILED", days: 2 });

  const orders = await api.request("/farmer/analytics/orders?period=30d", { token: farmer.accessToken });
  assert.equal(orders.status, 200, JSON.stringify(orders.data));
  const distribution = Object.fromEntries(orders.data.statuses.map(row => [row.status, row.count]));
  assert.deepEqual(distribution, {
    Placed: 3,
    Delivered: 2,
    Packed: 1,
    "Partially refunded": 2,
    "Payment failed": 1,
  });

  const summary = await api.request("/farmer/analytics/summary?period=30d", { token: farmer.accessToken });
  assert.equal(summary.data.totals.orders, 6, "Placed + Delivered + Packed orders are eligible");
  assert.equal(summary.data.excludedOrders, 3, "both partial-refund spellings and the payment failure are excluded");
  assert.equal(summary.data.excludedOrders + summary.data.totals.orders, 9);

  // Activity uses the same display label as the distribution chart.
  const activity = await api.request("/farmer/analytics/activity?period=30d&limit=20", { token: farmer.accessToken });
  const activityStatuses = new Set(activity.data.orders.map(order => order.status));
  assert.equal(activityStatuses.has("Placed"), true);
  assert.equal(activityStatuses.has("Partially refunded"), true);
  assert.equal(activityStatuses.has("Partially Refunded"), false);

  assert.equal(statusKey("  Partially_Refunded  "), "partially refunded");
  assert.equal(statusKey("PAYMENT  failed"), "payment failed");
  assert.equal(statusLabel("PLACED"), "Placed");
  assert.equal(statusLabel("partially_refunded"), "Partially refunded");
  assert.equal(statusLabel("on_hold"), "On hold");
  assert.equal(statusLabel(""), "Unknown");
  assert.notEqual(statusKey("placed"), statusKey("packed"), "genuinely different statuses stay separate");
});

test("M9 product charts rank independently of the table sort and cover the whole catalogue", async t => {
  await db.ready;
  const { api, database } = await makeHarness(t);
  const farmer = await makeFarmer(api, database, "M9 Chart Farmer");
  const customer = await signup(api, "M9 Chart Customer");

  // Nine cheap products sell ten units each; one expensive product sells a single
  // unit. Quantity and sales-value rankings therefore diverge, and the expensive
  // product is outside the top eight by quantity.
  const bulk = [];
  for (let index = 0; index < 9; index += 1) {
    const id = await makeProduct(database, farmer.user.id, `M9 Bulk ${String.fromCharCode(65 + index)}`, 5);
    bulk.push(id);
    await addOrder(database, customer.user.id, [{ productId: id, name: `M9 Bulk ${String.fromCharCode(65 + index)}`, price: 5, qty: 10 }], { days: 3 });
  }
  const premium = await makeProduct(database, farmer.user.id, "M9 Premium Saffron", 1000);
  await addOrder(database, customer.user.id, [{ productId: premium, name: "M9 Premium Saffron", price: 1000, qty: 1 }], { days: 3 });
  const pending = await makeProduct(database, farmer.user.id, "M9 Pending Chilli", 20, { status: "pending" });
  const rejected = await makeProduct(database, farmer.user.id, "M9 Rejected Okra", 20, { status: "rejected" });
  const empty = await makeProduct(database, farmer.user.id, "M9 Empty Corn", 20, { quantity: 0, available: 0 });

  const chartSignature = async sort => {
    const response = await api.request(`/farmer/analytics/products?period=30d&sort=${sort}`, { token: farmer.accessToken });
    assert.equal(response.status, 200, JSON.stringify(response.data));
    return {
      quantity: response.data.charts.byQuantity.map(row => `${row.name}:${row.units}`),
      value: response.data.charts.byValue.map(row => `${row.name}:${row.salesValue}`),
      body: response.data,
    };
  };

  const byQuantitySort = await chartSignature("quantity");
  const byValueSort = await chartSignature("value");
  const byOrderSort = await chartSignature("orders");

  assert.deepEqual(byQuantitySort.quantity, byValueSort.quantity, "the quantity chart ignores the table sort");
  assert.deepEqual(byQuantitySort.quantity, byOrderSort.quantity);
  assert.deepEqual(byQuantitySort.value, byValueSort.value, "the value chart ignores the table sort");
  assert.deepEqual(byQuantitySort.value, byOrderSort.value);

  assert.equal(byQuantitySort.quantity.length, 8, "the quantity chart is capped at eight products");
  assert.equal(byQuantitySort.quantity.includes("M9 Premium Saffron:1"), false, "a single-unit product is outside the top eight by quantity");
  assert.equal(byQuantitySort.value[0], "M9 Premium Saffron:1000", "the highest-value product leads the value chart");
  assert.equal(byQuantitySort.value.length, 8);
  assert.equal(byValueSort.body.products[0].name, "M9 Premium Saffron", "the table itself follows the requested sort");
  assert.equal(byQuantitySort.body.products[0].name, "M9 Bulk A");

  // The table is paginated, but the totals and charts cover every listing.
  assert.equal(byQuantitySort.body.page.total, 13, "9 bulk + premium + pending + rejected + out-of-stock");
  assert.equal(byQuantitySort.body.totals.productsListed, 13);
  assert.equal(byQuantitySort.body.totals.units, 91);
  assert.equal(byQuantitySort.body.totals.salesValue, 450 + 1000);
  assert.equal(byQuantitySort.body.totals.orderCount, 10);

  const firstPage = await api.request("/farmer/analytics/products?period=30d&limit=5", { token: farmer.accessToken });
  const secondPage = await api.request("/farmer/analytics/products?period=30d&limit=5&offset=5", { token: farmer.accessToken });
  assert.equal(firstPage.data.products.length, 5);
  assert.equal(secondPage.data.products.length, 5);
  assert.equal(firstPage.data.products[0].name, "M9 Bulk A");
  assert.equal(secondPage.data.products[0].name, "M9 Bulk F");
  assert.deepEqual(firstPage.data.totals, secondPage.data.totals, "aggregates are independent of pagination");
  assert.deepEqual(firstPage.data.charts, secondPage.data.charts);

  // Listing state is owner-side unless the shared marketplace predicate matched.
  const summary = await api.request("/farmer/analytics/summary?period=30d", { token: farmer.accessToken });
  assert.equal(summary.data.totalProducts, 13, "total listings include pending, rejected and out-of-stock products");
  assert.equal(summary.data.activeProducts, 10, "active requires approved + available + in stock");

  const allRows = await api.request("/farmer/analytics/products?period=30d&limit=50", { token: farmer.accessToken });
  const byName = Object.fromEntries(allRows.data.products.map(row => [row.name, row]));
  assert.equal(byName["M9 Bulk A"].listing.publicly_visible, true, "an approved, stocked listing passes the marketplace predicate");
  assert.equal(byName["M9 Pending Chilli"].listing.publicly_visible, false);
  assert.equal(byName["M9 Pending Chilli"].listing.approval_status, "pending");
  assert.equal(byName["M9 Rejected Okra"].listing.publicly_visible, false);
  assert.equal(byName["M9 Empty Corn"].listing.publicly_visible, false, "an out-of-stock listing is not publicly live");
  assert.equal(byName["M9 Empty Corn"].listing.quantity, 0);
  assert.equal(pending > 0 && rejected > 0 && empty > 0, true);
});

test("M9 product names prefer the current listing name and the most recent archived snapshot", async t => {
  await db.ready;
  const { api, database } = await makeHarness(t);
  const farmer = await makeFarmer(api, database, "M9 Naming Farmer");
  const customer = await signup(api, "M9 Naming Customer");

  const live = await makeProduct(database, farmer.user.id, "M9 Old Live Name", 10);
  await addOrder(database, customer.user.id, [{ productId: live, name: "M9 Old Live Name", price: 10, qty: 3 }], { days: 4 });
  await run(database, "UPDATE products SET name=? WHERE id=?", ["M9 Current Live Name", live]);

  const archived = await makeProduct(database, farmer.user.id, "M9 Archive Product", 10);
  // The older line sorts last alphabetically; the newest line is used instead.
  await addOrder(database, customer.user.id, [{ productId: archived, name: "Zzz Older Snapshot", price: 10, qty: 1 }], { days: 20 });
  await addOrder(database, customer.user.id, [{ productId: archived, name: "Aaa Newer Snapshot", price: 10, qty: 4 }], { days: 2 });
  await run(database, "UPDATE products SET archived_at=CURRENT_TIMESTAMP, available=0 WHERE id=?", [archived]);

  const products = await api.request("/farmer/analytics/products?period=30d", { token: farmer.accessToken });
  assert.equal(products.status, 200, JSON.stringify(products.data));
  const names = products.data.products.map(row => row.name);
  assert.equal(names.includes("M9 Current Live Name"), true, "an active listing shows its current name");
  assert.equal(names.includes("M9 Old Live Name"), false, "the stale snapshot name never replaces the current one");
  assert.equal(names.includes("Aaa Newer Snapshot"), true, "an archived listing keeps the snapshot from its most recent sale");
  assert.equal(names.includes("Zzz Older Snapshot"), false, "the archived name is not chosen lexicographically");

  const archivedRow = products.data.products.find(row => row.name === "Aaa Newer Snapshot");
  assert.equal(archivedRow.archived, true);
  assert.equal(archivedRow.units, 5);

  const best = await api.request("/farmer/analytics/summary?period=30d", { token: farmer.accessToken });
  assert.equal(best.data.bestSeller.name, "Aaa Newer Snapshot");
  assert.equal(best.data.bestSeller.units, 5);

  assert.equal(resolveProductName({ catalogName: "Current", archivedAt: null, latestSnapshot: "2026-12-01 10:00:00|Old" }), "Current");
  assert.equal(resolveProductName({ catalogName: "Current", archivedAt: "2026-01-01 00:00:00", latestSnapshot: "2026-12-01 10:00:00|Snapshot" }), "Snapshot");
  assert.equal(resolveProductName({ catalogName: "", archivedAt: null, latestSnapshot: "" }), "Archived listing");
});

test("M9 paginates a catalogue larger than the fifty-row default without dropping aggregates", async t => {
  await db.ready;
  const { api, database } = await makeHarness(t);
  const farmer = await makeFarmer(api, database, "M9 Catalogue Farmer");
  const customer = await signup(api, "M9 Catalogue Customer");

  for (let index = 0; index < 60; index += 1) {
    const label = String(index + 1).padStart(2, "0");
    const id = await makeProduct(database, farmer.user.id, `M9 Catalogue ${label}`, 10, { quantity: 20 });
    if (index < 3) await addOrder(database, customer.user.id, [{ productId: id, name: `M9 Catalogue ${label}`, price: 10, qty: index + 1 }], { days: 5 });
  }

  const firstPage = await api.request("/farmer/analytics/products?period=30d", { token: farmer.accessToken });
  assert.equal(firstPage.status, 200, JSON.stringify(firstPage.data));
  assert.equal(firstPage.data.products.length, 50, "the default page is fifty rows");
  assert.equal(firstPage.data.page.total, 60);
  assert.equal(firstPage.data.page.totalPages, 2);
  assert.equal(firstPage.data.page.hasMore, true);
  assert.equal(firstPage.data.page.hasPrevious, false);
  assert.equal(firstPage.data.totals.productsListed, 60);

  const lastPage = await api.request("/farmer/analytics/products?period=30d&offset=50", { token: farmer.accessToken });
  assert.equal(lastPage.data.products.length, 10);
  assert.equal(lastPage.data.page.hasMore, false);
  assert.equal(lastPage.data.page.hasPrevious, true);
  assert.equal(lastPage.data.page.showingFrom, 51);
  assert.equal(lastPage.data.page.showingTo, 60);
  assert.deepEqual(lastPage.data.totals, firstPage.data.totals);
  assert.deepEqual(lastPage.data.charts, firstPage.data.charts);

  const beyond = await api.request("/farmer/analytics/products?period=30d&offset=60", { token: farmer.accessToken });
  assert.deepEqual(beyond.data.products, []);
  assert.equal(beyond.data.page.total, 60);
  assert.equal(beyond.data.page.hasMore, false);
});

test("M9 handles empty datasets, legacy item shapes, malformed rows and migration state", async t => {
  await db.ready;
  const { api, database } = await makeHarness(t);
  const farmer = await makeFarmer(api, database, "M9 Empty Farmer");
  const customer = await signup(api, "M9 Empty Customer");
  const product = await makeProduct(database, farmer.user.id, "M9 Legacy Beans", 12);

  // Brand-new farmer: real zeros and no invented best seller.
  const empty = await api.request("/farmer/analytics/summary?period=30d", { token: farmer.accessToken });
  assert.equal(empty.status, 200, JSON.stringify(empty.data));
  assert.deepEqual(empty.data.totals, { orders: 0, salesValue: 0, units: 0, averageOrderValue: 0 });
  assert.equal(empty.data.bestSeller, null);
  assert.equal(empty.data.activeProducts, 1);
  assert.equal(empty.data.totalProducts, 1);
  assert.equal(empty.data.excludedOrders, 0);
  assert.equal(empty.data.malformedLines, 0);
  const emptyProducts = await api.request("/farmer/analytics/products?period=30d", { token: farmer.accessToken });
  assert.equal(emptyProducts.data.products.length, 1);
  assert.equal(emptyProducts.data.products[0].units, 0);
  assert.deepEqual(emptyProducts.data.charts, { byQuantity: [], byValue: [] });
  assert.equal(emptyProducts.data.page.total, 1);
  const emptyActivity = await api.request("/farmer/analytics/activity?period=30d", { token: farmer.accessToken });
  assert.deepEqual(emptyActivity.data.orders, []);
  const emptySales = await api.request("/farmer/analytics/sales?period=7d", { token: farmer.accessToken });
  assert.equal(emptySales.data.series.length, 7);
  assert.equal(emptySales.data.series.every(row => row.salesValue === 0 && row.orders === 0), true);
  const emptyOrders = await api.request("/farmer/analytics/orders?period=30d", { token: farmer.accessToken });
  assert.deepEqual(emptyOrders.data.statuses, []);

  // Legacy `{"items":[...]}` shape is counted; malformed JSON is skipped, not fatal.
  await addOrder(database, customer.user.id, [], { rawItems: JSON.stringify({ items: [{ productId: product, name: "M9 Legacy Beans", price: 12, qty: 2 }] }), days: 1 });
  await addOrder(database, customer.user.id, [], { rawItems: "this is not json", days: 1 });
  await addOrder(database, customer.user.id, [], { rawItems: JSON.stringify([{ productId: product, name: "M9 Legacy Beans", price: 12, quantity: 3 }]), days: 1 });

  const summary = await api.request("/farmer/analytics/summary?period=7d", { token: farmer.accessToken });
  assert.equal(summary.status, 200, JSON.stringify(summary.data));
  assert.equal(summary.data.totals.orders, 2);
  assert.equal(summary.data.totals.units, 5, "quantity is used when qty is absent");
  assert.equal(summary.data.totals.salesValue, 24 + 36);
  assert.equal(summary.data.malformedLines, 0, "unparseable JSON yields no lines rather than malformed quantities");

  // Migration 15 is applied and the database stays structurally healthy.
  assert.equal((await get(database, "SELECT COUNT(*) AS n FROM schema_migrations WHERE version=15")).n, 1);
  const index = await all(database, "PRAGMA index_list(orders)");
  assert.equal(index.some(row => row.name === "idx_orders_created_at"), true);
  assert.equal((await get(database, "PRAGMA integrity_check")).integrity_check, "ok");
  assert.equal((await get(database, "SELECT COUNT(*) AS n FROM orders")).n, 3, "analytics never mutates order rows");
});
