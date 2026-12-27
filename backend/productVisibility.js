function activeCategoryAncestryPredicate(categoryIdExpression = "p.category_id") {
  return `(
    ${categoryIdExpression} IS NOT NULL
    AND EXISTS (SELECT 1 FROM product_categories assigned_category WHERE assigned_category.id=${categoryIdExpression})
    AND NOT EXISTS (
      WITH RECURSIVE category_ancestors(id,parent_id,active,path,has_cycle) AS (
        SELECT id,parent_id,active,printf('/%d/',id),0
        FROM product_categories WHERE id=${categoryIdExpression}
        UNION ALL
        SELECT parent.id,parent.parent_id,parent.active,child.path || parent.id || '/',
          CASE WHEN instr(child.path,printf('/%d/',parent.id))>0 THEN 1 ELSE 0 END
        FROM product_categories parent
        JOIN category_ancestors child ON parent.id=child.parent_id
        WHERE child.has_cycle=0
      )
      SELECT 1 FROM category_ancestors
      WHERE active<>TRUE OR has_cycle=1
        OR (parent_id IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM product_categories parent WHERE parent.id=category_ancestors.parent_id
        ))
    )
  )`;
}

function pgActiveCategoryAncestryPredicate(categoryIdExpression = "p.category_id") {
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

const ACTIVE_CATEGORY_ANCESTRY_PREDICATE = activeCategoryAncestryPredicate();
const PG_ACTIVE_CATEGORY_ANCESTRY_PREDICATE = pgActiveCategoryAncestryPredicate();

const PUBLIC_PRODUCT_PREDICATE = `p.approval_status='approved'
  AND p.available=TRUE
  AND p.quantity>0
  AND p.archived_at IS NULL
  AND COALESCE(p.is_demo,FALSE)=FALSE
  AND (p.owner_user_id IS NULL OR (u.status='active' AND u.role='farmer' AND a.status='approved' AND COALESCE(u.is_demo,FALSE)=FALSE))
  AND ${ACTIVE_CATEGORY_ANCESTRY_PREDICATE}`;

const PG_PUBLIC_PRODUCT_PREDICATE = `p.approval_status='approved'
  AND p.available=true
  AND p.quantity>0
  AND p.archived_at IS NULL
  AND COALESCE(p.is_demo,FALSE)=FALSE
  AND (p.owner_user_id IS NULL OR (u.status='active' AND u.role='farmer' AND a.status='approved' AND COALESCE(u.is_demo,FALSE)=FALSE))
  AND ${PG_ACTIVE_CATEGORY_ANCESTRY_PREDICATE}`;

function activeCategoryAncestryPredicateFor(db, categoryIdExpression = "p.category_id") {
  return db && db.client === "postgres"
    ? pgActiveCategoryAncestryPredicate(categoryIdExpression)
    : activeCategoryAncestryPredicate(categoryIdExpression);
}

function demoProductPredicate(db) {
  return `p.approval_status='approved'
    AND p.available=TRUE
    AND p.quantity>0
    AND p.archived_at IS NULL
    AND p.is_demo=TRUE
    AND (p.owner_user_id IS NULL OR (u.status='active' AND u.role='farmer' AND a.status='approved' AND COALESCE(u.is_demo,FALSE)=TRUE))
    AND ${activeCategoryAncestryPredicateFor(db, "p.category_id")}`;
}

function publicProductPredicate(db) {
  return db && db.client === "postgres" ? PG_PUBLIC_PRODUCT_PREDICATE : PUBLIC_PRODUCT_PREDICATE;
}

module.exports = {
  ACTIVE_CATEGORY_ANCESTRY_PREDICATE,
  PUBLIC_PRODUCT_PREDICATE,
  PG_ACTIVE_CATEGORY_ANCESTRY_PREDICATE,
  PG_PUBLIC_PRODUCT_PREDICATE,
  activeCategoryAncestryPredicate,
  pgActiveCategoryAncestryPredicate,
  activeCategoryAncestryPredicateFor,
  publicProductPredicate,
  demoProductPredicate
};
