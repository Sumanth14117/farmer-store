"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const path = require("node:path");
const os = require("node:os");
const { Pool } = require("pg");

process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "4k-pg-repository-test-secret-never-use-in-production-123";
process.env.ENV_FILE = path.join(os.tmpdir(), "farmer-store-4k-pg-absent.env");

const hasDb = Boolean(process.env.POSTGRES_TEST_DATABASE_URL || process.env.POSTGRES_INTEGRATION_TESTS);
const { createSharedDatabase } = require("../sharedDatabase");
const {
  canonicalJson, productContentVersion, legacyProductContentVersion, contentVersionMatches,
} = require("../productContentVersion");
const {
  listCategories, createCategory, updateCategory, deleteCategory, effectiveAttributeSchema,
} = require("../repositories/adminCategoryRepository");
const {
  listModerationProducts, moderateProduct, getAdminProductDetail,
} = require("../repositories/adminProductRepository");
const { listAdminOrders, getAdminOrderDetailData } = require("../repositories/adminOrderOversightRepository");

const SKIP = { skip: !hasDb };
const TOKEN = `K${process.pid}${Date.now().toString(36)}${crypto.randomBytes(3).toString("hex")}`.toUpperCase().replace(/[^A-Z0-9]/g, "");
const SQL_TEXT_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
const ADMIN = 971001;
const ADMIN2 = 971002;
const FARMER = 971003;
const CUSTOMER = 971004;

let releaseCount = 0;
function wrapClient(client) {
  if (!client) return client;
  const current = client.release;
  if (typeof current !== "function" || current.__releaseSpy) return client;
  const original = current.bind(client);
  const wrapped = (...args) => { releaseCount += 1; return original(...args); };
  wrapped.__releaseSpy = true;
  client.release = wrapped;
  return client;
}
function SpyPool(config) {
  const pool = new Pool(config);
  const originalConnect = pool.connect.bind(pool);
  pool.connect = function (...args) {
    if (typeof args[args.length - 1] === "function") {
      const cb = args[args.length - 1];
      return originalConnect(...args.slice(0, -1), (error, client) => {
        if (error || !client) return cb(error, client);
        return cb(null, wrapClient(client));
      });
    }
    const result = originalConnect(...args);
    if (result && typeof result.then === "function") return result.then((client) => wrapClient(client));
    return result;
  };
  return pool;
}
function openDb() {
  return createSharedDatabase({ env: process.env, postgresOptions: { Pool: SpyPool } });
}
function observing(base, onStatement) {
  return Object.freeze({
    ...base,
    transaction(callback) {
      return base.transaction((tx) => callback({
        client: tx.client,
        query: (text, params) => tx.query(text, params),
        queryOne: (text, params) => tx.queryOne(text, params),
        run: (text, params) => onStatement(tx, text, params),
      }));
    },
  });
}
async function seedUsers(db) {
  for (const [id, role, name] of [
    [ADMIN, "admin", "4K PG Admin"], [ADMIN2, "admin", "4K PG Admin2"],
    [FARMER, "farmer", "4K PG Farmer"], [CUSTOMER, "customer", "4K PG Customer"],
  ]) {
    await db.run(`INSERT INTO users(id,name,email,password,password_hash,role,status,email_verified,is_admin)
      VALUES($1,$2,$3,'x','x',$4,'active',true,$5) ON CONFLICT (id) DO NOTHING`,
    [id, name, `adminconsistency4k-${id}@example.test`, role, role === "admin"]);
  }
  await db.run("UPDATE users SET email=$2 WHERE id=$1", [CUSTOMER, `${TOKEN.toLowerCase()}-customer@example.test`]);
  const farm = await db.queryOne("SELECT id FROM farmer_applications WHERE user_id=$1", [FARMER]);
  if (!farm) await db.run("INSERT INTO farmer_applications(user_id,status,farm_name,full_name) VALUES($1,'approved',$2,'4K PG Farmer')", [FARMER, `${TOKEN} PG Farm`]);
  else await db.run("UPDATE farmer_applications SET farm_name=$2 WHERE user_id=$1", [FARMER, `${TOKEN} PG Farm`]);
}
async function addProduct(db, { ownerUserId = FARMER, name, categoryId = null, approvalStatus = "approved", attributes = {}, updatedAt = null } = {}) {
  const normalized = `4k-${TOKEN}-${crypto.randomBytes(5).toString("hex")}`;
  const row = await db.queryOne(`INSERT INTO products(owner_user_id,name,normalized_name,description,price,price_minor,unit,normalized_unit,
    quantity,available,approval_status,category_id,updated_at,created_at,attributes_json)
    VALUES($1,$2,$3,'desc',10,1000,'kg','kg',5,true,$4,$5,COALESCE(CAST($6 AS TIMESTAMPTZ),CURRENT_TIMESTAMP),COALESCE(CAST($6 AS TIMESTAMPTZ),CURRENT_TIMESTAMP),$7) RETURNING id`,
  [ownerUserId, name, normalized, approvalStatus, categoryId, updatedAt, JSON.stringify(attributes)]);
  return Number(row.id);
}
async function auditRows(db, entityId, action) {
  const result = await db.query("SELECT * FROM admin_activity_events WHERE action=$1 AND entity_id=$2 ORDER BY id", [action, String(entityId)]);
  return result.rows || [];
}

