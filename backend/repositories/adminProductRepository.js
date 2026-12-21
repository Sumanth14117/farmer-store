"use strict";

const { productContentVersion, contentVersionMatches } = require("../productRoutes");

function ph(db, n) {
  return db.client === "postgres" ? `$${n}` : "?";
}

function utcText(value) {
  if (value === null || value === undefined) return value;
  if (value instanceof Date) return value.toISOString().slice(0, 19).replace("T", " ");
  return value;
}

function timeValue(value) {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number") return value;
  const text = String(value ?? "");
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(text)) return Date.parse(`${text.replace(" ", "T")}Z`);
  return Date.parse(text);
}

function parseJsonValue(value, fallback) {
  if (typeof value === "string") {
    try { return JSON.parse(value); } catch (_) { return fallback; }
  }
  if (value && typeof value === "object") return value;
  return fallback;
}

// Convert PostgreSQL types to the SQLite representation used by the existing
// product response builders: 1/0 flags, numeric price, compact JSON text.
function normalizeProductRow(row, client) {
  if (!row || client !== "postgres") return row;
  const out = { ...row };
  if (typeof out.price === "string") out.price = Number(out.price);
  if (Object.hasOwn(out, "available")) out.available = out.available ? 1 : 0;
  if (Object.hasOwn(out, "auto_sold_out")) out.auto_sold_out = out.auto_sold_out ? 1 : 0;
  if (Object.hasOwn(out, "farmer_is_demo") && out.farmer_is_demo !== null && out.farmer_is_demo !== undefined) {
    out.farmer_is_demo = out.farmer_is_demo ? 1 : 0;
  }
  if (Object.hasOwn(out, "attributes_json") && typeof out.attributes_json !== "string") {
    out.attributes_json = JSON.stringify(out.attributes_json ?? {});
  }
  for (const key of ["created_at", "updated_at", "archived_at", "reviewed_at"]) {
    if (out[key] instanceof Date) out[key] = utcText(out[key]);
  }
  return out;
}

function flagValue(db, value) {
  return db.client === "postgres" ? Boolean(value) : (value ? 1 : 0);
}

const PRODUCT_ROW_SELECT = `SELECT p.*,c.name AS category_name,
    CASE WHEN im.rights_status='rejected' THEN NULL ELSE im.storage_key END AS primary_storage_key,
    im.source_type AS primary_image_source_type,im.rights_status AS primary_image_rights_status,
    im.rights_attribution_text AS primary_image_attribution_text,im.rights_attribution_url AS primary_image_attribution_url,
    im.rights_license_name AS primary_image_license_name,im.rights_license_url AS primary_image_license_url,
    pi.image_url AS primary_external_image_url,pi.provider AS primary_external_provider,pi.source_url AS primary_external_source_url,
    pi.creator AS primary_external_creator,
    pi.attribution_text AS primary_external_attribution_text,pi.attribution_url AS primary_external_attribution_url,
    pi.license_name AS primary_external_license_name,pi.license_url AS primary_external_license_url,
    CASE WHEN p.owner_user_id IS NULL THEN NULL ELSE COALESCE(NULLIF(a.farm_name,''),u.name) END AS farmer_name,
    a.public_id AS farmer_public_id,a.city_village AS farmer_city,a.district AS farmer_district,a.state AS farmer_state,u.is_demo AS farmer_is_demo
    FROM products p LEFT JOIN product_categories c ON c.id=p.category_id
    LEFT JOIN product_images im ON im.id=p.primary_image_id AND im.product_id=p.id
    LEFT JOIN provider_images pi ON pi.id=p.primary_external_image_id AND pi.product_id=p.id
    LEFT JOIN users u ON u.id=p.owner_user_id LEFT JOIN farmer_applications a ON a.user_id=u.id`;

async function productRowPortable(db, id) {
  const row = await db.queryOne(`${PRODUCT_ROW_SELECT} WHERE p.id=${ph(db, 1)}`, [id]);
  return normalizeProductRow(row, db.client);
}

