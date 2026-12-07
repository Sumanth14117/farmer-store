const express = require("express");
const { all, get, run, transaction } = require("./sqlite");
const { requireAdmin } = require("./middleware");
const { PUBLIC_PRODUCT_PREDICATE, activeCategoryAncestryPredicate } = require("./productVisibility");
const {
  normalizeCategoryName,
  slugifyCategory,
  validateAttributeSchema,
  validateAttributeValues,
  parseJson
} = require("./catalogueSchema");

function categoryFields(row) {
  return {
    ...row,
    active: Boolean(row.active),
    parent_id: row.parent_id === null ? null : Number(row.parent_id),
    attribute_schema: parseJson(row.attribute_schema_json, []),
    image: row.image_url ? {
      url: row.image_url,
      source_url: row.image_source_url,
      attribution_text: row.attribution_text,
      attribution_url: row.attribution_url,
      license_name: row.image_license_name,
      license_url: row.image_license_url,
      provider: row.image_provider
    } : null,
    product_count: Number(row.product_count || 0),
    child_count: Number(row.child_count || 0)
  };
}

async function effectiveAttributeSchema(db, categoryId) {
  const ancestors = [];
  let currentId = categoryId;
  for (let depth = 0; currentId !== null && depth < 8; depth += 1) {
    const category = await get(db, "SELECT id,parent_id,attribute_schema_json FROM product_categories WHERE id=?", [currentId]);
    if (!category) break;
    ancestors.push(parseJson(category.attribute_schema_json, []));
    currentId = category.parent_id;
  }
  const merged = new Map();
  for (const schema of ancestors.reverse()) for (const field of schema) merged.set(field.key, field);
  return [...merged.values()];
}

