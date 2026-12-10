// Pure helpers for M18 public farmer profiles and storefronts. The server stays
// authoritative for which farm and listings are public; these helpers only mirror the
// strict v4 identifier format, build bounded query parameters and choose safe UI states.

// Same strict UUID v4 pattern the backend uses. A numeric database id, an uppercase value
// or any other shape is never turned into a profile URL.
export const FARMER_PUBLIC_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function isValidFarmerPublicId(value) {
  return typeof value === "string" && FARMER_PUBLIC_ID_PATTERN.test(value);
}

// A link is created only for a valid opaque public identifier. Otherwise the caller keeps
// plain text so an internal id or a missing value can never reach a route.
export function farmerProfilePath(publicId) {
  return isValidFarmerPublicId(publicId) ? `/farmers/${publicId}` : null;
}

export const LISTING_SORTS = [
  { value: "name", label: "Product name" },
  { value: "price_asc", label: "Price: low to high" },
  { value: "price_desc", label: "Price: high to low" },
  { value: "newest", label: "Newest" },
];

export const LISTING_AVAILABILITY = [
  { value: "available", label: "Available only" },
  { value: "unavailable", label: "Unavailable only" },
  { value: "all", label: "All approved listings" },
];

export function listingQuery({ page = 0, pageSize = 12, sort = "name", availability = "available" } = {}) {
  const safePage = Math.max(0, Math.floor(Number(page) || 0));
  return {
    limit: pageSize,
    offset: safePage * pageSize,
    sort: LISTING_SORTS.some(option => option.value === sort) ? sort : "name",
    availability: LISTING_AVAILABILITY.some(option => option.value === availability) ? availability : "available",
  };
}

// A malformed URL segment is treated as "not-found" and never sends a request.
export function profileViewState({ loading, error, notFound, farmer } = {}) {
  if (loading) return "loading";
  if (notFound) return "not-found";
  if (error) return "error";
  return farmer ? "ready" : "not-found";
}

// Only a listing the server currently sells can enter a cart or open a public detail page.
// Out-of-stock listings have no public detail page or image by design.
export function isPurchasable(product) {
  return Boolean(product) && product.available === true && Number(product.quantity) > 0;
}

export function productDetailHref(product) {
  const id = Number(product?.id);
  return isPurchasable(product) && Number.isSafeInteger(id) && id > 0 ? `/products/${id}` : null;
}

export function productStatusLabel(product) {
  return isPurchasable(product) ? "In stock" : "Sold out";
}

// The application form stores a fixed set of values. Show a readable label, and fall back to
// the stored text for any value this list does not know.
export const FARMING_TYPE_LABELS = {
  individual_farmer: "Individual farmer",
  family_owned_farm: "Family-owned farm",
  farmer_group: "Farmer group",
  agricultural_business: "Agricultural business",
};

export function farmingTypeLabel(farmer) {
  if (!farmer?.farming_type) return "Not published";
  return FARMING_TYPE_LABELS[farmer.farming_type] || String(farmer.farming_type);
}

export function farmSizeLabel(farmer) {
  const size = Number(farmer?.farm_size);
  if (!Number.isFinite(size) || size <= 0) return "";
  const stored = farmer?.farm_size_unit ? String(farmer.farm_size_unit) : "";
  const plural = size !== 1 && (stored === "acre" || stored === "hectare") ? `${stored}s` : stored;
  return plural ? `${size} ${plural}` : `${size}`;
}

export function yearsExperienceLabel(farmer) {
  const years = Number(farmer?.years_experience);
  if (!Number.isFinite(years) || years < 0 || farmer?.years_experience === null || farmer?.years_experience === undefined) return "";
  return `${years} ${years === 1 ? "year" : "years"}`;
}

export function locationLabel(farmer) {
  const parts = [farmer?.city, farmer?.district, farmer?.state].filter(Boolean);
  return parts.length ? parts.join(", ") : "Location not published";
}

export function listingCountLabel(farmer) {
  const available = Number(farmer?.product_count) || 0;
  const listed = Number(farmer?.listed_product_count) || 0;
  return `${available} available ${available === 1 ? "listing" : "listings"} · ${listed} approved ${listed === 1 ? "listing" : "listings"} total`;
}

export function emptyListingMessage(availability) {
  if (availability === "unavailable") return "This farm has no out-of-stock listings right now.";
  if (availability === "all") return "This farm has no approved listings yet.";
  return "This farm has no products available right now. Switch to all approved listings to see sold-out produce.";
}