test("4K postgres category repository: CRUD, audit, rollback, release and concurrency", SKIP, async () => {
  const db = openDb();
  try {
    await seedUsers(db);
    const schema = [{ key: "grade", label: "Grade", type: "select", required: true, options: ["A", "B"] }];
    let before = releaseCount;
    const created = await createCategory(db, {
      name: `${TOKEN} Fresh Produce`, description: "Fresh", slug: `${TOKEN.toLowerCase()}-fresh`,
      parentId: null, displayOrder: 2, schemaValue: schema, actorUserId: ADMIN,
    });
    assert.equal(releaseCount - before, 1);
    assert.equal(created.outcome, "created");
    const parentId = Number(created.category.id);
    assert.equal(created.category.active, 1);
    assert.equal(created.category.attribute_schema_json, canonicalJson(schema));
    assert.match(created.category.created_at, SQL_TEXT_RE);
    let events = (await db.query("SELECT * FROM category_admin_events WHERE category_id=$1 ORDER BY id", [parentId])).rows;
    assert.equal(events.length, 1);
    assert.equal(events[0].action, "created");
    assert.equal(events[0].admin_id, ADMIN);
    assert.equal(events[0].after_json.name, `${TOKEN} Fresh Produce`);
    assert.equal(events[0].after_json.active, 1);
    let audit = await auditRows(db, parentId, "category.created");
    assert.equal(audit.length, 1);
    assert.deepEqual(audit[0].metadata_json, { event_id: Number(events[0].id) });

    await assert.rejects(createCategory(db, {
      name: `${TOKEN} fresh produce`, description: "", slug: `${TOKEN.toLowerCase()}-dup`,
      parentId: null, displayOrder: 0, schemaValue: [], actorUserId: ADMIN2,
    }), (error) => error.code === "23505");

    const child = await createCategory(db, {
      name: `${TOKEN} Leafy`, description: "", slug: `${TOKEN.toLowerCase()}-leafy`, parentId,
      displayOrder: 0, schemaValue: [{ key: "organic", label: "Organic", type: "boolean", required: false }], actorUserId: ADMIN,
    });
    assert.equal(child.outcome, "created");
    const childId = Number(child.category.id);
    assert.deepEqual((await effectiveAttributeSchema(db, childId)).map((field) => field.key), ["grade", "organic"]);
    const listed = await listCategories(db, true);
    const parentRow = listed.find((category) => Number(category.id) === parentId);
    assert.equal(parentRow.active, true);
    assert.equal(parentRow.child_count, 1);
    assert.equal(parentRow.product_count, 0);
    assert.equal(parentRow.attribute_schema_json, canonicalJson(schema));
    assert.equal(parentRow.depth, 0);
    assert.equal(listed.find((category) => Number(category.id) === childId).depth, 1);

    assert.equal((await createCategory(db, { name: `${TOKEN} Orphan`, description: "", slug: `${TOKEN.toLowerCase()}-orphan`, parentId: 99999999, displayOrder: 0, schemaValue: [], actorUserId: ADMIN })).outcome, "invalid_parent");
    const dormant = await createCategory(db, { name: `${TOKEN} Dormant`, description: "", slug: `${TOKEN.toLowerCase()}-dormant`, parentId: null, displayOrder: 3, schemaValue: [], actorUserId: ADMIN });
    await updateCategory(db, { categoryId: Number(dormant.category.id), fields: { active: false }, actorUserId: ADMIN });
    assert.equal((await createCategory(db, { name: `${TOKEN} Under Dormant`, description: "", slug: `${TOKEN.toLowerCase()}-under`, parentId: Number(dormant.category.id), displayOrder: 0, schemaValue: [], actorUserId: ADMIN })).outcome, "invalid_parent");
    const renamed = await updateCategory(db, { categoryId: childId, fields: { name: `${TOKEN} Leafy Greens` }, actorUserId: ADMIN });
    assert.equal(renamed.outcome, "updated");
    assert.equal(renamed.category.name, `${TOKEN} Leafy Greens`);
    assert.equal((await updateCategory(db, { categoryId: 99999999, fields: { name: "Missing" }, actorUserId: ADMIN })).outcome, "missing");
    assert.equal((await updateCategory(db, { categoryId: parentId, fields: { parentId }, actorUserId: ADMIN })).outcome, "cycle");
    assert.equal((await updateCategory(db, { categoryId: parentId, fields: { parentId: childId }, actorUserId: ADMIN })).outcome, "cycle");
    assert.equal((await updateCategory(db, { categoryId: parentId, fields: { parentId: 99999999 }, actorUserId: ADMIN })).outcome, "invalid_parent");
    assert.equal((await updateCategory(db, { categoryId: parentId, fields: { active: false }, actorUserId: ADMIN })).outcome, "active_children");

    const productId = await addProduct(db, { name: `${TOKEN} Grade A`, categoryId: childId, attributes: { grade: "A", organic: true } });
    await assert.rejects(updateCategory(db, {
      categoryId: parentId, fields: { schemaValue: [{ key: "grade", label: "Grade", type: "number", required: true }] }, actorUserId: ADMIN,
    }), (error) => error.code === "CATEGORY_SCHEMA_INCOMPATIBLE");
    await db.run("UPDATE products SET archived_at=CURRENT_TIMESTAMP WHERE id=$1", [productId]);
    assert.equal((await updateCategory(db, { categoryId: parentId, fields: { schemaValue: [{ key: "grade", label: "Grade", type: "number", required: true }] }, actorUserId: ADMIN })).outcome, "updated");
    const inUse = await deleteCategory(db, { categoryId: parentId, actorUserId: ADMIN });
    assert.deepEqual(inUse, { outcome: "in_use", productCount: 0, childCount: 1 });
    assert.deepEqual(await deleteCategory(db, { categoryId: childId, actorUserId: ADMIN }), { outcome: "in_use", productCount: 1, childCount: 0 });
    await db.run("UPDATE products SET category_id=NULL WHERE id=$1", [productId]);
    assert.equal((await deleteCategory(db, { categoryId: parentId, actorUserId: ADMIN })).outcome, "in_use");
    assert.equal((await deleteCategory(db, { categoryId: childId, actorUserId: ADMIN })).outcome, "deleted");
    events = (await db.query("SELECT * FROM category_admin_events WHERE category_id=$1 ORDER BY id", [childId])).rows;
    assert.deepEqual(events.map((row) => row.action), ["created", "updated", "deleted"]);
    assert.equal(events[2].after_json, null);
    assert.equal(events[2].before_json.name, `${TOKEN} Leafy Greens`);
    audit = await auditRows(db, childId, "category.deleted");
    assert.equal(audit.length, 1);
    assert.equal(audit[0].metadata_json.event_id, Number(events[2].id));

    // Create rollback after the category insert.
    before = releaseCount;
    let sawInsert = null;
    const createFail = observing(db, async (tx, text, params) => {
      if (/INSERT\s+INTO\s+category_admin_events/i.test(text)) {
        sawInsert = await tx.queryOne("SELECT id,name FROM product_categories WHERE normalized_name=$1", [`${TOKEN.toLowerCase()} rollback`]);
        throw new Error("forced pg category create audit failure");
      }
      return tx.run(text, params);
    });
    await assert.rejects(createCategory(createFail, { name: `${TOKEN} Rollback`, description: "", slug: `${TOKEN.toLowerCase()}-rollback`, parentId: null, displayOrder: 0, schemaValue: [], actorUserId: ADMIN }), /forced pg category create audit failure/);
    assert.equal(releaseCount - before, 1, "failed create released one PostgreSQL client");
    assert.ok(sawInsert && sawInsert.name === `${TOKEN} Rollback`);
    assert.equal(await db.queryOne("SELECT id FROM product_categories WHERE normalized_name=$1", [`${TOKEN.toLowerCase()} rollback`]), null);
    const createdAuditBefore = (await db.query("SELECT COUNT(*)::int AS n FROM admin_activity_events WHERE action='category.created'")).rows[0].n;

    // Update rollback after the UPDATE.
    const updateAuditBefore = (await auditRows(db, parentId, "category.updated")).length;
    before = releaseCount;
    let sawUpdate = null;
    const updateFail = observing(db, async (tx, text, params) => {
      if (/INSERT\s+INTO\s+category_admin_events/i.test(text)) {
        sawUpdate = await tx.queryOne("SELECT name FROM product_categories WHERE id=$1", [parentId]);
        throw new Error("forced pg category update audit failure");
      }
      return tx.run(text, params);
    });
    await assert.rejects(updateCategory(updateFail, { categoryId: parentId, fields: { name: `${TOKEN} Changed` }, actorUserId: ADMIN }), /forced pg category update audit failure/);
    assert.equal(releaseCount - before, 1);
    assert.equal(sawUpdate.name, `${TOKEN} Changed`);
    assert.equal((await db.queryOne("SELECT name FROM product_categories WHERE id=$1", [parentId])).name, `${TOKEN} Fresh Produce`);
    assert.equal((await auditRows(db, parentId, "category.updated")).length, updateAuditBefore);

    // Delete rollback after the delete event insert.
    before = releaseCount;
    let sawDelete = null;
    const deleteFail = observing(db, async (tx, text, params) => {
      if (/DELETE\s+FROM\s+product_categories/i.test(text)) {
        sawDelete = {
          category: await tx.queryOne("SELECT id FROM product_categories WHERE id=$1", [parentId]),
          event: await tx.queryOne("SELECT action FROM category_admin_events WHERE category_id=$1 AND action='deleted'", [parentId]),
        };
        throw new Error("forced pg category delete failure");
      }
      return tx.run(text, params);
    });
    await assert.rejects(deleteCategory(deleteFail, { categoryId: parentId, actorUserId: ADMIN }), /forced pg category delete failure/);
    assert.equal(releaseCount - before, 1);
    assert.deepEqual(sawDelete, { category: { id: parentId }, event: { action: "deleted" } });
    assert.ok(await db.queryOne("SELECT id FROM product_categories WHERE id=$1", [parentId]));
    assert.equal((await db.query("SELECT * FROM category_admin_events WHERE category_id=$1 AND action='deleted'", [parentId])).rows.length, 0);
    assert.equal((await auditRows(db, parentId, "category.deleted")).length, 0);

    // A valid transaction after failures succeeds and releases once.
    before = releaseCount;
    const valid = await updateCategory(db, { categoryId: parentId, fields: { description: "After rollbacks" }, actorUserId: ADMIN });
    assert.equal(valid.outcome, "updated");
    assert.equal(releaseCount - before, 1);
    assert.equal((await auditRows(db, parentId, "category.updated")).length, updateAuditBefore + 1);
    assert.equal(createdAuditBefore, (await db.query("SELECT COUNT(*)::int AS n FROM admin_activity_events WHERE action='category.created'")).rows[0].n);

    // Concurrent duplicate normalized name on independent connections.
    before = releaseCount;
    const attempts = await Promise.allSettled([
      createCategory(db, { name: `${TOKEN} Race`, description: "", slug: `${TOKEN.toLowerCase()}-race-a`, parentId: null, displayOrder: 0, schemaValue: [], actorUserId: ADMIN }),
      createCategory(db, { name: `${TOKEN} race`, description: "", slug: `${TOKEN.toLowerCase()}-race-b`, parentId: null, displayOrder: 0, schemaValue: [], actorUserId: ADMIN2 }),
    ]);
    assert.equal(releaseCount - before, 2, "both concurrent creates released one client");
    assert.equal(attempts.filter((entry) => entry.status === "fulfilled").length, 1);
    assert.equal(attempts.filter((entry) => entry.status === "rejected").length, 1);
    assert.equal(attempts.find((entry) => entry.status === "rejected").reason.code, "23505");
    const raceId = Number(attempts.find((entry) => entry.status === "fulfilled").value.category.id);
    assert.equal((await db.query("SELECT id FROM product_categories WHERE normalized_name=$1", [`${TOKEN.toLowerCase()} race`])).rows.length, 1);
    assert.equal((await auditRows(db, raceId, "category.created")).length, 1);

    // Concurrent parent updates that could form a cycle serialize on the hierarchy lock.
    const a = Number((await createCategory(db, { name: `${TOKEN} Cycle A`, description: "", slug: `${TOKEN.toLowerCase()}-cycle-a`, parentId: null, displayOrder: 0, schemaValue: [], actorUserId: ADMIN })).category.id);
    const b = Number((await createCategory(db, { name: `${TOKEN} Cycle B`, description: "", slug: `${TOKEN.toLowerCase()}-cycle-b`, parentId: null, displayOrder: 0, schemaValue: [], actorUserId: ADMIN })).category.id);
    before = releaseCount;
    const cycleResults = await Promise.all([
      updateCategory(db, { categoryId: a, fields: { parentId: b }, actorUserId: ADMIN }),
      updateCategory(db, { categoryId: b, fields: { parentId: a }, actorUserId: ADMIN2 }),
    ]);
    assert.equal(releaseCount - before, 2);
    assert.deepEqual(cycleResults.map((result) => result.outcome).sort(), ["cycle", "updated"]);
    const rows = (await db.query("SELECT id,parent_id FROM product_categories WHERE id = ANY($1::int[])", [[a, b]])).rows;
    assert.equal(rows.filter((row) => row.parent_id !== null).length, 1);
    const cycle = (await db.query(`WITH RECURSIVE walk(id,parent_id,seen) AS (
      SELECT id,parent_id,ARRAY[id] FROM product_categories WHERE id=$1
      UNION ALL SELECT c.id,c.parent_id,w.seen || c.id FROM product_categories c JOIN walk w ON c.id=w.parent_id WHERE NOT c.id = ANY(w.seen)
    ) SELECT COUNT(*)::int AS n FROM walk WHERE id = $1 AND array_length(seen,1) > 1`, [a])).rows[0].n;
    assert.equal(cycle, 0);
  } finally {
    await db.close();
  }
});

