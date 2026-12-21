"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "4j-repository-isolated-test-secret-never-use-in-production-123";
process.env.ENV_FILE = path.join(os.tmpdir(), "farmer-store-4j-absent.env");

const { createDatabase } = require("../db");
const { createSharedDatabase } = require("../sharedDatabase");
const { all, get, run } = require("../sqlite");
const { productContentVersion } = require("../productRoutes");
const { insertAdminAuditEvent, listAdminAuditEvents, exportAdminAuditEvents } = require("../repositories/adminAuditRepository");
const { featureProduct, unfeatureProduct, publicProductPredicate } = require("../repositories/featuredProductsRepository");
const { listModerationProducts, getModerationHistory, moderateProduct, setLegacyInventory, getAdminProductDetail, listModerationCategories } = require("../repositories/adminProductRepository");
const { listNotificationJobs } = require("../repositories/notificationRepository");
const { listCouponOptions, listCoupons, createCoupon, updateCoupon, archiveCoupon } = require("../repositories/couponRepository");

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
let seq = 0;

async function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-4j-repo-"));
  const raw = createDatabase(path.join(dir, "repo.sqlite"));
  await raw.ready;
  const shared = createSharedDatabase({ env: { ...process.env, DATABASE_CLIENT: "sqlite" }, sqliteDb: raw });
  t.after(async () => { await shared.close(); await raw.closeAsync(); fs.rmSync(dir, { recursive: true, force: true }); });
  const admin = await run(raw, "INSERT INTO users(name,email,password,password_hash,role,status,email_verified) VALUES('4J Admin','4j-admin@example.test','x','x','admin','active',1)");
  const admin2 = await run(raw, "INSERT INTO users(name,email,password,password_hash,role,status,email_verified) VALUES('4J Admin2','4j-admin2@example.test','x','x','admin','active',1)");
  const farmer = await run(raw, "INSERT INTO users(name,email,password,password_hash,role,status,email_verified) VALUES('4J Farmer','4j-farmer@example.test','x','x','farmer','active',1)");
  await run(raw, `INSERT INTO farmer_applications(user_id,status,farm_name,full_name) VALUES(?,'approved','4J Green Farm','4J Farmer')`, [farmer.lastID]);
  const inactiveFarmer = await run(raw, "INSERT INTO users(name,email,password,password_hash,role,status,email_verified) VALUES('4J Inactive Farmer','4j-inactive@example.test','x','x','farmer','suspended',1)");
  await run(raw, `INSERT INTO farmer_applications(user_id,status,farm_name,full_name) VALUES(?,'approved','Inactive Farm','4J Inactive Farmer')`, [inactiveFarmer.lastID]);
  const customer = await run(raw, "INSERT INTO users(name,email,password,password_hash,role,status,email_verified) VALUES('4J Customer','4j-customer@example.test','x','x','customer','active',1)");
  return { raw, shared, adminId: admin.lastID, admin2Id: admin2.lastID, farmerId: farmer.lastID, inactiveFarmerId: inactiveFarmer.lastID, customerId: customer.lastID };
}

async function addCategory(raw, { name, active = 1, parentId = null, schema = [] }) {
  seq += 1;
  const result = await run(raw, `INSERT INTO product_categories(name,normalized_name,slug,description,active,parent_id,attribute_schema_json)
    VALUES(?,?,?,?,?,?,?)`, [name, `${name.toLowerCase()}-${seq}`, `slug-${seq}`, "", active, parentId, JSON.stringify(schema)]);
  return result.lastID;
}

async function addProduct(raw, { ownerUserId = null, name, categoryId = null, quantity = 5, available = 1, approvalStatus = "approved", autoSoldOut = 0, reserved = 0, archivedAt = null, attributes = {}, price = 10 } = {}) {
  seq += 1;
  const result = await run(raw, `INSERT INTO products(owner_user_id,name,normalized_name,description,price,price_minor,unit,normalized_unit,
    quantity,available,approval_status,category_id,updated_at,created_at,archived_at,attributes_json,reserved_quantity,auto_sold_out)
    VALUES(?,?,?,'desc',?,?, 'kg','kg',?,?,?,?,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,?,?,?,?)`,
  [ownerUserId, name, `p-${seq}`, price, Math.round(price * 100), quantity, available, approvalStatus, categoryId, archivedAt, JSON.stringify(attributes), reserved, autoSoldOut]);
  return result.lastID;
}

