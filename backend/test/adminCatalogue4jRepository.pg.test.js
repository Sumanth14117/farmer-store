"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const path = require("node:path");
const os = require("node:os");
const { Pool } = require("pg");

process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "4j-pg-repository-test-secret-never-use-in-production-123";
process.env.ENV_FILE = path.join(os.tmpdir(), "farmer-store-4j-pg-absent.env");

const hasDb = Boolean(process.env.POSTGRES_TEST_DATABASE_URL || process.env.POSTGRES_INTEGRATION_TESTS);
const { createSharedDatabase } = require("../sharedDatabase");
const { productContentVersion } = require("../productRoutes");
const { insertAdminAuditEvent, listAdminAuditEvents, exportAdminAuditEvents } = require("../repositories/adminAuditRepository");
const { featureProduct, unfeatureProduct, publicProductPredicate } = require("../repositories/featuredProductsRepository");
const { listModerationProducts, getModerationHistory, moderateProduct, setLegacyInventory, getAdminProductDetail, listModerationCategories } = require("../repositories/adminProductRepository");
const { listNotificationJobs } = require("../repositories/notificationRepository");
const { listCouponOptions, listCoupons, createCoupon, updateCoupon, archiveCoupon } = require("../repositories/couponRepository");

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SKIP = { skip: !hasDb };
const TOKEN = `R${process.pid}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase().replace(/[^A-Z0-9]/g, "");
const SQL_TEXT_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
// Timestamps are returned as UTC text without an offset (SQLite-compatible),
// so they must be parsed as UTC rather than in the host's local timezone.
function utcMs(value) { return Date.parse(`${String(value).replace(" ", "T")}Z`); }
const ADMIN = 960001;
const ADMIN2 = 960002;
const FARMER = 960003;
const INACTIVE_FARMER = 960004;
const CUSTOMER = 960005;
let seq = 0;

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
  for (const [id, role, status, name] of [
    [ADMIN, "admin", "active", "4J PG Admin"], [ADMIN2, "admin", "active", "4J PG Admin2"],
    [FARMER, "farmer", "active", "4J PG Farmer"], [INACTIVE_FARMER, "farmer", "suspended", "4J PG Inactive"],
    [CUSTOMER, "customer", "active", "4J PG Customer"],
  ]) {
    await db.run("INSERT INTO users (id,name,email,password,password_hash,role,status,email_verified) VALUES ($1,$2,$3,'x','x',$4,$5,true) ON CONFLICT (id) DO NOTHING",
      [id, name, `admincat4j-${id}@example.test`, role, status]);
  }
  for (const [id, farm] of [[FARMER, `${TOKEN} Green Farm`], [INACTIVE_FARMER, `${TOKEN} Inactive Farm`]]) {
    const existing = await db.queryOne("SELECT id FROM farmer_applications WHERE user_id=$1", [id]);
    if (!existing) {
      await db.run("INSERT INTO farmer_applications(user_id,status,farm_name,full_name) VALUES ($1,'approved',$2,$3)", [id, farm, `Farmer ${id}`]);
    } else {
      await db.run("UPDATE farmer_applications SET farm_name=$2 WHERE user_id=$1", [id, farm]);
    }
  }
}

async function addCategory(db, { name, active = true, parentId = null, schema = [] }) {
  seq += 1;
  const row = await db.queryOne(`INSERT INTO product_categories(name,normalized_name,slug,description,active,parent_id,attribute_schema_json)
    VALUES($1,$2,$3,'',$4,$5,$6) RETURNING id`, [name, `4j-${TOKEN}-${seq}`, `4j-${TOKEN}-${seq}`, active, parentId, JSON.stringify(schema)]);
  return row.id;
}

async function addProduct(db, { ownerUserId = null, name, categoryId = null, quantity = 5, available = true, approvalStatus = "approved", autoSoldOut = false, reserved = 0, archivedAt = null, attributes = {}, price = 10 } = {}) {
  seq += 1;
  const row = await db.queryOne(`INSERT INTO products(owner_user_id,name,normalized_name,description,price,price_minor,unit,normalized_unit,
    quantity,available,approval_status,category_id,updated_at,created_at,archived_at,attributes_json,reserved_quantity,auto_sold_out)
    VALUES($1,$2,$3,'desc',$4,$5,'kg','kg',$6,$7,$8,$9,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,$10,$11,$12,$13) RETURNING id`,
  [ownerUserId, name, `4j-p-${TOKEN}-${seq}`, price, Math.round(price * 100), quantity, available, approvalStatus, categoryId, archivedAt, JSON.stringify(attributes), reserved, autoSoldOut]);
  return row.id;
}

async function auditRows(db, entityId, action) {
  const result = await db.query("SELECT * FROM admin_activity_events WHERE action=$1 AND entity_id=$2 ORDER BY id", [action, String(entityId)]);
  return result.rows || [];
}

test("4J postgres repo: featured predicate equivalence, feature/unfeature lock and audit", SKIP, async () => {
  const db = openDb();
  try {
    await seedUsers(db);
    // Featured capacity is global (12 rows); no other PostgreSQL test file writes this table.
    await db.run("DELETE FROM featured_products");
    const activeParent = await addCategory(db, { name: `${TOKEN} Active Root` });
    const activeChild = await addCategory(db, { name: `${TOKEN} Active Leaf`, parentId: activeParent });
    const inactiveParent = await addCategory(db, { name: `${TOKEN} Inactive Root`, active: false });
    const inactiveChild = await addCategory(db, { name: `${TOKEN} Inactive Leaf`, parentId: inactiveParent });
    const cycleA = await addCategory(db, { name: `${TOKEN} Cycle A` });
    const cycleB = await addCategory(db, { name: `${TOKEN} Cycle B`, parentId: cycleA });
    await db.run("UPDATE product_categories SET parent_id=$1 WHERE id=$2", [cycleB, cycleA]);

    const goodOwnerless = await addProduct(db, { name: `${TOKEN} Eligible Legacy`, categoryId: activeChild });
    const goodFarmer = await addProduct(db, { ownerUserId: FARMER, name: `${TOKEN} Eligible Farmer`, categoryId: activeChild });
    const pending = await addProduct(db, { name: `${TOKEN} Pending`, categoryId: activeChild, approvalStatus: "pending" });
    const zero = await addProduct(db, { name: `${TOKEN} Zero`, categoryId: activeChild, quantity: 0 });
    const unavailable = await addProduct(db, { name: `${TOKEN} Off`, categoryId: activeChild, available: false });
    const inactiveCategory = await addProduct(db, { name: `${TOKEN} Inactive Cat`, categoryId: inactiveChild });
    const cycleProduct = await addProduct(db, { name: `${TOKEN} Cycle`, categoryId: cycleA });
    const inactiveOwner = await addProduct(db, { ownerUserId: INACTIVE_FARMER, name: `${TOKEN} Inactive Owner`, categoryId: activeChild });
    const archived = await addProduct(db, { name: `${TOKEN} Archived`, categoryId: activeChild, archivedAt: "2026-01-01T00:00:00Z" });
    const predicate = publicProductPredicate(db);
    const eligible = async (id) => Boolean(await db.queryOne(
      `SELECT p.id FROM products p LEFT JOIN users u ON u.id=p.owner_user_id LEFT JOIN farmer_applications a ON a.user_id=u.id WHERE p.id=$1 AND ${predicate}`, [id]));
    assert.equal(await eligible(goodOwnerless), true);
    assert.equal(await eligible(goodFarmer), true);
    for (const id of [pending, zero, unavailable, inactiveCategory, cycleProduct, inactiveOwner, archived]) assert.equal(await eligible(id), false, `unexpected public eligibility for ${id}`);

    let before = releaseCount;
    const first = await featureProduct(db, { productId: goodOwnerless, actorUserId: ADMIN });
    assert.equal(first.outcome, "featured");
    assert.equal(first.added, true);
    assert.equal(releaseCount - before, 1);
    const row = await db.queryOne("SELECT product_id,featured_by,sort_order FROM featured_products WHERE product_id=$1", [goodOwnerless]);
    assert.equal(row.featured_by, ADMIN);
    assert.equal(row.sort_order, first.sort_order);
    let events = await auditRows(db, goodOwnerless, "product.featured");
    assert.equal(events.length, 1);
    assert.match(events[0].event_id, UUID_RE);
    assert.equal(events[0].actor_user_id, ADMIN);
    assert.equal(events[0].actor_role, "admin");
    assert.equal(events[0].request_id, null);
    assert.deepEqual(events[0].metadata_json, { sort_order: first.sort_order });
    const repeat = await featureProduct(db, { productId: goodOwnerless, actorUserId: ADMIN });
    assert.deepEqual(repeat, { outcome: "featured", added: false, sort_order: first.sort_order });
    assert.equal((await auditRows(db, goodOwnerless, "product.featured")).length, 1);
    assert.deepEqual(await featureProduct(db, { productId: pending, actorUserId: ADMIN }), { outcome: "unavailable" });

    // Concurrent feature requests for the same product serialize on the table lock.
    const raceProduct = await addProduct(db, { ownerUserId: FARMER, name: `${TOKEN} Feature Race`, categoryId: activeChild });
    {
      before = releaseCount;
      const [a, b] = await Promise.all([
        featureProduct(db, { productId: raceProduct, actorUserId: ADMIN }),
        featureProduct(db, { productId: raceProduct, actorUserId: ADMIN2 }),
      ]);
      assert.equal(releaseCount - before, 2, "each concurrent transaction released exactly one client");
      assert.equal([a, b].filter((item) => item.outcome === "featured" && item.added === true).length, 1);
      assert.equal([a, b].filter((item) => item.outcome === "featured" && item.added === false).length, 1);
      assert.equal(a.sort_order, b.sort_order);
      assert.equal((await db.query("SELECT product_id FROM featured_products WHERE product_id=$1", [raceProduct])).rows.length, 1);
      assert.equal((await auditRows(db, raceProduct, "product.featured")).length, 1);

      // Concurrent feature requests for different products get distinct sort orders.
      const productA = await addProduct(db, { name: `${TOKEN} Feature A`, categoryId: activeChild });
      const productB = await addProduct(db, { name: `${TOKEN} Feature B`, categoryId: activeChild });
      before = releaseCount;
      const [x, y] = await Promise.all([
        featureProduct(db, { productId: productA, actorUserId: ADMIN }),
        featureProduct(db, { productId: productB, actorUserId: ADMIN }),
      ]);
      assert.equal(releaseCount - before, 2);
      assert.equal(x.added, true);
      assert.equal(y.added, true);
      assert.notEqual(x.sort_order, y.sort_order);
      assert.equal((await auditRows(db, productA, "product.featured")).length, 1);
      assert.equal((await auditRows(db, productB, "product.featured")).length, 1);

      // Concurrent unfeature requests delete once and audit once.
      before = releaseCount;
      const [u1, u2] = await Promise.all([
        unfeatureProduct(db, { productId: raceProduct, actorUserId: ADMIN }),
        unfeatureProduct(db, { productId: raceProduct, actorUserId: ADMIN2 }),
      ]);
      assert.equal(releaseCount - before, 2);
      assert.deepEqual(u1, { featured: false });
      assert.deepEqual(u2, { featured: false });
      assert.equal((await db.query("SELECT product_id FROM featured_products WHERE product_id=$1", [raceProduct])).rows.length, 0);
      assert.equal((await auditRows(db, raceProduct, "product.unfeatured")).length, 1);
    }

    before = releaseCount;
    assert.deepEqual(await unfeatureProduct(db, { productId: goodOwnerless, actorUserId: ADMIN }), { featured: false });
    assert.equal(releaseCount - before, 1);
    events = await auditRows(db, goodOwnerless, "product.unfeatured");
    assert.equal(events.length, 1);
    assert.deepEqual(events[0].metadata_json, {});
    assert.deepEqual(await unfeatureProduct(db, { productId: goodOwnerless, actorUserId: ADMIN }), { featured: false });
    assert.equal((await auditRows(db, goodOwnerless, "product.unfeatured")).length, 1);
  } finally {
    await db.close();
  }
});

test("4J postgres repo: moderation writes, trigger audit, history, detail and rollback", SKIP, async () => {
  const db = openDb();
  try {
    await seedUsers(db);
    const parent = await addCategory(db, { name: `${TOKEN} Grade Parent`, schema: [{ key: "grade", label: "Grade", type: "text", required: true }] });
    const child = await addCategory(db, { name: `${TOKEN} Size Child`, parentId: parent, schema: [{ key: "size", label: "Size", type: "text", required: false }] });
    const productId = await addProduct(db, { ownerUserId: FARMER, name: `${TOKEN} Moderation Product`, categoryId: child, approvalStatus: "pending", quantity: 7, price: 12.5 });
    await db.run(`INSERT INTO product_images(product_id,storage_key,original_name,mime_type,file_size,sort_order,source_type,rights_status)
      VALUES($1,$2,'mod.jpg','image/jpeg',512,2,'farmer_upload','farmer_attested')`, [productId, `4j/mod-${TOKEN}.jpg`]);
    await db.run(`INSERT INTO provider_images(product_id,provider,provider_asset_id,image_url,source_url,creator,attribution_text,attribution_url,license_name,license_url,retrieved_at,imported_by,sort_order)
      VALUES($1,'pexels',$2,'https://example.test/a.jpg','https://example.test/source','Creator','Credit','https://example.test/credit','CC0','https://example.test/license','2026-01-01T00:00:00Z',$3,1)`,
    [productId, `asset-${TOKEN}`, ADMIN]);

    const detail = await getAdminProductDetail(db, productId);
    assert.ok(detail);
    assert.equal(detail.row.available, 1);
    assert.equal(detail.row.price, 12.5);
    assert.equal(detail.row.attributes_json, "{}");
    assert.equal(detail.uploads.length, 1);
    assert.equal(detail.providers.length, 1);
    assert.deepEqual(detail.schema.map((field) => field.key), ["grade", "size"]);
    const version = productContentVersion(detail.row, [
      ...detail.uploads.map((image) => ({ ...image, source: "upload" })),
      ...detail.providers.map((image) => ({ ...image, source: "provider" })),
    ]);
    assert.match(version, /^[0-9a-f]{64}$/);

    assert.deepEqual(await moderateProduct(db, { productId: 999987, nextStatus: "approved", expectedVersion: version, actorUserId: ADMIN }), { outcome: "missing" });
    assert.deepEqual(await moderateProduct(db, { productId, nextStatus: "approved", expectedVersion: "0".repeat(64), actorUserId: ADMIN }), { outcome: "stale" });
    let before = releaseCount;
    const approved = await moderateProduct(db, { productId, nextStatus: "approved", expectedVersion: version, actorUserId: ADMIN });
    assert.equal(releaseCount - before, 1, "client released exactly once after moderation commit");
    assert.equal(approved.outcome, "moderated");
    assert.equal(approved.product.approval_status, "approved");
    assert.equal(approved.product.reviewed_by, ADMIN);
    assert.deepEqual(await db.query("SELECT approval_status,moderation_reason,reviewed_by,reviewed_at FROM products WHERE id=$1", [productId]).then((r) => [r.rows[0].approval_status, r.rows[0].moderation_reason, r.rows[0].reviewed_by, typeof r.rows[0].reviewed_at === "string" && SQL_TEXT_RE.test(r.rows[0].reviewed_at)]), ["approved", null, ADMIN, true]);
    let history = (await db.query("SELECT admin_id,previous_status,new_status,reason FROM product_moderation_history WHERE product_id=$1 ORDER BY id", [productId])).rows;
    assert.equal(history.length, 1);
    assert.deepEqual([history[0].admin_id, history[0].previous_status, history[0].new_status, history[0].reason], [ADMIN, "pending", "approved", null]);
    let events = await auditRows(db, productId, "product.approved");
    assert.equal(events.length, 1);
    assert.equal(events[0].actor_user_id, ADMIN);
    assert.deepEqual(events[0].metadata_json, { from_status: "pending", to_status: "approved" });
    assert.equal(events[0].actor_role, "admin");
    assert.equal(events[0].entity_type, "product");

    const detailAfter = await getAdminProductDetail(db, productId);
    const versionAfter = productContentVersion(detailAfter.row, [
      ...detailAfter.uploads.map((image) => ({ ...image, source: "upload" })),
      ...detailAfter.providers.map((image) => ({ ...image, source: "provider" })),
    ]);
    before = releaseCount;
    const rejected = await moderateProduct(db, { productId, nextStatus: "rejected", reason: "Photo is too dark to verify.", expectedVersion: versionAfter, actorUserId: ADMIN2 });
    assert.equal(releaseCount - before, 1);
    assert.equal(rejected.outcome, "moderated");
    assert.equal(rejected.product.approval_status, "rejected");
    assert.equal(rejected.product.moderation_reason, "Photo is too dark to verify.");
    history = (await db.query("SELECT admin_id,previous_status,new_status,reason FROM product_moderation_history WHERE product_id=$1 ORDER BY id", [productId])).rows;
    assert.deepEqual([history[1].admin_id, history[1].previous_status, history[1].new_status, history[1].reason], [ADMIN2, "approved", "rejected", "Photo is too dark to verify."]);
    events = await auditRows(db, productId, "product.rejected");
    assert.equal(events.length, 1);
    assert.deepEqual(events[0].metadata_json, { from_status: "approved", to_status: "rejected" });
    const historyResponse = await getModerationHistory(db, productId);
    assert.equal(historyResponse.length, 2);
    assert.equal(historyResponse[0].new_status, "rejected");
    assert.equal(historyResponse[0].reason, "Photo is too dark to verify.");
    assert.equal(historyResponse[0].admin_name, "4J PG Admin2");
    assert.match(historyResponse[0].created_at, SQL_TEXT_RE);
    assert.equal(await getModerationHistory(db, 999987), null);

    const archived = await addProduct(db, { ownerUserId: FARMER, name: `${TOKEN} Archived Moderation`, categoryId: child, approvalStatus: "pending", archivedAt: "2026-01-01T00:00:00Z" });
    const archivedDetail = await getAdminProductDetail(db, archived);
    assert.deepEqual(await moderateProduct(db, { productId: archived, nextStatus: "approved", expectedVersion: productContentVersion(archivedDetail.row, []), actorUserId: ADMIN }), { outcome: "archived" });
    const selfProduct = await addProduct(db, { ownerUserId: ADMIN, name: `${TOKEN} Self Product`, categoryId: child, approvalStatus: "pending" });
    const selfDetail = await getAdminProductDetail(db, selfProduct);
    assert.deepEqual(await moderateProduct(db, { productId: selfProduct, nextStatus: "approved", expectedVersion: productContentVersion(selfDetail.row, []), actorUserId: ADMIN }), { outcome: "self" });
    const inactiveProduct = await addProduct(db, { ownerUserId: INACTIVE_FARMER, name: `${TOKEN} Inactive Owner Product`, categoryId: child, approvalStatus: "pending" });
    const inactiveDetail = await getAdminProductDetail(db, inactiveProduct);
    assert.deepEqual(await moderateProduct(db, { productId: inactiveProduct, nextStatus: "approved", expectedVersion: productContentVersion(inactiveDetail.row, []), actorUserId: ADMIN }), { outcome: "owner_unavailable" });

    // Audit/history failure after the products UPDATE rolls back moderation.
    const rollbackProduct = await addProduct(db, { ownerUserId: FARMER, name: `${TOKEN} Moderation Rollback`, categoryId: child, approvalStatus: "pending", quantity: 4 });
    const rollbackDetail = await getAdminProductDetail(db, rollbackProduct);
    const rollbackVersion = productContentVersion(rollbackDetail.row, []);
    let inside = null;
    const fail = observing(db, async (tx, text, params) => {
      if (/INSERT\s+INTO\s+product_moderation_history/i.test(text)) {
        inside = await tx.queryOne("SELECT approval_status,reviewed_by FROM products WHERE id=$1", [rollbackProduct]);
        throw new Error("forced moderation history failure");
      }
      return tx.run(text, params);
    });
    before = releaseCount;
    await assert.rejects(moderateProduct(fail, { productId: rollbackProduct, nextStatus: "approved", expectedVersion: rollbackVersion, actorUserId: ADMIN }), /forced moderation history failure/);
    assert.equal(releaseCount - before, 1, "client released exactly once after moderation rollback");
    assert.deepEqual(inside, { approval_status: "approved", reviewed_by: ADMIN });
    const restored = (await db.query("SELECT approval_status,moderation_reason,reviewed_by,reviewed_at FROM products WHERE id=$1", [rollbackProduct])).rows[0];
    assert.deepEqual([restored.approval_status, restored.moderation_reason, restored.reviewed_by, restored.reviewed_at], ["pending", null, null, null]);
    assert.equal((await db.query("SELECT id FROM product_moderation_history WHERE product_id=$1", [rollbackProduct])).rows.length, 0);
    assert.equal((await auditRows(db, rollbackProduct, "product.approved")).length, 0);
    before = releaseCount;
    assert.equal((await moderateProduct(db, { productId: rollbackProduct, nextStatus: "approved", expectedVersion: rollbackVersion, actorUserId: ADMIN })).outcome, "moderated");
    assert.equal(releaseCount - before, 1);
    assert.equal((await auditRows(db, rollbackProduct, "product.approved")).length, 1);

    // Concurrent moderation: row lock serializes; one decision wins and the other sees stale content version.
    const raceProduct = await addProduct(db, { ownerUserId: FARMER, name: `${TOKEN} Moderation Race`, categoryId: child, approvalStatus: "pending", quantity: 6 });
    const raceDetail = await getAdminProductDetail(db, raceProduct);
    const raceVersion = productContentVersion(raceDetail.row, []);
    {
      before = releaseCount;
      const [d1, d2] = await Promise.all([
        moderateProduct(db, { productId: raceProduct, nextStatus: "approved", expectedVersion: raceVersion, actorUserId: ADMIN }),
        moderateProduct(db, { productId: raceProduct, nextStatus: "rejected", reason: "Second concurrent decision.", expectedVersion: raceVersion, actorUserId: ADMIN2 }),
      ]);
      assert.equal(releaseCount - before, 2);
      const outcomes = [d1, d2].map((item) => item.outcome).sort();
      assert.deepEqual(outcomes, ["moderated", "stale"]);
      const winner = d1.outcome === "moderated" ? d1 : d2;
      assert.equal((await db.queryOne("SELECT approval_status FROM products WHERE id=$1", [raceProduct])).approval_status, winner.product.approval_status);
      assert.equal((await db.query("SELECT id FROM product_moderation_history WHERE product_id=$1", [raceProduct])).rows.length, 1);
      const raceAudits = (await db.query("SELECT action FROM admin_activity_events WHERE entity_id=$1 AND action IN ('product.approved','product.rejected')", [String(raceProduct)])).rows;
      assert.equal(raceAudits.length, 1);
    }
  } finally {
    await db.close();
  }
});

test("4J postgres repo: legacy inventory transaction, reserved checks, trigger audit and rollback", SKIP, async () => {
  const db = openDb();
  try {
    await seedUsers(db);
    const cat = await addCategory(db, { name: `${TOKEN} Legacy Cat` });
    const legacyId = await addProduct(db, { name: `${TOKEN} Legacy Ownerless`, categoryId: cat, quantity: 2, available: true, autoSoldOut: true });
    let before = releaseCount;
    const result = await setLegacyInventory(db, { productId: legacyId, quantity: 5, actorUserId: ADMIN });
    assert.equal(releaseCount - before, 1);
    assert.deepEqual(result, { outcome: "updated", inventory: { quantity: 5, reserved_quantity: 0, on_hand_quantity: 5, available: true } });
    let row = await db.queryOne("SELECT quantity,reserved_quantity,available,auto_sold_out FROM products WHERE id=$1", [legacyId]);
    assert.deepEqual([row.quantity, row.reserved_quantity, row.available, row.auto_sold_out], [5, 0, true, false]);
    const events = (await db.query("SELECT * FROM legacy_inventory_events WHERE product_id=$1", [legacyId])).rows;
    assert.equal(events.length, 1);
    assert.deepEqual([events[0].admin_user_id, events[0].previous_quantity, events[0].new_quantity], [ADMIN, 2, 5]);
    let audit = await auditRows(db, legacyId, "product.inventory_changed");
    assert.equal(audit.length, 1);
    assert.equal(audit[0].actor_user_id, ADMIN);
    assert.deepEqual(audit[0].metadata_json, { from_quantity: 2, to_quantity: 5 });

    const zero = await setLegacyInventory(db, { productId: legacyId, quantity: 0, actorUserId: ADMIN });
    assert.deepEqual(zero.inventory, { quantity: 0, reserved_quantity: 0, on_hand_quantity: 0, available: false });
    row = await db.queryOne("SELECT quantity,available,auto_sold_out FROM products WHERE id=$1", [legacyId]);
    assert.deepEqual([row.quantity, row.available, row.auto_sold_out], [0, false, false]);

    const reservedId = await addProduct(db, { name: `${TOKEN} Legacy Reserved`, categoryId: cat, quantity: 2, reserved: 3 });
    assert.deepEqual(await setLegacyInventory(db, { productId: reservedId, quantity: 2, actorUserId: ADMIN }), { outcome: "blocked" });
    const farmerProduct = await addProduct(db, { ownerUserId: FARMER, name: `${TOKEN} Farmer Product`, categoryId: cat });
    assert.deepEqual(await setLegacyInventory(db, { productId: farmerProduct, quantity: 4, actorUserId: ADMIN }), { outcome: "not_legacy" });
    const archivedId = await addProduct(db, { name: `${TOKEN} Legacy Archived`, categoryId: cat, archivedAt: "2026-01-01T00:00:00Z" });
    assert.deepEqual(await setLegacyInventory(db, { productId: archivedId, quantity: 4, actorUserId: ADMIN }), { outcome: "archived" });
    assert.deepEqual(await setLegacyInventory(db, { productId: 999987, quantity: 4, actorUserId: ADMIN }), { outcome: "missing" });

    const rollbackId = await addProduct(db, { name: `${TOKEN} Legacy Rollback`, categoryId: cat, quantity: 2 });
    let inside = null;
    const fail = observing(db, async (tx, text, params) => {
      if (/INSERT\s+INTO\s+legacy_inventory_events/i.test(text)) {
        inside = await tx.queryOne("SELECT quantity,available FROM products WHERE id=$1", [rollbackId]);
        throw new Error("forced legacy inventory failure");
      }
      return tx.run(text, params);
    });
    before = releaseCount;
    await assert.rejects(setLegacyInventory(fail, { productId: rollbackId, quantity: 9, actorUserId: ADMIN }), /forced legacy inventory failure/);
    assert.equal(releaseCount - before, 1, "client released exactly once after inventory rollback");
    assert.deepEqual(inside, { quantity: 9, available: true });
    row = await db.queryOne("SELECT quantity,available FROM products WHERE id=$1", [rollbackId]);
    assert.deepEqual([row.quantity, row.available], [2, true]);
    assert.equal((await db.query("SELECT id FROM legacy_inventory_events WHERE product_id=$1", [rollbackId])).rows.length, 0);
    assert.equal((await auditRows(db, rollbackId, "product.inventory_changed")).length, 0);
    before = releaseCount;
    assert.equal((await setLegacyInventory(db, { productId: rollbackId, quantity: 9, actorUserId: ADMIN })).outcome, "updated");
    assert.equal(releaseCount - before, 1);
    assert.equal((await auditRows(db, rollbackId, "product.inventory_changed")).length, 1);

    const history = await getModerationHistory(db, rollbackId);
    const inventoryEntry = history.find((entry) => entry.event_type === "legacy_inventory" && entry.previous_status === "2");
    assert.ok(inventoryEntry);
    assert.deepEqual([inventoryEntry.previous_status, inventoryEntry.new_status], ["2", "9"]);
    assert.match(inventoryEntry.created_at, SQL_TEXT_RE);
  } finally {
    await db.close();
  }
});

test("4J postgres repo: admin product and notification reads", SKIP, async () => {
  const db = openDb();
  try {
    await seedUsers(db);
    const cat = await addCategory(db, { name: `${TOKEN} Read Cat` });
    const inactiveCat = await addCategory(db, { name: `${TOKEN} Read Inactive`, active: false });
    const prefix = `4jread${TOKEN}`.toLowerCase();
    const pending = await addProduct(db, { ownerUserId: FARMER, name: `${prefix} Pending`, categoryId: cat, approvalStatus: "pending", quantity: 3 });
    const approved = await addProduct(db, { ownerUserId: FARMER, name: `${prefix} Approved`, categoryId: cat, approvalStatus: "approved", quantity: 4 });
    const byFarm = await addProduct(db, { ownerUserId: FARMER, name: `${TOKEN} Farm Match`, categoryId: cat, approvalStatus: "pending", quantity: 5 });
    const listed = await listModerationProducts(db, { q: prefix, limit: 1, offset: 0 });
    assert.equal(listed.total, 2);
    assert.equal(listed.rows.length, 1);
    assert.equal(listed.rows[0].id, pending);
    assert.equal(listed.rows[0].attributes_json, "{}");
    assert.equal(listed.rows[0].available, 1);
    const page2 = await listModerationProducts(db, { q: prefix, limit: 1, offset: 1 });
    assert.equal(page2.rows[0].id, approved);
    const filtered = await listModerationProducts(db, { status: "pending", q: prefix, limit: 10, offset: 0 });
    assert.deepEqual(filtered.rows.map((row) => row.id), [pending]);
    const farmSearch = await listModerationProducts(db, { q: `${TOKEN.toLowerCase()} green`, limit: 10, offset: 0 });
    assert.ok(farmSearch.rows.some((row) => row.id === byFarm));
    const summary = Object.fromEntries(listed.summary.map((row) => [row.approval_status, row.count]));
    assert.ok(Object.values(summary).length >= 1 && Object.values(summary).every((count) => typeof count === "number"));
    const categories = await listModerationCategories(db);
    const readCat = categories.find((category) => category.name === `${TOKEN} Read Cat`);
    const readInactive = categories.find((category) => category.name === `${TOKEN} Read Inactive`);
    assert.equal(readCat.active, 1);
    assert.equal(readInactive.active, 0);
    assert.match(readCat.created_at, SQL_TEXT_RE);
    assert.equal(inactiveCat, readInactive.id);

    // Notification list reads.
    const jobPrefix = `${TOKEN}:4j:notif:`;
    const stamp = (deltaSeconds) => new Date(Date.UTC(2099, 11, 21) + (Date.now() % 86400000) + deltaSeconds * 1000).toISOString();
    const addJob = async (suffix, status, created) => db.queryOne(`INSERT INTO notification_delivery_jobs
      (user_id,subscription_id,event_key,event_type,audience,title,body,status,attempts,max_attempts,next_attempt_at,expires_at,created_at,updated_at)
      VALUES($1,NULL,$2,'order_confirmed','customer','Title','Body',$3,2,4,$4,$5,$6,$6) RETURNING id`,
    [CUSTOMER, `${jobPrefix}${suffix}`, status, created, created, created]);
    const pendingAt = stamp(0);
    const deliveredAt = stamp(2);
    const failedAt = stamp(1);
    const jobPending = (await addJob("pending", "pending", pendingAt)).id;
    const jobDelivered = (await addJob("delivered", "delivered", deliveredAt)).id;
    const jobFailed = (await addJob("failed", "failed", failedAt)).id;
    const jobs = await listNotificationJobs(db, { status: "all", orderId: null, limit: 100, offset: 0 });
    assert.ok(jobs.counts.some((row) => row.status === "failed"));
    const ours = jobs.rows.filter((row) => String(row.event_key).startsWith(jobPrefix));
    assert.deepEqual(ours.map((row) => row.id), [jobDelivered, jobFailed, jobPending]);
    assert.match(ours[0].next_attempt_at, SQL_TEXT_RE);
    assert.match(ours[0].created_at, SQL_TEXT_RE);
    assert.equal(ours[0].next_attempt_at, deliveredAt.slice(0, 19).replace("T", " "));
    assert.equal(ours[0].created_at, deliveredAt.slice(0, 19).replace("T", " "));
    const failedOnly = await listNotificationJobs(db, { status: "failed", orderId: null, limit: 100, offset: 0 });
    assert.ok(failedOnly.rows.length >= 1 && failedOnly.rows.every((row) => row.status === "failed"));
    assert.ok(failedOnly.rows.some((row) => row.id === jobFailed));
    assert.equal(failedOnly.rows.some((row) => row.id === jobPending), false);
    const limited = await listNotificationJobs(db, { status: "all", orderId: null, limit: 1, offset: 0 });
    assert.equal(limited.rows.length, 1);
    assert.equal(limited.rows[0].id, jobDelivered);
    const offset = await listNotificationJobs(db, { status: "all", orderId: null, limit: 1, offset: 1 });
    assert.equal(offset.rows[0].id, jobFailed);
    const missingOrder = await listNotificationJobs(db, { status: "all", orderId: 999999, limit: 100, offset: 0 });
    assert.equal(missingOrder.rows.length, 0);
    await db.run("DELETE FROM notification_delivery_jobs WHERE event_key LIKE $1", [`${jobPrefix}%`]);
  } finally {
    await db.close();
  }
});

test("4J postgres repo: audit listing and CSV export reads", SKIP, async () => {
  const db = openDb();
  try {
    await seedUsers(db);
    const today = new Date().toISOString().slice(0, 10);
    const nextDay = (offset) => { const day = new Date(`${today}T00:00:00Z`); day.setUTCDate(day.getUTCDate() + offset); return day.toISOString().slice(0, 10); };
    const action = `test4j${TOKEN.toLowerCase()}.audit`;
    const ids = [];
    for (let i = 0; i < 3; i += 1) {
      ids.push(await insertAdminAuditEvent(db, {
        actorUserId: ADMIN, action, entityType: `test4j${TOKEN.toLowerCase()}`, entityId: `audit-${i}`,
        metadata: { email: "private@example.test", password: "secret", step: i, approved: true },
        requestId: `req-4j-${TOKEN}-${i}000`,
      }));
    }
    await insertAdminAuditEvent(db, { actorUserId: ADMIN, action: `${action}.other`, entityType: `test4j${TOKEN.toLowerCase()}`, entityId: "other", metadata: { step: 9 } });
    const oldId = crypto.randomUUID();
    await db.run(`INSERT INTO admin_activity_events(event_id,actor_user_id,actor_role,action,entity_type,entity_id,metadata_json,created_at)
      VALUES($1,$2,'admin',$3,$4,'old-row','{"step":99}','2000-01-01T00:00:00Z')`, [oldId, ADMIN, action, `test4j${TOKEN.toLowerCase()}`]);

    const listed = await listAdminAuditEvents(db, { start: `${today} 00:00:00`, end: `${nextDay(1)} 00:00:00`, action, entityType: `test4j${TOKEN.toLowerCase()}`, limit: 2, offset: 0 });
    assert.equal(listed.total, 3);
    assert.equal(listed.events.length, 2);
    assert.equal(listed.events[0].event_id, ids[2]);
    assert.equal(listed.events[1].event_id, ids[1]);
    assert.equal(listed.events[0].metadata_json, undefined);
    assert.deepEqual(listed.events[0].metadata, { step: 2, approved: true });
    assert.equal(listed.events[0].actor_user_id, ADMIN);
    assert.equal(listed.events[0].request_id, `req-4j-${TOKEN}-2000`);
    assert.match(listed.events[0].created_at, SQL_TEXT_RE);
    assert.equal(listed.events.some((event) => event.event_id === oldId), false);
    const page2 = await listAdminAuditEvents(db, { start: `${today} 00:00:00`, end: `${nextDay(1)} 00:00:00`, action, entityType: `test4j${TOKEN.toLowerCase()}`, limit: 2, offset: 2 });
    assert.deepEqual(page2.events.map((event) => event.event_id), [ids[0]]);
    const wrongEntity = await listAdminAuditEvents(db, { start: `${today} 00:00:00`, end: `${nextDay(1)} 00:00:00`, action, entityType: "other-entity", limit: 10, offset: 0 });
    assert.equal(wrongEntity.total, 0);

    const exported = await exportAdminAuditEvents(db, { start: `${today} 00:00:00`, end: `${nextDay(1)} 00:00:00`, limit: 5001 });
    const exportedRow = exported.find((row) => row.event_id === ids[2]);
    assert.ok(exportedRow);
    assert.equal(typeof exportedRow.metadata_json, "string");
    assert.deepEqual(JSON.parse(exportedRow.metadata_json), { step: 2, approved: true });
    assert.match(exportedRow.created_at, SQL_TEXT_RE);
    assert.deepEqual(Object.keys(exportedRow), ["event_id", "actor_user_id", "actor_role", "action", "entity_type", "entity_id", "request_id", "metadata_json", "created_at"]);
    assert.equal(exported.some((row) => row.event_id === oldId), false, "range excludes old rows");
    await assert.rejects(db.run("UPDATE admin_activity_events SET action='changed' WHERE event_id=$1", [ids[0]]), /immutable/);
    await assert.rejects(db.run("DELETE FROM admin_activity_events WHERE event_id=$1", [ids[0]]), /immutable/);
  } finally {
    await db.close();
  }
});

test("4J postgres repo: coupon CRUD, filters, timestamps and write rollback", SKIP, async () => {
  const db = openDb();
  try {
    await seedUsers(db);
    const activeCat = await addCategory(db, { name: `${TOKEN} Coupon Active Cat` });
    const inactiveCat = await addCategory(db, { name: `${TOKEN} Coupon Inactive Cat`, active: false });
    const p1 = await addProduct(db, { ownerUserId: FARMER, name: `${TOKEN} Coupon Product 1`, categoryId: activeCat });
    const p2 = await addProduct(db, { ownerUserId: FARMER, name: `${TOKEN} Coupon Product 2`, categoryId: activeCat });
    const options = await listCouponOptions(db);
    assert.ok(options.farmers.some((farmer) => Number(farmer.id) === FARMER && farmer.name === `${TOKEN} Green Farm`));
    assert.ok(options.categories.some((category) => Number(category.id) === activeCat));
    assert.equal(options.categories.some((category) => Number(category.id) === inactiveCat), false);

    const codePrefix = `J4${TOKEN}`;
    const input = {
      code: `${codePrefix}01`.toLowerCase(), discountType: "percentage", value: 1000, minimumSubtotalMinor: 0, maximumDiscountMinor: null,
      maxRedemptions: null, maxRedemptionsPerUser: 1, farmerUserId: null, startsAt: null, expiresAt: null,
      active: true, productIds: [p1], categoryIds: [activeCat],
    };
    let before = releaseCount;
    const created = await createCoupon(db, { input, actorUserId: ADMIN, requestId: `req-4j-${TOKEN}-c0001` });
    assert.equal(releaseCount - before, 1, "client released exactly once after coupon create");
    assert.equal(created.code, `${codePrefix}01`);
    assert.equal(created.active, true);
    assert.deepEqual(created.productIds, [p1]);
    assert.deepEqual(created.categoryIds, [activeCat]);
    assert.deepEqual(created.usage, { reserved: 0, consumed: 0, total: 0 });
    assert.equal(created.farmerName, null);
    assert.equal(created.startsAt, null);
    const couponId = created.id;
    let row = await db.queryOne("SELECT * FROM coupons WHERE id=$1", [couponId]);
    assert.equal(row.normalized_code, `${codePrefix}01`);
    assert.equal(row.active, true);
    let events = await auditRows(db, couponId, "coupon.created");
    assert.equal(events.length, 1);
    assert.equal(events[0].actor_user_id, ADMIN);
    assert.equal(events[0].request_id, `req-4j-${TOKEN}-c0001`);
    assert.deepEqual(events[0].metadata_json, { discountType: "percentage", active: true });
    await assert.rejects(createCoupon(db, { input, actorUserId: ADMIN }), (error) => error.code === "23505");
    const invalid = [
      [{ ...input, code: "bad code" }, /Code must be/],
      [{ ...input, code: `${codePrefix}20`, categoryIds: [inactiveCat] }, /restricted categories are missing or inactive/],
      [{ ...input, code: `${codePrefix}21`, productIds: [999987] }, /restricted products do not exist/],
      [{ ...input, code: `${codePrefix}22`, farmerUserId: CUSTOMER }, /Choose an active, approved farmer/],
      [{ ...input, code: `${codePrefix}23`, startsAt: "2026-12-21T00:00:00Z", expiresAt: "2026-12-21T00:00:00Z" }, /Expiry must be later/],
      [{ ...input, code: `${codePrefix}24`, extra: true }, /unsupported fields/],
    ];
    for (const [bad, pattern] of invalid) {
      await assert.rejects(createCoupon(db, { input: bad, actorUserId: ADMIN }), (error) => error.code === "COUPON_VALIDATION" && pattern.test(error.message));
    }
    assert.equal(Number((await db.queryOne("SELECT COUNT(*)::int AS n FROM coupons WHERE normalized_code LIKE $1", [`${codePrefix}%`])).n), 1);

    before = releaseCount;
    const updated = await updateCoupon(db, {
      couponId,
      input: { value: 2500, active: false, productIds: [p2], categoryIds: [], farmerUserId: FARMER, startsAt: "2026-12-20T00:00:00Z", expiresAt: "2026-12-22T00:00:00Z" },
      actorUserId: ADMIN, requestId: `req-4j-${TOKEN}-c0002`,
    });
    assert.equal(releaseCount - before, 1);
    assert.equal(updated.outcome, "updated");
    assert.equal(updated.coupon.value, 2500);
    assert.equal(updated.coupon.active, false);
    assert.equal(updated.coupon.farmerName, `${TOKEN} Green Farm`);
    assert.equal(updated.coupon.startsAt, "2026-12-20 00:00:00");
    assert.equal(updated.coupon.expiresAt, "2026-12-22 00:00:00");
    assert.deepEqual(updated.coupon.productIds, [p2]);
    assert.deepEqual(updated.coupon.categoryIds, []);
    row = await db.queryOne("SELECT * FROM coupons WHERE id=$1", [couponId]);
    assert.deepEqual([row.value, row.active, row.farmer_user_id], [2500, false, FARMER]);
    assert.equal(utcMs(row.starts_at), Date.parse("2026-12-20T00:00:00Z"));
    assert.equal(utcMs(row.expires_at), Date.parse("2026-12-22T00:00:00Z"));
    assert.deepEqual((await db.query("SELECT product_id FROM coupon_products WHERE coupon_id=$1", [couponId])).rows.map((entry) => entry.product_id), [p2]);
    assert.equal((await db.query("SELECT category_id FROM coupon_categories WHERE coupon_id=$1", [couponId])).rows.length, 0);
    events = await auditRows(db, couponId, "coupon.updated");
    assert.equal(events.length, 1);
    assert.deepEqual(events[0].metadata_json, { discountType: "percentage", active: false });
    assert.deepEqual(await updateCoupon(db, { couponId: 999987, input: { value: 100 }, actorUserId: ADMIN }), { outcome: "missing" });

    const base = { ...input, productIds: [], categoryIds: [], farmerUserId: null };
    await createCoupon(db, { input: { ...base, code: `${codePrefix}A`, value: 500, expiresAt: "2099-01-01T00:00:00Z" }, actorUserId: ADMIN });
    await createCoupon(db, { input: { ...base, code: `${codePrefix}S`, value: 500, startsAt: "2099-01-01T00:00:00Z", expiresAt: "2099-02-01T00:00:00Z" }, actorUserId: ADMIN });
    await createCoupon(db, { input: { ...base, code: `${codePrefix}I`, value: 500, active: false }, actorUserId: ADMIN });
    await createCoupon(db, { input: { ...base, code: `${codePrefix}E`, value: 500, startsAt: "2000-01-01T00:00:00Z", expiresAt: "2000-02-01T00:00:00Z" }, actorUserId: ADMIN });
    const toArchive = await createCoupon(db, { input: { ...base, code: `${codePrefix}R`, value: 500 }, actorUserId: ADMIN });

    const q = codePrefix.toLowerCase();
    const listed = await listCoupons(db, { query: q, status: "", limit: 200, offset: 0 });
    assert.equal(listed.pagination.total, 6);
    assert.equal(listed.coupons.length, 6);
    const byStatus = async (status) => (await listCoupons(db, { query: q, status, limit: 200, offset: 0 })).coupons.map((coupon) => coupon.code).sort();
    assert.deepEqual(await byStatus("active"), [`${codePrefix}A`, `${codePrefix}R`].sort());
    assert.deepEqual(await byStatus("scheduled"), [`${codePrefix}S`]);
    assert.deepEqual(await byStatus("inactive"), [`${codePrefix}01`, `${codePrefix}I`].sort());
    assert.deepEqual(await byStatus("expired"), [`${codePrefix}E`]);
    const paged = await listCoupons(db, { query: q, status: "", limit: 2, offset: 0 });
    assert.equal(paged.coupons.length, 2);
    assert.equal(paged.pagination.total, 6);
    assert.equal(paged.pagination.hasMore, true);
    const lastPage = await listCoupons(db, { query: q, status: "", limit: 2, offset: 4 });
    assert.equal(lastPage.coupons.length, 2);
    assert.equal(lastPage.pagination.hasMore, false);
    const lowercase = await listCoupons(db, { query: `${codePrefix}01`.toLowerCase(), status: "", limit: 200, offset: 0 });
    assert.deepEqual(lowercase.coupons.map((coupon) => coupon.code), [`${codePrefix}01`]);

    before = releaseCount;
    assert.equal(await archiveCoupon(db, { couponId: toArchive.id, actorUserId: ADMIN, requestId: `req-4j-${TOKEN}-c0003` }), true);
    assert.equal(releaseCount - before, 1);
    row = await db.queryOne("SELECT active,archived_at FROM coupons WHERE id=$1", [toArchive.id]);
    assert.equal(row.active, false);
    assert.match(row.archived_at, SQL_TEXT_RE);
    events = await auditRows(db, toArchive.id, "coupon.archived");
    assert.equal(events.length, 1);
    assert.deepEqual(events[0].metadata_json, {});
    assert.equal(await archiveCoupon(db, { couponId: toArchive.id, actorUserId: ADMIN }), false);
    assert.equal((await auditRows(db, toArchive.id, "coupon.archived")).length, 1);
    assert.deepEqual(await updateCoupon(db, { couponId: toArchive.id, input: { value: 300 }, actorUserId: ADMIN }), { outcome: "missing" });
    assert.deepEqual(await byStatus("archived"), [`${codePrefix}R`]);

    // Audit failure after the coupon + restriction inserts rolls back the whole create.
    const rollbackCode = `${codePrefix}Z`;
    const restrictionCounts = async () => ({
      products: (await db.query("SELECT coupon_id FROM coupon_products WHERE product_id=$1", [p1])).rows.length,
      categories: (await db.query("SELECT coupon_id FROM coupon_categories WHERE category_id=$1", [activeCat])).rows.length,
    });
    const beforeRestrictions = await restrictionCounts();
    let insideCreate = null;
    const failCreate = observing(db, async (tx, text, params) => {
      if (/INSERT\s+INTO\s+admin_activity_events/i.test(text)) {
        insideCreate = {
          coupon: await tx.queryOne("SELECT id,active FROM coupons WHERE normalized_code=$1", [rollbackCode]),
          products: (await tx.query("SELECT product_id FROM coupon_products WHERE coupon_id=(SELECT id FROM coupons WHERE normalized_code=$1)", [rollbackCode])).rows,
          categories: (await tx.query("SELECT category_id FROM coupon_categories WHERE coupon_id=(SELECT id FROM coupons WHERE normalized_code=$1)", [rollbackCode])).rows,
        };
        throw new Error("forced coupon create audit failure");
      }
      return tx.run(text, params);
    });
    before = releaseCount;
    await assert.rejects(createCoupon(failCreate, { input: { ...base, code: rollbackCode, productIds: [p1], categoryIds: [activeCat] }, actorUserId: ADMIN }), /forced coupon create audit failure/);
    assert.equal(releaseCount - before, 1, "client released once after coupon create rollback");
    assert.equal(insideCreate.coupon.active, true);
    assert.deepEqual(insideCreate.products, [{ product_id: p1 }]);
    assert.deepEqual(insideCreate.categories, [{ category_id: activeCat }]);
    assert.equal((await db.query("SELECT id FROM coupons WHERE normalized_code=$1", [rollbackCode])).rows.length, 0);
    assert.deepEqual(await restrictionCounts(), beforeRestrictions);
    assert.equal((await auditRows(db, (await db.queryOne("SELECT id FROM coupons WHERE normalized_code=$1", [`${codePrefix}01`])).id, "coupon.created")).length, 1);
    assert.deepEqual((await db.query("SELECT product_id FROM coupon_products WHERE coupon_id=$1", [couponId])).rows.map((entry) => entry.product_id), [p2]);
    assert.equal((await db.query("SELECT coupon_id FROM coupon_categories WHERE coupon_id=$1", [couponId])).rows.length, 0);

    // Update audit failure after UPDATE + restriction replacement restores state.
    let insideUpdate = null;
    const failUpdate = observing(db, async (tx, text, params) => {
      if (/INSERT\s+INTO\s+admin_activity_events/i.test(text)) {
        insideUpdate = {
          coupon: await tx.queryOne("SELECT value,active FROM coupons WHERE id=$1", [couponId]),
          products: (await tx.query("SELECT product_id FROM coupon_products WHERE coupon_id=$1", [couponId])).rows,
        };
        throw new Error("forced coupon update audit failure");
      }
      return tx.run(text, params);
    });
    before = releaseCount;
    await assert.rejects(updateCoupon(failUpdate, { couponId, input: { value: 4800, active: true, productIds: [p1], categoryIds: [activeCat] }, actorUserId: ADMIN }), /forced coupon update audit failure/);
    assert.equal(releaseCount - before, 1);
    assert.deepEqual(insideUpdate, { coupon: { value: 4800, active: true }, products: [{ product_id: p1 }] });
    row = await db.queryOne("SELECT value,active FROM coupons WHERE id=$1", [couponId]);
    assert.deepEqual([row.value, row.active], [2500, false]);
    assert.deepEqual((await db.query("SELECT product_id FROM coupon_products WHERE coupon_id=$1", [couponId])).rows.map((entry) => entry.product_id), [p2]);
    assert.equal((await auditRows(db, couponId, "coupon.updated")).length, 1, "no second updated audit row after rollback");

    // Archive audit failure after UPDATE restores active state.
    let insideArchive = null;
    const failArchive = observing(db, async (tx, text, params) => {
      if (/INSERT\s+INTO\s+admin_activity_events/i.test(text)) {
        insideArchive = await tx.queryOne("SELECT active,archived_at FROM coupons WHERE id=$1", [toArchive.id]);
        throw new Error("forced coupon archive audit failure");
      }
      return tx.run(text, params);
    });
    // Use the active coupon created above for archive rollback.
    before = releaseCount;
    await assert.rejects(archiveCoupon(failArchive, { couponId, actorUserId: ADMIN }), /forced coupon archive audit failure/);
    assert.equal(releaseCount - before, 1);
    assert.equal(insideArchive.active, false);
    assert.match(insideArchive.archived_at, SQL_TEXT_RE);
    row = await db.queryOne("SELECT active,archived_at FROM coupons WHERE id=$1", [couponId]);
    assert.deepEqual([row.active, row.archived_at], [false, null]);
    assert.equal((await auditRows(db, couponId, "coupon.archived")).length, 0);
    before = releaseCount;
    assert.equal(await archiveCoupon(db, { couponId, actorUserId: ADMIN }), true);
    assert.equal(releaseCount - before, 1);
    assert.equal((await auditRows(db, couponId, "coupon.archived")).length, 1);
  } finally {
    await db.close();
  }
});

test("4J postgres repo: coupon concurrency keeps one audit per committed mutation", SKIP, async () => {
  const db = openDb();
  try {
    await seedUsers(db);
    const cat = await addCategory(db, { name: `${TOKEN} Coupon Race Cat` });
    const p1 = await addProduct(db, { ownerUserId: FARMER, name: `${TOKEN} Coupon Race P1`, categoryId: cat });
    const p2 = await addProduct(db, { ownerUserId: FARMER, name: `${TOKEN} Coupon Race P2`, categoryId: cat });
    const base = {
      discountType: "percentage", value: 1000, minimumSubtotalMinor: 0, maximumDiscountMinor: null, maxRedemptions: null,
      maxRedemptionsPerUser: 1, farmerUserId: null, startsAt: null, expiresAt: null, active: true, categoryIds: [],
    };
    const prefix = `J5${TOKEN}`;
    {
      // Concurrent duplicate create: one succeeds, one unique violation, one audit row.
      const dupInput = { ...base, code: `${prefix}D`, productIds: [p1] };
      let before = releaseCount;
      const results = await Promise.allSettled([
        createCoupon(db, { input: dupInput, actorUserId: ADMIN }),
        createCoupon(db, { input: dupInput, actorUserId: ADMIN2 }),
      ]);
      assert.equal(releaseCount - before, 2, "each concurrent create released one client");
      assert.equal(results.filter((item) => item.status === "fulfilled").length, 1);
      assert.equal(results.filter((item) => item.status === "rejected").length, 1);
      const rejected = results.find((item) => item.status === "rejected");
      assert.equal(rejected.reason.code, "23505");
      const dupRow = await db.queryOne("SELECT id FROM coupons WHERE normalized_code=$1", [`${prefix}D`]);
      assert.ok(dupRow);
      assert.equal((await auditRows(db, dupRow.id, "coupon.created")).length, 1);
      assert.equal((await db.query("SELECT id FROM coupons WHERE normalized_code=$1", [`${prefix}D`])).rows.length, 1);

      // Concurrent update and archive: archive always wins; any committed update has its audit.
      for (let round = 0; round < 3; round += 1) {
        const target = await createCoupon(db, { input: { ...base, code: `${prefix}U${round}`, productIds: [p1] }, actorUserId: ADMIN });
        before = releaseCount;
        const [updateSettled, archiveSettled] = await Promise.all([
          updateCoupon(db, { couponId: target.id, input: { value: 3300, productIds: [p2] }, actorUserId: ADMIN }),
          archiveCoupon(db, { couponId: target.id, actorUserId: ADMIN2 }),
        ]);
        assert.equal(releaseCount - before, 2, "each concurrent transaction released one client");
        assert.equal(archiveSettled, true);
        const row = await db.queryOne("SELECT active,value FROM coupons WHERE id=$1", [target.id]);
        assert.equal(row.active, false);
        const updatedAudits = await auditRows(db, target.id, "coupon.updated");
        const archivedAudits = await auditRows(db, target.id, "coupon.archived");
        assert.equal(archivedAudits.length, 1);
        assert.ok(["updated", "missing"].includes(updateSettled.outcome));
        assert.equal(updatedAudits.length, updateSettled.outcome === "updated" ? 1 : 0);
        const restricted = (await db.query("SELECT product_id FROM coupon_products WHERE coupon_id=$1", [target.id])).rows.map((entry) => entry.product_id);
        assert.deepEqual(restricted, [updateSettled.outcome === "updated" ? p2 : p1]);
      }
    }
  } finally {
    await db.close();
  }
});
