"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "4k-sqlite-repository-test-secret-never-use-in-production-123";
process.env.ENV_FILE = path.join(os.tmpdir(), "farmer-store-4k-absent.env");

const { createDatabase } = require("../db");
const { createSharedDatabase } = require("../sharedDatabase");
const { all, get, run } = require("../sqlite");
const {
  canonicalJson, canonicalizeStoredJson, productContentVersion, legacyProductContentVersion, contentVersionMatches,
} = require("../productContentVersion");
const {
  listCategories, createCategory, updateCategory, deleteCategory, effectiveAttributeSchema,
} = require("../repositories/adminCategoryRepository");
const {
  listModerationProducts, moderateProduct, getAdminProductDetail,
} = require("../repositories/adminProductRepository");
const { listAdminOrders, getAdminOrderDetailData } = require("../repositories/adminOrderOversightRepository");

let seq = 0;
async function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-4k-repo-"));
  const raw = createDatabase(path.join(dir, "repo.sqlite"));
  await raw.ready;
  const shared = createSharedDatabase({ env: { ...process.env, DATABASE_CLIENT: "sqlite" }, sqliteDb: raw });
  t.after(async () => { await shared.close(); await raw.closeAsync(); fs.rmSync(dir, { recursive: true, force: true }); });
  const admin = await run(raw, "INSERT INTO users(name,email,password,password_hash,role,status,email_verified,is_admin) VALUES('4K Admin','4k-admin@example.test','x','x','admin','active',1,1)");
  const admin2 = await run(raw, "INSERT INTO users(name,email,password,password_hash,role,status,email_verified,is_admin) VALUES('4K Admin2','4k-admin2@example.test','x','x','admin','active',1,1)");
  const farmer = await run(raw, "INSERT INTO users(name,email,password,password_hash,role,status,email_verified) VALUES('4K Farmer','4k-farmer@example.test','x','x','farmer','active',1)");
  await run(raw, "INSERT INTO farmer_applications(user_id,status,farm_name,full_name) VALUES(?,'approved','4K Farm','4K Farmer')", [farmer.lastID]);
  const customer = await run(raw, "INSERT INTO users(name,email,password,password_hash,role,status,email_verified) VALUES('4K Customer','4k-customer@example.test','x','x','customer','active',1)");
  return { raw, shared, adminId: admin.lastID, admin2Id: admin2.lastID, farmerId: farmer.lastID, customerId: customer.lastID };
}
async function addProduct(raw, { ownerUserId = null, name, categoryId = null, approvalStatus = "approved", quantity = 5, attributes = {}, updatedAt = null } = {}) {
  seq += 1;
  const result = await run(raw, `INSERT INTO products(owner_user_id,name,normalized_name,description,price,price_minor,unit,normalized_unit,
    quantity,available,approval_status,category_id,updated_at,created_at,attributes_json)
    VALUES(?,?,?,'desc',10,1000,'kg','kg',?,1,?,?,COALESCE(?,CURRENT_TIMESTAMP),COALESCE(?,CURRENT_TIMESTAMP),?)`,
  [ownerUserId, name, `4k-p-${seq}`, quantity, approvalStatus, categoryId, updatedAt, updatedAt, typeof attributes === "string" ? attributes : JSON.stringify(attributes)]);
  return result.lastID;
}
function observing(base, onStatement) {
  return Object.freeze({
    ...base,
    transaction(callback) {
      return base.transaction(async (tx) => callback({
        client: tx.client,
        query: (text, params) => tx.query(text, params),
        queryOne: (text, params) => tx.queryOne(text, params),
        run: (text, params) => onStatement(tx, text, params),
      }));
    },
  });
}
async function auditRows(raw, entityId, action) {
  return (await all(raw, "SELECT * FROM admin_activity_events WHERE action=? AND entity_id=? ORDER BY id", [action, String(entityId)]))
    .map((row) => ({ ...row, metadata: JSON.parse(row.metadata_json) }));
}

