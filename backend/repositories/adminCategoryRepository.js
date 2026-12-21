"use strict";

const sqliteTools = require("../sqlite");
const { canonicalizeStoredJson } = require("../productContentVersion");
const { pgActiveCategoryAncestryPredicate } = require("./featuredProductsRepository");
const { activeCategoryAncestryPredicate } = require("../productVisibility");
const {
  normalizeCategoryName,
  validateAttributeValues,
  parseJson,
} = require("../catalogueSchema");

function ph(db, n) {
  return db.client === "postgres" ? `$${n}` : "?";
}

function sqliteHandle(db) {
  const txHandle = {
    client: "sqlite",
    query: async (text, params = []) => ({ rows: (await sqliteTools.all(db, text, params)) || [], rowCount: 0 }),
    queryOne: async (text, params = []) => (await sqliteTools.get(db, text, params)) || null,
    run: async (text, params = []) => {
      const result = await sqliteTools.run(db, text, params);
      return { rowCount: result.changes || 0, lastId: result.lastID };
    },
  };
  return {
    ...txHandle,
    transaction: (callback) => sqliteTools.transaction(db, () => callback(txHandle)),
  };
}

function handleOf(db) {
  if (db && db.client) return db;
  return sqliteHandle(db);
}

function utcText(value) {
  if (value instanceof Date) return value.toISOString().slice(0, 19).replace("T", " ");
  return value;
}

function storedJsonText(value, fallback) {
  if (typeof value === "string") {
    try {
      return canonicalizeStoredJson(value);
    } catch {
      return value;
    }
  }
  if (value === null || value === undefined) return JSON.stringify(fallback);
  return canonicalizeStoredJson(value);
}

function parseStoredJson(value, fallback) {
  if (typeof value === "string") {
    try { return JSON.parse(value); } catch { return fallback; }
  }
  if (value && typeof value === "object") return value;
  return fallback;
}

function normalizeCategoryRow(row) {
  if (!row) return row;
  const out = { ...row };
  if (Object.hasOwn(out, "active")) out.active = out.active ? 1 : 0;
  if (Object.hasOwn(out, "parent_id") && out.parent_id !== null && out.parent_id !== undefined) out.parent_id = Number(out.parent_id);
  if (Object.hasOwn(out, "attribute_schema_json")) out.attribute_schema_json = storedJsonText(out.attribute_schema_json, []);
  for (const key of ["created_at", "updated_at"]) if (out[key] instanceof Date) out[key] = utcText(out[key]);
  if (Object.hasOwn(out, "product_count")) out.product_count = Number(out.product_count || 0);
  if (Object.hasOwn(out, "child_count")) out.child_count = Number(out.child_count || 0);
  return out;
}

function categoryFields(row) {
  const normalized = normalizeCategoryRow(row);
  return {
    ...normalized,
    active: Boolean(normalized.active),
    parent_id: normalized.parent_id === null || normalized.parent_id === undefined ? null : Number(normalized.parent_id),
    attribute_schema: parseStoredJson(normalized.attribute_schema_json, []),
    image: normalized.image_url ? {
      url: normalized.image_url,
      source_url: normalized.image_source_url,
      attribution_text: normalized.attribution_text,
      attribution_url: normalized.attribution_url,
      license_name: normalized.image_license_name,
      license_url: normalized.image_license_url,
      provider: normalized.image_provider
    } : null,
    product_count: Number(normalized.product_count || 0),
    child_count: Number(normalized.child_count || 0)
  };
}

function activeCategoryPredicate(db, expression) {
  return db.client === "postgres" ? pgActiveCategoryAncestryPredicate(expression) : activeCategoryAncestryPredicate(expression);
}

async function effectiveAttributeSchema(inputDb, categoryId) {
  const db = handleOf(inputDb);
  const ancestors = [];
  let currentId = categoryId;
  for (let depth = 0; currentId !== null && currentId !== undefined && depth < 8; depth += 1) {
    const category = await db.queryOne(
      `SELECT id,parent_id,attribute_schema_json FROM product_categories WHERE id=${ph(db, 1)}`, [currentId]);
    if (!category) break;
    ancestors.push(parseStoredJson(category.attribute_schema_json, []));
    currentId = category.parent_id;
  }
  const merged = new Map();
  for (const schema of ancestors.reverse()) for (const field of schema) merged.set(field.key, field);
  return [...merged.values()];
}

