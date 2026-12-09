import { useEffect, useState } from "react";
import { STALE_CACHE_MESSAGE, offlineNoticeState } from "../offlineModel.js";

// Shown when the browser is offline or when the service worker serves a cached
// fallback. The second case covers a reachable browser that cannot reach the
// server, where navigator.onLine still reports true.
export default function OfflineBanner({ onRefresh, unverified = false }) {
  const [online, setOnline] = useState(() => typeof navigator === "undefined" ? true : navigator.onLine);
  const [stale, setStale] = useState(false);
  useEffect(() => {
    const goOnline = () => setOnline(true);
    const goOffline = () => setOnline(false);
    const onMessage = (event) => {
      if (event.data?.type === STALE_CACHE_MESSAGE) setStale(true);
    };
    window.addEventListener("online", goOnline);
    window.addEventListener("offline", goOffline);
    navigator.serviceWorker?.addEventListener?.("message", onMessage);
    return () => {
      window.removeEventListener("online", goOnline);
      window.removeEventListener("offline", goOffline);
      navigator.serviceWorker?.removeEventListener?.("message", onMessage);
    };
  }, []);
  const notice = offlineNoticeState({ online, stale, unverified });
  if (!notice.visible) return null;
  return <div className="offline-banner" role="status" aria-live="polite">
    <span>{notice.message}</span>
    <button type="button" className="offline-retry" onClick={() => (onRefresh ? onRefresh() : window.location.reload())}>Try again</button>
  </div>;
}
