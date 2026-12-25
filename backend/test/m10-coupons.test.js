const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-m10-"));
process.env.NODE_ENV = "test";
process.env.ORDER_ADDRESS_ENCRYPTION_ACTIVE_KEY_VERSION = "1";
process.env.ORDER_ADDRESS_ENCRYPTION_KEY_V1 = "dd".repeat(32);
process.env.DEPLOYMENT_ENV = "test";
process.env.M3_TEST_SECURITY_BYPASS = "true";
process.env.JWT_SECRET = "m10-coupons-test-secret-never-use-in-production-123456";
process.env.DB_FILE = ":memory:";
process.env.ENV_FILE = path.join(root, "absent.env");
process.env.ORDER_RATE_LIMIT_MAX = "1000";

const database = require("../db");
const { all, get, run } = require("../sqlite");
const { createApp } = require("../index");
const {
  applyPaymentFailed,
  applyPaymentSucceeded,
  applyRefundSucceeded,
  bindProviderPaymentIntent,
  expireOverdueReservations,
} = require("../orderLifecycle");

const NOW = new Date("2026-12-06T12:00:00.000Z");
const ADDRESS = { name: "Coupon Buyer", phone: "+91 98765 43210", street: "12 Coupon Road", city: "Mysuru", pincode: "570001" };

async function removeMigration33(db) {
  for (const name of ["coupon_redemptions_validate_update", "coupon_redemptions_no_delete", "orders_coupon_snapshot_no_update", "orders_coupon_snapshot_validate_insert"]) {
    await run(db, `DROP TRIGGER IF EXISTS ${name}`);
  }
  await run(db, "DROP INDEX IF EXISTS idx_orders_coupon_id");
  for (const table of ["coupon_redemptions", "coupon_products", "coupon_categories"]) {
    await run(db, `DROP TABLE IF EXISTS ${table}`);
  }
  for (const column of ["coupon_snapshot_json", "coupon_code_snapshot", "coupon_id", "payable_minor", "discount_minor", "subtotal_minor"]) {
    const columns = await all(db, "PRAGMA table_info(orders)");
    if (columns.some((entry) => entry.name === column)) await run(db, `ALTER TABLE orders DROP COLUMN ${column}`);
  }
  await run(db, "DROP TABLE IF EXISTS coupons");
  await run(db, "DELETE FROM schema_migrations WHERE version=33");
}