async function listCategories(inputDb, includeInactive) {
  const db = handleOf(inputDb);
  const activeClause = db.client === "postgres" ? "c.active=true" : "c.active=1";
  const where = includeInactive ? "" : `WHERE ${activeClause} AND ${activeCategoryPredicate(db, "c.id")}`;
  const orderName = db.client === "postgres" ? "lower(c.name)" : "c.name COLLATE NOCASE";
  const result = await db.query(
    `SELECT c.*,parent.name AS parent_name,
      (SELECT COUNT(*) FROM products p WHERE p.category_id=c.id AND p.archived_at IS NULL) AS product_count,
      (SELECT COUNT(*) FROM product_categories child WHERE child.parent_id=c.id) AS child_count,
      pi.image_url,pi.source_url AS image_source_url,pi.attribution_text,pi.attribution_url,pi.provider AS image_provider,
      pi.license_name AS image_license_name,pi.license_url AS image_license_url
     FROM product_categories c
     LEFT JOIN product_categories parent ON parent.id=c.parent_id
     LEFT JOIN provider_images pi ON pi.id=c.image_external_id AND pi.category_id=c.id
     ${where}
     ORDER BY COALESCE(c.parent_id,c.id),c.display_order,${orderName},c.id
     LIMIT 1000`, []);
  const rows = (result.rows || []).map(normalizeCategoryRow);
  const rowsById = new Map(rows.map((row) => [Number(row.id), row]));
  const schemas = new Map();
  function categoryDepth(row) {
    let depth = 0;
    let parentId = row.parent_id;
    const seen = new Set([Number(row.id)]);
    while (parentId !== null && parentId !== undefined && depth < 8) {
      if (seen.has(Number(parentId))) break;
      seen.add(Number(parentId));
      const parent = rowsById.get(Number(parentId));
      if (!parent) break;
      depth += 1;
      parentId = parent.parent_id;
    }
    return depth;
  }
  function resolveSchema(row, seen = new Set()) {
    const id = Number(row.id);
    if (schemas.has(id)) return schemas.get(id);
    if (seen.has(id) || seen.size >= 8) return parseStoredJson(row.attribute_schema_json, []);
    const ancestors = new Set(seen);
    ancestors.add(id);
    const inherited = row.parent_id === null || row.parent_id === undefined ? []
      : resolveSchema(rowsById.get(Number(row.parent_id)) || { id: -1, parent_id: null, attribute_schema_json: "[]" }, ancestors);
    const merged = new Map(inherited.map((field) => [field.key, field]));
    for (const field of parseStoredJson(row.attribute_schema_json, [])) merged.set(field.key, field);
    const result = [...merged.values()];
    schemas.set(id, result);
    return result;
  }
  return rows.map((row) => ({
    ...categoryFields(row),
    depth: categoryDepth(row),
    effective_attribute_schema: resolveSchema(row),
  }));
}

async function lockHierarchy(tx) {
  if (tx.client === "postgres") await tx.run("LOCK TABLE product_categories IN SHARE ROW EXCLUSIVE MODE");
}

async function insertCategoryEvent(tx, { categoryId, adminId, action, beforeJson, afterJson }) {
  const params = [categoryId, adminId, action];
  let sql = `INSERT INTO category_admin_events(category_id,admin_id,action,before_json,after_json) VALUES(${ph(tx, 1)},${ph(tx, 2)},${ph(tx, 3)},`;
  if (beforeJson === undefined || beforeJson === null) sql += "NULL,"; else { params.push(JSON.stringify(beforeJson)); sql += `${ph(tx, params.length)},`; }
  if (afterJson === undefined || afterJson === null) sql += "NULL)"; else { params.push(JSON.stringify(afterJson)); sql += `${ph(tx, params.length)})`; }
  await tx.run(sql, params);
}

