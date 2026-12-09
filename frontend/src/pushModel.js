export const PUSH_DISABLED_REASON = {
  unsupported: "This browser does not support push notifications.",
  unconfigured: "Push notifications are not configured on this server.",
  denied: "Notification permission was denied. You can allow it again in browser settings.",
  dismissed: "Notification permission was dismissed. Try again when you are ready.",
  noWorker: "The app worker is not active. Reload the page and try again.",
};

export function isPushSupported(scope = globalThis) {
  return Boolean(scope?.navigator?.serviceWorker && scope?.PushManager && scope?.Notification);
}

export function pushPermission() {
  if (typeof Notification === "undefined") return "unsupported";
  return Notification.permission;
}

// Accepts the browser PushSubscription JSON. Rejects malformed input before it
// reaches the database.
export function isValidPushSubscription(value) {
  if (!value || typeof value !== "object") return false;
  if (typeof value.endpoint !== "string" || value.endpoint.length < 20 || value.endpoint.length > 2048) return false;
  let url;
  try { url = new URL(value.endpoint); } catch { return false; }
  if (url.protocol !== "https:") return false;
  const keys = value.keys;
  if (!keys || typeof keys !== "object") return false;
  if (typeof keys.p256dh !== "string" || keys.p256dh.length < 40 || keys.p256dh.length > 200) return false;
  if (typeof keys.auth !== "string" || keys.auth.length < 8 || keys.auth.length > 100) return false;
  return /^[A-Za-z0-9_-]+={0,2}$/.test(keys.p256dh) && /^[A-Za-z0-9_-]+={0,2}$/.test(keys.auth);
}

export function base64UrlToUint8Array(value) {
  const padded = String(value).replace(/-/g, "+").replace(/_/g, "/");
  const pad = padded.length % 4 === 0 ? "" : "=".repeat(4 - (padded.length % 4));
  const binary = atob(padded + pad);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

export function resolvePushState({ supported, configured, permission, subscribed, workerReady = true }) {
  if (!supported) return { status: "unsupported", canEnable: false, message: PUSH_DISABLED_REASON.unsupported };
  if (!configured) return { status: "unconfigured", canEnable: false, message: PUSH_DISABLED_REASON.unconfigured };
  if (!workerReady) return { status: "no_worker", canEnable: false, message: PUSH_DISABLED_REASON.noWorker };
  if (permission === "denied") return { status: "denied", canEnable: false, message: PUSH_DISABLED_REASON.denied };
  if (subscribed && permission === "granted") return { status: "subscribed", canEnable: false, message: "Push notifications are enabled on this device." };
  return { status: "available", canEnable: true, message: "Enable push notifications to get order updates on this device." };
}