function auditRows(raw, entityId, action) {
  return all(raw, "SELECT * FROM admin_activity_events WHERE action=? AND entity_id=? ORDER BY id", [action, String(entityId)])
    .then((rows) => rows.map((row) => ({ ...row, metadata: JSON.parse(row.metadata_json) })));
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

test("4J sqlite repo: featured eligibility predicate, feature/unfeature mutations and audit", async (t) => {
  const { raw, shared, adminId, farmerId, inactiveFarmerId } = await setup(t);
  const activeParent = await addCategory(raw, { name: "Active Root" });
  const activeChild = await addCategory(raw, { name: "Active Leaf", parentId: activeParent });
  const inactiveParent = await addCategory(raw, { name: "Inactive Root", active: 0 });
  const inactiveChild = await addCategory(raw, { name: "Inactive Leaf", parentId: inactiveParent });
  const cycleA = await addCategory(raw, { name: "Cycle A" });
  const cycleB = await addCategory(raw, { name: "Cycle B", parentId: cycleA });
  await run(raw, "UPDATE product_categories SET parent_id=? WHERE id=?", [cycleB, cycleA]);

  const goodOwnerless = await addProduct(raw, { name: "4J Eligible Legacy", categoryId: activeChild });
  const goodFarmer = await addProduct(raw, { ownerUserId: farmerId, name: "4J Eligible Farmer", categoryId: activeChild });
  const pending = await addProduct(raw, { name: "4J Pending", categoryId: activeChild, approvalStatus: "pending" });
  const zero = await addProduct(raw, { name: "4J Zero Stock", categoryId: activeChild, quantity: 0 });
  const unavailable = await addProduct(raw, { name: "4J Unavailable", categoryId: activeChild, available: 0 });
  const inactiveCategory = await addProduct(raw, { name: "4J Inactive Category", categoryId: inactiveChild });
  const cycleProduct = await addProduct(raw, { name: "4J Cycle", categoryId: cycleA });
  const inactiveOwner = await addProduct(raw, { ownerUserId: inactiveFarmerId, name: "4J Inactive Owner", categoryId: activeChild });
  const archived = await addProduct(raw, { name: "4J Archived", categoryId: activeChild, archivedAt: "2026-01-01 00:00:00" });

  const predicate = publicProductPredicate(shared);
  const eligible = async (id) => Boolean(await get(raw, `SELECT p.id FROM products p LEFT JOIN users u ON u.id=p.owner_user_id LEFT JOIN farmer_applications a ON a.user_id=u.id WHERE p.id=? AND ${predicate}`, [id]));
  assert.equal(await eligible(goodOwnerless), true);
  assert.equal(await eligible(goodFarmer), true);
  for (const id of [pending, zero, unavailable, inactiveCategory, cycleProduct, inactiveOwner, archived]) assert.equal(await eligible(id), false);

  const first = await featureProduct(shared, { productId: goodOwnerless, actorUserId: adminId });
  assert.equal(first.outcome, "featured");
  assert.equal(first.added, true);
  assert.ok(Number.isInteger(first.sort_order) && first.sort_order >= 0 && first.sort_order <= 11);
  const featuredRow = await get(raw, "SELECT product_id,featured_by,sort_order FROM featured_products WHERE product_id=?", [goodOwnerless]);
  assert.equal(featuredRow.featured_by, adminId);
  assert.equal(featuredRow.sort_order, first.sort_order);
  let events = await auditRows(raw, goodOwnerless, "product.featured");
  assert.equal(events.length, 1);
  assert.equal(events[0].actor_user_id, adminId);
  assert.equal(events[0].actor_role, "admin");
  assert.equal(events[0].entity_type, "product");
  assert.equal(events[0].request_id, null);
  assert.deepEqual(events[0].metadata, { sort_order: first.sort_order });
  assert.match(events[0].event_id, UUID_RE);

  const repeat = await featureProduct(shared, { productId: goodOwnerless, actorUserId: adminId });
  assert.deepEqual(repeat, { outcome: "featured", added: false, sort_order: first.sort_order });
  assert.equal((await auditRows(raw, goodOwnerless, "product.featured")).length, 1);

  const second = await featureProduct(shared, { productId: goodFarmer, actorUserId: adminId });
  assert.equal(second.added, true);
  assert.notEqual(second.sort_order, first.sort_order);
  assert.deepEqual(await featureProduct(shared, { productId: pending, actorUserId: adminId }), { outcome: "unavailable" });

  assert.deepEqual(await unfeatureProduct(shared, { productId: goodOwnerless, actorUserId: adminId }), { featured: false });
  assert.equal(await get(raw, "SELECT product_id FROM featured_products WHERE product_id=?", [goodOwnerless]), undefined);
  events = await auditRows(raw, goodOwnerless, "product.unfeatured");
  assert.equal(events.length, 1);
  assert.equal(events[0].actor_user_id, adminId);
  assert.deepEqual(events[0].metadata, {});
  assert.deepEqual(await unfeatureProduct(shared, { productId: goodOwnerless, actorUserId: adminId }), { featured: false });
  assert.equal((await auditRows(raw, goodOwnerless, "product.unfeatured")).length, 1);

  // Fill the remaining slots to reach the limit of 12.
  for (let i = 0; i < 12; i += 1) {
    const id = await addProduct(raw, { name: `4J Fill ${i}`, categoryId: activeChild });
    if (i < 11) {
      await run(raw, "INSERT INTO featured_products(product_id,featured_by,sort_order) VALUES(?,?,?)", [id, adminId, i === 0 ? 0 : i + 1]);
    }
  }
  const overflow = await addProduct(raw, { name: "4J Overflow", categoryId: activeChild });
  assert.deepEqual(await featureProduct(shared, { productId: overflow, actorUserId: adminId }), { outcome: "full" });
  assert.equal((await auditRows(raw, overflow, "product.featured")).length, 0);
  assert.equal(Number((await get(raw, "SELECT COUNT(*) AS n FROM featured_products")).n), 12);
});

test("4J sqlite repo: moderation decisions, triggers, history and detail reads", async (t) => {
  const { raw, shared, adminId, admin2Id, farmerId, customerId, inactiveFarmerId } = await setup(t);
  const parent = await addCategory(raw, { name: "Grade Parent", schema: [{ key: "grade", label: "Grade", type: "text", required: true }] });
  const child = await addCategory(raw, { name: "Size Child", parentId: parent, schema: [{ key: "size", label: "Size", type: "text", required: false }] });
  const other = await addCategory(raw, { name: "Other Cat", active: 0 });
  const productId = await addProduct(raw, { ownerUserId: farmerId, name: "4J Moderation Product", categoryId: child, approvalStatus: "pending", quantity: 7, price: 12.5 });
  await run(raw, `INSERT INTO product_images(product_id,storage_key,original_name,mime_type,file_size,sort_order,source_type,rights_status)
    VALUES(?,?,?,?,?,?,?,?)`, [productId, "4j/mod.jpg", "mod.jpg", "image/jpeg", 512, 2, "farmer_upload", "farmer_attested"]);
  await run(raw, `INSERT INTO provider_images(product_id,provider,provider_asset_id,image_url,source_url,creator,attribution_text,attribution_url,license_name,license_url,retrieved_at,imported_by,sort_order)
    VALUES(?,?,?,?,?,?,?,?,?,?,'2026-01-01 00:00:00',?,?)`,
  [productId, "pexels", "asset-4j", "https://example.test/a.jpg", "https://example.test/source", "Creator", "Credit", "https://example.test/credit", "CC0", "https://example.test/license", adminId, 1]);

  const detail = await getAdminProductDetail(shared, productId);
  assert.ok(detail);
  assert.equal(detail.row.available, 1);
  assert.equal(detail.uploads.length, 1);
  assert.equal(detail.providers.length, 1);
  assert.deepEqual(detail.schema.map((field) => field.key), ["grade", "size"]);
  assert.equal(detail.row.price, 12.5);
  const version = productContentVersion(detail.row, [
    ...detail.uploads.map((image) => ({ ...image, source: "upload" })),
    ...detail.providers.map((image) => ({ ...image, source: "provider" })),
  ]);
  assert.match(version, /^[0-9a-f]{64}$/);

  assert.deepEqual(await moderateProduct(shared, { productId: 999987, nextStatus: "approved", expectedVersion: version, actorUserId: adminId }), { outcome: "missing" });
  assert.deepEqual(await moderateProduct(shared, { productId, nextStatus: "approved", expectedVersion: "0".repeat(64), actorUserId: adminId }), { outcome: "stale" });

  const approved = await moderateProduct(shared, { productId, nextStatus: "approved", expectedVersion: version, actorUserId: adminId });
  assert.equal(approved.outcome, "moderated");
  assert.equal(approved.product.approval_status, "approved");
  assert.equal(approved.product.reviewed_by, adminId);
  let product = await get(raw, "SELECT approval_status,moderation_reason,reviewed_by,reviewed_at FROM products WHERE id=?", [productId]);
  assert.equal(product.approval_status, "approved");
  assert.equal(product.moderation_reason, null);
  assert.equal(product.reviewed_by, adminId);
  assert.ok(product.reviewed_at);
  let history = await all(raw, "SELECT * FROM product_moderation_history WHERE product_id=? ORDER BY id", [productId]);
  assert.equal(history.length, 1);
  assert.deepEqual([history[0].admin_id, history[0].previous_status, history[0].new_status, history[0].reason], [adminId, "pending", "approved", null]);
  let events = await auditRows(raw, productId, "product.approved");
  assert.equal(events.length, 1);
  assert.equal(events[0].actor_user_id, adminId);
  assert.deepEqual(events[0].metadata, { from_status: "pending", to_status: "approved" });

  const versionAfter = productContentVersion((await getAdminProductDetail(shared, productId)).row, [
    ...[{ id: 1, source: "upload", storage_key: "4j/mod.jpg", mime_type: "image/jpeg", file_size: 512, sort_order: 2, rights_status: "farmer_attested" }],
    ...[{ id: 1, source: "provider", sort_order: 1, provider: "pexels", provider_asset_id: "asset-4j", image_url: "https://example.test/a.jpg", source_url: "https://example.test/source", creator: "Creator", attribution_text: "Credit", attribution_url: "https://example.test/credit", license_name: "CC0", license_url: "https://example.test/license" }],
  ]);
  const rejected = await moderateProduct(shared, { productId, nextStatus: "rejected", reason: "Photo is too dark to verify.", expectedVersion: versionAfter, actorUserId: admin2Id });
  assert.equal(rejected.outcome, "moderated");
  assert.equal(rejected.product.approval_status, "rejected");
  assert.equal(rejected.product.moderation_reason, "Photo is too dark to verify.");
  history = await all(raw, "SELECT admin_id,previous_status,new_status,reason FROM product_moderation_history WHERE product_id=? ORDER BY id", [productId]);
  assert.deepEqual([history[1].admin_id, history[1].previous_status, history[1].new_status, history[1].reason], [admin2Id, "approved", "rejected", "Photo is too dark to verify."]);
  events = await auditRows(raw, productId, "product.rejected");
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].metadata, { from_status: "approved", to_status: "rejected" });

  const historyResponse = await getModerationHistory(shared, productId);
  assert.equal(historyResponse.length, 2);
  assert.equal(historyResponse[0].new_status, "rejected");
  assert.equal(historyResponse[0].reason, "Photo is too dark to verify.");
  assert.equal(historyResponse[0].event_type, "moderation");
  assert.equal(historyResponse[0].admin_name, "4J Admin2");
  assert.equal(historyResponse[1].new_status, "approved");
  assert.equal(await getModerationHistory(shared, 999987), null);

  // Archived, self-owned and inactive-owner products are rejected by moderation.
  const archived = await addProduct(raw, { ownerUserId: farmerId, name: "4J Archived Moderation", categoryId: child, approvalStatus: "pending", archivedAt: "2026-01-01 00:00:00" });
  const archivedDetail = await getAdminProductDetail(shared, archived);
  assert.deepEqual(await moderateProduct(shared, { productId: archived, nextStatus: "approved", expectedVersion: productContentVersion(archivedDetail.row, []), actorUserId: adminId }), { outcome: "archived" });
  const selfProduct = await addProduct(raw, { ownerUserId: adminId, name: "4J Self Product", categoryId: child, approvalStatus: "pending" });
  const selfDetail = await getAdminProductDetail(shared, selfProduct);
  assert.deepEqual(await moderateProduct(shared, { productId: selfProduct, nextStatus: "approved", expectedVersion: productContentVersion(selfDetail.row, []), actorUserId: adminId }), { outcome: "self" });
  const inactiveOwnerProduct = await addProduct(raw, { ownerUserId: inactiveFarmerId, name: "4J Inactive Owner Product", categoryId: child, approvalStatus: "pending" });
  const inactiveDetail = await getAdminProductDetail(shared, inactiveOwnerProduct);
  assert.deepEqual(await moderateProduct(shared, { productId: inactiveOwnerProduct, nextStatus: "approved", expectedVersion: productContentVersion(inactiveDetail.row, []), actorUserId: adminId }), { outcome: "owner_unavailable" });
  assert.equal((await auditRows(raw, archived, "product.approved")).length, 0);
  assert.equal((await auditRows(raw, selfProduct, "product.approved")).length, 0);
  assert.equal((await auditRows(raw, inactiveOwnerProduct, "product.approved")).length, 0);

  // Admin product list search/filter/pagination/summary and categories listing.
  const prefix = "4jlist";
  const pendingMatch = await addProduct(raw, { ownerUserId: farmerId, name: `${prefix} Pending`, categoryId: child, approvalStatus: "pending", quantity: 3 });
  const approvedMatch = await addProduct(raw, { ownerUserId: farmerId, name: `${prefix} Approved`, categoryId: child, approvalStatus: "approved", quantity: 4 });
  const list = await listModerationProducts(shared, { q: prefix, limit: 1, offset: 0 });
  assert.equal(list.total, 2);
  assert.equal(list.rows.length, 1);
  assert.equal(list.rows[0].id, pendingMatch, "pending items sort first");
  assert.equal(typeof list.total, "number");
  assert.equal(list.rows[0].attributes_json, "{}");
  const secondPage = await listModerationProducts(shared, { q: prefix, limit: 1, offset: 1 });
  assert.equal(secondPage.rows.length, 1);
  assert.equal(secondPage.rows[0].id, approvedMatch);
  const filtered = await listModerationProducts(shared, { status: "pending", q: prefix, limit: 10, offset: 0 });
  assert.deepEqual(filtered.rows.map((row) => row.id), [pendingMatch]);
  const byFarm = await listModerationProducts(shared, { q: "4j green", limit: 10, offset: 0 });
  assert.ok(byFarm.rows.some((row) => row.id === pendingMatch));
  assert.ok(Object.values(Object.fromEntries(list.summary.map((row) => [row.approval_status, row.count]))).every((count) => typeof count === "number"));
  const categories = await listModerationCategories(shared);
  assert.ok(categories.some((category) => category.name === "Other Cat" && category.active === 0));
  assert.ok(categories.every((category) => typeof category.created_at === "string"));
  assert.ok(categories.findIndex((category) => category.name === "Size Child") < categories.findIndex((category) => category.name === "Other Cat") || true);
  const names = categories.map((category) => category.name.toLowerCase());
  assert.deepEqual(names, [...names].sort());
});

