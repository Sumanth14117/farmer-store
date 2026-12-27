"use strict";

const express = require("express");
const { all: sqliteAll } = require("./sqlite");
async function dbAll(db, text, params) {
  if (typeof db.query === "function") {
    const result = await db.query(text, params);
    return result.rows || [];
  }
  return sqliteAll(db, text, params);
}
const { publicProductPredicate } = require("./productVisibility");
function demoMarketplaceEnabled() {
  return process.env.DEMO_MARKETPLACE_ENABLED === "true" || process.env.DEMO_MARKETPLACE === "true";
}
function demoMarketplacePredicate(db) {
  if (!demoMarketplaceEnabled()) return publicProductPredicate(db);
  const { activeCategoryAncestryPredicateFor } = require("./productVisibility");
  return `p.approval_status='approved'
    AND p.available=TRUE
    AND p.quantity>0
    AND p.archived_at IS NULL
    AND u.status='active' AND u.role='farmer' AND a.status='approved'
    AND ${activeCategoryAncestryPredicateFor(db, "p.category_id")}`;
}
const { getDefaultCatalogueRepository } = require("./catalogueRepository");
const { loadAssignableAnchors, matchAnchor, seedKeySlug } = require("./catalogueAssociation");
const { normalizeProductSearchText } = require("./productSearch");
const { encodeCursor, decodeCursor } = require("./paginationCursor");

const MAX_OFFERS_PER_PRODUCT = 10;
const DETAIL_OFFER_LIMIT = 25;
const DEFAULT_OFFER_PAGE_SIZE = 24;
const VALID_OFFER_PRICE_SQL = "((p.price_minor IS NOT NULL AND p.price_minor > 0) OR (p.price_minor IS NULL AND p.price > 0))";

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u;

function parseListQuery(query) {
  const known = new Set(["q", "category", "limit", "offset"]);
  if (Object.keys(query || {}).some((key) => !known.has(key))) return { error: "Unsupported catalogue parameter" };
  const rawQ = query.q === undefined ? "" : query.q;
  const rawCategory = query.category === undefined ? "" : query.category;
  if (typeof rawQ !== "string" || typeof rawCategory !== "string") return { error: "Invalid catalogue filter" };
  if (CONTROL_CHARACTERS.test(rawQ) || CONTROL_CHARACTERS.test(rawCategory)) return { error: "Invalid catalogue filter" };
  if (rawQ.length > 100) return { error: "Search must be 100 characters or fewer" };
  if (rawCategory.length > 80) return { error: "Category filter is too long" };
  const limit = query.limit === undefined ? 24 : Number(query.limit);
  const offset = query.offset === undefined ? 0 : Number(query.offset);
  if (!Number.isInteger(limit) || limit < 1 || limit > 60) return { error: "limit must be an integer between 1 and 60" };
  if (!Number.isSafeInteger(offset) || offset < 0) return { error: "offset must be a non-negative safe integer" };
  return { value: { q: rawQ, category: rawCategory.trim(), limit, offset } };
}

function parseOfferQuery(query) {
  const known = new Set(["limit", "cursor"]);
  if (Object.keys(query || {}).some((key) => !known.has(key))) return { error: "Unsupported offer parameter" };
  const limit = query.limit === undefined ? DEFAULT_OFFER_PAGE_SIZE : Number(query.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 60) return { error: "limit must be an integer between 1 and 60" };
  const cursor = query.cursor === undefined ? null : String(query.cursor);
  if (cursor !== null && !decodeCursor(cursor)) return { error: "Invalid or mismatched pagination cursor" };
  return { value: { limit, cursor } };
}

