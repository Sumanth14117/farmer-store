const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-m20-"));
process.env.NODE_ENV = "test";
process.env.DEPLOYMENT_ENV = "test";
process.env.M3_TEST_SECURITY_BYPASS = "true";
process.env.JWT_SECRET = "m20-analytics-test-secret-never-use-outside-tests-123456";
process.env.DB_FILE = path.join(tempRoot, "unused.sqlite");
process.env.ENV_FILE = path.join(tempRoot, "no-env-file");
const database = require("../db");
const { run, get } = require("../sqlite");
const { createApp } = require("../index");
const { csvCell, toCsv, dateRange } = require("../adminAnalyticsRoutes");
const { safeMetadata } = require("../adminAudit");

const NOW = new Date();
const dateAt = offset => { const date = new Date(Date.UTC(NOW.getUTCFullYear(), NOW.getUTCMonth(), NOW.getUTCDate() + offset)); return date.toISOString().slice(0, 10); };
let sequence = 0;

async function harness(t) {
  const dir = fs.mkdtempSync(path.join(tempRoot, "case-"));
  const db = database.createDatabase(path.join(dir, "isolated.sqlite"));
  await db.ready;
  const app = createApp({ database: db, secret: process.env.JWT_SECRET, now: () => NOW });
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const api = {
    db,
    async request(url, { token, method = "GET", body } = {}) {
      const response = await fetch(base + url, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { "Content-Type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
      const data = response.headers.get("content-type")?.includes("text/csv") ? await response.text() : await response.json().catch(() => ({}));
      return { response, data };
    },
    close: () => new Promise(resolve => server.close(resolve)),
  };
  t.after(async () => { await api.close(); await db.closeAsync().catch(() => {}); fs.rmSync(dir, { recursive: true, force: true }); });
  return api;
}

async function account(api, role = "customer") {
  sequence += 1;
  const email = `m20-${sequence}@example.test`;
  const signupResponse = await api.request("/auth/signup", { method: "POST", body: { name: `M20 Account ${sequence}`, email, password: "m20-test-password-123456" } });
  assert.equal(signupResponse.response.status, 201, JSON.stringify(signupResponse.data));
  const id = signupResponse.data.user.id;
  await run(api.db, "UPDATE users SET role=?,is_admin=?,email_verified=1 WHERE id=?", [role, role === "admin" ? 1 : 0, id]);
  const login = await api.request("/auth/login", { method: "POST", body: { email, password: "m20-test-password-123456" } });
  assert.equal(login.response.status, 200, JSON.stringify(login.data));
  return { id, token: login.data.accessToken };
}

test("M20 admin analytics enforce access, range boundaries, paid revenue, audit integrity and protected CSV exports", async t => {
  const api = await harness(t);
  const admin = await account(api, "admin");
  const customer = await account(api);
  const dateRangeUrl = `?from=${dateAt(-1)}&to=${dateAt(0)}`;
  assert.equal((await api.request(`/admin/analytics/summary${dateRangeUrl}`)).response.status, 401);
  assert.equal((await api.request(`/admin/analytics/audit${dateRangeUrl}`, { token: customer.token })).response.status, 403);
  assert.equal((await api.request(`/admin/analytics/reports/sales.csv${dateRangeUrl}`, { token: customer.token })).response.status, 403);

  const captured = await run(api.db, `INSERT INTO orders(user_id,items,total,status,address,payment_status,legacy,currency,created_at)
    VALUES(?, '[]',100,'confirmed','{}','paid',0,'INR','${dateAt(-1)} 00:00:00')`, [customer.id]);
  const ingestion = await run(api.db, `INSERT INTO payment_event_ingestions(provider,provider_event_id,event_type,amount_minor,currency,
    provider_payment_intent_id,provider_payment_reference,order_id,verified_at,received_at)
    VALUES('test','m20-refund-1','refund.succeeded',2000,'INR','intent-1','reference-1',?,'${dateAt(-1)}T00:00:00.000Z','${dateAt(-1)}T00:00:00.000Z')`, [captured.lastID]);
  await run(api.db, `INSERT INTO payment_refund_events(ingestion_id,order_id,provider,amount_minor,currency,
    provider_payment_intent_id,provider_payment_reference,verified_at,received_at)
    VALUES(?,?,'test',2000,'INR','intent-1','reference-1','${dateAt(-1)}T00:00:00.000Z','${dateAt(-1)}T00:00:00.000Z')`, [ingestion.lastID, captured.lastID]);
  await run(api.db, `INSERT INTO orders(user_id,items,total,status,address,payment_status,legacy,currency,created_at)
    VALUES(?, '[]',50,'cancelled','{}','paid',0,'INR','${dateAt(0)} 23:59:59')`, [customer.id]);
  await run(api.db, `INSERT INTO orders(user_id,items,total,status,address,payment_status,legacy,currency,created_at)
    VALUES(?, '[]',75,'pending_payment','{}','pending',0,'INR','${dateAt(0)} 23:59:59')`, [customer.id]);
  await run(api.db, `INSERT INTO orders(user_id,items,total,status,address,payment_status,legacy,currency,created_at)
    VALUES(?, '[]',25,'confirmed','{}','paid',0,'INR','${dateAt(1)} 00:00:00')`, [customer.id]);
  await run(api.db, `INSERT INTO orders(user_id,items,total,status,address,payment_status,legacy,currency,created_at)
    VALUES(?, '[]',10000,'confirmed','{}','paid',0,'USD','${dateAt(-1)} 12:00:00')`, [customer.id]);
  const farmer = await account(api, "farmer");
  const category = await get(api.db, "SELECT id FROM product_categories WHERE active=1 ORDER BY id LIMIT 1");
  const productIds = [];
  for (const name of ["Ragi Analytics Fixture", "Toor Analytics Fixture"]) {
    const inserted = await run(api.db, `INSERT INTO products(owner_user_id,name,normalized_name,description,price,price_minor,unit,normalized_unit,
      quantity,available,approval_status,category_id,updated_at) VALUES(?,?,?,'fixture',100,10000,'kg','kg',5,1,'approved',?,CURRENT_TIMESTAMP)`,
    [farmer.id, name, name.toLowerCase().replaceAll(" ", "-"), category.id]);
    productIds.push(inserted.lastID);
  }
  await run(api.db, "UPDATE orders SET items=? WHERE id=?", [JSON.stringify([{ productId: productIds[0], price: 100, qty: 1, lineSubtotalMinor: 10000, lineDiscountMinor: 0 }]), captured.lastID]);

  const summary = await api.request(`/admin/analytics/summary${dateRangeUrl}`, { token: admin.token });
  assert.equal(summary.response.status, 200, JSON.stringify(summary.data));
  assert.equal(summary.data.overview.totalOrders, 4);
  assert.equal(summary.data.overview.inr.eligibleOrders, 1);
  assert.equal(summary.data.overview.inr.netRealizedRevenue, 80);
  assert.equal(summary.data.overview.inr.refunds, 20);
  assert.equal(summary.data.overview.unsupportedCurrencyOrders, 1, "unsupported currency orders are excluded from INR values");
  assert.equal(summary.data.overview.pendingPaymentOrders, 1);
  assert.equal(summary.data.overview.pendingPaymentOrderValue, 75);
  assert.equal(summary.data.farmerPerformance.length, 1);
  assert.equal(summary.data.farmerPerformance[0].eligible_orders, 1, "farmer order totals are not multiplied by listing joins");
  assert.equal(summary.data.farmerPerformance[0].listings, 2);
  assert.equal(summary.data.categories[0].units, 1);
  assert.equal(summary.data.inventoryByCategory.reduce((sum, row) => sum + row.products, 0), 2);
  assert.ok(summary.data.unsoldProducts.some(row => row.id === productIds[1]));
  assert.equal(summary.data.trends.revenue[0].day, dateAt(-1));
  assert.equal(summary.data.trends.orders.length, 2);
  assert.equal((await api.request(`/admin/analytics/summary?from=${dateAt(0).replace(/-\d{2}$/, "-32")}&to=${dateAt(0)}`, { token: admin.token })).response.status, 400);
  assert.equal((await api.request(`/admin/analytics/audit?from=${dateAt(-366)}&to=${dateAt(0)}`, { token: admin.token })).response.status, 400);
  assert.equal((await api.request(`/admin/analytics/summary?from=${dateAt(-365)}&to=${dateAt(0)}`, { token: admin.token })).response.status, 200, "the 366-day boundary is accepted");
  assert.equal((await api.request(`/admin/analytics/summary${dateRangeUrl}&from=x`, { token: admin.token })).response.status, 400);
  const beforeInvalidAction = (await get(api.db, "SELECT COUNT(*) AS total FROM admin_activity_events")).total;
  assert.equal((await api.request(`/admin/users/${customer.id}/role`, { token: admin.token, method: "PATCH", body: { role: "root" } })).response.status, 400);
  assert.equal((await get(api.db, "SELECT COUNT(*) AS total FROM admin_activity_events")).total, beforeInvalidAction, "failed actions do not create success events");
  assert.equal((await api.request(`/admin/analytics/audit${dateRangeUrl}&action=x'%20OR%201=1`, { token: admin.token })).response.status, 400);

  const changed = await api.request(`/admin/users/${customer.id}/role`, { token: admin.token, method: "PATCH", body: { role: "farmer" } });
  assert.equal(changed.response.status, 200);
  const auditToday = (await get(api.db, "SELECT date('now') AS day")).day;
  const activity = await api.request(`/admin/analytics/audit?from=${auditToday}&to=${auditToday}`, { token: admin.token });
  assert.equal(activity.response.status, 200);
  assert.ok(activity.data.events.some(event => event.action === "user.role_changed" && event.entity_id === String(customer.id)));
  const saved = await get(api.db, "SELECT id FROM admin_activity_events WHERE action='user.role_changed' AND entity_id=?", [String(customer.id)]);
  await assert.rejects(run(api.db, "UPDATE admin_activity_events SET action='forged' WHERE id=?", [saved.id]), /immutable/);
  await assert.rejects(run(api.db, "DELETE FROM admin_activity_events WHERE id=?", [saved.id]), /immutable/);

  const csv = await api.request(`/admin/analytics/reports/sales.csv${dateRangeUrl}`, { token: admin.token });
  assert.equal(csv.response.status, 200);
  assert.match(csv.response.headers.get("content-type"), /text\/csv/);
  assert.ok(csv.data.includes(`"${dateAt(-1)}","INR","1","100","20","80"`));
  assert.doesNotMatch(csv.data, /USD/);
  const inventory = await api.request(`/admin/analytics/reports/inventory.csv${dateRangeUrl}`, { token: admin.token });
  assert.equal(inventory.response.status, 200);
  assert.equal((await api.request(`/admin/analytics/reports/not-a-report.csv${dateRangeUrl}`, { token: admin.token })).response.status, 404);

  const featured = await run(api.db, `INSERT INTO products(owner_user_id,name,normalized_name,description,price,price_minor,unit,normalized_unit,
    quantity,available,approval_status,category_id,updated_at) VALUES(NULL,'Featured audit fixture','featured-audit-fixture','fixture',1,100,'kg','kg',2,1,'approved',?,CURRENT_TIMESTAMP)`, [category.id]);
  const failAudit = await run(api.db, `CREATE TRIGGER fail_feature_audit BEFORE INSERT ON admin_activity_events
    WHEN NEW.action='product.featured' BEGIN SELECT RAISE(ABORT,'forced audit failure'); END`);
  const failedFeature = await api.request(`/admin/products/${featured.lastID}/featured`, { token: admin.token, method: "POST", body: {} });
  assert.equal(failedFeature.response.status, 500);
  assert.equal((await get(api.db, "SELECT COUNT(*) AS count FROM featured_products WHERE product_id=?", [featured.lastID])).count, 0, "feature mutation rolls back if audit write fails");
  await run(api.db, "DROP TRIGGER fail_feature_audit");
  const featuredResponse = await api.request(`/admin/products/${featured.lastID}/featured`, { token: admin.token, method: "POST", body: {} });
  assert.equal(featuredResponse.response.status, 201);
  const featureEvent = await get(api.db, "SELECT actor_user_id,entity_id FROM admin_activity_events WHERE action='product.featured' AND entity_id=?", [String(featured.lastID)]);
  assert.equal(String(featureEvent.actor_user_id), String(admin.id));
  assert.equal(featureEvent.entity_id, String(featured.lastID));
  assert.equal((await api.request(`/admin/products/${featured.lastID}/featured`, { token: admin.token, method: "DELETE" })).response.status, 200);
  assert.equal((await get(api.db, "SELECT COUNT(*) AS count FROM admin_activity_events WHERE action='product.unfeatured' AND entity_id=?", [String(featured.lastID)])).count, 1);

  const image = await run(api.db, "INSERT INTO product_images(product_id,storage_key,original_name,mime_type,file_size) VALUES(?,?,?,?,?)", [featured.lastID, "m20-test/rights.jpg", "rights.jpg", "image/jpeg", 512]);
  const triggerBefore = await get(api.db, "SELECT COUNT(*) AS count FROM sqlite_master WHERE type='trigger' AND name='admin_activity_from_image_rights'");
  assert.equal(triggerBefore.count, 1);
  await run(api.db, "DROP TRIGGER admin_activity_from_image_rights");
  await database.installAdminActivityTriggers(api.db);
  assert.equal((await get(api.db, "SELECT COUNT(*) AS count FROM sqlite_master WHERE type='trigger' AND name='admin_activity_from_image_rights'")).count, 1);
  const rightsBody = { status: "admin_verified", source_url: "https://example.test/source", license_name: "CC BY 4.0", license_url: "https://creativecommons.org/licenses/by/4.0/", attribution_text: "Photographer", attribution_url: "https://example.test/creator" };
  assert.equal((await api.request(`/admin/image-sources/uploads/${image.lastID}/rights`, { token: admin.token, method: "PATCH", body: { ...rightsBody, status: "invalid" } })).response.status, 400);
  const rightsDecision = await api.request(`/admin/image-sources/uploads/${image.lastID}/rights`, { token: admin.token, method: "PATCH", body: rightsBody });
  assert.equal(rightsDecision.response.status, 200, JSON.stringify(rightsDecision.data));
  const rightsEvent = await get(api.db, "SELECT actor_user_id,action,entity_id,metadata_json FROM admin_activity_events WHERE action='image.rights_decision' AND entity_id=?", [String(image.lastID)]);
  assert.equal(String(rightsEvent.actor_user_id), String(admin.id));
  assert.deepEqual(JSON.parse(rightsEvent.metadata_json), { from_status: "legacy_unverified", to_status: "admin_verified" });
  assert.equal((await get(api.db, "SELECT COUNT(*) AS count FROM admin_activity_events WHERE action='image.rights_decision' AND entity_id=?", [String(image.lastID)])).count, 1);
  const connectionSetting = await get(api.db, "PRAGMA recursive_triggers");
  assert.equal(Number(connectionSetting.recursive_triggers), 1);
  const originalEvent = await get(api.db, "SELECT event_id FROM admin_activity_events WHERE action='image.rights_decision' AND entity_id=?", [String(image.lastID)]);
  await assert.rejects(run(api.db, `INSERT OR REPLACE INTO admin_activity_events(event_id,actor_user_id,actor_role,action,entity_type,entity_id)
    VALUES(?,?,'admin','forged.event','test','target')`, [originalEvent.event_id, admin.id]), /immutable/);
});

test("M20 date validation and CSV quoting neutralize spreadsheet formulas and preserve Unicode", () => {
  assert.equal(dateRange({ from: dateAt(0), to: dateAt(0) }, NOW).start, `${dateAt(0)} 00:00:00`);
  assert.equal(dateRange({ from: dateAt(-365), to: dateAt(0) }, NOW).to, dateAt(0));
  assert.equal(dateRange({ from: dateAt(-366), to: dateAt(0) }, NOW), null);
  assert.equal(csvCell("=SUM(A1:A2)"), "\"'=SUM(A1:A2)\"");
  const csv = toCsv([{ value: "hello, \"world\"\nमिलेट" }], ["value"]);
  assert.match(csv, /"hello, ""world""\nमिलेट"/);
  assert.equal(csvCell("-2"), "\"'-2\"");
  assert.deepEqual(safeMetadata({ action: "review", email: "private@example.test", password: "secret", token: "secret", status: "approved", count: 2 }), { action: "review", status: "approved", count: 2 });
});

test("M20 audit triggers are reinstalled after removal without backfill or duplicate source events", async t => {
  const api = await harness(t);
  const admin = await account(api, "admin");
  const customer = await account(api);
  await run(api.db, "DROP TRIGGER admin_activity_from_user_audit");
  await database.installAdminActivityTriggers(api.db);
  await run(api.db, "INSERT INTO admin_audit_logs(admin_user_id,target_user_id,action,old_value,new_value) VALUES(?,?,'role_change','customer','farmer')", [admin.id, customer.id]);
  assert.equal((await get(api.db, "SELECT COUNT(*) AS count FROM admin_activity_events WHERE action='user.role_changed' AND entity_id=?", [String(customer.id)])).count, 1);
  await database.installAdminActivityTriggers(api.db);
  await run(api.db, "INSERT INTO admin_audit_logs(admin_user_id,target_user_id,action,old_value,new_value) VALUES(?,?,'status_change','active','suspended')", [admin.id, customer.id]);
  assert.equal((await get(api.db, "SELECT COUNT(*) AS count FROM admin_activity_events WHERE entity_id=?", [String(customer.id)])).count, 2);
});

test.after(async () => { await database.closeAsync().catch(() => {}); fs.rmSync(tempRoot, { recursive: true, force: true }); });