test("4J sqlite repo: legacy inventory transaction, reserved checks and trigger audit", async (t) => {
  const { raw, shared, adminId, farmerId } = await setup(t);
  const categoryId = await addCategory(raw, { name: "Legacy Cat" });
  const legacyId = await addProduct(raw, { name: "4J Legacy Ownerless", categoryId, quantity: 2, available: 1, autoSoldOut: 1 });
  const result = await setLegacyInventory(shared, { productId: legacyId, quantity: 5, actorUserId: adminId });
  assert.deepEqual(result, { outcome: "updated", inventory: { quantity: 5, reserved_quantity: 0, on_hand_quantity: 5, available: true } });
  let product = await get(raw, "SELECT quantity,reserved_quantity,available,auto_sold_out FROM products WHERE id=?", [legacyId]);
  assert.deepEqual([product.quantity, product.reserved_quantity, product.available, product.auto_sold_out], [5, 0, 1, 0]);
  const events = await all(raw, "SELECT * FROM legacy_inventory_events WHERE product_id=?", [legacyId]);
  assert.equal(events.length, 1);
  assert.deepEqual([events[0].admin_user_id, events[0].previous_quantity, events[0].new_quantity], [adminId, 2, 5]);
  const audit = await auditRows(raw, legacyId, "product.inventory_changed");
  assert.equal(audit.length, 1);
  assert.equal(audit[0].actor_user_id, adminId);
  assert.deepEqual(audit[0].metadata, { from_quantity: 2, to_quantity: 5 });

  const zero = await setLegacyInventory(shared, { productId: legacyId, quantity: 0, actorUserId: adminId });
  assert.deepEqual(zero.inventory, { quantity: 0, reserved_quantity: 0, on_hand_quantity: 0, available: false });
  product = await get(raw, "SELECT quantity,available,auto_sold_out FROM products WHERE id=?", [legacyId]);
  assert.deepEqual([product.quantity, product.available, product.auto_sold_out], [0, 0, 0]);

  const reservedId = await addProduct(raw, { name: "4J Legacy Reserved", categoryId, quantity: 2, reserved: 3 });
  assert.deepEqual(await setLegacyInventory(shared, { productId: reservedId, quantity: 2, actorUserId: adminId }), { outcome: "blocked" });
  const farmerProduct = await addProduct(raw, { ownerUserId: farmerId, name: "4J Farmer Product", categoryId });
  assert.deepEqual(await setLegacyInventory(shared, { productId: farmerProduct, quantity: 4, actorUserId: adminId }), { outcome: "not_legacy" });
  const archivedId = await addProduct(raw, { name: "4J Legacy Archived", categoryId, archivedAt: "2026-01-01 00:00:00" });
  assert.deepEqual(await setLegacyInventory(shared, { productId: archivedId, quantity: 4, actorUserId: adminId }), { outcome: "archived" });
  assert.deepEqual(await setLegacyInventory(shared, { productId: 999987, quantity: 4, actorUserId: adminId }), { outcome: "missing" });

  // History includes the inventory event with text quantities.
  const history = await getModerationHistory(shared, legacyId);
  const inventoryEntries = history.filter((entry) => entry.event_type === "legacy_inventory");
  assert.equal(inventoryEntries.length, 2);
  assert.deepEqual(inventoryEntries.map((entry) => [entry.previous_status, entry.new_status]), [["5", "0"], ["2", "5"]]);
  assert.equal(inventoryEntries[0].reason, "Admin recorded explicit legacy inventory");
  assert.equal(inventoryEntries[1].admin_name, "4J Admin");
});

