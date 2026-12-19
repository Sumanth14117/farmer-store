const { normalizeProductSearchText } = require("./productSearch");

// Control characters and bidi overrides are rejected the same way as search suggestions.
const INVALID_SEARCH_CHARACTERS = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u;
const MAX_SEARCH_LENGTH = 100;
const MAX_FARMER_LENGTH = 80;
const MAX_PRICE = 10000000;
const MAX_LISTING_LIMIT = 100;
const MAX_OFFSET = 100000;
const MAX_ATTRIBUTE_FILTERS = 8;

const SORT_ORDERS = Object.freeze({
  price_asc: "p.price_minor ASC,p.id DESC",
  price_desc: "p.price_minor DESC,p.id DESC",
  name: "p.name COLLATE NOCASE ASC,p.id DESC",
  newest: "p.id DESC"
});

const PUBLIC_LISTING_PARAMETERS = new Set([
  "q",
  "category",
  "minPrice",
  "maxPrice",
  "availability",
  "sort",
  "farmer",
  "limit",
  "offset"
]);

const MINE_LISTING_PARAMETERS = new Set([
  "q",
  "category",
  "status",
  "availability",
  "limit",
  "offset"
]);

const MINE_STATUSES = new Set(["pending", "approved", "rejected"]);
const MINE_AVAILABILITY = new Set(["available", "unavailable"]);

function parseTextFilter(raw, { field, maxLength, minLength = 0 }) {
  if (typeof raw !== "string") return { error: `${field} is invalid` };
  if (raw.length > maxLength || INVALID_SEARCH_CHARACTERS.test(raw)) return { error: `${field} is invalid` };
  const value = normalizeProductSearchText(raw);
  if (value.length > maxLength || INVALID_SEARCH_CHARACTERS.test(value)) return { error: `${field} is invalid` };
  if (value.length < minLength) return { error: `${field} is invalid` };
  return { value };
}

function parsePagination(query, { defaultLimit = 24, maxLimit = MAX_LISTING_LIMIT } = {}) {
  let limit = defaultLimit;
  if (query.limit !== undefined) {
    if (typeof query.limit !== "string" || !/^\d+$/.test(query.limit)) return { error: "Invalid pagination" };
    limit = Number(query.limit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > maxLimit) return { error: "Invalid pagination" };
  }
  let offset = 0;
  if (query.offset !== undefined) {
    if (typeof query.offset !== "string" || !/^\d+$/.test(query.offset)) return { error: "Invalid pagination" };
    offset = Number(query.offset);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > MAX_OFFSET) return { error: "Invalid pagination" };
  }
  return { limit, offset };
}

function parsePositiveId(raw, field) {
  if (typeof raw !== "string" || !/^[1-9]\d*$/.test(raw)) return { error: `Invalid ${field}` };
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) return { error: `Invalid ${field}` };
  return { value };
}

function parsePrice(raw) {
  if (typeof raw !== "string" || !/^\d+(\.\d+)?$/.test(raw)) return { error: "Invalid price filter" };
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || value > MAX_PRICE) return { error: "Invalid price filter" };
  return { value, minor: Math.round(value * 100) };
}

function parseQueryKeys(query, allowed, errorMessage) {
  const attributeKeys = [];
  for (const key of Object.keys(query)) {
    if (allowed.has(key)) continue;
    if (key.startsWith("attr_") && key.length > 5) {
      attributeKeys.push(key);
      continue;
    }
    return { error: errorMessage };
  }
  return { attributeKeys };
}

function parsePublicListingQuery(query) {
  const keys = parseQueryKeys(query, PUBLIC_LISTING_PARAMETERS, "Unsupported product listing parameter");
  if (keys.error) return { error: keys.error };
  const pagination = parsePagination(query, { defaultLimit: 24 });
  if (pagination.error) return { error: pagination.error };

  let q = "";
  if (query.q !== undefined) {
    const parsed = parseTextFilter(query.q, { field: "Search text", maxLength: MAX_SEARCH_LENGTH });
    if (parsed.error) return { error: parsed.error };
    q = parsed.value;
  }

  let categoryId = null;
  if (query.category !== undefined && query.category !== "") {
    const parsed = parsePositiveId(query.category, "category filter");
    if (parsed.error) return { error: parsed.error };
    categoryId = parsed.value;
  }

  let minPrice = null;
  let maxPrice = null;
  if (query.minPrice !== undefined) {
    const parsed = parsePrice(query.minPrice);
    if (parsed.error) return { error: parsed.error };
    minPrice = parsed;
  }
  if (query.maxPrice !== undefined) {
    const parsed = parsePrice(query.maxPrice);
    if (parsed.error) return { error: parsed.error };
    maxPrice = parsed;
  }
  if (minPrice && maxPrice && minPrice.value > maxPrice.value) {
    return { error: "Minimum price cannot exceed maximum price" };
  }

  if (query.availability !== undefined && query.availability !== "available") {
    return { error: "Only available products are listed in the marketplace" };
  }

  let sort = "newest";
  if (query.sort !== undefined) {
    if (typeof query.sort !== "string" || !Object.hasOwn(SORT_ORDERS, query.sort)) {
      return { error: "Invalid sort option" };
    }
    sort = query.sort;
  }

  let farmer = "";
  if (query.farmer !== undefined) {
    const parsed = parseTextFilter(query.farmer, { field: "farmer filter", maxLength: MAX_FARMER_LENGTH, minLength: 1 });
    if (parsed.error) return { error: parsed.error };
    farmer = parsed.value;
  }

  const attributeFilters = keys.attributeKeys;
  if (attributeFilters.length > MAX_ATTRIBUTE_FILTERS || (attributeFilters.length && categoryId === null)) {
    return { error: "Choose a category before filtering by its attributes" };
  }

  return {
    q,
    categoryId,
    minPrice,
    maxPrice,
    sort,
    order: SORT_ORDERS[sort],
    farmer,
    attributeFilters,
    limit: pagination.limit,
    offset: pagination.offset
  };
}

