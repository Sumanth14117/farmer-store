"use strict";

const { insertAdminAuditEvent } = require("./adminAuditRepository");
const { PUBLIC_PRODUCT_PREDICATE } = require("../productVisibility");

function ph(db, n) {
  return db.client === "postgres" ? `$${n}` : "?";
}

// PostgreSQL translation of the SQLite public-product eligibility predicate.
// The recursive category ancestry logic is identical: every ancestor must be
// active, must exist, and must not form a cycle. PostgreSQL uses boolean
// columns and strpos/concat instead of printf/instr.
function pgActiveCategoryAncestryPredicate(categoryIdExpression) {
  return `(
    ${categoryIdExpression} IS NOT NULL
    AND EXISTS (SELECT 1 FROM product_categories assigned_category WHERE assigned_category.id=${categoryIdExpression})
    AND NOT EXISTS (
      WITH RECURSIVE category_ancestors(id,parent_id,active,path,has_cycle) AS (
        SELECT id,parent_id,active,'/' || id || '/',0
        FROM product_categories WHERE id=${categoryIdExpression}
        UNION ALL
        SELECT parent.id,parent.parent_id,parent.active,child.path || parent.id || '/',
          CASE WHEN strpos(child.path,'/' || parent.id || '/')>0 THEN 1 ELSE 0 END
        FROM product_categories parent
        JOIN category_ancestors child ON parent.id=child.parent_id
        WHERE child.has_cycle=0
      )
      SELECT 1 FROM category_ancestors
      WHERE active IS NOT TRUE OR has_cycle=1
        OR (parent_id IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM product_categories parent WHERE parent.id=category_ancestors.parent_id
        ))
    )
  )`;
}

const PG_PUBLIC_PRODUCT_PREDICATE = `p.approval_status='approved'
  AND p.available=true
  AND p.quantity>0
  AND p.archived_at IS NULL
  AND (p.owner_user_id IS NULL OR (u.status='active' AND u.role='farmer' AND a.status='approved'))
  AND ${pgActiveCategoryAncestryPredicate("p.category_id")}`;

function publicProductPredicate(db) {
  return db.client === "postgres" ? PG_PUBLIC_PRODUCT_PREDICATE : PUBLIC_PRODUCT_PREDICATE;
}

// Focused repository for the featured-products read path.
// Uses the shared database interface so the same code works against
// SQLite and PostgreSQL.
async function listFeaturedProducts(db) {
  const result = await db.query(
    "SELECT product_id, sort_order, featured_at FROM featured_products ORDER BY sort_order, featured_at, product_id"
  );
  return (result.rows || []).map((row) => ({
    product_id: row.product_id,
    sort_order: row.sort_order,
    featured_at: row.featured_at instanceof Date
      ? row.featured_at.toISOString().slice(0, 19).replace("T", " ")
      : row.featured_at,
  }));
}

// Adds a product to the featured list and writes the product.featured audit
// event in one transaction. The featured table holds at most 12 rows and has a
// unique sort_order, so PostgreSQL takes a table-level lock on this small table
// to serialize concurrent feature/unfeature operations like SQLite's write
// transaction queue. Returns { outcome: "unavailable" | "full" } or
// { outcome: "featured", added, sort_order }.
async function featureProduct(db, { productId, actorUserId, requestId = null } = {}) {
  return db.transaction(async (tx) => {
    if (tx.client === "postgres") await tx.run("LOCK TABLE featured_products IN SHARE ROW EXCLUSIVE MODE");
    const eligible = await tx.queryOne(
      `SELECT p.id FROM products p LEFT JOIN users u ON u.id=p.owner_user_id
        LEFT JOIN farmer_applications a ON a.user_id=u.id
        WHERE p.id=${ph(tx, 1)} AND ${publicProductPredicate(tx)}`,
      [productId]
    );
    if (!eligible) return { outcome: "unavailable" };
    const current = await tx.queryOne(`SELECT sort_order FROM featured_products WHERE product_id=${ph(tx, 1)}`, [productId]);
    if (current) return { outcome: "featured", added: false, sort_order: Number(current.sort_order) };
    const result = await tx.query("SELECT sort_order FROM featured_products ORDER BY sort_order");
    const rows = result.rows || [];
    if (rows.length >= 12) return { outcome: "full" };
    const used = new Set(rows.map((row) => Number(row.sort_order)));
    let order = 0;
    while (used.has(order)) order += 1;
    await tx.run(
      `INSERT INTO featured_products(product_id,featured_by,sort_order) VALUES(${ph(tx, 1)},${ph(tx, 2)},${ph(tx, 3)})`,
      [productId, actorUserId, order]
    );
    await insertAdminAuditEvent(tx, {
      actorUserId,
      action: "product.featured",
      entityType: "product",
      entityId: productId,
      metadata: { sort_order: order },
      requestId,
    });
    return { outcome: "featured", added: true, sort_order: order };
  });
}

// Removes a product from the featured list. The product.unfeatured audit event
// is written only when a row was actually removed, in the same transaction.
async function unfeatureProduct(db, { productId, actorUserId, requestId = null } = {}) {
  return db.transaction(async (tx) => {
    if (tx.client === "postgres") await tx.run("LOCK TABLE featured_products IN SHARE ROW EXCLUSIVE MODE");
    const removed = await tx.run(`DELETE FROM featured_products WHERE product_id=${ph(tx, 1)}`, [productId]);
    if (removed.rowCount === 1) {
      await insertAdminAuditEvent(tx, {
        actorUserId,
        action: "product.unfeatured",
        entityType: "product",
        entityId: productId,
        metadata: {},
        requestId,
      });
    }
    return { featured: false };
  });
}

module.exports = { listFeaturedProducts, featureProduct, unfeatureProduct, publicProductPredicate, pgActiveCategoryAncestryPredicate, PG_PUBLIC_PRODUCT_PREDICATE };