async function listCategories(db, includeInactive) {
  const where = includeInactive ? "" : `WHERE c.active=1 AND ${activeCategoryAncestryPredicate("c.id")}`;
  const rows = await all(db, `SELECT c.*,parent.name AS parent_name,
    (SELECT COUNT(*) FROM products p WHERE p.category_id=c.id AND p.archived_at IS NULL) AS product_count,
    (SELECT COUNT(*) FROM product_categories child WHERE child.parent_id=c.id) AS child_count,
    pi.image_url,pi.source_url AS image_source_url,pi.attribution_text,pi.attribution_url,pi.provider AS image_provider,
    pi.license_name AS image_license_name,pi.license_url AS image_license_url
    FROM product_categories c
    LEFT JOIN product_categories parent ON parent.id=c.parent_id
    LEFT JOIN provider_images pi ON pi.id=c.image_external_id AND pi.category_id=c.id
    ${where}
    ORDER BY COALESCE(c.parent_id,c.id),c.display_order,c.name COLLATE NOCASE,c.id
    LIMIT 1000`);
  const rowsById = new Map(rows.map((row) => [Number(row.id), row]));
  const schemas = new Map();
  function categoryDepth(row) {
    let depth = 0;
    let parentId = row.parent_id;
    const seen = new Set([Number(row.id)]);
    while (parentId !== null && depth < 8) {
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
    if (seen.has(id) || seen.size >= 8) return parseJson(row.attribute_schema_json, []);
    const ancestors = new Set(seen);
    ancestors.add(id);
    const inherited = row.parent_id === null ? [] : resolveSchema(rowsById.get(Number(row.parent_id)) || { id: -1, parent_id: null, attribute_schema_json: "[]" }, ancestors);
    const merged = new Map(inherited.map((field) => [field.key, field]));
    for (const field of parseJson(row.attribute_schema_json, [])) merged.set(field.key, field);
    const result = [...merged.values()];
    schemas.set(id, result);
    return result;
  }
  return rows.map((row) => ({
    ...categoryFields(row),
    depth: categoryDepth(row),
    effective_attribute_schema: resolveSchema(row)
  }));
}

function createAdminCategoryRouter({ db, auth }) {
  const router = express.Router();
  router.use(auth, requireAdmin);

  router.get("/", async (_req, res) => {
    try {
      return res.json({ categories: await listCategories(db, true) });
    } catch {
      return res.status(500).json({ error: "Unable to list categories" });
    }
  });

  router.post("/", async (req, res) => {
    const body = req.body || {};
    const name = typeof body.name === "string" ? body.name.trim().replace(/\s+/g, " ") : "";
    const description = typeof body.description === "string" ? body.description.trim() : "";
    const slug = body.slug === undefined ? slugifyCategory(name) : body.slug;
    const parentId = body.parent_id == null || body.parent_id === "" ? null : Number(body.parent_id);
    const displayOrder = body.display_order === undefined ? 0 : body.display_order;
    const schema = body.attribute_schema === undefined ? { value: [] } : validateAttributeSchema(body.attribute_schema);
    const allowed = new Set(["name", "description", "slug", "parent_id", "display_order", "attribute_schema"]);
    if (Object.keys(body).some((key) => !allowed.has(key)) ||
        name.length < 2 || name.length > 80 || /[<>]/.test(name) ||
        description.length > 500 || /[<>]/.test(description) ||
        typeof slug !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || slug.length > 80 ||
        (parentId !== null && (!Number.isSafeInteger(parentId) || parentId < 1)) ||
        !Number.isSafeInteger(displayOrder) || displayOrder < 0 || displayOrder > 100000 ||
        schema.error) return res.status(400).json({ error: schema.error || "Invalid category details" });
    try {
      const result = await transaction(db, async () => {
        if (parentId !== null) {
          const parent = await get(db, "SELECT id,active,parent_id FROM product_categories WHERE id=?", [parentId]);
          if (!parent || !parent.active) return { invalidParent: true };
          let ancestorId = parentId;
          let depth = 0;
          while (ancestorId !== null && depth <= 8) {
            const ancestor = await get(db, "SELECT parent_id FROM product_categories WHERE id=?", [ancestorId]);
            ancestorId = ancestor?.parent_id ?? null;
            depth += 1;
          }
          if (depth > 8) return { depthExceeded: true };
        }
        const inserted = await run(db, `INSERT INTO product_categories
          (name,normalized_name,description,active,slug,parent_id,display_order,attribute_schema_json,updated_at)
          VALUES(?,?,?,1,?,?,?,?,CURRENT_TIMESTAMP)`,
        [name, normalizeCategoryName(name), description, slug, parentId, displayOrder, JSON.stringify(schema.value)]);
        const category = await get(db, "SELECT * FROM product_categories WHERE id=?", [inserted.lastID]);
        await run(db, "INSERT INTO category_admin_events(category_id,admin_id,action,after_json) VALUES(?,?,'created',?)",
          [inserted.lastID, req.user.id, JSON.stringify(category)]);
        return { category };
      });
      if (result.invalidParent) return res.status(400).json({ error: "Choose an active parent category" });
      if (result.depthExceeded) return res.status(400).json({ error: "Category hierarchy is limited to 8 levels" });
      return res.status(201).json({ category: categoryFields(result.category) });
    } catch (error) {
      if (typeof error.code === "string" && error.code.startsWith("SQLITE_CONSTRAINT")) return res.status(409).json({ error: "A category with that name or slug already exists" });
      return res.status(500).json({ error: "Unable to create category" });
    }
  });

  router.patch("/:id", async (req, res) => {
    const id = Number(req.params.id);
    const body = req.body || {};
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: "Invalid category ID" });
    const allowed = new Set(["name", "description", "slug", "parent_id", "display_order", "active", "attribute_schema"]);
    if (!Object.keys(body).length || Object.keys(body).some((key) => !allowed.has(key))) return res.status(400).json({ error: "Invalid category details" });

    const name = body.name === undefined ? undefined : typeof body.name === "string" ? body.name.trim().replace(/\s+/g, " ") : null;
    const description = body.description === undefined ? undefined : typeof body.description === "string" ? body.description.trim() : null;
    const slug = body.slug === undefined ? undefined : body.slug;
    const parentId = body.parent_id === undefined ? undefined : body.parent_id == null || body.parent_id === "" ? null : Number(body.parent_id);
    const displayOrder = body.display_order;
    const active = body.active;
    const schema = body.attribute_schema === undefined ? undefined : validateAttributeSchema(body.attribute_schema);
    if ((name !== undefined && (name === null || name.length < 2 || name.length > 80 || /[<>]/.test(name))) ||
        (description !== undefined && (description === null || description.length > 500 || /[<>]/.test(description))) ||
        (slug !== undefined && (typeof slug !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || slug.length > 80)) ||
        (parentId !== undefined && parentId !== null && (!Number.isSafeInteger(parentId) || parentId < 1)) ||
        (displayOrder !== undefined && (!Number.isSafeInteger(displayOrder) || displayOrder < 0 || displayOrder > 100000)) ||
        (active !== undefined && typeof active !== "boolean") || schema?.error) {
      return res.status(400).json({ error: schema?.error || "Invalid category details" });
    }

    try {
      const result = await transaction(db, async () => {
        const current = await get(db, "SELECT * FROM product_categories WHERE id=?", [id]);
        if (!current) return { missing: true };
        const nextParentId = parentId === undefined ? current.parent_id : parentId;
        if (nextParentId !== null) {
          if (nextParentId === id) return { cycle: true };
          const parent = await get(db, "SELECT id,active,parent_id FROM product_categories WHERE id=?", [nextParentId]);
          if (!parent || !parent.active) return { invalidParent: true };
          let ancestorId = nextParentId;
          let depth = 0;
          while (ancestorId !== null && depth <= 8) {
            if (ancestorId === id) return { cycle: true };
            const ancestor = await get(db, "SELECT parent_id FROM product_categories WHERE id=?", [ancestorId]);
            ancestorId = ancestor?.parent_id ?? null;
            depth += 1;
          }
          if (depth > 8) return { depthExceeded: true };
        }
        if (active === false) {
          const activeChildren = await get(db, "SELECT COUNT(*) AS count FROM product_categories WHERE parent_id=? AND active=1", [id]);
          if (activeChildren.count > 0) return { activeChildren: true };
        }
        const sets = ["updated_at=CURRENT_TIMESTAMP"];
        const params = [];
        if (name !== undefined) { sets.push("name=?", "normalized_name=?"); params.push(name, normalizeCategoryName(name)); }
        if (description !== undefined) { sets.push("description=?"); params.push(description); }
        if (slug !== undefined) { sets.push("slug=?"); params.push(slug); }
        if (parentId !== undefined) { sets.push("parent_id=?"); params.push(parentId); }
        if (displayOrder !== undefined) { sets.push("display_order=?"); params.push(displayOrder); }
        if (active !== undefined) { sets.push("active=?"); params.push(active ? 1 : 0); }
        if (schema !== undefined) { sets.push("attribute_schema_json=?"); params.push(JSON.stringify(schema.value)); }
        params.push(id);
        await run(db, `UPDATE product_categories SET ${sets.join(",")} WHERE id=?`, params);
        if (schema !== undefined) {
          const descendants = await all(db, `WITH RECURSIVE subtree(id) AS (
            SELECT id FROM product_categories WHERE id=?
            UNION ALL SELECT child.id FROM product_categories child JOIN subtree parent ON child.parent_id=parent.id
          ) SELECT id FROM subtree`, [id]);
          const categoryIds = descendants.map((category) => category.id);
          if (categoryIds.length) {
            const products = await all(db, `SELECT id,category_id,attributes_json FROM products
              WHERE category_id IN (${categoryIds.map(() => "?").join(",")}) AND archived_at IS NULL`, categoryIds);
            for (const product of products) {
              const productSchema = await effectiveAttributeSchema(db, product.category_id);
              const validated = validateAttributeValues(parseJson(product.attributes_json, {}), productSchema);
              if (validated.error) throw Object.assign(new Error("category_schema_incompatible"), { code: "CATEGORY_SCHEMA_INCOMPATIBLE" });
            }
          }
        }
        const updated = await get(db, "SELECT * FROM product_categories WHERE id=?", [id]);
        await run(db, "INSERT INTO category_admin_events(category_id,admin_id,action,before_json,after_json) VALUES(?,?,'updated',?,?)",
          [id, req.user.id, JSON.stringify(current), JSON.stringify(updated)]);
        return { category: updated };
      });
      if (result.missing) return res.status(404).json({ error: "Category not found" });
      if (result.cycle) return res.status(400).json({ error: "Category parent would create a cycle" });
      if (result.invalidParent) return res.status(400).json({ error: "Choose an active parent category" });
      if (result.depthExceeded) return res.status(400).json({ error: "Category hierarchy is limited to 8 levels" });
      if (result.activeChildren) return res.status(409).json({ error: "Deactivate or move active child categories first" });
      return res.json({ category: categoryFields(result.category) });
    } catch (error) {
      if (error.code === "CATEGORY_SCHEMA_INCOMPATIBLE") return res.status(409).json({ error: "Attribute changes would invalidate existing product listings. Update those listings first." });
      if (typeof error.code === "string" && error.code.startsWith("SQLITE_CONSTRAINT")) return res.status(409).json({ error: "A category with that name or slug already exists" });
      return res.status(500).json({ error: "Unable to update category" });
    }
  });

  router.delete("/:id", async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: "Invalid category ID" });
    try {
      const result = await transaction(db, async () => {
        const category = await get(db, "SELECT * FROM product_categories WHERE id=?", [id]);
        if (!category) return { missing: true };
        const products = await get(db, "SELECT COUNT(*) AS count FROM products WHERE category_id=?", [id]);
        const children = await get(db, "SELECT COUNT(*) AS count FROM product_categories WHERE parent_id=?", [id]);
        if (products.count || children.count) return { inUse: true, productCount: products.count, childCount: children.count };
        await run(db, "INSERT INTO category_admin_events(category_id,admin_id,action,before_json) VALUES(?,?,'deleted',?)",
          [id, req.user.id, JSON.stringify(category)]);
        await run(db, "DELETE FROM product_categories WHERE id=?", [id]);
        return { deleted: true };
      });
      if (result.missing) return res.status(404).json({ error: "Category not found" });
      if (result.inUse) return res.status(409).json({
        error: "Categories with products or child categories cannot be deleted",
        product_count: result.productCount,
        child_count: result.childCount
      });
      return res.status(204).end();
    } catch {
      return res.status(500).json({ error: "Unable to delete category" });
    }
  });

  return router;
}

