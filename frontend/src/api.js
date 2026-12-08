import { resolveApiBase } from "./apiConfig.js";

// Production never falls back to a development URL: a missing VITE_API_BASE_URL means
// same-origin "/api", and an invalid value throws while the bundle is evaluated.
const configuredBase = resolveApiBase(import.meta.env?.VITE_API_BASE_URL, Boolean(import.meta.env?.PROD));
export const API_BASE = configuredBase;
export class ApiError extends Error {
  constructor(message, status, data) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.data = data;
  }
}
let accessToken = null;
let csrfToken = null;
let refreshPromise = null;
const authChannel = typeof window !== "undefined" && typeof BroadcastChannel !== "undefined" ? new BroadcastChannel("farmer-store-auth") : null;
authChannel?.addEventListener("message", event => {
  if (event.data?.type === "logout") {
    accessToken = null;
    csrfToken = null;
    window.dispatchEvent(new Event("auth:expired"));
  } else if (event.data?.type === "login") window.dispatchEvent(new Event("auth:renewed"));
});
export const setAccessToken = (v, {
  broadcast = true
} = {}) => {
  accessToken = v || null;
  if (broadcast && v) authChannel?.postMessage({
    type: "login"
  });
};
export const clearAccessToken = ({
  broadcast = true
} = {}) => {
  accessToken = null;
  csrfToken = null;
  if (broadcast) authChannel?.postMessage({
    type: "logout"
  });
};
async function raw(path, options = {}) {
  const { responseType, ...fetchOptions } = options;
  const headers = new Headers(fetchOptions.headers || {});
  if (fetchOptions.body && !(fetchOptions.body instanceof FormData)) headers.set("Content-Type", "application/json");
  if (accessToken) headers.set("Authorization", `Bearer ${accessToken}`);
  if (csrfToken && ["POST", "PATCH", "DELETE", "PUT"].includes((fetchOptions.method || "GET").toUpperCase())) headers.set("X-CSRF-Token", csrfToken);
  const response = await fetch(`${API_BASE}${path}`, {
    ...fetchOptions,
    headers,
    credentials: "include"
  });
  let data = {};
  if (responseType === "blob" && response.ok) data = await response.blob();
  else try { data = await response.json(); } catch { data = {}; }
  if (!response.ok) throw new ApiError(data.error || `Request failed (${response.status})`, response.status, data);
  return data;
}
async function refresh() {
  if (!refreshPromise) {
    refreshPromise = (async () => {
      const rotate = async () => {
        const csrf = await raw("/auth/csrf", {
          method: "GET"
        });
        csrfToken = csrf.csrfToken;
        const data = await raw("/auth/refresh", {
          method: "POST",
          body: "{}"
        });
        csrfToken = data.csrfToken || csrfToken;
        accessToken = data.accessToken;
        return data;
      };
      return globalThis.navigator?.locks?.request ? globalThis.navigator.locks.request("farmer-store-session-refresh", rotate) : rotate();
    })().catch(e => {
      clearAccessToken();
      throw e;
    }).finally(() => {
      refreshPromise = null;
    });
  }
  return refreshPromise;
}
export async function initializeSession() {
  try {
    return await refresh();
  } catch {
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
  try {
    return await raw(path, { ...requestOptions, responseType });
  } catch (e) {
    if (e.status === 401 && auth && retry && !["/auth/login", "/auth/signup", "/auth/refresh", "/auth/logout", "/auth/csrf"].some(endpoint => path.startsWith(endpoint)) && typeof window !== "undefined") {
      try {
        await refresh();
        return await apiRequest(path, {
          ...options,
          retry: false
        });
      } catch {
        clearAccessToken();
      }
    }
    if (e.status === 401 && auth && typeof window !== "undefined") {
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
export const getCurrentUser = () => apiRequest("/auth/me");
export async function logoutUser() {
  try {
    const c = await apiRequest("/auth/csrf", {
      auth: false
    });
    csrfToken = c.csrfToken;
    return await apiRequest("/auth/logout", {
      method: "POST",
      auth: false,
      body: "{}"
    });
  } finally {
    clearAccessToken();
  }
}
export const getGoogleStatus = () => apiRequest("/auth/google/status", {
  auth: false
});
export const startGoogleLogin = async () => {
  const d = await apiRequest("/auth/google/start", {
    method: "POST",
    auth: false,
    body: "{}"
  });
  window.location.assign(d.url);
};
export const startGoogleLink = async () => {
  const d = await apiRequest("/auth/google/link/start", {
    method: "POST",
    body: "{}"
  });
  window.location.assign(d.url);
};
export const startGoogleReauth = async () => {
  const d = await apiRequest("/auth/google/reauth/start", { method: "POST", body: "{}" });
  window.location.assign(d.url);
};
export const unlinkGoogle = () => apiRequest("/auth/google/link", {
  method: "DELETE"
});
export const getProfile = () => apiRequest("/profile");
export const updateProfile = b => apiRequest("/profile", {
  method: "PATCH",
  body: json(b)
});
export const updatePassword = b => apiRequest("/auth/password", {
  method: "POST",
  body: json(b)
});
export const getAdminUsers = (limit = 25, offset = 0) => apiRequest(`/admin/users?limit=${limit}&offset=${offset}`);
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
export const getProducts = (params = {}) => { const query = new URLSearchParams(Object.entries(params).filter(([, value]) => value !== undefined && value !== "")); return apiRequest(`/products${query.size ? `?${query}` : ""}`, { auth: false }); };
export const getProduct = id => apiRequest(`/products/${encodeURIComponent(id)}`, { auth: false });
export const getProductCategories = () => apiRequest("/products/categories", { auth: false });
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
export const getOrders = () => apiRequest("/orders");
export const getOrder = id => apiRequest(`/orders/${encodeURIComponent(id)}`);
export const getOrderTracking = id => apiRequest(`/order-tracking/orders/${encodeURIComponent(id)}`);
export const requestOrderCancellation = (orderId, body) => apiRequest(`/order-tracking/orders/${encodeURIComponent(orderId)}/cancellation-requests`, { method: "POST", body: json(body) });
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
export const reviewFarmerCancellation = (id, decision, reason) => apiRequest(`/farmer/orders/cancellation-requests/${encodeURIComponent(id)}/decision`, { method: "POST", body: json({ decision, ...(reason ? { reason } : {}) }) });
export const getAdminOrderCancellations = (status = "pending") => apiRequest(`/admin/order-requests/cancellations?status=${encodeURIComponent(status)}`);
export const reviewAdminCancellation = (id, decision, reason) => apiRequest(`/admin/order-requests/cancellations/${encodeURIComponent(id)}/decision`, { method: "POST", body: json({ decision, ...(reason ? { reason } : {}) }) });
export const getAdminPlatformFulfillments = (status = "all") => apiRequest(`/admin/order-requests/fulfillments?status=${encodeURIComponent(status)}`);
export const updateAdminPlatformFulfillment = (id, status) => apiRequest(`/admin/order-requests/fulfillments/${encodeURIComponent(id)}/status`, { method: "POST", body: json({ status }) });
export const assignAdminLegacyFulfillment = (id, body) => apiRequest(`/admin/order-requests/fulfillments/${encodeURIComponent(id)}/assignment`, { method: "PATCH", body: json(body) });
export const getAdminRefundRequests = (status = "requested") => apiRequest(`/admin/order-requests/refunds?status=${encodeURIComponent(status)}`);
export const updateAdminRefundRequest = (id, status, reason) => apiRequest(`/admin/order-requests/refunds/${encodeURIComponent(id)}/status`, { method: "PATCH", body: json({ status, ...(reason ? { reason } : {}) }) });
export const getAdminDeliveryExceptions = (status = "open") => apiRequest(`/admin/order-requests/delivery-exceptions?status=${encodeURIComponent(status)}`);
export const createAdminDeliveryException = (fulfillmentId, reason) => apiRequest(`/admin/order-requests/fulfillments/${encodeURIComponent(fulfillmentId)}/delivery-exceptions`, { method: "POST", body: json({ reason }) });
export const resolveAdminDeliveryException = (id, resolution) => apiRequest(`/admin/order-requests/delivery-exceptions/${encodeURIComponent(id)}/resolve`, { method: "PATCH", body: json({ resolution }) });
export const updateAdminDeliveryEta = (id, body) => apiRequest(`/admin/order-requests/fulfillments/${encodeURIComponent(id)}/delivery-eta`, { method: "PATCH", body: json(body) });
export const getNotifications = () => apiRequest("/notifications");
export const markNotificationRead = id => apiRequest(`/notifications/${encodeURIComponent(id)}/read`, { method: "PATCH", body: "{}" });
export const updateNotificationPreferences = body => apiRequest("/notifications/preferences", { method: "PUT", body: json(body) });
export const placeOrder = (body, idempotencyKey) => apiRequest("/orders", {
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
export const mfaSetup = (body) => apiRequest("/auth/mfa/setup", { method: "POST", body: json(body) });
export const mfaVerifyEnable = (body) => apiRequest("/auth/mfa/verify-enable", { method: "POST", body: json(body) });
export const mfaDisable = (body) => apiRequest("/auth/mfa/disable", { method: "POST", body: json(body) });
export const verifyEmailToken = (body) => apiRequest("/auth/verify-email", { method: "POST", body: json(body), auth: false });
export const forgotPassword = (body) => apiRequest("/auth/forgot-password", { method: "POST", body: json(body), auth: false });
export const resetPassword = (body) => apiRequest("/auth/reset-password", { method: "POST", body: json(body), auth: false });
export const verifyMfaLogin = (body) => apiRequest("/auth/mfa/verify-login", { method: "POST", body: json(body), auth: false });
