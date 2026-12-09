import { useCallback, useEffect, useState } from "react";
import { disablePushNotifications, enablePushNotifications, getPushState } from "../pushNotifications.js";
import { resolvePushState } from "../pushModel.js";

export default function PushSettings() {
  const [state, setState] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const refresh = useCallback(async () => {
    setState(await getPushState());
  }, []);

  useEffect(() => { refresh(); }, [refresh]);

  async function enable() {
    setBusy(true); setError(""); setNotice("");
    try {
      await enablePushNotifications();
      setNotice("Push notifications are enabled on this device.");
      await refresh();
    } catch (err) {
      setError(err.message || "Unable to enable push notifications");
      await refresh();
    } finally { setBusy(false); }
  }

  async function disable() {
    setBusy(true); setError(""); setNotice("");
    try {
      await disablePushNotifications();
      setNotice("Push notifications are disabled on this device.");
      await refresh();
    } catch (err) {
      setError(err.message || "Unable to disable push notifications");
    } finally { setBusy(false); }
  }

  const view = state ? resolvePushState(state) : null;
  return <section className="tracking-section" aria-labelledby="push-alerts-heading">
    <h2 id="push-alerts-heading">Push alerts</h2>
    <p className="muted">Push notifications are optional and controlled by your browser permission. They are separate from in-app and email notifications.</p>
    {notice && <p className="state-success" role="status">{notice}</p>}
    {error && <p className="state-error" role="alert">{error}</p>}
    {!view ? <p className="page-state" role="status">Checking push support…</p> : <>
      <p>{view.message}</p>
      {view.status === "subscribed" && <button type="button" className="secondary-button" onClick={disable} disabled={busy}>{busy ? "Working…" : "Disable push notifications"}</button>}
      {view.canEnable && <button type="button" className="primary-button" onClick={enable} disabled={busy}>{busy ? "Working…" : "Enable push notifications"}</button>}
    </>}
  </section>;
}