const MODERATION_JOINS = `FROM products p LEFT JOIN users u ON u.id=p.owner_user_id
  LEFT JOIN farmer_applications a ON a.user_id=u.id
  LEFT JOIN product_categories c ON c.id=p.category_id
  LEFT JOIN product_images im ON im.id=p.primary_image_id AND im.product_id=p.id
  LEFT JOIN provider_images pi ON pi.id=p.primary_external_image_id AND pi.product_id=p.id`;

const MODERATION_COLUMNS = `SELECT p.*,c.name AS category_name,
    im.storage_key AS primary_storage_key,im.source_type AS primary_image_source_type,
    im.rights_status AS primary_image_rights_status,im.rights_attribution_text AS primary_image_attribution_text,
    im.rights_attribution_url AS primary_image_attribution_url,im.rights_license_name AS primary_image_license_name,
    im.rights_license_url AS primary_image_license_url,pi.image_url AS primary_external_image_url,
    pi.provider AS primary_external_provider,pi.source_url AS primary_external_source_url,
    pi.creator AS primary_external_creator,pi.attribution_text AS primary_external_attribution_text,
    pi.attribution_url AS primary_external_attribution_url,pi.license_name AS primary_external_license_name,
    pi.license_url AS primary_external_license_url,u.name AS farmer_account_name,u.email AS farmer_email,
    a.farm_name AS farm_name`;

// Read-only admin moderation list with the existing status, search, pagination,
// ordering and summary behavior. Search uses instr() on SQLite and strpos() on
// PostgreSQL with the same lower-cased term.
async function listModerationProducts(db, { status = "", q = "", limit = 25, offset = 0 } = {}) {
  const where = ["p.archived_at IS NULL"];
  const params = [];
  if (status) {
    params.push(status);
    where.push(`p.approval_status=${ph(db, params.length)}`);
  }
  if (q) {
    if (db.client === "postgres") {
      const marks = [params.length + 1, params.length + 2, params.length + 3].map((n) => ph(db, n));
      where.push(`(strpos(lower(p.name),${marks[0]})>0 OR strpos(lower(COALESCE(u.name,'')),${marks[1]})>0 OR strpos(lower(COALESCE(a.farm_name,'')),${marks[2]})>0)`);
    } else {
      where.push("(instr(lower(p.name),?)>0 OR instr(lower(COALESCE(u.name,'')),?)>0 OR instr(lower(COALESCE(a.farm_name,'')),?)>0)");
    }
    params.push(q, q, q);
  }
  const clause = `WHERE ${where.join(" AND ")}`;
  const totalRow = await db.queryOne(`SELECT COUNT(*) AS total ${MODERATION_JOINS} ${clause}`, params);
  const result = await db.query(
    `${MODERATION_COLUMNS} ${MODERATION_JOINS} ${clause}
     ORDER BY CASE p.approval_status WHEN 'pending' THEN 0 ELSE 1 END,p.updated_at DESC,p.id DESC
     LIMIT ${ph(db, params.length + 1)} OFFSET ${ph(db, params.length + 2)}`,
    [...params, limit, offset]
  );
  const summaryResult = await db.query("SELECT approval_status,COUNT(*) AS count FROM products WHERE archived_at IS NULL GROUP BY approval_status");
  const rows = (result.rows || []).map((row) => normalizeProductRow(row, db.client));
  const summary = (summaryResult.rows || []).map((row) => ({ approval_status: row.approval_status, count: Number(row.count) }));
  return { rows, total: Number(totalRow.total), summary };
}

