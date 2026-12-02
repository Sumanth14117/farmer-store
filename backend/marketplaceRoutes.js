const express = require("express");
const { all, get } = require("./sqlite");
const { normalizeProductSearchText } = require("./productSearch");
const { ACTIVE_CATEGORY_ANCESTRY_PREDICATE, PUBLIC_PRODUCT_PREDICATE } = require("./productVisibility");
const { publicImageRightsPredicate } = require("./imageRights");
const { PUBLIC_CARD_COLUMNS, PUBLIC_CARD_FROM, mapPublicProductCard } = require("./publicProductCard");

// M5.2 read-only discovery and comparison endpoints. Both features use the same marketplace
// visibility rules as the product catalogue: approved, available, in stock, not archived,
// owned by an active, approved farmer, and explicitly visible in the public directory.
const MAX_PAGE = 50;
const MAX_OFFSET = 100000;
const MAX_VISIBLE_OFFERS = 5000;
const MAX_OFFERS_PER_GROUP = 25;
const DISCOVERY_SORTS = new Set(["proximity", "name", "newest"]);
const COORDINATE_PARAMETERS = new Set(["latitude", "longitude", "maxDistanceBand", "maxDistanceKm", "distance"]);
const DISCOVERY_PARAMETERS = new Set(["location", "sort", "limit", "offset"]);

const VISIBLE_PRODUCT = `p.approval_status='approved' AND p.available=1 AND p.quantity>0 AND p.archived_at IS NULL
  AND ${ACTIVE_CATEGORY_ANCESTRY_PREDICATE}`;
const OFFER_FROM = `products p LEFT JOIN product_categories c ON c.id=p.category_id
  LEFT JOIN users u ON u.id=p.owner_user_id LEFT JOIN farmer_applications a ON a.user_id=u.id
  LEFT JOIN product_images im ON im.id=p.primary_image_id AND im.product_id=p.id AND ${publicImageRightsPredicate("im.rights_status")}
  LEFT JOIN provider_images pi ON pi.id=p.primary_external_image_id AND pi.product_id=p.id`;
const OFFER_WHERE = `p.owner_user_id IS NOT NULL AND ${VISIBLE_PRODUCT} AND u.status='active' AND u.role='farmer' AND a.status='approved'`;
const DISCOVERY_WHERE = "a.status='approved' AND a.directory_consent=1 AND u.role='farmer' AND u.status='active'";

function collapseWhitespace(value) {
  return String(value ?? "").normalize("NFKC").trim().replace(/\s+/g, " ");
}

function normalizeText(value) {
  return normalizeProductSearchText(value);
}

function normalizeProductName(value) {
  return normalizeProductSearchText(value);
}

function normalizeUnit(value) {
  return normalizeText(value || "kg");
}

function hasControlCharacters(value) {
  return /[\u0000-\u001F\u007F\u202A-\u202E\u2066-\u2069]/u.test(String(value ?? ""));
}

function escapeLike(value) {
  return String(value ?? "").replace(/[!%_]/g, "!$&");
}

function likeContains(value) {
  return `%${escapeLike(value)}%`;
}

// SQLite has no NFKC function. Incoming search text is already NFKC-normalized, trimmed,
// whitespace-collapsed and case-folded in JavaScript. The SQL expression below mirrors the
// whitespace portion and lets LIKE do its built-in ASCII case-insensitive comparison. SQLite
// lower() remains ASCII-only. Stored product names are never rewritten.
function sqlCollapsed(column) {
  let expression = `trim(${column})`;
  // Each pass halves every run of adjacent spaces. Eight passes cover runs longer than the
  // maximum accepted name/location length, without changing stored values.
  for (let index = 0; index < 8; index += 1) expression = `replace(${expression},'  ',' ')`;
  return expression;
}

function parsePagination(query, fallbackLimit) {
  const limitRaw = query.limit === undefined ? fallbackLimit : Number(query.limit);
  const offsetRaw = query.offset === undefined ? 0 : Number(query.offset);
  if (!Number.isInteger(limitRaw) || limitRaw < 1 || limitRaw > MAX_PAGE) return { error: `limit must be an integer between 1 and ${MAX_PAGE}` };
  if (!Number.isInteger(offsetRaw) || offsetRaw < 0 || offsetRaw > MAX_OFFSET) return { error: "offset must be a non-negative integer" };
  return { value: { limit: limitRaw, offset: offsetRaw } };
}

