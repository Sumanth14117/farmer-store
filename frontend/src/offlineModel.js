export const CART_STORAGE_KEY = "cart";
export const GUEST_CART_KEY = "cart:guest";
export const LEGACY_CART_KEY = "cart";
export const STALE_CACHE_HEADER = "X-Farmer-Store-Cache";
export const STALE_CACHE_VALUE = "stale";
export const STALE_CACHE_MESSAGE = "FARMER_STORE_STALE_CACHE";

export function normalizeCartItem(item) {
  if (!item || typeof item !== "object") return null;
  const productId = Number(item.productId ?? item.id);
  const qty = Number(item.qty ?? item.quantity);
  if (!Number.isSafeInteger(productId) || productId < 1) return null;
  if (!Number.isSafeInteger(qty) || qty < 1) return null;
  // Legacy rows may have missing or malformed prices. Keep the row, but store a
  // safe numeric price so totals stay numeric until reconciliation refreshes it.
  return { ...item, productId, qty, price: cartPrice(item.price) };
}

export function normalizeCart(value) {
  if (!Array.isArray(value)) return [];
  const merged = new Map();
  for (const raw of value) {
    const item = normalizeCartItem(raw);
    if (!item) continue;
    const existing = merged.get(item.productId);
    if (existing) existing.qty += item.qty;
    else merged.set(item.productId, item);
  }
  return [...merged.values()];
}

export function cartCount(cart) {
  const items = Array.isArray(cart) ? cart : [];
  return items.reduce((sum, item) => sum + cartQuantity(item?.qty), 0);
}

// Cart totals ignore invalid money and quantity values so a corrupted saved row
// cannot reduce a total below zero or turn it into NaN.
export function cartPrice(value) {
  const price = Number(value);
  return Number.isFinite(price) && price > 0 ? price : 0;
}

export function cartQuantity(value) {
  const qty = Number(value);
  return Number.isSafeInteger(qty) && qty > 0 ? qty : 0;
}

export function cartLineTotal(item) {
  return cartPrice(item?.price) * cartQuantity(item?.qty);
}

export function cartTotals(cart) {
  const items = Array.isArray(cart) ? cart : [];
  let itemCount = 0;
  let subtotal = 0;
  for (const item of items) {
    itemCount += cartQuantity(item?.qty);
    subtotal += cartLineTotal(item);
  }
  return { itemCount, subtotal, total: subtotal };
}

// Collapse every row for one product id into a single line. The first row keeps
// its position and metadata, then receives the explicit quantity and patch.
export function mergeCartProductLines(cart, productId, qty, patch = {}) {
  const items = Array.isArray(cart) ? cart : [];
  const id = Number(productId);
  const nextQty = cartQuantity(qty);
  if (!Number.isSafeInteger(id) || id < 1 || nextQty < 1) return items;
  let merged = false;
  const next = [];
  for (const item of items) {
    if (Number(item?.productId ?? item?.id) !== id) {
      next.push(item);
      continue;
    }
    if (!merged) {
      merged = true;
      next.push({ ...item, ...patch, productId: id, qty: nextQty });
    }
  }
  return merged ? next : items;
}

// Each account gets its own cart key. Guests keep a separate cart so switching
// accounts on a shared device never shows another user's items.
export function cartStorageKey(userId) {
  const id = Number(userId);
  return Number.isSafeInteger(id) && id > 0 ? `cart:user:${id}` : GUEST_CART_KEY;
}

// Accessing window.localStorage can throw (for example with blocked storage).
export function safeLocalStorage() {
  try { return globalThis.localStorage || null; } catch { return null; }
}

export function readCartFrom(storage, key = GUEST_CART_KEY) {
  if (!storage) return [];
  try {
    let raw = storage.getItem(key);
    if (raw === null && key === GUEST_CART_KEY) raw = storage.getItem(LEGACY_CART_KEY);
    return normalizeCart(JSON.parse(raw || "[]"));
  } catch {
    return [];
  }
}