test("4K postgres content hash and moderation ordering match SQLite semantics", SKIP, async () => {
  const db = openDb();
  try {
    await seedUsers(db);
    const attrsA = { z: "é", nested: { b: [1, { y: null, x: "" }], a: false }, a: 1.5 };
    const productId = await addProduct(db, { name: `${TOKEN} Hash Product`, approvalStatus: "pending", attributes: attrsA });
    const detail = await getAdminProductDetail(db, productId);
    assert.equal(typeof detail.row.attributes_json, "string");
    const canonical = productContentVersion(detail.row, []);
    const reordered = productContentVersion({ ...detail.row, attributes_json: JSON.stringify({ a: 1.5, z: "é", nested: { a: false, b: [1, { x: "", y: null }] } }) }, []);
    assert.equal(canonical, reordered);
    assert.equal(canonical, productContentVersion(detail.row, []));
    assert.equal(contentVersionMatches(detail.row, [], canonical), true);
    const legacy = legacyProductContentVersion(detail.row, []);
    assert.equal(contentVersionMatches(detail.row, [], legacy), true);
    assert.equal(contentVersionMatches(detail.row, [], "0".repeat(64)), false);
    assert.equal((await moderateProduct(db, { productId, nextStatus: "approved", expectedVersion: legacy, actorUserId: ADMIN })).outcome, "moderated");
    assert.equal((await moderateProduct(db, { productId, nextStatus: "rejected", reason: "Stale check works.", expectedVersion: legacy, actorUserId: ADMIN })).outcome, "stale");
    const after = await getAdminProductDetail(db, productId);
    assert.equal((await moderateProduct(db, { productId, nextStatus: "rejected", reason: "Canonical hash works.", expectedVersion: productContentVersion(after.row, []), actorUserId: ADMIN })).outcome, "moderated");

    const stamp = "2026-12-20 12:00:00+00";
    const ids = [];
    for (const suffix of ["One", "Two", "Three"]) {
      ids.push(await addProduct(db, { name: `${TOKEN.toLowerCase()}-tie-${suffix}`, approvalStatus: "pending", updatedAt: stamp }));
    }
    const approved = await addProduct(db, { name: `${TOKEN.toLowerCase()}-tie-approved`, approvalStatus: "approved", updatedAt: "2026-12-21 12:00:00+00" });
    const pages = [];
    for (let offset = 0; offset < 4; offset += 1) {
      const page = await listModerationProducts(db, { q: `${TOKEN.toLowerCase()}-tie`, limit: 1, offset });
      pages.push(page.rows[0]?.id);
    }
    assert.deepEqual(pages, [ids[2], ids[1], ids[0], approved]);
    for (let repeat = 0; repeat < 3; repeat += 1) {
      assert.deepEqual((await listModerationProducts(db, { q: `${TOKEN.toLowerCase()}-tie`, limit: 2, offset: 0 })).rows.map((row) => row.id), [ids[2], ids[1]]);
      assert.deepEqual((await listModerationProducts(db, { q: `${TOKEN.toLowerCase()}-tie`, limit: 2, offset: 2 })).rows.map((row) => row.id), [ids[0], approved]);
    }
  } finally {
    await db.close();
  }
});

