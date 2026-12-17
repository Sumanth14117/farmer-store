import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { getNotifications, markNotificationRead, updateNotificationPreferences } from "./api";
import { formatOrderTimestamp } from "./orderTrackingModel";
import PushSettings from "./components/PushSettings.jsx";

export default function Notifications({ user = null }) {
  const [notifications, setNotifications] = useState([]);
  const [preferences, setPreferences] = useState({ inAppEnabled: true, emailEnabled: true });
  const [draft, setDraft] = useState({ inAppEnabled: true, emailEnabled: true });
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const result = await getNotifications();
      setNotifications(result.notifications || []);
      const next = {
        inAppEnabled: Boolean(result.preferences?.in_app_enabled),
        emailEnabled: Boolean(result.preferences?.email_enabled),
      };
      setPreferences(next);
      setDraft(next);
    } catch (err) {
      setError(err.message || "Unable to load notifications");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  async function markRead(id) {
    setError("");
    try {
      await markNotificationRead(id);
      setNotifications(current => current.map(item => item.id === id ? { ...item, read_at: item.read_at || new Date().toISOString() } : item));
    } catch (err) {
      setError(err.message || "Unable to update notification");
    }
  }

  async function savePreferences(event) {
    event.preventDefault();
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const result = await updateNotificationPreferences(draft);
      setPreferences(result.preferences);
      setDraft(result.preferences);
      setNotice("Notification preferences saved.");
    } catch (err) {
      setError(err.message || "Unable to save notification preferences");
    } finally {
      setSaving(false);
    }
  }

  const unreadCount = notifications.filter(item => !item.read_at).length;

  return <section className="content-page notification-page">
    <h1>Notifications</h1>
    <p>Order updates are kept here. Email delivery depends on verified email and configured delivery infrastructure.</p>
    {!loading && <p className="notification-unread-summary" role="status">{unreadCount === 0 ? "All notifications are read." : `${unreadCount} unread notification${unreadCount === 1 ? "" : "s"}.`}</p>}
    {notice && <p className="state-success" role="status">{notice}</p>}
    {error && <p className="state-error" role="alert">{error}</p>}
    <form className="notification-preferences" onSubmit={savePreferences}>
      <h2>Preferences</h2>
      <label><input type="checkbox" checked={draft.inAppEnabled} onChange={event => setDraft(value => ({ ...value, inAppEnabled: event.target.checked }))} /> In-app notifications</label>
      <label><input type="checkbox" checked={draft.emailEnabled} onChange={event => setDraft(value => ({ ...value, emailEnabled: event.target.checked }))} /> Email notifications</label>
      {!preferences.emailEnabled && <p className="muted">Enable email notifications only after verifying your email address.</p>}
      <button className="primary-button" type="submit" disabled={saving}>Save preferences</button>
    </form>
    <PushSettings />
    <section className="tracking-section" aria-labelledby="notification-list-heading">
      <h2 id="notification-list-heading">Recent updates</h2>
      {loading ? <p className="page-state" role="status">Loading notifications…</p> :
        notifications.length === 0 ? <p className="empty-state">There are no notifications yet.</p> :
          <ul className="notification-list">{notifications.map(item => <li className={item.read_at ? "is-read" : "is-unread"} key={item.id}>
            <div><h3>{item.title}</h3><p>{item.body}</p><time>{formatOrderTimestamp(item.created_at)}</time>
              {item.order_id && <p><Link to={user?.role === "farmer" ? `/farmer/orders` : `/orders/${encodeURIComponent(item.order_id)}`}>Open order #{item.order_id}</Link></p>}</div>
            {!item.read_at && <button type="button" onClick={() => markRead(item.id)}>Mark as read</button>}
            {item.read_at && <span className="status-pill">Read</span>}
          </li>)}</ul>}
    </section>
  </section>;
}
