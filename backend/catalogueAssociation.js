"use strict";

const { all, get, run, transaction } = require("./sqlite");
const { normalizeProductSearchText } = require("./productSearch");

const M14_SEED_PREFIX = "m14:";
const M13_SEED_PREFIX = "m13:";

function normalizedUnit(value) {
  return normalizeProductSearchText(value || "kg");
}

function seedKeySlug(seedKey) {
  const value = String(seedKey || "");
  if (value.startsWith(M14_SEED_PREFIX)) return value.slice(M14_SEED_PREFIX.length);
  if (value.startsWith(M13_SEED_PREFIX)) return value.slice(M13_SEED_PREFIX.length);
  return null;
}

function normalizeAnchor(row) {
  return {
    ...row,
    normalized_name: row.normalized_name || normalizeProductSearchText(row.name),
    normalized_unit: row.normalized_unit || normalizedUnit(row.unit),
  };
}

async function loadAssignableAnchors(db) {
  const rows = await all(db, `SELECT id,catalogue_seed_key,name,normalized_name,unit,normalized_unit,category_id
    FROM products
    WHERE owner_user_id IS NULL
      AND (catalogue_seed_key LIKE 'm14:%' OR catalogue_seed_key LIKE 'm13:%')
      AND archived_at IS NULL
    ORDER BY id`);
  return rows.map(normalizeAnchor);
}

// A match must use the exact normalized name and unit. A single candidate is matched
// even when category differs, so an exact listing is not silently hidden. Category is
// a tie-breaker only when several name/unit candidates exist and it identifies exactly
// one of them. Zero or unresolved multiple candidates stay unlinked so a name never
// creates a guessed association.
function matchAnchor(anchors, product = {}) {
  const name = product.normalized_name || normalizeProductSearchText(product.name);
  const unit = product.normalized_unit || normalizedUnit(product.unit);
  const categoryId = product.category_id === null || product.category_id === undefined || product.category_id === ""
    ? null
    : Number(product.category_id);
  let matches = (Array.isArray(anchors) ? anchors : []).filter((anchor) => {
    const normalized = anchor.normalized_name ? anchor : normalizeAnchor(anchor);
    return normalized.normalized_name === name && normalized.normalized_unit === unit;
  });
  if (matches.length === 0) return { status: "none" };
  if (matches.length > 1 && categoryId !== null) {
    const categoryMatches = matches.filter((anchor) => Number(anchor.category_id) === categoryId);
    if (categoryMatches.length === 1) matches = categoryMatches;
  }
  if (matches.length > 1) return { status: "ambiguous" };
  const anchor = matches[0];
  return {
    status: "matched",
    anchorId: anchor.id,
    slug: seedKeySlug(anchor.catalogue_seed_key),
    anchor,
  };
}

async function isAssignableCatalogueAnchor(db, id) {
  const row = await get(db, `SELECT id FROM products
    WHERE id=? AND owner_user_id IS NULL
      AND (catalogue_seed_key LIKE 'm14:%' OR catalogue_seed_key LIKE 'm13:%')
      AND archived_at IS NULL`, [id]);
  return Boolean(row);
}

async function resolveCatalogueProductForWrite(db, {
  catalogueProductId,
  name,
  unit,
  categoryId,
} = {}) {
  if (catalogueProductId !== undefined) {
    if (catalogueProductId === null || catalogueProductId === "") return { value: null };
    const id = Number(catalogueProductId);
    if (!Number.isSafeInteger(id) || id < 1) return { error: "Choose a valid catalogue product" };
    if (!(await isAssignableCatalogueAnchor(db, id))) return { error: "Choose a valid catalogue product" };
    return { value: id };
  }
  const anchors = await loadAssignableAnchors(db);
  const match = matchAnchor(anchors, { name, unit, categoryId });
  return {
    value: match.status === "matched" ? match.anchorId : null,
    match: match.status,
  };
}

async function catalogueLinkConflict(db, ownerUserId, anchorId, excludeId = null) {
  if (anchorId === null || anchorId === undefined) return null;
  if (excludeId === null || excludeId === undefined) {
    return get(db, "SELECT id,name FROM products WHERE owner_user_id=? AND catalogue_product_id=? LIMIT 1", [ownerUserId, anchorId]);
  }
  return get(db, "SELECT id,name FROM products WHERE owner_user_id=? AND catalogue_product_id=? AND id<>? LIMIT 1", [ownerUserId, anchorId, excludeId]);
}

async function runBackfillScan(db, { dryRun, onAfterUpdate } = {}) {
  const anchors = await loadAssignableAnchors(db);
  const rows = await all(db, `SELECT id,owner_user_id,name,normalized_name,unit,normalized_unit,category_id
    FROM products
    WHERE owner_user_id IS NOT NULL
      AND catalogue_product_id IS NULL
      AND archived_at IS NULL
      AND COALESCE(is_demo,FALSE)=FALSE
    ORDER BY id`);
  const result = {
    dryRun,
    scanned: rows.length,
    linked: 0,
    ambiguous: 0,
    unmatched: 0,
    conflicts: 0,
    proposed: [],
    ambiguousListings: [],
    unmatchedListings: [],
    conflictListings: [],
  };
  for (const row of rows) {
    const match = matchAnchor(anchors, row);
    if (match.status === "ambiguous") {
      result.ambiguous += 1;
      result.ambiguousListings.push({ product_id: row.id, name: row.name });
      continue;
    }
    if (match.status !== "matched") {
      result.unmatched += 1;
      result.unmatchedListings.push({ product_id: row.id, name: row.name });
      continue;
    }
    const conflict = await catalogueLinkConflict(db, row.owner_user_id, match.anchorId, row.id);
    if (conflict) {
      result.conflicts += 1;
      result.conflictListings.push({ product_id: row.id, name: row.name, anchor_id: match.anchorId, conflict_product_id: conflict.id });
      continue;
    }
    if (!dryRun) {
      const updated = await run(db, `UPDATE products SET catalogue_product_id=?
        WHERE id=? AND catalogue_product_id IS NULL`, [match.anchorId, row.id]);
      if (updated.changes !== 1) continue;
      if (typeof onAfterUpdate === "function") await onAfterUpdate(result.linked + 1, row);
    }
    result.proposed.push({ product_id: row.id, name: row.name, anchor_id: match.anchorId, anchor_slug: match.slug });
    result.linked += 1;
  }
  return result;
}

// Deterministic, idempotent backfill for legacy farmer listings. It uses the same
// exact name/unit rule as create/edit, skips conflicts with an existing linked offer
// from the same farmer, and commits every update in one transaction.
async function backfillCatalogueLinks(db, { dryRun = false, onAfterUpdate } = {}) {
  if (dryRun) return runBackfillScan(db, { dryRun: true });
  return transaction(db, () => runBackfillScan(db, { dryRun: false, onAfterUpdate }));
}

module.exports = {
  M14_SEED_PREFIX,
  backfillCatalogueLinks,
  catalogueLinkConflict,
  isAssignableCatalogueAnchor,
  loadAssignableAnchors,
  matchAnchor,
  resolveCatalogueProductForWrite,
  seedKeySlug,
};