test("4K postgres order oversight repository: lists, filters, detail relationships and normalization", SKIP, async () => {
  const db = openDb();
  try {
    await seedUsers(db);
    const order1 = 1000000 + crypto.randomInt(1, 400000) * 10 + 1;
    const order2 = order1 + 1;
    const email = `${TOKEN.toLowerCase()}-order-customer@example.test`;
    const customerId = 7000000 + crypto.randomInt(1, 1000000);
    await db.run("INSERT INTO users(id,name,email,password,password_hash,role,status,email_verified) VALUES($1,$2,$3,'x','x','customer','active',true) ON CONFLICT (id) DO NOTHING", [customerId, "4K PG Order Customer", email]);
    const items = [{ productId: 11, name: "Tomatoes", quantity: 2, unitPrice: 30 }];
    await db.run(`INSERT INTO orders(id,user_id,items,total,status,payment_status,currency,created_at,paid_at,address)
      VALUES($1,$2,$3,$4,'confirmed','paid','INR','2026-12-19 10:00:00+00','2026-12-19 10:01:00+00',$5)`,
    [order1, customerId, JSON.stringify(items), 120.5, JSON.stringify({ pincode: "560001", line1: "Hidden street" })]);
    await db.run(`INSERT INTO orders(id,user_id,items,total,status,payment_status,currency,created_at,address)
      VALUES($1,$2,$3,$4,'cancelled','refunded','INR','2026-12-20 10:00:00+00',$5)`,
    [order2, customerId, JSON.stringify([]), 50, JSON.stringify({ pincode: "560002" })]);
    const fulfillment = await db.queryOne(`INSERT INTO order_fulfillments(order_id,farmer_user_id,status,items_snapshot_json,accepted_at,created_at,updated_at,ownership_status,responsible_farmer_user_id)
      VALUES($1,$2,'dispatched',$3,'2026-12-19 11:00:00+00','2026-12-19 10:05:00+00','2026-12-19 11:00:00+00','verified',$2) RETURNING id`,
    [order1, FARMER, JSON.stringify([{ productId: 11, quantity: 2 }])]);
    const fulfillmentId = Number(fulfillment.id);
    await db.run(`INSERT INTO order_status_events(event_key,order_id,fulfillment_id,actor_role,event_type,from_status,to_status,details_json,created_at)
      VALUES($1,$2,$3,'farmer','dispatched','packed','dispatched',$4,'2026-12-19 11:00:00+00')`,
    [`${TOKEN}-ev-1`, order1, fulfillmentId, JSON.stringify({ note: "On the way", secret: "drop-me" })]);
    await db.run(`INSERT INTO order_status_events(event_key,order_id,fulfillment_id,actor_role,event_type,from_status,to_status,details_json,created_at)
      VALUES($1,$2,NULL,'system','confirmed',NULL,'confirmed',$3,'2026-12-19 10:02:00+00')`,
    [`${TOKEN}-ev-2`, order1, JSON.stringify({ note: "Order confirmed" })]);
    await db.run(`INSERT INTO order_cancellation_requests(order_id,fulfillment_id,customer_user_id,reason,status,created_at)
      VALUES($1,$2,$3,'Changed mind','pending','2026-12-19 12:00:00+00')`, [order1, fulfillmentId, customerId]);
    await db.run(`INSERT INTO order_refund_requests(order_id,fulfillment_id,requested_by_user_id,source,amount_minor,currency,reason,status,created_at)
      VALUES($1,$2,$3,'customer',12050,'INR','Not delivered','requested','2026-12-19 12:05:00+00')`, [order1, fulfillmentId, customerId]);
    await db.run(`INSERT INTO notification_delivery_jobs(user_id,order_id,event_key,event_type,audience,title,body,status,attempts,max_attempts,next_attempt_at,expires_at,created_at,updated_at)
      VALUES($1,$2,$3,'order_confirmed','customer','Confirmed','Your order is confirmed','failed',2,4,'2026-12-19 13:00:00+00','2026-12-20 13:00:00+00','2026-12-19 10:02:00+00','2026-12-19 13:00:00+00')`,
    [customerId, order1, `${TOKEN}-job-1`]);

    const empty = await listAdminOrders(db, { status: "all", paymentStatus: "all", from: "", to: "", q: `${TOKEN}-none`, like: `%${TOKEN}-none%`, limit: 25, offset: 0 });
    assert.deepEqual(empty, { rows: [], total: 0 });
    const allOrders = await listAdminOrders(db, { status: "all", paymentStatus: "all", from: "", to: "", q: email, like: `%${email}%`, limit: 25, offset: 0 });
    assert.deepEqual(allOrders.rows.map((row) => row.id), [order2, order1]);
    assert.equal(allOrders.total, 2);
    assert.equal(typeof allOrders.rows[0].total, "number");
    assert.equal(typeof allOrders.rows[0].fulfillment_count, "number");
    assert.equal(allOrders.rows[0].created_at, "2026-12-20 10:00:00");
    assert.equal(allOrders.rows[1].paid_at, "2026-12-19 10:01:00");
    const filtered = await listAdminOrders(db, { status: "confirmed", paymentStatus: "paid", from: "2026-12-19", to: "2026-12-19", q: String(order1), like: `%${order1}%`, limit: 10, offset: 0 });
    assert.deepEqual(filtered.rows.map((row) => row.id), [order1]);
    assert.equal(filtered.total, 1);

    assert.equal(await getAdminOrderDetailData(db, order1 + 8000000), null);
    const detail = await getAdminOrderDetailData(db, order1);
    assert.equal(detail.order.id, order1);
    assert.equal(detail.order.created_at, "2026-12-19 10:00:00");
    assert.equal(detail.order.paid_at, "2026-12-19 10:01:00");
    assert.equal(typeof detail.order.items, "string");
    assert.equal(typeof detail.order.address, "string");
    assert.deepEqual(JSON.parse(detail.order.items), items);
    assert.equal(JSON.parse(detail.order.address).pincode, "560001");
    assert.deepEqual(detail.events.map((row) => row.event_type), ["confirmed", "dispatched"]);
    assert.equal(detail.events[0].created_at, "2026-12-19 10:02:00");
    assert.equal(typeof detail.events[1].details_json, "string");
    assert.equal(detail.fulfillments.length, 1);
    assert.equal(detail.fulfillments[0].farm_name, `${TOKEN} PG Farm`);
    assert.equal(detail.fulfillments[0].accepted_at, "2026-12-19 11:00:00");
    assert.equal(detail.fulfillments[0].distance_meters_rounded, null);
    assert.equal(detail.fulfillments[0].open_delivery_exception_count, 0);
    assert.equal(typeof detail.fulfillments[0].items_snapshot_json, "string");
    assert.equal(detail.cancellations.length, 1);
    assert.equal(detail.cancellations[0].created_at, "2026-12-19 12:00:00");
    assert.equal(detail.refunds.length, 1);
    assert.equal(detail.refunds[0].amount_minor, 12050);
    assert.equal(detail.refunds[0].created_at, "2026-12-19 12:05:00");
    assert.equal(detail.jobs.length, 1);
    assert.equal(detail.jobs[0].status, "failed");
    assert.equal(detail.jobs[0].next_attempt_at, "2026-12-19 13:00:00");
    assert.equal(detail.jobs[0].created_at, "2026-12-19 10:02:00");
    const minimal = await getAdminOrderDetailData(db, order2);
    assert.deepEqual(minimal.events, []);
    assert.deepEqual(minimal.fulfillments, []);
    assert.deepEqual(minimal.cancellations, []);
    assert.deepEqual(minimal.refunds, []);
    assert.deepEqual(minimal.jobs, []);
    assert.equal(minimal.order.created_at, "2026-12-20 10:00:00");
  } finally {
    await db.close();
  }
});