async function getPublicCategories(db) {
  const rows = await listCategories(db, false);
  const counts = await all(db, `SELECT p.category_id,COUNT(*) AS count FROM products p
    LEFT JOIN users u ON u.id=p.owner_user_id
    LEFT JOIN farmer_applications a ON a.user_id=u.id
    WHERE ${PUBLIC_PRODUCT_PREDICATE}
    GROUP BY p.category_id`);
  const countById = new Map(counts.map((row) => [Number(row.category_id), Number(row.count)]));
  // The public product filter includes descendant categories. Aggregate counts the
  // same way so a top-level chip never claims fewer products than selecting it shows.
  const parentById = new Map(rows.map((row) => [Number(row.id), row.parent_id === null || row.parent_id === undefined ? null : Number(row.parent_id)]));
  const aggregateById = new Map();
  for (const [categoryId, count] of countById) {
    const seen = new Set();
    let current = categoryId;
    while (current !== null && Number.isSafeInteger(current) && parentById.has(current) && !seen.has(current)) {
      seen.add(current);
      aggregateById.set(current, (aggregateById.get(current) || 0) + count);
      current = parentById.get(current);
    }
  }
  const categoryMap = new Map(rows.map((row) => [row.id, { ...row, product_count: aggregateById.get(Number(row.id)) || 0 }]));
  return [...categoryMap.values()];
}

module.exports = { createAdminCategoryRouter, effectiveAttributeSchema, getPublicCategories, categoryFields };
