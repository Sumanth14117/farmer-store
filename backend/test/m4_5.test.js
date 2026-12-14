const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-m4-5-test-"));
process.env.NODE_ENV = "test";
process.env.ORDER_ADDRESS_ENCRYPTION_ACTIVE_KEY_VERSION = "1";
process.env.ORDER_ADDRESS_ENCRYPTION_KEY_V1 = "dd".repeat(32);
process.env.JWT_SECRET = "test-only-secret-which-is-not-a-real-key-123456";
process.env.DB_FILE = path.join(tempRoot, "m4-5.sqlite");
process.env.ENV_FILE = path.join(tempRoot, "absent.env");
process.env.AUTH_RATE_LIMIT_MAX = "1000";
process.env.AUTH_RATE_LIMIT_WINDOW_MS = "60000";
// Small, explicit windows keep the limit tests fast without weakening the defaults.
process.env.ORDER_RATE_LIMIT_MAX = "2";
process.env.ORDER_RATE_LIMIT_WINDOW_MS = "3000";
process.env.REVIEW_RATE_LIMIT_MAX = "3";
process.env.REVIEW_RATE_LIMIT_WINDOW_MS = "60000";
process.env.PRODUCT_WRITE_RATE_LIMIT_MAX = "4";
process.env.PRODUCT_WRITE_RATE_LIMIT_WINDOW_MS = "60000";
process.env.TRUST_PROXY = "";

const database = require("../db");
const { createDatabase } = database;
const { createApp } = require("../index");
const { createRateLimiter } = require("../middleware");
const { createWriteLimiter } = require("../writeLimits");
const { run, get, all } = require("../sqlite");

let server;
let base;
let admin;
let counter = 0;
let defaultCategoryId;
const PASSWORD = "m4-5-password-123";

const address = { name: "M4.5 Customer", phone: "+91 98765 43210", street: "9 Review Road", city: "Mysuru", pincode: "570001" };

