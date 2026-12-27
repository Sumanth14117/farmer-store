import { resolveApiBase } from "./apiConfig.js";
import { clearAuthSignal, writeAuthSignal } from "./authSignal.js";

// Production never falls back to a development URL: a missing VITE_API_BASE_URL means
// same-origin "/api", and an invalid value throws while the bundle is evaluated.
const configuredBase = resolveApiBase(import.meta.env?.VITE_API_BASE_URL, Boolean(import.meta.env?.PROD), import.meta.env?.VITE_E2E_ALLOW_ABSOLUTE_API_BASE === "true");
export const API_BASE = configuredBase;
export class ApiError extends Error {
  constructor(message, status, data) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.data = data;
  }
}
// An asynchronous operation finished after the session changed (sign-out,
// expiry or a new sign-in). Its result is dropped: it belongs to a session
// that no longer exists.
export class StaleSessionError extends Error {
  constructor() {
    super("The session changed while the request was in flight.");
    this.name = "StaleSessionError";
  }
}
// A network failure, timeout or server error is not an authentication decision.
// Only an explicit 401 clears the session. A 403 is an authorization or policy
// decision (CSRF, origin, role, verification, ownership) and keeps the session.
export function isAuthRejection(error) {
  return error instanceof ApiError && error.status === 401;
}
// A 401 or 403 while refreshing means the stored session cannot be used. The
// caller drops the local token, but a 403 must not tell other tabs to expire.
export function isRefreshRejection(error) {
  return error instanceof ApiError && (error.status === 401 || error.status === 403);
}
// A 403 means the server accepted the session but refused this request
// (role, CSRF, origin, verification or ownership). The session stays valid.
export function isForbiddenError(error) {
  return error instanceof ApiError && error.status === 403;
}
export function isUnavailableError(error) {
  if (error instanceof StaleSessionError) return false;
  if (!(error instanceof ApiError)) return true;
  return error.status === 408 || error.status >= 500 && error.status <= 599;
}
export const OFFLINE_SESSION_ERROR = "You are offline. This action needs a connection and a confirmed sign-in.";
// "anonymous" | "verified" | "unverified". A restored offline identity is
// "unverified" and must never authorize a protected API request.
let sessionTrust = "anonymous";
export const getSessionTrust = () => sessionTrust;
export const setSessionTrust = state => {
  sessionTrust = state === "verified" || state === "unverified" ? state : "anonymous";
};
let accessToken = null;
let csrfToken = null;
let refreshPromise = null;
// Bumped on every explicit clear and every explicit sign-in. An operation that
// started under an older generation must not write any authentication state.
let sessionGeneration = 0;
export const getSessionGeneration = () => sessionGeneration;
const authChannel = typeof window !== "undefined" && typeof BroadcastChannel !== "undefined" ? new BroadcastChannel("farmer-store-auth") : null;
authChannel?.addEventListener("message", event => {
  if (event.data?.type === "logout") {
    accessToken = null;
    csrfToken = null;
    sessionTrust = "anonymous";
    refreshPromise = null;
    sessionGeneration += 1;
    window.dispatchEvent(new Event("auth:expired"));
  } else if (event.data?.type === "login") window.dispatchEvent(new Event("auth:renewed"));
});
export const setAccessToken = (v, {
  broadcast = true
} = {}) => {
  accessToken = v || null;
  if (accessToken) sessionTrust = "verified";
  if (broadcast && v) {
    // A real sign-in supersedes every operation that started before it.
    sessionGeneration += 1;
    authChannel?.postMessage({
      type: "login"
    });
    // A new sign-in replaces the earlier sign-out marker for this browser.
    clearAuthSignal();
  }
};
export const clearAccessToken = ({
  broadcast = true,
  advanceGeneration = true
} = {}) => {
  accessToken = null;
  csrfToken = null;
  sessionTrust = "anonymous";
  // The generation moves forward and any refresh in flight belongs to the
  // session that just ended. A later refresh starts a new request.
  if (advanceGeneration) sessionGeneration += 1;
  refreshPromise = null;
  if (broadcast) {
    authChannel?.postMessage({
      type: "logout"
    });
    // Storage fallback for browsers without BroadcastChannel.
    writeAuthSignal();
  }
};
// A session-auth request must not hang the restore gate. A timeout counts as
// "server unavailable", never as a sign-out.
const AUTH_TIMEOUT_MS = 10000;
async function raw(path, options = {}) {
  const { responseType, timeoutMs = 0, ...fetchOptions } = options;
  const headers = new Headers(fetchOptions.headers || {});
  if (fetchOptions.body && !(fetchOptions.body instanceof FormData)) headers.set("Content-Type", "application/json");
  if (accessToken) headers.set("Authorization", `Bearer ${accessToken}`);
  if (csrfToken && ["POST", "PATCH", "DELETE", "PUT"].includes((fetchOptions.method || "GET").toUpperCase())) headers.set("X-CSRF-Token", csrfToken);
  const controller = timeoutMs > 0 && !fetchOptions.signal ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const response = await fetch(`${API_BASE}${path}`, {
      ...fetchOptions,
      headers,
      credentials: "include",
      ...(controller ? { signal: controller.signal } : {})
    });
    let data = {};
    if (responseType === "blob" && response.ok) data = await response.blob();
    else try { data = await response.json(); } catch { data = {}; }
    if (!response.ok) throw new ApiError(data.error || `Request failed (${response.status})`, response.status, data);
    return data;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
async function refresh({ timeoutMs = AUTH_TIMEOUT_MS } = {}) {
  if (refreshPromise) return refreshPromise;
  const generation = sessionGeneration;
  const rotate = async () => {
    const csrf = await raw("/auth/csrf", {
      method: "GET",
      timeoutMs
    });
    if (generation !== sessionGeneration) throw new StaleSessionError();
    csrfToken = csrf.csrfToken || null;
    // The backend only issues a CSRF token for a refresh session. Without one,
    // this browser is anonymous and POST /auth/refresh would be a guaranteed 403.
    if (!csrfToken) {
      accessToken = null;
      sessionTrust = "anonymous";
      return null;
    }
    const data = await raw("/auth/refresh", {
      method: "POST",
      body: "{}",
      timeoutMs
    });
    if (generation !== sessionGeneration) throw new StaleSessionError();
    csrfToken = data.csrfToken || csrfToken;
    accessToken = data.accessToken;
    return data;
  };
  // One refresh at a time per tab. The lock serializes tabs that share cookies.
  const started = (async () => globalThis.navigator?.locks?.request ? globalThis.navigator.locks.request("farmer-store-session-refresh", rotate) : rotate())().then(data => {
    if (generation !== sessionGeneration) throw new StaleSessionError();
    if (!data) {
      accessToken = null;
      sessionTrust = "anonymous";
      return null;
    }
    sessionTrust = "verified";
    return data;
  }).catch(e => {
    // A stale result is not a rejection: the session already changed.
    if (e instanceof StaleSessionError) throw e;
    // A newer sign-in or explicit clear owns the session now. An old refresh
    // failure must not clear its token, React user or other tabs.
    if (generation !== sessionGeneration) throw new StaleSessionError();
    // Keep the in-memory token when the server is unreachable. It is still
    // valid until the server says otherwise.
    if (isAuthRejection(e)) clearAccessToken();
    // The session cannot be refreshed (for example a missing CSRF proof).
    // Drop this tab's token only: the session is not confirmed expired, so
    // other tabs must not be signed out.
    else if (isRefreshRejection(e)) {
      clearAccessToken({
        broadcast: false,
        // A 403 is not a confirmed expiry. Keep the restore generation stable so
        // session restoration still clears the rejected cached identity.
        advanceGeneration: false
      });
      // The access token is already gone. Notify this tab's React tree without
      // broadcasting a cross-tab logout or bumping the session generation, so a
      // newer sign-in is not affected and recovery can still clear cached state.
      if (typeof window !== "undefined" && generation === sessionGeneration) {
        window.dispatchEvent(new Event("auth:refresh-rejected"));
      }
    }
    throw e;
  });
  // Only this refresh may clear the slot. A newer refresh that started after
  // an explicit clear must not be dropped by this one.
  const tracked = started.finally(() => {
    if (refreshPromise === tracked) refreshPromise = null;
  });
  refreshPromise = tracked;
  return refreshPromise;
}
// Returns the session on success, null when the server rejected the session,
// and { unavailable: true } when the server could not be reached.
export async function initializeSession(options = {}) {
  try {
    return await refresh(options);
  } catch (error) {
    // The session changed under the request. The caller decides what to keep.
    if (error instanceof StaleSessionError) return null;
    if (isUnavailableError(error)) return { unavailable: true };
    return null;
  }
}
export async function apiRequest(path, options = {}) {
  const {
    auth = true,
    retry = true,
    responseType,
    ...requestOptions
  } = options;
  // An identity restored from the offline summary is never allowed to call a
  // protected endpoint. The backend would reject it anyway; fail fast instead.
  if (auth && sessionTrust === "unverified") {
    throw new ApiError(OFFLINE_SESSION_ERROR, 0, { offline: true, unverified: true });
  }
  const generation = sessionGeneration;
  try {
    return await raw(path, { ...requestOptions, responseType });
  } catch (e) {
    // A response for an earlier session must not refresh or clear the current one.
    if (auth && generation !== sessionGeneration) throw new StaleSessionError();
    if (e.status === 401 && auth && retry && !["/auth/login", "/auth/signup", "/auth/refresh", "/auth/logout", "/auth/csrf"].some(endpoint => path.startsWith(endpoint)) && typeof window !== "undefined") {
      try {
        const refreshed = await refresh();
        if (!refreshed) throw e;
        return await apiRequest(path, {
          ...options,
          retry: false
        });
      } catch (retryError) {
        // The session changed while the retry ran. The old 401 must not clear
        // the session that exists now.
        if (retryError instanceof StaleSessionError) throw retryError;
        // The original 401/403 below still decides whether the session ends.
      }
    }
    if (isAuthRejection(e) && auth && typeof window !== "undefined") {
      // A newer sign-in owns the session now: keep its token and its UI.
      if (generation !== sessionGeneration && accessToken) throw e;
      clearAccessToken();
      window.dispatchEvent(new Event("auth:expired"));
    }
    throw e;
  }
}
const json = x => JSON.stringify(x);
export const loginUser = b => apiRequest("/auth/login", {
  method: "POST",
  auth: false,
  body: json(b)
});
export const signupUser = b => apiRequest("/auth/signup", {
  method: "POST",
  auth: false,
  body: json(b)
});
export const verifyRegistrationOtp = b => apiRequest("/auth/register/otp/verify", {
  method: "POST",
  auth: false,
  body: json(b)
});
export const resendRegistrationOtp = b => apiRequest("/auth/register/otp/resend", {
  method: "POST",
  auth: false,
  body: json(b)
});
export const getCurrentUser = () => apiRequest("/auth/me", { timeoutMs: AUTH_TIMEOUT_MS });
export async function logoutUser() {
  const generation = sessionGeneration;
  // A sign-in that lands while this logout is in flight owns the session now.
  const newerSignIn = () => generation !== sessionGeneration && Boolean(accessToken);
  try {
    const c = await apiRequest("/auth/csrf", {
      auth: false
    });
    // Do not write a stale CSRF token or revoke the new session.
    if (newerSignIn()) return;
    csrfToken = c.csrfToken;
    return await apiRequest("/auth/logout", {
      method: "POST",
      auth: false,
      body: "{}"
    });
  } finally {
    // The old logout must not clear the new session or write a logout marker.
    if (!newerSignIn()) clearAccessToken();
  }
}
// A status check must not hang forever: a server that never answers leaves the
// sign-in page stuck on "checking". A timeout is reported as a server problem.
export const getGoogleStatus = () => apiRequest("/auth/google/status", {
  auth: false,
  timeoutMs: 8000
});
export const startGoogleLogin = async () => {
  // With the same-origin /api proxy, start through a POST fetch so the state
  // cookie is stored on the frontend origin and the service worker does not
  // intercept the redirect. Local development keeps the top-level backend GET.
  if (API_BASE.startsWith("/")) {
    const result = await apiRequest("/auth/google/start", {
      method: "POST",
      body: json({ oauth_proxy: true }),
      auth: false
    });
    if (!result?.url) throw new ApiError("Google sign-in is unavailable", 0, {});
    window.location.assign(result.url);
    return;
  }
  window.location.assign(`${API_BASE}/auth/google/start`);
};
export const startGoogleLink = async (currentPassword) => {
  await ensureSecurityCsrf();
  const d = await apiRequest("/auth/google/link/start", {
    method: "POST",
    body: json({ currentPassword, oauth_proxy: true })
  });
  window.location.assign(d.url);
};
export const startGoogleReauth = async (operation = "set_password") => {
  await ensureSecurityCsrf();
  const d = await apiRequest("/auth/google/reauth/start", { method: "POST", body: json({ operation, oauth_proxy: true }) });
  window.location.assign(d.url);
};
export const unlinkGoogle = async () => {
  await ensureSecurityCsrf();
  return apiRequest("/auth/google/link", { method: "DELETE" });
};
export const getProfile = () => apiRequest("/profile");
export const updateProfile = b => apiRequest("/profile", {
  method: "PATCH",
  body: json(b)
});
export const updatePassword = async b => {
  const result = await apiRequest("/auth/password", { method: "POST", body: json(b) });
  if (result.accessToken) setAccessToken(result.accessToken);
  return result;
};
export const getAdminUsers = (limit = 25, offset = 0) => apiRequest(`/admin/users?limit=${limit}&offset=${offset}`);
const adminAnalyticsQuery = params => { const query = new URLSearchParams(Object.entries(params || {}).filter(([, value]) => value !== undefined && value !== "")); return query.size ? `?${query}` : ""; };
export const getAdminAnalytics = params => apiRequest(`/admin/analytics/summary${adminAnalyticsQuery(params)}`);
export const getAdminAudit = params => apiRequest(`/admin/analytics/audit${adminAnalyticsQuery(params)}`);
export const getAdminReport = (kind, params) => apiRequest(`/admin/analytics/reports/${encodeURIComponent(kind)}.csv${adminAnalyticsQuery(params)}`, { responseType: "blob" });
export const updateAdminRole = (id, role) => apiRequest(`/admin/users/${id}/role`, {
  method: "PATCH",
  body: json({
    role
  })
});
export const updateAdminStatus = (id, status) => apiRequest(`/admin/users/${id}/status`, {
  method: "PATCH",
  body: json({
    status
  })
});
export const getProducts = (params = {}, options = {}) => { const query = new URLSearchParams(Object.entries(params).filter(([, value]) => value !== undefined && value !== "")); return apiRequest(`/products${query.size ? `?${query}` : ""}`, { auth: false, ...options }); };
export const getProduct = id => apiRequest(`/products/${encodeURIComponent(id)}`, { auth: false });
export const getRelatedProducts = (id, limit = 4) => apiRequest(`/products/${encodeURIComponent(id)}/related?limit=${encodeURIComponent(limit)}`, { auth: false });
export const getProductCategories = () => apiRequest("/products/categories", { auth: false });
export const getCatalogue = (params = {}, options = {}) => { const query = new URLSearchParams(Object.entries(params).filter(([, value]) => value !== undefined && value !== "")); return apiRequest(`/catalogue${query.size ? `?${query}` : ""}`, { auth: false, ...options }); };
export const getShoppingHome = (params = {}, options = {}) => { const query = new URLSearchParams(Object.entries(params).filter(([, value]) => value !== undefined && value !== "")); return apiRequest(`/catalogue/shopping-home${query.size ? `?${query}` : ""}`, { auth: false, ...options }); };
export const getCatalogueCategories = () => apiRequest("/catalogue/categories", { auth: false });
export const getCatalogueProduct = slug => apiRequest(`/catalogue/${encodeURIComponent(slug)}`, { auth: false });
export const getCatalogueOffers = (slug, params = {}, options = {}) => { const query = new URLSearchParams(Object.entries(params).filter(([, value]) => value !== undefined && value !== "")); return apiRequest(`/catalogue/${encodeURIComponent(slug)}/offers${query.size ? `?${query}` : ""}`, { auth: false, ...options }); };
export const getCatalogueAnchors = () => apiRequest("/catalogue/anchors", { auth: false });
export const getUnmatchedOffers = (params = {}, options = {}) => { const query = new URLSearchParams(Object.entries(params).filter(([, value]) => value !== undefined && value !== "")); return apiRequest(`/catalogue/shopping-home/unmatched${query.size ? `?${query}` : ""}`, { auth: false, ...options }); };
export const getSearchSuggestions = (q, options = {}) => apiRequest(`/marketplace/suggestions?q=${encodeURIComponent(q)}`, { auth: false, ...options });
export const getFeaturedProducts = () => apiRequest("/marketplace/featured", { auth: false });
export const getTrendingProducts = () => apiRequest("/marketplace/trending", { auth: false });
export const getWishlist = () => apiRequest("/customer-experience/wishlist");
export const addWishlistProduct = id => apiRequest(`/customer-experience/wishlist/${encodeURIComponent(id)}`, { method: "POST", body: "{}" });
export const removeWishlistProduct = id => apiRequest(`/customer-experience/wishlist/${encodeURIComponent(id)}`, { method: "DELETE" });
export const getRecentlyViewed = () => apiRequest("/customer-experience/recently-viewed");
export const getRecentlyViewedToken = id => apiRequest(`/customer-experience/recently-viewed/${encodeURIComponent(id)}/view-token`, { method: "POST", body: "{}" });
export const recordRecentlyViewed = (id, viewToken) => apiRequest(`/customer-experience/recently-viewed/${encodeURIComponent(id)}`, { method: "POST", body: json({ view_token: viewToken }) });
export const removeRecentlyViewed = id => apiRequest(`/customer-experience/recently-viewed/${encodeURIComponent(id)}`, { method: "DELETE" });
export const clearRecentlyViewed = () => apiRequest("/customer-experience/recently-viewed", { method: "DELETE" });
export const getProductImageBlob = storageKey => apiRequest(`/product-images/${encodeURIComponent(storageKey)}`, { responseType: "blob" });
export const getMyProducts = (params = {}) => { const query = new URLSearchParams(Object.entries(params).filter(([, value]) => value !== undefined && value !== "")); return apiRequest(`/products/mine${query.size ? `?${query}` : ""}`); };
export const getMyProduct = id => apiRequest(`/products/mine/${encodeURIComponent(id)}`);
export const createProduct = body => apiRequest("/products/farmer", { method: "POST", body: json(body) });
export const updateProduct = (id, body) => apiRequest(`/products/mine/${encodeURIComponent(id)}`, { method: "PATCH", body: json(body) });
export const deleteProduct = id => apiRequest(`/products/mine/${encodeURIComponent(id)}`, { method: "DELETE" });
export const resubmitProduct = id => apiRequest(`/products/mine/${encodeURIComponent(id)}/resubmit`, { method: "POST", body: "{}" });
export const uploadProductImage = (id, file) => { const data = new FormData(); data.append("image", file); data.append("rights_confirmed", "true"); return apiRequest(`/products/mine/${encodeURIComponent(id)}/images`, { method: "POST", body: data }); };
export const removeProductImage = (id, imageId, sourceType = "upload") => apiRequest(sourceType === "provider" ? `/products/mine/${encodeURIComponent(id)}/external-images/${encodeURIComponent(imageId)}` : `/products/mine/${encodeURIComponent(id)}/images/${encodeURIComponent(imageId)}`, { method: "DELETE" });
export const setPrimaryProductImage = (id, imageId, sourceType = "upload") => apiRequest(sourceType === "provider" ? `/products/mine/${encodeURIComponent(id)}/external-images/${encodeURIComponent(imageId)}/primary` : `/products/mine/${encodeURIComponent(id)}/images/${encodeURIComponent(imageId)}/primary`, { method: "PATCH", body: "{}" });
export const reorderProductImages = (id, images) => apiRequest(`/products/mine/${encodeURIComponent(id)}/images/order`, { method: "PATCH", body: json({ images }) });
export const getAdminProducts = (params = {}) => { const query = new URLSearchParams(Object.entries(params).filter(([, value]) => value !== undefined && value !== "")); return apiRequest(`/admin/products${query.size ? `?${query}` : ""}`); };
export const getAdminProduct = id => apiRequest(`/admin/products/${encodeURIComponent(id)}`);
export const getAdminProductHistory = id => apiRequest(`/admin/products/${encodeURIComponent(id)}/history`);
export const getAdminFeaturedProducts = () => apiRequest("/admin/products/featured");
export const featureAdminProduct = id => apiRequest(`/admin/products/${encodeURIComponent(id)}/featured`, { method: "POST", body: "{}" });
export const unfeatureAdminProduct = id => apiRequest(`/admin/products/${encodeURIComponent(id)}/featured`, { method: "DELETE" });
export const moderateProduct = (id, action, reason, contentVersion) => apiRequest(`/admin/products/${encodeURIComponent(id)}/${action}`, { method: "POST", body: json({ ...(reason ? { reason } : {}), content_version: contentVersion }) });
export const setAdminProductAvailability = (id, available) => apiRequest(`/admin/products/${encodeURIComponent(id)}/availability`, { method: "PATCH", body: json({ available }) });
export const setLegacyProductInventory = (id, quantity) => apiRequest(`/admin/products/${encodeURIComponent(id)}/legacy-inventory`, { method: "PATCH", body: json({ quantity }) });
export const getAdminCategories = () => apiRequest("/admin/products/categories");
export const createAdminCategory = body => apiRequest("/admin/products/categories", { method: "POST", body: json(body) });
export const updateAdminCategory = (id, body) => apiRequest(`/admin/products/categories/${encodeURIComponent(id)}`, { method: "PATCH", body: json(body) });
export const deleteAdminCategory = id => apiRequest(`/admin/products/categories/${encodeURIComponent(id)}`, { method: "DELETE" });
export const searchPexelsImages = query => apiRequest(`/admin/image-sources/pexels/search?q=${encodeURIComponent(query)}`);
export const selectPexelsProductImage = (productId, assetId) => apiRequest(`/admin/image-sources/products/${encodeURIComponent(productId)}/select`, { method: "POST", body: json({ asset_id: String(assetId) }) });
export const selectPexelsCategoryImage = (categoryId, assetId) => apiRequest(`/admin/image-sources/categories/${encodeURIComponent(categoryId)}/select`, { method: "POST", body: json({ asset_id: String(assetId) }) });
export const removeAdminCategoryImage = id => apiRequest(`/admin/image-sources/categories/${encodeURIComponent(id)}/image`, { method: "DELETE" });
export const getAdminImageSources = (params = {}) => { const query = new URLSearchParams(Object.entries(params).filter(([, value]) => value !== undefined && value !== "")); return apiRequest(`/admin/image-sources/images${query.size ? `?${query}` : ""}`); };
export const reviewAdminImageRights = (imageId, body) => apiRequest(`/admin/image-sources/uploads/${encodeURIComponent(imageId)}/rights`, { method: "PATCH", body: json(body) });
export const reviewUploadedImageRights = (imageId, body) => apiRequest(`/admin/image-sources/uploads/${encodeURIComponent(imageId)}/rights`, { method: "PATCH", body: json(body) });
export const getOrders = (params = {}) => { const query = new URLSearchParams(Object.entries(params || {}).filter(([, value]) => value !== undefined && value !== null && value !== "")); return apiRequest(`/orders${query.size ? `?${query}` : ""}`); };
export const cancelUnpaidOrder = id => apiRequest(`/orders/${encodeURIComponent(id)}/cancel`, { method: "POST", body: "{}" });
export const getOrder = id => apiRequest(`/orders/${encodeURIComponent(id)}`);
export const getOrderTracking = id => apiRequest(`/order-tracking/orders/${encodeURIComponent(id)}`);
export const requestOrderCancellation = (orderId, body) => apiRequest(`/order-tracking/orders/${encodeURIComponent(orderId)}/cancellation-requests`, { method: "POST", body: json(body) });
export const confirmPickupCollection = (orderId, fulfillmentId) => apiRequest(`/order-tracking/orders/${encodeURIComponent(orderId)}/pickup-confirm`, { method: "POST", body: json({ fulfillmentId }) });
export const requestOrderRefund = (orderId, body, idempotencyKey) => apiRequest(`/order-tracking/orders/${encodeURIComponent(orderId)}/refund-requests`, {
  method: "POST",
  headers: { "Idempotency-Key": idempotencyKey },
  body: json(body)
});
export const getFarmerOrders = (params = {}) => { const query = new URLSearchParams(Object.entries(params).filter(([, value]) => value !== undefined && value !== "")); return apiRequest(`/farmer/orders${query.size ? `?${query}` : ""}`); };
export const acceptFarmerFulfillment = id => apiRequest(`/farmer/orders/${encodeURIComponent(id)}/accept`, { method: "POST", body: "{}" });
export const rejectFarmerFulfillment = (id, reason) => apiRequest(`/farmer/orders/${encodeURIComponent(id)}/reject`, { method: "POST", body: json(reason ? { reason } : {}) });
export const updateFarmerFulfillment = (id, status) => apiRequest(`/farmer/orders/${encodeURIComponent(id)}/status`, { method: "POST", body: json({ status }) });
export const getFarmerDeliverySettings = () => apiRequest("/farmer/delivery-settings");
export const saveFarmerDeliverySettings = body => apiRequest("/farmer/delivery-settings", { method: "PATCH", body: json(body) });
export const updateFarmerDeliveryEta = (id, body) => apiRequest(`/farmer/orders/${encodeURIComponent(id)}/delivery-eta`, { method: "PATCH", body: json(body) });
export const reportFarmerDeliveryException = (id, reason) => apiRequest(`/farmer/orders/${encodeURIComponent(id)}/delivery-exceptions`, { method: "POST", body: json({ reason }) });
export const reviewFarmerCancellation = (id, decision, reason) => apiRequest(`/farmer/orders/cancellation-requests/${encodeURIComponent(id)}/decision`, { method: "POST", body: json({ decision, ...(reason ? { reason } : {}) }) });
export const getAdminOrderCancellations = (status = "pending") => apiRequest(`/admin/order-requests/cancellations?status=${encodeURIComponent(status)}`);
export const reviewAdminCancellation = (id, decision, reason) => apiRequest(`/admin/order-requests/cancellations/${encodeURIComponent(id)}/decision`, { method: "POST", body: json({ decision, ...(reason ? { reason } : {}) }) });
export const getAdminPlatformFulfillments = (status = "all") => apiRequest(`/admin/order-requests/fulfillments?status=${encodeURIComponent(status)}`);
export const updateAdminPlatformFulfillment = (id, status) => apiRequest(`/admin/order-requests/fulfillments/${encodeURIComponent(id)}/status`, { method: "POST", body: json({ status }) });
export const assignAdminLegacyFulfillment = (id, body) => apiRequest(`/admin/order-requests/fulfillments/${encodeURIComponent(id)}/assignment`, { method: "PATCH", body: json(body) });
export const getAdminReassignableFulfillments = () => apiRequest("/admin/order-requests/fulfillments/reassignable");
export const reassignAdminFulfillmentResponsibility = (id, body) => apiRequest(`/admin/order-requests/fulfillments/${encodeURIComponent(id)}/responsibility`, { method: "PATCH", body: json(body) });
export const getAdminRefundRequests = (status = "requested") => apiRequest(`/admin/order-requests/refunds?status=${encodeURIComponent(status)}`);
export const updateAdminRefundRequest = (id, status, reason) => apiRequest(`/admin/order-requests/refunds/${encodeURIComponent(id)}/status`, { method: "PATCH", body: json({ status, ...(reason ? { reason } : {}) }) });
const deliveryExceptionQuery = (options = {}) => {
  const params = new URLSearchParams();
  for (const key of ["state", "farmerUserId", "orderId", "fulfillmentId", "minAgeHours", "page", "pageSize"]) {
    const value = options[key];
    if (value !== undefined && value !== null && value !== "") params.set(key, String(value));
  }
  const query = params.toString();
  return query ? `?${query}` : "";
};
export const getAdminDeliveryExceptions = (options = {}) => {
  const params = typeof options === "string" ? { state: options } : options;
  return apiRequest(`/admin/order-requests/delivery-exceptions${deliveryExceptionQuery(params)}`);
};
export const getAdminDeliveryExceptionDetail = id => apiRequest(`/admin/order-requests/delivery-exceptions/${encodeURIComponent(id)}`);
export const createAdminDeliveryException = (fulfillmentId, reason) => apiRequest(`/admin/order-requests/fulfillments/${encodeURIComponent(fulfillmentId)}/delivery-exceptions`, { method: "POST", body: json({ reason }) });
export const acknowledgeAdminDeliveryException = (id, note) => apiRequest(`/admin/order-requests/delivery-exceptions/${encodeURIComponent(id)}/acknowledge`, { method: "POST", body: json(note ? { note } : {}) });
export const addAdminDeliveryExceptionNote = (id, note, requestId) => apiRequest(`/admin/order-requests/delivery-exceptions/${encodeURIComponent(id)}/notes`, { method: "POST", body: json(requestId ? { note, requestId } : { note }) });
export const resolveAdminDeliveryException = (id, resolution, options = {}) => apiRequest(`/admin/order-requests/delivery-exceptions/${encodeURIComponent(id)}/resolve`, { method: "PATCH", body: json({ resolution, ...(options.expectedState ? { expectedState: options.expectedState } : {}) }) });
export const reopenAdminDeliveryException = (id, reason) => apiRequest(`/admin/order-requests/delivery-exceptions/${encodeURIComponent(id)}/reopen`, { method: "POST", body: json({ reason }) });
export const updateAdminDeliveryEta = (id, body) => apiRequest(`/admin/order-requests/fulfillments/${encodeURIComponent(id)}/delivery-eta`, { method: "PATCH", body: json(body) });
export const getAdminOversightOrders = (params = {}) => { const query = new URLSearchParams(Object.entries(params).filter(([, value]) => value !== undefined && value !== "")); return apiRequest(`/admin/order-oversight/orders${query.size ? `?${query}` : ""}`); };
export const getAdminOversightOrder = id => apiRequest(`/admin/order-oversight/orders/${encodeURIComponent(id)}`);
export const getAdminNotificationDeliveries = (params = {}) => { const query = new URLSearchParams(Object.entries(params).filter(([, value]) => value !== undefined && value !== "")); return apiRequest(`/admin/order-oversight/notifications${query.size ? `?${query}` : ""}`); };
export const retryAdminNotificationDelivery = id => apiRequest(`/admin/order-oversight/notifications/${encodeURIComponent(id)}/retry`, { method: "POST", body: "{}" });
export const getNotifications = () => apiRequest("/notifications");
export const markNotificationRead = id => apiRequest(`/notifications/${encodeURIComponent(id)}/read`, { method: "PATCH", body: "{}" });
export const markAllNotificationsRead = () => apiRequest("/notifications/read-all", { method: "PATCH", body: "{}" });
export const updateNotificationPreferences = body => apiRequest("/notifications/preferences", { method: "PUT", body: json(body) });
export const placeOrder = (body, idempotencyKey, demoMode = false) => apiRequest(demoMode ? "/orders/demo" : "/orders", {
  method: "POST",
  headers: {
    "Idempotency-Key": idempotencyKey
  },
  body: json(body)
});
export const validateCoupon = body => apiRequest("/orders/coupons/validate", { method: "POST", body: json(body) });
export const getCustomerAddresses = () => apiRequest("/customer/addresses");
export const createCustomerAddress = body => apiRequest("/customer/addresses", { method: "POST", body: json(body) });
export const updateCustomerAddress = (id, body) => apiRequest(`/customer/addresses/${encodeURIComponent(id)}`, { method: "PATCH", body: json(body) });
export const deleteCustomerAddress = id => apiRequest(`/customer/addresses/${encodeURIComponent(id)}`, { method: "DELETE", body: "{}" });
export const getDeliveryOptions = body => apiRequest("/orders/delivery-options", { method: "POST", body: json(body) });
export const getAdminCoupons = (params = {}) => { const query = new URLSearchParams(Object.entries(params).filter(([, value]) => value !== undefined && value !== "")); return apiRequest(`/admin/coupons${query.size ? `?${query}` : ""}`); };
export const getAdminCouponOptions = () => apiRequest("/admin/coupons/options");
export const createAdminCoupon = body => apiRequest("/admin/coupons", { method: "POST", body: json(body) });
export const updateAdminCoupon = (id, body) => apiRequest(`/admin/coupons/${encodeURIComponent(id)}`, { method: "PATCH", body: json(body) });
export const archiveAdminCoupon = id => apiRequest(`/admin/coupons/${encodeURIComponent(id)}/archive`, { method: "POST", body: "{}" });
export const getMyFarmerApplication = () => apiRequest("/farmer-applications/me");
export const createFarmerApplication = body => apiRequest("/farmer-applications", { method: "POST", body: json(body) });
export const updateFarmerApplication = body => apiRequest("/farmer-applications/me", { method: "PATCH", body: json(body) });
export const submitFarmerApplication = () => apiRequest("/farmer-applications/me/submit", { method: "POST", body: "{}" });
export const getAdminFarmerApplications = (params = {}) => {
  const query = new URLSearchParams(Object.entries(params).filter(([, value]) => value !== undefined && value !== ""));
  return apiRequest(`/admin/farmer-applications${query.size ? `?${query}` : ""}`);
};
export const getAdminFarmerApplication = id => apiRequest(`/admin/farmer-applications/${encodeURIComponent(id)}`);
export const reviewFarmerApplication = (id, action, feedback = "") => apiRequest(`/admin/farmer-applications/${encodeURIComponent(id)}/${action}`, { method: "POST", body: json(feedback ? { feedback } : {}) });
export const getAdminStats = () => apiRequest("/admin/stats");
export const getFarmerAnalyticsSummary = (period = "30d") => apiRequest(`/farmer/analytics/summary?period=${encodeURIComponent(period)}`);
export const getFarmerAnalyticsSales = (period = "30d") => apiRequest(`/farmer/analytics/sales?period=${encodeURIComponent(period)}`);
export const getFarmerAnalyticsOrders = (period = "30d") => apiRequest(`/farmer/analytics/orders?period=${encodeURIComponent(period)}`);
export const getFarmerAnalyticsProducts = (period = "30d", sort = "quantity", limit = 25, offset = 0) => apiRequest(`/farmer/analytics/products?period=${encodeURIComponent(period)}&sort=${encodeURIComponent(sort)}&limit=${encodeURIComponent(limit)}&offset=${encodeURIComponent(offset)}`);
export const getFarmerAnalyticsActivity = (period = "30d", limit = 10) => apiRequest(`/farmer/analytics/activity?period=${encodeURIComponent(period)}&limit=${encodeURIComponent(limit)}`);
export const getNearbyFarmers = (params = {}) => { const query = new URLSearchParams(Object.entries(params).filter(([, value]) => value !== undefined && value !== "")); return apiRequest(`/marketplace/farmers${query.size ? `?${query}` : ""}`, { auth: false }); };
export const getFarmerProfile = publicId => apiRequest(`/marketplace/farmers/${encodeURIComponent(publicId)}`, { auth: false });
export const getFarmerProducts = (publicId, params = {}) => { const query = new URLSearchParams(Object.entries(params).filter(([, value]) => value !== undefined && value !== "")); return apiRequest(`/marketplace/farmers/${encodeURIComponent(publicId)}/products${query.size ? `?${query}` : ""}`, { auth: false }); };
export const updateDirectoryVisibility = directoryConsent => apiRequest("/farmer-applications/me/directory-visibility", { method: "PATCH", body: json({ directory_consent: Boolean(directoryConsent) }) });
export const getPriceComparison = (params = {}) => { const query = new URLSearchParams(Object.entries(params).filter(([, value]) => value !== undefined && value !== "")); return apiRequest(`/marketplace/price-comparison${query.size ? `?${query}` : ""}`, { auth: false }); };
export const getProductOffers = (id, params = {}) => { const query = new URLSearchParams(Object.entries(params).filter(([, value]) => value !== undefined && value !== "")); return apiRequest(`/marketplace/products/${encodeURIComponent(id)}/offers${query.size ? `?${query}` : ""}`, { auth: false }); };
export const getReviews = id => apiRequest(`/products/${encodeURIComponent(id)}/reviews`, {
  auth: false
});
export const createReview = (id, body) => apiRequest(`/products/${encodeURIComponent(id)}/reviews`, {
  method: "POST",
  body: json(body)
});

export const getSessions = () => apiRequest("/auth/sessions");
export const revokeSession = (id) => apiRequest(`/auth/sessions/${encodeURIComponent(id)}`, { method: "DELETE" });
export const revokeOtherSessions = () => apiRequest("/auth/sessions/others", { method: "DELETE" });
export const getVerificationStatus = () => apiRequest("/auth/verification-status");
export const resendVerification = () => apiRequest("/auth/resend-verification", { method: "POST", body: "{}" });
export const requestEmailChange = (body) => apiRequest("/auth/email-change", { method: "POST", body: json(body) });
export const getSecurityEvents = () => apiRequest("/auth/security-events");
async function ensureSecurityCsrf() {
  // A fresh password login may not have restored the session yet. Obtain the
  // server's CSRF proof before submitting this sensitive operation.
  const generation = sessionGeneration;
  const data = await raw("/auth/csrf", { method: "GET", timeoutMs: AUTH_TIMEOUT_MS });
  if (generation !== sessionGeneration) throw new StaleSessionError();
  if (!data.csrfToken) throw new ApiError("Your session could not be verified. Sign in again.", 403, {});
  csrfToken = data.csrfToken;
}
export async function mfaSetup(body) {
  await ensureSecurityCsrf();
  return apiRequest("/auth/mfa/setup", { method: "POST", body: json(body) });
}
export const mfaCancelSetup = () => apiRequest("/auth/mfa/cancel-setup", { method: "POST", body: "{}" });
export const mfaVerifyEnable = (body) => apiRequest("/auth/mfa/verify-enable", { method: "POST", body: json(body) });
export const mfaDisable = (body) => apiRequest("/auth/mfa/disable", { method: "POST", body: json(body) });
export const regenerateMfaRecoveryCodes = async (body) => {
  await ensureSecurityCsrf();
  return apiRequest("/auth/mfa/recovery-codes/regenerate", { method: "POST", body: json(body) });
};
export const verifyEmailToken = (body) => apiRequest("/auth/verify-email", { method: "POST", body: json(body), auth: false });
export const forgotPassword = (body) => apiRequest("/auth/forgot-password", { method: "POST", body: json(body), auth: false });
export const resetPassword = (body) => apiRequest("/auth/reset-password", { method: "POST", body: json(body), auth: false });
export const verifyMfaLogin = (body) => apiRequest("/auth/mfa/verify-login", { method: "POST", body: json(body), auth: false });