async function getModerationHistory(db, productId) {
  const exists = await db.queryOne(`SELECT id FROM products WHERE id=${ph(db, 1)}`, [productId]);
  if (!exists) return null;
  const moderation = await db.query(
    `SELECT h.id,h.product_id,h.previous_status,h.new_status,h.reason,h.created_at,u.name AS admin_name,
       'moderation' AS event_type,NULL AS content_snapshot_json
     FROM product_moderation_history h JOIN users u ON u.id=h.admin_id
     WHERE h.product_id=${ph(db, 1)}`, [productId]);
  const submissions = await db.query(
    `SELECT s.id,s.product_id,s.previous_status,s.new_status,'Resubmitted by the farmer for review' AS reason,
       s.created_at,NULL AS admin_name,'resubmitted' AS event_type,NULL AS content_snapshot_json
     FROM product_submission_events s WHERE s.product_id=${ph(db, 1)}`, [productId]);
  const content = await db.query(
    `SELECT c.id,c.product_id,c.previous_status,c.new_status,
       ('Farmer submitted content change: '||c.change_type) AS reason,c.created_at,NULL AS admin_name,
       c.change_type AS event_type,c.content_snapshot_json
     FROM product_content_submissions c WHERE c.product_id=${ph(db, 1)}`, [productId]);
  const inventory = await db.query(
    `SELECT e.id,e.product_id,CAST(e.previous_quantity AS TEXT) AS previous_status,
       CAST(e.new_quantity AS TEXT) AS new_status,'Admin recorded explicit legacy inventory' AS reason,
       e.created_at,u.name AS admin_name,'legacy_inventory' AS event_type,NULL AS content_snapshot_json
     FROM legacy_inventory_events e JOIN users u ON u.id=e.admin_user_id
     WHERE e.product_id=${ph(db, 1)}`, [productId]);
  const normalize = (row) => {
    const created = utcText(row.created_at);
    const snapshotRaw = row.content_snapshot_json;
    const snapshotJson = snapshotRaw === null || snapshotRaw === undefined
      ? null
      : (typeof snapshotRaw === "string" ? snapshotRaw : JSON.stringify(snapshotRaw));
    return {
      ...row,
      created_at: created,
      content_snapshot_json: snapshotJson,
      content_snapshot: snapshotJson ? parseJsonValue(snapshotJson, null) : null,
    };
  };
  return [...(moderation.rows || []), ...(submissions.rows || []), ...(content.rows || []), ...(inventory.rows || [])]
    .map(normalize)
    .sort((a, b) => timeValue(b.created_at) - timeValue(a.created_at) || Number(b.id) - Number(a.id));
}

