// Admin navigation model. Kept pure so link coverage, role visibility and the
// requested destinations can be tested without rendering the whole application.
export const adminNavigationLinks = Object.freeze([
  { label: "Admin dashboard", to: "/dashboard" },
  { label: "Analytics", to: "/admin/analytics" },
  { label: "Products", to: "/admin/products" },
  { label: "Coupons", to: "/admin/coupons" },
  { label: "Order requests", to: "/admin/order-requests" },
  { label: "Order oversight", to: "/admin/orders" },
  { label: "Users", to: "/admin/users" },
  { label: "Farmer applications", to: "/admin/farmer-applications" },
]);

// The destinations the Admin Navigation enhancement must reach quickly.
export const adminNavigationDestinations = Object.freeze([
  "/dashboard",
  "/admin/users",
  "/admin/farmer-applications",
  "/admin/analytics",
]);

// Admin links stay hidden for guests, customers, farmers and while the offline
// identity is unverified. Authentication and route guards are unchanged.
export function isAdminNavigationVisible(user, unverified = false) {
  return !unverified && user?.role === "admin";
}
