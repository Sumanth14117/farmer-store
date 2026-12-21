const express = require("express");
const { all } = require("./sqlite");
const { requireAdmin } = require("./middleware");
const { PUBLIC_PRODUCT_PREDICATE } = require("./productVisibility");
const {
  slugifyCategory,
  validateAttributeSchema
} = require("./catalogueSchema");
const {
  listCategories,
  createCategory,
  updateCategory,
  deleteCategory,
  effectiveAttributeSchema,
  categoryFields
} = require("./repositories/adminCategoryRepository");

function isUniqueCategoryError(error) {
  return error?.code === "23505" ||
    (typeof error?.code === "string" && error.code.startsWith("SQLITE_CONSTRAINT") &&
      /UNIQUE constraint failed/i.test(String(error.message || "")));
}

function validationMessage(schema) {
  return schema?.error || "Invalid category details";
}

function createAdminCategoryRouter({ db, auth, sharedDb }) {
  const router = express.Router();
  const database = sharedDb || db;
  router.use(auth, requireAdmin);

  router.get("/", async (_req, res) => {
    try {
      return res.json({ categories: await listCategories(database, true) });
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
        schema.error) return res.status(400).json({ error: validationMessage(schema) });
    try {
      const result = await createCategory(database, {
        name,
        description,
        slug,
        parentId,
        displayOrder,
        schemaValue: schema.value,
        actorUserId: req.user.id
      });
      if (result.outcome === "invalid_parent") return res.status(400).json({ error: "Choose an active parent category" });
      if (result.outcome === "depth_exceeded") return res.status(400).json({ error: "Category hierarchy is limited to 8 levels" });
      return res.status(201).json({ category: categoryFields(result.category) });
    } catch (error) {
      if (isUniqueCategoryError(error)) return res.status(409).json({ error: "A category with that name or slug already exists" });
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
      return res.status(400).json({ error: validationMessage(schema) });
    }

    try {
      const result = await updateCategory(database, {
        categoryId: id,
        fields: { name, description, slug, parentId, displayOrder, active, schemaValue: schema?.value },
        actorUserId: req.user.id
      });
      if (result.outcome === "missing") return res.status(404).json({ error: "Category not found" });
      if (result.outcome === "cycle") return res.status(400).json({ error: "Category parent would create a cycle" });
      if (result.outcome === "invalid_parent") return res.status(400).json({ error: "Choose an active parent category" });
      if (result.outcome === "depth_exceeded") return res.status(400).json({ error: "Category hierarchy is limited to 8 levels" });
      if (result.outcome === "active_children") return res.status(409).json({ error: "Deactivate or move active child categories first" });
      return res.json({ category: categoryFields(result.category) });
    } catch (error) {
      if (error.code === "CATEGORY_SCHEMA_INCOMPATIBLE") return res.status(409).json({ error: "Attribute changes would invalidate existing product listings. Update those listings first." });
      if (isUniqueCategoryError(error)) return res.status(409).json({ error: "A category with that name or slug already exists" });
      return res.status(500).json({ error: "Unable to update category" });
    }
  });

  router.delete("/:id", async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: "Invalid category ID" });
    try {
      const result = await deleteCategory(database, { categoryId: id, actorUserId: req.user.id });
      if (result.outcome === "missing") return res.status(404).json({ error: "Category not found" });
      if (result.outcome === "in_use") return res.status(409).json({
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