test("4K sqlite category repository: CRUD, validation outcomes, audit and effective schema", async (t) => {
  const { raw, shared, adminId } = await setup(t);
  const schema = [{ key: "grade", label: "Grade", type: "select", required: true, options: ["A", "B"] }];
  const created = await createCategory(shared, {
    name: "Fresh Produce", description: "Fresh items", slug: "fresh-produce", parentId: null,
    displayOrder: 2, schemaValue: schema, actorUserId: adminId,
  });
  assert.equal(created.outcome, "created");
  const parentId = created.category.id;
  assert.equal(created.category.name, "Fresh Produce");
  assert.equal(created.category.active, 1);
  assert.equal(created.category.attribute_schema_json, canonicalJson(schema));
  let categoryEvents = await all(raw, "SELECT * FROM category_admin_events WHERE category_id=? ORDER BY id", [parentId]);
  assert.equal(categoryEvents.length, 1);
  assert.equal(categoryEvents[0].action, "created");
  assert.equal(categoryEvents[0].admin_id, adminId);
  const event = JSON.parse(categoryEvents[0].after_json);
  assert.equal(event.name, "Fresh Produce");
  let audit = await auditRows(raw, parentId, "category.created");
  assert.equal(audit.length, 1);
  assert.equal(audit[0].entity_type, "category");
  assert.deepEqual(audit[0].metadata, { event_id: categoryEvents[0].id });

  await assert.rejects(createCategory(shared, {
    name: "fresh produce", description: "", slug: "fresh-produce-2", parentId: null,
    displayOrder: 0, schemaValue: [], actorUserId: adminId,
  }), (error) => error.code === "SQLITE_CONSTRAINT" && /UNIQUE/.test(error.message));
  assert.equal(Number((await get(raw, "SELECT COUNT(*) AS n FROM product_categories WHERE normalized_name='fresh produce'")).n), 1);

  const child = await createCategory(shared, {
    name: "Leafy", description: "", slug: "leafy", parentId, displayOrder: 0,
    schemaValue: [{ key: "organic", label: "Organic", type: "boolean", required: false }], actorUserId: adminId,
  });
  assert.equal(child.outcome, "created");
  const childId = child.category.id;
  assert.deepEqual((await effectiveAttributeSchema(shared, childId)).map((field) => field.key), ["grade", "organic"]);
  const listed = await listCategories(shared, true);
  const listedParent = listed.find((category) => Number(category.id) === Number(parentId));
  assert.equal(listedParent.active, true);
  assert.equal(listedParent.child_count, 1);
  assert.equal(listedParent.attribute_schema[0].key, "grade");
  assert.equal(listedParent.depth, 0);
  assert.equal(listed.find((category) => Number(category.id) === Number(childId)).depth, 1);
  assert.equal(typeof listedParent.created_at, "string");

  assert.equal((await createCategory(shared, { name: "Orphan", description: "", slug: "orphan", parentId: 999999, displayOrder: 0, schemaValue: [], actorUserId: adminId })).outcome, "invalid_parent");
  const inactive = await createCategory(shared, { name: "Dormant", description: "", slug: "dormant", parentId: null, displayOrder: 3, schemaValue: [], actorUserId: adminId });
  await updateCategory(shared, { categoryId: inactive.category.id, fields: { active: false }, actorUserId: adminId });
  assert.equal((await createCategory(shared, { name: "Under Dormant", description: "", slug: "under-dormant", parentId: inactive.category.id, displayOrder: 0, schemaValue: [], actorUserId: adminId })).outcome, "invalid_parent");

  const renamed = await updateCategory(shared, { categoryId: childId, fields: { name: "Leafy Greens" }, actorUserId: adminId });
  assert.equal(renamed.outcome, "updated");
  assert.equal(renamed.category.name, "Leafy Greens");
  assert.equal((await updateCategory(shared, { categoryId: 999999, fields: { name: "Missing" }, actorUserId: adminId })).outcome, "missing");
  assert.equal((await updateCategory(shared, { categoryId: parentId, fields: { parentId }, actorUserId: adminId })).outcome, "cycle");
  assert.equal((await updateCategory(shared, { categoryId: parentId, fields: { parentId: childId }, actorUserId: adminId })).outcome, "cycle");
  assert.equal((await updateCategory(shared, { categoryId: parentId, fields: { parentId: 999999 }, actorUserId: adminId })).outcome, "invalid_parent");
  assert.equal((await updateCategory(shared, { categoryId: parentId, fields: { active: false }, actorUserId: adminId })).outcome, "active_children");

  // Attribute schema changes reject incompatible existing listings.
  const productId = await addProduct(raw, { ownerUserId: 1, name: "Grade A Apples", categoryId: childId, attributes: { grade: "A", organic: true } });
  await assert.rejects(updateCategory(shared, {
    categoryId: parentId, fields: { schemaValue: [{ key: "grade", label: "Grade", type: "number", required: true }] }, actorUserId: adminId,
  }), (error) => error.code === "CATEGORY_SCHEMA_INCOMPATIBLE");
  await run(raw, "UPDATE products SET archived_at=CURRENT_TIMESTAMP WHERE id=?", [productId]);
  const schemaChanged = await updateCategory(shared, {
    categoryId: parentId, fields: { schemaValue: [{ key: "grade", label: "Grade", type: "number", required: true }] }, actorUserId: adminId,
  });
  assert.equal(schemaChanged.outcome, "updated");

  const inUse = await deleteCategory(shared, { categoryId: parentId, actorUserId: adminId });
  assert.deepEqual(inUse, { outcome: "in_use", productCount: 0, childCount: 1 });
  const leaf = await deleteCategory(shared, { categoryId: childId, actorUserId: adminId });
  assert.deepEqual(leaf, { outcome: "in_use", productCount: 1, childCount: 0 });
  await run(raw, "DELETE FROM products WHERE id=?", [productId]);
  assert.equal((await deleteCategory(shared, { categoryId: parentId, actorUserId: adminId })).outcome, "in_use");
  assert.equal((await deleteCategory(shared, { categoryId: childId, actorUserId: adminId })).outcome, "deleted");
  assert.equal((await deleteCategory(shared, { categoryId: childId, actorUserId: adminId })).outcome, "missing");
  assert.equal(await get(raw, "SELECT id FROM product_categories WHERE id=?", [childId]), undefined);
  categoryEvents = await all(raw, "SELECT * FROM category_admin_events WHERE category_id=? ORDER BY id", [childId]);
  assert.deepEqual(categoryEvents.map((row) => row.action), ["created", "updated", "deleted"]);
  assert.equal(JSON.parse(categoryEvents[2].before_json).name, "Leafy Greens");
  assert.equal(categoryEvents[2].after_json, null);
  audit = await auditRows(raw, childId, "category.deleted");
  assert.equal(audit.length, 1);
  assert.equal(audit[0].metadata.event_id, categoryEvents[2].id);
});

