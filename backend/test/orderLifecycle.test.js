const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-lifecycle-test-"));
process.env.NODE_ENV = "test";
process.env.ORDER_ADDRESS_ENCRYPTION_ACTIVE_KEY_VERSION = "1";
process.env.ORDER_ADDRESS_ENCRYPTION_KEY_V1 = "dd".repeat(32);
process.env.JWT_SECRET = "lifecycle-test-secret-never-use-in-production-123456";
process.env.DB_FILE = path.join(root, "lifecycle.sqlite");
process.env.ENV_FILE = path.join(root, "absent.env");
process.env.AUTH_RATE_LIMIT_MAX = "1000";
// This file builds several distinct actors per database; keep the real signup
// limiter in place but give the isolated test enough capacity for its fixtures.
process.env.AUTH_RL_SIGNUP_MAX = "1000";
process.env.ORDER_RATE_LIMIT_MAX = "1000";
process.env.REVIEW_RATE_LIMIT_MAX = "1000";

const db = require("../db");
const { createApp } = require("../index");
const { all, get, run, transaction } = require("../sqlite");
const { createSessionInTransaction } = require("../authSessions");
const {
  ORDER_STATUS,
  PAYMENT_STATUS,
  applyPaymentSucceeded,
  bindProviderPaymentIntent,
  expireOverdueReservations,
  startReservationExpiryWorker,
} = require("../orderLifecycle");

const ADDRESS = { name: "Lifecycle Customer", phone: "+91 98765 43210", street: "12 Test Road", city: "Mysuru", pincode: "570001" };
const PAST = "2000-01-01 00:00:00";

// Verified capture helper. The provider event id, payment-intent id and payment
// reference are deliberately distinct so a test can prove they are not
// conflated, and every call supplies the now-mandatory currency and amount.
function pay(database, { orderId, providerEventId, amountMinor, ...overrides } = {}) {
  return (async () => {
    await run(database, "INSERT OR IGNORE INTO payment_providers(provider,display_name,active) VALUES('testpay','Test Provider',1)");
    const providerPaymentIntentId = overrides.providerPaymentIntentId || `intent_order_${orderId}`;
    const providerPaymentReference = overrides.providerPaymentReference || `payment_order_${orderId}`;
    const currentOrder = await get(database, "SELECT status,payment_status,legacy FROM orders WHERE id=?", [orderId]);
    if (currentOrder && Number(currentOrder.legacy) !== 1 && currentOrder.status === ORDER_STATUS.PENDING_PAYMENT && currentOrder.payment_status === PAYMENT_STATUS.PENDING) {
      await bindProviderPaymentIntent(database, { orderId, provider: "testpay", providerPaymentIntentId, providerPaymentReference });
    }
    return applyPaymentSucceeded(database, {
    orderId,
    provider: "testpay",
    providerEventId,
    amountMinor,
    currency: "INR",
    providerPaymentIntentId,
    providerPaymentReference,
    verifiedAt: new Date().toISOString(),
    ...overrides,
    });
  })();
}

