let registrationRef = null;

// Registers the service worker and keeps the registration for the update banner.
// A new worker waits until the page sends SKIP_WAITING.
export async function registerServiceWorker() {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return null;
  try {
    registrationRef = await navigator.serviceWorker.register("/sw.js", { scope: "/" });
    return registrationRef;
  } catch {
    // PWA support is an enhancement. The app keeps working without it.
    registrationRef = null;
    return null;
  }
}

export function getServiceWorkerRegistration() {
  return registrationRef;
}

export function applyServiceWorkerUpdate(registration) {
  const waiting = registration?.waiting;
  if (!waiting) return false;
  waiting.postMessage({ type: "SKIP_WAITING" });
  return true;
}

// Observes waiting updates. The exact listener references are kept so cleanup
// removes only what this function added.
export function watchForServiceWorkerUpdate(registration, onUpdate) {
  if (!registration || typeof onUpdate !== "function") return () => {};
  let installing = null;
  const stateHandler = () => {
    if (registration.waiting) onUpdate();
  };
  const updateHandler = () => {
    installing = registration.installing;
    installing?.addEventListener("statechange", stateHandler);
  };
  registration.addEventListener("updatefound", updateHandler);
  if (registration.waiting) onUpdate();
  return () => {
    registration.removeEventListener("updatefound", updateHandler);
    installing?.removeEventListener?.("statechange", stateHandler);
  };
}

// Resolves after activation of the accepted worker. Reload once so the page and
// the new worker use the same asset version.
export function reloadWhenControllerChanges(onReload = () => window.location.reload()) {
  if (typeof navigator === "undefined" || !navigator.serviceWorker) return () => {};
  let done = false;
  const handler = () => {
    if (done) return;
    done = true;
    onReload();
  };
  navigator.serviceWorker.addEventListener("controllerchange", handler);
  return () => navigator.serviceWorker.removeEventListener("controllerchange", handler);
}
