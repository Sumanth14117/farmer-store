// Shared post-authentication destination handling.
// Only internal paths are accepted so a crafted returnTo can never redirect
// the browser to another origin.

const STORAGE_KEY = "fs:returnTo";

export function safeReturnTo(value, fallback = "/store") {
  if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//") || value.includes("\\")) return fallback;
  try {
    if (typeof window !== "undefined" && new URL(value, window.location.origin).origin !== window.location.origin) return fallback;
  } catch {
    return fallback;
  }
  return value;
}

export function rememberReturnTo(value) {
  try {
    window.sessionStorage.setItem(STORAGE_KEY, safeReturnTo(value));
  } catch {
    // Navigation still works when sessionStorage is unavailable.
  }
}

export function readRememberedReturnTo() {
  try {
    const stored = window.sessionStorage.getItem(STORAGE_KEY);
    return stored ? safeReturnTo(stored, "") : "";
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
