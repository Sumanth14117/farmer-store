const express = require("express");
const { all, get } = require("./sqlite");
const { normalizeProductSearchText } = require("./productSearch");
const { activeCategoryAncestryPredicateFor, publicProductPredicate } = require("./productVisibility");
const { publicImageRightsPredicate } = require("./imageRights");
const { PUBLIC_CARD_COLUMNS, PUBLIC_CARD_FROM, mapPublicProductCard } = require("./publicProductCard");
const { comparisonUnitKey, comparisonUnitLabel, parseUnit, pricePerBaseUnit } = require("./units");
const { decryptDeliveryPayload } = require("./deliveryLocationCrypto");

// M5.2 read-only discovery and comparison endpoints. Both features use the same marketplace
// visibility rules as the product catalogue: approved, available, in stock, not archived,
// owned by an active, approved farmer, and explicitly visible in the public directory.
const MAX_PAGE = 50;
const MAX_OFFSET = 100000;
const MAX_VISIBLE_OFFERS = 5000;
const MAX_OFFERS_PER_GROUP = 25;
const PRICE_EPSILON = 1e-9;
const DISCOVERY_SORTS = new Set(["proximity", "name", "newest"]);
// M19 comparison constants. The group and offer sort vocabularies are explicit so an unknown
// or impossible sort is rejected instead of silently changed.
const GROUP_SORTS = new Set(["name", "price_asc", "price_desc", "stated_price_asc", "stated_price_desc", "unit_price_asc", "unit_price_desc", "rating_desc", "newest"]);
const OFFER_SORTS = new Set(["price_asc", "price_desc", "stated_price_asc", "stated_price_desc", "unit_price_asc", "unit_price_desc", "rating_desc", "newest", "farmer", "delivery_time"]);
// "Low stock" is a display rule over the real stock figure, not stored data. Every label is
// derived from the server's current quantity and never stored as a product property.
const LOW_STOCK_THRESHOLD = 5;
const MAX_PRICE_FILTER = 10000000;
const DISTANCE_UNSUPPORTED = "Distance sorting is not available: no farm coordinate is stored, returned or inferred.";
const DISTANCE_NOTE = "No farm coordinates are stored for public discovery, so no distance is calculated, estimated or returned and distance sorting is not available.";
const COORDINATE_PARAMETERS = new Set(["latitude", "longitude", "maxDistanceBand", "maxDistanceKm", "distance"]);
const DISCOVERY_PARAMETERS = new Set(["location", "sort", "limit", "offset"]);
// Public farmer identifiers are opaque, server-generated v4 UUIDs. They are lookup keys only:
// no route treats them as proof of ownership or as an account identifier.
const FARMER_PUBLIC_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// Phase 3 uses two disclosure levels and never anything beyond them:
//   LISTED  – an approved, non-archived listing in a visible category. It passed moderation
//             but may be out of stock or temporarily withdrawn by its farmer.
//   VISIBLE – LISTED and currently purchasable (available, positive stock). This is exactly
//             what the marketplace sells.
// Pending, rejected, archived and otherwise hidden listings are excluded from both.
const OWNER_IS_PUBLIC_FARMER = `p.owner_user_id IS NOT NULL AND u.status='active' AND u.role='farmer' AND a.status='approved'`;
const PUBLIC_FARMER_WHERE = "a.status='approved' AND a.directory_consent=TRUE AND u.role='farmer' AND u.status='active'";
const OFFER_FROM = `products p LEFT JOIN product_categories c ON c.id=p.category_id
  LEFT JOIN users u ON u.id=p.owner_user_id LEFT JOIN farmer_applications a ON a.user_id=u.id
  LEFT JOIN farmer_delivery_profiles dp ON dp.farmer_user_id=u.id
  LEFT JOIN product_images im ON im.id=p.primary_image_id AND im.product_id=p.id AND ${publicImageRightsPredicate("im.rights_status")}
  LEFT JOIN provider_images pi ON pi.id=p.primary_external_image_id AND pi.product_id=p.id`;
const DISCOVERY_WHERE = PUBLIC_FARMER_WHERE;

function collapseWhitespace(value) {
  return String(value ?? "").normalize("NFKC").trim().replace(/\s+/g, " ");
}

function normalizeText(value) {
  return normalizeProductSearchText(value);
}

// Administrative-area aliases. Discovery compares a place name with the farmer's own
// application city/village, district, state or PIN. Some places are commonly written in
// more than one transliteration, so either spelling must resolve to the same administrative
// area. This is deliberately independent of delivery PIN coverage: aliases only widen the
// value compared with the application location and never turn a delivery-only PIN into a
// farm location.
const LOCATION_ALIAS_GROUPS = Object.freeze([
  Object.freeze(["bengaluru", "bangalore"]),
]);

function expandLocationTerms(location) {
  const key = normalizeText(location);
  const group = LOCATION_ALIAS_GROUPS.find((aliases) => aliases.includes(key));
  return group ? [...group] : [location];
}

