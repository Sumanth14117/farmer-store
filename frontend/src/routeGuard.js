// Routing decisions for protected pages.
//
// A restored offline identity keeps the user on the storefront instead of
// sending them to the login page. It never unlocks admin or role-gated pages:
// those pages need a session the server confirmed.
export function protectedRouteDecision({
  user,
  loading = false,
  unverified = false,
  adminOnly = false,
  allowedRoles,
} = {}) {
  if (loading) return { action: "loading" };
  if (!user) return { action: "redirect", to: "/login" };
  if (unverified && (adminOnly || allowedRoles)) return { action: "redirect", to: "/store" };
  if (adminOnly && user.role !== "admin") return { action: "redirect", to: "/store" };
  if (allowedRoles && !allowedRoles.includes(user.role)) return { action: "redirect", to: "/store" };
  return { action: "render" };
}