export function writeCartTo(storage, key, cart) {
  if (!storage) return false;
  try {
    storage.setItem(key, JSON.stringify(cart));
    return true;
  } catch {
    return false;
  }
}

// Compare a saved cart with fresh server offers. Returns the reconciled cart and
// a summary so the UI can explain what changed. It never reserves stock.
export function reconcileCart(cart, fetchedById) {
  const removed = [];
  const changed = [];
  const unchanged = [];
  const next = [];
  for (const item of normalizeCart(cart)) {
    const fresh = fetchedById[item.productId];
    if (!fresh || fresh.unavailable === true || fresh.approved === false || fresh.available === false || !(Number(fresh.quantity) > 0)) {
      removed.push({ productId: item.productId, name: item.name });
      continue;
    }
    const nextPrice = Number(fresh.price);
    const priceChanged = Number.isFinite(nextPrice) && Number.isFinite(Number(item.price)) && Number(item.price) !== nextPrice;
    const nextQty = Math.min(Number(item.qty) || 1, Number(fresh.quantity));
    const merged = {
      ...item,
      ...fresh,
      id: fresh.id,
      productId: fresh.id,
      qty: nextQty,
      price: Number.isFinite(nextPrice) ? nextPrice : item.price,
    };
    if (priceChanged || nextQty !== Number(item.qty)) changed.push({ productId: item.productId, name: item.name, priceChanged });
    else unchanged.push(item.productId);
    next.push(merged);
  }
  return { cart: next, removed, changed, unchanged };
}

// Cache classification shared with the service worker (which keeps a mirror
// because it cannot import ES modules from this bundle).
//
// Public API surface (exact segments only):
//   /api/products
//   /api/products/categories
//   /api/products/<numeric id>
//   /api/products/<numeric id>/reviews
//   /api/marketplace/...
// Everything else under /api/products, including /api/products/mine and
// /api/products/mine/<id>, is private and must never enter a public cache.
export function isPublicApiPath(pathname) {
  if (typeof pathname !== "string" || !pathname.startsWith("/api/")) return false;
  if (pathname === "/api/products" || pathname === "/api/products/") return true;
  if (pathname === "/api/products/categories") return true;
  if (pathname.startsWith("/api/marketplace/")) return true;
  const match = /^\/api\/products\/(\d+)(?:\/reviews)?\/?$/.exec(pathname);
  return Boolean(match);
}

export function isStaticAssetPath(pathname) {
  if (typeof pathname !== "string") return false;
  // API responses are never static assets. This keeps no-store product images
  // out of the asset cache.
  if (pathname.startsWith("/api/")) return false;
  if (/^\/(assets|icons|images)\//.test(pathname)) return true;
  return /\.(?:css|js|mjs|png|jpg|jpeg|webp|svg|ico|woff2?|ttf)$/.test(pathname);
}

export function isCacheableResponse(response, cacheControl = null) {
  if (!response || response.ok === false) return false;
  const header = response.headers?.get ? response.headers.get("cache-control") : cacheControl;
  const value = String(header || "");
  return !/no-store/i.test(value) && !/\bprivate\b/i.test(value);
}

export function isStaleCacheResponse(response) {
  return response?.headers?.get?.(STALE_CACHE_HEADER) === STALE_CACHE_VALUE;
}

export function offlineNoticeState({ online, stale, unverified = false }) {
  // A restored offline identity is read-only until the server confirms it.
  if (unverified) {
    return {
      visible: true,
      message: "Signed in with saved information. Changes need a connection. Prices and stock may be out of date.",
    };
  }
  if (!online) {
    return {
      visible: true,
      message: "You are offline. Showing saved information. Prices and stock may be out of date.",
    };
  }
  if (stale) {
    return {
      visible: true,
      message: "The server could not be reached. Showing saved information. Prices and stock may be out of date.",
    };
  }
  return { visible: false, message: "" };
}

// Backwards-compatible helper used by earlier tests.
export function isCacheablePublicApi(pathname) {
  return isPublicApiPath(pathname);
}
