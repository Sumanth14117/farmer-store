// Pure helpers for M19 advanced farmer comparison and offers. The server stays authoritative
// for prices, stock, ratings, grouping and sorting; these helpers describe the controls, build
// bounded query parameters and format only values the server returned. No helper estimates a
// price, a rating, a distance or an expiry date.

export const PAGE_SIZE = 10;

// Group sorts. Every value below is accepted by GET /api/marketplace/price-comparison.
export const GROUP_SORTS = [
  { value: "unit_price_asc", label: "Lowest price per kg / litre / item" },
  { value: "unit_price_desc", label: "Highest price per kg / litre / item" },
  { value: "stated_price_asc", label: "Lowest stated price" },
  { value: "stated_price_desc", label: "Highest stated price" },
  { value: "rating_desc", label: "Best rated listing" },
  { value: "newest", label: "Newest offer" },
  { value: "name", label: "Product name" },
];

export const OFFER_SORTS = [
  { value: "unit_price_asc", label: "Lowest unit price" },
  { value: "unit_price_desc", label: "Highest unit price" },
  { value: "stated_price_asc", label: "Lowest stated price" },
  { value: "stated_price_desc", label: "Highest stated price" },
  { value: "rating_desc", label: "Listing rating" },
  { value: "newest", label: "Newest offer" },
  { value: "farmer", label: "Farmer name" },
  { value: "delivery_time", label: "Fastest preparation" },
];

export const AVAILABILITY_FILTERS = [
  { value: "available", label: "Available only" },
  { value: "unavailable", label: "Sold out only" },
  { value: "all", label: "Available and sold out" },
];

export const RATING_FILTERS = [
  { value: "", label: "Any rating" },
  { value: "4", label: "4 stars and above" },
  { value: "3", label: "3 stars and above" },
  { value: "2", label: "2 stars and above" },
  { value: "1", label: "1 star and above" },
];

// Distance is listed as unavailable, never as a disabled guess. The platform stores no public
// farm coordinate, so no distance is calculated, estimated or shown.
export const DISTANCE_SORT_NOTE = "Distance sorting is not available. No public farm coordinate is stored, so the platform does not calculate or estimate a distance.";

export const UNIT_NORMALIZATION_NOTE = "Prices are compared per kg, per litre or per item only when the stated unit converts reliably. Offers keep the farmer's own price and unit. Different dimensions, and units without a reliable conversion, are never compared.";

export const RATING_NOTE = "A rating comes from reviews of that listing. A review can be submitted only by a customer with an eligible paid, confirmed or fulfilled order. A later refund does not remove a review that was already submitted.";

export const RATING_FILTER_NOTE = "A rating filter hides listings that have no rating yet.";

const groupSortValues = new Set(GROUP_SORTS.map(option => option.value));
const offerSortValues = new Set(OFFER_SORTS.map(option => option.value));
const availabilityValues = new Set(AVAILABILITY_FILTERS.map(option => option.value));
const ratingValues = new Set(RATING_FILTERS.map(option => option.value));

function text(value) {
  return String(value ?? "").trim();
}

// Builds the request parameters. Only values the server accepts are sent, and the page size is
// fixed so a hand-edited URL cannot ask for an unbounded comparison.
export function comparisonQuery({
  q = "", category = "", minPrice = "", maxPrice = "", farmer = "", location = "",
  availability = "available", minRating = "", sort = "unit_price_asc", offerSort = "unit_price_asc",
  page = 0,
} = {}) {
  const safePage = Math.max(0, Math.floor(Number(page) || 0));
  return {
    q: text(q),
    category: text(category),
    min_price: text(minPrice),
    max_price: text(maxPrice),
    farmer: text(farmer),
    location: text(location),
    availability: availabilityValues.has(availability) ? availability : "available",
    min_rating: ratingValues.has(text(minRating)) ? text(minRating) : "",
    sort: groupSortValues.has(sort) ? sort : "unit_price_asc",
    offerSort: offerSortValues.has(offerSort) ? offerSort : "unit_price_asc",
    limit: PAGE_SIZE,
    offset: safePage * PAGE_SIZE,
  };
}

// Fast client feedback before a request. The server repeats and owns this validation.
export function priceRangeError(minPrice, maxPrice) {
  const pattern = /^\d{1,8}(?:\.\d{1,2})?$/;
  const entries = [["Lowest price", text(minPrice)], ["Highest price", text(maxPrice)]];
  for (const [label, value] of entries) {
    if (value && !pattern.test(value)) return `${label} must be an amount with up to two decimal places.`;
  }
  const min = text(minPrice) ? Number(minPrice) : null;
  const max = text(maxPrice) ? Number(maxPrice) : null;
  if (min !== null && max !== null && min > max) return "The lowest price must not be greater than the highest price.";
  return "";
}

export function comparisonState({ loading, error, count }) {
  if (loading) return "loading";
  if (error) return "error";
  return Number(count) > 0 ? "ready" : "empty";
}

// Sold out, low stock and available are three distinct states. A listing the server marks
// unavailable is never described as low stock.
export function availabilityLabel(offer) {
  if (!offer || offer.available !== true) return "Sold out";
  if (offer.low_stock === true) return "Low stock";
  return "Available";
}

export function stockLabel(offer) {
  if (!offer || offer.available !== true) return "Currently unavailable";
  const quantity = Number(offer.quantity);
  if (!Number.isFinite(quantity)) return "In stock";
  return `${quantity} ${offer.unit || "kg"} in stock`;
}

export function ratingLabel(offer) {
  const count = Number(offer?.review_count) || 0;
  const average = Number(offer?.rating_average);
  if (count <= 0 || !Number.isFinite(average)) return "No ratings yet";
  return `${average.toFixed(1)} ★ from ${count} ${count === 1 ? "review" : "reviews"}`;
}

export function groupRatingLabel(group) {
  const count = Number(group?.review_count) || 0;
  const average = Number(group?.rating_average);
  if (count <= 0 || !Number.isFinite(average)) return "No ratings yet";
  return `${average.toFixed(1)} ★ · ${count} ${count === 1 ? "review" : "reviews"}`;
}

// The derived figure is shown only when the server supplied one. A group whose unit cannot be
// normalised shows the stated price alone and says so.
export function unitPriceLabel(offer) {
  const value = Number(offer?.price_per_base_unit);
  const base = offer?.base_unit;
  if (!Number.isFinite(value) || !base) return "Not comparable";
  return `₹${value.toFixed(2)} / ${base}`;
}

export function comparisonBasisLabel(group) {
  return group?.comparison_basis === "normalized"
    ? "Compared per kg, litre or item"
    : "Compared at the stated unit only";
}

export function groupSummary(group) {
  const farmers = Number(group?.farmer_count) || 0;
  const offers = Number(group?.offer_count) || 0;
  return `${farmers} ${farmers === 1 ? "farmer" : "farmers"} · ${offers} ${offers === 1 ? "offer" : "offers"}`;
}

export function resultSummary({ total = 0, page = 0, pageSize = PAGE_SIZE, truncated = false } = {}) {
  const pages = Math.max(1, Math.ceil(Number(total) / pageSize));
  const base = `${total} comparable ${Number(total) === 1 ? "product" : "products"} · page ${Number(page) + 1} of ${pages}`;
  return truncated ? `${base} · the scan reached its safety bound, so the total may be incomplete` : base;
}
