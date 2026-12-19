import { Navigate, useLocation } from "react-router-dom";
import { protectedRouteDecision } from "./routeGuard.js";
import { useAuth } from "./useAuth.js";
export default function ProtectedRoute({
  children,
  adminOnly = false,
  allowedRoles
}) {
  const location = useLocation();
  const {
    user,
    loading,
    unverified
  } = useAuth();
  const decision = protectedRouteDecision({
    user,
    loading,
    unverified,
    adminOnly,
    allowedRoles,
    returnTo: `${location.pathname}${location.search || ""}`
  });
  if (decision.action === "loading") return <main className="page-state" role="status">Checking your session…</main>;
  if (decision.action === "redirect") return <Navigate to={decision.to} replace />;
  return children;
}