function parseUnmatchedQuery(query) {
  const known = new Set(["q", "category", "limit", "cursor"]);
  if (Object.keys(query || {}).some((key) => !known.has(key))) return { error: "Unsupported catalogue parameter" };
  const rawQ = query.q === undefined ? "" : query.q;
  const rawCategory = query.category === undefined ? "" : query.category;
  if (typeof rawQ !== "string" || typeof rawCategory !== "string") return { error: "Invalid catalogue filter" };
  if (CONTROL_CHARACTERS.test(rawQ) || CONTROL_CHARACTERS.test(rawCategory)) return { error: "Invalid catalogue filter" };
  if (rawQ.length > 100) return { error: "Search must be 100 characters or fewer" };
  if (rawCategory.length > 80) return { error: "Category filter is too long" };
  const limit = query.limit === undefined ? 12 : Number(query.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 60) return { error: "limit must be an integer between 1 and 60" };
  const cursor = query.cursor === undefined ? null : String(query.cursor);
  if (cursor !== null && !decodeCursor(cursor)) return { error: "Invalid or mismatched pagination cursor" };
  return { value: { q: rawQ, category: rawCategory.trim(), limit, cursor } };
}

function offerPrice(row) {
  const price = Number(row.price_minor ?? Math.round(Number(row.price) * 100)) / 100;
  return Number.isFinite(price) && price > 0 ? price : null;
}

function makeEligibleOffer(row) {
  const price = offerPrice(row);
  if (price === null) return null;
  return {
    offer_id: row.id,
    product_id: row.id,
    name: row.name,
    price,
    unit: row.unit || "kg",
    quantity: Number(row.quantity || 0),
    available: Boolean(row.available) && Number(row.quantity || 0) > 0,
    farmer_name: row.farmer_name || "Farmer",
    farmer_public_id: row.farmer_public_id || null,
    farmer_location: [row.farmer_city, row.farmer_district, row.farmer_state].filter(Boolean).join(", "),
    farmer_is_demo: Boolean(row.farmer_is_demo),
    demo: Boolean(row.farmer_is_demo || row.offer_is_demo),
  };
}

