import { useEffect, useState } from "react";
import {
  applyServiceWorkerUpdate,
  getServiceWorkerRegistration,
  reloadWhenControllerChanges,
  watchForServiceWorkerUpdate,
} from "../pwa.js";

// Offers a deliberate update step. The new worker waits until the user accepts,
// so an active session is not moved to a new build mid-action.
export default function UpdateBanner() {
  const [registration, setRegistration] = useState(null);
  const [waiting, setWaiting] = useState(false);

  useEffect(() => {
    let active = true;
    let stop = () => {};
    const attach = (reg) => {
      if (!active || !reg) return;
      setRegistration(reg);
      stop = watchForServiceWorkerUpdate(reg, () => setWaiting(true));
    };
    const existing = getServiceWorkerRegistration();
    if (existing) attach(existing);
    else if (navigator.serviceWorker?.getRegistration) {
      navigator.serviceWorker.getRegistration().then((reg) => attach(reg)).catch(() => {});
    }
    return () => { active = false; stop(); };
  }, []);

  if (!waiting || !registration) return null;

  function accept() {
    const stopReload = reloadWhenControllerChanges();
    if (!applyServiceWorkerUpdate(registration)) {
      stopReload();
      window.location.reload();
    }
  }

  return <div className="install-banner" role="status" aria-live="polite">
    <span>A new version of Farmer Store is ready.</span>
    <button type="button" className="primary-button" onClick={accept}>Reload to update</button>
  </div>;
}