// Comparison filters use the same administrative-area semantics as discovery so a place
// alias selects the same farmers in both places.
function appendAdministrativeLocationFilter(filterSql, filterParams, location) {
  if (!location) return filterSql;
  const terms = expandLocationTerms(location);
  const patterns = terms.map((term) => likeContains(term));
  const placeMatch = terms
    .map(() => "(a.city_village LIKE ? ESCAPE '!' OR a.district LIKE ? ESCAPE '!' OR a.state LIKE ? ESCAPE '!')")
    .join(" OR ");
  for (const pattern of patterns) filterParams.push(pattern, pattern, pattern);
  filterParams.push(location);
  return `${filterSql} AND ((${placeMatch}) OR a.pincode=?)`;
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

function daysAgoDateExpression(db, days) {
  const value = Number(days);
  if (!Number.isInteger(value) || value < 0) throw new TypeError("days must be a non-negative integer");
  return db && db.client === "postgres"
    ? `to_char((CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date - ${value}, 'YYYY-MM-DD')`
    : `date('now','-${value} days')`;
}

function listingUpdatedAtExpression(db) {
  return db && db.client === "postgres"
    ? "COALESCE(p.updated_at,p.created_at)"
    : "COALESCE(NULLIF(p.updated_at,''),p.created_at)";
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
  const terms = expandLocationTerms(location).map(normalizeText);
  const matchesAny = (value) => {
    const normalized = normalizeText(value);
    return Boolean(normalized) && terms.some((term) => normalized.includes(term));
  };
  if (matchesAny(row.city_village)) return { match: "city", label: "Same city or village" };
  if (matchesAny(row.district)) return { match: "district", label: "Same district" };
  if (matchesAny(row.state)) return { match: "state", label: "Same state" };
  return null;
}

function makeFarmerCard(row, proximity, sampleProducts) {
  const city = row.city_village || "";
  const district = row.district || "";
  const state = row.state || "";
  return {
    // Opaque public identifier only. The internal account id never leaves the server.
    public_id: row.public_id,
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

function isPurchasable(row) {
  return Number(row.available) === 1 && Number(row.quantity) > 0;
}

// Pickup is advertised only when the farmer enabled it and both private details are
// usable. The encrypted profile is the only source of truth; a half-configured profile
// never becomes a public "pickup only" offer, and the details themselves stay private.
function hasCompletePickupDetails(row) {
  if (Number(row.pickup_enabled) !== 1 || !row.location_payload_ciphertext) return false;
  try {
    const payload = decryptDeliveryPayload({
      keyVersion: row.key_version,
      nonce: row.location_payload_nonce,
      ciphertext: row.location_payload_ciphertext,
      authenticationTag: row.location_payload_tag,
    }, { purpose: "farmer-profile" });
    const pickupAddress = typeof payload.pickupAddress === "string" ? payload.pickupAddress.trim() : "";
    const pickupInstructions = typeof payload.pickupInstructions === "string" ? payload.pickupInstructions.trim() : "";
    return Boolean(pickupAddress && pickupInstructions);
  } catch {
    // A missing key or unreadable profile fails closed rather than advertising pickup.
    return false;
  }
}

function makeOffer(row) {
  const minor = row.price_minor == null ? Math.round(Number(row.price) * 100) : Number(row.price_minor);
  const unit = row.unit || "kg";
  const purchasable = isPurchasable(row);
  // The stated price and unit are never rewritten. The normalised figure is derived for
  // comparison only, and is null when the unit has no reliable conversion.
  const normalised = pricePerBaseUnit(minor, unit);
  const offer = {
    product_id: row.id,
    name: row.name,
    price: minor / 100,
    unit,
    base_unit: normalised?.base_unit ?? null,
    price_per_base_unit: normalised?.price_per_base_unit ?? null,
    normalized: Boolean(normalised),
    quantity: Number(row.quantity || 0),
    available: purchasable,
    availability: purchasable ? "available" : "unavailable",
    category: row.category_name || null,
    farmer_name: row.farmer_name || null,
    farmer_location: [row.farmer_city, row.farmer_district, row.farmer_state].filter(Boolean).join(", "),
    farmer_is_demo: Boolean(row.farmer_is_demo),
    is_demo: Boolean(row.is_demo),
    catalogue_product_id: row.catalogue_product_id ?? null,
    offer_id: row.id,
    // Opaque public farm identifier so an offer can link to the farm profile without exposing
    // the owner's account id.
    farmer_public_id: row.farmer_public_id || null,
    // A product-linked offer can stay visible when directory consent is off, while its public
    // profile route answers 404. The flag uses the exact profile predicate, so a client never
    // links to a profile the server will refuse.
    farmer_profile_available: Number(row.farmer_profile_available) === 1,
    // A listing that is not purchasable has no public detail page or image, so no URL that
    // would answer 404 is handed to a client.
    image: purchasable
      ? (row.primary_external_image_url || (row.primary_storage_key ? `/api/product-images/${encodeURIComponent(row.primary_storage_key)}` : null))
      : null,
    is_cheapest: false,
    price_rank: null,
    rating_average: row.rating_average == null ? null : Number(row.rating_average),
    review_count: Number(row.review_count || 0),
    delivery_available: Number(row.delivery_enabled) === 1,
    pickup_available: row.pickup_available === true,
    preparation_min_minutes: row.preparation_min_minutes == null ? null : Number(row.preparation_min_minutes),
    preparation_max_minutes: row.preparation_max_minutes == null ? null : Number(row.preparation_max_minutes),
    // Low stock is a display rule over the real stock figure, never stored product data.
    low_stock: purchasable && Number(row.quantity) > 0 && Number(row.quantity) <= LOW_STOCK_THRESHOLD,
    listed_at: row.listing_updated_at || null,
    // A delivery window depends on the customer's address; comparison never infers one.
    // Checkout supplies the addressed ETA where configured.
    eta_available: false,
  };
  // Keep the exact normalised price for ordering without exposing a second, more precise
  // price in the public JSON. Two offers that display the same 2-decimal figure can still
  // differ, and the cheaper one must win.
  if (normalised) {
    Object.defineProperty(offer, "comparisonPrice", { value: normalised.unrounded, enumerable: false });
  }
  return offer;
}

// Ranking price: exact per base unit when the stated unit converts, otherwise the stated price
// (the group key guarantees every offer in an unconvertible group shares one exact unit).
function offerPrice(offer) {
  return offer.comparisonPrice ?? offer.price_per_base_unit ?? offer.price;
}

function compareOffers(a, b) {
  // Purchasable offers always come first; an unavailable price never appears above a price a
  // customer can actually pay today.
  return Number(b.available) - Number(a.available) || offerPrice(a) - offerPrice(b) ||
    String(a.farmer_name || "").localeCompare(String(b.farmer_name || ""), "en") || a.product_id - b.product_id;
}

// Only purchasable offers can be "cheapest": an out-of-stock bargained price must not outrank
// an offer a customer can actually buy today. Unavailable offers keep price_rank null.
function markCheapest(offers) {
  const ranked = offers.filter((offer) => offer.available);
  if (!ranked.length) return null;
  const byPrice = [...ranked].sort(compareOffers);
  const cheapestPrice = offerPrice(byPrice[0]);
  byPrice.forEach((offer, index) => {
    offer.price_rank = index + 1;
    offer.is_cheapest = Math.abs(offerPrice(offer) - cheapestPrice) <= PRICE_EPSILON;
  });
  return byPrice[0];
}

// Catalogue-linked offers share the canonical catalogue record and therefore its stored unit:
// only the demo seeder writes catalogue_product_id, and it copies the catalogue unit. The key
// does not repeat the unit dimension for that reason; a future writer that links offers with a
// different unit would need the dimension added here.
function offerIdentity(row) {
  if (row.catalogue_product_id !== null && row.catalogue_product_id !== undefined) return `catalogue\u0000${row.catalogue_product_id}`;
  return `${normalizeProductName(row.name)}\u0000${row.category_id ?? ""}\u0000${comparisonUnitKey(row.unit)}`;
}

// Exact per-base-unit price for ordering. Offers are grouped by physical dimension or exact
// unit, so an offer without a reliable conversion is only compared with offers that share its
// exact unit. Within that compatible group, sorting falls back to the stated price; this rank
// does not claim that an unconvertible offer sorts last against a convertible one.
function unitPriceRank(offer) {
  const value = Number(offer.price_per_base_unit);
  return Number.isFinite(value) ? value : Infinity;
}

// A rating counts only when at least one review exists. No review is not 0 stars.
function ratingRank(offer) {
  const count = Number(offer.review_count) || 0;
  const value = Number(offer.rating_average);
  return count > 0 && Number.isFinite(value) ? value : -Infinity;
}

function listingTimestamp(offer) {
  return typeof offer.listed_at === "string" ? offer.listed_at : "";
}

function sortableGroupPrice(group) {
  const value = Number(group.cheapest_price);
  return Number.isFinite(value) ? value : Infinity;
}

function sortableGroupStatedPrice(group) {
  const value = Number(group.cheapest_stated_price);
  return Number.isFinite(value) ? value : Infinity;
}

function sortableGroupRating(group) {
  const value = Number(group.rating_average);
  return Number(group.review_count) > 0 && Number.isFinite(value) ? value : -Infinity;
}

// Group ordering mirrors the offer ordering. A group with no available offer has no price and
// always sorts last; a group with no review has no rating and never outranks a rated group.
function compareGroups(mode) {
  const tie = (a, b) => a.name.localeCompare(b.name, "en") || (a.category_id ?? 0) - (b.category_id ?? 0)
    || a.unit.localeCompare(b.unit, "en") || a.key.localeCompare(b.key, "en");
  return (a, b) => {
    if (mode === "stated_price_asc") {
      const left = sortableGroupStatedPrice(a);
      const right = sortableGroupStatedPrice(b);
      if (left !== right) return left - right;
      return tie(a, b);
    }
    if (mode === "stated_price_desc") {
      const left = sortableGroupStatedPrice(b);
      const right = sortableGroupStatedPrice(a);
      if (left === Infinity || right === Infinity) {
        if (left === right) return tie(a, b);
        return left === Infinity ? 1 : -1;
      }
      if (left !== right) return left - right;
      return tie(a, b);
    }
    if (mode === "price_asc" || mode === "unit_price_asc") {
      const left = sortableGroupPrice(a);
      const right = sortableGroupPrice(b);
      if (left !== right) return left - right;
      return tie(a, b);
    }
    if (mode === "price_desc" || mode === "unit_price_desc") {
      const left = sortableGroupPrice(b);
      const right = sortableGroupPrice(a);
      if (left === Infinity || right === Infinity) {
        if (left === right) return tie(a, b);
        return left === Infinity ? 1 : -1;
      }
      if (left !== right) return left - right;
      return tie(a, b);
    }
    if (mode === "rating_desc") {
      const left = sortableGroupRating(b);
      const right = sortableGroupRating(a);
      if (left !== right) return left - right;
      return tie(a, b);
    }
    if (mode === "newest") {
      const left = a.newest_listing || "";
      const right = b.newest_listing || "";
      if (left !== right) return right.localeCompare(left);
      return tie(a, b);
    }
    return tie(a, b);
  };
}

// A stated-price filter is a readable, bounded amount in major currency units. It is compared
// with the stored integer price, so the client never supplies the price that is charged.
function parseAmountParam(value, label) {
  if (value === undefined || value === "") return { value: null };
  const raw = typeof value === "string" ? value.trim() : "";
  if (!/^\d{1,8}(?:\.\d{1,2})?$/.test(raw)) return { error: label + " must be an amount with up to two decimal places" };
  const amount = Number(raw);
  if (!Number.isFinite(amount) || amount < 0 || amount > MAX_PRICE_FILTER) return { error: label + " must be between 0 and " + MAX_PRICE_FILTER };
  return { value: amount };
}

function parsePriceRange(query) {
  const min = parseAmountParam(query.min_price, "min_price");
  if (min.error) return min;
  const max = parseAmountParam(query.max_price, "max_price");
  if (max.error) return max;
  if (min.value !== null && max.value !== null && min.value > max.value) {
    return { error: "min_price must not be greater than max_price" };
  }
  return {
    min: min.value,
    max: max.value,
    minMinor: min.value === null ? null : Math.round(min.value * 100),
    maxMinor: max.value === null ? null : Math.round(max.value * 100),
  };
}

// Whole stars only. A product rating is an average of 1-5 star reviews, so "4" means at least
// 4.0. A listing without reviews is excluded, because it has no rating to compare.
function parseRatingFilter(value) {
  if (value === undefined || value === "") return { value: null };
  const raw = String(value);
  if (!/^[1-5]$/.test(raw)) return { error: "min_rating must be a whole number from 1 to 5" };
  return { value: Number(raw) };
}

function sortOffers(offers, mode = "price_asc") {
  return [...offers].sort((a, b) => {
    const availability = Number(b.available) - Number(a.available);
    if (availability) return availability;
    if (mode === "price_desc") return offerPrice(b) - offerPrice(a) || a.product_id - b.product_id;
    if (mode === "stated_price_asc") return a.price - b.price || a.product_id - b.product_id;
    if (mode === "stated_price_desc") return b.price - a.price || a.product_id - b.product_id;
    if (mode === "unit_price_asc") {
      const left = unitPriceRank(a);
      const right = unitPriceRank(b);
      if (left === right) return offerPrice(a) - offerPrice(b) || a.product_id - b.product_id;
      return left - right;
    }
    if (mode === "unit_price_desc") {
      const left = unitPriceRank(b);
      const right = unitPriceRank(a);
      // Equal ranks include two offers whose unit has no reliable conversion, so the stated
      // price is the only honest comparison and must still run highest first.
      if (left === right) return offerPrice(b) - offerPrice(a) || a.product_id - b.product_id;
      return left - right;
    }
    if (mode === "rating_desc") {
      const left = ratingRank(b);
      const right = ratingRank(a);
      if (left !== right) return left - right;
      return offerPrice(a) - offerPrice(b) || a.product_id - b.product_id;
    }
    if (mode === "newest") {
      const left = listingTimestamp(a);
      const right = listingTimestamp(b);
      if (left !== right) return right.localeCompare(left);
      return offerPrice(a) - offerPrice(b) || a.product_id - b.product_id;
    }
    if (mode === "farmer") return String(a.farmer_name || "").localeCompare(String(b.farmer_name || ""), "en") || offerPrice(a) - offerPrice(b) || a.product_id - b.product_id;
    if (mode === "delivery_time") {
      const left = Number.isFinite(a.preparation_max_minutes) ? a.preparation_max_minutes : Infinity;
      const right = Number.isFinite(b.preparation_max_minutes) ? b.preparation_max_minutes : Infinity;
      return left - right || offerPrice(a) - offerPrice(b) || a.product_id - b.product_id;
    }
    return offerPrice(a) - offerPrice(b) || a.product_id - b.product_id;
  });
}

function parseAvailabilityParam(value) {
  if (value === undefined) return { value: "available" };
  const availability = String(value);
  if (!["available", "unavailable", "all"].includes(availability)) {
    return { error: "availability must be available, unavailable or all" };
  }
  return { value: availability };
}

function availabilityClause(availability) {
  if (availability === "all") return "";
  if (availability === "unavailable") return " AND (p.available=FALSE OR p.quantity<=0)";
  return " AND p.available=TRUE AND p.quantity>0";
}

// A public farmer identifier is a server-generated v4 UUID. Anything else is a malformed
// request; a numeric segment is never treated as a fallback internal id.
function parseFarmerPublicId(value) {
  if (typeof value !== "string" || !FARMER_PUBLIC_ID.test(value)) return { error: "Invalid farmer identifier" };
  return { value };
}

function makeFarmerListing(row) {
  const card = mapPublicProductCard(row);
  const purchasable = isPurchasable(row);
  const minor = row.price_minor == null ? Math.round(Number(row.price) * 100) : Number(row.price_minor);
  const normalised = pricePerBaseUnit(minor, card.unit);
  return {
    ...card,
    available: purchasable,
    availability: purchasable ? "available" : "unavailable",
    base_unit: normalised?.base_unit ?? null,
    price_per_base_unit: normalised?.price_per_base_unit ?? null,
    image: purchasable ? card.image : null,
    primary_image: purchasable ? card.primary_image : null,
  };
}

function createMarketplaceRouter({ db }) {
  const router = express.Router();
  const activeCategoryPredicate = activeCategoryAncestryPredicateFor(db);
  const publicProductPredicateSql = publicProductPredicate(db);
  const LISTED_PRODUCT = `p.approval_status='approved' AND p.archived_at IS NULL
    AND ${activeCategoryPredicate}`;
  const VISIBLE_PRODUCT = `${LISTED_PRODUCT} AND p.available=TRUE AND p.quantity>0`;
  const OFFER_WHERE = `${VISIBLE_PRODUCT} AND ${OWNER_IS_PUBLIC_FARMER}`;
  const LISTED_OFFER_WHERE = `${LISTED_PRODUCT} AND ${OWNER_IS_PUBLIC_FARMER}`;
  const listingUpdatedAt = listingUpdatedAtExpression(db);
  const trendingCutoff = daysAgoDateExpression(db, 6);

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
        WHERE ${publicProductPredicateSql} AND instr(COALESCE(p.normalized_name,''),?)>0
        ORDER BY CASE WHEN p.normalized_name=? THEN 0 ELSE 1 END,p.name COLLATE NOCASE,p.id LIMIT 5`, [query, query]);
      const categories = await all(db, `SELECT c.id,c.name FROM product_categories c
        WHERE c.active=TRUE AND instr(COALESCE(c.normalized_name,''),?)>0 AND EXISTS(SELECT 1 FROM products p
          LEFT JOIN users u ON u.id=p.owner_user_id LEFT JOIN farmer_applications a ON a.user_id=u.id
          WHERE p.category_id=c.id AND ${publicProductPredicateSql})
        ORDER BY c.name COLLATE NOCASE,c.id LIMIT 5`, [query]);
      // Farmer suggestion names are product-linked public information, so they are
      // available independently of the separate nearby-directory consent setting. No
      // internal account ID or contact detail is returned; the client searches by name.
      const farmers = await all(db, `SELECT COALESCE(a.farm_name,u.name) AS name FROM users u
        JOIN farmer_applications a ON a.user_id=u.id JOIN products p ON p.owner_user_id=u.id
        LEFT JOIN users public_owner ON public_owner.id=p.owner_user_id
        LEFT JOIN farmer_applications public_application ON public_application.user_id=public_owner.id
        WHERE instr(lower(COALESCE(a.farm_name,u.name)),?)>0 AND ${publicProductPredicateSql}
        GROUP BY u.id ORDER BY name COLLATE NOCASE,u.id LIMIT 5`, [query]);
      return res.json({ products: productRows, categories, farmers });
    } catch { return res.status(500).json({ error: "Unable to load search suggestions" }); }
  });

  router.get("/featured", async (_req, res) => {
    try {
      const products = await all(db, `SELECT ${PUBLIC_CARD_COLUMNS},f.sort_order AS featured_order
        FROM ${PUBLIC_CARD_FROM} JOIN featured_products f ON f.product_id=p.id
        WHERE ${publicProductPredicateSql} ORDER BY f.sort_order,f.featured_at,p.id LIMIT 12`);
      return res.json({ products: products.map(p => ({ ...mapPublicProductCard(p), featured_order: p.featured_order })) });
    } catch { return res.status(500).json({ error: "Unable to load featured products" }); }
  });

  router.get("/trending", async (_req, res) => {
    try {
      const products = await all(db, `SELECT ${PUBLIC_CARD_COLUMNS},activity.activity_score
        FROM ${PUBLIC_CARD_FROM}
        JOIN (
          SELECT v.product_id,COUNT(DISTINCT v.customer_id) AS activity_score
          FROM product_view_activity v
          JOIN users viewer ON viewer.id=v.customer_id AND viewer.status='active' AND viewer.role='customer'
          WHERE v.viewed_day>=${trendingCutoff}
          GROUP BY v.product_id
          HAVING COUNT(DISTINCT v.customer_id)>=5
        ) activity ON activity.product_id=p.id
        WHERE ${publicProductPredicateSql}
        ORDER BY activity.activity_score DESC,p.id LIMIT 6`);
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
      const terms = expandLocationTerms(location);
      const patterns = terms.map((term) => likeContains(term));
      const city = sqlCollapsed("a.city_village");
      const district = sqlCollapsed("a.district");
      const state = sqlCollapsed("a.state");
      where.push(`(${terms.map(() => `(${city} LIKE ? ESCAPE '!' OR ${district} LIKE ? ESCAPE '!' OR ${state} LIKE ? ESCAPE '!')`).join(" OR ")})`);
      for (const pattern of patterns) whereParams.push(pattern, pattern, pattern);
      const cityMatch = terms.map(() => `${city} LIKE ? ESCAPE '!'`).join(" OR ");
      const districtMatch = terms.map(() => `${district} LIKE ? ESCAPE '!'`).join(" OR ");
      const stateMatch = terms.map(() => `${state} LIKE ? ESCAPE '!'`).join(" OR ");
      rankExpression = `CASE WHEN ${cityMatch} THEN 1 WHEN ${districtMatch} THEN 2 WHEN ${stateMatch} THEN 3 ELSE 4 END`;
      for (const pattern of patterns) rankParams.push(pattern);
      for (const pattern of patterns) rankParams.push(pattern);
      for (const pattern of patterns) rankParams.push(pattern);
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
      const rows = await all(db, `SELECT a.user_id,a.public_id,a.farm_name,a.city_village,a.district,a.state,a.pincode,a.updated_at,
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

  async function visibleOffers({ filterSql = "", filterParams = [], availability = "available" } = {}) {
    // Review eligibility is enforced when a review is written (reviewRoutes.js requires the
    // reviewer's own paid, confirmed or fulfilled order). This read path only counts stored
    // reviews: it adds no second eligibility check, and it keeps a review after a later refund.
    // Each aggregate is selected once; rounding stays a display rule in the UI.
    const rows = await all(db, `SELECT p.id,p.name,p.price_minor,p.price,p.unit,p.quantity,p.available,p.category_id,p.catalogue_product_id,c.name AS category_name,
      p.owner_user_id,a.public_id AS farmer_public_id,a.city_village AS farmer_city,a.district AS farmer_district,a.state AS farmer_state,
      u.is_demo AS farmer_is_demo,p.is_demo,COALESCE(NULLIF(a.farm_name,''),u.name) AS farmer_name,im.storage_key AS primary_storage_key,
      CASE WHEN a.public_id IS NOT NULL AND ${PUBLIC_FARMER_WHERE} THEN 1 ELSE 0 END AS farmer_profile_available,
      dp.delivery_enabled,dp.pickup_enabled,dp.preparation_min_minutes,dp.preparation_max_minutes,
      dp.location_payload_ciphertext,dp.location_payload_nonce,dp.location_payload_tag,dp.key_version,
      (SELECT COUNT(*) FROM reviews r WHERE r.product_id=p.id) AS review_count,
      (SELECT AVG(r.rating) FROM reviews r WHERE r.product_id=p.id) AS rating_average,
      pi.image_url AS primary_external_image_url,
      ${listingUpdatedAt} AS listing_updated_at
      FROM ${OFFER_FROM}
      WHERE ${availability === "available" ? OFFER_WHERE : LISTED_OFFER_WHERE}${availabilityClause(availability)}${filterSql}
      ORDER BY p.price_minor ASC,p.id ASC
      LIMIT ?`, [...filterParams, MAX_VISIBLE_OFFERS + 1]);
    // Pickup completeness belongs to the farmer, not to an individual listing. Decrypt
    // each distinct profile at most once per scan and attach a non-public flag for
    // makeOffer; no private detail is added to the response.
    const pickupByFarmer = new Map();
    for (const row of rows) {
      if (!pickupByFarmer.has(row.owner_user_id)) pickupByFarmer.set(row.owner_user_id, hasCompletePickupDetails(row));
      row.pickup_available = pickupByFarmer.get(row.owner_user_id);
    }
    return {
      rows: rows.slice(0, MAX_VISIBLE_OFFERS),
      truncated: rows.length > MAX_VISIBLE_OFFERS,
    };
  }

  // Public farmer profile. Gated exactly like directory discovery: approved application,
  // explicit directory consent and an active farmer account. Every other case (pending,
  // rejected, private, customer, unknown ID) answers the same 404 so an application cannot
  // be probed by ID or told apart from a missing one.
  router.get("/farmers/:publicId/products", async (req, res) => {
    const parsedId = parseFarmerPublicId(req.params.publicId);
    if (parsedId.error) return res.status(400).json({ error: parsedId.error });
    const pagination = parsePagination(req.query, 12);
    if (pagination.error) return res.status(400).json({ error: pagination.error });
    const availability = parseAvailabilityParam(req.query.availability);
    if (availability.error) return res.status(400).json({ error: availability.error });
    const sort = req.query.sort === undefined ? "name" : String(req.query.sort);
    if (!["price_asc", "price_desc", "name", "newest"].includes(sort)) return res.status(400).json({ error: "Invalid sort option" });
    const known = new Set(["limit", "offset", "availability", "sort"]);
    if (Object.keys(req.query).some((key) => !known.has(key))) return res.status(400).json({ error: "Unsupported farmer listing parameter" });

    try {
      const farmer = await get(db, `SELECT a.user_id,a.public_id,a.farm_name FROM farmer_applications a
        JOIN users u ON u.id=a.user_id WHERE a.public_id=? AND ${PUBLIC_FARMER_WHERE}`, [parsedId.value]);
      if (!farmer) return res.status(404).json({ error: "Farmer not found" });
      const predicate = `${availability.value === "available" ? VISIBLE_PRODUCT : LISTED_PRODUCT}${availabilityClause(availability.value)}`;
      const order = {
        price_asc: "p.price_minor ASC,p.id ASC",
        price_desc: "p.price_minor DESC,p.id DESC",
        name: "p.name COLLATE NOCASE ASC,p.id ASC",
        newest: "p.id DESC",
      }[sort];
      const base = `FROM ${PUBLIC_CARD_FROM} WHERE p.owner_user_id=? AND ${predicate}`;
      const total = Number((await get(db, `SELECT COUNT(*) AS total ${base}`, [farmer.user_id]))?.total || 0);
      const rows = await all(db, `SELECT ${PUBLIC_CARD_COLUMNS},p.available ${base} ORDER BY ${order} LIMIT ? OFFSET ?`, [
        farmer.user_id, pagination.value.limit, pagination.value.offset,
      ]);
      return res.json({
        farmer: { public_id: farmer.public_id, farm_name: farmer.farm_name || "Farmer" },
        products: rows.map(makeFarmerListing),
        total,
        limit: pagination.value.limit,
        offset: pagination.value.offset,
        availability: availability.value,
        sort,
        distance_available: false,
        notes: {
          visibility: availability.value === "available"
            ? "Only approved listings that are available and in stock are returned."
            : "Approved listings are returned whether or not they are currently purchasable. Pending, rejected, archived and hidden listings are never returned.",
          units: "The stated price and unit are preserved. price_per_base_unit is derived (per kg, per litre or per each) and is null when the unit has no reliable conversion.",
          distance: "No farm coordinates are stored, so no distance is calculated or returned.",
        },
      });
    } catch { return res.status(500).json({ error: "Unable to load farmer products" }); }
  });

  router.get("/farmers/:publicId", async (req, res) => {
    const parsedId = parseFarmerPublicId(req.params.publicId);
    if (parsedId.error) return res.status(400).json({ error: parsedId.error });
    if (Object.keys(req.query).length) return res.status(400).json({ error: "Unsupported farmer profile parameter" });
    try {
      const row = await get(db, `SELECT a.user_id,a.public_id,a.farm_name,a.farm_description,a.state,a.district,a.city_village,a.pincode,
        a.farming_type,a.primary_crops,a.additional_crop_info,a.farm_size,a.farm_size_unit,a.years_experience,a.farming_practices
        FROM farmer_applications a JOIN users u ON u.id=a.user_id
        WHERE a.public_id=? AND ${PUBLIC_FARMER_WHERE}`, [parsedId.value]);
      if (!row) return res.status(404).json({ error: "Farmer not found" });

      // Two counts: everything approved that the marketplace may disclose as a listing, and
      // the subset a customer can buy right now. A farm with only out-of-stock listings is a
      // valid profile with an empty available-products list, not a hidden farm.
      const counts = await get(db, `SELECT COUNT(*) AS listed_count,
        SUM(CASE WHEN ${VISIBLE_PRODUCT} THEN 1 ELSE 0 END) AS available_count
        FROM products p WHERE p.owner_user_id=? AND ${LISTED_PRODUCT}`, [row.user_id]);
      const products = await all(db, `SELECT ${PUBLIC_CARD_COLUMNS},p.available FROM ${PUBLIC_CARD_FROM}
        WHERE p.owner_user_id=? AND ${VISIBLE_PRODUCT} ORDER BY p.price_minor ASC,p.id ASC LIMIT 6`, [row.user_id]);

      return res.json({
        farmer: {
          public_id: row.public_id,
          farm_name: row.farm_name || "Farmer",
          description: row.farm_description || "",
          city: row.city_village || "",
          district: row.district || "",
          state: row.state || "",
          pincode: row.pincode || "",
          location: [row.city_village, row.district, row.state].filter(Boolean).join(", "),
          location_basis: locationBasis(row),
          farming_type: row.farming_type || null,
          primary_crops: row.primary_crops || "",
          additional_crop_info: row.additional_crop_info || "",
          farm_size: row.farm_size == null ? null : Number(row.farm_size),
          farm_size_unit: row.farm_size_unit || null,
          years_experience: row.years_experience == null ? null : Number(row.years_experience),
          farming_practices: row.farming_practices || "",
          product_count: Number(counts?.available_count || 0),
          listed_product_count: Number(counts?.listed_count || 0),
          products: products.map(makeFarmerListing),
          distance: null,
          distance_available: false,
        },
        notes: {
          privacy: "Only directory-visible fields of the approved farm application are returned. Contact phone, contact email, street address, account email and farm coordinates are never included, and no exact distance is exposed.",
          products: "Products are this farm's approved, currently available listings. A farm with no available products returns an empty list.",
          distance: "Farmer coordinates are not stored for this catalogue, so no distance is calculated, estimated or invented.",
        },
      });
    } catch { return res.status(500).json({ error: "Unable to load farmer profile" }); }
  });

  // Advanced comparison (M19). The M5.2 grouping, visibility and unit rules are unchanged;
  // this route adds category, stated-price and rating filters, plus rating, unit-price and
  // newest sorting. Prices, stock and ratings are always read from the database.
  router.get("/price-comparison", async (req, res) => {
    const pagination = parsePagination(req.query, 12);
    if (pagination.error) return res.status(400).json({ error: pagination.error });
    const availability = parseAvailabilityParam(req.query.availability);
    if (availability.error) return res.status(400).json({ error: availability.error });
    // Unrelated extra parameters stay ignored, exactly as before, so an existing client that
    // sends a tracking or price hint keeps working while the server-priced result is unchanged.
    if (Object.keys(req.query).some((key) => COORDINATE_PARAMETERS.has(key))) {
      return res.status(400).json({ error: "Coordinate and distance parameters are not supported" });
    }
    const rawQuery = typeof req.query.q === "string" ? req.query.q : "";
    if (hasControlCharacters(rawQuery)) return res.status(400).json({ error: "Search contains unsupported control characters" });
    const q = normalizeProductName(rawQuery);
    if (q.length > 100) return res.status(400).json({ error: "Search must be 100 characters or fewer" });
    const sort = req.query.sort === undefined ? "name" : String(req.query.sort);
    if (sort === "distance") return res.status(400).json({ error: DISTANCE_UNSUPPORTED });
    if (!GROUP_SORTS.has(sort)) return res.status(400).json({ error: "Invalid sort option" });
    const offerSort = req.query.offerSort === undefined ? "price_asc" : String(req.query.offerSort);
    if (offerSort === "distance") return res.status(400).json({ error: DISTANCE_UNSUPPORTED });
    if (!OFFER_SORTS.has(offerSort)) return res.status(400).json({ error: "Invalid offer sort option" });
    const location = typeof req.query.location === "string" ? req.query.location.trim() : "";
    const farmer = typeof req.query.farmer === "string" ? req.query.farmer.trim() : "";
    const category = typeof req.query.category === "string" ? req.query.category.trim() : "";
    if (location.length > 100 || farmer.length > 100 || category.length > 100
      || hasControlCharacters(location) || hasControlCharacters(farmer) || hasControlCharacters(category)) {
      return res.status(400).json({ error: "Invalid comparison filter" });
    }
    const priceRange = parsePriceRange(req.query);
    if (priceRange.error) return res.status(400).json({ error: priceRange.error });
    const minRating = parseRatingFilter(req.query.min_rating);
    if (minRating.error) return res.status(400).json({ error: minRating.error });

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
      if (location) {
        filterSql = appendAdministrativeLocationFilter(filterSql, filterParams, location);
      }
      if (farmer) {
        filterSql += " AND COALESCE(NULLIF(a.farm_name,''),u.name) LIKE ? ESCAPE '!'";
        filterParams.push(likeContains(farmer));
      }
      if (category) {
        // Categories already store the shared NFKC, whitespace-collapsed, lower-cased key, so
        // this match is Unicode-aware rather than ASCII-only and needs
        // no migration. The same normalisation backs the `q` category match above.
        filterSql += " AND c.normalized_name = ?";
        filterParams.push(normalizeProductSearchText(category));
      }
      if (priceRange.minMinor !== null) {
        filterSql += " AND p.price_minor >= ?";
        filterParams.push(priceRange.minMinor);
      }
      if (priceRange.maxMinor !== null) {
        filterSql += " AND p.price_minor <= ?";
        filterParams.push(priceRange.maxMinor);
      }
      if (minRating.value !== null) {
        // The filter uses the listing's own reviews. A listing with no review is not "rated
        // zero": it has no reliable rating, so a rating filter excludes it.
        filterSql += " AND (SELECT AVG(r.rating) FROM reviews r WHERE r.product_id=p.id) >= ?";
        filterParams.push(minRating.value);
      }
      const scan = await visibleOffers({ filterSql, filterParams, availability: availability.value });
      const groups = new Map();
      for (const row of scan.rows) {
        const key = offerIdentity(row);
        // The group's comparison unit is the base unit (kg / litre / each) when the stated
        // units convert, otherwise the exact stated unit. Offers keep their own stated unit.
        const group = groups.get(key) || {
          key,
          name: row.name,
          unit: comparisonUnitLabel(row.unit),
          units: [],
          comparison_basis: parseUnit(row.unit) ? "normalized" : "identical_unit",
          category: row.category_name || null,
          category_id: row.category_id ?? null,
          offers: [],
          farmerIds: new Set(),
          ratingWeight: 0,
          ratingSum: 0,
          newest_listing: null,
        };
        const statedUnit = row.unit || "kg";
        if (!group.units.includes(statedUnit)) group.units.push(statedUnit);
        const offer = makeOffer(row);
        group.offers.push(offer);
        group.farmerIds.add(row.owner_user_id);
        // A group rating is a review-count weighted mean of the ratings its listings carry. It
        // is null when no listing in the group has a review, never 0 or an estimate.
        const reviews = Number(offer.review_count) || 0;
        if (reviews > 0 && Number.isFinite(offer.rating_average)) {
          group.ratingWeight += reviews;
          group.ratingSum += offer.rating_average * reviews;
        }
        if (offer.listed_at && (!group.newest_listing || offer.listed_at > group.newest_listing)) {
          group.newest_listing = offer.listed_at;
        }
        groups.set(key, group);
      }
      const result = [...groups.values()].map((group) => {
        const cheapest = markCheapest(group.offers);
        const returnedOffers = sortOffers(group.offers, offerSort).slice(0, MAX_OFFERS_PER_GROUP);
        return {
          key: group.key,
          name: group.name,
          unit: group.unit,
          units: group.units,
          comparison_basis: group.comparison_basis,
          category: group.category,
          category_id: group.category_id,
          offer_count: group.offers.length,
          available_offer_count: group.offers.filter((offer) => offer.available).length,
          low_stock_offer_count: group.offers.filter((offer) => offer.low_stock).length,
          farmer_count: group.farmerIds.size,
          rating_average: group.ratingWeight > 0 ? Math.round((group.ratingSum / group.ratingWeight) * 10) / 10 : null,
          review_count: group.ratingWeight,
          newest_listing: group.newest_listing,
          // cheapest_price is the per-comparison-unit price (per kg / litre / each), so a
          // ₹/250 g offer and a ₹/kg offer are ranked on the same footing. The stated price
          // of the winning offer is returned alongside it.
          cheapest_price: cheapest?.price_per_base_unit ?? cheapest?.price ?? null,
          cheapest_product_id: cheapest?.product_id ?? null,
          cheapest_stated_price: cheapest?.price ?? null,
          cheapest_stated_unit: cheapest?.unit ?? null,
          offers_returned: returnedOffers.length,
          offers_truncated: scan.truncated || group.offers.length > MAX_OFFERS_PER_GROUP,
          offers: returnedOffers,
        };
      }).sort(compareGroups(sort));

      const total = result.length;
      return res.json({
        groups: result.slice(pagination.value.offset, pagination.value.offset + pagination.value.limit),
        total,
        total_is_lower_bound: scan.truncated,
        limit: pagination.value.limit,
        offset: pagination.value.offset,
        sort,
        offer_sort: offerSort,
        sorts: [...GROUP_SORTS],
        offer_sorts: [...OFFER_SORTS],
        filters: {
          category: category || null,
          location: location || null,
          farmer: farmer || null,
          min_price: priceRange.min,
          max_price: priceRange.max,
          min_rating: minRating.value,
        },
        availability: availability.value,
        query: q || null,
        normalization: "Product names and search text use NFKC normalization, whitespace collapsing and JavaScript locale lowercasing. Original names are preserved; this is not full Unicode caseless matching. Unit prices are normalised only within a physical dimension (mass, volume or count).",
        distance_available: false,
        distance_note: DISTANCE_NOTE,
        low_stock_threshold: LOW_STOCK_THRESHOLD,
        rating_source: "A rating comes from reviews of the listing. The review route accepts a review only from the buyer's own paid, confirmed or fulfilled order; a later refund does not remove a review that was already submitted. Counts and averages come from stored reviews, never estimated.",
        offers_truncated: scan.truncated,
        offer_scan_limit: MAX_VISIBLE_OFFERS,
        matching: "Offers are grouped only when the normalized product name and category are identical and the stated units share a physical dimension: mass (g/kg), volume (ml/litre) or count (each/dozen). Prices are compared per base unit (kg, litre or each) while the stated price and unit remain unchanged. Unrecognised units are compared only with the identical unit, and different dimensions are never mixed. Each group returns at most 25 offers; the cheapest available offer is calculated before truncation.",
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
    const keys = Object.keys(req.query).filter((key) => !["limit", "offset", "availability", "sort", "location", "farmer", "min_rating"].includes(key));
    if (keys.length) return res.status(400).json({ error: "Unsupported comparison parameter" });
    const availability = parseAvailabilityParam(req.query.availability);
    if (availability.error) return res.status(400).json({ error: availability.error });
    const offerSort = req.query.sort === undefined ? "price_asc" : String(req.query.sort);
    if (offerSort === "distance") return res.status(400).json({ error: DISTANCE_UNSUPPORTED });
    if (!OFFER_SORTS.has(offerSort)) return res.status(400).json({ error: "Invalid sort option" });
    const location = typeof req.query.location === "string" ? req.query.location.trim() : "";
    const farmer = typeof req.query.farmer === "string" ? req.query.farmer.trim() : "";
    if (location.length > 100 || farmer.length > 100 || hasControlCharacters(location) || hasControlCharacters(farmer)) return res.status(400).json({ error: "Invalid comparison filter" });
    const minRating = parseRatingFilter(req.query.min_rating);
    if (minRating.error) return res.status(400).json({ error: minRating.error });

    try {
      // The requested product must itself be a discloseable listing: pending, rejected and
      // archived rows always 404. With the default availability=available an out-of-stock
      // listing also 404s rather than revealing its existence or prices.
      const base = await get(db, `SELECT p.id,p.name,p.price_minor,p.price,p.unit,p.category_id,p.catalogue_product_id,c.name AS category_name
        FROM ${OFFER_FROM}
        WHERE p.id=? AND ${availability.value === "available" ? OFFER_WHERE : LISTED_OFFER_WHERE}`, [productId]);
      if (!base) return res.status(404).json({ error: "Product not found" });

      // Narrow to the requested name and category in SQL before the bounded scan. The unit
      // dimension is applied in JavaScript so a ₹/kg offer can meet a ₹/250 g offer for the
      // same product, while an unrelated unit (each, bunch) stays in its own group.
      const categoryId = base.category_id ?? null;
      const baseName = normalizeProductName(base.name);
      let filterSql = base.catalogue_product_id == null ? " AND p.category_id IS ? AND p.normalized_name=?" : " AND p.catalogue_product_id=?";
      const filterParams = base.catalogue_product_id == null ? [categoryId, baseName] : [base.catalogue_product_id];
      if (location) {
        filterSql = appendAdministrativeLocationFilter(filterSql, filterParams, location);
      }
      if (farmer) {
        filterSql += " AND COALESCE(NULLIF(a.farm_name,''),u.name) LIKE ? ESCAPE '!'";
        filterParams.push(likeContains(farmer));
      }
      if (minRating.value !== null) {
        filterSql += " AND (SELECT AVG(r.rating) FROM reviews r WHERE r.product_id=p.id) >= ?";
        filterParams.push(minRating.value);
      }
      const scan = await visibleOffers({ filterSql, filterParams, availability: availability.value });
      const baseIdentity = offerIdentity(base);
      const matchingRows = scan.rows.filter((row) => offerIdentity(row) === baseIdentity);
      const offers = matchingRows.map(makeOffer);
      const cheapest = markCheapest(offers);
      const farmerCount = new Set(matchingRows.map((row) => row.owner_user_id)).size;
      const total = matchingRows.length;
      const ratingWeight = offers.reduce((sum, offer) => sum + (Number(offer.review_count) || 0), 0);
      const ratingSum = offers.reduce((sum, offer) => sum + (Number(offer.review_count) || 0) * (Number.isFinite(offer.rating_average) ? offer.rating_average : 0), 0);
      const newestListing = offers.reduce((newest, offer) => (offer.listed_at && offer.listed_at > (newest || "") ? offer.listed_at : newest), null);

      return res.json({
        comparison: {
          name: base.name,
          unit: comparisonUnitLabel(base.unit),
          units: [...new Set(matchingRows.map((row) => row.unit || "kg"))],
          comparison_basis: parseUnit(base.unit) ? "normalized" : "identical_unit",
          category: base.category_name || null,
          offer_count: total,
          available_offer_count: offers.filter((offer) => offer.available).length,
          low_stock_offer_count: offers.filter((offer) => offer.low_stock).length,
          offers_returned_total: offers.length,
          farmer_count: farmerCount,
          farmer_count_is_lower_bound: scan.truncated,
          rating_average: ratingWeight > 0 ? Math.round((ratingSum / ratingWeight) * 10) / 10 : null,
          review_count: ratingWeight,
          newest_listing: newestListing,
          cheapest_product_id: cheapest?.product_id ?? null,
          cheapest_price: cheapest?.price_per_base_unit ?? cheapest?.price ?? null,
          cheapest_stated_price: cheapest?.price ?? null,
          cheapest_stated_unit: cheapest?.unit ?? null,
        },
        offers: sortOffers(offers, offerSort).slice(pagination.value.offset, pagination.value.offset + pagination.value.limit),
        total,
        total_is_lower_bound: scan.truncated,
        limit: pagination.value.limit,
        offset: pagination.value.offset,
        availability: availability.value,
        sort: offerSort,
        offer_sorts: [...OFFER_SORTS],
        filters: { location: location || null, farmer: farmer || null, min_rating: minRating.value },
        distance_available: false,
        distance_note: DISTANCE_NOTE,
        low_stock_threshold: LOW_STOCK_THRESHOLD,
        rating_source: "A rating comes from reviews of the listing. The review route accepts a review only from the buyer's own paid, confirmed or fulfilled order; a later refund does not remove a review that was already submitted. Counts and averages come from stored reviews, never estimated.",
        offers_truncated: scan.truncated,
        offer_scan_limit: MAX_VISIBLE_OFFERS,
        matching: "Only identical normalized product names and categories are compared, and only within one physical dimension (mass, volume or count). Stated prices and units are preserved; price_per_base_unit expresses the same offer per kg, litre or each. Unrecognised units are compared only when the unit is identical. Prices, stock and availability come from the database, not the request.",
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