// Returns a map of slug -> { offers, total, has_more, next_cursor }. Every eligible linked offer and every
// eligible unlinked legacy listing that exactly matches one anchor is collected,
// deduplicated by listing ID, sorted deterministically by effective price then listing ID,
// and paginated with a keyset cursor. Mutable price changes between requests can move
// listings across the cursor boundary; callers should deduplicate listing IDs client-side.
async function eligibleOffersForSlugs(db, slugs, offerLimit = MAX_OFFERS_PER_PRODUCT, cursorPayload = null) {
  const uniqueSlugs = [...new Set((Array.isArray(slugs) ? slugs : []).map(String).filter(Boolean))];
  const offersBySlug = new Map(uniqueSlugs.map((slug) => [slug, { rows: [], offers: [], total: 0 }]));
  if (!uniqueSlugs.length) return offersBySlug;

  const anchors = await loadAssignableAnchors(db);

  const seedKeys = uniqueSlugs.map((slug) => `${String(slug).startsWith("m13-") ? "m13" : "m14"}:${slug}`);
  const predicate = demoMarketplacePredicate(db);
  const linkedRows = await dbAll(db, `SELECT anchor.catalogue_seed_key,p.id,p.name,p.price_minor,p.price,p.unit,p.quantity,p.available,
      COALESCE(NULLIF(a.farm_name,''),u.name) AS farmer_name,
      a.public_id AS farmer_public_id,a.city_village AS farmer_city,a.district AS farmer_district,a.state AS farmer_state,
      u.is_demo AS farmer_is_demo,p.is_demo AS offer_is_demo,
      p.owner_user_id
    FROM products p
    JOIN products anchor ON anchor.id=p.catalogue_product_id
    JOIN users u ON u.id=p.owner_user_id
    JOIN farmer_applications a ON a.user_id=u.id
    LEFT JOIN product_categories c ON c.id=p.category_id
    WHERE anchor.catalogue_seed_key IN (${seedKeys.map(() => "?").join(",")})
      AND anchor.owner_user_id IS NULL
      AND p.owner_user_id IS NOT NULL
      AND ${VALID_OFFER_PRICE_SQL}
      AND ${predicate}
    ORDER BY anchor.catalogue_seed_key ASC,p.price_minor ASC,p.id ASC`, seedKeys);

  for (const row of linkedRows) {
    const slug = seedKeySlug(row.catalogue_seed_key);
    const entry = offersBySlug.get(slug);
    const price = offerPrice(row);
    if (!entry || price === null) continue;
    const cents = row.price_minor != null && Number(row.price_minor) > 0 ? Number(row.price_minor) : Math.round(Number(row.price) * 100);
    entry.rows.push({ row, price, cents, id: Number(row.id) });
  }

  // Candidate names come from every anchor in the requested slugs. The exact
  // matchAnchor rule then resolves duplicates by category, so a legacy listing
  // is included only under the anchor that matchAnchor actually selects.
  const candidateNames = new Set();
  for (const slug of uniqueSlugs) {
    for (const anchor of anchors) {
      if (seedKeySlug(anchor.catalogue_seed_key) === slug) candidateNames.add(anchor.normalized_name);
    }
  }
  if (candidateNames.size) {
    const names = [...candidateNames];
    const legacyRows = await dbAll(db, `SELECT p.id,p.name,p.normalized_name,p.unit,p.normalized_unit,p.category_id,p.owner_user_id,
        p.price_minor,p.price,p.quantity,p.available,
        COALESCE(NULLIF(a.farm_name,''),u.name) AS farmer_name,
        a.public_id AS farmer_public_id,a.city_village AS farmer_city,a.district AS farmer_district,a.state AS farmer_state
      FROM products p
      JOIN users u ON u.id=p.owner_user_id
      JOIN farmer_applications a ON a.user_id=u.id
      LEFT JOIN product_categories c ON c.id=p.category_id
      WHERE p.owner_user_id IS NOT NULL AND p.catalogue_product_id IS NULL
        AND COALESCE(p.is_demo,FALSE)=FALSE
        AND p.normalized_name IN (${names.map(() => "?").join(",")})
        AND ${VALID_OFFER_PRICE_SQL}
        AND ${predicate}
      ORDER BY p.price_minor ASC,p.id ASC`, names);
    for (const row of legacyRows) {
      const match = matchAnchor(anchors, row);
      if (match.status !== "matched") continue;
      const entry = offersBySlug.get(match.slug);
      const price = offerPrice(row);
      if (!entry || price === null) continue;
      const cents = row.price_minor != null && Number(row.price_minor) > 0 ? Number(row.price_minor) : Math.round(Number(row.price) * 100);
      entry.rows.push({ row, price, cents, id: Number(row.id) });
    }
  }

  for (const [slug, entry] of offersBySlug) {
    const deduplicated = new Map();
    for (const item of entry.rows) deduplicated.set(Number(item.id), item);
    let items = [...deduplicated.values()].sort((left, right) => left.cents - right.cents || left.id - right.id);
    entry.total = items.length;
    const cursor = cursorPayload && cursorPayload.k === "offers" && cursorPayload.s === slug ? cursorPayload : null;
    if (cursor) {
      items = items.filter((item) => item.cents > cursor.p || (item.cents === cursor.p && item.id > cursor.i));
    }
    const pageItems = items.slice(0, offerLimit + 1);
    const hasMore = pageItems.length > offerLimit;
    const visible = pageItems.slice(0, offerLimit);
    entry.offers = visible.map((item) => makeEligibleOffer(item.row)).filter(Boolean);
    entry.has_more = hasMore;
    entry.next_cursor = hasMore && visible.length
      ? encodeCursor({ v: 1, k: "offers", s: slug, p: visible[visible.length - 1].cents, i: visible[visible.length - 1].id })
      : null;
    delete entry.rows;
  }
  return offersBySlug;
}

async function eligibleOffersForCataloguePage(db, slug, limit = DETAIL_OFFER_LIMIT, cursorPayload = null) {
  const map = await eligibleOffersForSlugs(db, [slug], limit, cursorPayload);
  return map.get(String(slug || "")) || { offers: [], total: 0, has_more: false, next_cursor: null };
}