// Approve or reject a product: products UPDATE plus product_moderation_history
// INSERT in one transaction. The database trigger writes the product.approved /
// product.rejected / product.moderation_changed audit event in the same
// transaction on both SQLite and PostgreSQL. PostgreSQL locks the product row
// so concurrent decisions see each other's committed state like SQLite's
// serialized write transaction queue.
async function moderateProduct(db, { productId, nextStatus, reason = "", expectedVersion, actorUserId } = {}) {
  return db.transaction(async (tx) => {
    const lock = tx.client === "postgres" ? " FOR UPDATE" : "";
    const rawProduct = await tx.queryOne(`SELECT * FROM products WHERE id=${ph(tx, 1)}${lock}`, [productId]);
    if (!rawProduct) return { outcome: "missing" };
    if (rawProduct.archived_at) return { outcome: "archived" };
    if (rawProduct.owner_user_id !== null && rawProduct.owner_user_id !== undefined && Number(rawProduct.owner_user_id) === Number(actorUserId)) {
      return { outcome: "self" };
    }
    if (rawProduct.owner_user_id !== null && rawProduct.owner_user_id !== undefined) {
      const owner = await tx.queryOne(`SELECT role,status FROM users WHERE id=${ph(tx, 1)}`, [rawProduct.owner_user_id]);
      if (!owner || owner.role !== "farmer" || owner.status !== "active") return { outcome: "owner_unavailable" };
    }
    const uploads = await tx.query(
      `SELECT id,'upload' AS source,storage_key,mime_type,file_size,sort_order,rights_status
       FROM product_images WHERE product_id=${ph(tx, 1)} ORDER BY sort_order,id`, [productId]);
    const providers = await tx.query(
      `SELECT id,'provider' AS source,sort_order,provider,provider_asset_id,image_url,source_url,creator,
         attribution_text,attribution_url,license_name,license_url
       FROM provider_images WHERE product_id=${ph(tx, 1)} ORDER BY sort_order,id`, [productId]);
    const images = [...(uploads.rows || []), ...(providers.rows || [])];
    const versionProduct = normalizeProductRow(rawProduct, tx.client);
    if (!contentVersionMatches(versionProduct, images, expectedVersion)) return { outcome: "stale" };
    const now = new Date().toISOString();
    const updated = await tx.run(
      `UPDATE products SET approval_status=${ph(tx, 1)},moderation_reason=${ph(tx, 2)},reviewed_by=${ph(tx, 3)},
         reviewed_at=${ph(tx, 4)},updated_at=${ph(tx, 5)} WHERE id=${ph(tx, 6)}`,
      [nextStatus, nextStatus === "rejected" ? reason : null, actorUserId, now, now, productId]
    );
    if (updated.rowCount !== 1) return { outcome: "missing" };
    await tx.run(
      `INSERT INTO product_moderation_history(product_id,admin_id,previous_status,new_status,reason)
       VALUES(${ph(tx, 1)},${ph(tx, 2)},${ph(tx, 3)},${ph(tx, 4)},${ph(tx, 5)})`,
      [productId, actorUserId, rawProduct.approval_status, nextStatus, nextStatus === "rejected" ? reason : null]
    );
    return { outcome: "moderated", product: await productRowPortable(tx, productId) };
  });
}

// Explicit legacy inventory adjustment: products UPDATE plus
// legacy_inventory_events INSERT in one transaction. The database trigger
// writes the product.inventory_changed audit event in the same transaction.
async function setLegacyInventory(db, { productId, quantity, actorUserId } = {}) {
  return db.transaction(async (tx) => {
    const lock = tx.client === "postgres" ? " FOR UPDATE" : "";
    const product = await tx.queryOne(
      `SELECT id,owner_user_id,quantity,reserved_quantity,archived_at FROM products WHERE id=${ph(tx, 1)}${lock}`, [productId]);
    if (!product) return { outcome: "missing" };
    if (product.archived_at) return { outcome: "archived" };
    if (product.owner_user_id !== null && product.owner_user_id !== undefined) return { outcome: "not_legacy" };
    const reserved = Number(product.reserved_quantity) || 0;
    if (quantity < reserved) return { outcome: "blocked" };
    const availableQuantity = quantity - reserved;
    const previousOnHand = (Number(product.quantity) || 0) + reserved;
    const updated = await tx.run(
      `UPDATE products SET quantity=${ph(tx, 1)},available=${ph(tx, 2)},auto_sold_out=${ph(tx, 3)},updated_at=CURRENT_TIMESTAMP
       WHERE id=${ph(tx, 4)} AND owner_user_id IS NULL AND archived_at IS NULL`,
      [availableQuantity, flagValue(tx, quantity > 0), flagValue(tx, false), productId]
    );
    if (updated.rowCount !== 1) return { outcome: "archived" };
    await tx.run(
      `INSERT INTO legacy_inventory_events(product_id,admin_user_id,previous_quantity,new_quantity)
       VALUES(${ph(tx, 1)},${ph(tx, 2)},${ph(tx, 3)},${ph(tx, 4)})`,
      [productId, actorUserId, previousOnHand, quantity]
    );
    return {
      outcome: "updated",
      inventory: { quantity: availableQuantity, reserved_quantity: reserved, on_hand_quantity: quantity, available: quantity > 0 },
    };
  });
}

