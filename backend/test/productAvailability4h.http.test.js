"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const hasPg = Boolean(process.env.POSTGRES_TEST_DATABASE_URL);

const root = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-4h-http-"));
process.env.NODE_ENV = "test";
process.env.M3_TEST_SECURITY_BYPASS = "true";
process.env.JWT_SECRET = "4h-http-isolated-test-secret-never-use-in-production-123";
process.env.DB_FILE = path.join(root, "api.sqlite");
process.env.UPLOAD_DIR = path.join(root, "uploads");
process.env.ENV_FILE = path.join(root, "absent.env");
process.env.DATABASE_CLIENT = "sqlite";

const db = require("../db");
const { createSharedDatabase } = require("../sharedDatabase");
const { createApp } = require("../index");
const { run, get, all } = require("../sqlite");

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function makeServer(sharedDb) {
  const app = createApp({ database: db, secret: process.env.JWT_SECRET, allowedOrigins: ["http://localhost:5173"], sharedDatabase: sharedDb });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  return { server, base };
}
async function request(base, pathname, { token, method = "GET", body } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(`${base}${pathname}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { response, data: await response.json() };
}
async function signup(base, name, email, password) {
  const result = await request(base, "/auth/signup", { method: "POST", body: { name, email, password } });
  assert.equal(result.response.status, 201);
  return result.data;
}
async function login(base, email, password) {
  const result = await request(base, "/auth/login", { method: "POST", body: { email, password } });
  assert.equal(result.response.status, 200);
  const data = result.data;
  return data.token || data.accessToken;
}

async function seedProduct(handle, name, { quantity = 5, available = true, autoSoldOut = true, archivedAt = null } = {}) {
  if (handle.client === "postgres") {
    const row = await handle.queryOne(`INSERT INTO products(name,price,quantity,available,auto_sold_out,approval_status,archived_at)
      VALUES($1,10,$2,$3,$4,'approved',$5) RETURNING id`, [name, quantity, available, autoSoldOut, archivedAt]);
    return row.id;
  }
  const result = await run(db, `INSERT INTO products(name,price,quantity,available,auto_sold_out,approval_status,archived_at,updated_at)
    VALUES(?,10,?,?,?,'approved',?,'2000-01-01 00:00:00')`, [name, quantity, available ? 1 : 0, autoSoldOut ? 1 : 0, archivedAt]);
  return result.lastID;
}
async function readProduct(handle, id) {
  if (handle.client === "postgres") return handle.queryOne("SELECT id,quantity,available,auto_sold_out,archived_at FROM products WHERE id=$1", [id]);
  return get(db, "SELECT id,quantity,available,auto_sold_out,archived_at FROM products WHERE id=?", [id]);
}
async function setProduct(handle, id, { quantity, archivedAt } = {}) {
  if (handle.client === "postgres") {
    if (quantity !== undefined) await handle.run("UPDATE products SET quantity=$1 WHERE id=$2", [quantity, id]);
    if (archivedAt !== undefined) await handle.run("UPDATE products SET archived_at=$1 WHERE id=$2", [archivedAt, id]);
  } else {
    if (quantity !== undefined) await run(db, "UPDATE products SET quantity=? WHERE id=?", [quantity, id]);
    if (archivedAt !== undefined) await run(db, "UPDATE products SET archived_at=? WHERE id=?", [archivedAt, id]);
  }
}
async function auditRows(handle, id) {
  if (handle.client === "postgres") {
    const result = await handle.query(`SELECT * FROM admin_activity_events
      WHERE action='product.availability_changed' AND entity_id=$1 ORDER BY id`, [String(id)]);
    return (result.rows || []).map((row) => ({ ...row, metadata: row.metadata_json }));
  }
  const rows = await all(db, `SELECT * FROM admin_activity_events
    WHERE action='product.availability_changed' AND entity_id=? ORDER BY id`, [String(id)]);
  return rows.map((row) => ({ ...row, metadata: JSON.parse(row.metadata_json) }));
}
function failingAuditHandle(base) {
  return Object.freeze({
    ...base,
    transaction(callback) {
      return base.transaction(async (tx) => callback({
        client: tx.client,
        query: (t, p) => tx.query(t, p),
        queryOne: (t, p) => tx.queryOne(t, p),
        run: async (t, p) => {
          if (/INSERT\s+INTO\s+admin_activity_events/i.test(t)) {
            throw new Error("connect failed postgresql://secret-user:secret-pass@db.internal/app");
          }
          return tx.run(t, p);
        },
      }));
    },
  });
}

async function runConfig(configName, sharedDb, t) {
  await db.ready;
  const { server, base } = await makeServer(sharedDb);
  t.after(async () => { await new Promise((resolve) => server.close(resolve)); });

  const adminEmail = `${configName}-admin-4h@example.test`;
  const customerEmail = `${configName}-customer-4h@example.test`;
  const password = "test-password-123";
  const adminSignup = await signup(base, "Availability Admin", adminEmail, password);
  const customerSignup = await signup(base, "Availability Customer", customerEmail, password);
  const adminId = adminSignup.user.id;
  const customerId = customerSignup.user.id;
  await run(db, "UPDATE users SET email_verified=1,role='admin',is_admin=1 WHERE id=?", [adminId]);
  await run(db, "UPDATE users SET email_verified=1 WHERE id=?", [customerId]);
  const adminToken = await login(base, adminEmail, password);
  const customerToken = await login(base, customerEmail, password);
  if (sharedDb.client === "postgres") {
    await sharedDb.run("INSERT INTO users (id, name, email, password, password_hash, role, status, email_verified) VALUES ($1,$2,$3,$4,$5,'admin','active',true) ON CONFLICT (id) DO NOTHING",
      [adminId, "Availability Admin", adminEmail, "x", "x"]);
  }

  const productId = await seedProduct(sharedDb, `4H ${configName} product`, { quantity: 5, available: true, autoSoldOut: true });
  const path = (id) => `/admin/products/${id}/availability`;

  // Authentication and authorization use the real middleware.
  const unauth = await request(base, path(productId), { method: "PATCH", body: { available: false } });
  assert.equal(unauth.response.status, 401);
  const forbidden = await request(base, path(productId), { method: "PATCH", token: customerToken, body: { available: false } });
  assert.equal(forbidden.response.status, 403);

  // Invalid identifiers and bodies.
  for (const { url, body } of [
    { url: "/admin/products/abc/availability", body: { available: false } },
    { url: path(productId), body: { available: "no" } },
    { url: path(productId), body: { available: false, extra: true } },
    { url: path(productId), body: {} },
  ]) {
    const invalid = await request(base, url, { method: "PATCH", token: adminToken, body });
    assert.equal(invalid.response.status, 400);
    assert.deepEqual(invalid.data, { error: "Provide a valid availability value" });
  }
  const missing = await request(base, path(987654321), { method: "PATCH", token: adminToken, body: { available: false } });
  assert.equal(missing.response.status, 404);
  assert.deepEqual(missing.data, { error: "Product not found" });

  // Valid availability change commits product and audit event in the configured database.
  const updated = await request(base, path(productId), { method: "PATCH", token: adminToken, body: { available: false } });
  assert.equal(updated.response.status, 200);
  assert.deepEqual(updated.data, { ok: true });
  let product = await readProduct(sharedDb, productId);
  assert.equal(Boolean(product.available), false);
  assert.equal(Boolean(product.auto_sold_out), false);

  let events = await auditRows(sharedDb, productId);
  assert.equal(events.length, 1);
  const event = events[0];
  assert.match(event.event_id, UUID_RE);
  assert.equal(event.actor_user_id, adminId);
  assert.equal(event.actor_role, "admin");
  assert.equal(event.action, "product.availability_changed");
  assert.equal(event.entity_type, "product");
  assert.equal(event.entity_id, String(productId));
  assert.equal(event.request_id, null);
  assert.deepEqual({ ...event.metadata }, { from_available: true, to_available: false });
  assert.ok(event.created_at);
  assert.equal(JSON.stringify(updated.data).includes("postgres"), false);

  // No-op behavior is preserved: 200 and one more audit event.
  const noop = await request(base, path(productId), { method: "PATCH", token: adminToken, body: { available: false } });
  assert.equal(noop.response.status, 200);
  assert.deepEqual(noop.data, { ok: true });
  events = await auditRows(sharedDb, productId);
  assert.equal(events.length, 2);
  assert.deepEqual({ ...events[1].metadata }, { from_available: false, to_available: false });

  // Zero stock blocks enabling; archived blocks enabling; neither writes an audit event.
  await setProduct(sharedDb, productId, { quantity: 0 });
  const blocked = await request(base, path(productId), { method: "PATCH", token: adminToken, body: { available: true } });
  assert.equal(blocked.response.status, 409);
  assert.deepEqual(blocked.data, { error: "Set a positive quantity before marking the product available" });
  assert.equal((await readProduct(sharedDb, productId)).available === true || (await readProduct(sharedDb, productId)).available === 1, false);
  assert.equal((await auditRows(sharedDb, productId)).length, 2);

  await setProduct(sharedDb, productId, { quantity: 5, archivedAt: "2025-01-01T00:00:00.000Z" });
  const archived = await request(base, path(productId), { method: "PATCH", token: adminToken, body: { available: true } });
  assert.equal(archived.response.status, 409);
  assert.deepEqual(archived.data, { error: "Archived products cannot be made available" });
  assert.equal((await auditRows(sharedDb, productId)).length, 2);

  // Injected audit failure after the UPDATE: 500 contract, rollback, no audit row, no leaked details.
  const failProductId = await seedProduct(sharedDb, `4H ${configName} failure product`, { quantity: 5, available: false, autoSoldOut: true });
  const failing = await makeServer(failingAuditHandle(sharedDb));
  t.after(async () => { await new Promise((resolve) => failing.server.close(resolve)); });
  const failed = await request(failing.base, path(failProductId), { method: "PATCH", token: adminToken, body: { available: true } });
  assert.equal(failed.response.status, 500);
  assert.deepEqual(failed.data, { error: "Unable to update availability" });
  const failProduct = await readProduct(sharedDb, failProductId);
  assert.equal(Boolean(failProduct.available), false, "the product availability was rolled back");
  assert.equal((await auditRows(sharedDb, failProductId)).length, 0, "no audit event was committed");
  const failText = JSON.stringify(failed.data);
  assert.equal(failText.includes("postgresql"), false);
  assert.equal(failText.includes("secret"), false);
  assert.equal(failText.includes("db.internal"), false);
  assert.equal(failText.includes("INSERT"), false);

  if (sharedDb.client === "postgres") {
    // Both the product row and the audit event are in PostgreSQL; authentication stayed in SQLite.
    assert.equal((await readProduct(sharedDb, productId)).id, productId);
    assert.equal((await get(db, "SELECT COUNT(*) AS n FROM products WHERE name=?", [`4H ${configName} product`])).n, 0);
  }
}

test("4H availability HTTP: Config A (sqlite auth + sqlite data)", async (t) => {
  const sharedDb = createSharedDatabase({ env: { ...process.env, DATABASE_CLIENT: "sqlite" }, sqliteDb: db });
  await runConfig("cfga", sharedDb, t);
  await sharedDb.close();
});

test("4H availability HTTP: Config B (sqlite auth + pg data)", { skip: !hasPg }, async (t) => {
  const pgDb = createSharedDatabase({ env: { ...process.env, DATABASE_CLIENT: "postgres", DATABASE_URL: process.env.POSTGRES_TEST_DATABASE_URL, DATABASE_SSL: "disable" } });
  assert.equal(pgDb.client, "postgres");
  await runConfig("cfgb", pgDb, t);
  await pgDb.close();
});