async function eligibleOffersForCatalogue(db, slug) {
  const page = await eligibleOffersForCataloguePage(db, slug, DETAIL_OFFER_LIMIT, 0);
  return page.offers;
}

async function eligibleOfferCounts(db, slugs) {
  const map = await eligibleOffersForSlugs(db, slugs, 1, null);
  const counts = new Map();
  for (const [slug, entry] of map) counts.set(slug, Number(entry.total || 0));
  return counts;
}

// Publicly eligible farmer listings without a catalogue association and without a
// safe exact-name fallback. Ambiguous listings stay here so they remain visible
// without guessing an association.
async function unmatchedEligibleOffers(db, { q = "", categoryName = "", categorySlug = "", limit = 12, cursorPayload = null } = {}) {
  const anchors = await loadAssignableAnchors(db);
  const predicate = demoMarketplacePredicate(db);
  const rows = await dbAll(db, `SELECT p.id,p.name,p.normalized_name,p.description,p.unit,p.normalized_unit,p.category_id,p.owner_user_id,
      p.price_minor,p.price,p.quantity,p.available,
      COALESCE(NULLIF(a.farm_name,''),u.name) AS farmer_name,
      a.public_id AS farmer_public_id,a.city_village AS farmer_city,a.district AS farmer_district,a.state AS farmer_state,
      c.name AS category_name
    FROM products p
    JOIN users u ON u.id=p.owner_user_id
    JOIN farmer_applications a ON a.user_id=u.id
    LEFT JOIN product_categories c ON c.id=p.category_id
    WHERE p.owner_user_id IS NOT NULL
      AND p.catalogue_product_id IS NULL
      ${demoMarketplaceEnabled() ? "" : "AND COALESCE(p.is_demo,FALSE)=FALSE"}
      AND ${VALID_OFFER_PRICE_SQL}
      AND ${predicate}
    ORDER BY p.id ASC`);
  const categories = await dbAll(db, "SELECT id,name,parent_id FROM product_categories");
  const categoryById = new Map(categories.map((row) => [Number(row.id), row]));
  function rootCategoryName(categoryId) {
    let current = categoryById.get(Number(categoryId));
    const seen = new Set();
    while (current && current.parent_id !== null && current.parent_id !== undefined && !seen.has(Number(current.id))) {
      seen.add(Number(current.id));
      const parent = categoryById.get(Number(current.parent_id));
      if (!parent) break;
      current = parent;
    }
    return current?.name || null;
  }
  const needle = normalizeProductSearchText(q || "");
  const filtered = rows.filter((row) => {
    const match = matchAnchor(anchors, row);
    if (match.status === "matched") return false;
    if (categoryName && rootCategoryName(row.category_id) !== categoryName) return false;
    if (!needle) return true;
    const haystack = normalizeProductSearchText([
      row.name, row.description, row.category_name, row.farmer_name, row.farmer_city, row.farmer_district, row.farmer_state, row.unit,
    ].filter(Boolean).join(" "));
    return haystack.includes(needle);
  });
  const total = filtered.length;
  const cursorId = cursorPayload && cursorPayload.k === "unmatched" ? cursorPayload.i : null;
  const afterCursor = cursorId === null
    ? filtered
    : filtered.filter((row) => Number(row.id) > cursorId);
  const pageRows = afterCursor.slice(0, limit + 1);
  const hasMore = pageRows.length > limit;
  const visibleRows = pageRows.slice(0, limit);
  const offers = visibleRows
    .map((row) => {
      const offer = makeEligibleOffer(row);
      return offer ? { ...offer, category_name: row.category_name || null } : null;
    })
    .filter(Boolean);
  const nextCursor = hasMore && visibleRows.length
    ? encodeCursor({ v: 1, k: "unmatched", s: String(categorySlug || ""), f: normalizeProductSearchText(q || ""), i: Number(visibleRows[visibleRows.length - 1].id) })
    : null;
  return { offers, total, limit, has_more: hasMore, next_cursor: nextCursor };
}