test("4K sqlite category repository: audit failures roll back create, update and delete", async (t) => {
  const { raw, shared, adminId } = await setup(t);
  const existing = await createCategory(shared, { name: "Rollback Root", description: "", slug: "rollback-root", parentId: null, displayOrder: 0, schemaValue: [], actorUserId: adminId });
  const id = existing.category.id;
  const auditCount = async (action) => Number((await get(raw, "SELECT COUNT(*) AS n FROM admin_activity_events WHERE action=?", [action])).n);
  const eventCount = async (categoryId) => Number((await get(raw, "SELECT COUNT(*) AS n FROM category_admin_events WHERE category_id=?", [categoryId])).n);

  let sawInsert = null;
  const createFail = observing(shared, async (tx, text, params) => {
    if (/INSERT\s+INTO\s+category_admin_events/i.test(text)) {
      sawInsert = await tx.queryOne("SELECT id,name FROM product_categories WHERE normalized_name='rollback child'");
      throw new Error("forced category create audit failure");
    }
    return tx.run(text, params);
  });
  await assert.rejects(createCategory(createFail, { name: "Rollback Child", description: "", slug: "rollback-child", parentId: id, displayOrder: 0, schemaValue: [], actorUserId: adminId }), /forced category create audit failure/);
  assert.ok(sawInsert && sawInsert.name === "Rollback Child");
  assert.equal(await get(raw, "SELECT id FROM product_categories WHERE normalized_name='rollback child'"), undefined);
  assert.equal(await eventCount(id), 1);
  assert.equal(await auditCount("category.created"), 1);

  let sawUpdate = null;
  const updateFail = observing(shared, async (tx, text, params) => {
    if (/INSERT\s+INTO\s+category_admin_events/i.test(text)) {
      sawUpdate = await tx.queryOne("SELECT name FROM product_categories WHERE id=?", [id]);
      throw new Error("forced category update audit failure");
    }
    return tx.run(text, params);
  });
  await assert.rejects(updateCategory(updateFail, { categoryId: id, fields: { name: "Changed Name" }, actorUserId: adminId }), /forced category update audit failure/);
  assert.equal(sawUpdate.name, "Changed Name");
  assert.equal((await get(raw, "SELECT name FROM product_categories WHERE id=?", [id])).name, "Rollback Root");
  assert.equal(await eventCount(id), 1);
  assert.equal(await auditCount("category.updated"), 0);

  let sawDelete = null;
  const deleteFail = observing(shared, async (tx, text, params) => {
    if (/DELETE\s+FROM\s+product_categories/i.test(text)) {
      sawDelete = {
        category: await tx.queryOne("SELECT id FROM product_categories WHERE id=?", [id]),
        event: await tx.queryOne("SELECT action FROM category_admin_events WHERE category_id=? AND action='deleted'", [id]),
      };
      throw new Error("forced category delete failure");
    }
    return tx.run(text, params);
  });
  await assert.rejects(deleteCategory(deleteFail, { categoryId: id, actorUserId: adminId }), /forced category delete failure/);
  assert.deepEqual(sawDelete, { category: { id }, event: { action: "deleted" } });
  assert.ok(await get(raw, "SELECT id FROM product_categories WHERE id=?", [id]));
  assert.equal(await eventCount(id), 1);
  assert.equal(await auditCount("category.deleted"), 0);

  const updated = await updateCategory(shared, { categoryId: id, fields: { name: "Rollback Root Renamed" }, actorUserId: adminId });
  assert.equal(updated.outcome, "updated");
  assert.equal(updated.category.name, "Rollback Root Renamed");
  assert.equal(await eventCount(id), 2);
  assert.equal(await auditCount("category.updated"), 1);
});

