"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");

const hasPg = Boolean(process.env.POSTGRES_TEST_DATABASE_URL);

const root = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-4j-http-"));
process.env.NODE_ENV = "test";
process.env.M3_TEST_SECURITY_BYPASS = "true";
process.env.JWT_SECRET = "4j-http-isolated-test-secret-never-use-in-production-123";
process.env.DB_FILE = path.join(root, "api.sqlite");
process.env.UPLOAD_DIR = path.join(root, "uploads");
process.env.ENV_FILE = path.join(root, "absent.env");
process.env.DATABASE_CLIENT = "sqlite";

const db = require("../db");
const { createSharedDatabase } = require("../sharedDatabase");
const { createApp } = require("../index");
const { run, get, all } = require("../sqlite");

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HASH_RE = /^[0-9a-f]{64}$/;
const SQL_TEXT_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
// UTC text timestamps have no offset, so parse them explicitly as UTC.
function utcMs(value) { return Date.parse(`${String(value).replace(" ", "T")}Z`); }
const RUN = `H4J${process.pid}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase().replace(/[^A-Z0-9]/g, "");
const TODAY = new Date().toISOString().slice(0, 10);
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
  return { response, data, requestId: response.headers.get("x-request-id") };
}
async function signup(base, name, email, password) {
  const result = await request(base, "/auth/signup", { method: "POST", body: { name, email, password } });
  assert.equal(result.response.status, 201, JSON.stringify(result.data));
  return result.data.user;
}
async function login(base, email, password) {
  const result = await request(base, "/auth/login", { method: "POST", body: { email, password } });
  assert.equal(result.response.status, 200);
  return result.data.token || result.data.accessToken;
}
async function hRun(handle, sqliteSql, pgSql, params) {
  return handle.run(handle.client === "postgres" ? pgSql : sqliteSql, params);
}
async function hOne(handle, sqliteSql, pgSql, params) {
  if (handle.client === "postgres") return handle.queryOne(pgSql, params);
  return get(db, sqliteSql, params);
}
async function hAll(handle, sqliteSql, pgSql, params) {
  if (handle.client === "postgres") return (await handle.query(pgSql, params)).rows || [];
  return all(db, sqliteSql, params);
}
async function auditRows(handle, action, entityId) {
  return hAll(handle,
    "SELECT * FROM admin_activity_events WHERE action=? AND entity_id=? ORDER BY id",
    "SELECT * FROM admin_activity_events WHERE action=$1 AND entity_id=$2 ORDER BY id",
    [action, String(entityId)]);
}
async function countRows(handle, table, where, params) {
  let index = 0;
  const pgWhere = where.replace(/\?/g, () => `$${++index}`);
  const row = await hOne(handle, `SELECT COUNT(*) AS n FROM ${table} ${where}`, `SELECT COUNT(*)::int AS n FROM ${table} ${pgWhere}`, params);
  return Number(row.n);
}
async function addCategory(handle, { name, active = true, parentId = null, schema = [] }) {
  const normalized = `4j-${RUN}-${crypto.randomBytes(4).toString("hex")}`;
  const row = await hOne(handle,
    "INSERT INTO product_categories(name,normalized_name,slug,description,active,parent_id,attribute_schema_json) VALUES(?,?,?,'',?,?,?) RETURNING id",
    "INSERT INTO product_categories(name,normalized_name,slug,description,active,parent_id,attribute_schema_json) VALUES($1,$2,$3,'',$4,$5,$6) RETURNING id",
    [name, normalized, normalized, handle.client === "postgres" ? active : (active ? 1 : 0), parentId, JSON.stringify(schema)]);
  return Number(row.id);
}
async function addProduct(handle, { ownerUserId = null, name, categoryId = null, quantity = 5, available = true, approvalStatus = "approved", autoSoldOut = false, reserved = 0, archivedAt = null, price = 10 }) {
  const normalized = `4j-${RUN}-${crypto.randomBytes(4).toString("hex")}`;
  const pg = handle.client === "postgres";
  const row = await hOne(handle,
    `INSERT INTO products(owner_user_id,name,normalized_name,description,price,price_minor,unit,normalized_unit,quantity,available,approval_status,category_id,updated_at,created_at,archived_at,reserved_quantity,auto_sold_out)
     VALUES(?,?,?,'desc',?,?,'kg','kg',?,?,?,?,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,?,?,?) RETURNING id`,
    `INSERT INTO products(owner_user_id,name,normalized_name,description,price,price_minor,unit,normalized_unit,quantity,available,approval_status,category_id,updated_at,created_at,archived_at,reserved_quantity,auto_sold_out)
     VALUES($1,$2,$3,'desc',$4,$5,'kg','kg',$6,$7,$8,$9,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,$10,$11,$12) RETURNING id`,
    [ownerUserId, name, normalized, price, Math.round(price * 100), quantity, pg ? available : (available ? 1 : 0), approvalStatus, categoryId, archivedAt, reserved, pg ? autoSoldOut : (autoSoldOut ? 1 : 0)]);
  return Number(row.id);
}
async function readProduct(handle, id) {
  return hOne(handle, "SELECT * FROM products WHERE id=?", "SELECT * FROM products WHERE id=$1", [id]);
}
async function readCoupon(handle, id) {
  return hOne(handle, "SELECT * FROM coupons WHERE id=?", "SELECT * FROM coupons WHERE id=$1", [id]);
}
function failingHandle(base, match, probe) {
  const state = { saw: null };
  const handle = Object.freeze({
    ...base,
    transaction(callback) {
      return base.transaction(async (tx) => callback({
        client: tx.client,
        query: (t, p) => tx.query(t, p),
        queryOne: (t, p) => tx.queryOne(t, p),
        run: async (t, p) => {
          if (match.test(t)) {
            if (probe) state.saw = await probe(tx);
            throw new Error("connect failed postgresql://secret-user:secret-pass@db.internal/app");
          }
          return tx.run(t, p);
        },
      }));
    },
  });
  return { handle, state };
}
function stampTime(seconds) {
  return new Date(Date.UTC(2099, 11, 21) + (Date.now() % 80000000) + seconds * 1000).toISOString().slice(0, 19).replace("T", " ");
}
function normalizeCreated(value) {
  return typeof value === "string" && SQL_TEXT_RE.test(value) ? "<timestamp>" : value;
}

async function seedUsersAndAuth(configName, base, sharedDb) {
  await db.ready;
  const emailTag = `${configName}-${RUN.slice(-8)}`;
  const admin = await signup(base, "4J Admin", `${emailTag}-admin@example.test`, "test-password-123");
  const customer = await signup(base, "4J Customer", `${emailTag}-customer@example.test`, "test-password-123");
  const farmer = await signup(base, "4J Farmer", `${emailTag}-farmer@example.test`, "test-password-123");
  const inactive = await signup(base, "4J Inactive", `${emailTag}-inactive@example.test`, "test-password-123");
  await run(db, "UPDATE users SET email_verified=1, role='admin', is_admin=1 WHERE id=?", [admin.id]);
  await run(db, "UPDATE users SET email_verified=1 WHERE id=?", [customer.id]);
  await run(db, "UPDATE users SET email_verified=1, role='farmer' WHERE id=?", [farmer.id]);
  await run(db, "UPDATE users SET email_verified=1, role='farmer', status='suspended' WHERE id=?", [inactive.id]);
  const farmName = `${RUN} Farm`;
  const app = await get(db, "SELECT id FROM farmer_applications WHERE user_id=?", [farmer.id]);
  if (app) await run(db, "UPDATE farmer_applications SET status='approved', farm_name=? WHERE user_id=?", [farmName, farmer.id]);
  else await run(db, "INSERT INTO farmer_applications(user_id,status,farm_name,full_name) VALUES(?,'approved',?,?)", [farmer.id, farmName, "4J Farmer"]);
  const inactiveApp = await get(db, "SELECT id FROM farmer_applications WHERE user_id=?", [inactive.id]);
  if (inactiveApp) await run(db, "UPDATE farmer_applications SET status='approved', farm_name=? WHERE user_id=?", [`${RUN} Old Farm`, inactive.id]);
  else await run(db, "INSERT INTO farmer_applications(user_id,status,farm_name,full_name) VALUES(?,'approved',?,?)", [inactive.id, `${RUN} Old Farm`, "4J Inactive"]);
  if (sharedDb.client === "postgres") {
    for (const [user, role, status, name, slug] of [
      [admin, "admin", "active", "4J Admin", "admin"], [customer, "customer", "active", "4J Customer", "customer"],
      [farmer, "farmer", "active", "4J Farmer", "farmer"], [inactive, "farmer", "suspended", "4J Inactive", "inactive"],
    ]) {
      await sharedDb.run(`INSERT INTO users (id,name,email,password,password_hash,role,status,email_verified) VALUES ($1,$2,$3,'x','x',$4,$5,true)
        ON CONFLICT (id) DO UPDATE SET name=EXCLUDED.name,email=EXCLUDED.email,role=EXCLUDED.role,status=EXCLUDED.status,email_verified=true`,
      [user.id, name, `${emailTag}-${slug}@example.test`.toLowerCase(), role, status]);
    }
    for (const [userId, farm] of [[farmer.id, farmName], [inactive.id, `${RUN} Old Farm`]]) {
      const existing = await sharedDb.queryOne("SELECT id FROM farmer_applications WHERE user_id=$1", [userId]);
      if (existing) await sharedDb.run("UPDATE farmer_applications SET status='approved', farm_name=$2 WHERE user_id=$1", [userId, farm]);
      else await sharedDb.run("INSERT INTO farmer_applications(user_id,status,farm_name,full_name) VALUES ($1,'approved',$2,'4J Farmer')", [userId, farm]);
    }
  }
  const adminToken = await login(base, `${emailTag}-admin@example.test`, "test-password-123");
  const customerToken = await login(base, `${emailTag}-customer@example.test`, "test-password-123");
  return { admin, customer, farmer, inactive, adminToken, customerToken, farmName, farmerEmail: `${emailTag}-farmer@example.test`.toLowerCase() };
}

async function runConfig(configName, sharedDb, t) {
  const TAG = `${RUN}${configName === "cfga" ? "A" : "B"}`;
  const { server, base } = await makeServer(sharedDb);
  t.after(async () => { await new Promise((resolve) => server.close(resolve)); });
  const { admin, customer, farmer, inactive, adminToken, customerToken, farmName, farmerEmail } = await seedUsersAndAuth(configName, base, sharedDb);
  const pg = sharedDb.client === "postgres";
  const snapshot = {};

  // Categories and seed products (unique RUN prefix for search isolation).
  const cat = await addCategory(sharedDb, { name: `${TAG} Active Cat`, schema: [{ key: "grade", label: "Grade", type: "text", required: true }] });
  const inactiveCat = await addCategory(sharedDb, { name: `${TAG} Inactive Cat`, active: false });
  const pGood = await addProduct(sharedDb, { name: `${TAG}P Good`, categoryId: cat });
  const pPending = await addProduct(sharedDb, { ownerUserId: farmer.id, name: `${TAG}P Pending`, categoryId: cat, approvalStatus: "pending", quantity: 6 });
  const pFarmer = await addProduct(sharedDb, { ownerUserId: farmer.id, name: `${TAG}P Farmer`, categoryId: cat, quantity: 4 });
  const pArchived = await addProduct(sharedDb, { ownerUserId: farmer.id, name: `${TAG}P Archived`, categoryId: cat, approvalStatus: "pending", archivedAt: "2026-01-01T00:00:00Z" });
  const pInactiveOwner = await addProduct(sharedDb, { ownerUserId: inactive.id, name: `${TAG}P InactiveOwner`, categoryId: cat, approvalStatus: "pending" });
  const pSelf = await addProduct(sharedDb, { ownerUserId: admin.id, name: `${TAG}P Self`, categoryId: cat, approvalStatus: "pending" });
  const pLegacy = await addProduct(sharedDb, { name: `${TAG}P Legacy`, categoryId: cat, quantity: 2, available: true, autoSoldOut: true });
  const pReserved = await addProduct(sharedDb, { name: `${TAG}P Reserved`, categoryId: cat, quantity: 2, reserved: 3 });
  const pLegacyArchived = await addProduct(sharedDb, { name: `${TAG}P LegacyArchived`, categoryId: cat, archivedAt: "2026-01-01T00:00:00Z" });
  const pRollback = await addProduct(sharedDb, { ownerUserId: farmer.id, name: `${TAG}P Rollback`, categoryId: cat, approvalStatus: "pending", quantity: 3 });
  await hRun(sharedDb,
    "INSERT INTO product_images(product_id,storage_key,original_name,mime_type,file_size,sort_order,source_type,rights_status) VALUES(?,?,?,'image/jpeg',512,1,'farmer_upload','farmer_attested')",
    "INSERT INTO product_images(product_id,storage_key,original_name,mime_type,file_size,sort_order,source_type,rights_status) VALUES($1,$2,$3,'image/jpeg',512,1,'farmer_upload','farmer_attested')",
    [pPending, `4j/${TAG}-detail.jpg`, "detail.jpg"]);

  // ---- Featured products ----
  await hRun(sharedDb, "DELETE FROM featured_products", "DELETE FROM featured_products", []);
  assert.equal((await request(base, `/admin/products/${pGood}/featured`, { method: "POST", body: {} })).response.status, 401);
  assert.equal((await request(base, `/admin/products/${pGood}/featured`, { method: "POST", token: customerToken, body: {} })).response.status, 403);
  const badFeaturedId = await request(base, "/admin/products/abc/featured", { method: "POST", token: adminToken, body: {} });
  assert.equal(badFeaturedId.response.status, 400);
  assert.deepEqual(badFeaturedId.data, { error: "Invalid product ID or request body" });
  const badFeaturedBody = await request(base, `/admin/products/${pGood}/featured`, { method: "POST", token: adminToken, body: { extra: 1 } });
  assert.equal(badFeaturedBody.response.status, 400);
  const unavailableFeatured = await request(base, `/admin/products/${pPending}/featured`, { method: "POST", token: adminToken, body: {} });
  assert.equal(unavailableFeatured.response.status, 409);
  assert.deepEqual(unavailableFeatured.data, { error: "Only currently public products can be featured" });
  assert.equal((await auditRows(sharedDb, "product.featured", pPending)).length, 0);
  const featured = await request(base, `/admin/products/${pGood}/featured`, { method: "POST", token: adminToken, body: {} });
  assert.equal(featured.response.status, 201);
  assert.equal(featured.data.featured, true);
  assert.equal(featured.data.added, true);
  assert.ok(Number.isInteger(featured.data.sort_order));
  const featuredAgain = await request(base, `/admin/products/${pGood}/featured`, { method: "POST", token: adminToken, body: {} });
  assert.equal(featuredAgain.response.status, 200);
  assert.deepEqual(featuredAgain.data, { featured: true, added: false, sort_order: featured.data.sort_order });
  let featuredAudits = await auditRows(sharedDb, "product.featured", pGood);
  assert.equal(featuredAudits.length, 1);
  assert.equal(featuredAudits[0].actor_user_id, admin.id);
  assert.equal(featuredAudits[0].actor_role, "admin");
  assert.equal(featuredAudits[0].request_id, null);
  const featuredList = await request(base, "/admin/products/featured", { token: adminToken });
  assert.equal(featuredList.response.status, 200);
  const featuredEntry = featuredList.data.products.find((row) => Number(row.product_id) === pGood);
  assert.ok(featuredEntry);
  assert.equal(featuredEntry.sort_order, featured.data.sort_order);
  assert.match(featuredEntry.featured_at, SQL_TEXT_RE);
  const unfeatured = await request(base, `/admin/products/${pGood}/featured`, { method: "DELETE", token: adminToken });
  assert.equal(unfeatured.response.status, 200);
  assert.deepEqual(unfeatured.data, { featured: false });
  const unfeaturedAgain = await request(base, `/admin/products/${pGood}/featured`, { method: "DELETE", token: adminToken });
  assert.equal(unfeaturedAgain.response.status, 200);
  assert.deepEqual(unfeaturedAgain.data, { featured: false });
  assert.equal((await auditRows(sharedDb, "product.unfeatured", pGood)).length, 1);
  // Full limit returns 409 and does not add the product or an audit event.
  const fillerIds = [];
  for (let i = 0; i < 12; i += 1) {
    const filler = await addProduct(sharedDb, { name: `${TAG}P Filler ${i}`, categoryId: cat });
    fillerIds.push(filler);
    await hRun(sharedDb, "INSERT INTO featured_products(product_id,featured_by,sort_order) VALUES(?,?,?)",
      "INSERT INTO featured_products(product_id,featured_by,sort_order) VALUES($1,$2,$3)", [filler, admin.id, i]);
  }
  const fullFeatured = await request(base, `/admin/products/${pGood}/featured`, { method: "POST", token: adminToken, body: {} });
  assert.equal(fullFeatured.response.status, 409);
  assert.deepEqual(fullFeatured.data, { error: "The featured product limit of 12 has been reached" });
  assert.equal((await auditRows(sharedDb, "product.featured", pGood)).length, 1);
  await hRun(sharedDb, "DELETE FROM featured_products", "DELETE FROM featured_products", []);
  snapshot.featured = { first: featured.data, again: featuredAgain.data, unfeature: unfeatured.data, full: fullFeatured.data };

  // ---- Moderation ----
  assert.equal((await request(base, `/admin/products/${pPending}/approve`, { method: "POST", body: {} })).response.status, 401);
  assert.equal((await request(base, `/admin/products/${pPending}/approve`, { method: "POST", token: customerToken, body: {} })).response.status, 403);
  const badHistoryId = await request(base, "/admin/products/abc/history", { token: adminToken });
  assert.equal(badHistoryId.response.status, 400);
  assert.deepEqual(badHistoryId.data, { error: "Invalid product ID" });
  const missingHistory = await request(base, "/admin/products/999999/history", { token: adminToken });
  assert.equal(missingHistory.response.status, 404);
  assert.deepEqual(missingHistory.data, { error: "Product not found" });
  const missingVersion = await request(base, `/admin/products/${pPending}/approve`, { method: "POST", token: adminToken, body: {} });
  assert.equal(missingVersion.response.status, 400);
  assert.deepEqual(missingVersion.data, { error: "Reload the product before recording a moderation decision" });
  const shortReject = await request(base, `/admin/products/${pPending}/reject`, { method: "POST", token: adminToken, body: { reason: "bad", content_version: "a".repeat(64) } });
  assert.equal(shortReject.response.status, 400);
  assert.deepEqual(shortReject.data, { error: "Provide a rejection reason of 10 to 1000 characters" });
  const extraField = await request(base, `/admin/products/${pPending}/approve`, { method: "POST", token: adminToken, body: { content_version: "a".repeat(64), extra: true } });
  assert.equal(extraField.response.status, 400);
  assert.deepEqual(extraField.data, { error: "Unsupported moderation field" });
  const detail = await request(base, `/admin/products/${pPending}`, { token: adminToken });
  assert.equal(detail.response.status, 200);
  const detailProduct = detail.data.product;
  assert.equal(detailProduct.id, pPending);
  assert.equal(detailProduct.approval_status, "pending");
  assert.equal(detailProduct.moderation_reason, null);
  assert.equal(detailProduct.farmer.id, farmer.id);
  assert.equal(detailProduct.farmer.name, farmName);
  assert.equal(detailProduct.farmer.email, farmerEmail);
  assert.deepEqual(detailProduct.category_attribute_schema, [{ key: "grade", label: "Grade", type: "text", required: true }]);
  assert.match(detailProduct.content_version, HASH_RE);
  assert.equal(detailProduct.images.length, 1);
  assert.equal(detailProduct.images[0].storage_key, `4j/${TAG}-detail.jpg`);
  assert.equal(detailProduct.images[0].source_type, "upload");
  const missingDetail = await request(base, "/admin/products/999999", { token: adminToken });
  assert.equal(missingDetail.response.status, 404);
  assert.deepEqual(missingDetail.data, { error: "Product not found" });
  const approved = await request(base, `/admin/products/${pPending}/approve`, { method: "POST", token: adminToken, body: { content_version: detailProduct.content_version } });
  assert.equal(approved.response.status, 200);
  assert.equal(approved.data.product.approval_status, "approved");
  assert.equal(approved.data.product.moderation_reason, null);
  const stale = await request(base, `/admin/products/${pPending}/approve`, { method: "POST", token: adminToken, body: { content_version: detailProduct.content_version } });
  assert.equal(stale.response.status, 409);
  assert.deepEqual(stale.data, { error: "Product content changed after it was loaded. Reload before deciding." });
  assert.equal((await auditRows(sharedDb, "product.approved", pPending)).length, 1);
  const detail2 = await request(base, `/admin/products/${pPending}`, { token: adminToken });
  assert.notEqual(detail2.data.product.content_version, detailProduct.content_version);
  assert.match(detail2.data.product.content_version, HASH_RE);
  const rejected = await request(base, `/admin/products/${pPending}/reject`, { method: "POST", token: adminToken, body: { reason: "Photo is too dark to verify.", content_version: detail2.data.product.content_version } });
  assert.equal(rejected.response.status, 200);
  assert.equal(rejected.data.product.approval_status, "rejected");
  assert.equal(rejected.data.product.moderation_reason, "Photo is too dark to verify.");
  const rejectedAudits = await auditRows(sharedDb, "product.rejected", pPending);
  assert.equal(rejectedAudits.length, 1);
  const history = await request(base, `/admin/products/${pPending}/history`, { token: adminToken });
  assert.equal(history.response.status, 200);
  assert.equal(history.data.history.length, 2);
  assert.equal(history.data.history[0].new_status, "rejected");
  assert.equal(history.data.history[0].admin_name, "4J Admin");
  assert.equal(history.data.history[0].reason, "Photo is too dark to verify.");
  assert.match(history.data.history[0].created_at, SQL_TEXT_RE);
  assert.equal(history.data.history[1].new_status, "approved");
  for (const [productId, expectedStatus, expectedError] of [
    [pSelf, 403, "Administrators cannot moderate their own product"],
    [pArchived, 409, "Archived products cannot be moderated"],
    [pInactiveOwner, 409, "Products from inactive farmer accounts cannot be moderated"],
  ]) {
    const productDetail = await request(base, `/admin/products/${productId}`, { token: adminToken });
    assert.equal(productDetail.response.status, 200);
    const refused = await request(base, `/admin/products/${productId}/approve`, { method: "POST", token: adminToken, body: { content_version: productDetail.data.product.content_version } });
    assert.equal(refused.response.status, expectedStatus);
    assert.deepEqual(refused.data, { error: expectedError });
  }
  const missingDecision = await request(base, "/admin/products/999999/approve", { method: "POST", token: adminToken, body: { content_version: "a".repeat(64) } });
  assert.equal(missingDecision.response.status, 404);
  assert.deepEqual(missingDecision.data, { error: "Product not found" });

  // Moderation rollback after the products UPDATE, before history/audit commit.
  const rollbackDetail = await request(base, `/admin/products/${pRollback}`, { token: adminToken });
  const modFailure = failingHandle(sharedDb, /INSERT\s+INTO\s+product_moderation_history/i, async (tx) => (
    tx.queryOne(tx.client === "postgres" ? "SELECT approval_status FROM products WHERE id=$1" : "SELECT approval_status FROM products WHERE id=?", [pRollback])));
  const failingModServer = await makeServer(modFailure.handle);
  t.after(async () => { await new Promise((resolve) => failingModServer.server.close(resolve)); });
  const failedMod = await request(failingModServer.base, `/admin/products/${pRollback}/approve`, { method: "POST", token: adminToken, body: { content_version: rollbackDetail.data.product.content_version } });
  assert.equal(failedMod.response.status, 500);
  assert.deepEqual(failedMod.data, { error: "Unable to update product moderation" });
  assert.equal(JSON.stringify(failedMod.data).includes("secret"), false);
  assert.equal(JSON.stringify(failedMod.data).includes("postgresql"), false);
  assert.deepEqual(modFailure.state.saw, { approval_status: "approved" });
  assert.equal((await readProduct(sharedDb, pRollback)).approval_status, "pending");
  assert.equal(await countRows(sharedDb, "product_moderation_history", "WHERE product_id=?", [pRollback]), 0);
  assert.equal((await auditRows(sharedDb, "product.approved", pRollback)).length, 0);
  const recoveredMod = await request(base, `/admin/products/${pRollback}/approve`, { method: "POST", token: adminToken, body: { content_version: rollbackDetail.data.product.content_version } });
  assert.equal(recoveredMod.response.status, 200);
  assert.equal(recoveredMod.data.product.approval_status, "approved");
  snapshot.moderation = {
    approved: approved.data.product.approval_status,
    stale: stale.data,
    rejected: rejected.data.product.moderation_reason,
    history: history.data.history.map((entry) => ({ admin_id: entry.admin_id === admin.id ? "ADMIN" : entry.admin_id, admin_name: entry.admin_name, previous_status: entry.previous_status, new_status: entry.new_status, reason: entry.reason, created_at: normalizeCreated(entry.created_at) })),
    failed: failedMod.data,
    recovered: recoveredMod.data.product.approval_status,
  };

  // ---- Legacy inventory ----
  assert.equal((await request(base, `/admin/products/${pLegacy}/legacy-inventory`, { method: "PATCH", body: { quantity: 5 } })).response.status, 401);
  for (const [url, body, status, error] of [
    [`/admin/products/abc/legacy-inventory`, { quantity: 5 }, 400, "Provide an explicit whole-number inventory quantity"],
    [`/admin/products/${pLegacy}/legacy-inventory`, { quantity: -1 }, 400, "Provide an explicit whole-number inventory quantity"],
    [`/admin/products/${pLegacy}/legacy-inventory`, { quantity: 1.5 }, 400, "Provide an explicit whole-number inventory quantity"],
    [`/admin/products/${pLegacy}/legacy-inventory`, { quantity: 5, extra: true }, 400, "Provide an explicit whole-number inventory quantity"],
    [`/admin/products/999999/legacy-inventory`, { quantity: 5 }, 404, "Product not found"],
    [`/admin/products/${pFarmer}/legacy-inventory`, { quantity: 5 }, 409, "Explicit inventory adjustment is only for legacy ownerless products"],
    [`/admin/products/${pReserved}/legacy-inventory`, { quantity: 2 }, 409, "Quantity cannot be less than the stock already reserved by unpaid orders"],
    [`/admin/products/${pLegacyArchived}/legacy-inventory`, { quantity: 5 }, 409, "Archived products cannot receive inventory"],
  ]) {
    const refused = await request(base, url, { method: "PATCH", token: adminToken, body });
    assert.equal(refused.response.status, status, url);
    assert.deepEqual(refused.data, { error });
  }
  const legacyUpdated = await request(base, `/admin/products/${pLegacy}/legacy-inventory`, { method: "PATCH", token: adminToken, body: { quantity: 5 } });
  assert.equal(legacyUpdated.response.status, 200);
  assert.deepEqual(legacyUpdated.data, { inventory: { quantity: 5, reserved_quantity: 0, on_hand_quantity: 5, available: true } });
  const legacyRow = await readProduct(sharedDb, pLegacy);
  assert.equal(legacyRow.quantity, 5);
  assert.equal(Boolean(legacyRow.auto_sold_out), false);
  assert.equal(Boolean(legacyRow.available), true);
  const legacyAudits = await auditRows(sharedDb, "product.inventory_changed", pLegacy);
  assert.equal(legacyAudits.length, 1);
  const legacyHistory = await request(base, `/admin/products/${pLegacy}/history`, { token: adminToken });
  assert.equal(legacyHistory.response.status, 200);
  assert.ok(legacyHistory.data.history.some((entry) => entry.event_type === "legacy_inventory" && entry.previous_status === "2" && entry.new_status === "5"));
  snapshot.legacy = legacyUpdated.data;

  // ---- Product list / search / pagination ----
  const listUrl = `/admin/products?q=${encodeURIComponent(`${TAG}p`)}&limit=3&offset=0`;
  const list = await request(base, listUrl, { token: adminToken });
  assert.equal(list.response.status, 200);
  assert.ok(list.data.total >= 10);
  assert.equal(list.data.products.length, 3);
  assert.equal(list.data.limit, 3);
  assert.equal(list.data.offset, 0);
  assert.ok(list.data.products.every((row) => row.name.startsWith(`${TAG}P`)));
  assert.ok(list.data.products.every((row) => JSON.stringify(row).includes("postgres") === false));
  const listAll = await request(base, `/admin/products?q=${encodeURIComponent(`${TAG}p`)}&limit=100&offset=0`, { token: adminToken });
  const orderedNames = listAll.data.products.map((row) => row.name);
  assert.ok(listAll.data.total >= orderedNames.length);
  const pendingFiltered = await request(base, `/admin/products?q=${encodeURIComponent(`${TAG}p`)}&status=pending&limit=100&offset=0`, { token: adminToken });
  assert.equal(pendingFiltered.response.status, 200);
  assert.ok(pendingFiltered.data.products.every((row) => row.approval_status === "pending"));
  assert.equal(pendingFiltered.data.products.some((row) => row.id === pArchived), false, "archived products are excluded from the moderation list");
  assert.deepEqual(Object.keys(pendingFiltered.data.summary).sort(), ["approved", "pending", "rejected"]);
  for (const [url, error] of [
    ["/admin/products?status=unknown", "Invalid moderation status"],
    ["/admin/products?limit=0", "Invalid pagination"],
    ["/admin/products?offset=-1", "Invalid pagination"],
    ["/admin/products?limit=abc", "Invalid pagination"],
  ]) {
    const invalid = await request(base, url, { token: adminToken });
    assert.equal(invalid.response.status, 400, url);
    assert.deepEqual(invalid.data, { error });
  }
  const allStatuses = listAll.data.products.map((row) => row.approval_status);
  assert.equal(allStatuses.every((status, index) => index === 0 || allStatuses[index - 1] !== "approved" || status !== "pending"), true, "pending products sort before approved products");
  const namesByStatus = (status) => listAll.data.products.filter((row) => row.approval_status === status).map((row) => row.name.replace(`${TAG}P `, "")).sort();
  snapshot.products = {
    totalPrefix: listAll.data.total,
    firstStatus: allStatuses[0],
    pendingNames: namesByStatus("pending"),
    approvedNames: namesByStatus("approved"),
    rejectedNames: namesByStatus("rejected"),
    firstPageSize: list.data.products.length,
    firstPageLimit: list.data.limit,
    firstPagePendingCount: list.data.products.filter((row) => row.approval_status === "pending").length >= 1,
    firstPagePrefixOnly: list.data.products.every((row) => row.name.startsWith(`${TAG}P`)),
    summaryKeys: Object.keys(pendingFiltered.data.summary).sort(),
    summaryCoversOurPending: pendingFiltered.data.summary.pending >= namesByStatus("pending").length,
    pendingFilterAllPending: pendingFiltered.data.products.every((row) => row.approval_status === "pending"),
  };

  // ---- Admin audit listing and CSV export ----
  const auditAction = `test4j.${TAG.toLowerCase()}`;
  const auditIds = [];
  for (let i = 0; i < 2; i += 1) {
    const eventId = crypto.randomUUID();
    auditIds.push(eventId);
    await hRun(sharedDb,
      `INSERT INTO admin_activity_events(event_id,actor_user_id,actor_role,action,entity_type,entity_id,request_id,metadata_json) VALUES(?,?,'admin',?,'test4j',?,?,?)`,
      `INSERT INTO admin_activity_events(event_id,actor_user_id,actor_role,action,entity_type,entity_id,request_id,metadata_json) VALUES($1,$2,'admin',$3,'test4j',$4,$5,$6)`,
      [eventId, admin.id, auditAction, `${TAG}-audit-${i}`, `req-4j-${TAG}-${i}`, JSON.stringify({ step: i, approved: true, email: "private@example.test", password: "secret" })]);
  }
  const auditUrl = `/admin/analytics/audit?from=${TODAY}&to=${TODAY}&action=${auditAction}&entityType=test4j&limit=1&offset=0`;
  assert.equal((await request(base, auditUrl)).response.status, 401);
  assert.equal((await request(base, auditUrl, { token: customerToken })).response.status, 403);
  const invalidAudit = await request(base, `/admin/analytics/audit?from=${TODAY}&to=${TODAY}&action=${encodeURIComponent("x' OR 1=1")}`, { token: adminToken });
  assert.equal(invalidAudit.response.status, 400);
  assert.deepEqual(invalidAudit.data, { error: "Invalid audit filters or pagination" });
  const auditPage1 = await request(base, auditUrl, { token: adminToken });
  assert.equal(auditPage1.response.status, 200);
  assert.equal(auditPage1.data.total, 2);
  assert.equal(auditPage1.data.events.length, 1);
  assert.equal(auditPage1.data.limit, 1);
  assert.equal(auditPage1.data.offset, 0);
  assert.deepEqual(auditPage1.data.range, { from: TODAY, to: TODAY, timezone: "UTC" });
  const auditEvent = auditPage1.data.events[0];
  assert.match(auditEvent.event_id, UUID_RE);
  assert.equal(auditEvent.actor_user_id, admin.id);
  assert.equal(auditEvent.actor_role, "admin");
  assert.equal(auditEvent.action, auditAction);
  assert.equal(auditEvent.entity_type, "test4j");
  assert.equal(auditEvent.entity_id, `${TAG}-audit-1`);
  assert.equal(auditEvent.request_id, `req-4j-${TAG}-1`);
  assert.deepEqual(auditEvent.metadata, { step: 1, approved: true });
  assert.equal(JSON.stringify(auditEvent).includes("private@example.test"), false);
  assert.equal(JSON.stringify(auditEvent).includes("secret"), false);
  assert.equal(auditEvent.metadata_json, undefined);
  assert.match(auditEvent.created_at, SQL_TEXT_RE);
  const auditPage2 = await request(base, `/admin/analytics/audit?from=${TODAY}&to=${TODAY}&action=${auditAction}&entityType=test4j&limit=1&offset=1`, { token: adminToken });
  assert.equal(auditPage2.data.events.length, 1);
  assert.equal(auditPage2.data.events[0].entity_id, `${TAG}-audit-0`);
  const csv = await request(base, `/admin/analytics/reports/audit.csv?from=${TODAY}&to=${TODAY}`, { token: adminToken });
  assert.equal(csv.response.status, 200);
  assert.ok((csv.response.headers.get("content-type") || "").includes("text/csv"));
  const csvLine = csv.data.split(/\r?\n/).find((line) => line.includes(auditIds[1]));
  assert.ok(csvLine, "CSV export includes the PostgreSQL/SQLite audit event");
  assert.equal(csvLine.includes("private@example.test"), false);
  assert.equal(csvLine.includes("secret"), false);
  assert.ok(csvLine.includes(`&quot;step&quot;:1`) || csvLine.includes(`"step":1`) || csvLine.includes(`'step':1`) || csvLine.includes(`step`));
  assert.equal((await countRows(sharedDb, "admin_activity_events", "WHERE action=?", [auditAction])), 2);
  snapshot.audit = {
    total: auditPage1.data.total,
    first: {
      ...auditEvent,
      event_id: "<uuid>",
      actor_user_id: "<admin>",
      action: auditEvent.action.replace(TAG.toLowerCase(), "<run>"),
      entity_id: auditEvent.entity_id.replace(TAG, "<run>"),
      request_id: auditEvent.request_id.replace(TAG, "<run>"),
      created_at: normalizeCreated(auditEvent.created_at),
    },
    secondEntity: auditPage2.data.events[0].entity_id.replace(TAG, "<run>"),
    invalid: invalidAudit.data,
  };

  // ---- Notification reads ----
  const jobPrefix = `${TAG}:4j:http:`;
  const jobTimes = [stampTime(0), stampTime(1), stampTime(2)];
  const jobSpecs = [["pending", "pending", jobTimes[0]], ["failed", "failed", jobTimes[1]], ["delivered", "delivered", jobTimes[2]]];
  const jobIds = {};
  for (const [suffix, status, created] of jobSpecs) {
    const row = pg
      ? await sharedDb.queryOne(`INSERT INTO notification_delivery_jobs(user_id,subscription_id,event_key,event_type,audience,title,body,status,attempts,max_attempts,next_attempt_at,expires_at,created_at,updated_at)
          VALUES($1,NULL,$2,'order_confirmed','customer','Title','Body',$3,2,4,$4,$5,$6,$6) RETURNING id`,
        [customer.id, `${jobPrefix}${suffix}`, status, created, created, created])
      : await get(db, `INSERT INTO notification_delivery_jobs(user_id,subscription_id,event_key,event_type,audience,title,body,status,attempts,max_attempts,next_attempt_at,expires_at,created_at,updated_at)
          VALUES(?,NULL,?,'order_confirmed','customer','Title','Body',?,2,4,?,?,?,?) RETURNING id`,
        [customer.id, `${jobPrefix}${suffix}`, status, created, created, created, created]);
    jobIds[suffix] = Number(row.id);
  }
  assert.equal((await request(base, "/admin/order-oversight/notifications")).response.status, 401);
  assert.equal((await request(base, "/admin/order-oversight/notifications", { token: customerToken })).response.status, 403);
  for (const url of ["/admin/order-oversight/notifications?status=bogus", "/admin/order-oversight/notifications?orderId=abc"]) {
    const invalid = await request(base, url, { token: adminToken });
    assert.equal(invalid.response.status, 400, url);
  }
  const notifications = await request(base, "/admin/order-oversight/notifications?status=all&limit=200&offset=0", { token: adminToken });
  assert.equal(notifications.response.status, 200);
  assert.equal(notifications.data.deliveries.length <= 200, true);
  assert.equal(typeof notifications.data.summary.pending, "number");
  assert.equal(typeof notifications.data.summary.delivered, "number");
  assert.equal(typeof notifications.data.summary.failed, "number");
  assert.ok(["boolean", "object"].includes(typeof notifications.data.pushConfigured));
  const ours = notifications.data.deliveries.filter((row) => String(row.eventKey).startsWith(jobPrefix));
  assert.equal(ours.length, 3);
  assert.deepEqual(ours.map((row) => row.status), ["delivered", "failed", "pending"]);
  for (const row of ours) {
    assert.match(row.createdAt, SQL_TEXT_RE);
    assert.match(row.nextAttemptAt, SQL_TEXT_RE);
    assert.equal(row.userId, customer.id);
    assert.equal(row.orderId, null);
    assert.equal(row.eventType, "order_confirmed");
    assert.equal(row.audience, "customer");
    assert.equal(row.attempts, 2);
    assert.equal(row.maxAttempts, 4);
  }
  const failedJobs = await request(base, "/admin/order-oversight/notifications?status=failed&limit=200&offset=0", { token: adminToken });
  assert.equal(failedJobs.response.status, 200);
  assert.ok(failedJobs.data.deliveries.every((row) => row.status === "failed"));
  assert.ok(failedJobs.data.deliveries.some((row) => row.id === jobIds.failed));
  const missingOrder = await request(base, "/admin/order-oversight/notifications?status=all&orderId=999999", { token: adminToken });
  assert.equal(missingOrder.response.status, 200);
  assert.deepEqual(missingOrder.data.deliveries, []);
  assert.deepEqual(notifications.data.summary, failedJobs.data.summary);
  const sqliteJobs = Number((await get(db, "SELECT COUNT(*) AS n FROM notification_delivery_jobs WHERE event_key LIKE ?", [`${jobPrefix}%`])).n);
  if (pg) {
    assert.equal(sqliteJobs, 0, "notification rows are stored in PostgreSQL, not SQLite");
    assert.equal(await countRows(sharedDb, "notification_delivery_jobs", "WHERE event_key LIKE ?", [`${jobPrefix}%`]), 3);
  } else {
    assert.equal(sqliteJobs, 3);
  }
  await hRun(sharedDb, "DELETE FROM notification_delivery_jobs WHERE event_key LIKE ?", "DELETE FROM notification_delivery_jobs WHERE event_key LIKE $1", [`${jobPrefix}%`]);
  snapshot.notifications = {
    ours: ours.map((row) => ({ eventKey: row.eventKey.replace(TAG, "<run>"), status: row.status, attempts: row.attempts, maxAttempts: row.maxAttempts, nextAttemptAt: normalizeCreated(row.nextAttemptAt), createdAt: normalizeCreated(row.createdAt), lastAttemptAt: normalizeCreated(row.lastAttemptAt), deliveredAt: normalizeCreated(row.deliveredAt), expiresAt: normalizeCreated(row.expiresAt), errorClass: row.errorClass, lastError: row.lastError, orderId: row.orderId })),
    missingOrder: missingOrder.data.deliveries,
  };

  // ---- Coupons ----
  assert.equal((await request(base, "/admin/coupons", { method: "POST", body: {} })).response.status, 401);
  assert.equal((await request(base, "/admin/coupons", { method: "POST", token: customerToken, body: {} })).response.status, 403);
  const options = await request(base, "/admin/coupons/options", { token: adminToken });
  assert.equal(options.response.status, 200);
  assert.ok(options.data.farmers.some((entry) => Number(entry.id) === farmer.id && entry.name === farmName));
  assert.ok(options.data.categories.some((entry) => Number(entry.id) === cat));
  assert.equal(options.data.categories.some((entry) => Number(entry.id) === inactiveCat), false);
  for (const url of ["/admin/coupons?status=bogus", "/admin/coupons?limit=0", "/admin/coupons?limit=201", "/admin/coupons?offset=abc"]) {
    const invalid = await request(base, url, { token: adminToken });
    assert.equal(invalid.response.status, 400, url);
  }
  const prefix = `J4H${TAG}`.slice(0, 28);
  const couponBase = {
    discountType: "percentage", value: 1000, minimumSubtotalMinor: 0, maximumDiscountMinor: null,
    maxRedemptions: null, maxRedemptionsPerUser: 1, farmerUserId: null, startsAt: null, expiresAt: null,
    active: true, productIds: [], categoryIds: [],
  };
  for (const [bad, pattern] of [
    [{ ...couponBase, code: "bad code" }, /Code must be/],
    [{ ...couponBase, code: `${prefix}1`, categoryIds: [inactiveCat] }, /restricted categories are missing or inactive/],
    [{ ...couponBase, code: `${prefix}1`, productIds: [999999] }, /restricted products do not exist/],
    [{ ...couponBase, code: `${prefix}1`, farmerUserId: customer.id }, /Choose an active, approved farmer/],
    [{ ...couponBase, code: `${prefix}1`, startsAt: "2026-12-21T00:00:00Z", expiresAt: "2026-12-21T00:00:00Z" }, /Expiry must be later/],
    [{ ...couponBase, code: `${prefix}1`, extra: true }, /unsupported fields/],
    [{ ...couponBase, code: `${prefix}1`, expiresAt: "not-a-date" }, /ISO timestamp with a timezone/],
  ]) {
    const invalid = await request(base, "/admin/coupons", { method: "POST", token: adminToken, body: bad });
    assert.equal(invalid.response.status, 400);
    assert.match(invalid.data.error, pattern);
  }
  const createRes = await request(base, "/admin/coupons", { method: "POST", token: adminToken, body: { ...couponBase, code: `${prefix}C1`.toLowerCase(), productIds: [pGood], categoryIds: [cat] } });
  assert.equal(createRes.response.status, 201);
  const coupon = createRes.data.coupon;
  assert.equal(coupon.code, `${prefix}C1`);
  assert.equal(coupon.discountType, "percentage");
  assert.equal(coupon.value, 1000);
  assert.equal(coupon.active, true);
  assert.equal(coupon.farmerUserId, null);
  assert.equal(coupon.farmerName, null);
  assert.equal(coupon.startsAt, null);
  assert.equal(coupon.expiresAt, null);
  assert.deepEqual(coupon.productIds, [pGood]);
  assert.deepEqual(coupon.categoryIds, [cat]);
  assert.deepEqual(coupon.usage, { reserved: 0, consumed: 0, total: 0 });
  assert.ok(createRes.requestId);
  let couponRow = await readCoupon(sharedDb, coupon.id);
  assert.equal(couponRow.normalized_code, `${prefix}C1`);
  assert.equal(Boolean(couponRow.active), true);
  let couponAudits = await auditRows(sharedDb, "coupon.created", coupon.id);
  assert.equal(couponAudits.length, 1);
  assert.equal(couponAudits[0].request_id, createRes.requestId);
  assert.equal(couponAudits[0].actor_user_id, admin.id);
  const dupRes = await request(base, "/admin/coupons", { method: "POST", token: adminToken, body: { ...couponBase, code: `${prefix}C1` } });
  assert.equal(dupRes.response.status, 409);
  assert.deepEqual(dupRes.data, { error: "A coupon with this code already exists" });
  const extras = [
    [`${prefix}A`, { expiresAt: "2099-01-01T00:00:00Z" }],
    [`${prefix}S`, { startsAt: "2099-01-01T00:00:00Z", expiresAt: "2099-02-01T00:00:00Z" }],
    [`${prefix}I`, { active: false }],
    [`${prefix}E`, { startsAt: "2000-01-01T00:00:00Z", expiresAt: "2000-02-01T00:00:00Z" }],
    [`${prefix}R`, {}],
  ];
  const extraIds = {};
  for (const [code, overrides] of extras) {
    const res = await request(base, "/admin/coupons", { method: "POST", token: adminToken, body: { ...couponBase, ...overrides, code } });
    assert.equal(res.response.status, 201, JSON.stringify(res.data));
    extraIds[code.slice(-1)] = res.data.coupon.id;
  }
  const q = prefix.toLowerCase();
  const listCoupons = async (status) => request(base, `/admin/coupons?q=${encodeURIComponent(q)}&status=${status}&limit=200&offset=0`, { token: adminToken });
  const listed = await listCoupons("");
  assert.equal(listed.response.status, 200);
  assert.equal(listed.data.pagination.total, 6);
  assert.equal(listed.data.coupons.length, 6);
  const codesBy = async (status) => {
    const res = await listCoupons(status);
    assert.equal(res.response.status, 200);
    return res.data.coupons.map((entry) => entry.code).sort();
  };
  const activeCodes = await codesBy("active");
  assert.deepEqual(activeCodes, [`${prefix}A`, `${prefix}C1`, `${prefix}R`].sort());
  assert.deepEqual(await codesBy("scheduled"), [`${prefix}S`]);
  assert.deepEqual(await codesBy("inactive"), [`${prefix}I`]);
  assert.deepEqual(await codesBy("expired"), [`${prefix}E`]);
  const paged = await request(base, `/admin/coupons?q=${encodeURIComponent(q)}&limit=2&offset=0`, { token: adminToken });
  assert.equal(paged.data.coupons.length, 2);
  assert.equal(paged.data.pagination.total, 6);
  assert.equal(paged.data.pagination.hasMore, true);
  const lastPage = await request(base, `/admin/coupons?q=${encodeURIComponent(q)}&limit=2&offset=4`, { token: adminToken });
  assert.equal(lastPage.data.coupons.length, 2);
  assert.equal(lastPage.data.pagination.hasMore, false);
  const updateRes = await request(base, `/admin/coupons/${coupon.id}`, { method: "PATCH", token: adminToken, body: {
    value: 2500, active: false, productIds: [pFarmer], categoryIds: [], farmerUserId: farmer.id,
    startsAt: "2026-12-20T00:00:00Z", expiresAt: "2026-12-22T00:00:00Z",
  } });
  assert.equal(updateRes.response.status, 200);
  const updatedCoupon = updateRes.data.coupon;
  assert.equal(updatedCoupon.value, 2500);
  assert.equal(updatedCoupon.active, false);
  assert.equal(updatedCoupon.farmerUserId, farmer.id);
  assert.equal(updatedCoupon.farmerName, farmName);
  assert.equal(updatedCoupon.startsAt, "2026-12-20 00:00:00");
  assert.equal(updatedCoupon.expiresAt, "2026-12-22 00:00:00");
  assert.deepEqual(updatedCoupon.productIds, [pFarmer]);
  assert.deepEqual(updatedCoupon.categoryIds, []);
  couponRow = await readCoupon(sharedDb, coupon.id);
  assert.equal(couponRow.value, 2500);
  assert.equal(Boolean(couponRow.active), false);
  assert.equal(couponRow.farmer_user_id, farmer.id);
  if (pg) {
    assert.equal(utcMs(couponRow.starts_at), Date.parse("2026-12-20T00:00:00Z"));
    assert.equal(utcMs(couponRow.expires_at), Date.parse("2026-12-22T00:00:00Z"));
  }
  couponAudits = await auditRows(sharedDb, "coupon.updated", coupon.id);
  assert.equal(couponAudits.length, 1);
  assert.equal(couponAudits[0].request_id, updateRes.requestId);
  const restrictedProducts = await hAll(sharedDb,
    "SELECT product_id FROM coupon_products WHERE coupon_id=?", "SELECT product_id FROM coupon_products WHERE coupon_id=$1", [coupon.id]);
  assert.deepEqual(restrictedProducts.map((row) => Number(row.product_id)), [pFarmer]);
  assert.equal(await countRows(sharedDb, "coupon_categories", "WHERE coupon_id=?", [coupon.id]), 0);
  const missingCoupon = await request(base, "/admin/coupons/999999", { method: "PATCH", token: adminToken, body: { value: 200 } });
  assert.equal(missingCoupon.response.status, 404);
  assert.deepEqual(missingCoupon.data, { error: "Coupon not found" });
  const invalidCouponId = await request(base, "/admin/coupons/abc/archive", { method: "POST", token: adminToken, body: {} });
  assert.equal(invalidCouponId.response.status, 400);
  assert.deepEqual(invalidCouponId.data, { error: "Invalid coupon ID" });
  const archiveRes = await request(base, `/admin/coupons/${extraIds.R}/archive`, { method: "POST", token: adminToken, body: {} });
  assert.equal(archiveRes.response.status, 200);
  assert.deepEqual(archiveRes.data, { archived: true });
  assert.ok(archiveRes.requestId);
  const archivedRow = await readCoupon(sharedDb, extraIds.R);
  assert.equal(Boolean(archivedRow.active), false);
  assert.ok(archivedRow.archived_at);
  const archiveAudits = await auditRows(sharedDb, "coupon.archived", extraIds.R);
  assert.equal(archiveAudits.length, 1);
  assert.equal(archiveAudits[0].request_id, archiveRes.requestId);
  const archiveAgain = await request(base, `/admin/coupons/${extraIds.R}/archive`, { method: "POST", token: adminToken, body: {} });
  assert.equal(archiveAgain.response.status, 404);
  assert.deepEqual(archiveAgain.data, { error: "Coupon not found" });
  assert.deepEqual(await codesBy("archived"), [`${prefix}R`]);
  const updateArchived = await request(base, `/admin/coupons/${extraIds.R}`, { method: "PATCH", token: adminToken, body: { value: 300 } });
  assert.equal(updateArchived.response.status, 404);
  assert.deepEqual(updateArchived.data, { error: "Coupon not found" });

  // Coupon create rollback after coupon and restriction inserts, before audit commit.
  const rollbackCode = `${prefix}Z`;
  const couponFailure = failingHandle(sharedDb, /INSERT\s+INTO\s+admin_activity_events/i, async (tx) => {
    const idSql = tx.client === "postgres" ? "SELECT id FROM coupons WHERE normalized_code=$1" : "SELECT id FROM coupons WHERE normalized_code=?";
    const found = await tx.queryOne(idSql, [rollbackCode]);
    const productsSql = tx.client === "postgres" ? "SELECT product_id FROM coupon_products WHERE coupon_id=$1" : "SELECT product_id FROM coupon_products WHERE coupon_id=?";
    const categoriesSql = tx.client === "postgres" ? "SELECT category_id FROM coupon_categories WHERE coupon_id=$1" : "SELECT category_id FROM coupon_categories WHERE coupon_id=?";
    const products = await tx.query(productsSql, [found.id]);
    const categories = await tx.query(categoriesSql, [found.id]);
    return { couponId: Number(found.id), products: products.rows.map((row) => Number(row.product_id)), categories: categories.rows.map((row) => Number(row.category_id)) };
  });
  const failingCouponServer = await makeServer(couponFailure.handle);
  t.after(async () => { await new Promise((resolve) => failingCouponServer.server.close(resolve)); });
  const failedCreate = await request(failingCouponServer.base, "/admin/coupons", { method: "POST", token: adminToken, body: { ...couponBase, code: rollbackCode, productIds: [pGood], categoryIds: [cat] } });
  assert.equal(failedCreate.response.status, 500);
  assert.deepEqual(failedCreate.data, { error: "Unable to create coupon" });
  assert.equal(JSON.stringify(failedCreate.data).includes("secret"), false);
  assert.equal(couponFailure.state.saw.products.length, 1);
  assert.equal(couponFailure.state.saw.products[0], pGood);
  assert.deepEqual(couponFailure.state.saw.categories, [cat]);
  assert.equal(await countRows(sharedDb, "coupons", "WHERE normalized_code=?", [rollbackCode]), 0);
  assert.equal((await hAll(sharedDb,
    "SELECT product_id FROM coupon_products WHERE product_id=? AND coupon_id NOT IN (SELECT id FROM coupons)",
    "SELECT product_id FROM coupon_products WHERE product_id=$1 AND coupon_id NOT IN (SELECT id FROM coupons)", [pGood])).length, 0);
  assert.equal((await auditRows(sharedDb, "coupon.created", couponFailure.state.saw.couponId)).length, 0);
  const recoveredCreateCode = `${prefix}Y`;
  const recoveredCreate = await request(base, "/admin/coupons", { method: "POST", token: adminToken, body: { ...couponBase, code: recoveredCreateCode } });
  assert.equal(recoveredCreate.response.status, 201);
  snapshot.coupons = {
    options: { farmer: options.data.farmers.some((entry) => entry.name === farmName), activeCategory: options.data.categories.some((entry) => Number(entry.id) === cat), inactiveCategory: options.data.categories.some((entry) => Number(entry.id) === inactiveCat) },
    created: { code: coupon.code.replace(prefix, "<P>"), discountType: coupon.discountType, value: coupon.value, active: coupon.active, farmerUserId: coupon.farmerUserId, farmerName: coupon.farmerName, startsAt: coupon.startsAt, expiresAt: coupon.expiresAt, productIds: coupon.productIds.map((id) => (id === pGood ? "PGOOD" : "OTHER")), categoryIds: coupon.categoryIds.map((id) => (id === cat ? "CAT" : "OTHER")), usage: coupon.usage },
    updated: { value: updatedCoupon.value, active: updatedCoupon.active, farmerName: updatedCoupon.farmerName, startsAt: updatedCoupon.startsAt, expiresAt: updatedCoupon.expiresAt, productIds: updatedCoupon.productIds.map((id) => (id === pFarmer ? "PFARMER" : "OTHER")), categoryIds: updatedCoupon.categoryIds },
    activeCodes: activeCodes.map((code) => code.replace(prefix, "<P>")),
    lists: { total: listed.data.pagination.total, paged: paged.data.pagination, lastPage: lastPage.data.pagination },
    archived: { response: archiveRes.data, again: archiveAgain.data, update: updateArchived.data },
    failedCreate: failedCreate.data,
    recoveredCreateStatus: recoveredCreate.response.status,
  };

  if (pg) {
    // Application data written through the migrated routes lives in PostgreSQL, not SQLite.
    assert.equal(Number((await get(db, "SELECT COUNT(*) AS n FROM products WHERE name LIKE ?", [`${TAG}P%`])).n), 0);
    assert.equal(Number((await get(db, "SELECT COUNT(*) AS n FROM coupons WHERE normalized_code LIKE ?", [`${prefix}%`])).n), 0);
    assert.equal(Number((await get(db, "SELECT COUNT(*) AS n FROM admin_activity_events WHERE action=?", [auditAction])).n), 0);
    assert.equal(await countRows(sharedDb, "products", "WHERE name LIKE ?", [`${TAG}P%`]), 22);
    assert.equal(await countRows(sharedDb, "coupons", "WHERE normalized_code LIKE ?", [`${prefix}%`]), 7);
    assert.equal(await countRows(sharedDb, "admin_activity_events", "WHERE action=?", [auditAction]), 2);
  } else {
    assert.equal(await countRows(sharedDb, "products", "WHERE name LIKE ?", [`${TAG}P%`]), 22);
    assert.equal(await countRows(sharedDb, "coupons", "WHERE normalized_code LIKE ?", [`${prefix}%`]), 7);
  }
  // Cross-check moderation history and coupon audit metadata directly in the configured database.
  const historyRows = await hAll(sharedDb,
    "SELECT proxy FROM (SELECT new_status||':'||COALESCE(reason,'') AS proxy FROM product_moderation_history WHERE product_id=? ORDER BY id)",
    "SELECT proxy FROM (SELECT new_status||':'||COALESCE(reason,'') AS proxy FROM product_moderation_history WHERE product_id=$1 ORDER BY id)",
    [pPending]);
  assert.deepEqual(historyRows.map((row) => row.proxy), ["approved:", "rejected:Photo is too dark to verify."]);
  assert.deepEqual((await auditRows(sharedDb, "coupon.created", coupon.id)).length, 1);
  const createdAudit = (await auditRows(sharedDb, "coupon.created", coupon.id))[0];
  const createdMeta = typeof createdAudit.metadata_json === "string" ? JSON.parse(createdAudit.metadata_json) : createdAudit.metadata_json;
  assert.deepEqual(createdMeta, { discountType: "percentage", active: true });
  const updatedMeta = typeof couponAudits[0].metadata_json === "string" ? JSON.parse(couponAudits[0].metadata_json) : couponAudits[0].metadata_json;
  assert.deepEqual(updatedMeta, { discountType: "percentage", active: false });
  const archivedMeta = typeof archiveAudits[0].metadata_json === "string" ? JSON.parse(archiveAudits[0].metadata_json) : archiveAudits[0].metadata_json;
  assert.deepEqual(archivedMeta, {});
  return snapshot;
}

test("4J hybrid HTTP parity: Config A (sqlite auth + sqlite data) and Config B (sqlite auth + pg data)", async (t) => {
  const sharedA = createSharedDatabase({ env: { ...process.env, DATABASE_CLIENT: "sqlite" }, sqliteDb: db });
  const snapshotA = await runConfig("cfga", sharedA, t);
  await sharedA.close();
  if (!hasPg) return;
  const pgShared = createSharedDatabase({ env: { ...process.env, DATABASE_CLIENT: "postgres", DATABASE_URL: process.env.POSTGRES_TEST_DATABASE_URL, DATABASE_SSL: "disable" } });
  assert.equal(pgShared.client, "postgres");
  try {
    const snapshotB = await runConfig("cfgb", pgShared, t);
    assert.deepEqual(snapshotB, snapshotA, "Config A and Config B returned equivalent HTTP responses and state");
  } finally {
    await pgShared.close();
  }
});
