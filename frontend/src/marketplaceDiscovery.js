export const MARKETPLACE_PAGE_SIZE = 12;
export const MARKETPLACE_SORTS = ["newest", "price_asc", "price_desc", "name"];

const MAX_PRICE = 10000000;
const MAX_Q = 100;
const MAX_FARMER = 80;
const MAX_ATTRIBUTE_VALUE = 200;
const MAX_OFFSET = 100000;
const MAX_PAGE = Math.floor(MAX_OFFSET / MARKETPLACE_PAGE_SIZE) + 1;
// eslint-disable-next-line no-control-regex
const INVALID_CHARACTERS = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u;
const ATTRIBUTE_KEY = /^[A-Za-z0-9_-]{1,64}$/;

export function defaultMarketplaceFilters() {
  return { q: "", category: "", minPrice: "", maxPrice: "", availability: "", farmer: "", sort: "newest", attributes: {} };
}

function cleanText(raw, maxLength) {
  const value = raw.trim().replace(/\s+/g, " ");
  if (!value || value.length > maxLength || INVALID_CHARACTERS.test(value)) return "";
  return value;
}

function parsePrice(raw) {
  if (!/^\d+(\.\d+)?$/.test(raw)) return null;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || value > MAX_PRICE) return null;
  return String(value);
}

export function canonicalMarketplaceSearch(filters, page = 1) {
  const params = new URLSearchParams();
  if (filters.q) params.set("q", filters.q);
  if (filters.category) params.set("category", String(filters.category));
  if (filters.minPrice !== "") params.set("minPrice", String(filters.minPrice));
  if (filters.maxPrice !== "") params.set("maxPrice", String(filters.maxPrice));
  if (filters.availability) params.set("availability", filters.availability);
  if (filters.farmer) params.set("farmer", filters.farmer);
  if (filters.sort && filters.sort !== "newest") params.set("sort", filters.sort);
  Object.keys(filters.attributes || {}).sort().forEach(key => {
    const raw = filters.attributes[key];
    const value = Array.isArray(raw) ? raw.join(",") : raw;
    if (value !== "" && value !== undefined && value !== null) params.set(`attr_${key}`, String(value));
  });
  if (page > 1) params.set("page", String(page));
  return params;
}

export function parseMarketplaceSearch(input) {
  const params = input instanceof URLSearchParams ? input : new URLSearchParams(input || "");
  const filters = defaultMarketplaceFilters();
  const notices = [];
  const invalidNotice = "Some filters in the link were invalid or unsupported and have been ignored.";
  let invalid = false;
  let invalidPage = false;

  const rawQ = params.get("q");
  if (rawQ !== null && rawQ.trim() !== "") {
    const value = cleanText(rawQ, MAX_Q);
    if (!value) invalid = true;
    else filters.q = value;
  }

  const rawCategory = params.get("category");
  if (rawCategory !== null && rawCategory !== "") {
    if (/^[1-9]\d*$/.test(rawCategory) && Number.isSafeInteger(Number(rawCategory))) filters.category = String(Number(rawCategory));
    else invalid = true;
  }

  let priceInvalid = false;
  const rawMin = params.get("minPrice");
  if (rawMin !== null && rawMin !== "") {
    const value = parsePrice(rawMin);
    if (value === null) priceInvalid = true;
    else filters.minPrice = value;
  }
  const rawMax = params.get("maxPrice");
  if (rawMax !== null && rawMax !== "") {
    const value = parsePrice(rawMax);
    if (value === null) priceInvalid = true;
    else filters.maxPrice = value;
  }
  if (filters.minPrice !== "" && filters.maxPrice !== "" && Number(filters.minPrice) > Number(filters.maxPrice)) {
    filters.minPrice = "";
    filters.maxPrice = "";
    priceInvalid = true;
  }
  if (priceInvalid) notices.push("The price range in the link was invalid and has been cleared.");

  const rawAvailability = params.get("availability");
  if (rawAvailability !== null && rawAvailability !== "") {
    if (rawAvailability === "available") filters.availability = "available";
    else invalid = true;
  }

  const rawFarmer = params.get("farmer");
  if (rawFarmer !== null && rawFarmer.trim() !== "") {
    const value = cleanText(rawFarmer, MAX_FARMER);
    if (!value) invalid = true;
    else filters.farmer = value;
  }

  const rawSort = params.get("sort");
  if (rawSort !== null && rawSort !== "") {
    if (MARKETPLACE_SORTS.includes(rawSort)) filters.sort = rawSort;
    else invalid = true;
  }

  let attributeNotice = false;
  const attributeKeys = [...new Set([...params.keys()].filter(key => key.startsWith("attr_") && key.length > 5))].sort();
  attributeKeys.forEach(key => {
    const raw = params.get(key);
    if (raw === null || raw.trim() === "") return;
    const value = raw.trim();
    const attributeKey = key.slice(5);
    if (!ATTRIBUTE_KEY.test(attributeKey) || value.length > MAX_ATTRIBUTE_VALUE || INVALID_CHARACTERS.test(value)) {
      invalid = true;
      return;
    }
    filters.attributes[attributeKey] = value;
  });
  if (Object.keys(filters.attributes).length > 0 && !filters.category) {
    filters.attributes = {};
    attributeNotice = true;
  }

  let page = 1;
  const rawPage = params.get("page");
  if (rawPage !== null && rawPage !== "") {
    if (/^[1-9]\d*$/.test(rawPage)) {
      const value = Number(rawPage);
      if (Number.isSafeInteger(value) && value >= 1 && value <= MAX_PAGE) page = value;
      else invalidPage = true;
    } else invalidPage = true;
  }

  if (invalid) notices.unshift(invalidNotice);
  if (attributeNotice) notices.push("Attribute filters need a category and have been ignored.");
  if (invalidPage) notices.push("The requested page was invalid. Showing page 1.");

  const canonical = canonicalMarketplaceSearch(filters, page);
  return {
    filters,
    page,
    notice: notices.join(" "),
    search: canonical.toString() ? `?${canonical}` : "",
    signature: canonical.toString(),
    needsReplace: params.toString() !== canonical.toString(),
  };
}