function parseMineListingQuery(query) {
  const keys = parseQueryKeys(query, MINE_LISTING_PARAMETERS, "Unsupported product listing parameter");
  if (keys.error) return { error: keys.error };
  const pagination = parsePagination(query, { defaultLimit: 25 });
  if (pagination.error) return { error: pagination.error };

  let q = "";
  if (query.q !== undefined) {
    const parsed = parseTextFilter(query.q, { field: "Search text", maxLength: MAX_SEARCH_LENGTH });
    if (parsed.error) return { error: parsed.error };
    q = parsed.value;
  }

  let categoryId = null;
  if (query.category !== undefined && query.category !== "") {
    const parsed = parsePositiveId(query.category, "category filter");
    if (parsed.error) return { error: parsed.error };
    categoryId = parsed.value;
  }

  let status = "";
  if (query.status !== undefined && query.status !== "") {
    if (typeof query.status !== "string" || !MINE_STATUSES.has(query.status)) {
      return { error: "Invalid status filter" };
    }
    status = query.status;
  }

  let availability = "";
  if (query.availability !== undefined && query.availability !== "") {
    if (typeof query.availability !== "string" || !MINE_AVAILABILITY.has(query.availability)) {
      return { error: "Invalid availability filter" };
    }
    availability = query.availability;
  }

  return { q, categoryId, status, availability, limit: pagination.limit, offset: pagination.offset };
}

function listingEnvelope({ products, total, limit, offset, filters, sort }) {
  const safeTotal = Number(total) || 0;
  const totalPages = safeTotal === 0 ? 0 : Math.ceil(safeTotal / limit);
  return {
    products,
    total: safeTotal,
    limit,
    offset,
    hasMore: offset + products.length < safeTotal,
    totalPages,
    ...(filters ? { filters } : {}),
    ...(sort ? { sort } : {})
  };
}

// Migration 46 indexes, verified with EXPLAIN QUERY PLAN on an isolated 12,000-product
// copy: each composite index supplies the public predicate prefix plus one sort order
// (newest, price, name). The rollback statements are exported so the migration can be
// reversed and re-applied on an isolated database copy.
const DISCOVERY_INDEX_STATEMENTS = Object.freeze([
  "CREATE INDEX IF NOT EXISTS idx_products_discovery_newest ON products(approval_status,available,archived_at,id DESC)",
  "CREATE INDEX IF NOT EXISTS idx_products_discovery_price ON products(approval_status,available,archived_at,price_minor,id DESC)",
  "CREATE INDEX IF NOT EXISTS idx_products_discovery_name ON products(approval_status,available,archived_at,name COLLATE NOCASE,id DESC)"
]);
const DISCOVERY_INDEX_ROLLBACK = Object.freeze([
  "DROP INDEX IF EXISTS idx_products_discovery_newest",
  "DROP INDEX IF EXISTS idx_products_discovery_price",
  "DROP INDEX IF EXISTS idx_products_discovery_name"
]);

module.exports = {
  DISCOVERY_INDEX_STATEMENTS,
  DISCOVERY_INDEX_ROLLBACK,
  INVALID_SEARCH_CHARACTERS,
  MAX_SEARCH_LENGTH,
  MAX_FARMER_LENGTH,
  MAX_LISTING_LIMIT,
  MAX_OFFSET,
  MAX_ATTRIBUTE_FILTERS,
  SORT_ORDERS,
  parseTextFilter,
  parsePagination,
  parsePositiveId,
  parsePublicListingQuery,
  parseMineListingQuery,
  listingEnvelope
};
