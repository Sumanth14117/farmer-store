// Non-secret identity summary for the offline interface.
//
// Only display data is stored. Access tokens, refresh tokens, cookies,
// passwords and other secrets are never written here. This summary is a hint
// for the offline UI, never proof of authentication: the backend still
// authorizes every request that reaches it.
export const AUTH_SUMMARY_KEY = "auth:summary";
const KNOWN_ROLES = new Set(["customer", "farmer", "admin"]);

export function safeAuthStorage() {
  try {
    return globalThis.localStorage || null;
  } catch {
    return null;
  }
}

// Keep the smallest useful shape: numeric id, display name and role.
// An unknown role or missing id means "do not restore"; the server is the
// only source of roles.
export function toAuthSummary(user) {
  if (!user || typeof user !== "object") return null;
  const id = Number(user.id);
  if (!Number.isSafeInteger(id) || id < 1) return null;
  if (!KNOWN_ROLES.has(user.role)) return null;
  const name = typeof user.name === "string" ? user.name.trim().slice(0, 100) : "";
  return { id, name, role: user.role };
}

export function readAuthSummary(storage = safeAuthStorage()) {
  if (!storage) return null;
  try {
    const raw = storage.getItem(AUTH_SUMMARY_KEY);
    if (!raw) return null;
    return toAuthSummary(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function writeAuthSummary(storage, user) {
  const summary = toAuthSummary(user);
  if (!summary || !storage) return false;
  try {
    storage.setItem(AUTH_SUMMARY_KEY, JSON.stringify(summary));
    return true;
  } catch {
    return false;
  }
}

export function clearAuthSummary(storage = safeAuthStorage()) {
  if (!storage) return false;
  try {
    storage.removeItem(AUTH_SUMMARY_KEY);
    return true;
  } catch {
    return false;
  }
}