export function buildMarketplaceSearch(filters = {}, page = 1) {
  const raw = new URLSearchParams();
  if (filters.q) raw.set("q", filters.q);
  if (filters.category) raw.set("category", String(filters.category));
  if (filters.minPrice !== "" && filters.minPrice !== undefined && filters.minPrice !== null) raw.set("minPrice", String(filters.minPrice));
  if (filters.maxPrice !== "" && filters.maxPrice !== undefined && filters.maxPrice !== null) raw.set("maxPrice", String(filters.maxPrice));
  if (filters.availability) raw.set("availability", String(filters.availability));
  if (filters.farmer) raw.set("farmer", String(filters.farmer));
  if (filters.sort && filters.sort !== "newest") raw.set("sort", String(filters.sort));
  Object.entries(filters.attributes || {}).forEach(([key, value]) => {
    const joined = Array.isArray(value) ? value.join(",") : value;
    if (joined !== "" && joined !== undefined && joined !== null) raw.set(`attr_${key}`, String(joined));
  });
  if (page > 1) raw.set("page", String(page));
  return parseMarketplaceSearch(raw);
}

export function marketplaceRequestParams(filters, page = 1) {
  const params = {};
  if (filters.q) params.q = filters.q;
  if (filters.category) params.category = filters.category;
  if (filters.minPrice !== "") params.minPrice = filters.minPrice;
  if (filters.maxPrice !== "") params.maxPrice = filters.maxPrice;
  if (filters.availability) params.availability = filters.availability;
  if (filters.farmer) params.farmer = filters.farmer;
  if (filters.sort) params.sort = filters.sort;
  Object.entries(filters.attributes || {}).forEach(([key, value]) => {
    const joined = Array.isArray(value) ? value.join(",") : value;
    if (joined !== "" && joined !== undefined && joined !== null) params[`attr_${key}`] = String(joined);
  });
  params.limit = MARKETPLACE_PAGE_SIZE;
  params.offset = (page - 1) * MARKETPLACE_PAGE_SIZE;
  return params;
}

export function activeMarketplaceFilterCount(filters) {
  return [filters.q, filters.category, filters.minPrice, filters.maxPrice, filters.availability, filters.farmer,
    ...Object.values(filters.attributes || {}).filter(value => (Array.isArray(value) ? value.length > 0 : value !== "" && value !== undefined && value !== null))]
    .filter(value => value !== "" && value !== undefined && value !== null).length;
}