async function createCategory(inputDb, { name, description, slug, parentId, displayOrder, schemaValue, actorUserId }) {
  const db = handleOf(inputDb);
  return db.transaction(async (tx) => {
    await lockHierarchy(tx);
    if (parentId !== null) {
      const parent = await tx.queryOne(
        `SELECT id,active,parent_id FROM product_categories WHERE id=${ph(tx, 1)}`, [parentId]);
      if (!parent || !parent.active) return { outcome: "invalid_parent" };
      let ancestorId = parentId;
      let depth = 0;
      while (ancestorId !== null && depth <= 8) {
        const ancestor = await tx.queryOne(
          `SELECT parent_id FROM product_categories WHERE id=${ph(tx, 1)}`, [ancestorId]);
        ancestorId = ancestor?.parent_id ?? null;
        depth += 1;
      }
      if (depth > 8) return { outcome: "depth_exceeded" };
    }
    const activeLiteral = tx.client === "postgres" ? "TRUE" : "1";
    const params = [name, normalizeCategoryName(name), description, slug, parentId, displayOrder, JSON.stringify(schemaValue)];
    let categoryId;
    const insertSql = `INSERT INTO product_categories
      (name,normalized_name,description,active,slug,parent_id,display_order,attribute_schema_json,updated_at)
      VALUES(${ph(tx, 1)},${ph(tx, 2)},${ph(tx, 3)},${activeLiteral},${ph(tx, 4)},${ph(tx, 5)},${ph(tx, 6)},${ph(tx, 7)},CURRENT_TIMESTAMP)`;
    if (tx.client === "postgres") {
      const inserted = await tx.queryOne(`${insertSql} RETURNING id`, params);
      categoryId = Number(inserted.id);
    } else {
      const inserted = await tx.run(insertSql, params);
      categoryId = Number(inserted.lastId);
    }
    const created = normalizeCategoryRow(await tx.queryOne(
      `SELECT * FROM product_categories WHERE id=${ph(tx, 1)}`, [categoryId]));
    await insertCategoryEvent(tx, { categoryId, adminId: actorUserId, action: "created", afterJson: created });
    return { outcome: "created", category: created };
  });
}

