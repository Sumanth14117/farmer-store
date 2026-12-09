// Cross-tab fallback for sign-out and session expiry.
//
// BroadcastChannel is the primary channel. This storage marker covers browsers
// where BroadcastChannel is unavailable. The marker is a timestamp only: it
// never contains an access token, refresh token, cookie or credential.
//
// The receiving tab only clears its own state. It never signs a tab in and it
// never writes the marker again, so no storage-event loop can start.
export const AUTH_SIGNAL_KEY = "auth:signal";
const SIGNAL_TYPES = new Set(["logout"]);

function safeStorage() {
  try {
    return globalThis.localStorage || null;
  } catch {
    return null;
  }
}

export function writeAuthSignal(storage = safeStorage(), type = "logout") {
  if (!storage || !SIGNAL_TYPES.has(type)) return false;
  try {
    storage.setItem(AUTH_SIGNAL_KEY, JSON.stringify({ type, at: Date.now() }));
    return true;
  } catch {
    return false;
  }
}

function parseAuthSignal(raw) {
  if (typeof raw !== "string" || !raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || !SIGNAL_TYPES.has(parsed.type)) return null;
    const at = Number(parsed.at);
    if (!Number.isFinite(at)) return null;
    return { type: parsed.type, at };
  } catch {
    return null;
  }
}

// Remove the marker. Only an explicit new sign-in calls this.
export function clearAuthSignal(storage = safeStorage()) {
  if (!storage) return false;
  try {
    storage.removeItem(AUTH_SIGNAL_KEY);
    return true;
  } catch {
    return false;
  }
}

export function readAuthSignal(storage = safeStorage()) {
  if (!storage) return null;
  try {
    return parseAuthSignal(storage.getItem(AUTH_SIGNAL_KEY));
  } catch {
    return null;
  }
}

// True only for a storage event that carries a sign-out marker. Other keys,
// malformed values and unknown signal types are ignored. The event value wins
// when it is present, so a third tab cannot hide the marker by overwriting it.
export function isLogoutSignalEvent(event, storage = safeStorage()) {
  if (!event || event.key !== AUTH_SIGNAL_KEY) return false;
  // Another storage area (for example sessionStorage) can never sign this tab out.
  if (event.storageArea && (!storage || event.storageArea !== storage)) return false;
  if (typeof event.newValue === "string") return parseAuthSignal(event.newValue)?.type === "logout";
  // A removed key is not a sign-out.
  if (event.newValue === null) return false;
  return readAuthSignal(storage)?.type === "logout";
}