// Public discovery deliberately accepts only a city/locality name or a six-digit PIN code.
// Caller-supplied coordinates and distance thresholds are rejected outright: a deterministic
// geometric response, even one that only exposes coarse bands, is a coordinate oracle.
function parseDiscoveryQuery(query) {
  const pagination = parsePagination(query, 12);
  if (pagination.error) return pagination;

  const keys = Object.keys(query || {});
  if (keys.some((key) => COORDINATE_PARAMETERS.has(key))) {
    return { error: "Coordinate and distance search is not supported. Search by city, locality or six-digit PIN code." };
  }
  if (keys.some((key) => !DISCOVERY_PARAMETERS.has(key))) return { error: "Unsupported discovery parameter" };

  const rawLocation = typeof query.location === "string" ? query.location : "";
  if (rawLocation !== rawLocation.trim()) return { error: "Remove extra spaces from the location" };
  const location = collapseWhitespace(rawLocation);
  if (hasControlCharacters(location)) return { error: "Location contains unsupported control characters" };
  if (location.length > 100) return { error: "Location must be 100 characters or fewer" };
  if (!location) return { error: "Enter a city, locality or six-digit PIN code" };
  if (location.length === 1) return { error: "Enter at least two characters for the location" };

  const isPin = /^\d{6}$/.test(location);
  const hasLetter = /\p{L}/u.test(location);
  if (!isPin && !hasLetter) return { error: "Enter a six-digit PIN code or a place name" };

  const requestedSort = query.sort === undefined ? "proximity" : String(query.sort);
  if (!DISCOVERY_SORTS.has(requestedSort)) return { error: "Invalid sort option" };

  return { value: { ...pagination.value, location, rawLocation: location, isPin, sort: requestedSort } };
}

function locationBasis(row) {
  if (row.pincode) return "pincode";
  if (row.city_village) return "city";
  if (row.district) return "district";
  if (row.state) return "state";
  return "none";
}

function proximityForRow(row, location, isPin) {
  if (isPin) {
    return row.pincode === location ? { match: "pincode", label: "Same PIN code" } : null;
  }
  const term = normalizeText(location);
  const city = normalizeText(row.city_village);
  if (city && city.includes(term)) return { match: "city", label: "Same city or village" };
  const district = normalizeText(row.district);
  if (district && district.includes(term)) return { match: "district", label: "Same district" };
  const state = normalizeText(row.state);
  if (state && state.includes(term)) return { match: "state", label: "Same state" };
  return null;
}

function makeFarmerCard(row, proximity, sampleProducts) {
  const city = row.city_village || "";
  const district = row.district || "";
  const state = row.state || "";
  return {
    farm_name: row.farm_name || row.account_name || "Farmer",
    city,
    district,
    state,
    pincode: row.pincode || "",
    location: [city, district, state].filter(Boolean).join(", "),
    location_basis: locationBasis(row),
    proximity: proximity ? { match: proximity.match, label: proximity.label } : null,
    proximity_label: proximity?.label || null,
    product_count: Number(row.product_count || 0),
    sample_products: sampleProducts,
  };
}

function makeOffer(row) {
  const minor = row.price_minor == null ? Math.round(Number(row.price) * 100) : Number(row.price_minor);
  return {
    product_id: row.id,
    name: row.name,
    price: minor / 100,
    unit: row.unit || "kg",
    quantity: Number(row.quantity || 0),
    available: true,
    category: row.category_name || null,
    farmer_name: row.farmer_name || null,
    image: row.primary_external_image_url || (row.primary_storage_key ? `/api/product-images/${encodeURIComponent(row.primary_storage_key)}` : null),
    is_cheapest: false,
    price_rank: null,
  };
}

function compareOffers(a, b) {
  return a.price - b.price || String(a.farmer_name || "").localeCompare(String(b.farmer_name || ""), "en") || a.product_id - b.product_id;
}

function markCheapest(offers) {
  if (!offers.length) return null;
  const cheapestPrice = offers[0].price;
  offers.forEach((offer, index) => {
    offer.price_rank = index + 1;
    offer.is_cheapest = offer.price === cheapestPrice;
  });
  return offers[0];
}