async function startServer(app) {
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  return {
    close: () => new Promise((resolve) => server.close(resolve)),
    async request(url, { token, method = "GET", body, headers = {} } = {}) {
      const requestHeaders = { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers };
      if (token) requestHeaders.Authorization = `Bearer ${token}`;
      const response = await fetch(`${base}${url}`, {
        method, headers: requestHeaders,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: response.status, data: response.status === 204 ? null : await response.json().catch(() => null) };
    },
  };
}

let signupSequence = 0;
async function signup(api, name) {
  signupSequence += 1;
  const response = await api.request("/auth/signup", {
    method: "POST",
    body: { name, email: `m10-${signupSequence}-${Date.now()}@example.test`, password: "m10-coupon-password-123" },
  });
  assert.equal(response.status, 201, JSON.stringify(response.data));
  await run(api.db, "UPDATE users SET email_verified=1 WHERE id=?", [response.data.user.id]);
  return response.data;
}

async function makeFarmer(api, name) {
  const account = await signup(api, name);
  await run(api.db, "UPDATE users SET role='farmer' WHERE id=?", [account.user.id]);
  await run(api.db, `INSERT INTO farmer_applications(user_id,public_id,status,farm_name,full_name)
    VALUES(?,?,'approved',?,?)`, [account.user.id, `m10-${account.user.id}-public`, `${name} Farm`, name]);
  return account;
}

async function makeAdmin(api) {
  const account = await signup(api, "Coupon Admin");
  await run(api.db, "UPDATE users SET role='admin',is_admin=1 WHERE id=?", [account.user.id]);
  return account;
}

async function makeProduct(db, farmerId, name, priceMinor, categoryId) {
  const result = await run(db, `INSERT INTO products(owner_user_id,name,normalized_name,description,price,price_minor,
    unit,normalized_unit,quantity,reserved_quantity,available,approval_status,category_id,updated_at)
    VALUES(?,?,?,'',?,?,'kg','kg',10,0,1,'approved',?,CURRENT_TIMESTAMP)`,
  [farmerId, name, name.toLowerCase(), priceMinor / 100, priceMinor, categoryId]);
  return result.lastID;
}

async function harness(t) {
  const directory = fs.mkdtempSync(path.join(root, "case-"));
  const db = database.createDatabase(path.join(directory, "isolated.sqlite"));
  await db.ready;
  const app = createApp({ database: db, secret: process.env.JWT_SECRET, now: () => new Date(NOW) });
  const api = await startServer(app);
  api.db = db;
  t.after(async () => {
    await api.close();
    await db.closeAsync().catch(() => {});
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return api;
}

async function createCoupon(api, admin, overrides = {}, headers = {}) {
  const data = {
    code: "M10SAVE",
    discountType: "percentage",
    value: 1000,
    minimumSubtotalMinor: 0,
    maximumDiscountMinor: null,
    maxRedemptions: null,
    maxRedemptionsPerUser: 1,
    farmerUserId: null,
    startsAt: null,
    expiresAt: null,
    active: true,
    productIds: [],
    categoryIds: [],
    ...overrides,
  };
  return api.request("/admin/coupons", { token: admin.accessToken, method: "POST", headers, body: data });
}

async function checkout(api, customer, items, couponCode, idempotencyKey) {
  return api.request("/orders", {
    token: customer.accessToken,
    method: "POST",
    headers: idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {},
    body: { items, address: ADDRESS, ...(couponCode ? { couponCode } : {}) },
  });
}

test("migration 33 upgrades, repeats safely and rolls back all coupon DDL on injected failure", async (t) => {
  const fresh = database.createDatabase(path.join(root, "migration-fresh.sqlite"));
  await fresh.ready;
  t.after(async () => fresh.closeAsync().catch(() => {}));
  assert.equal((await get(fresh, "SELECT MAX(version) AS version FROM schema_migrations")).version, 47);
  for (const table of ["coupons", "coupon_products", "coupon_categories", "coupon_redemptions"]) {
    assert.ok((await all(fresh, `PRAGMA table_info(${table})`)).length > 0, `${table} was created`);
  }
  for (const column of ["subtotal_minor", "discount_minor", "payable_minor", "coupon_id", "coupon_code_snapshot", "coupon_snapshot_json"]) {
    assert.ok((await all(fresh, "PRAGMA table_info(orders)")).some((entry) => entry.name === column));
  }
  assert.deepEqual(await all(fresh, "PRAGMA foreign_key_check"), []);
  await database.migrateDatabase(fresh);
  assert.equal((await get(fresh, "SELECT COUNT(*) AS n FROM schema_migrations WHERE version=33")).n, 1);

  const upgrade = database.createDatabase(path.join(root, "migration-upgrade.sqlite"));
  await upgrade.ready;
  await removeMigration33(upgrade);
  const existingUser = await run(upgrade, "INSERT INTO users(name,email,password,password_hash,role,status,email_verified) VALUES('Existing Buyer','existing-buyer@example.test','x','x','customer','active',1)");
  const existingOrder = await run(upgrade, "INSERT INTO orders(user_id,items,total,status,address,legacy) VALUES(?,?,12.34,'Placed',?,1)",
    [existingUser.lastID, JSON.stringify([{ productId: 99, name: "Legacy Item", price: 12.34, qty: 1 }]), JSON.stringify(ADDRESS)]);
  await database.migrateDatabase(upgrade);
  assert.equal((await get(upgrade, "SELECT COUNT(*) AS n FROM schema_migrations WHERE version=33")).n, 1);
  assert.ok((await all(upgrade, "PRAGMA table_info(coupons)")).length > 0);
  assert.deepEqual(await get(upgrade, "SELECT subtotal_minor,discount_minor,payable_minor,coupon_id FROM orders WHERE id=?", [existingOrder.lastID]),
    { subtotal_minor: 1234, discount_minor: 0, payable_minor: 1234, coupon_id: null });
  assert.equal((await get(upgrade, "SELECT COUNT(*) AS n FROM orders WHERE id=? AND user_id=?", [existingOrder.lastID, existingUser.lastID])).n, 1);
  assert.deepEqual(await all(upgrade, "PRAGMA foreign_key_check"), []);
  await upgrade.closeAsync();

  const rollback = database.createDatabase(path.join(root, "migration-rollback.sqlite"));
  await rollback.ready;
  await removeMigration33(rollback);
  await run(rollback, "CREATE TRIGGER block_migration_33 BEFORE INSERT ON schema_migrations WHEN NEW.version=33 BEGIN SELECT RAISE(ABORT,'forced m10 rollback'); END");
  await assert.rejects(database.migrateDatabase(rollback), /forced m10 rollback/);
  assert.equal((await get(rollback, "SELECT COUNT(*) AS n FROM schema_migrations WHERE version=33")).n, 0);
  assert.equal((await get(rollback, "SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='coupons'")).n, 0);
  assert.equal((await all(rollback, "PRAGMA table_info(orders)")).some((entry) => entry.name === "coupon_id"), false);
  assert.equal((await get(rollback, "SELECT COUNT(*) AS n FROM sqlite_master WHERE type='trigger' AND name LIKE '%coupon%'")).n, 0);
  assert.equal((await get(rollback, "PRAGMA integrity_check")).integrity_check, "ok");
  await rollback.closeAsync();
});

test("coupon CRUD, farmer-scoped mixed cart discounts, idempotency and authorization", async (t) => {
  const api = await harness(t);
  const customer = await signup(api, "First Customer");
  const otherCustomer = await signup(api, "Second Customer");
  const farmer = await makeFarmer(api, "First Farmer");
  const otherFarmer = await makeFarmer(api, "Second Farmer");
  const admin = await makeAdmin(api);
  const category = await get(api.db, "SELECT id FROM product_categories WHERE active=1 AND parent_id IS NULL ORDER BY id LIMIT 1");
  const farmerProduct = await makeProduct(api.db, farmer.user.id, "Farmer A Rice", 1001, category.id);
  const otherProduct = await makeProduct(api.db, otherFarmer.user.id, "Farmer B Rice", 2000, category.id);

  assert.equal((await api.request("/admin/coupons", { token: customer.accessToken })).status, 403);
  const created = await createCoupon(api, admin, {
    code: "  farm12  ", value: 1250, minimumSubtotalMinor: 1000, maximumDiscountMinor: 120,
    maxRedemptions: 1, farmerUserId: farmer.user.id,
    productIds: [farmerProduct], categoryIds: [category.id],
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  assert.equal(created.data.coupon.code, "FARM12");
  const options = await api.request("/admin/coupons/options", { token: admin.accessToken });
  assert.ok(options.data.farmers.some((entry) => entry.id === farmer.user.id));
  const edited = await api.request(`/admin/coupons/${created.data.coupon.id}`, {
    token: admin.accessToken, method: "PATCH", body: {
      code: created.data.coupon.code, discountType: created.data.coupon.discountType, value: created.data.coupon.value,
      minimumSubtotalMinor: created.data.coupon.minimumSubtotalMinor, maximumDiscountMinor: created.data.coupon.maximumDiscountMinor,
      maxRedemptions: created.data.coupon.maxRedemptions, maxRedemptionsPerUser: created.data.coupon.maxRedemptionsPerUser,
      farmerUserId: created.data.coupon.farmerUserId, startsAt: null, expiresAt: null, active: true,
      productIds: created.data.coupon.productIds, categoryIds: created.data.coupon.categoryIds,
    },
  });
  assert.equal(edited.status, 200);
  assert.deepEqual(edited.data.coupon.productIds, [farmerProduct]);

  const items = [{ productId: farmerProduct, quantity: 1 }, { productId: otherProduct, quantity: 1 }];
  const preview = await api.request("/orders/coupons/validate", {
    token: customer.accessToken, method: "POST", body: { code: " farm12 ", items },
  });
  assert.equal(preview.status, 200, JSON.stringify(preview.data));
  assert.deepEqual(preview.data.quote, {
    code: "FARM12", discountType: "percentage", value: 1250,
    subtotalMinor: 3001, eligibleSubtotalMinor: 1001, discountMinor: 120, payableMinor: 2881,
  });
  assert.equal((await api.request("/orders/coupons/validate", {
    token: customer.accessToken, method: "POST", body: { code: "FARM12", items, discountMinor: 1 },
  })).status, 400, "customers cannot provide their own discount amount");

  const order = await checkout(api, customer, items, " farm12 ", "m10-first-order");
  assert.equal(order.status, 201, JSON.stringify(order.data));
  assert.equal(order.data.order.total, 28.81);
  assert.equal(order.data.order.discountMinor, 120);
  assert.equal(order.data.order.couponCode, "FARM12");
  assert.equal(order.data.order.items.find((line) => line.productId === farmerProduct).lineDiscountMinor, 120);
  assert.equal(order.data.order.items.find((line) => line.productId === otherProduct).lineDiscountMinor, 0);
  const savedSnapshot = await get(api.db, "SELECT subtotal_minor,discount_minor,payable_minor,coupon_code_snapshot,coupon_snapshot_json FROM orders WHERE id=?", [order.data.order.id]);
  assert.deepEqual(savedSnapshot, {
    subtotal_minor: 3001, discount_minor: 120, payable_minor: 2881,
    coupon_code_snapshot: "FARM12",
    coupon_snapshot_json: JSON.stringify({
      code: "FARM12", discountType: "percentage", value: 1250,
      eligibleSubtotalMinor: 1001, discountMinor: 120, appliedAt: "2026-12-06 12:00:00",
    }),
  });
  const replay = await checkout(api, customer, items, "FARM12", "m10-first-order");
  assert.equal(replay.status, 200);
  assert.equal(replay.data.replayed, true);
  assert.equal(replay.data.order.id, order.data.order.id);
  assert.equal((await get(api.db, "SELECT COUNT(*) AS n FROM coupon_redemptions WHERE order_id=?", [order.data.order.id])).n, 1);
  assert.equal((await checkout(api, customer, items, null, "m10-first-order")).status, 409, "idempotency identity includes coupon code");
  assert.equal((await api.request(`/orders/${order.data.order.id}`, { token: otherCustomer.accessToken })).status, 404, "orders cannot be read across customer accounts");
  await assert.rejects(run(api.db, "UPDATE orders SET discount_minor=0 WHERE id=?", [order.data.order.id]), /immutable/);
  await assert.rejects(run(api.db, `INSERT INTO orders(user_id,items,total,status,payment_status,currency,address,
    subtotal_minor,discount_minor,payable_minor,coupon_id,coupon_code_snapshot,coupon_snapshot_json)
    SELECT user_id,items,1,status,payment_status,currency,address,subtotal_minor,discount_minor,payable_minor,
      coupon_id,coupon_code_snapshot,coupon_snapshot_json FROM orders WHERE id=?`, [order.data.order.id]), /inconsistent/);

  const blocked = await checkout(api, otherCustomer, items, "FARM12", "m10-other-order");
  assert.equal(blocked.status, 409, "active reservation consumes global redemption capacity");
  const cancelled = await api.request(`/orders/${order.data.order.id}/cancel`, { token: customer.accessToken, method: "POST", body: {} });
  assert.equal(cancelled.status, 200);
  assert.equal((await get(api.db, "SELECT status FROM coupon_redemptions WHERE order_id=?", [order.data.order.id])).status, "released");
  const stock = await get(api.db, "SELECT quantity,reserved_quantity FROM products WHERE id=?", [farmerProduct]);
  assert.equal(stock.quantity, 10);
  assert.equal(stock.reserved_quantity, 0);

  const nextOrder = await checkout(api, otherCustomer, items, "FARM12", "m10-second-order");
  assert.equal(nextOrder.status, 201, "released capacity can be reserved by another customer");
});

test("per-customer coupon limits preserve explicit unlimited values on create and update", async (t) => {
  const api = await harness(t);
  const customer = await signup(api, "Unlimited Coupon Customer");
  const farmer = await makeFarmer(api, "Unlimited Coupon Farmer");
  const admin = await makeAdmin(api);
  const category = await get(api.db, "SELECT id FROM product_categories WHERE active=1 AND parent_id IS NULL ORDER BY id LIMIT 1");
  const product = await makeProduct(api.db, farmer.user.id, "Unlimited Coupon Rice", 1000, category.id);

  const unlimited = await createCoupon(api, admin, { code: "UNLIMITED", maxRedemptionsPerUser: null });
  assert.equal(unlimited.status, 201, JSON.stringify(unlimited.data));
  assert.equal(unlimited.data.coupon.maxRedemptionsPerUser, null);
  assert.equal((await get(api.db, "SELECT max_redemptions_per_user FROM coupons WHERE id=?", [unlimited.data.coupon.id])).max_redemptions_per_user, null);

  const firstUse = await checkout(api, customer, [{ productId: product, quantity: 1 }], "UNLIMITED", "m10-unlimited-first");
  const secondUse = await checkout(api, customer, [{ productId: product, quantity: 1 }], "UNLIMITED", "m10-unlimited-second");
  assert.equal(firstUse.status, 201, JSON.stringify(firstUse.data));
  assert.equal(secondUse.status, 201, JSON.stringify(secondUse.data));

  const omitted = await createCoupon(api, admin, { code: "DEFAULTLIMIT", maxRedemptionsPerUser: undefined });
  assert.equal(omitted.status, 201, JSON.stringify(omitted.data));
  assert.equal(omitted.data.coupon.maxRedemptionsPerUser, 1);
  assert.equal((await get(api.db, "SELECT max_redemptions_per_user FROM coupons WHERE id=?", [omitted.data.coupon.id])).max_redemptions_per_user, 1);

  const finite = await createCoupon(api, admin, { code: "FINITELIMIT", maxRedemptionsPerUser: 4 });
  assert.equal(finite.status, 201, JSON.stringify(finite.data));
  assert.equal(finite.data.coupon.maxRedemptionsPerUser, 4);
  assert.equal((await get(api.db, "SELECT max_redemptions_per_user FROM coupons WHERE id=?", [finite.data.coupon.id])).max_redemptions_per_user, 4);
  const unchanged = await api.request(`/admin/coupons/${finite.data.coupon.id}`, {
    token: admin.accessToken, method: "PATCH", body: {},
  });
  assert.equal(unchanged.status, 200, JSON.stringify(unchanged.data));
  assert.equal(unchanged.data.coupon.maxRedemptionsPerUser, 4, "omitted update field preserves the existing finite limit");
  const updated = await api.request(`/admin/coupons/${finite.data.coupon.id}`, {
    token: admin.accessToken, method: "PATCH", body: { maxRedemptionsPerUser: null },
  });
  assert.equal(updated.status, 200, JSON.stringify(updated.data));
  assert.equal(updated.data.coupon.maxRedemptionsPerUser, null);
  assert.equal((await get(api.db, "SELECT max_redemptions_per_user FROM coupons WHERE id=?", [finite.data.coupon.id])).max_redemptions_per_user, null);
});

test("fixed discounts, percentage rounding, minimums, restrictions and coupon availability", async (t) => {
  const api = await harness(t);
  const customer = await signup(api, "Calculator Customer");
  const farmer = await makeFarmer(api, "Calculator Farmer");
  const admin = await makeAdmin(api);
  const category = await get(api.db, "SELECT id FROM product_categories WHERE active=1 AND parent_id IS NULL ORDER BY id LIMIT 1");
  const product = await makeProduct(api.db, farmer.user.id, "Calculator Lentils", 1001, category.id);
  const otherProduct = await makeProduct(api.db, farmer.user.id, "Other Lentils", 2000, category.id);
  const items = [{ productId: product, quantity: 1 }];

  const rounded = await createCoupon(api, admin, { code: "ROUND", value: 1250, maximumDiscountMinor: 120, productIds: [product] });
  assert.equal(rounded.status, 201, JSON.stringify(rounded.data));
  const quote = await api.request("/orders/coupons/validate", { token: customer.accessToken, method: "POST", body: { code: "round", items } });
  assert.equal(quote.data.quote.discountMinor, 120, "12.5% rounds down to 125 paise before the 120-paise cap");

  const fixed = await createCoupon(api, admin, {
    code: "FIXED", discountType: "fixed", value: 350, maximumDiscountMinor: 300,
    minimumSubtotalMinor: 1000, maxRedemptionsPerUser: 2,
  });
  assert.equal(fixed.status, 201, JSON.stringify(fixed.data));
  const fixedQuote = await api.request("/orders/coupons/validate", { token: customer.accessToken, method: "POST", body: { code: "FIXED", items } });
  assert.equal(fixedQuote.data.quote.discountMinor, 300);
  const minimum = await createCoupon(api, admin, { code: "MINIMUM", minimumSubtotalMinor: 1002 });
  assert.equal(minimum.status, 201);
  const belowMinimum = await api.request("/orders/coupons/validate", { token: customer.accessToken, method: "POST", body: { code: "MINIMUM", items } });
  assert.equal(belowMinimum.status, 422);
  assert.equal(belowMinimum.data.reason, "minimum_not_met");
  const unknown = await api.request("/orders/coupons/validate", { token: customer.accessToken, method: "POST", body: { code: "NOPE", items } });
  assert.equal(unknown.status, 422);
  assert.match(unknown.data.error, /not found/i);
  const invalid = await api.request("/orders/coupons/validate", { token: customer.accessToken, method: "POST", body: { code: "bad code", items } });
  assert.equal(invalid.status, 400);

  const future = await createCoupon(api, admin, { code: "FUTURE", startsAt: "2026-12-07T00:00:00Z" });
  assert.equal(future.status, 201, JSON.stringify(future.data));
  assert.equal((await api.request("/orders/coupons/validate", { token: customer.accessToken, method: "POST", body: { code: "FUTURE", items } })).data.reason, "not_started");
  const expired = await createCoupon(api, admin, { code: "EXPIRED", expiresAt: "2026-12-06T11:59:59Z" });
  assert.equal(expired.status, 201);
  assert.equal((await api.request("/orders/coupons/validate", { token: customer.accessToken, method: "POST", body: { code: "EXPIRED", items } })).data.reason, "expired");
  const inactive = await createCoupon(api, admin, { code: "OFF", active: false });
  assert.equal(inactive.status, 201);
  assert.equal((await api.request("/orders/coupons/validate", { token: customer.accessToken, method: "POST", body: { code: "OFF", items } })).data.reason, "inactive");
  const noEligible = await api.request("/orders/coupons/validate", {
    token: customer.accessToken, method: "POST", body: { code: "ROUND", items: [{ productId: otherProduct, quantity: 1 }] },
  });
  assert.equal(noEligible.data.reason, "no_eligible_items");
});

test("redemption limits serialize concurrent checkouts and customer limits include reservations", async (t) => {
  const api = await harness(t);
  const first = await signup(api, "Concurrent Customer One");
  const second = await signup(api, "Concurrent Customer Two");
  const farmer = await makeFarmer(api, "Concurrent Farmer");
  const admin = await makeAdmin(api);
  const category = await get(api.db, "SELECT id FROM product_categories WHERE active=1 AND parent_id IS NULL ORDER BY id LIMIT 1");
  const product = await makeProduct(api.db, farmer.user.id, "Concurrent Potatoes", 1200, category.id);
  const global = await createCoupon(api, admin, { code: "GLOBAL1", maxRedemptions: 1 });
  assert.equal(global.status, 201);
  const results = await Promise.all([
    checkout(api, first, [{ productId: product, quantity: 1 }], "GLOBAL1", "m10-race-one"),
    checkout(api, second, [{ productId: product, quantity: 1 }], "GLOBAL1", "m10-race-two"),
  ]);
  assert.deepEqual(results.map((result) => result.status).sort(), [201, 409]);
  assert.equal((await get(api.db, "SELECT COUNT(*) AS n FROM coupon_redemptions WHERE coupon_id=? AND status='reserved'", [global.data.coupon.id])).n, 1);

  const perUser = await createCoupon(api, admin, { code: "PERUSER", maxRedemptions: 10, maxRedemptionsPerUser: 1 });
  assert.equal(perUser.status, 201);
  const initial = await checkout(api, first, [{ productId: product, quantity: 1 }], "PERUSER", "m10-per-user-one");
  assert.equal(initial.status, 201);
  const secondUse = await checkout(api, first, [{ productId: product, quantity: 1 }], "PERUSER", "m10-per-user-two");
  assert.equal(secondUse.status, 409);
  assert.match(secondUse.data.error, /use limit/i);
});

test("cancellation, expiry, failed payment, successful payment, duplicate callbacks and refunds transition redemption once", async (t) => {
  const api = await harness(t);
  const customer = await signup(api, "Lifecycle Customer");
  const farmer = await makeFarmer(api, "Lifecycle Farmer");
  const admin = await makeAdmin(api);
  const category = await get(api.db, "SELECT id FROM product_categories WHERE active=1 AND parent_id IS NULL ORDER BY id LIMIT 1");
  const product = await makeProduct(api.db, farmer.user.id, "Lifecycle Beans", 1000, category.id);
  const item = [{ productId: product, quantity: 1 }];

  for (const code of ["CANCEL", "EXPIRE", "FAIL", "PAID"]) assert.equal((await createCoupon(api, admin, { code })).status, 201);
  const cancelled = await checkout(api, customer, item, "CANCEL", "m10-cancel");
  assert.equal(cancelled.status, 201);
  assert.equal((await api.request(`/orders/${cancelled.data.order.id}/cancel`, { token: customer.accessToken, method: "POST", body: {} })).status, 200);
  assert.equal((await api.request(`/orders/${cancelled.data.order.id}/cancel`, { token: customer.accessToken, method: "POST", body: {} })).status, 200);
  assert.equal((await get(api.db, "SELECT status FROM coupon_redemptions WHERE order_id=?", [cancelled.data.order.id])).status, "released");

  const expired = await checkout(api, customer, item, "EXPIRE", "m10-expire");
  await run(api.db, "UPDATE orders SET reservation_expires_at='2026-12-06 11:59:00' WHERE id=?", [expired.data.order.id]);
  assert.deepEqual(await expireOverdueReservations(api.db, { now: NOW }), { scanned: 1, expired: 1 });
  assert.equal((await get(api.db, "SELECT status FROM coupon_redemptions WHERE order_id=?", [expired.data.order.id])).status, "released");

  const failed = await checkout(api, customer, item, "FAIL", "m10-fail");
  const paymentFailure = await applyPaymentFailed(api.db, { orderId: failed.data.order.id, now: NOW });
  assert.equal(paymentFailure.order.payment_status, "failed");
  assert.equal((await applyPaymentFailed(api.db, { orderId: failed.data.order.id, now: NOW })).duplicate, true);
  assert.equal((await get(api.db, "SELECT status FROM coupon_redemptions WHERE order_id=?", [failed.data.order.id])).status, "released");

  const paid = await checkout(api, customer, item, "PAID", "m10-paid");
  await run(api.db, "INSERT INTO payment_providers(provider,display_name,active) VALUES('m10test','M10 test',1)");
  const payment = { orderId: paid.data.order.id, provider: "m10test", providerEventId: "m10-capture-1", amountMinor: 900, currency: "INR", providerPaymentIntentId: "m10-intent-1", providerPaymentReference: "m10-payment-1", verifiedAt: "2026-12-06T12:00:00.000Z", now: NOW };
  await bindProviderPaymentIntent(api.db, { orderId: payment.orderId, provider: payment.provider, providerPaymentIntentId: payment.providerPaymentIntentId, providerPaymentReference: payment.providerPaymentReference, now: NOW });
  assert.equal((await applyPaymentSucceeded(api.db, payment)).outcome, "applied");
  assert.equal((await get(api.db, "SELECT status FROM coupon_redemptions WHERE order_id=?", [payment.orderId])).status, "consumed");
  const duplicate = await applyPaymentSucceeded(api.db, payment);
  assert.equal(duplicate.duplicate, true);
  assert.equal((await get(api.db, "SELECT status FROM coupon_redemptions WHERE order_id=?", [payment.orderId])).status, "consumed");
  const beforeRefund = await get(api.db, "SELECT coupon_snapshot_json,discount_minor FROM orders WHERE id=?", [payment.orderId]);
  const refund = await applyRefundSucceeded(api.db, {
    orderId: payment.orderId, provider: payment.provider, providerEventId: "m10-refund-1",
    amountMinor: 900, currency: "INR", providerPaymentIntentId: payment.providerPaymentIntentId,
    providerPaymentReference: payment.providerPaymentReference, verifiedAt: "2026-12-06T12:10:00.000Z", now: new Date("2026-12-06T12:10:00Z"),
  });
  assert.equal(refund.outcome, "applied");
  assert.equal((await get(api.db, "SELECT status FROM coupon_redemptions WHERE order_id=?", [payment.orderId])).status, "consumed");
  assert.deepEqual(await get(api.db, "SELECT coupon_snapshot_json,discount_minor FROM orders WHERE id=?", [payment.orderId]), beforeRefund);
});

test("coupon administration paginates safely and records create, activation and archive in the M20 audit stream", async (t) => {
  const api = await harness(t);
  const admin = await makeAdmin(api);
  const created = [];
  for (const code of ["PAGEA", "PAGEB", "PAGEC"]) {
    const startsAt = code === "PAGEC" ? `${(await get(api.db, "SELECT datetime('now','+1 day') AS future")).future.replace(" ", "T")}Z` : null;
    // A client-supplied request ID must never be trusted as the audit correlation ID.
    const headers = code === "PAGEC" ? { "X-Request-Id": "client-chosen-request-id" } : {};
    const result = await createCoupon(api, admin, { code, startsAt }, headers);
    assert.equal(result.status, 201, JSON.stringify(result.data));
    created.push(result.data.coupon.id);
  }

  const first = await api.request("/admin/coupons?limit=2&offset=0", { token: admin.accessToken });
  assert.equal(first.status, 200);
  assert.equal(first.data.coupons.length, 2);
  assert.deepEqual(first.data.pagination, { limit: 2, offset: 0, total: 3, hasMore: true });
  const second = await api.request("/admin/coupons?limit=2&offset=2", { token: admin.accessToken });
  assert.equal(second.data.coupons.length, 1);
  assert.deepEqual(second.data.pagination, { limit: 2, offset: 2, total: 3, hasMore: false });
  assert.deepEqual([...first.data.coupons, ...second.data.coupons].map((coupon) => coupon.id), created.reverse());
  assert.equal((await api.request("/admin/coupons?limit=0", { token: admin.accessToken })).status, 400);
  assert.equal((await api.request("/admin/coupons?offset=-1", { token: admin.accessToken })).status, 400);
  const scheduled = await api.request("/admin/coupons?status=scheduled", { token: admin.accessToken });
  assert.deepEqual(scheduled.data.coupons.map((coupon) => coupon.code), ["PAGEC"]);
  assert.equal(scheduled.data.pagination.total, 1);
  const active = await api.request("/admin/coupons?status=active", { token: admin.accessToken });
  assert.equal(active.data.pagination.total, 2, "scheduled coupons are not reported as currently active");

  const couponId = created[0];
  for (const active of [false, true]) {
    const updated = await api.request(`/admin/coupons/${couponId}`, {
      token: admin.accessToken, method: "PATCH", body: { active },
    });
    assert.equal(updated.status, 200, JSON.stringify(updated.data));
    assert.equal(updated.data.coupon.active, active);
  }
  assert.equal((await api.request(`/admin/coupons/${couponId}/archive`, {
    token: admin.accessToken, method: "POST", body: {},
  })).status, 200);

  const events = await all(api.db, "SELECT action,request_id,metadata_json FROM admin_activity_events WHERE entity_type='coupon' AND entity_id=? ORDER BY rowid", [String(couponId)]);
  assert.deepEqual(events.map((event) => event.action), ["coupon.created", "coupon.updated", "coupon.updated", "coupon.archived"]);
  assert.ok(events.every((event) => {
    const metadata = JSON.parse(event.metadata_json);
    return !Object.hasOwn(metadata, "email") && !Object.hasOwn(metadata, "token") && !Object.hasOwn(metadata, "password");
  }));
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  assert.ok(events.every((event) => uuid.test(event.request_id)), "coupon audit events record the server-generated request ID");
  assert.ok(events.every((event) => event.request_id !== "client-chosen-request-id"), "client-supplied request IDs are ignored");
  assert.equal(new Set(events.map((event) => event.request_id)).size, events.length, "each coupon mutation keeps its own request ID");
});

test.after(async () => {
  await database.closeAsync().catch(() => {});
  fs.rmSync(root, { recursive: true, force: true });
});
