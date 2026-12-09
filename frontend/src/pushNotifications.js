import { apiRequest } from "./api.js";
import { base64UrlToUint8Array, isPushSupported, isValidPushSubscription } from "./pushModel.js";

const WORKER_WAIT_MS = 3000;

// navigator.serviceWorker.ready never rejects. Use the current registration with
// a bounded wait so a missing worker cannot hang the settings panel.
export async function activeServiceWorkerRegistration(timeoutMs = WORKER_WAIT_MS) {
  if (typeof navigator === "undefined" || !navigator.serviceWorker?.getRegistration) return null;
  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); });
  try {
    return await Promise.race([navigator.serviceWorker.getRegistration(), timeout]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function getPushConfig() {
  return apiRequest("/notifications/push/config", { auth: false });
}

export async function getPushState() {
  if (!isPushSupported()) return { supported: false, configured: false, permission: "unsupported", subscribed: false, workerReady: false };
  let configured = false;
  try {
    const config = await getPushConfig();
    configured = Boolean(config?.enabled && config?.publicKey);
  } catch {
    configured = false;
  }
  const registration = await activeServiceWorkerRegistration();
  let subscribed = false;
  if (registration?.pushManager) {
    try { subscribed = Boolean(await registration.pushManager.getSubscription()); } catch { subscribed = false; }
  }
  return { supported: true, configured, permission: Notification.permission, subscribed, workerReady: Boolean(registration) };
}

export async function enablePushNotifications() {
  if (!isPushSupported()) throw new Error("This browser does not support push notifications.");
  const config = await getPushConfig();
  if (!config?.enabled || !config?.publicKey) throw new Error("Push notifications are not configured on this server.");
  const registration = await activeServiceWorkerRegistration();
  if (!registration?.pushManager) throw new Error("The app worker is not active yet. Reload the page and try again.");
  const permission = await Notification.requestPermission();
  if (permission !== "granted") throw new Error(permission === "denied"
    ? "Notification permission was denied. You can allow it again in browser settings."
    : "Notification permission was not granted.");
  let subscription = await registration.pushManager.getSubscription();
  if (!subscription) {
    subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: base64UrlToUint8Array(config.publicKey),
    });
  }
  const body = subscription.toJSON();
  if (!isValidPushSubscription(body)) throw new Error("The browser returned an invalid push subscription.");
  await apiRequest("/notifications/push/subscribe", { method: "POST", body: JSON.stringify(body) });
  return body;
}

export async function disablePushNotifications() {
  if (!isPushSupported()) return false;
  const registration = await activeServiceWorkerRegistration();
  if (!registration?.pushManager) return false;
  const subscription = await registration.pushManager.getSubscription();
  if (!subscription) {
    await apiRequest("/notifications/push/subscribe", { method: "DELETE", body: JSON.stringify({ endpoint: "" }) }).catch(() => {});
    return false;
  }
  const body = subscription.toJSON();
  try {
    await apiRequest("/notifications/push/subscribe", {
      method: "DELETE",
      body: JSON.stringify({ endpoint: body.endpoint }),
    });
  } finally {
    await subscription.unsubscribe().catch(() => {});
  }
  return true;
}