async function updateCategory(inputDb, { categoryId, fields, actorUserId }) {
  const db = handleOf(inputDb);
  return db.transaction(async (tx) => {
    await lockHierarchy(tx);
    const rawCurrent = await tx.queryOne(
      `SELECT * FROM product_categories WHERE id=${ph(tx, 1)}`, [categoryId]);
    if (!rawCurrent) return { outcome: "missing" };
    const current = normalizeCategoryRow(rawCurrent);
    const nextParentId = fields.parentId === undefined ? current.parent_id : fields.parentId;
    if (nextParentId !== null) {
      if (nextParentId === categoryId) return { outcome: "cycle" };
      const parent = await tx.queryOne(
        `SELECT id,active,parent_id FROM product_categories WHERE id=${ph(tx, 1)}`, [nextParentId]);
      if (!parent || !parent.active) return { outcome: "invalid_parent" };
      let ancestorId = nextParentId;
      let depth = 0;
      while (ancestorId !== null && depth <= 8) {
        if (ancestorId === categoryId) return { outcome: "cycle" };
        const ancestor = await tx.queryOne(
          `SELECT parent_id FROM product_categories WHERE id=${ph(tx, 1)}`, [ancestorId]);
        ancestorId = ancestor?.parent_id ?? null;
        depth += 1;
      }
      if (depth > 8) return { outcome: "depth_exceeded" };
    }
    if (fields.active === false) {
      const activeLiteral = tx.client === "postgres" ? "TRUE" : "1";
      const activeChildren = await tx.queryOne(
        `SELECT COUNT(*) AS count FROM product_categories WHERE parent_id=${ph(tx, 1)} AND active=${activeLiteral}`, [categoryId]);
      if (Number(activeChildren.count) > 0) return { outcome: "active_children" };
    }
    const sets = ["updated_at=CURRENT_TIMESTAMP"];
    const params = [];
    const addSet = (column, value) => {
      params.push(value);
      sets.push(`${column}=${ph(tx, params.length)}`);
    };
    if (fields.name !== undefined) {
      addSet("name", fields.name);
      addSet("normalized_name", normalizeCategoryName(fields.name));
    }
    if (fields.description !== undefined) addSet("description", fields.description);
    if (fields.slug !== undefined) addSet("slug", fields.slug);
    if (fields.parentId !== undefined) addSet("parent_id", fields.parentId);
    if (fields.displayOrder !== undefined) addSet("display_order", fields.displayOrder);
    if (fields.active !== undefined) addSet("active", tx.client === "postgres" ? Boolean(fields.active) : (fields.active ? 1 : 0));
    if (fields.schemaValue !== undefined) addSet("attribute_schema_json", JSON.stringify(fields.schemaValue));
    params.push(categoryId);
    await tx.run(`UPDATE product_categories SET ${sets.join(",")} WHERE id=${ph(tx, params.length)}`, params);
    if (fields.schemaValue !== undefined) {
      const descendants = await tx.query(
        `WITH RECURSIVE subtree(id) AS (
          SELECT id FROM product_categories WHERE id=${ph(tx, 1)}
          UNION ALL SELECT child.id FROM product_categories child JOIN subtree parent ON child.parent_id=parent.id
        ) SELECT id FROM subtree`, [categoryId]);
      const categoryIds = (descendants.rows || []).map((row) => Number(row.id));
      if (categoryIds.length) {
        const marks = categoryIds.map((_, index) => ph(tx, index + 1)).join(",");
        const products = await tx.query(
          `SELECT id,category_id,attributes_json FROM products
           WHERE category_id IN (${marks}) AND archived_at IS NULL`, categoryIds);
        for (const product of products.rows || []) {
          const productSchema = await effectiveAttributeSchema(tx, Number(product.category_id));
          const validated = validateAttributeValues(parseStoredJson(product.attributes_json, {}), productSchema);
          if (validated.error) throw Object.assign(new Error("category_schema_incompatible"), { code: "CATEGORY_SCHEMA_INCOMPATIBLE" });
        }
      }
    }
    const updated = normalizeCategoryRow(await tx.queryOne(
      `SELECT * FROM product_categories WHERE id=${ph(tx, 1)}`, [categoryId]));
    await insertCategoryEvent(tx, { categoryId, adminId: actorUserId, action: "updated", beforeJson: current, afterJson: updated });
    return { outcome: "updated", category: updated };
  });
}

async function deleteCategory(inputDb, { categoryId, actorUserId }) {
  const db = handleOf(inputDb);
  return db.transaction(async (tx) => {
    await lockHierarchy(tx);
    const rawCategory = await tx.queryOne(
      `SELECT * FROM product_categories WHERE id=${ph(tx, 1)}`, [categoryId]);
    if (!rawCategory) return { outcome: "missing" };
    const category = normalizeCategoryRow(rawCategory);
    const products = await tx.queryOne(
      `SELECT COUNT(*) AS count FROM products WHERE category_id=${ph(tx, 1)}`, [categoryId]);
    const children = await tx.queryOne(
      `SELECT COUNT(*) AS count FROM product_categories WHERE parent_id=${ph(tx, 1)}`, [categoryId]);
    const productCount = Number(products.count || 0);
    const childCount = Number(children.count || 0);
    if (productCount || childCount) return { outcome: "in_use", productCount, childCount };
    await insertCategoryEvent(tx, { categoryId, adminId: actorUserId, action: "deleted", beforeJson: category });
    await tx.run(`DELETE FROM product_categories WHERE id=${ph(tx, 1)}`, [categoryId]);
    return { outcome: "deleted" };
  });
}

module.exports = {
  listCategories,
  createCategory,
  updateCategory,
  deleteCategory,
  effectiveAttributeSchema,
  categoryFields,
  normalizeCategoryRow,
  handleOf,
};