test("4K sqlite category repository: concurrent duplicate name and parent cycle updates", async (t) => {
  const { raw, shared, adminId, admin2Id } = await setup(t);
  const attempts = await Promise.allSettled([
    createCategory(shared, { name: "Concurrent Farm", description: "", slug: "concurrent-a", parentId: null, displayOrder: 0, schemaValue: [], actorUserId: adminId }),
    createCategory(shared, { name: " concurrent   farm ", description: "", slug: "concurrent-b", parentId: null, displayOrder: 0, schemaValue: [], actorUserId: admin2Id }),
  ]);
  const fulfilled = attempts.filter((entry) => entry.status === "fulfilled");
  const rejected = attempts.filter((entry) => entry.status === "rejected");
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].reason.code, "SQLITE_CONSTRAINT");
  const catId = fulfilled[0].value.category.id;
  assert.equal(Number((await get(raw, "SELECT COUNT(*) AS n FROM product_categories WHERE normalized_name='concurrent farm'")).n), 1);
  assert.equal(Number((await get(raw, "SELECT COUNT(*) AS n FROM category_admin_events WHERE category_id=? AND action='created'", [catId])).n), 1);

  const a = (await createCategory(shared, { name: "Cycle Root A", description: "", slug: "cycle-root-a", parentId: null, displayOrder: 0, schemaValue: [], actorUserId: adminId })).category.id;
  const b = (await createCategory(shared, { name: "Cycle Root B", description: "", slug: "cycle-root-b", parentId: null, displayOrder: 0, schemaValue: [], actorUserId: adminId })).category.id;
  const results = await Promise.all([
    updateCategory(shared, { categoryId: a, fields: { parentId: b }, actorUserId: adminId }),
    updateCategory(shared, { categoryId: b, fields: { parentId: a }, actorUserId: admin2Id }),
  ]);
  assert.deepEqual(results.map((result) => result.outcome).sort(), ["cycle", "updated"]);
  const rows = await all(raw, "SELECT parent_id FROM product_categories WHERE id IN (?,?)", [a, b]);
  assert.equal(rows.filter((row) => row.parent_id !== null).length, 1);
  const updatedCount = Number((await get(raw, "SELECT COUNT(*) AS n FROM category_admin_events WHERE action='updated' AND category_id IN (?,?)", [a, b])).n);
  assert.equal(updatedCount, 1);
});