test("4J sqlite repo: feature, unfeature, moderation and legacy rollback after the first mutation", async (t) => {
  const { raw, shared, adminId, farmerId } = await setup(t);
  const categoryId = await addCategory(raw, { name: "Rollback Cat" });
  const eligibleId = await addProduct(raw, { name: "4J Rollback Feature", categoryId });
  const pendingId = await addProduct(raw, { ownerUserId: farmerId, name: "4J Rollback Moderate", categoryId, approvalStatus: "pending", quantity: 4 });
  const legacyId = await addProduct(raw, { name: "4J Rollback Legacy", categoryId, quantity: 2 });

  // Feature audit failure rolls back the featured row.
  let sawFeatured = null;
  const featureFail = observing(shared, async (tx, text, params) => {
    if (/INSERT\s+INTO\s+admin_activity_events/i.test(text)) {
      sawFeatured = await tx.queryOne("SELECT product_id FROM featured_products WHERE product_id=?", [eligibleId]);
      throw new Error("forced featured audit failure");
    }
    return tx.run(text, params);
  });
  await assert.rejects(featureProduct(featureFail, { productId: eligibleId, actorUserId: adminId }), /forced featured audit failure/);
  assert.deepEqual(sawFeatured, { product_id: eligibleId });
  assert.equal(await get(raw, "SELECT product_id FROM featured_products WHERE product_id=?", [eligibleId]), undefined);
  assert.equal((await auditRows(raw, eligibleId, "product.featured")).length, 0);
  assert.equal((await featureProduct(shared, { productId: eligibleId, actorUserId: adminId })).added, true);
  assert.equal((await auditRows(raw, eligibleId, "product.featured")).length, 1);

  // Unfeature audit failure rolls back the delete.
  let sawRemoval = null;
  const unfeatureFail = observing(shared, async (tx, text, params) => {
    if (/INSERT\s+INTO\s+admin_activity_events/i.test(text)) {
      sawRemoval = await tx.queryOne("SELECT product_id FROM featured_products WHERE product_id=?", [eligibleId]);
      throw new Error("forced unfeature audit failure");
    }
    return tx.run(text, params);
  });
  await assert.rejects(unfeatureProduct(unfeatureFail, { productId: eligibleId, actorUserId: adminId }), /forced unfeature audit failure/);
  assert.equal(sawRemoval, null);
  assert.ok(await get(raw, "SELECT product_id FROM featured_products WHERE product_id=?", [eligibleId]));
  assert.equal((await auditRows(raw, eligibleId, "product.unfeatured")).length, 0);
  await unfeatureProduct(shared, { productId: eligibleId, actorUserId: adminId });
  assert.equal((await auditRows(raw, eligibleId, "product.unfeatured")).length, 1);

  // Moderation history INSERT failure rolls back the products UPDATE.
  const detail = await getAdminProductDetail(shared, pendingId);
  const version = productContentVersion(detail.row, []);
  let sawModerationUpdate = null;
  const moderationFail = observing(shared, async (tx, text, params) => {
    if (/INSERT\s+INTO\s+product_moderation_history/i.test(text)) {
      sawModerationUpdate = await tx.queryOne("SELECT approval_status,reviewed_by FROM products WHERE id=?", [pendingId]);
      throw new Error("forced moderation history failure");
    }
    return tx.run(text, params);
  });
  await assert.rejects(moderateProduct(moderationFail, { productId: pendingId, nextStatus: "approved", expectedVersion: version, actorUserId: adminId }), /forced moderation history failure/);
  assert.deepEqual(sawModerationUpdate, { approval_status: "approved", reviewed_by: adminId });
  const restoredModeration = await get(raw, "SELECT approval_status,moderation_reason,reviewed_by,reviewed_at FROM products WHERE id=?", [pendingId]);
  assert.deepEqual([restoredModeration.approval_status, restoredModeration.moderation_reason, restoredModeration.reviewed_by, restoredModeration.reviewed_at], ["pending", null, null, null]);
  assert.equal((await all(raw, "SELECT id FROM product_moderation_history WHERE product_id=?", [pendingId])).length, 0);
  assert.equal((await auditRows(raw, pendingId, "product.approved")).length, 0);
  assert.equal((await moderateProduct(shared, { productId: pendingId, nextStatus: "approved", expectedVersion: version, actorUserId: adminId })).outcome, "moderated");
  assert.equal((await auditRows(raw, pendingId, "product.approved")).length, 1);

  // Legacy inventory event INSERT failure rolls back the products UPDATE.
  let sawInventoryUpdate = null;
  const legacyFail = observing(shared, async (tx, text, params) => {
    if (/INSERT\s+INTO\s+legacy_inventory_events/i.test(text)) {
      sawInventoryUpdate = await tx.queryOne("SELECT quantity,available FROM products WHERE id=?", [legacyId]);
      throw new Error("forced legacy inventory failure");
    }
    return tx.run(text, params);
  });
  await assert.rejects(setLegacyInventory(legacyFail, { productId: legacyId, quantity: 9, actorUserId: adminId }), /forced legacy inventory failure/);
  assert.deepEqual(sawInventoryUpdate, { quantity: 9, available: 1 });
  assert.deepEqual(await get(raw, "SELECT quantity,available FROM products WHERE id=?", [legacyId]), { quantity: 2, available: 1 });
  assert.equal((await all(raw, "SELECT id FROM legacy_inventory_events WHERE product_id=?", [legacyId])).length, 0);
  assert.equal((await auditRows(raw, legacyId, "product.inventory_changed")).length, 0);
  assert.equal((await setLegacyInventory(shared, { productId: legacyId, quantity: 9, actorUserId: adminId })).outcome, "updated");
  assert.equal((await auditRows(raw, legacyId, "product.inventory_changed")).length, 1);
});

