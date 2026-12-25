// Shared post-authentication destination handling.
// Only internal paths are accepted so a crafted returnTo can never redirect
// the browser to another origin.

const STORAGE_KEY = "fs:returnTo";
export const DEFAULT_CUSTOMER_HOME = "/marketplace";

export function safeReturnTo(value, fallback = DEFAULT_CUSTOMER_HOME) {
  if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//") || value.includes("\\")) return fallback;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return fallback;
  }
  try {
    if (typeof window !== "undefined" && new URL(value, window.location.origin).origin !== window.location.origin) return fallback;
  } catch {
    return fallback;
  }
  return value;
}

function disallowedPostLoginPath(value) {
  const path = value.split(/[?#]/, 1)[0];
  // Compare the path without trailing slashes so /login/, /login///, and similar
  // variants cannot bypass the auth-route rejection. The original value is still
  // returned unchanged for valid destinations.
  const normalizedPath = path.replace(/\/+$/, "");
  return normalizedPath === "/auth/callback" || normalizedPath === "/auth/google-relay" || normalizedPath === "/login" || normalizedPath === "/signup";
}

// Returns only an explicitly supplied, safe internal destination. An empty
// result means "no explicit intent" so the role-specific home can be used.
export function explicitReturnTo(value) {
  const safe = safeReturnTo(value, "");
  if (!safe || disallowedPostLoginPath(safe)) return "";
  return safe;
}

export function roleHome(role) {
  const normalized = String(role || "").toLowerCase();
  if (normalized === "farmer") return "/farmer";
  if (normalized === "admin") return "/dashboard";
  return DEFAULT_CUSTOMER_HOME;
}

export function resolvePostLoginDestination(user, returnTo) {
  const explicit = explicitReturnTo(returnTo);
  if (explicit) return explicit;
  return roleHome(user?.role);
}

export function rememberReturnTo(value) {
  const destination = explicitReturnTo(value);
  try {
    if (destination) window.sessionStorage.setItem(STORAGE_KEY, destination);
    else window.sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    // Navigation still works when sessionStorage is unavailable.
  }
  return destination;
}

export function readRememberedReturnTo() {
  try {
    const stored = window.sessionStorage.getItem(STORAGE_KEY);
    return stored ? explicitReturnTo(stored) : "";
  } catch {
    return "";
  }
}

export function forgetReturnTo() {
  try {
    window.sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    // Nothing else to clear.
  }
}