async function request(url, { token, method = "GET", body, headers = {} } = {}) {
  const outgoing = { ...headers };
  if (token) outgoing.Authorization = `Bearer ${token}`;
  if (body !== undefined) outgoing["Content-Type"] = "application/json";
  const response = await fetch(`${base}${url}`, { method, headers: outgoing, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = response.status === 204 ? null : await response.json().catch(() => null);
  return { response, data };
}

async function signup(name, prefix) {
  counter += 1;
  const email = `${prefix}-${counter}-${Date.now()}@example.test`;
  const result = await request("/auth/signup", { method: "POST", body: { name, email, password: PASSWORD } });
  assert.equal(result.response.status, 201, JSON.stringify(result.data));
  return result.data;
}

async function makeFarmer(name = "M4.5 Farmer") {
  const user = await signup(name, "m45-farmer");
  await run(database, "UPDATE users SET role='farmer' WHERE id=?", [user.user.id]);
  await run(database, "INSERT INTO farmer_applications(user_id,status,farm_name,full_name) VALUES(?,'approved','M4.5 Farm','M4.5 Farmer')", [user.user.id]);
  return user;
}

async function createProduct(token, name, quantity = 10) {
  const result = await request("/products/farmer", {
    token,
    method: "POST",
    body: { name, description: `${name} for the M4.5 verification suite.`, price: 25, unit: "kg", quantity, available: true, location: "M4.5 Farm", category_id: defaultCategoryId },
  });
  assert.equal(result.response.status, 201, JSON.stringify(result.data));
  return result.data.product.id;
}

async function approve(productId) {
  const detail = await request(`/admin/products/${productId}`, { token: admin.accessToken });
  assert.equal(detail.response.status, 200);
  assert.match(detail.data.product.content_version, /^[0-9a-f]{64}$/);
  const result = await request(`/admin/products/${productId}/approve`, { token: admin.accessToken, method: "POST", body: { content_version: detail.data.product.content_version } });
  assert.equal(result.response.status, 200, JSON.stringify(result.data));
  return productId;
}

async function order(token, productIds, idempotencyKey) {
  return request("/orders", {
    token,
    method: "POST",
    headers: idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {},
    body: { items: productIds.map((productId) => ({ productId, quantity: 1 })), address },
  });
}

// Reviews now require a paid, confirmed order (M1.1.3 order lifecycle). This fixture
// mirrors what the internal, provider-verified payment seam applies.
async function markPaid(orderId) {
  await run(database, "UPDATE orders SET status='confirmed', payment_status='paid', paid_at=CURRENT_TIMESTAMP, inventory_reserved=0, reservation_expires_at=NULL WHERE id=?", [orderId]);
}

async function withProxyApp(trustProxy, runChecks) {
  const app = createApp({
    database,
    secret: process.env.JWT_SECRET,
    allowedOrigins: [],
    rateLimit: createRateLimiter({ max: 2, windowMs: 60000 }),
    trustProxy,
  });
  const proxyServer = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => proxyServer.once("listening", resolve));
  const proxyBase = `http://127.0.0.1:${proxyServer.address().port}/api`;
  try {
    await runChecks(proxyBase);
  } finally {
    await new Promise((resolve) => proxyServer.close(resolve));
  }
}

function loginAttempt(origin, forwardedFor) {
  return fetch(`${origin}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Forwarded-For": forwardedFor },
    body: JSON.stringify({ email: "nobody@example.test", password: "wrong-password" }),
  });
}

function fakeRes() {
  return {
    headers: {},
    code: 200,
    payload: null,
    set(key, value) { this.headers[key] = value; },
    status(code) { this.code = code; return this; },
    json(payload) { this.payload = payload; return this; },
  };
}

test.before(async () => {
  await database.ready;
  defaultCategoryId = (await get(database, "SELECT id FROM product_categories WHERE active=1 AND parent_id IS NULL ORDER BY id LIMIT 1")).id;
  const app = createApp({ database, secret: process.env.JWT_SECRET, allowedOrigins: [] });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}/api`;
  admin = await signup("M4.5 Admin", "m45-admin");
  await run(database, "UPDATE users SET role='admin', is_admin=1 WHERE id=?", [admin.user.id]);
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  await database.closeAsync().catch(() => {});
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

test("reviews are order-backed: only a customer's own order authorizes a review", async () => {
  const farmer = await makeFarmer("Review Farmer");
  const productId = await approve(await createProduct(farmer.accessToken, "Order-Backed Pumpkin"));
  const first = await signup("First Buyer", "m45-buyer");
  const second = await signup("Second Buyer", "m45-buyer2");

  assert.equal((await request(`/products/${productId}/reviews`, { method: "POST", body: { rating: 5, review: "Anonymous attempt" } })).response.status, 401);
  assert.equal((await request(`/products/${productId}/reviews`, { token: farmer.accessToken, method: "POST", body: { rating: 5, review: "Farmer review attempt" } })).response.status, 403);
  const notOrdered = await request(`/products/${productId}/reviews`, { token: first.accessToken, method: "POST", body: { rating: 5, review: "I never ordered this" } });
  assert.equal(notOrdered.response.status, 403);
  assert.match(notOrdered.data.error, /paid and confirmed order/);

  const firstOrder = await order(first.accessToken, [productId]);
  assert.equal(firstOrder.response.status, 201);
  await markPaid(firstOrder.data.order.id);
  assert.equal((await request(`/products/${productId}/reviews`, { token: first.accessToken, method: "POST", body: { rating: 4, review: "Ordered and happy" } })).response.status, 201);
  assert.equal((await request(`/products/${productId}/reviews`, { token: first.accessToken, method: "POST", body: { rating: 5, review: "Duplicate attempt" } })).response.status, 409);

  // Another customer's order must not authorize this customer, and the reviewing customer's
  // order must not authorize anybody else.
  assert.equal((await request(`/products/${productId}/reviews`, { token: second.accessToken, method: "POST", body: { rating: 5, review: "Borrowed order attempt" } })).response.status, 403);
  const secondOrder = await order(second.accessToken, [productId]);
  assert.equal(secondOrder.response.status, 201);
  await markPaid(secondOrder.data.order.id);
  assert.equal((await request(`/products/${productId}/reviews`, { token: second.accessToken, method: "POST", body: { rating: 5, review: "Second buyer review" } })).response.status, 201);

  const list = await request(`/products/${productId}/reviews`);
  assert.equal(list.response.status, 200);
  assert.equal(list.data.reviews.length, 2);
});

test("reviews for unapproved products stay hidden before eligibility is considered", async () => {
  const farmer = await makeFarmer("Pending Review Farmer");
  const productId = await createProduct(farmer.accessToken, "Pending Review Probe");
  const buyer = await signup("Pending Buyer", "m45-buyer3");
  assert.equal((await request(`/products/${productId}/reviews`, { token: buyer.accessToken, method: "POST", body: { rating: 5, review: "Not live yet" } })).response.status, 404);
});

test("the database rejects duplicate reviews even when the application check races", async () => {
  const farmer = await makeFarmer("Concurrent Farmer");
  const productId = await approve(await createProduct(farmer.accessToken, "Concurrent Review Pumpkin"));
  const buyer = await signup("Concurrent Buyer", "m45-concurrent");
  const concurrentOrder = await order(buyer.accessToken, [productId]);
  assert.equal(concurrentOrder.response.status, 201);
  await markPaid(concurrentOrder.data.order.id);

  const body = { rating: 5, review: "Concurrent submission probe" };
  const results = await Promise.all([
    request(`/products/${productId}/reviews`, { token: buyer.accessToken, method: "POST", body }),
    request(`/products/${productId}/reviews`, { token: buyer.accessToken, method: "POST", body }),
  ]);
  assert.deepEqual(results.map((result) => result.response.status).sort(), [201, 409]);
  assert.equal((await get(database, "SELECT COUNT(*) AS n FROM reviews WHERE product_id=? AND user_id=?", [productId, buyer.user.id])).n, 1);

  // Direct writes bypass every application check and still cannot create a duplicate.
  const directProduct = await approve(await createProduct(farmer.accessToken, "Constraint Review Pumpkin"));
  await run(database, "INSERT INTO reviews(user_id, product_id, product_name, rating, review) VALUES(?,?,?,?,?)", [buyer.user.id, directProduct, "Constraint Review Pumpkin", 4, "first direct review"]);
  await assert.rejects(
    run(database, "INSERT INTO reviews(user_id, product_id, product_name, rating, review) VALUES(?,?,?,?,?)", [buyer.user.id, directProduct, "Constraint Review Pumpkin", 4, "second direct review"]),
    (error) => String(error.code || "").startsWith("SQLITE_CONSTRAINT")
  );
  assert.equal((await get(database, "SELECT COUNT(*) AS n FROM reviews WHERE product_id=? AND user_id=?", [directProduct, buyer.user.id])).n, 1);
});

test("migration 8 adds the uniqueness guarantee and refuses to destroy historical duplicates", async () => {
  const fresh = createDatabase(path.join(tempRoot, "migration8-fresh.sqlite"));
  await fresh.ready;
  assert.equal((await get(fresh, "SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 8")).count, 1);
  assert.equal((await all(fresh, "PRAGMA index_list(reviews)")).some((index) => index.name === "idx_reviews_product_user"), true);
  assert.equal((await get(fresh, "PRAGMA integrity_check")).integrity_check, "ok");
  await fresh.closeAsync();

  const duplicatePath = path.join(tempRoot, "migration8-duplicates.sqlite");
  const duplicateDb = createDatabase(duplicatePath);
  await duplicateDb.ready;
  await run(duplicateDb, "DROP INDEX IF EXISTS idx_reviews_product_user");
  await run(duplicateDb, "DELETE FROM schema_migrations WHERE version = 8");
  const historicalUser = await run(duplicateDb, "INSERT INTO users(name, email, password) VALUES('Duplicate Owner', 'historical-duplicate@example.test', 'not-a-real-hash')");
  const historicalProduct = await run(duplicateDb, "INSERT INTO products(name, description, price, price_minor, location, quantity, available, approval_status, updated_at) VALUES('Duplicate Product', 'Historical row', 10, 1000, 'Farm', 1, 1, 'approved', CURRENT_TIMESTAMP)");
  await run(duplicateDb, "INSERT INTO reviews(user_id, product_id, product_name, rating, review) VALUES(?, ?, 'Duplicate probe', 5, 'first historical review')", [historicalUser.lastID, historicalProduct.lastID]);
  await run(duplicateDb, "INSERT INTO reviews(user_id, product_id, product_name, rating, review) VALUES(?, ?, 'Duplicate probe', 4, 'second historical review')", [historicalUser.lastID, historicalProduct.lastID]);
  await assert.rejects(database.migrateDatabase(duplicateDb), /duplicate reviews already exist/);
  assert.equal((await all(duplicateDb, "PRAGMA index_list(reviews)")).some((index) => index.name === "idx_reviews_product_user"), false);
  assert.equal((await get(duplicateDb, "SELECT COUNT(*) AS n FROM reviews WHERE product_id=? AND user_id=?", [historicalProduct.lastID, historicalUser.lastID])).n, 2);
  assert.equal((await get(duplicateDb, "SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 8")).count, 0);
  assert.equal((await get(duplicateDb, "PRAGMA integrity_check")).integrity_check, "ok");
  await duplicateDb.closeAsync();
});

test("trusted-proxy configuration rejects spoofed forwarding headers by default", async () => {
  await withProxyApp(0, async (origin) => {
    assert.equal((await loginAttempt(origin, "203.0.113.10")).status, 401);
    assert.equal((await loginAttempt(origin, "203.0.113.11")).status, 401);
    const limited = await loginAttempt(origin, "203.0.113.12");
    assert.equal(limited.status, 429, "changing X-Forwarded-For must not create a new bucket when proxy trust is disabled");
    assert.ok(limited.headers.get("retry-after"));
  });
});

test("an explicitly trusted proxy hop keys limits by the forwarded client address", async () => {
  await withProxyApp(1, async (origin) => {
    assert.equal((await loginAttempt(origin, "198.51.100.1")).status, 401);
    assert.equal((await loginAttempt(origin, "198.51.100.1")).status, 401);
    assert.equal((await loginAttempt(origin, "198.51.100.2")).status, 401, "a different forwarded client must have its own bucket");
    assert.equal((await loginAttempt(origin, "198.51.100.1")).status, 429);
  });
});

test("invalid TRUST_PROXY configuration fails at startup", () => {
  const result = spawnSync(process.execPath, ["-e", "require('./config')"], {
    cwd: path.join(__dirname, ".."),
    env: { ...process.env, TRUST_PROXY: "proxy.example.test", ENV_FILE: path.join(tempRoot, "absent.env") },
    encoding: "utf8",
  });
  assert.notEqual(result.status, 0);
  assert.match(`${result.stderr}${result.stdout}`, /TRUST_PROXY/);
});

test("the write limiter is per key, reports retry information and resets after the window", () => {
  let now = 0;
  const limiter = createWriteLimiter({ name: "unit", max: 2, windowMs: 1000, now: () => now });
  const next = () => {};
  const first = fakeRes();
  limiter({ user: { id: 1 }, ip: "10.0.0.1" }, first, next);
  limiter({ user: { id: 1 }, ip: "10.0.0.1" }, first, next);
  const blocked = fakeRes();
  limiter({ user: { id: 1 }, ip: "10.0.0.1" }, blocked, next);
  assert.equal(blocked.code, 429);
  assert.equal(blocked.headers["RateLimit-Limit"], "2");
  assert.equal(blocked.headers["RateLimit-Remaining"], "0");
  assert.equal(blocked.headers["Retry-After"], "1");

  const otherUser = fakeRes();
  limiter({ user: { id: 2 }, ip: "10.0.0.1" }, otherUser, next);
  assert.equal(otherUser.code, 200, "another user has an independent bucket");

  const anonymous = fakeRes();
  limiter({ ip: "192.0.2.5" }, anonymous, next);
  limiter({ ip: "192.0.2.5" }, anonymous, next);
  assert.equal(anonymous.code, 200);
  const anonymousBlocked = fakeRes();
  limiter({ ip: "192.0.2.5" }, anonymousBlocked, next);
  assert.equal(anonymousBlocked.code, 429, "unauthenticated traffic falls back to the client IP");

  now = 1000;
  const afterWindow = fakeRes();
  limiter({ user: { id: 1 }, ip: "10.0.0.1" }, afterWindow, next);
  assert.equal(afterWindow.code, 200, "the bucket resets after its window");
});

test("checkout limits do not duplicate orders and idempotent retries still replay", async () => {
  const farmer = await makeFarmer("Checkout Farmer");
  const productId = await approve(await createProduct(farmer.accessToken, "Checkout Limited Pumpkin", 20));
  const buyer = await signup("Checkout Buyer", "m45-checkout");
  const key = "m45-checkout-key-0001";

  const placed = await order(buyer.accessToken, [productId], key);
  assert.equal(placed.response.status, 201);
  const replay = await order(buyer.accessToken, [productId], key);
  assert.equal(replay.response.status, 200);
  assert.equal(replay.data.replayed, true);
  assert.equal(replay.data.order.id, placed.data.order.id);

  const limited = await order(buyer.accessToken, [productId], "m45-checkout-key-0002");
  assert.equal(limited.response.status, 429);
  assert.ok(limited.response.headers.get("retry-after"));
  assert.equal((await get(database, "SELECT COUNT(*) AS n FROM orders WHERE user_id=?", [buyer.user.id])).n, 1, "a limited retry must not create another order");

  await new Promise((resolve) => setTimeout(resolve, 3100));
  const afterWindow = await order(buyer.accessToken, [productId], key);
  assert.equal(afterWindow.response.status, 200);
  assert.equal(afterWindow.data.order.id, placed.data.order.id);
  assert.equal((await get(database, "SELECT COUNT(*) AS n FROM orders WHERE user_id=?", [buyer.user.id])).n, 1);
});

test("farmer product writes are limited per farmer without affecting reads or other farmers", async () => {
  const farmer = await makeFarmer("Limited Farmer");
  for (let index = 1; index <= 4; index += 1) await createProduct(farmer.accessToken, `Limited Product ${index}`);
  const blocked = await request("/products/farmer", {
    token: farmer.accessToken,
    method: "POST",
    body: { name: "Over Limit Product", description: "Should be throttled.", price: 10, unit: "kg", quantity: 5, available: true, location: "M4.5 Farm" },
  });
  assert.equal(blocked.response.status, 429);
  assert.ok(blocked.response.headers.get("retry-after"));

  assert.equal((await request("/products?limit=5")).response.status, 200, "public browsing is not rate limited");
  const otherFarmer = await makeFarmer("Unaffected Farmer");
  assert.equal((await request("/products/farmer", {
    token: otherFarmer.accessToken,
    method: "POST",
    body: { name: "Other Farmer Product", description: "Independent budget.", price: 12, unit: "kg", quantity: 2, available: true, location: "M4.5 Farm" },
  })).response.status, 201);
});

test("review submissions are limited per customer and isolated per account", async () => {
  const farmer = await makeFarmer("Review Limit Farmer");
  const products = [];
  for (let index = 1; index <= 4; index += 1) products.push(await approve(await createProduct(farmer.accessToken, `Review Limit Product ${index}`)));
  const buyer = await signup("Review Limit Buyer", "m45-review-limit");
  const buyerOrder = await order(buyer.accessToken, products);
  assert.equal(buyerOrder.response.status, 201);
  await markPaid(buyerOrder.data.order.id);

  for (const productId of products.slice(0, 3)) {
    assert.equal((await request(`/products/${productId}/reviews`, { token: buyer.accessToken, method: "POST", body: { rating: 5, review: "Within the review budget" } })).response.status, 201);
  }
  const limited = await request(`/products/${products[3]}/reviews`, { token: buyer.accessToken, method: "POST", body: { rating: 5, review: "Over the review budget" } });
  assert.equal(limited.response.status, 429);
  assert.ok(limited.response.headers.get("retry-after"));

  const otherBuyer = await signup("Other Review Buyer", "m45-review-other");
  const otherOrder = await order(otherBuyer.accessToken, [products[3]]);
  assert.equal(otherOrder.response.status, 201);
  await markPaid(otherOrder.data.order.id);
  assert.equal((await request(`/products/${products[3]}/reviews`, { token: otherBuyer.accessToken, method: "POST", body: { rating: 4, review: "Independent review budget" } })).response.status, 201);
});