async function startServer(app) {
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  return {
    server,
    close: () => new Promise((resolve) => server.close(resolve)),
    async request(url, { token, method = "GET", body, headers = {} } = {}) {
      const requestHeaders = { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers };
      if (token) requestHeaders.Authorization = `Bearer ${token}`;
      const response = await fetch(`${base}${url}`, { method, headers: requestHeaders, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: response.status, headers: response.headers, data: response.status === 204 ? null : await response.json().catch(() => null) };
    },
  };
}

let emailSequence = 0;
async function signup(api, name) {
  emailSequence += 1;
  const result = await api.request("/auth/signup", {
    method: "POST",
    body: { name, email: `lifecycle.${emailSequence}.${Date.now()}@lifecycle.example.test`, password: "lifecycle-password-123" },
  });
  assert.equal(result.status, 201, JSON.stringify(result.data));
  // M23.10 fixture: production checkout and farmer routes require a verified
  // address, so the isolated test account is activated explicitly.
  await run(api.db, "UPDATE users SET email_verified=1, email_verified_at=COALESCE(email_verified_at,CURRENT_TIMESTAMP) WHERE id=?", [result.data.user.id]);
  return result.data;
}

async function makeFarmer(api, database, name) {
  const account = await signup(api, name);
  await run(database, "UPDATE users SET role='farmer' WHERE id=?", [account.user.id]);
  await run(database, "INSERT INTO farmer_applications(user_id,status,farm_name,full_name) VALUES(?,'approved',?,?)", [account.user.id, `${name} Farm`, name]);
  return account;
}

async function makeAdmin(api, database, name) {
  const account = await signup(api, name);
  await run(database, "UPDATE users SET role='admin',is_admin=1,mfa_enabled=1 WHERE id=?", [account.user.id]);
  // A real session row with a completed second factor, so the production admin
  // middleware still authorizes the request instead of being bypassed.
  const user = await get(database, "SELECT * FROM users WHERE id=?", [account.user.id]);
  let session;
  await transaction(database, async () => {
    session = await createSessionInTransaction(database, user,
      { get: () => "M23.10 lifecycle integration test", ip: "127.0.0.1", socket: { remoteAddress: "127.0.0.1" } },
      process.env.JWT_SECRET, { mfaCompleted: true });
  });
  return { ...account, accessToken: session.response.accessToken };
}

let cachedCategoryId = null;
async function categoryId(database) {
  if (cachedCategoryId === null) {
    cachedCategoryId = (await get(database, "SELECT id FROM product_categories WHERE active=1 AND parent_id IS NULL ORDER BY id LIMIT 1")).id;
  }
  return cachedCategoryId;
}

async function makeProduct(database, farmerId, name, price, { quantity = 5 } = {}) {
  const category = await categoryId(database);
  const inserted = await run(database, `INSERT INTO products(owner_user_id,name,normalized_name,description,price,price_minor,unit,normalized_unit,quantity,available,approval_status,category_id,updated_at)
    VALUES(?,?,?,'',?,?,'kg','kg',?,1,'approved',?,CURRENT_TIMESTAMP)`,
  [farmerId, name, name.toLowerCase(), price, Math.round(price * 100), quantity, category]);
  return inserted.lastID;
}

async function makeHarness(t, options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-lifecycle-case-"));
  const database = db.createDatabase(path.join(directory, "case.sqlite"));
  await database.ready;
  const app = createApp({ database, secret: process.env.JWT_SECRET, allowedOrigins: ["http://localhost:5173"], ...options });
  const api = await startServer(app);
  api.db = database;
  t.after(async () => {
    await api.close();
    await database.closeAsync().catch(() => {});
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return { api, database };
}

function checkout(api, token, productId, quantity = 1, extra = {}) {
  return api.request("/orders", { token, method: "POST", body: { items: [{ productId, quantity }], address: ADDRESS, ...extra } });
}

async function stock(database, productId) {
  return (await get(database, "SELECT quantity,available FROM products WHERE id=?", [productId]));
}

async function reservationStock(database, productId) {
  return get(database, "SELECT quantity,reserved_quantity,available,auto_sold_out,approval_status,archived_at FROM products WHERE id=?", [productId]);
}

async function ledgerRows(database, orderId) {
  return all(database, "SELECT * FROM payment_events WHERE order_id=? ORDER BY id", [orderId]);
}

test("checkout reserves stock, prices server-side and rejects self-orders", async (t) => {
  await db.ready;
  const { api, database } = await makeHarness(t);
  const farmerA = await makeFarmer(api, database, "Lifecycle Farmer A");
  const farmerB = await makeFarmer(api, database, "Lifecycle Farmer B");
  const customer = await signup(api, "Lifecycle Customer");
  const apples = await makeProduct(database, farmerA.user.id, "Lifecycle Apples", 42.5, { quantity: 5 });
  const pears = await makeProduct(database, farmerB.user.id, "Lifecycle Pears", 10, { quantity: 4 });

  // A customer may order another farmer's product; client-supplied prices are ignored.
  const placed = await api.request("/orders", {
    token: customer.accessToken,
    method: "POST",
    body: { items: [{ productId: apples, quantity: 2, price: 0.01 }], address: ADDRESS },
  });
  assert.equal(placed.status, 201, JSON.stringify(placed.data));
  assert.equal(placed.data.order.status, ORDER_STATUS.PENDING_PAYMENT);
  assert.equal(placed.data.order.paymentStatus, PAYMENT_STATUS.PENDING);
  assert.equal(placed.data.order.total, 85);
  assert.equal(placed.data.order.items[0].price, 42.5);
  assert.equal(placed.data.order.canCancel, true);
  assert.match(placed.data.order.reservationExpiresAt, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  const publicList = await api.request("/products");
  const publicProduct = publicList.data.products.find((item) => item.id === apples);
  assert.ok(publicProduct);
  for (const field of ["reserved_quantity", "on_hand_quantity", "auto_sold_out"]) assert.equal(Object.hasOwn(publicProduct, field), false);
  const publicDetail = await api.request(`/products/${apples}`);
  for (const field of ["reserved_quantity", "on_hand_quantity", "auto_sold_out"]) assert.equal(Object.hasOwn(publicDetail.data.product, field), false);
  const publicSearch = await api.request("/products?q=Lifecycle%20Apples");
  const searchedProduct = publicSearch.data.products.find((item) => item.id === apples);
  assert.ok(searchedProduct);
  for (const field of ["reserved_quantity", "on_hand_quantity", "auto_sold_out"]) assert.equal(Object.hasOwn(searchedProduct, field), false);
  const comparison = await api.request("/marketplace/price-comparison?q=Lifecycle%20Apples");
  const comparisonGroup = comparison.data.groups.find((group) => group.name === "Lifecycle Apples");
  assert.ok(comparisonGroup);
  for (const offer of comparisonGroup.offers) for (const field of ["reserved_quantity", "on_hand_quantity", "auto_sold_out"]) assert.equal(Object.hasOwn(offer, field), false);
  const productOffers = await api.request(`/marketplace/products/${apples}/offers`);
  assert.ok(productOffers.data.offers.length);
  for (const offer of productOffers.data.offers) for (const field of ["reserved_quantity", "on_hand_quantity", "auto_sold_out"]) assert.equal(Object.hasOwn(offer, field), false);
  const farmerProducts = await api.request("/products/mine", { token: farmerA.accessToken });
  const managedProduct = farmerProducts.data.products.find((item) => item.id === apples);
  assert.ok(managedProduct);
  assert.equal(managedProduct.reserved_quantity, 2, "farmer management retains internal stock accounting");
  const admin = await makeAdmin(api, database, "Inventory Privacy Admin");
  const adminProducts = await api.request("/admin/products?status=approved", { token: admin.accessToken });
  const adminProduct = adminProducts.data.products.find((item) => item.id === apples);
  assert.ok(adminProduct);
  assert.equal(adminProduct.reserved_quantity, 2, "admin management retains internal stock accounting");
  assert.deepEqual(await stock(database, apples), { quantity: 3, available: 1 });

  const detail = await api.request(`/orders/${placed.data.order.id}`, { token: customer.accessToken });
  assert.equal(detail.status, 200);
  assert.equal(detail.data.order.paymentStatus, PAYMENT_STATUS.PENDING);

  // Duplicate product lines and insufficient stock are rejected without side effects.
  const duplicate = await api.request("/orders", { token: customer.accessToken, method: "POST", body: { items: [{ productId: apples, quantity: 1 }, { productId: apples, quantity: 1 }], address: ADDRESS } });
  assert.equal(duplicate.status, 400);
  const tooMany = await checkout(api, customer.accessToken, apples, 4);
  assert.equal(tooMany.status, 409);
  assert.equal((await stock(database, apples)).quantity, 3);

  // A farmer cannot order their own product, directly or inside a mixed cart.
  const selfOrder = await checkout(api, farmerA.accessToken, apples, 1);
  assert.equal(selfOrder.status, 403);
  assert.match(selfOrder.data.error, /cannot order a product that you own/);
  assert.equal((await stock(database, apples)).quantity, 3);
  assert.equal((await get(database, "SELECT COUNT(*) AS n FROM orders WHERE user_id=?", [farmerA.user.id])).n, 0);
  assert.equal((await stock(database, pears)).quantity, 4);

  const mixed = await api.request("/orders", { token: farmerB.accessToken, method: "POST", body: { items: [{ productId: pears, quantity: 1 }, { productId: apples, quantity: 1 }], address: ADDRESS } });
  assert.equal(mixed.status, 403);
  assert.equal((await stock(database, pears)).quantity, 4, "the buyer's own line is not reserved");
  assert.equal((await stock(database, apples)).quantity, 3, "the other farmer's line is not reserved either");
  assert.equal((await get(database, "SELECT COUNT(*) AS n FROM orders WHERE user_id=?", [farmerB.user.id])).n, 0);

  // Concurrent checkout of the final unit: exactly one succeeds, stock never goes negative.
  const lastUnit = await makeProduct(database, farmerA.user.id, "Lifecycle Last Unit", 5, { quantity: 1 });
  const buyerOne = await signup(api, "Lifecycle Race One");
  const buyerTwo = await signup(api, "Lifecycle Race Two");
  const [first, second] = await Promise.all([
    checkout(api, buyerOne.accessToken, lastUnit, 1),
    checkout(api, buyerTwo.accessToken, lastUnit, 1),
  ]);
  const statuses = [first.status, second.status].sort();
  assert.equal(statuses[0], 201, "exactly one checkout succeeds");
  assert.ok([400, 409].includes(statuses[1]), `the loser is rejected as stock-related (got ${statuses[1]})`);
  assert.deepEqual(await stock(database, lastUnit), { quantity: 0, available: 0 });
  assert.equal((await get(database, "SELECT COUNT(*) AS n FROM orders WHERE EXISTS (SELECT 1 FROM json_each(orders.items) WHERE CAST(json_extract(value,'$.productId') AS INTEGER)=?)", [lastUnit])).n, 1);
});

test("reservation expiry restores stock exactly once and never touches paid orders", async (t) => {
  await db.ready;
  const { api, database } = await makeHarness(t);
  const farmer = await makeFarmer(api, database, "Expiry Farmer");
  const customer = await signup(api, "Expiry Customer");
  const product = await makeProduct(database, farmer.user.id, "Expiry Wheat", 10, { quantity: 5 });

  const order = (await checkout(api, customer.accessToken, product, 2)).data.order;
  assert.deepEqual(await stock(database, product), { quantity: 3, available: 1 });
  await run(database, "UPDATE orders SET reservation_expires_at=? WHERE id=?", [PAST, order.id]);

  const first = await expireOverdueReservations(database, { limit: 10 });
  assert.deepEqual(first, { scanned: 1, expired: 1 });
  assert.deepEqual(await stock(database, product), { quantity: 5, available: 1 });
  const expiredOrder = await get(database, "SELECT status,payment_status,inventory_reserved,stock_restored_at FROM orders WHERE id=?", [order.id]);
  assert.equal(expiredOrder.status, ORDER_STATUS.EXPIRED);
  assert.equal(expiredOrder.payment_status, PAYMENT_STATUS.PENDING);
  assert.equal(expiredOrder.inventory_reserved, 0);
  assert.ok(expiredOrder.stock_restored_at);

  // Repeated sweeps cannot double-restock.
  assert.deepEqual(await expireOverdueReservations(database, { limit: 10 }), { scanned: 0, expired: 0 });
  assert.equal((await stock(database, product)).quantity, 5);

  // A paid order is not expired and its stock is not restored, even if a stale
  // deadline is still present on the row.
  const paidOrder = (await checkout(api, customer.accessToken, product, 1)).data.order;
  const paid = await pay(database, { orderId: paidOrder.id, providerEventId: `evt-paid-${paidOrder.id}`, amountMinor: 1000 });
  assert.equal(paid.order.status, ORDER_STATUS.CONFIRMED);
  assert.equal(paid.order.payment_status, PAYMENT_STATUS.PAID);
  await run(database, "UPDATE orders SET reservation_expires_at=? WHERE id=?", [PAST, paidOrder.id]);
  assert.deepEqual(await expireOverdueReservations(database, { limit: 10 }), { scanned: 0, expired: 0 });
  assert.equal((await stock(database, product)).quantity, 4);
  assert.equal((await get(database, "SELECT status FROM orders WHERE id=?", [paidOrder.id])).status, ORDER_STATUS.CONFIRMED);

  // A worker started after a restart recovers everything already overdue.
  const overdueOne = (await checkout(api, customer.accessToken, product, 1)).data.order;
  const overdueTwo = (await checkout(api, customer.accessToken, product, 1)).data.order;
  await run(database, "UPDATE orders SET reservation_expires_at=? WHERE id IN (?,?)", [PAST, overdueOne.id, overdueTwo.id]);
  const worker = startReservationExpiryWorker(database, { intervalMs: 60000, batchSize: 10 });
  const sweep = await worker.ready;
  worker.stop();
  assert.equal(sweep.expired, 2, "startup sweep recovers overdue reservations");
  assert.equal((await stock(database, product)).quantity, 4, "both reservations were released exactly once");

  // Bounded batches drain a backlog without unbounded work per sweep.
  const backlog = [];
  for (let index = 0; index < 3; index += 1) backlog.push((await checkout(api, customer.accessToken, product, 1)).data.order.id);
  await run(database, `UPDATE orders SET reservation_expires_at=? WHERE id IN (${backlog.map(() => "?").join(",")})`, [PAST, ...backlog]);
  const batchOne = await expireOverdueReservations(database, { limit: 2 });
  assert.equal(batchOne.expired, 2);
  assert.equal((await get(database, `SELECT COUNT(*) AS n FROM orders WHERE id IN (${backlog.map(() => "?").join(",")}) AND status=?`, [...backlog, ORDER_STATUS.EXPIRED])).n, 2);
  const batchTwo = await expireOverdueReservations(database, { limit: 2 });
  assert.equal(batchTwo.expired, 1);
  assert.equal((await stock(database, product)).quantity, 4);
});

test("cancellation restores stock once and enforces ownership and payment state", async (t) => {
  await db.ready;
  const { api, database } = await makeHarness(t);
  const farmer = await makeFarmer(api, database, "Cancel Farmer");
  const owner = await signup(api, "Cancel Owner");
  const other = await signup(api, "Cancel Other");
  const product = await makeProduct(database, farmer.user.id, "Cancel Carrots", 10, { quantity: 4 });

  const order = (await checkout(api, owner.accessToken, product, 2)).data.order;
  assert.equal((await stock(database, product)).quantity, 2);
  assert.equal((await api.request(`/orders/${order.id}/cancel`, { method: "POST" })).status, 401);
  assert.equal((await api.request("/orders/not-a-number/cancel", { token: owner.accessToken, method: "POST" })).status, 400);
  assert.equal((await api.request(`/orders/${order.id}/cancel`, { token: other.accessToken, method: "POST" })).status, 404);

  const cancelled = await api.request(`/orders/${order.id}/cancel`, { token: owner.accessToken, method: "POST" });
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.data));
  assert.equal(cancelled.data.order.status, ORDER_STATUS.CANCELLED);
  assert.equal(cancelled.data.order.canCancel, false);
  assert.equal((await stock(database, product)).quantity, 4);
  const restoredAt = (await get(database, "SELECT stock_restored_at FROM orders WHERE id=?", [order.id])).stock_restored_at;
  assert.ok(restoredAt);

  const again = await api.request(`/orders/${order.id}/cancel`, { token: owner.accessToken, method: "POST" });
  assert.equal(again.status, 200, "duplicate cancellation is idempotent");
  assert.equal(again.data.replayed, true);
  assert.equal((await stock(database, product)).quantity, 4, "duplicate cancellation never restocks twice");
  assert.equal((await get(database, "SELECT stock_restored_at FROM orders WHERE id=?", [order.id])).stock_restored_at, restoredAt);

  // A paid order cannot use the unpaid cancellation path.
  const paidOrder = (await checkout(api, owner.accessToken, product, 1)).data.order;
  await pay(database, { orderId: paidOrder.id, providerEventId: `evt-cancel-${paidOrder.id}`, amountMinor: 1000 });
  const paidCancel = await api.request(`/orders/${paidOrder.id}/cancel`, { token: owner.accessToken, method: "POST" });
  assert.equal(paidCancel.status, 409);
  assert.equal((await stock(database, product)).quantity, 3, "a paid order is not restocked");

  // An expired order cannot be cancelled, and its stock is not restored again.
  const expiring = (await checkout(api, owner.accessToken, product, 1)).data.order;
  await run(database, "UPDATE orders SET reservation_expires_at=? WHERE id=?", [PAST, expiring.id]);
  await expireOverdueReservations(database, { limit: 10 });
  assert.equal((await stock(database, product)).quantity, 3);
  assert.equal((await api.request(`/orders/${expiring.id}/cancel`, { token: owner.accessToken, method: "POST" })).status, 409);
  assert.equal((await stock(database, product)).quantity, 3);
});

test("reviews require a paid, confirmed purchase and exclude every other order state", async (t) => {
  await db.ready;
  const { api, database } = await makeHarness(t);
  const farmer = await makeFarmer(api, database, "Review Lifecycle Farmer");
  const product = await makeProduct(database, farmer.user.id, "Review Lifecycle Squash", 20, { quantity: 40 });
  const body = { rating: 5, review: "Genuinely paid and delivered." };

  // Pending payment is not a verified purchase.
  const pendingBuyer = await signup(api, "Pending Reviewer");
  const pendingOrder = (await checkout(api, pendingBuyer.accessToken, product, 1)).data.order;
  assert.equal((await api.request(`/products/${product}/reviews`, { token: pendingBuyer.accessToken, method: "POST", body })).status, 403);

  // Paid but still pending_payment (an impossible normal state) is not eligible.
  const pendingPaidBuyer = await signup(api, "Pending Paid Reviewer");
  const pendingPaidOrder = (await checkout(api, pendingPaidBuyer.accessToken, product, 1)).data.order;
  await run(database, "UPDATE orders SET payment_status='paid' WHERE id=?", [pendingPaidOrder.id]);
  assert.equal((await api.request(`/products/${product}/reviews`, { token: pendingPaidBuyer.accessToken, method: "POST", body })).status, 403);

  // Cancelled, expired and legacy orders are not eligible.
  const cancelledBuyer = await signup(api, "Cancelled Reviewer");
  const cancelledOrder = (await checkout(api, cancelledBuyer.accessToken, product, 1)).data.order;
  assert.equal((await api.request(`/orders/${cancelledOrder.id}/cancel`, { token: cancelledBuyer.accessToken, method: "POST" })).status, 200);
  assert.equal((await api.request(`/products/${product}/reviews`, { token: cancelledBuyer.accessToken, method: "POST", body })).status, 403);

  const expiredBuyer = await signup(api, "Expired Reviewer");
  const expiredOrder = (await checkout(api, expiredBuyer.accessToken, product, 1)).data.order;
  await run(database, "UPDATE orders SET reservation_expires_at=? WHERE id=?", [PAST, expiredOrder.id]);
  await expireOverdueReservations(database, { limit: 10 });
  assert.equal((await api.request(`/products/${product}/reviews`, { token: expiredBuyer.accessToken, method: "POST", body })).status, 403);

  const legacyBuyer = await signup(api, "Legacy Reviewer");
  await run(database, "INSERT INTO orders(user_id,items,total,status,payment_status,address,legacy) VALUES(?,?,?,'confirmed','paid',?,1)",
    [legacyBuyer.user.id, JSON.stringify([{ productId: product, name: "Review Lifecycle Squash", price: 20, qty: 1 }]), 20, JSON.stringify(ADDRESS)]);
  assert.equal((await api.request(`/products/${product}/reviews`, { token: legacyBuyer.accessToken, method: "POST", body })).status, 403);

  // A paid and confirmed purchase qualifies, once.
  assert.equal((await pay(database, { orderId: pendingOrder.id, providerEventId: `evt-review-${pendingOrder.id}`, amountMinor: 2000 })).order.status, ORDER_STATUS.CONFIRMED);
  const created = await api.request(`/products/${product}/reviews`, { token: pendingBuyer.accessToken, method: "POST", body });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  assert.equal((await api.request(`/products/${product}/reviews`, { token: pendingBuyer.accessToken, method: "POST", body: { rating: 4, review: "Duplicate attempt" } })).status, 409);

  // Paid and fulfilled also qualifies.
  const fulfilledBuyer = await signup(api, "Fulfilled Reviewer");
  const fulfilledOrder = (await checkout(api, fulfilledBuyer.accessToken, product, 1)).data.order;
  await pay(database, { orderId: fulfilledOrder.id, providerEventId: `evt-fulfilled-${fulfilledOrder.id}`, amountMinor: 2000 });
  await run(database, "UPDATE orders SET status='fulfilled' WHERE id=?", [fulfilledOrder.id]);
  assert.equal((await api.request(`/products/${product}/reviews`, { token: fulfilledBuyer.accessToken, method: "POST", body: { rating: 4, review: "Fulfilled and happy." } })).status, 201);
});

test("analytics and admin statistics separate unpaid orders from realised revenue", async (t) => {
  await db.ready;
  const { api, database } = await makeHarness(t);
  const farmer = await makeFarmer(api, database, "Revenue Farmer");
  const otherFarmer = await makeFarmer(api, database, "Revenue Other Farmer");
  const customer = await signup(api, "Revenue Customer");
  const product = await makeProduct(database, farmer.user.id, "Revenue Rice", 10, { quantity: 40 });
  const otherProduct = await makeProduct(database, otherFarmer.user.id, "Revenue Other Rice", 10, { quantity: 5 });

  const pending = (await checkout(api, customer.accessToken, product, 2)).data.order;
  let summary = await api.request("/farmer/analytics/summary?period=30d", { token: farmer.accessToken });
  assert.equal(summary.status, 200, JSON.stringify(summary.data));
  assert.deepEqual(summary.data.totals, { orders: 0, salesValue: 0, units: 0, averageOrderValue: 0 }, "an unpaid order is not revenue");
  assert.equal(summary.data.orderCounts.placed, 1);
  assert.equal(summary.data.orderCounts.pendingPayment, 1);
  assert.equal(summary.data.paymentCounts.pending, 1);
  assert.equal(summary.data.excludedOrders, 1);

  const paid = (await checkout(api, customer.accessToken, product, 1)).data.order;
  await pay(database, { orderId: paid.id, providerEventId: `evt-rev-${paid.id}`, amountMinor: 1000 });
  summary = await api.request("/farmer/analytics/summary?period=30d", { token: farmer.accessToken });
  assert.deepEqual(summary.data.totals, { orders: 1, salesValue: 10, units: 1, averageOrderValue: 10 });
  assert.equal(summary.data.orderCounts.confirmed, 1);
  assert.equal(summary.data.paymentCounts.paid, 1);
  assert.deepEqual(summary.data.fulfilledSales, { units: 0, salesValue: 0 });

  const fulfilled = (await checkout(api, customer.accessToken, product, 3)).data.order;
  await pay(database, { orderId: fulfilled.id, providerEventId: `evt-rev-${fulfilled.id}`, amountMinor: 3000 });
  await run(database, "UPDATE orders SET status='fulfilled' WHERE id=?", [fulfilled.id]);
  summary = await api.request("/farmer/analytics/summary?period=30d", { token: farmer.accessToken });
  assert.equal(summary.data.totals.units, 4);
  assert.equal(summary.data.totals.salesValue, 40);
  assert.deepEqual(summary.data.fulfilledSales, { units: 3, salesValue: 30 });

  // Cancelled and expired unpaid orders never inflate revenue or units.
  const cancelled = (await checkout(api, customer.accessToken, product, 1)).data.order;
  await api.request(`/orders/${cancelled.id}/cancel`, { token: customer.accessToken, method: "POST" });
  const expiring = (await checkout(api, customer.accessToken, product, 1)).data.order;
  await run(database, "UPDATE orders SET reservation_expires_at=? WHERE id=?", [PAST, expiring.id]);
  await expireOverdueReservations(database, { limit: 10 });

  // A legacy order with a paid-looking value is still excluded.
  await run(database, "INSERT INTO orders(user_id,items,total,status,payment_status,address,legacy) VALUES(?,?,?,'confirmed','paid',?,1)",
    [customer.user.id, JSON.stringify([{ productId: product, name: "Revenue Rice", price: 10, qty: 50 }]), 500, JSON.stringify(ADDRESS)]);

  // Another farmer's order must not appear in this farmer's figures.
  await checkout(api, customer.accessToken, otherProduct, 1);

  summary = await api.request("/farmer/analytics/summary?period=30d", { token: farmer.accessToken });
  assert.deepEqual(summary.data.totals, { orders: 2, salesValue: 40, units: 4, averageOrderValue: 20 });
  assert.equal(summary.data.orderCounts.cancelled, 1);
  assert.equal(summary.data.orderCounts.expired, 1);
  assert.equal(summary.data.orderCounts.legacy, 1);
  assert.equal(summary.data.excludedOrders, 4);

  const orders = await api.request("/farmer/analytics/orders?period=30d", { token: farmer.accessToken });
  assert.equal(orders.status, 200);
  assert.equal(orders.data.totals.salesValue, 40);
  assert.equal(orders.data.orderCounts.placed, summary.data.orderCounts.placed);
  assert.ok(orders.data.statuses.some((row) => row.status === "Pending payment"), "the lifecycle view still shows unpaid orders");

  const otherSummary = await api.request("/farmer/analytics/summary?period=30d", { token: otherFarmer.accessToken });
  assert.equal(otherSummary.data.totals.salesValue, 0, "another farmer's pending order is not realised revenue");
  assert.equal(otherSummary.data.orderCounts.pendingPayment, 1);
  assert.equal(otherSummary.data.orderCounts.placed, 1);

  // Admin statistics: revenue is paid-only, placement counts remain complete.
  const admin = await makeAdmin(api, database, "Revenue Admin");
  assert.equal((await api.request("/admin/stats", { token: customer.accessToken })).status, 403);
  const stats = await api.request("/admin/stats", { token: admin.accessToken });
  assert.equal(stats.status, 200, JSON.stringify(stats.data));
  assert.equal(stats.data.realizedRevenue, 40);
  assert.equal(stats.data.totalRevenue, 40, "totalRevenue keeps its field name but is realised revenue only");
  assert.equal(stats.data.placedOrderValue, 590);
  assert.equal(stats.data.pendingPaymentOrders, 2, "both unpaid orders are reported, not counted as revenue");
  assert.equal(stats.data.cancelledOrders, 1);
  assert.equal(stats.data.expiredOrders, 1);
  assert.equal(stats.data.legacyOrders, 1);
  assert.equal(stats.data.paidOrders, 2);
  assert.equal(stats.data.totalOrders, 7);
  assert.equal(stats.data.fulfilledOrders, 1);
  assert.equal(stats.data.confirmedOrders, 1);
});

test("the internal payment seam is idempotent and validates amount and legacy state", async (t) => {
  await db.ready;
  const { api, database } = await makeHarness(t);
  const farmer = await makeFarmer(api, database, "Payment Farmer");
  const customer = await signup(api, "Payment Customer");
  const product = await makeProduct(database, farmer.user.id, "Payment Millet", 15, { quantity: 5 });
  const order = (await checkout(api, customer.accessToken, product, 2)).data.order;

  const mismatch = await pay(database, { orderId: order.id, providerEventId: `evt-mismatch-${order.id}`, amountMinor: 1 });
  assert.equal(mismatch.amountMismatch, true);
  assert.equal(mismatch.outcome, "needs_reconciliation");
  assert.equal((await get(database, "SELECT payment_status FROM orders WHERE id=?", [order.id])).payment_status, PAYMENT_STATUS.PENDING);
  const mismatchEvent = await get(database, "SELECT amount_minor,currency,processing_outcome,reconciliation_required,conflict_reason FROM payment_events WHERE provider_event_id=?", [`evt-mismatch-${order.id}`]);
  assert.deepEqual(mismatchEvent, { amount_minor: 1, currency: "INR", processing_outcome: "needs_reconciliation", reconciliation_required: 1, conflict_reason: "amount_mismatch" });

  const applied = await pay(database, { orderId: order.id, providerEventId: `evt-idem-${order.id}`, amountMinor: 3000 });
  assert.equal(applied.order.payment_status, PAYMENT_STATUS.PAID);
  assert.equal(applied.order.payment_provider, "testpay");
  assert.equal(applied.order.payment_reference, `payment_order_${order.id}`, "provider payment reference is not the event id");
  assert.equal(applied.order.payment_intent_id, `intent_order_${order.id}`, "provider payment-intent id is stored separately");
  assert.notEqual(applied.order.payment_reference, applied.order.payment_intent_id);
  assert.ok(applied.order.paid_at);

  const replay = await pay(database, { orderId: order.id, providerEventId: `evt-idem-${order.id}`, amountMinor: 3000 });
  assert.equal(replay.duplicate, true);
  assert.equal((await get(database, "SELECT COUNT(*) AS n FROM payment_events WHERE order_id=?", [order.id])).n, 2, "the mismatch was preserved and the replayed event was recorded once");
  const payment = await get(database, "SELECT quantity,reserved_quantity FROM products WHERE id=?", [product]);
  assert.deepEqual(payment, { quantity: 3, reserved_quantity: 0 }, "a paid reservation is not restocked and its reservation is consumed");

  // Legacy orders can never be marked paid through the seam.
  const legacy = await run(database, "INSERT INTO orders(user_id,items,total,status,address,legacy) VALUES(?,?,?,'Placed',?,1)", [customer.user.id, JSON.stringify([{ productId: product, name: "Payment Millet", price: 15, qty: 1 }]), 15, JSON.stringify(ADDRESS)]);
  const legacyOutcome = await pay(database, { orderId: legacy.lastID, providerEventId: `evt-legacy-${legacy.lastID}`, amountMinor: 1500 });
  assert.equal(legacyOutcome.conflict, true);
  assert.equal(legacyOutcome.reason, "legacy_order");
  assert.equal((await get(database, "SELECT payment_status FROM orders WHERE id=?", [legacy.lastID])).payment_status, PAYMENT_STATUS.PENDING);
  assert.equal((await get(database, "SELECT COUNT(*) AS n FROM payment_events WHERE provider_event_id=?", [`evt-legacy-${legacy.lastID}`])).n, 1, "the legacy capture is preserved for reconciliation");
});

test("verified captures after expiry, after cancellation and extra captures are preserved for reconciliation", async (t) => {
  await db.ready;
  const { api, database } = await makeHarness(t);
  const farmer = await makeFarmer(api, database, "Ledger Farmer");
  const customer = await signup(api, "Ledger Customer");

  // Capture after expiry: preserve the event and amount, never reopen or restock.
  const expiryProduct = await makeProduct(database, farmer.user.id, "Ledger Expiry Rice", 10, { quantity: 5 });
  const expiring = (await checkout(api, customer.accessToken, expiryProduct, 2)).data.order;
  await run(database, "INSERT OR IGNORE INTO payment_providers(provider,display_name,active) VALUES('testpay','Test Provider',1)");
  await bindProviderPaymentIntent(database, { orderId: expiring.id, provider: "testpay", providerPaymentIntentId: `intent_order_${expiring.id}`, providerPaymentReference: `payment_order_${expiring.id}` });
  await run(database, "UPDATE orders SET reservation_expires_at=? WHERE id=?", [PAST, expiring.id]);
  assert.equal((await expireOverdueReservations(database, { limit: 10 })).expired, 1);
  assert.deepEqual(await reservationStock(database, expiryProduct), { quantity: 5, reserved_quantity: 0, available: 1, auto_sold_out: 0, approval_status: "approved", archived_at: null });

  const lateExpiry = await pay(database, { orderId: expiring.id, providerEventId: `evt-late-expiry-${expiring.id}`, amountMinor: 2000 });
  assert.equal(lateExpiry.outcome, "needs_reconciliation");
  assert.equal(lateExpiry.reason, "order_expired");
  assert.equal(lateExpiry.order.status, ORDER_STATUS.EXPIRED);
  assert.equal(lateExpiry.order.payment_status, PAYMENT_STATUS.PENDING);
  assert.equal(lateExpiry.order.paid_at, null);
  assert.deepEqual(await reservationStock(database, expiryProduct), { quantity: 5, reserved_quantity: 0, available: 1, auto_sold_out: 0, approval_status: "approved", archived_at: null }, "a late capture never consumes or restores stock");
  const expiryEvents = await ledgerRows(database, expiring.id);
  assert.equal(expiryEvents.length, 1);
  assert.equal(expiryEvents[0].amount_minor, 2000);
  assert.equal(expiryEvents[0].currency, "INR");
  assert.equal(expiryEvents[0].order_status_at_receipt, ORDER_STATUS.EXPIRED);
  assert.equal(expiryEvents[0].payment_status_at_receipt, PAYMENT_STATUS.PENDING);
  assert.equal(expiryEvents[0].processing_outcome, "needs_reconciliation");
  assert.equal(expiryEvents[0].reconciliation_required, 1);
  assert.equal(expiryEvents[0].conflict_reason, "order_expired");

  // Capture after cancellation: same preservation and no stock movement.
  const cancelProduct = await makeProduct(database, farmer.user.id, "Ledger Cancel Rice", 10, { quantity: 5 });
  const cancelledOrder = (await checkout(api, customer.accessToken, cancelProduct, 2)).data.order;
  await bindProviderPaymentIntent(database, { orderId: cancelledOrder.id, provider: "testpay", providerPaymentIntentId: `intent_order_${cancelledOrder.id}`, providerPaymentReference: `payment_order_${cancelledOrder.id}` });
  assert.equal((await api.request(`/orders/${cancelledOrder.id}/cancel`, { token: customer.accessToken, method: "POST" })).status, 200);
  const beforeCancelCapture = await reservationStock(database, cancelProduct);
  const lateCancel = await pay(database, { orderId: cancelledOrder.id, providerEventId: `evt-late-cancel-${cancelledOrder.id}`, amountMinor: 2000 });
  assert.equal(lateCancel.outcome, "needs_reconciliation");
  assert.equal(lateCancel.reason, "order_cancelled");
  assert.equal(lateCancel.order.status, ORDER_STATUS.CANCELLED);
  assert.equal(lateCancel.order.payment_status, PAYMENT_STATUS.PENDING);
  assert.deepEqual(await reservationStock(database, cancelProduct), beforeCancelCapture);
  assert.equal((await ledgerRows(database, cancelledOrder.id))[0].conflict_reason, "order_cancelled");

  // A first capture applies once; a second distinct event for the same paid
  // order is an anomaly, not a second payment.
  const paidProduct = await makeProduct(database, farmer.user.id, "Ledger Paid Rice", 10, { quantity: 5 });
  const paidOrder = (await checkout(api, customer.accessToken, paidProduct, 2)).data.order;
  const first = await pay(database, { orderId: paidOrder.id, providerEventId: `evt-first-${paidOrder.id}`, amountMinor: 2000 });
  assert.equal(first.outcome, "applied");
  assert.equal(first.order.status, ORDER_STATUS.CONFIRMED);
  assert.equal(first.order.payment_status, PAYMENT_STATUS.PAID);
  assert.deepEqual(await reservationStock(database, paidProduct), { quantity: 3, reserved_quantity: 0, available: 1, auto_sold_out: 0, approval_status: "approved", archived_at: null });

  const second = await pay(database, { orderId: paidOrder.id, providerEventId: `evt-second-${paidOrder.id}`, amountMinor: 2000 });
  assert.equal(second.outcome, "needs_reconciliation");
  assert.equal(second.reason, "already_paid");
  assert.equal(second.order.status, ORDER_STATUS.CONFIRMED);
  assert.equal(second.order.payment_status, PAYMENT_STATUS.PAID);
  assert.deepEqual(await reservationStock(database, paidProduct), { quantity: 3, reserved_quantity: 0, available: 1, auto_sold_out: 0, approval_status: "approved", archived_at: null });
  const paidEvents = await ledgerRows(database, paidOrder.id);
  assert.deepEqual(paidEvents.map((event) => event.processing_outcome), ["applied", "needs_reconciliation"]);
  assert.equal(paidEvents[1].conflict_reason, "already_paid");
  assert.equal(paidEvents[1].amount_minor, 2000);

  // Same provider event id is idempotent and never creates another row.
  const replay = await pay(database, { orderId: paidOrder.id, providerEventId: `evt-first-${paidOrder.id}`, amountMinor: 2000 });
  assert.equal(replay.duplicate, true);
  assert.equal((await ledgerRows(database, paidOrder.id)).length, 2);
  assert.equal((await get(database, "SELECT COUNT(*) AS n FROM payment_events")).n, 4);
});

test("payment amount, currency and provider identities are mandatory and validated", async (t) => {
  await db.ready;
  const { api, database } = await makeHarness(t);
  const farmer = await makeFarmer(api, database, "Validation Farmer");
  const customer = await signup(api, "Validation Customer");
  const product = await makeProduct(database, farmer.user.id, "Validation Millet", 10, { quantity: 5 });
  const order = (await checkout(api, customer.accessToken, product, 1)).data.order;

  const base = {
    orderId: order.id,
    provider: "testpay",
    providerEventId: `evt-validate-${order.id}`,
    amountMinor: 1000,
    currency: "INR",
    providerPaymentIntentId: `intent-validate-${order.id}`,
    providerPaymentReference: `payment-validate-${order.id}`,
    verifiedAt: new Date().toISOString(),
  };
  await run(database, "INSERT OR IGNORE INTO payment_providers(provider,display_name,active) VALUES('testpay','Test Provider',1)");
  await assert.rejects(() => applyPaymentSucceeded(database, { ...base, amountMinor: undefined }), /amountMinor/);
  await assert.rejects(() => applyPaymentSucceeded(database, { ...base, currency: undefined }), /currency/);
  await assert.rejects(() => applyPaymentSucceeded(database, { ...base, currency: "inr" }), /currency/);
  await assert.rejects(() => applyPaymentSucceeded(database, { ...base, amountMinor: Number.MAX_SAFE_INTEGER + 1 }), /amountMinor/);
  await assert.rejects(() => applyPaymentSucceeded(database, { ...base, providerPaymentIntentId: undefined }), /providerPaymentIntentId/);
  // Provider references are optional when the authenticated provider event does
  // not supply one; the separate M1.2 unit test asserts NULL is preserved.
  assert.equal((await ledgerRows(database, order.id)).length, 0, "invalid calls never write partial ledger rows");

  const wrongAmount = await pay(database, { orderId: order.id, providerEventId: `evt-wrong-amount-${order.id}`, amountMinor: 999 });
  assert.equal(wrongAmount.outcome, "needs_reconciliation");
  assert.equal(wrongAmount.reason, "amount_mismatch");
  assert.equal(wrongAmount.order.payment_status, PAYMENT_STATUS.PENDING);

  const wrongCurrency = await pay(database, { orderId: order.id, providerEventId: `evt-wrong-currency-${order.id}`, amountMinor: 1000, currency: "USD" });
  assert.equal(wrongCurrency.outcome, "needs_reconciliation");
  assert.equal(wrongCurrency.reason, "currency_mismatch");
  assert.equal(wrongCurrency.order.payment_status, PAYMENT_STATUS.PENDING);

  const applied = await pay(database, { orderId: order.id, providerEventId: `evt-correct-${order.id}`, amountMinor: 1000 });
  assert.equal(applied.outcome, "applied");
  assert.equal(applied.order.payment_reference, `payment_order_${order.id}`);
  assert.equal(applied.order.payment_intent_id, `intent_order_${order.id}`);
  assert.notEqual(applied.order.payment_reference, applied.order.payment_intent_id);
  assert.notEqual(applied.order.payment_reference, `evt-correct-${order.id}`);
  assert.notEqual(applied.order.payment_intent_id, `evt-correct-${order.id}`);

  const events = await ledgerRows(database, order.id);
  assert.deepEqual(events.map((event) => event.processing_outcome), ["needs_reconciliation", "needs_reconciliation", "applied"]);
  const correct = events[2];
  assert.equal(correct.provider_event_id, `evt-correct-${order.id}`);
  assert.equal(correct.provider_payment_intent_id, `intent_order_${order.id}`);
  assert.equal(correct.provider_payment_reference, `payment_order_${order.id}`);
  assert.notEqual(correct.provider_event_id, correct.provider_payment_intent_id);
  assert.notEqual(correct.provider_event_id, correct.provider_payment_reference);
  assert.ok(correct.verified_at);
  assert.ok(correct.received_at);
  assert.ok(correct.applied_at);

  // Database-level append-only enforcement.
  const firstEvent = events[0];
  await assert.rejects(() => run(database, "UPDATE payment_events SET amount_minor=0 WHERE id=?", [firstEvent.id]), /append-only/);
  await assert.rejects(() => run(database, "DELETE FROM payment_events WHERE id=?", [firstEvent.id]), /append-only/);
  await assert.rejects(
    () => run(database, "INSERT INTO payment_events(order_id,provider,provider_event_id,event_type,payment_status,amount_minor,currency,provider_payment_intent_id,provider_payment_reference,received_at) VALUES(?,?,?,'payment.succeeded','paid',NULL,'INR','intent','payment',CURRENT_TIMESTAMP)", [order.id, "testpay", `evt-null-${order.id}`]),
    /safe integer amount/,
  );
  assert.equal((await ledgerRows(database, order.id))[0].amount_minor, 999, "an UPDATE did not change the ledger");
});

test("a verified capture for an unknown internal order is preserved without inventing an order", async (t) => {
  await db.ready;
  const { database } = await makeHarness(t);
  const eventId = "evt-orphan-" + Date.now();
  const orphan = await pay(database, { orderId: 999999999, providerEventId: eventId, amountMinor: 1500 });
  assert.equal(orphan.notFound, true);
  assert.equal(orphan.outcome, "needs_reconciliation");
  assert.equal(orphan.reason, "order_not_found");
  assert.equal((await get(database, "SELECT COUNT(*) AS n FROM orders WHERE id=?", [999999999])).n, 0, "no order is fabricated");
  assert.equal((await get(database, "SELECT COUNT(*) AS n FROM payment_events")).n, 0);
  const stored = await get(database, "SELECT * FROM unmatched_payment_events WHERE provider_event_id=?", [eventId]);
  assert.equal(stored.amount_minor, 1500);
  assert.equal(stored.currency, "INR");
  assert.equal(stored.processing_outcome, "needs_reconciliation");
  assert.equal(stored.reconciliation_required, 1);
  assert.equal(stored.conflict_reason, "order_not_found");
  assert.notEqual(stored.provider_event_id, stored.provider_payment_intent_id);
  assert.notEqual(stored.provider_event_id, stored.provider_payment_reference);

  const replay = await pay(database, { orderId: 999999999, providerEventId: eventId, amountMinor: 1500 });
  assert.equal(replay.duplicate, true);
  assert.equal(replay.notFound, true);
  assert.equal((await get(database, "SELECT COUNT(*) AS n FROM unmatched_payment_events")).n, 1);
  await assert.rejects(() => run(database, "UPDATE unmatched_payment_events SET amount_minor=0 WHERE id=?", [stored.id]), /append-only/);
  await assert.rejects(() => run(database, "DELETE FROM unmatched_payment_events WHERE id=?", [stored.id]), /append-only/);
});

test("reservation accounting moves stock between available and reserved and releases exactly once", async (t) => {
  await db.ready;
  const { api, database } = await makeHarness(t);
  const farmer = await makeFarmer(api, database, "Reservation Farmer");
  const firstCustomer = await signup(api, "Reservation One");
  const secondCustomer = await signup(api, "Reservation Two");
  const product = await makeProduct(database, farmer.user.id, "Reservation Barley", 10, { quantity: 5 });

  const firstOrder = (await checkout(api, firstCustomer.accessToken, product, 2)).data.order;
  assert.deepEqual(await reservationStock(database, product), { quantity: 3, reserved_quantity: 2, available: 1, auto_sold_out: 0, approval_status: "approved", archived_at: null });
  const secondOrder = (await checkout(api, secondCustomer.accessToken, product, 1)).data.order;
  assert.deepEqual(await reservationStock(database, product), { quantity: 2, reserved_quantity: 3, available: 1, auto_sold_out: 0, approval_status: "approved", archived_at: null });

  assert.equal((await api.request(`/orders/${firstOrder.id}/cancel`, { token: firstCustomer.accessToken, method: "POST" })).status, 200);
  assert.deepEqual(await reservationStock(database, product), { quantity: 4, reserved_quantity: 1, available: 1, auto_sold_out: 0, approval_status: "approved", archived_at: null });
  assert.equal((await api.request(`/orders/${secondOrder.id}/cancel`, { token: secondCustomer.accessToken, method: "POST" })).status, 200);
  assert.deepEqual(await reservationStock(database, product), { quantity: 5, reserved_quantity: 0, available: 1, auto_sold_out: 0, approval_status: "approved", archived_at: null });

  // A paid reservation becomes a sale: available stock does not increase.
  const paidOrder = (await checkout(api, firstCustomer.accessToken, product, 2)).data.order;
  assert.equal((await pay(database, { orderId: paidOrder.id, providerEventId: `evt-reserve-paid-${paidOrder.id}`, amountMinor: 2000 })).outcome, "applied");
  assert.deepEqual(await reservationStock(database, product), { quantity: 3, reserved_quantity: 0, available: 1, auto_sold_out: 0, approval_status: "approved", archived_at: null });

  // Concurrent duplicate cancellation still releases exactly once.
  const releaseProduct = await makeProduct(database, farmer.user.id, "Reservation Oats", 10, { quantity: 5 });
  const releaseOrder = (await checkout(api, firstCustomer.accessToken, releaseProduct, 2)).data.order;
  const [releaseOne, releaseTwo] = await Promise.all([
    api.request(`/orders/${releaseOrder.id}/cancel`, { token: firstCustomer.accessToken, method: "POST" }),
    api.request(`/orders/${releaseOrder.id}/cancel`, { token: firstCustomer.accessToken, method: "POST" }),
  ]);
  assert.deepEqual([releaseOne.status, releaseTwo.status].sort(), [200, 200]);
  assert.deepEqual(await reservationStock(database, releaseProduct), { quantity: 5, reserved_quantity: 0, available: 1, auto_sold_out: 0, approval_status: "approved", archived_at: null });
});

test("automatic sold-out releases do not reactivate intentional, archived, pending or rejected listings", async (t) => {
  await db.ready;
  const { api, database } = await makeHarness(t);
  const farmer = await makeFarmer(api, database, "Availability Farmer");
  const admin = await makeAdmin(api, database, "Availability Admin");
  const customer = await signup(api, "Availability Customer");

  // Automatic sold-out -> release clears only the automatic marker.
  const autoProduct = await makeProduct(database, farmer.user.id, "Availability Auto", 10, { quantity: 1 });
  const autoOrder = (await checkout(api, customer.accessToken, autoProduct, 1)).data.order;
  assert.deepEqual(await reservationStock(database, autoProduct), { quantity: 0, reserved_quantity: 1, available: 0, auto_sold_out: 1, approval_status: "approved", archived_at: null });
  assert.equal((await api.request(`/orders/${autoOrder.id}/cancel`, { token: customer.accessToken, method: "POST" })).status, 200);
  assert.deepEqual(await reservationStock(database, autoProduct), { quantity: 1, reserved_quantity: 0, available: 1, auto_sold_out: 0, approval_status: "approved", archived_at: null });

  // Manual admin unavailability during an active reservation survives release.
  const manualProduct = await makeProduct(database, farmer.user.id, "Availability Manual", 10, { quantity: 5 });
  const manualOrder = (await checkout(api, customer.accessToken, manualProduct, 2)).data.order;
  assert.equal((await api.request(`/admin/products/${manualProduct}/availability`, { token: admin.accessToken, method: "PATCH", body: { available: false } })).status, 200);
  assert.deepEqual(await reservationStock(database, manualProduct), { quantity: 3, reserved_quantity: 2, available: 0, auto_sold_out: 0, approval_status: "approved", archived_at: null });
  assert.equal((await api.request(`/orders/${manualOrder.id}/cancel`, { token: customer.accessToken, method: "POST" })).status, 200);
  assert.deepEqual(await reservationStock(database, manualProduct), { quantity: 5, reserved_quantity: 0, available: 0, auto_sold_out: 0, approval_status: "approved", archived_at: null }, "manual unavailability survives cancellation");

  // Archived listings stay archived and unavailable.
  const archivedProduct = await makeProduct(database, farmer.user.id, "Availability Archived", 10, { quantity: 1 });
  const archivedOrder = (await checkout(api, customer.accessToken, archivedProduct, 1)).data.order;
  await run(database, "UPDATE products SET archived_at=CURRENT_TIMESTAMP,available=0 WHERE id=?", [archivedProduct]);
  assert.equal((await api.request(`/orders/${archivedOrder.id}/cancel`, { token: customer.accessToken, method: "POST" })).status, 200);
  const archived = await reservationStock(database, archivedProduct);
  assert.equal(archived.quantity, 1);
  assert.equal(archived.reserved_quantity, 0);
  assert.equal(archived.available, 0);
  assert.ok(archived.archived_at);

  // Pending listings remain non-public and are not reactivated.
  const pendingProduct = await makeProduct(database, farmer.user.id, "Availability Pending", 10, { quantity: 1 });
  const pendingOrder = (await checkout(api, customer.accessToken, pendingProduct, 1)).data.order;
  await run(database, "UPDATE products SET approval_status='pending',available=0 WHERE id=?", [pendingProduct]);
  assert.equal((await api.request(`/orders/${pendingOrder.id}/cancel`, { token: customer.accessToken, method: "POST" })).status, 200);
  const pending = await reservationStock(database, pendingProduct);
  assert.equal(pending.quantity, 1);
  assert.equal(pending.reserved_quantity, 0);
  assert.equal(pending.available, 0);
  assert.equal(pending.approval_status, "pending");
  assert.equal((await api.request(`/products/${pendingProduct}`)).status, 404);

  // Rejected listings remain non-public and are not reactivated.
  const rejectedProduct = await makeProduct(database, farmer.user.id, "Availability Rejected", 10, { quantity: 1 });
  const rejectedOrder = (await checkout(api, customer.accessToken, rejectedProduct, 1)).data.order;
  await run(database, "UPDATE products SET approval_status='rejected',available=0 WHERE id=?", [rejectedProduct]);
  assert.equal((await api.request(`/orders/${rejectedOrder.id}/cancel`, { token: customer.accessToken, method: "POST" })).status, 200);
  const rejected = await reservationStock(database, rejectedProduct);
  assert.equal(rejected.quantity, 1);
  assert.equal(rejected.reserved_quantity, 0);
  assert.equal(rejected.available, 0);
  assert.equal(rejected.approval_status, "rejected");
  assert.equal((await api.request(`/products/${rejectedProduct}`)).status, 404);
});

test("farmer and admin quantity edits treat input as on-hand stock and respect reservations", async (t) => {
  await db.ready;
  const { api, database } = await makeHarness(t);
  const farmer = await makeFarmer(api, database, "Quantity Farmer");
  const admin = await makeAdmin(api, database, "Quantity Admin");
  const customer = await signup(api, "Quantity Customer");
  const product = await makeProduct(database, farmer.user.id, "Quantity Wheat", 10, { quantity: 10 });

  const order = (await checkout(api, customer.accessToken, product, 4)).data.order;
  assert.deepEqual(await reservationStock(database, product), { quantity: 6, reserved_quantity: 4, available: 1, auto_sold_out: 0, approval_status: "approved", archived_at: null });

  const belowReserved = await api.request(`/products/mine/${product}`, { token: farmer.accessToken, method: "PATCH", body: { quantity: 3 } });
  assert.equal(belowReserved.status, 400, JSON.stringify(belowReserved.data));
  assert.deepEqual(await reservationStock(database, product), { quantity: 6, reserved_quantity: 4, available: 1, auto_sold_out: 0, approval_status: "approved", archived_at: null });

  const exactReserved = await api.request(`/products/mine/${product}`, { token: farmer.accessToken, method: "PATCH", body: { quantity: 4 } });
  assert.equal(exactReserved.status, 200, JSON.stringify(exactReserved.data));
  assert.deepEqual(await reservationStock(database, product), { quantity: 0, reserved_quantity: 4, available: 1, auto_sold_out: 0, approval_status: "approved", archived_at: null });

  const increased = await api.request(`/products/mine/${product}`, { token: farmer.accessToken, method: "PATCH", body: { quantity: 12 } });
  assert.equal(increased.status, 200, JSON.stringify(increased.data));
  assert.deepEqual(await reservationStock(database, product), { quantity: 8, reserved_quantity: 4, available: 1, auto_sold_out: 0, approval_status: "approved", archived_at: null });

  // Farmer manual unavailability survives the reservation release.
  assert.equal((await api.request(`/products/mine/${product}`, { token: farmer.accessToken, method: "PATCH", body: { available: false } })).status, 200);
  assert.equal((await api.request(`/orders/${order.id}/cancel`, { token: customer.accessToken, method: "POST" })).status, 200);
  assert.deepEqual(await reservationStock(database, product), { quantity: 12, reserved_quantity: 0, available: 0, auto_sold_out: 0, approval_status: "approved", archived_at: null });

  // Restocking an automatically sold-out listing clears only the auto marker.
  const autoProduct = await makeProduct(database, farmer.user.id, "Quantity Auto", 10, { quantity: 1 });
  const autoOrder = (await checkout(api, customer.accessToken, autoProduct, 1)).data.order;
  const restock = await api.request(`/products/mine/${autoProduct}`, { token: farmer.accessToken, method: "PATCH", body: { quantity: 4 } });
  assert.equal(restock.status, 200, JSON.stringify(restock.data));
  assert.deepEqual(await reservationStock(database, autoProduct), { quantity: 3, reserved_quantity: 1, available: 1, auto_sold_out: 0, approval_status: "approved", archived_at: null });
  assert.equal((await api.request(`/orders/${autoOrder.id}/cancel`, { token: customer.accessToken, method: "POST" })).status, 200);

  // Admin legacy inventory is also on-hand stock, never available stock.
  const category = await categoryId(database);
  const legacy = await run(database, "INSERT INTO products(owner_user_id,name,price,price_minor,quantity,available,approval_status,category_id) VALUES(NULL,'Quantity Legacy',10,1000,5,1,'approved',?)", [category]);
  const legacyOrder = (await checkout(api, customer.accessToken, legacy.lastID, 2)).data.order;
  assert.deepEqual(await reservationStock(database, legacy.lastID), { quantity: 3, reserved_quantity: 2, available: 1, auto_sold_out: 0, approval_status: "approved", archived_at: null });
  assert.equal((await api.request(`/admin/products/${legacy.lastID}/legacy-inventory`, { token: admin.accessToken, method: "PATCH", body: { quantity: 1 } })).status, 409);
  const legacySet = await api.request(`/admin/products/${legacy.lastID}/legacy-inventory`, { token: admin.accessToken, method: "PATCH", body: { quantity: 7 } });
  assert.equal(legacySet.status, 200, JSON.stringify(legacySet.data));
  assert.deepEqual(await reservationStock(database, legacy.lastID), { quantity: 5, reserved_quantity: 2, available: 1, auto_sold_out: 0, approval_status: "approved", archived_at: null });
  assert.equal((await api.request(`/orders/${legacyOrder.id}/cancel`, { token: customer.accessToken, method: "POST" })).status, 200);
  assert.deepEqual(await reservationStock(database, legacy.lastID), { quantity: 7, reserved_quantity: 0, available: 1, auto_sold_out: 0, approval_status: "approved", archived_at: null });
});

test("concurrent deliveries of one provider event apply and consume the reservation once", async (t) => {
  await db.ready;
  const { api, database } = await makeHarness(t);
  const farmer = await makeFarmer(api, database, "Concurrent Ledger Farmer");
  const customer = await signup(api, "Concurrent Ledger Customer");
  const product = await makeProduct(database, farmer.user.id, "Concurrent Ledger Rice", 10, { quantity: 5 });
  const order = (await checkout(api, customer.accessToken, product, 2)).data.order;
  const event = { orderId: order.id, providerEventId: `evt-concurrent-${order.id}`, amountMinor: 2000 };
  const results = await Promise.all(Array.from({ length: 8 }, () => pay(database, event)));
  assert.equal(results.filter((result) => result.outcome === "applied").length, 1);
  assert.equal(results.filter((result) => result.duplicate).length, 7);
  assert.equal((await get(database, "SELECT payment_status FROM orders WHERE id=?", [order.id])).payment_status, PAYMENT_STATUS.PAID);
  assert.equal((await ledgerRows(database, order.id)).length, 1);
  assert.deepEqual(await reservationStock(database, product), { quantity: 3, reserved_quantity: 0, available: 1, auto_sold_out: 0, approval_status: "approved", archived_at: null });
});

test("reconciliation captures and non-INR orders never inflate INR analytics", async (t) => {
  await db.ready;
  const { api, database } = await makeHarness(t);
  const farmer = await makeFarmer(api, database, "Analytics Ledger Farmer");
  const customer = await signup(api, "Analytics Ledger Customer");
  const product = await makeProduct(database, farmer.user.id, "Analytics Ledger Rice", 10, { quantity: 20 });
  const admin = await makeAdmin(api, database, "Analytics Ledger Admin");

  const paidOrder = (await checkout(api, customer.accessToken, product, 2)).data.order;
  assert.equal((await pay(database, { orderId: paidOrder.id, providerEventId: `evt-analytics-${paidOrder.id}`, amountMinor: 2000 })).outcome, "applied");
  let summary = await api.request("/farmer/analytics/summary?period=30d", { token: farmer.accessToken });
  assert.equal(summary.status, 200, JSON.stringify(summary.data));
  assert.deepEqual(summary.data.totals, { orders: 1, salesValue: 20, units: 2, averageOrderValue: 20 });
  assert.equal(summary.data.currency, "INR");

  const anomaly = await pay(database, { orderId: paidOrder.id, providerEventId: `evt-analytics-anomaly-${paidOrder.id}`, amountMinor: 2000 });
  assert.equal(anomaly.outcome, "needs_reconciliation");
  summary = await api.request("/farmer/analytics/summary?period=30d", { token: farmer.accessToken });
  assert.deepEqual(summary.data.totals, { orders: 1, salesValue: 20, units: 2, averageOrderValue: 20 }, "an extra capture anomaly does not add revenue");

  // A direct non-INR paid order is excluded from the INR revenue figure. This
  // simulates a future currency without introducing a converter or mixed total.
  const foreign = await run(database, "INSERT INTO orders(user_id,items,total,status,payment_status,currency,address,legacy) VALUES(?,?,?,'confirmed','paid','USD',?,0)", [customer.user.id, JSON.stringify([{ productId: product, name: "Analytics Ledger Rice", price: 50, qty: 1 }]), 50, JSON.stringify(ADDRESS)]);
  assert.ok(foreign.lastID);
  summary = await api.request("/farmer/analytics/summary?period=30d", { token: farmer.accessToken });
  assert.deepEqual(summary.data.totals, { orders: 1, salesValue: 20, units: 2, averageOrderValue: 20 }, "USD is not folded into INR revenue");
  assert.equal(summary.data.excludedOrders, 1);

  const stats = await api.request("/admin/stats", { token: admin.accessToken });
  assert.equal(stats.status, 200, JSON.stringify(stats.data));
  assert.equal(stats.data.realizedRevenue, 20);
  assert.equal(stats.data.placedOrderValue, 20, "placed value is INR-only as well");
  assert.equal(stats.data.nonInrOrders, 1);
  assert.equal(stats.data.currency, "INR");
});

test("shopping home offers revalidate stock on checkout and disappear when sold out", async (t) => {
  await db.ready;
  const { api, database } = await makeHarness(t);
  const farmer = await makeFarmer(api, database, "Shopping Home Stock Farmer");
  const customerOne = await signup(api, "Shopping Home Stock One");
  const customerTwo = await signup(api, "Shopping Home Stock Two");
  const product = await makeProduct(database, farmer.user.id, "Shopping Home Tomatoes", 33.5, { quantity: 1 });
  const category = await categoryId(database);
  const anchor = await run(database, `INSERT INTO products(name,normalized_name,description,price,price_minor,unit,normalized_unit,quantity,reserved_quantity,
    available,approval_status,category_id,owner_user_id,is_demo,updated_at,catalogue_seed_key)
    VALUES('Tomato catalogue anchor','tomato catalogue anchor','',1,100,'kg','kg',0,0,0,'pending',?,NULL,0,CURRENT_TIMESTAMP,'m14:tomato')`, [category]);
  await run(database, "UPDATE products SET catalogue_product_id=? WHERE id=?", [anchor.lastID, product]);

  const home = await api.request("/catalogue/shopping-home?q=Tomato");
  assert.equal(home.status, 200, JSON.stringify(home.data));
  const tomato = home.data.products.find((item) => item.slug === "tomato");
  assert.ok(tomato, "catalogue tomato is present");
  assert.equal(tomato.available_offer_count, 1);
  assert.equal(tomato.offers[0].product_id, product);
  assert.equal(tomato.offers[0].price, 33.5);
  assert.equal(tomato.offers[0].quantity, 1);

  const first = await checkout(api, customerOne.accessToken, product, 1);
  assert.equal(first.status, 201, JSON.stringify(first.data));
  assert.equal(first.data.order.total, 33.5);
  assert.deepEqual(await stock(database, product), { quantity: 0, available: 0 });

  // The second customer's cart still references the offer, but checkout must
  // revalidate current stock instead of trusting the earlier page snapshot.
  const stale = await checkout(api, customerTwo.accessToken, product, 1);
  assert.ok([400, 409].includes(stale.status), `stale checkout should fail with stock status, got ${stale.status}`);
  assert.match(stale.data.error, /stock|unavailable|sold out/i);
  assert.equal((await get(database, "SELECT COUNT(*) AS n FROM orders WHERE user_id=?", [customerTwo.user.id])).n, 0);

  const after = await api.request("/catalogue/shopping-home?q=Tomato");
  assert.equal(after.status, 200);
  const afterTomato = after.data.products.find((item) => item.slug === "tomato");
  assert.equal(afterTomato.available_offer_count, 0);
  assert.deepEqual(afterTomato.offers, []);
});