test("4K product content version: canonical JSON, SQLite key ordering, invalid JSON and legacy compatibility", async (t) => {
  const { raw, shared, adminId, farmerId } = await setup(t);
  assert.equal(canonicalJson({ b: 1, a: { d: [3, { z: null, y: true }], c: "é\n\"" } }), '{"a":{"c":"é\\n\\"","d":[3,{"y":true,"z":null}]},"b":1}');
  assert.equal(canonicalJson({ a: [2, 1] }), canonicalJson({ a: [2, 1] }));
  assert.notEqual(canonicalJson({ a: [1, 2] }), canonicalJson({ a: [2, 1] }));
  assert.equal(canonicalizeStoredJson("{\"b\":2,\"a\":1}"), '{"a":1,"b":2}');
  assert.equal(canonicalizeStoredJson("{broken"), "{broken");

  const attributesA = JSON.stringify({ z: "é", nested: { b: [1, { y: null, x: "" }], a: false }, a: 1.5 });
  const attributesB = JSON.stringify({ a: 1.5, nested: { a: false, b: [1, { x: "", y: null }] }, z: "é" });
  const productA = await addProduct(raw, { ownerUserId: farmerId, name: "Hash Product A", attributes: attributesA, approvalStatus: "pending" });
  const detailA = await getAdminProductDetail(shared, productA);
  const versionA = productContentVersion(detailA.row, []);
  const versionB = productContentVersion({ ...detailA.row, attributes_json: attributesB }, []);
  assert.match(versionA, /^[0-9a-f]{64}$/);
  assert.equal(versionA, versionB, "logically equal attributes hash the same despite key order");
  assert.notEqual(productContentVersion({ ...detailA.row, name: "Changed" }, []), versionA);
  assert.notEqual(productContentVersion({ ...detailA.row, attributes_json: '{"a":2}' }, []), versionA);
  assert.notEqual(productContentVersion({ ...detailA.row, attributes_json: "{broken" }, []), productContentVersion({ ...detailA.row, attributes_json: "{}" }, []));

  const canonicalVersion = productContentVersion(detailA.row, []);
  const legacyVersion = legacyProductContentVersion(detailA.row, []);
  assert.equal(contentVersionMatches(detailA.row, [], canonicalVersion), true);
  assert.equal(contentVersionMatches(detailA.row, [], legacyVersion), true);
  assert.equal(contentVersionMatches(detailA.row, [], "0".repeat(64)), false);

  const approved = await moderateProduct(shared, { productId: productA, nextStatus: "approved", expectedVersion: legacyVersion, actorUserId: adminId });
  assert.equal(approved.outcome, "moderated", "legacy submission hash is still accepted");
  const stale = await moderateProduct(shared, { productId: productA, nextStatus: "rejected", reason: "Stale check works.", expectedVersion: legacyVersion, actorUserId: adminId });
  assert.equal(stale.outcome, "stale");
  const detailAfter = await getAdminProductDetail(shared, productA);
  assert.notEqual(productContentVersion(detailAfter.row, []), versionA);
  const rejected = await moderateProduct(shared, { productId: productA, nextStatus: "rejected", reason: "New canonical hash works.", expectedVersion: productContentVersion(detailAfter.row, []), actorUserId: adminId });
  assert.equal(rejected.outcome, "moderated");
});