function createCatalogueRouter({ db, catalogue = getDefaultCatalogueRepository() }) {
  const router = express.Router();

  router.get("/", async (req, res) => {
    const parsed = parseListQuery(req.query);
    if (parsed.error) return res.status(400).json({ error: parsed.error });
    const result = catalogue.list(parsed.value);
    if (result.error) return res.status(400).json({ error: result.error });
    try {
      const counts = await eligibleOfferCounts(db, (result.products || []).map((product) => product.slug));
      const products = (result.products || []).map((product) => ({
        ...product,
        available_offer_count: counts.get(product.slug) || 0,
      }));
      return res.json({ ...result, products });
    } catch {
      return res.status(500).json({ error: "Unable to load catalogue" });
    }
  });

  router.get("/categories", (req, res) => {
    if (Object.keys(req.query || {}).length) return res.status(400).json({ error: "Unsupported catalogue parameter" });
    return res.json(catalogue.categories());
  });

  router.get("/anchors", async (req, res) => {
    if (Object.keys(req.query || {}).length) return res.status(400).json({ error: "Unsupported catalogue parameter" });
    try {
      const rows = await dbAll(db, `SELECT p.id,p.name,p.unit,p.catalogue_seed_key,COALESCE(c.name,'') AS category_name
        FROM products p
        LEFT JOIN product_categories c ON c.id=p.category_id
        WHERE p.owner_user_id IS NULL
          AND (p.catalogue_seed_key LIKE 'm14:%' OR p.catalogue_seed_key LIKE 'm13:%')
          AND p.archived_at IS NULL
        ORDER BY p.name COLLATE NOCASE ASC,p.id ASC`);
      return res.json({
        anchors: rows.map((row) => ({
          id: Number(row.id),
          name: row.name,
          slug: seedKeySlug(row.catalogue_seed_key),
          unit: row.unit || "kg",
          category: row.category_name || "",
        })),
      });
    } catch {
      return res.status(500).json({ error: "Unable to load catalogue products" });
    }
  });

  router.get("/shopping-home", async (req, res) => {
    const parsed = parseListQuery(req.query);
    if (parsed.error) return res.status(400).json({ error: parsed.error });
    try {
      const result = catalogue.list(parsed.value);
      if (result.error) return res.status(400).json({ error: result.error });
      const catalogueProducts = result.products || [];
      const offersBySlug = await eligibleOffersForSlugs(db, catalogueProducts.map((product) => product.slug), MAX_OFFERS_PER_PRODUCT);
      const products = catalogueProducts.map((product) => {
        const entry = offersBySlug.get(product.slug);
        return {
          slug: product.slug,
          name: product.name,
          category: product.category,
          category_slug: product.category_slug,
          subcategory: product.subcategory,
          description: product.description,
          image: product.image ? { url: product.image.url } : null,
          offers: entry?.offers || [],
          available_offer_count: entry?.total || 0,
        };
      });
      const categories = catalogue.categories();
      return res.json({
        products,
        total: result.total,
        total_catalogue: categories.total_products,
        limit: result.limit,
        offset: result.offset,
        has_more: result.offset + products.length < result.total,
        offer_limit: MAX_OFFERS_PER_PRODUCT,
        categories: categories.categories,
        offer_policy: "Every catalogue product is shown. Selling prices, stock and sellers appear only for eligible farmer offers linked by exact catalogue identity; catalogue information alone is not an offer.",
      });
    } catch {
      return res.status(500).json({ error: "Unable to load shopping home" });
    }
  });

  router.get("/shopping-home/unmatched", async (req, res) => {
    const parsed = parseUnmatchedQuery(req.query);
    if (parsed.error) return res.status(400).json({ error: parsed.error });
    const categories = catalogue.categories().categories || [];
    let categoryName = "";
    if (parsed.value.category) {
      const selected = categories.find((category) => category.slug === parsed.value.category);
      if (!selected) return res.status(400).json({ error: "Unknown catalogue category" });
      categoryName = selected.name;
    }
    let cursorPayload = null;
    if (parsed.value.cursor) {
      const decoded = decodeCursor(parsed.value.cursor);
      const expectedFilter = normalizeProductSearchText(parsed.value.q || "");
      if (!decoded || decoded.k !== "unmatched" || decoded.s !== parsed.value.category || decoded.f !== expectedFilter) {
        return res.status(400).json({ error: "Invalid or mismatched pagination cursor" });
      }
      cursorPayload = decoded;
    }
    try {
      const page = await unmatchedEligibleOffers(db, {
        q: parsed.value.q,
        categoryName,
        categorySlug: parsed.value.category,
        limit: parsed.value.limit,
        cursorPayload,
      });
      return res.json({
        ...page,
        offer_policy: "These are real eligible farmer listings that do not have a catalogue association. Names, prices, stock and sellers come from the listings.",
      });
    } catch {
      return res.status(500).json({ error: "Unable to load unmatched farmer offers" });
    }
  });

  router.get("/:slug/offers", async (req, res) => {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(req.params.slug || "")) return res.status(404).json({ error: "Catalogue product not found" });
    const product = catalogue.getProduct(req.params.slug);
    if (!product) return res.status(404).json({ error: "Catalogue product not found" });
    const parsed = parseOfferQuery(req.query);
    if (parsed.error) return res.status(400).json({ error: parsed.error });
    let cursorPayload = null;
    if (parsed.value.cursor) {
      const decoded = decodeCursor(parsed.value.cursor);
      if (!decoded || decoded.k !== "offers" || decoded.s !== product.slug) {
        return res.status(400).json({ error: "Invalid or mismatched pagination cursor" });
      }
      cursorPayload = decoded;
    }
    try {
      const page = await eligibleOffersForCataloguePage(db, product.slug, parsed.value.limit, cursorPayload);
      return res.json({
        slug: product.slug,
        name: product.name,
        offers: page.offers,
        total: page.total,
        limit: parsed.value.limit,
        has_more: page.has_more,
        next_cursor: page.next_cursor,
        offer_policy: "Seller, price and stock details appear only for eligible farmer offers linked to this catalogue product. Catalogue information alone is not an offer.",
      });
    } catch {
      return res.status(500).json({ error: "Unable to load catalogue offers" });
    }
  });

  router.get("/:slug", async (req, res) => {
    if (Object.keys(req.query || {}).length) return res.status(400).json({ error: "Unsupported catalogue parameter" });
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(req.params.slug || "")) return res.status(404).json({ error: "Catalogue product not found" });
    const product = catalogue.getProduct(req.params.slug);
    if (!product) return res.status(404).json({ error: "Catalogue product not found" });
    try {
      const offers = await eligibleOffersForCatalogue(db, product.slug);
      return res.json({
        catalogue_product: { ...product, offers },
        offer_policy: "Seller, price and stock details appear only for eligible farmer offers linked to this catalogue product. Catalogue information alone is not an offer.",
      });
    } catch {
      return res.status(500).json({ error: "Unable to load catalogue product" });
    }
  });

  return router;
}

function createCatalogueImageRouter({ catalogue = getDefaultCatalogueRepository() } = {}) {
  const router = express.Router();
  router.get("/:key", async (req, res) => {
    res.set("Cache-Control", "no-store");
    const key = req.params.key || "";
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*\.webp$/.test(key)) return res.status(404).json({ error: "Image not found" });
    try {
      const image = await catalogue.getImage(key);
      if (!image) return res.status(404).json({ error: "Image not found" });
      res.set({
        "Content-Type": image.mimeType,
        "Content-Length": String(image.buffer.length),
        "Cache-Control": "public, max-age=31536000, immutable",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
        "Cross-Origin-Resource-Policy": "cross-origin",
      });
      return res.send(image.buffer);
    } catch {
      return res.status(404).json({ error: "Image not found" });
    }
  });
  return router;
}

module.exports = {
  createCatalogueImageRouter,
  createCatalogueRouter,
  eligibleOffersForCatalogue,
  parseListQuery,
  demoMarketplaceEnabled,
};
