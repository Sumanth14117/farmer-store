"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");

const hasPg = Boolean(process.env.POSTGRES_TEST_DATABASE_URL);
const root = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-4k-http-"));
process.env.NODE_ENV = "test";
process.env.M3_TEST_SECURITY_BYPASS = "true";
process.env.JWT_SECRET = "4k-http-isolated-test-secret-never-use-in-production-123";
process.env.DB_FILE = path.join(root, "api.sqlite");
process.env.UPLOAD_DIR = path.join(root, "uploads");
process.env.ENV_FILE = path.join(root, "absent.env");
process.env.DATABASE_CLIENT = "sqlite";

const db = require("../db");
const { createSharedDatabase } = require("../sharedDatabase");
const { createApp } = require("../index");
const { run, get, all } = require("../sqlite");

const RUN = `H4K${process.pid}${Date.now().toString(36)}${crypto.randomBytes(2).toString("hex")}`.toUpperCase().replace(/[^A-Z0-9]/g, "");
const TOKEN_LOWER = RUN.toLowerCase();
const ph = (client, n) => (client === "postgres" ? `$${n}` : "?");

async function makeServer(sharedDb) {
  const app = createApp({ database: db, secret: process.env.JWT_SECRET, allowedOrigins: ["http://localhost:5173"], sharedDatabase: sharedDb });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  return { server, base: `http://127.0.0.1:${server.address().port}/api` };
}
async function request(base, pathname, { token, method = "GET", body } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(`${base}${pathname}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const type = response.headers.get("content-type") || "";
  const data = type.includes("application/json") ? await response.json() : await response.text();
  return { response, data };
}
async function signup(base, name, email, password) {
  const result = await request(base, "/auth/signup", { method: "POST", body: { name, email, password } });
  assert.equal(result.response.status, 201, JSON.stringify(result.data));
  return result.data.user;
}
async function login(base, email, password) {
  const result = await request(base, "/auth/login", { method: "POST", body: { email, password } });
  assert.equal(result.response.status, 200, JSON.stringify(result.data));
  return result.data.token || result.data.accessToken;
}
async function hRun(handle, sql, params) {
  return handle.run(sql, params);
}
async function hOne(handle, sql, params) {
  return handle.queryOne(sql, params);
}
async function hAll(handle, sql, params) {
  return (await handle.query(sql, params)).rows || [];
}
function normalizeCategory(category) {
  return {
    ...category,
    id: "<id>",
    parent_id: category.parent_id === null ? null : "<parent-id>",
    created_at: "<timestamp>",
    updated_at: "<timestamp>",
  };
}
async function seedOrders(handle, baseId, customerId, farmerId) {
  const order1 = baseId + 1;
  const order2 = baseId + 2;
  const fulfillment = baseId + 3;
  const event1 = baseId + 4;
  const event2 = baseId + 5;
  const cancellation = baseId + 6;
  const refund = baseId + 7;
  const job = baseId + 8;
  const runSql = (sql, params) => hRun(handle, sql.replace(/\?(\d*)/g, (_, n) => { throw new Error("use ph"); }), params);
  const params = (sql, values) => sql;
  const insertOrder = async (values) => {
    const sqliteSql = `INSERT INTO orders(id,user_id,items,total,status,payment_status,currency,created_at,paid_at,address)
      VALUES(?,?,?,?,?,?,?,?,?,?)`;
    const pgSql = `INSERT INTO orders(id,user_id,items,total,status,payment_status,currency,created_at,paid_at,address)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`;
    await hRun(handle, handle.client === "postgres" ? pgSql : sqliteSql, values);
  };
  const items = [{ productId: 11, name: "Tomatoes", quantity: 2, unitPrice: 30 }];
  await insertOrder([order1, customerId, JSON.stringify(items), 120.5, "confirmed", "paid", "INR", "2026-12-19 10:00:00", "2026-12-19 10:01:00", JSON.stringify({ pincode: "560001", line1: "Hidden street" })]);
  await insertOrder([order2, customerId, JSON.stringify([]), 50, "cancelled", "refunded", "INR", "2026-12-20 10:00:00", null, JSON.stringify({ pincode: "560002" })]);
  await hRun(handle, handle.client === "postgres"
    ? `INSERT INTO order_fulfillments(id,order_id,farmer_user_id,status,items_snapshot_json,accepted_at,created_at,updated_at,ownership_status,responsible_farmer_user_id)
       VALUES($1,$2,$3,'dispatched',$4,'2026-12-19 11:00:00','2026-12-19 10:05:00','2026-12-19 11:00:00','verified',$3)`
    : `INSERT INTO order_fulfillments(id,order_id,farmer_user_id,status,items_snapshot_json,accepted_at,created_at,updated_at,ownership_status,responsible_farmer_user_id)
       VALUES(?,?,?,'dispatched',?,'2026-12-19 11:00:00','2026-12-19 10:05:00','2026-12-19 11:00:00','verified',?)`,
  handle.client === "postgres" ? [fulfillment, order1, farmerId, JSON.stringify([{ productId: 11, quantity: 2 }])] : [fulfillment, order1, farmerId, JSON.stringify([{ productId: 11, quantity: 2 }]), farmerId]);
  const eventSql = (pg) => `INSERT INTO order_status_events(${pg ? "id," : "id,"}event_key,order_id,fulfillment_id,actor_role,event_type,from_status,to_status,details_json,created_at)
    VALUES(${pg ? "$1,$2,$3,$4,$5,$6,$7,$8,$9,$10" : "?,?,?,?,?,?,?,?,?,?"})`;
  await hRun(handle, eventSql(handle.client === "postgres"), [event1, `${RUN}-ev-1`, order1, fulfillment, "farmer", "dispatched", "packed", "dispatched", JSON.stringify({ note: "On the way", secret: "drop-me" }), "2026-12-19 11:00:00"]);
  await hRun(handle, eventSql(handle.client === "postgres"), [event2, `${RUN}-ev-2`, order1, null, "system", "confirmed", null, "confirmed", JSON.stringify({ note: "Order confirmed" }), "2026-12-19 10:02:00"]);
  await hRun(handle, handle.client === "postgres"
    ? "INSERT INTO order_cancellation_requests(id,order_id,fulfillment_id,customer_user_id,reason,status,created_at) VALUES($1,$2,$3,$4,'Changed mind','pending','2026-12-19 12:00:00')"
    : "INSERT INTO order_cancellation_requests(id,order_id,fulfillment_id,customer_user_id,reason,status,created_at) VALUES(?,?,?,?,'Changed mind','pending','2026-12-19 12:00:00')",
  [cancellation, order1, fulfillment, customerId]);
  await hRun(handle, handle.client === "postgres"
    ? "INSERT INTO order_refund_requests(id,order_id,fulfillment_id,requested_by_user_id,source,amount_minor,currency,reason,status,created_at) VALUES($1,$2,$3,$4,'customer',12050,'INR','Not delivered','requested','2026-12-19 12:05:00')"
    : "INSERT INTO order_refund_requests(id,order_id,fulfillment_id,requested_by_user_id,source,amount_minor,currency,reason,status,created_at) VALUES(?,?,?,?,'customer',12050,'INR','Not delivered','requested','2026-12-19 12:05:00')",
  [refund, order1, fulfillment, customerId]);
  await hRun(handle, handle.client === "postgres"
    ? `INSERT INTO notification_delivery_jobs(id,user_id,order_id,event_key,event_type,audience,title,body,status,attempts,max_attempts,next_attempt_at,expires_at,created_at,updated_at)
       VALUES($1,$2,$3,$4,'order_confirmed','customer','Confirmed','Your order is confirmed','failed',2,4,'2026-12-19 13:00:00','2026-12-20 13:00:00','2026-12-19 10:02:00','2026-12-19 13:00:00')`
    : `INSERT INTO notification_delivery_jobs(id,user_id,order_id,event_key,event_type,audience,title,body,status,attempts,max_attempts,next_attempt_at,expires_at,created_at,updated_at)
       VALUES(?,?,?,?,'order_confirmed','customer','Confirmed','Your order is confirmed','failed',2,4,'2026-12-19 13:00:00','2026-12-20 13:00:00','2026-12-19 10:02:00','2026-12-19 13:00:00')`,
  [job, customerId, order1, `${RUN}-job-1`]);
  return { order1, order2, fulfillment, event1, event2, cancellation, refund, job };
}

async function runConfig(configName, sharedDb, base, auth) {
  const { adminToken, customerToken, farmerId, orderCustomer } = auth;
  const customerId = orderCustomer.id;
  const email = orderCustomer.email;
  const otherCustomerName = orderCustomer.name;
  if (sharedDb.client === "postgres") {
    for (const [user, role, status, isAdmin] of [
      [auth.admin, "admin", "active", true], [auth.customer, "customer", "active", false], [auth.farmer, "farmer", "active", false],
    ]) {
      await hRun(sharedDb, `INSERT INTO users(id,name,email,password,password_hash,role,status,email_verified,is_admin)
        VALUES($1,$2,$3,'x','x',$4,$5,true,$6)
        ON CONFLICT (id) DO UPDATE SET name=EXCLUDED.name,email=EXCLUDED.email,role=EXCLUDED.role,status=EXCLUDED.status,email_verified=true,is_admin=EXCLUDED.is_admin`,
      [user.id, user.name, user.email, role, status, isAdmin]);
    }
    const farm = await hOne(sharedDb, "SELECT id FROM farmer_applications WHERE user_id=$1", [farmerId]);
    if (farm) await hRun(sharedDb, "UPDATE farmer_applications SET status='approved',farm_name=$2 WHERE user_id=$1", [farmerId, `${RUN} Farm`]);
    else await hRun(sharedDb, "INSERT INTO farmer_applications(user_id,status,farm_name,full_name) VALUES($1,'approved',$2,'4K Farmer')", [farmerId, `${RUN} Farm`]);
  }
  await hRun(sharedDb, `INSERT INTO users(id,name,email,password,password_hash,role,status,email_verified)
    VALUES(${ph(sharedDb.client, 1)},${ph(sharedDb.client, 2)},${ph(sharedDb.client, 3)},'x','x','customer','active',${ph(sharedDb.client, 4)})
    ON CONFLICT (id) DO NOTHING`,
  [customerId, orderCustomer.name, email, sharedDb.client === "postgres" ? true : 1]);
  // Unauthorized and forbidden checks use the real auth middleware.
  const noAuth = await request(base, "/admin/products/categories");
  assert.equal(noAuth.response.status, 401);
  const forbidden = await request(base, "/admin/products/categories", { token: customerToken });
  assert.equal(forbidden.response.status, 403);
  const orderForbidden = await request(base, "/admin/order-oversight/orders", { token: customerToken });
  assert.equal(orderForbidden.response.status, 403);

  const parentName = `${RUN} Produce`;
  const childName = `${RUN} Leafy`;
  const schema = [{ key: "grade", label: "Grade", type: "select", required: true, options: ["A", "B"] }];
  const createdParent = await request(base, "/admin/products/categories", {
    token: adminToken, method: "POST",
    body: { name: parentName, description: "Fresh", slug: `${TOKEN_LOWER}-produce`, display_order: 2, attribute_schema: schema },
  });
  assert.equal(createdParent.response.status, 201, JSON.stringify(createdParent.data));
  const parentId = createdParent.data.category.id;
  assert.equal(createdParent.data.category.attribute_schema_json, '[{"key":"grade","label":"Grade","options":["A","B"],"required":true,"type":"select"}]');
  assert.equal(createdParent.data.category.active, true);
  assert.equal(createdParent.data.category.image, null);
  assert.equal(createdParent.data.category.product_count, 0);
  const duplicate = await request(base, "/admin/products/categories", {
    token: adminToken, method: "POST",
    body: { name: `  ${parentName.toLowerCase()}  `, description: "", slug: `${TOKEN_LOWER}-produce-2`, display_order: 0, attribute_schema: [] },
  });
  assert.equal(duplicate.response.status, 409);
  assert.deepEqual(duplicate.data, { error: "A category with that name or slug already exists" });
  const invalidParent = await request(base, "/admin/products/categories", {
    token: adminToken, method: "POST",
    body: { name: `${RUN} Orphan`, description: "", slug: `${TOKEN_LOWER}-orphan`, parent_id: 99999999, display_order: 0, attribute_schema: [] },
  });
  assert.equal(invalidParent.response.status, 400);
  assert.deepEqual(invalidParent.data, { error: "Choose an active parent category" });
  const createdChild = await request(base, "/admin/products/categories", {
    token: adminToken, method: "POST",
    body: { name: childName, description: "", slug: `${TOKEN_LOWER}-leafy`, parent_id: parentId, display_order: 0, attribute_schema: [{ key: "organic", label: "Organic", type: "boolean", required: false }] },
  });
  assert.equal(createdChild.response.status, 201, JSON.stringify(createdChild.data));
  const childId = createdChild.data.category.id;
  assert.equal(createdChild.data.category.parent_id, parentId);
  const renamed = await request(base, `/admin/products/categories/${childId}`, {
    token: adminToken, method: "PATCH", body: { name: `${childName} Greens` },
  });
  assert.equal(renamed.response.status, 200);
  assert.equal(renamed.data.category.name, `${childName} Greens`);
  const cycle = await request(base, `/admin/products/categories/${parentId}`, {
    token: adminToken, method: "PATCH", body: { parent_id: childId },
  });
  assert.equal(cycle.response.status, 400);
  assert.deepEqual(cycle.data, { error: "Category parent would create a cycle" });
  const missingPatch = await request(base, "/admin/products/categories/99999999", {
    token: adminToken, method: "PATCH", body: { name: "Missing Category" },
  });
  assert.equal(missingPatch.response.status, 404);
  assert.deepEqual(missingPatch.data, { error: "Category not found" });
  const deleteParent = await request(base, `/admin/products/categories/${parentId}`, { token: adminToken, method: "DELETE" });
  assert.equal(deleteParent.response.status, 409);
  assert.deepEqual(deleteParent.data, { error: "Categories with products or child categories cannot be deleted", product_count: 0, child_count: 1 });
  const listed = await request(base, "/admin/products/categories", { token: adminToken });
  assert.equal(listed.response.status, 200);
  const ourCategories = listed.data.categories.filter((category) => category.name.startsWith(RUN));
  assert.equal(ourCategories.length, 2);
  const listedChild = ourCategories.find((category) => Number(category.id) === Number(childId));
  assert.deepEqual(listedChild.effective_attribute_schema.map((field) => field.key), ["grade", "organic"]);
  assert.equal(listedChild.depth, 1);
  const pgCategory = await hOne(sharedDb, `SELECT id,name FROM product_categories WHERE name=${ph(sharedDb.client, 1)}`, [parentName]);
  assert.ok(pgCategory, "created category is stored in the configured database");
  const audit = await hAll(sharedDb, `SELECT action FROM admin_activity_events WHERE action='category.created' AND entity_id=${ph(sharedDb.client, 1)}`, [String(parentId)]);
  assert.equal(audit.length, 1, "category trigger audit event exists in the configured database");
  if (sharedDb.client === "postgres") {
    assert.equal(Number(pgCategory.id), Number(parentId), "Config B returns the PostgreSQL row id");
    assert.equal((await all(db, "SELECT id FROM product_categories WHERE name=?", [parentName])).length, 1, "Config B did not add a SQLite category");
  }

  const seeded = await seedOrders(sharedDb, auth.orderBase, customerId, farmerId);
  const list = await request(base, `/admin/order-oversight/orders?q=${encodeURIComponent(email)}`, { token: adminToken });
  assert.equal(list.response.status, 200, JSON.stringify(list.data));
  assert.equal(list.data.total, 2);
  assert.deepEqual(list.data.orders.map((order) => order.id), [seeded.order2, seeded.order1]);
  assert.equal(list.data.limit, 25);
  const filtered = await request(base, `/admin/order-oversight/orders?status=confirmed&paymentStatus=paid&from=2026-12-19&to=2026-12-19&q=${seeded.order1}&limit=1&offset=0`, { token: adminToken });
  assert.equal(filtered.response.status, 200);
  assert.deepEqual(filtered.data.orders.map((order) => order.id), [seeded.order1]);
  assert.equal(filtered.data.limit, 1);
  const empty = await request(base, `/admin/order-oversight/orders?q=${RUN}-no-match`, { token: adminToken });
  assert.equal(empty.response.status, 200);
  assert.deepEqual(empty.data.orders, []);
  assert.equal(empty.data.total, 0);
  const invalidFilter = await request(base, "/admin/order-oversight/orders?status=bogus", { token: adminToken });
  assert.equal(invalidFilter.response.status, 400);
  const invalidDates = await request(base, "/admin/order-oversight/orders?from=2026-12-20&to=2026-12-19", { token: adminToken });
  assert.equal(invalidDates.response.status, 400);
  const detail = await request(base, `/admin/order-oversight/orders/${seeded.order1}`, { token: adminToken });
  assert.equal(detail.response.status, 200, JSON.stringify(detail.data));
  assert.equal(detail.data.order.id, seeded.order1);
  assert.equal(detail.data.order.total, 120.5);
  assert.equal(detail.data.order.createdAt, "2026-12-19 10:00:00");
  assert.equal(detail.data.order.paidAt, "2026-12-19 10:01:00");
  assert.deepEqual(detail.data.order.address, { pincode: "560001" });
  assert.deepEqual(detail.data.order.items, [{ productId: 11, name: "Tomatoes", quantity: 2, unitPrice: 30 }]);
  assert.equal(detail.data.order.couponCode, null);
  assert.equal(detail.data.order.discountMinor, 0);
  assert.deepEqual(detail.data.customer, { id: customerId, name: orderCustomer.name, email, status: "active" });
  assert.deepEqual(detail.data.events.map((event) => event.eventType), ["confirmed", "dispatched"]);
  assert.deepEqual(detail.data.events[1].details, { note: "On the way" });
  assert.equal(detail.data.events[1].createdAt, "2026-12-19 11:00:00");
  assert.equal(detail.data.fulfillments.length, 1);
  assert.equal(detail.data.fulfillments[0].farmName, `${RUN} Farm`);
  assert.equal(detail.data.fulfillments[0].delivery, null);
  assert.equal(detail.data.fulfillments[0].acceptedAt, "2026-12-19 11:00:00");
  assert.deepEqual(detail.data.fulfillments[0].items, [{ productId: 11, quantity: 2 }]);
  assert.equal(detail.data.cancellationRequests.length, 1);
  assert.equal(detail.data.cancellationRequests[0].created_at, "2026-12-19 12:00:00");
  assert.equal(detail.data.refundRequests.length, 1);
  assert.equal(detail.data.refundRequests[0].amount_minor, 12050);
  assert.equal(detail.data.refundRequests[0].created_at, "2026-12-19 12:05:00");
  assert.equal(detail.data.notificationDeliveries.length, 1);
  assert.equal(detail.data.notificationDeliveries[0].status, "failed");
  assert.equal(detail.data.notificationDeliveries[0].createdAt, "2026-12-19 10:02:00");
  const minimal = await request(base, `/admin/order-oversight/orders/${seeded.order2}`, { token: adminToken });
  assert.equal(minimal.response.status, 200);
  assert.deepEqual(minimal.data.events, []);
  assert.deepEqual(minimal.data.fulfillments, []);
  assert.deepEqual(minimal.data.cancellationRequests, []);
  assert.deepEqual(minimal.data.refundRequests, []);
  assert.deepEqual(minimal.data.notificationDeliveries, []);
  assert.equal(minimal.data.order.address.pincode, "560002");
  const missingOrder = await request(base, "/admin/order-oversight/orders/99999999", { token: adminToken });
  assert.equal(missingOrder.response.status, 404);
  assert.deepEqual(missingOrder.data, { error: "Order not found" });
  const invalidId = await request(base, "/admin/order-oversight/orders/not-an-id", { token: adminToken });
  assert.equal(invalidId.response.status, 400);

  const snapshot = {
    categoryCreate: normalizeCategory(createdParent.data.category),
    categoryDuplicate: { status: duplicate.response.status, data: duplicate.data },
    categoryInvalidParent: { status: invalidParent.response.status, data: invalidParent.data },
    categoryChild: normalizeCategory(createdChild.data.category),
    categoryRenamed: normalizeCategory(renamed.data.category),
    categoryCycle: { status: cycle.response.status, data: cycle.data },
    categoryMissing: { status: missingPatch.response.status, data: missingPatch.data },
    categoryDeleteParent: { status: deleteParent.response.status, data: deleteParent.data },
    categoryList: ourCategories.map(normalizeCategory),
    orderList: list.data,
    orderFiltered: filtered.data,
    orderEmpty: empty.data,
    orderDetail: detail.data,
    orderMinimal: minimal.data,
    orderMissing: { status: missingOrder.response.status, data: missingOrder.data },
    orderInvalid: { status: invalidId.response.status },
  };

  // Prove Config B reads PostgreSQL, not the SQLite rows seeded by Config A.
  if (sharedDb.client === "postgres") {
    await hRun(sharedDb, "UPDATE product_categories SET name=$1 WHERE id=$2", [`${parentName} PG`, parentId]);
    await hRun(sharedDb, "UPDATE users SET name=$1 WHERE id=$2", ["PG Changed Customer", customerId]);
    const changedList = await request(base, "/admin/products/categories", { token: adminToken });
    assert.ok(changedList.data.categories.some((category) => Number(category.id) === Number(parentId) && category.name === `${parentName} PG`));
    const changedDetail = await request(base, `/admin/order-oversight/orders/${seeded.order1}`, { token: adminToken });
    assert.equal(changedDetail.data.customer.name, "PG Changed Customer");
    assert.equal((await get(db, "SELECT name FROM users WHERE id=?", [customerId]))?.name, otherCustomerName);
    assert.equal((await get(db, "SELECT name FROM product_categories WHERE name=?", [parentName]))?.name, parentName);
  }
  return snapshot;
}

function closeServer(server) {
  return new Promise((resolve) => {
    if (typeof server.closeAllConnections === "function") server.closeAllConnections();
    server.close(() => resolve());
  });
}

test("4K hybrid HTTP parity: Config A (sqlite auth + sqlite data) and Config B (sqlite auth + pg data)", async () => {
  await db.ready;
  const sqliteShared = createSharedDatabase({ env: { ...process.env, DATABASE_CLIENT: "sqlite" }, sqliteDb: db });
  const serverA = await makeServer(sqliteShared);
  const emailTag = `${TOKEN_LOWER}-${RUN.slice(-6)}`;
  let auth;
  let snapshotA;
  try {
    const admin = await signup(serverA.base, "4K HTTP Admin", `${emailTag}-admin@example.test`, "test-password-123");
    const customer = await signup(serverA.base, "4K HTTP Customer", `${emailTag}-customer@example.test`, "test-password-123");
    const farmer = await signup(serverA.base, "4K HTTP Farmer", `${emailTag}-farmer@example.test`, "test-password-123");
    await run(db, "UPDATE users SET email_verified=1, role='admin', is_admin=1 WHERE id=?", [admin.id]);
    await run(db, "UPDATE users SET email_verified=1 WHERE id=?", [customer.id]);
    await run(db, "UPDATE users SET email_verified=1, role='farmer' WHERE id=?", [farmer.id]);
    const existingFarm = await get(db, "SELECT id FROM farmer_applications WHERE user_id=?", [farmer.id]);
    if (existingFarm) await run(db, "UPDATE farmer_applications SET status='approved', farm_name=? WHERE user_id=?", [`${RUN} Farm`, farmer.id]);
    else await run(db, "INSERT INTO farmer_applications(user_id,status,farm_name,full_name) VALUES(?,'approved',?,?)", [farmer.id, `${RUN} Farm`, "4K HTTP Farmer"]);
    const adminToken = await login(serverA.base, `${emailTag}-admin@example.test`, "test-password-123");
    const customerToken = await login(serverA.base, `${emailTag}-customer@example.test`, "test-password-123");
    const orderCustomer = {
      id: 3000000 + crypto.randomInt(1, 1000000),
      name: "4K HTTP Order Customer",
      email: `${TOKEN_LOWER}-order-customer@example.test`,
    };
    auth = { admin, customer, farmer, adminToken, customerToken, adminId: admin.id, customerId: customer.id, farmerId: farmer.id, orderCustomer, orderBase: 500000 + crypto.randomInt(1, 400000) * 10 };
    snapshotA = await runConfig("A", sqliteShared, serverA.base, auth);
  } finally {
    await closeServer(serverA.server);
  }
  if (!hasPg) return;
  const pgShared = createSharedDatabase({
    env: { ...process.env, DATABASE_CLIENT: "postgres", DATABASE_URL: process.env.POSTGRES_TEST_DATABASE_URL, DATABASE_SSL: "disable" },
  });
  const serverB = await makeServer(pgShared);
  try {
    const snapshotB = await runConfig("B", pgShared, serverB.base, auth);
    assert.deepEqual(snapshotB, snapshotA, "Config A and Config B returned equivalent HTTP status codes and JSON responses");
  } finally {
    await closeServer(serverB.server);
    await pgShared.close();
  }
});