test("4K sqlite moderation ordering: identical timestamps have stable pagination and pending-first order", async (t) => {
  const { raw, shared, adminId, farmerId } = await setup(t);
  const stamp = "2026-12-20 12:00:00";
  const ids = [];
  for (const suffix of ["One", "Two", "Three"]) {
    ids.push(await addProduct(raw, { ownerUserId: farmerId, name: `4k-tie-${suffix}`, approvalStatus: "pending", updatedAt: stamp }));
  }
  const approved = await addProduct(raw, { ownerUserId: farmerId, name: "4k-tie-Approved", approvalStatus: "approved", updatedAt: "2026-12-21 12:00:00" });
  const pages = [];
  for (let offset = 0; offset < 4; offset += 1) {
    const page = await listModerationProducts(shared, { q: "4k-tie", limit: 1, offset });
    pages.push(page.rows[0]?.id);
  }
  assert.deepEqual(pages, [ids[2], ids[1], ids[0], approved]);
  for (let repeat = 0; repeat < 3; repeat += 1) {
    const page = await listModerationProducts(shared, { q: "4k-tie", limit: 2, offset: 0 });
    assert.deepEqual(page.rows.map((row) => row.id), [ids[2], ids[1]]);
    const page2 = await listModerationProducts(shared, { q: "4k-tie", limit: 2, offset: 2 });
    assert.deepEqual(page2.rows.map((row) => row.id), [ids[0], approved]);
  }
  const pendingOnly = await listModerationProducts(shared, { status: "pending", q: "4k-tie", limit: 10, offset: 0 });
  assert.deepEqual(pendingOnly.rows.map((row) => row.id), [ids[2], ids[1], ids[0]]);
});

