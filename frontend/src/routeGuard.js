// Routing decisions for protected pages.
//
// A restored offline identity keeps the user on the storefront instead of
// sending them to the login page. It never unlocks admin or role-gated pages:
// those pages need a session the server confirmed.
import { roleHome } from "./returnTo.js";

function safeReturnTo(value) {
  if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//") || value.includes("\\")) return "";
  return value;
}

export function protectedRouteDecision({
  user,
  loading = false,
  unverified = false,
  adminOnly = false,
  allowedRoles,
  returnTo = "",
} = {}) {
  if (loading) return { action: "loading" };
  if (!user) {
    const destination = safeReturnTo(returnTo);
    return { action: "redirect", to: destination ? `/login?returnTo=${encodeURIComponent(destination)}` : "/login" };
  }
  if (unverified && (adminOnly || allowedRoles)) return { action: "redirect", to: "/marketplace" };
  if (adminOnly && user.role !== "admin") return { action: "redirect", to: roleHome(user.role) };
  if (allowedRoles && !allowedRoles.includes(user.role)) return { action: "redirect", to: roleHome(user.role) };
  return { action: "render" };
}