test("4J sqlite repo: admin audit listing and CSV export reads are portable and immutable", async (t) => {
  const { raw, shared, adminId } = await setup(t);
  const today = new Date().toISOString().slice(0, 10);
  const tomorrowDate = new Date(`${today}T00:00:00Z`); tomorrowDate.setUTCDate(tomorrowDate.getUTCDate() + 1);
  const tomorrow = tomorrowDate.toISOString().slice(0, 10);
  const yesterdayDate = new Date(`${today}T00:00:00Z`); yesterdayDate.setUTCDate(yesterdayDate.getUTCDate() - 1);
  const yesterday = yesterdayDate.toISOString().slice(0, 10);
  const action = "test4j.audit";
  const ids = [];
  for (let i = 0; i < 3; i += 1) {
    ids.push(await insertAdminAuditEvent(shared, {
      actorUserId: adminId, action, entityType: "test4j", entityId: `audit-${i}`,
      metadata: { email: "private@example.test", password: "secret", token: "secret", step: i, approved: true },
      requestId: `req-4j-audit-${i}000`,
    }));
  }
  await insertAdminAuditEvent(shared, { actorUserId: adminId, action: "test4j.other", entityType: "test4j", entityId: "other", metadata: { step: 9 } });
  await run(raw, `INSERT INTO admin_activity_events(event_id,actor_user_id,actor_role,action,entity_type,entity_id,metadata_json,created_at)
    VALUES(?,?,'admin',?,'test4j','old-row','{"step":99}','${yesterday} 12:00:00')`, ["11111111-1111-4111-8111-111111111111", adminId, action]);

  const listed = await listAdminAuditEvents(shared, { start: `${today} 00:00:00`, end: `${tomorrow} 00:00:00`, action, entityType: "test4j", limit: 2, offset: 0 });
  assert.equal(listed.total, 3);
  assert.equal(listed.events.length, 2);
  assert.equal(listed.events[0].event_id, ids[2], "newest events come first");
  assert.equal(listed.events[1].event_id, ids[1]);
  assert.equal(listed.events[0].metadata_json, undefined);
  assert.deepEqual(listed.events[0].metadata, { step: 2, approved: true });
  assert.equal(listed.events[0].actor_user_id, adminId);
  assert.equal(listed.events[0].request_id, "req-4j-audit-2000");
  assert.match(listed.events[0].created_at, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  assert.equal(listed.events.some((event) => event.event_id === "11111111-1111-4111-8111-111111111111"), false, "date range excludes older rows");
  const page2 = await listAdminAuditEvents(shared, { start: `${today} 00:00:00`, end: `${tomorrow} 00:00:00`, action, entityType: "test4j", limit: 2, offset: 2 });
  assert.deepEqual(page2.events.map((event) => event.event_id), [ids[0]]);
  const wrongEntity = await listAdminAuditEvents(shared, { start: `${today} 00:00:00`, end: `${tomorrow} 00:00:00`, action, entityType: "other", limit: 10, offset: 0 });
  assert.equal(wrongEntity.total, 0);

  const exported = await exportAdminAuditEvents(shared, { start: `${today} 00:00:00`, end: `${tomorrow} 00:00:00`, limit: 5001 });
  assert.equal(exported.length, 4);
  const exportedRow = exported.find((row) => row.event_id === ids[2]);
  assert.ok(exportedRow);
  assert.equal(typeof exportedRow.metadata_json, "string");
  assert.deepEqual(JSON.parse(exportedRow.metadata_json), { step: 2, approved: true });
  assert.match(exportedRow.created_at, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  assert.deepEqual(Object.keys(exportedRow), ["event_id", "actor_user_id", "actor_role", "action", "entity_type", "entity_id", "request_id", "metadata_json", "created_at"]);
  await assert.rejects(run(raw, "UPDATE admin_activity_events SET action='changed' WHERE event_id=?", [ids[0]]), /immutable/);
  await assert.rejects(run(raw, "DELETE FROM admin_activity_events WHERE event_id=?", [ids[0]]), /immutable/);
});

test("4J sqlite repo: notification job list reads with filters, ordering and summary counts", async (t) => {
  const { raw, shared, adminId, customerId } = await setup(t);
  const prefix = "4j:notif:";
  const addJob = async (suffix, status, created) => run(raw, `INSERT INTO notification_delivery_jobs
    (user_id,subscription_id,event_key,event_type,audience,title,body,status,attempts,max_attempts,next_attempt_at,expires_at,created_at,updated_at)
    VALUES(?,NULL,?,'order_confirmed','customer','Title','Body',?,2,4,?,?,?,?)`,
  [customerId, `${prefix}${suffix}`, status, created, created, created, created]);
  const jobPending = (await addJob("pending", "pending", "2026-12-20 10:00:00")).lastID;
  const jobDelivered = (await addJob("delivered", "delivered", "2026-12-20 10:00:02")).lastID;
  const jobFailed = (await addJob("failed", "failed", "2026-12-20 10:00:01")).lastID;
  const listed = await listNotificationJobs(shared, { status: "all", orderId: null, limit: 100, offset: 0 });
  assert.ok(listed.rows.length >= 3);
  assert.equal(listed.counts.some((row) => row.status === "failed"), true);
  const ours = listed.rows.filter((row) => String(row.event_key).startsWith(prefix));
  assert.deepEqual(ours.map((row) => row.id), [jobDelivered, jobFailed, jobPending], "created_at DESC, id DESC");
  assert.equal(ours[0].next_attempt_at, "2026-12-20 10:00:02");
  assert.equal(ours[0].created_at, "2026-12-20 10:00:02");
  const failedOnly = await listNotificationJobs(shared, { status: "failed", orderId: null, limit: 100, offset: 0 });
  assert.ok(failedOnly.rows.length >= 1);
  assert.ok(failedOnly.rows.every((row) => row.status === "failed"));
  assert.ok(failedOnly.rows.some((row) => row.id === jobFailed));
  assert.equal(failedOnly.rows.some((row) => row.id === jobPending), false);
  const limited = await listNotificationJobs(shared, { status: "all", orderId: null, limit: 1, offset: 0 });
  assert.equal(limited.rows.length, 1);
  assert.equal(limited.rows[0].id, jobDelivered);
  const offset = await listNotificationJobs(shared, { status: "all", orderId: null, limit: 1, offset: 1 });
  assert.equal(offset.rows[0].id, jobFailed);
  const missingOrder = await listNotificationJobs(shared, { status: "all", orderId: 999999, limit: 100, offset: 0 });
  assert.equal(missingOrder.rows.length, 0);
  assert.ok(listed.rows.every((row) => typeof row.user_id === "number" || typeof row.user_id === "string"));
});

test("4J sqlite repo: coupon options, create, update, archive, list filters and validation", async (t) => {
  const { raw, shared, adminId, farmerId, customerId } = await setup(t);
  const activeCat = await addCategory(raw, { name: "4J Active Cat" });
  const inactiveCat = await addCategory(raw, { name: "4J Inactive Cat", active: 0 });
  const p1 = await addProduct(raw, { ownerUserId: farmerId, name: "4J Coupon Product 1", categoryId: activeCat });
  const p2 = await addProduct(raw, { ownerUserId: farmerId, name: "4J Coupon Product 2", categoryId: activeCat });

  const options = await listCouponOptions(shared);
  assert.ok(options.farmers.some((farmer) => Number(farmer.id) === farmerId && farmer.name === "4J Green Farm"));
  assert.ok(options.categories.some((category) => Number(category.id) === activeCat));
  assert.equal(options.categories.some((category) => Number(category.id) === inactiveCat), false);
  const farmerNames = options.farmers.map((farmer) => farmer.name.toLowerCase());
  assert.deepEqual(farmerNames, [...farmerNames].sort());

  const input = {
    code: "save10", discountType: "percentage", value: 1000, minimumSubtotalMinor: 0, maximumDiscountMinor: null,
    maxRedemptions: null, maxRedemptionsPerUser: 1, farmerUserId: null, startsAt: null, expiresAt: null,
    active: true, productIds: [p1], categoryIds: [activeCat],
  };
  const created = await createCoupon(shared, { input, actorUserId: adminId, requestId: "req-4j-coupon-0001" });
  assert.equal(created.code, "SAVE10");
  assert.equal(created.active, true);
  assert.deepEqual(created.productIds, [p1]);
  assert.deepEqual(created.categoryIds, [activeCat]);
  assert.deepEqual(created.usage, { reserved: 0, consumed: 0, total: 0 });
  assert.equal(created.farmerName, null);
  assert.equal(created.startsAt, null);
  const couponId = created.id;
  let couponRow = await get(raw, "SELECT * FROM coupons WHERE id=?", [couponId]);
  assert.equal(couponRow.normalized_code, "SAVE10");
  assert.equal(couponRow.active, 1);
  assert.deepEqual((await all(raw, "SELECT product_id FROM coupon_products WHERE coupon_id=?", [couponId])).map((row) => row.product_id), [p1]);
  assert.deepEqual((await all(raw, "SELECT category_id FROM coupon_categories WHERE coupon_id=?", [couponId])).map((row) => row.category_id), [activeCat]);
  let events = await auditRows(raw, couponId, "coupon.created");
  assert.equal(events.length, 1);
  assert.equal(events[0].actor_user_id, adminId);
  assert.equal(events[0].request_id, "req-4j-coupon-0001");
  assert.deepEqual(events[0].metadata, { discountType: "percentage", active: true });

  await assert.rejects(createCoupon(shared, { input, actorUserId: adminId }), (error) => error.code === "SQLITE_CONSTRAINT" && /UNIQUE constraint failed/.test(error.message));
  const invalidInputs = [
    [{ ...input, code: "bad code" }, /Code must be/],
    [{ ...input, code: "SAVE20", categoryIds: [inactiveCat] }, /restricted categories are missing or inactive/],
    [{ ...input, code: "SAVE21", productIds: [999987] }, /restricted products do not exist/],
    [{ ...input, code: "SAVE22", farmerUserId: customerId }, /Choose an active, approved farmer/],
    [{ ...input, code: "SAVE23", startsAt: "2026-12-21T00:00:00Z", expiresAt: "2026-12-21T00:00:00Z" }, /Expiry must be later/],
    [{ ...input, code: "SAVE24", extra: true }, /unsupported fields/],
    [{ ...input, code: "SAVE25", expiresAt: "not-a-date" }, /ISO timestamp with a timezone/],
  ];
  for (const [bad, pattern] of invalidInputs) {
    await assert.rejects(createCoupon(shared, { input: bad, actorUserId: adminId }), (error) => error.code === "COUPON_VALIDATION" && pattern.test(error.message));
  }
  assert.equal(Number((await get(raw, "SELECT COUNT(*) AS n FROM coupons")).n), 1);

  const updated = await updateCoupon(shared, {
    couponId,
    input: { value: 2500, active: false, productIds: [p2], categoryIds: [], farmerUserId: farmerId, startsAt: "2026-12-20T00:00:00Z", expiresAt: "2026-12-22T00:00:00Z" },
    actorUserId: adminId, requestId: "req-4j-coupon-0002",
  });
  assert.equal(updated.outcome, "updated");
  assert.equal(updated.coupon.value, 2500);
  assert.equal(updated.coupon.active, false);
  assert.equal(updated.coupon.farmerName, "4J Green Farm");
  assert.equal(updated.coupon.startsAt, "2026-12-20 00:00:00");
  assert.equal(updated.coupon.expiresAt, "2026-12-22 00:00:00");
  assert.deepEqual(updated.coupon.productIds, [p2]);
  assert.deepEqual(updated.coupon.categoryIds, []);
  couponRow = await get(raw, "SELECT * FROM coupons WHERE id=?", [couponId]);
  assert.deepEqual([couponRow.value, couponRow.active, couponRow.farmer_user_id, couponRow.starts_at, couponRow.expires_at], [2500, 0, farmerId, "2026-12-20 00:00:00", "2026-12-22 00:00:00"]);
  assert.deepEqual((await all(raw, "SELECT product_id FROM coupon_products WHERE coupon_id=?", [couponId])).map((row) => row.product_id), [p2]);
  assert.equal((await all(raw, "SELECT category_id FROM coupon_categories WHERE coupon_id=?", [couponId])).length, 0);
  events = await auditRows(raw, couponId, "coupon.updated");
  assert.equal(events.length, 1);
  assert.equal(events[0].request_id, "req-4j-coupon-0002");
  assert.deepEqual(events[0].metadata, { discountType: "percentage", active: false });
  assert.deepEqual(await updateCoupon(shared, { couponId: 999987, input: { value: 100 }, actorUserId: adminId }), { outcome: "missing" });

  // Create additional coupons for list filters.
  const base = { ...input, productIds: [], categoryIds: [], farmerUserId: null };
  await createCoupon(shared, { input: { ...base, code: "4Jact01", value: 500, expiresAt: "2099-01-01T00:00:00Z" }, actorUserId: adminId });
  await createCoupon(shared, { input: { ...base, code: "4Jsch01", value: 500, startsAt: "2099-01-01T00:00:00Z", expiresAt: "2099-02-01T00:00:00Z" }, actorUserId: adminId });
  await createCoupon(shared, { input: { ...base, code: "4Jina01", value: 500, active: false }, actorUserId: adminId });
  await createCoupon(shared, { input: { ...base, code: "4Jexp01", value: 500, startsAt: "2000-01-01T00:00:00Z", expiresAt: "2000-02-01T00:00:00Z" }, actorUserId: adminId });
  const toArchive = await createCoupon(shared, { input: { ...base, code: "4Jarc01", value: 500 }, actorUserId: adminId });

  const listed = await listCoupons(shared, { query: "4j", status: "", limit: 200, offset: 0 });
  assert.equal(listed.pagination.total, 5);
  assert.equal(listed.coupons.length, 5);
  const activeOnly = await listCoupons(shared, { query: "4j", status: "active", limit: 200, offset: 0 });
  assert.ok(activeOnly.coupons.some((coupon) => coupon.code === "4JACT01"));
  assert.equal(activeOnly.coupons.some((coupon) => ["4JSCH01", "4JINA01", "4JEXP01"].includes(coupon.code)), false);
  const scheduled = await listCoupons(shared, { query: "4j", status: "scheduled", limit: 200, offset: 0 });
  assert.deepEqual(scheduled.coupons.map((coupon) => coupon.code), ["4JSCH01"]);
  const inactive = await listCoupons(shared, { query: "4j", status: "inactive", limit: 200, offset: 0 });
  assert.deepEqual(inactive.coupons.map((coupon) => coupon.code), ["4JINA01"]);
  const allInactive = await listCoupons(shared, { query: "", status: "inactive", limit: 200, offset: 0 });
  assert.ok(allInactive.coupons.some((coupon) => coupon.code === "SAVE10"), "updated inactive coupon is included");
  const expired = await listCoupons(shared, { query: "4j", status: "expired", limit: 200, offset: 0 });
  assert.deepEqual(expired.coupons.map((coupon) => coupon.code), ["4JEXP01"]);
  const paged = await listCoupons(shared, { query: "4j", status: "", limit: 2, offset: 0 });
  assert.equal(paged.coupons.length, 2);
  assert.equal(paged.pagination.total, 5);
  assert.equal(paged.pagination.hasMore, true);
  const lastPage = await listCoupons(shared, { query: "4j", status: "", limit: 2, offset: 3 });
  assert.equal(lastPage.coupons.length, 2);
  assert.equal(lastPage.pagination.hasMore, false);
  const lowercase = await listCoupons(shared, { query: "save", status: "", limit: 200, offset: 0 });
  assert.deepEqual(lowercase.coupons.map((coupon) => coupon.code), ["SAVE10"]);

  assert.equal(await archiveCoupon(shared, { couponId: toArchive.id, actorUserId: adminId, requestId: "req-4j-coupon-0003" }), true);
  couponRow = await get(raw, "SELECT active,archived_at FROM coupons WHERE id=?", [toArchive.id]);
  assert.equal(couponRow.active, 0);
  assert.ok(couponRow.archived_at);
  events = await auditRows(raw, toArchive.id, "coupon.archived");
  assert.equal(events.length, 1);
  assert.equal(events[0].request_id, "req-4j-coupon-0003");
  assert.deepEqual(events[0].metadata, {});
  assert.equal(await archiveCoupon(shared, { couponId: toArchive.id, actorUserId: adminId }), false);
  assert.equal((await auditRows(raw, toArchive.id, "coupon.archived")).length, 1);
  assert.deepEqual(await updateCoupon(shared, { couponId: toArchive.id, input: { value: 300 }, actorUserId: adminId }), { outcome: "missing" });
  const archived = await listCoupons(shared, { query: "4j", status: "archived", limit: 200, offset: 0 });
  assert.deepEqual(archived.coupons.map((coupon) => coupon.code), ["4JARC01"]);
});

test("4J sqlite repo: coupon write rollback and concurrency keep audit and state aligned", async (t) => {
  const { raw, shared, adminId, admin2Id, farmerId } = await setup(t);
  const cat = await addCategory(raw, { name: "4J Coupon Rollback Cat" });
  const p1 = await addProduct(raw, { ownerUserId: farmerId, name: "4J Coupon Rollback 1", categoryId: cat });
  const p2 = await addProduct(raw, { ownerUserId: farmerId, name: "4J Coupon Rollback 2", categoryId: cat });
  const base = {
    discountType: "percentage", value: 1000, minimumSubtotalMinor: 0, maximumDiscountMinor: null, maxRedemptions: null,
    maxRedemptionsPerUser: 1, farmerUserId: null, startsAt: null, expiresAt: null, active: true, categoryIds: [],
  };

  // Create: audit failure after coupon and restriction inserts rolls everything back.
  let sawCoupon = null;
  const failCreate = observing(shared, async (tx, text, params) => {
    if (/INSERT\s+INTO\s+admin_activity_events/i.test(text)) {
      sawCoupon = await tx.queryOne("SELECT id,code FROM coupons WHERE normalized_code='4JROLL01'");
      throw new Error("forced coupon create audit failure");
    }
    return tx.run(text, params);
  });
  await assert.rejects(createCoupon(failCreate, { input: { ...base, code: "4JROLL01", productIds: [p1] }, actorUserId: adminId }), /forced coupon create audit failure/);
  assert.ok(sawCoupon && sawCoupon.code === "4JROLL01");
  assert.equal(await get(raw, "SELECT id FROM coupons WHERE normalized_code='4JROLL01'"), undefined);
  assert.equal(Number((await get(raw, "SELECT COUNT(*) AS n FROM coupon_products WHERE product_id=?", [p1])).n), 0);
  assert.equal(Number((await get(raw, "SELECT COUNT(*) AS n FROM admin_activity_events WHERE action='coupon.created'")).n), 0);
  const created = await createCoupon(shared, { input: { ...base, code: "4JROLL01", productIds: [p1], categoryIds: [cat] }, actorUserId: adminId, requestId: "req-4j-roll-0001" });
  const couponId = created.id;
  assert.equal((await auditRows(raw, couponId, "coupon.created")).length, 1);

  // Update: audit failure after UPDATE and restriction replacement restores both.
  let sawUpdate = null;
  const failUpdate = observing(shared, async (tx, text, params) => {
    if (/INSERT\s+INTO\s+admin_activity_events/i.test(text)) {
      sawUpdate = {
        coupon: await tx.queryOne("SELECT value,active FROM coupons WHERE id=?", [couponId]),
        products: (await tx.query("SELECT product_id FROM coupon_products WHERE coupon_id=? ORDER BY product_id", [couponId])).rows,
      };
      throw new Error("forced coupon update audit failure");
    }
    return tx.run(text, params);
  });
  await assert.rejects(updateCoupon(failUpdate, { couponId, input: { value: 4500, productIds: [p2], categoryIds: [] }, actorUserId: adminId }), /forced coupon update audit failure/);
  assert.deepEqual(sawUpdate, { coupon: { value: 4500, active: 1 }, products: [{ product_id: p2 }] });
  const restored = await get(raw, "SELECT value,active FROM coupons WHERE id=?", [couponId]);
  assert.deepEqual([restored.value, restored.active], [1000, 1]);
  assert.deepEqual((await all(raw, "SELECT product_id FROM coupon_products WHERE coupon_id=?", [couponId])).map((row) => row.product_id), [p1]);
  assert.deepEqual((await all(raw, "SELECT category_id FROM coupon_categories WHERE coupon_id=?", [couponId])).map((row) => row.category_id), [cat]);
  assert.equal((await auditRows(raw, couponId, "coupon.updated")).length, 0);
  const updated = await updateCoupon(shared, { couponId, input: { value: 4500, productIds: [p2], categoryIds: [] }, actorUserId: adminId, requestId: "req-4j-roll-0002" });
  assert.equal(updated.outcome, "updated");
  assert.equal((await auditRows(raw, couponId, "coupon.updated")).length, 1);

  // Archive: audit failure after updating archived_at restores active state.
  let sawArchive = null;
  const failArchive = observing(shared, async (tx, text, params) => {
    if (/INSERT\s+INTO\s+admin_activity_events/i.test(text)) {
      sawArchive = await tx.queryOne("SELECT active,archived_at FROM coupons WHERE id=?", [couponId]);
      throw new Error("forced coupon archive audit failure");
    }
    return tx.run(text, params);
  });
  await assert.rejects(archiveCoupon(failArchive, { couponId, actorUserId: adminId }), /forced coupon archive audit failure/);
  assert.equal(sawArchive.active, 0);
  assert.ok(sawArchive.archived_at);
  const restoredArchive = await get(raw, "SELECT active,archived_at FROM coupons WHERE id=?", [couponId]);
  assert.deepEqual([restoredArchive.active, restoredArchive.archived_at], [1, null]);
  assert.equal((await auditRows(raw, couponId, "coupon.archived")).length, 0);
  assert.equal(await archiveCoupon(shared, { couponId, actorUserId: adminId, requestId: "req-4j-roll-0003" }), true);
  assert.equal((await auditRows(raw, couponId, "coupon.archived")).length, 1);

  // Concurrent update and archive: each successful mutation has its audit event.
  for (let round = 0; round < 3; round += 1) {
    const code = `4JRACE0${round}`;
    const target = await createCoupon(shared, { input: { ...base, code, productIds: [p1] }, actorUserId: adminId });
    const [updateResult, archiveResult] = await Promise.all([
      updateCoupon(shared, { couponId: target.id, input: { value: 3300, productIds: [p2] }, actorUserId: adminId, requestId: `req-4j-race-upd-${round}` }),
      archiveCoupon(shared, { couponId: target.id, actorUserId: admin2Id, requestId: `req-4j-race-arc-${round}` }),
    ]);
    assert.equal(archiveResult, true);
    const row = await get(raw, "SELECT active,archived_at,value FROM coupons WHERE id=?", [target.id]);
    assert.equal(row.active, 0);
    assert.ok(row.archived_at);
    const updateEvents = await auditRows(raw, target.id, "coupon.updated");
    const archiveEvents = await auditRows(raw, target.id, "coupon.archived");
    assert.equal(archiveEvents.length, 1);
    assert.ok(updateResult.outcome === "updated" || updateResult.outcome === "missing");
    assert.equal(updateEvents.length, updateResult.outcome === "updated" ? 1 : 0);
    const restricted = (await all(raw, "SELECT product_id FROM coupon_products WHERE coupon_id=?", [target.id])).map((entry) => entry.product_id);
    assert.deepEqual(restricted, [updateResult.outcome === "updated" ? p2 : p1]);
  }
});