test("4K sqlite order oversight repository: lists, filters, detail relationships and normalization", async (t) => {
  const { raw, shared, customerId, farmerId } = await setup(t);
  const baseId = 700000 + (process.pid % 1000) * 10;
  const order1 = baseId + 1;
  const order2 = baseId + 2;
  const req = (text, params) => run(raw, text, params);
  const items = [{ productId: 11, name: "Tomatoes", quantity: 2, unitPrice: 30 }];
  const address = JSON.stringify({ pincode: "560001", line1: "Hidden street" });
  await req(`INSERT INTO orders(id,user_id,items,total,status,payment_status,currency,created_at,paid_at,address)
    VALUES(?,?,?,?,?,?,?,?,?,?)`, [order1, customerId, JSON.stringify(items), 120.5, "confirmed", "paid", "INR", "2026-12-19 10:00:00", "2026-12-19 10:01:00", address]);
  await req(`INSERT INTO orders(id,user_id,items,total,status,payment_status,currency,created_at,paid_at,address)
    VALUES(?,?,?,?,?,?,?,?,?,?)`, [order2, customerId, "[]", 50, "cancelled", "refunded", "INR", "2026-12-20 10:00:00", null, JSON.stringify({ pincode: "560002" })]);
  const fulfillment1 = (await req(`INSERT INTO order_fulfillments(order_id,farmer_user_id,status,items_snapshot_json,accepted_at,created_at,updated_at,ownership_status,responsible_farmer_user_id)
    VALUES(?,?,?,?,?,?,?,?,?)`, [order1, farmerId, "dispatched", JSON.stringify([{ productId: 11, quantity: 2 }]), "2026-12-19 11:00:00", "2026-12-19 10:05:00", "2026-12-19 11:00:00", "verified", farmerId])).lastID;
  await req(`INSERT INTO order_status_events(event_key,order_id,fulfillment_id,actor_role,event_type,from_status,to_status,details_json,created_at)
    VALUES(?,?,?,?,?,?,?,?,?)`, ["4k-ev-1", order1, fulfillment1, "farmer", "dispatched", "packed", "dispatched", JSON.stringify({ note: "On the way", secret: "drop-me" }), "2026-12-19 11:00:00"]);
  await req(`INSERT INTO order_status_events(event_key,order_id,fulfillment_id,actor_role,event_type,from_status,to_status,details_json,created_at)
    VALUES(?,?,?,?,?,?,?,?,?)`, ["4k-ev-2", order1, null, "system", "confirmed", null, "confirmed", JSON.stringify({ note: "Order confirmed" }), "2026-12-19 10:02:00"]);
  await req(`INSERT INTO order_cancellation_requests(order_id,fulfillment_id,customer_user_id,reason,status,created_at)
    VALUES(?,?,?,?,?,?)`, [order1, fulfillment1, customerId, "Changed mind", "pending", "2026-12-19 12:00:00"]);
  await req(`INSERT INTO order_refund_requests(order_id,fulfillment_id,requested_by_user_id,source,amount_minor,currency,reason,status,created_at)
    VALUES(?,?,?,?,?,?,?,?,?)`, [order1, fulfillment1, customerId, "customer", 12050, "INR", "Not delivered", "requested", "2026-12-19 12:05:00"]);
  await req(`INSERT INTO notification_delivery_jobs(user_id,order_id,event_key,event_type,audience,title,body,status,attempts,max_attempts,next_attempt_at,delivered_at,expires_at,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [customerId, order1, "4k-job-1", "order_confirmed", "customer", "Confirmed", "Your order is confirmed", "failed", 2, 4, "2026-12-19 13:00:00", null, "2026-12-20 13:00:00", "2026-12-19 10:02:00", "2026-12-19 13:00:00"]);

  const empty = await listAdminOrders(shared, { status: "all", paymentStatus: "all", from: "", to: "", q: "no-such-order-xyz", like: "%no-such-order-xyz%", limit: 25, offset: 0 });
  assert.deepEqual(empty, { rows: [], total: 0 });
  const allOrders = await listAdminOrders(shared, { status: "all", paymentStatus: "all", from: "", to: "", q: `4k-customer@example.test`, like: "%4k-customer@example.test%", limit: 25, offset: 0 });
  assert.deepEqual(allOrders.rows.map((row) => row.id), [order2, order1]);
  assert.equal(allOrders.total, 2);
  assert.equal(typeof allOrders.rows[0].total, "number");
  assert.equal(typeof allOrders.rows[0].fulfillment_count, "number");
  assert.equal(allOrders.rows[0].created_at, "2026-12-20 10:00:00");
  assert.equal(allOrders.rows[1].paid_at, "2026-12-19 10:01:00");
  const filtered = await listAdminOrders(shared, { status: "confirmed", paymentStatus: "paid", from: "2026-12-19", to: "2026-12-19", q: String(order1), like: `%${order1}%`, limit: 10, offset: 0 });
  assert.deepEqual(filtered.rows.map((row) => row.id), [order1]);
  assert.equal(filtered.total, 1);
  const paged = await listAdminOrders(shared, { status: "all", paymentStatus: "all", from: "", to: "", q: "", like: "%%", limit: 1, offset: 1 });
  assert.equal(paged.rows.length, 1);
  assert.ok(paged.total >= 2);

  assert.equal(await getAdminOrderDetailData(shared, order1 + 900000), null);
  const detail = await getAdminOrderDetailData(shared, order1);
  assert.equal(detail.order.id, order1);
  assert.equal(typeof detail.order.items, "string");
  assert.equal(typeof detail.order.address, "string");
  assert.equal(detail.events.length, 2);
  assert.deepEqual(detail.events.map((row) => row.event_type), ["confirmed", "dispatched"]);
  assert.equal(typeof detail.events[1].details_json, "string");
  assert.equal(detail.fulfillments.length, 1);
  assert.equal(detail.fulfillments[0].farm_name, "4K Farm");
  assert.equal(typeof detail.fulfillments[0].items_snapshot_json, "string");
  assert.equal(detail.fulfillments[0].open_delivery_exception_count, 0);
  assert.equal(detail.cancellations.length, 1);
  assert.equal(detail.refunds.length, 1);
  assert.equal(detail.refunds[0].amount_minor, 12050);
  assert.equal(detail.refunds[0].created_at, "2026-12-19 12:05:00");
  assert.equal(detail.jobs.length, 1);
  assert.equal(detail.jobs[0].status, "failed");
  assert.equal(detail.jobs[0].created_at, "2026-12-19 10:02:00");
  const minimal = await getAdminOrderDetailData(shared, order2);
  assert.deepEqual(detail.events.length + minimal.events.length, 2);
  assert.equal(minimal.fulfillments.length, 0);
  assert.equal(minimal.cancellations.length, 0);
  assert.equal(minimal.jobs.length, 0);
});