function offerIdentity(row) {
  return `${normalizeProductName(row.name)}\u0000${row.category_id ?? ""}\u0000${normalizeUnit(row.unit)}`;
}

function createMarketplaceRouter({ db }) {
  const router = express.Router();

  router.get("/suggestions", async (req, res) => {
    const raw = typeof req.query.q === "string" ? req.query.q : "";
    const query = normalizeText(raw);
    if (Object.keys(req.query).some(key => key !== "q")) return res.status(400).json({ error: "Unsupported suggestion parameter" });
    if (raw.length > 100 || query.length > 100 || /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(raw) || /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(query)) return res.status(400).json({ error: "Search text is invalid" });
    if (query.length < 2) return res.json({ products: [], categories: [], farmers: [] });
    try {
      const productRows = await all(db, `SELECT p.id,p.name,c.name AS category FROM products p
        LEFT JOIN users u ON u.id=p.owner_user_id LEFT JOIN farmer_applications a ON a.user_id=u.id
        LEFT JOIN product_categories c ON c.id=p.category_id
        WHERE ${PUBLIC_PRODUCT_PREDICATE} AND instr(COALESCE(p.normalized_name,''),?)>0
        ORDER BY CASE WHEN p.normalized_name=? THEN 0 ELSE 1 END,p.name COLLATE NOCASE,p.id LIMIT 5`, [query, query]);
      const categories = await all(db, `SELECT c.id,c.name FROM product_categories c
        WHERE c.active=1 AND instr(lower(c.name),?)>0 AND EXISTS(SELECT 1 FROM products p
          LEFT JOIN users u ON u.id=p.owner_user_id LEFT JOIN farmer_applications a ON a.user_id=u.id
          WHERE p.category_id=c.id AND ${PUBLIC_PRODUCT_PREDICATE})
        ORDER BY c.name COLLATE NOCASE,c.id LIMIT 5`, [query]);
      // Farmer suggestion names are product-linked public information, so they are
      // available independently of the separate nearby-directory consent setting. No
      // internal account ID or contact detail is returned; the client searches by name.
      const farmers = await all(db, `SELECT COALESCE(a.farm_name,u.name) AS name FROM users u
        JOIN farmer_applications a ON a.user_id=u.id JOIN products p ON p.owner_user_id=u.id
        LEFT JOIN users public_owner ON public_owner.id=p.owner_user_id
        LEFT JOIN farmer_applications public_application ON public_application.user_id=public_owner.id
        WHERE instr(lower(COALESCE(a.farm_name,u.name)),?)>0 AND ${PUBLIC_PRODUCT_PREDICATE}
        GROUP BY u.id ORDER BY name COLLATE NOCASE,u.id LIMIT 5`, [query]);
      return res.json({ products: productRows, categories, farmers });
    } catch { return res.status(500).json({ error: "Unable to load search suggestions" }); }
  });

  router.get("/featured", async (_req, res) => {
    try {
      const products = await all(db, `SELECT ${PUBLIC_CARD_COLUMNS},f.sort_order AS featured_order
        FROM ${PUBLIC_CARD_FROM} JOIN featured_products f ON f.product_id=p.id
        WHERE ${PUBLIC_PRODUCT_PREDICATE} ORDER BY f.sort_order,f.featured_at,p.id LIMIT 12`);
      return res.json({ products: products.map(p => ({ ...mapPublicProductCard(p), featured_order: p.featured_order })) });
    } catch { return res.status(500).json({ error: "Unable to load featured products" }); }
  });

  router.get("/trending", async (_req, res) => {
    try {
      const products = await all(db, `SELECT ${PUBLIC_CARD_COLUMNS},COUNT(DISTINCT v.customer_id) AS activity_score
        FROM ${PUBLIC_CARD_FROM} JOIN product_view_activity v ON v.product_id=p.id
        JOIN users viewer ON viewer.id=v.customer_id AND viewer.status='active' AND viewer.role='customer'
        WHERE v.viewed_day>=date('now','-6 days') AND ${PUBLIC_PRODUCT_PREDICATE}
        GROUP BY p.id HAVING COUNT(DISTINCT v.customer_id)>=5
        ORDER BY activity_score DESC,p.id LIMIT 6`);
      return res.json({ products: products.map(mapPublicProductCard), window_days: 7, basis: "Distinct active customer accounts with a server-issued single-use product view; one signal per customer/product/UTC day. Only accounts at least 24 hours old contribute, and at least five eligible accounts are required." });
    } catch { return res.status(500).json({ error: "Unable to load trending products" }); }
  });

  router.get("/farmers", async (req, res) => {
    const parsed = parseDiscoveryQuery(req.query);
    if (parsed.error) return res.status(400).json({ error: parsed.error });
    const { location, rawLocation, isPin, sort, limit, offset } = parsed.value;

    const where = [
      DISCOVERY_WHERE,
      `EXISTS (SELECT 1 FROM products p WHERE p.owner_user_id=u.id AND ${VISIBLE_PRODUCT})`,
    ];
    const whereParams = [];
    let rankExpression;
    const rankParams = [];

    if (isPin) {
      where.push("a.pincode=?");
      whereParams.push(rawLocation);
      rankExpression = "CASE WHEN a.pincode=? THEN 0 ELSE 4 END";
      rankParams.push(rawLocation);
    } else {
      const pattern = likeContains(location);
      const city = sqlCollapsed("a.city_village");
      const district = sqlCollapsed("a.district");
      const state = sqlCollapsed("a.state");
      where.push(`(${city} LIKE ? ESCAPE '!' OR ${district} LIKE ? ESCAPE '!' OR ${state} LIKE ? ESCAPE '!')`);
      whereParams.push(pattern, pattern, pattern);
      rankExpression = `CASE WHEN ${city} LIKE ? ESCAPE '!' THEN 1 WHEN ${district} LIKE ? ESCAPE '!' THEN 2 WHEN ${state} LIKE ? ESCAPE '!' THEN 3 ELSE 4 END`;
      rankParams.push(pattern, pattern, pattern);
    }

    const order = sort === "newest"
      ? "a.updated_at DESC,a.user_id ASC,a.farm_name COLLATE NOCASE ASC"
      : sort === "name"
        ? "a.farm_name COLLATE NOCASE ASC,a.user_id ASC"
        : `${rankExpression} ASC,a.farm_name COLLATE NOCASE ASC,a.user_id ASC`;

    try {
      // Search and geographic constraints are applied in SQL before LIMIT/OFFSET and before
      // any count. A narrow locality/PIN search therefore works regardless of how many
      // unrelated consented farms exist in the catalogue.
      const rows = await all(db, `SELECT a.user_id,a.farm_name,a.city_village,a.district,a.state,a.pincode,a.updated_at,
        u.name AS account_name,
        (SELECT COUNT(*) FROM products p WHERE p.owner_user_id=u.id AND ${VISIBLE_PRODUCT}) AS product_count
        FROM farmer_applications a JOIN users u ON u.id=a.user_id
        WHERE ${where.join(" AND ")}
        ORDER BY ${order}
        LIMIT ? OFFSET ?`, [...whereParams, ...(sort === "proximity" ? rankParams : []), limit, offset]);
      const count = await get(db, `SELECT COUNT(*) AS total
        FROM farmer_applications a JOIN users u ON u.id=a.user_id
        WHERE ${where.join(" AND ")}`, whereParams);

      const page = rows.map((row) => ({ row, proximity: proximityForRow(row, location, isPin) }));
      const ids = page.map((item) => item.row.user_id);
      const samples = new Map();
      if (ids.length) {
        const products = await all(db, `SELECT p.id,p.name,p.price_minor,p.price,p.unit,p.owner_user_id
          FROM products p WHERE p.owner_user_id IN (${ids.map(() => "?").join(",")}) AND ${VISIBLE_PRODUCT}
          ORDER BY p.price_minor ASC,p.id ASC`, ids);
        for (const product of products) {
          const list = samples.get(product.owner_user_id) || [];
          if (list.length < 3) list.push({ product_id: product.id, name: product.name, price: Number(product.price_minor ?? Math.round(Number(product.price) * 100)) / 100, unit: product.unit || "kg" });
          samples.set(product.owner_user_id, list);
        }
      }

      return res.json({
        farmers: page.map((item) => makeFarmerCard(item.row, item.proximity, samples.get(item.row.user_id) || [])),
        total: Number(count?.total || 0),
        limit,
        offset,
        mode: "locality",
        sorting: sort,
        location_query: rawLocation || null,
        distance_available: false,
        notes: {
          location_source: "Approved farmer applications with public directory visibility enabled.",
          proximity: "Results are matched by the public city/village, district, state or PIN code on the farmer's application. This is an administrative-area match, not a distance.",
          privacy: "Farm coordinates, contact details and street addresses are never returned or accepted. No exact distance or geometric threshold is exposed.",
        },
      });
    } catch {
      return res.status(500).json({ error: "Unable to load nearby farmers" });
    }
  });

  async function visibleOffers(filterSql = "", filterParams = []) {
    const rows = await all(db, `SELECT p.id,p.name,p.price_minor,p.price,p.unit,p.quantity,p.category_id,c.name AS category_name,
      p.owner_user_id,COALESCE(NULLIF(a.farm_name,''),u.name) AS farmer_name,im.storage_key AS primary_storage_key,
      pi.image_url AS primary_external_image_url
      FROM ${OFFER_FROM}
      WHERE ${OFFER_WHERE}${filterSql}
      ORDER BY p.price_minor ASC,p.id ASC
      LIMIT ?`, [...filterParams, MAX_VISIBLE_OFFERS + 1]);
    return {
      rows: rows.slice(0, MAX_VISIBLE_OFFERS),
      truncated: rows.length > MAX_VISIBLE_OFFERS,
    };
  }

  async function countVisibleOffers(filterSql = "", filterParams = []) {
    const row = await get(db, `SELECT COUNT(*) AS total FROM ${OFFER_FROM} WHERE ${OFFER_WHERE}${filterSql}`, filterParams);
    return Number(row?.total || 0);
  }

  router.get("/price-comparison", async (req, res) => {
    const pagination = parsePagination(req.query, 12);
    if (pagination.error) return res.status(400).json({ error: pagination.error });
    const rawQuery = typeof req.query.q === "string" ? req.query.q : "";
    if (hasControlCharacters(rawQuery)) return res.status(400).json({ error: "Search contains unsupported control characters" });
    const q = normalizeProductName(rawQuery);
    if (q.length > 100) return res.status(400).json({ error: "Search must be 100 characters or fewer" });
    const sort = req.query.sort === undefined ? "name" : String(req.query.sort);
    if (!["name", "price_asc"].includes(sort)) return res.status(400).json({ error: "Invalid sort option" });

    try {
      let filterSql = "";
      const filterParams = [];
      if (q) {
        // Apply the search term before the bounded offer scan. This prevents thousands of
        // cheaper unrelated products from starving the requested product group.
        const pattern = likeContains(q);
        filterSql = " AND (p.normalized_name LIKE ? ESCAPE '!' OR c.normalized_name LIKE ? ESCAPE '!')";
        filterParams.push(pattern, pattern);
      }
      const scan = await visibleOffers(filterSql, filterParams);
      const groups = new Map();
      for (const row of scan.rows) {
        const key = offerIdentity(row);
        const group = groups.get(key) || { key, name: row.name, unit: row.unit || "kg", category: row.category_name || null, category_id: row.category_id ?? null, offers: [], farmerIds: new Set() };
        group.offers.push(makeOffer(row));
        group.farmerIds.add(row.owner_user_id);
        groups.set(key, group);
      }
      const result = [...groups.values()].map((group) => {
        group.offers.sort(compareOffers);
        const cheapest = markCheapest(group.offers);
        const returnedOffers = group.offers.slice(0, MAX_OFFERS_PER_GROUP);
        return {
          key: group.key,
          name: group.name,
          unit: group.unit,
          category: group.category,
          category_id: group.category_id,
          offer_count: group.offers.length,
          farmer_count: group.farmerIds.size,
          cheapest_price: cheapest.price,
          cheapest_product_id: cheapest.product_id,
          offers_returned: returnedOffers.length,
          offers_truncated: scan.truncated || group.offers.length > MAX_OFFERS_PER_GROUP,
          offers: returnedOffers,
        };
      }).sort(sort === "price_asc"
        ? (a, b) => a.cheapest_price - b.cheapest_price || a.name.localeCompare(b.name, "en") || (a.category_id ?? 0) - (b.category_id ?? 0) || a.unit.localeCompare(b.unit, "en") || a.key.localeCompare(b.key, "en")
        : (a, b) => a.name.localeCompare(b.name, "en") || b.farmer_count - a.farmer_count || (a.category_id ?? 0) - (b.category_id ?? 0) || a.unit.localeCompare(b.unit, "en") || a.key.localeCompare(b.key, "en"));

      const total = result.length;
      return res.json({
        groups: result.slice(pagination.value.offset, pagination.value.offset + pagination.value.limit),
        total,
        total_is_lower_bound: scan.truncated,
        limit: pagination.value.limit,
        offset: pagination.value.offset,
        sort,
        query: q || null,
        normalization: "Product names and search text use NFKC normalization, whitespace collapsing and JavaScript locale lowercasing. Original names are preserved; this is not full Unicode caseless matching.",
        offers_truncated: scan.truncated,
        offer_scan_limit: MAX_VISIBLE_OFFERS,
        matching: "Offers are grouped only when the normalized product name, category and unit are identical. Quantities and units are never converted. Each group returns at most 25 offers; the cheapest offer is calculated before truncation.",
      });
    } catch {
      return res.status(500).json({ error: "Unable to compare prices" });
    }
  });

  router.get("/products/:productId/offers", async (req, res) => {
    const productId = Number(req.params.productId);
    if (!Number.isSafeInteger(productId) || productId < 1) return res.status(400).json({ error: "Invalid product ID" });
    const pagination = parsePagination(req.query, 25);
    if (pagination.error) return res.status(400).json({ error: pagination.error });
    const keys = Object.keys(req.query).filter((key) => !["limit", "offset"].includes(key));
    if (keys.length) return res.status(400).json({ error: "Unsupported comparison parameter" });

    try {
      // The requested product must itself be publicly visible; a moderated, archived or
      // out-of-stock listing returns 404 rather than revealing its existence or prices.
      const base = await get(db, `SELECT p.id,p.name,p.price_minor,p.price,p.unit,p.category_id,c.name AS category_name
        FROM ${OFFER_FROM}
        WHERE p.id=? AND ${OFFER_WHERE}`, [productId]);
      if (!base) return res.status(404).json({ error: "Product not found" });

      // Filter to the requested comparison group in SQL before the bounded scan. The
      // collapsed comparison mirrors the JavaScript identity's whitespace/case handling.
      const categoryId = base.category_id ?? null;
      const baseName = normalizeProductName(base.name);
      const baseUnit = normalizeUnit(base.unit);
      const filterSql = " AND p.category_id IS ? AND p.normalized_unit=? AND p.normalized_name=?";
      const filterParams = [categoryId, baseUnit, baseName];
      const scan = await visibleOffers(filterSql, filterParams);
      const matchingRows = scan.rows.filter((row) => offerIdentity(row) === offerIdentity(base));
      const total = await countVisibleOffers(filterSql, filterParams);
      const offers = matchingRows.map(makeOffer).sort(compareOffers);
      const cheapest = markCheapest(offers);
      const farmerCount = new Set(matchingRows.map((row) => row.owner_user_id)).size;

      return res.json({
        comparison: {
          name: base.name,
          unit: base.unit || "kg",
          category: base.category_name || null,
          offer_count: total,
          offers_returned_total: offers.length,
          farmer_count: farmerCount,
          farmer_count_is_lower_bound: scan.truncated,
          cheapest_product_id: cheapest?.product_id ?? null,
          cheapest_price: cheapest?.price ?? null,
        },
        offers: offers.slice(pagination.value.offset, pagination.value.offset + pagination.value.limit),
        total,
        limit: pagination.value.limit,
        offset: pagination.value.offset,
        offers_truncated: scan.truncated,
        offer_scan_limit: MAX_VISIBLE_OFFERS,
        matching: "Only identical normalized product names, categories and units are compared. Prices and availability come from the database, not the request. The cheapest offer is calculated before pagination.",
      });
    } catch {
      return res.status(500).json({ error: "Unable to compare product prices" });
    }
  });

  return router;
}

module.exports = {
  createMarketplaceRouter,
  parseDiscoveryQuery,
  normalizeText,
  normalizeUnit,
  collapseWhitespace,
  MAX_VISIBLE_OFFERS,
  MAX_OFFERS_PER_GROUP,
};
