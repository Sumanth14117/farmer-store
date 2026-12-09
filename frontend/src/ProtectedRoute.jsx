import { Navigate } from "react-router-dom";
import { protectedRouteDecision } from "./routeGuard.js";
import { useAuth } from "./useAuth";
export default function ProtectedRoute({
  children,
  adminOnly = false,
  allowedRoles
}) {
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
    allowedRoles
  });
  if (decision.action === "loading") return <main className="page-state" role="status">Checking your session…</main>;
  if (decision.action === "redirect") return <Navigate to={decision.to} replace />;
  return children;
}