const DETAIL_SELECT = `SELECT p.*,c.name AS category_name,
    im.storage_key AS primary_storage_key,im.source_type AS primary_image_source_type,
    im.rights_status AS primary_image_rights_status,im.rights_attribution_text AS primary_image_attribution_text,
    im.rights_attribution_url AS primary_image_attribution_url,im.rights_license_name AS primary_image_license_name,
    im.rights_license_url AS primary_image_license_url,pi.image_url AS primary_external_image_url,
    pi.provider AS primary_external_provider,pi.source_url AS primary_external_source_url,
    pi.creator AS primary_external_creator,pi.attribution_text AS primary_external_attribution_text,
    pi.attribution_url AS primary_external_attribution_url,pi.license_name AS primary_external_license_name,
    pi.license_url AS primary_external_license_url,u.name AS farmer_account_name,u.email AS farmer_email,
    a.farm_name AS farm_name
    FROM products p LEFT JOIN product_categories c ON c.id=p.category_id
    LEFT JOIN product_images im ON im.id=p.primary_image_id AND im.product_id=p.id
    LEFT JOIN provider_images pi ON pi.id=p.primary_external_image_id AND pi.product_id=p.id
    LEFT JOIN users u ON u.id=p.owner_user_id LEFT JOIN farmer_applications a ON a.user_id=u.id
    WHERE p.id=${"__MARK__"}`;

async function effectiveSchemaPortable(db, categoryId) {
  const ancestors = [];
  let currentId = categoryId;
  for (let depth = 0; currentId !== null && currentId !== undefined && depth < 8; depth += 1) {
    const category = await db.queryOne(
      `SELECT id,parent_id,attribute_schema_json FROM product_categories WHERE id=${ph(db, 1)}`, [currentId]);
    if (!category) break;
    ancestors.push(parseJsonValue(category.attribute_schema_json, []));
    currentId = category.parent_id;
  }
  const merged = new Map();
  for (const schema of ancestors.reverse()) {
    if (Array.isArray(schema)) for (const field of schema) merged.set(field.key, field);
  }
  return [...merged.values()];
}

// Read-only admin product detail with uploads, provider images and the merged
// category attribute schema. The route still builds the response with the
// existing pure makeProduct/productContentVersion helpers.
async function getAdminProductDetail(db, productId) {
  const rowRaw = await db.queryOne(DETAIL_SELECT.replace("__MARK__", ph(db, 1)), [productId]);
  if (!rowRaw) return null;
  const row = normalizeProductRow(rowRaw, db.client);
  const uploadsResult = await db.query(
    `SELECT id,'upload' AS source_type,storage_key,mime_type,file_size,sort_order,rights_status,
       rights_attribution_text,rights_attribution_url,rights_license_name,rights_license_url
     FROM product_images WHERE product_id=${ph(db, 1)} ORDER BY sort_order,id`, [productId]);
  const providersResult = await db.query(
    `SELECT id,'provider' AS source_type,image_url,provider,provider_asset_id,source_url,creator,
       attribution_text,attribution_url,license_name,license_url,sort_order
     FROM provider_images WHERE product_id=${ph(db, 1)} ORDER BY sort_order,id`, [productId]);
  const uploads = uploadsResult.rows || [];
  const providers = providersResult.rows || [];
  const schema = await effectiveSchemaPortable(db, row.category_id);
  return { row, uploads, providers, schema };
}

async function listModerationCategories(db) {
  const order = db.client === "postgres" ? "ORDER BY lower(name),name" : "ORDER BY name COLLATE NOCASE";
  const result = await db.query(`SELECT id,name,description,active,created_at FROM product_categories ${order}`);
  return (result.rows || []).map((row) => ({
    ...row,
    active: db.client === "postgres" ? (row.active ? 1 : 0) : row.active,
    created_at: utcText(row.created_at),
  }));
}

module.exports = {
  listModerationProducts,
  getModerationHistory,
  moderateProduct,
  setLegacyInventory,
  getAdminProductDetail,
  listModerationCategories,
  productRowPortable,
  normalizeProductRow,
};
