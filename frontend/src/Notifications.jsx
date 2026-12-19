import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import {
  getNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  updateNotificationPreferences,
} from "./api";
import { formatOrderTimestamp } from "./orderTrackingModel";
import PushSettings from "./components/PushSettings.jsx";

function booleanPreference(value, fallback = true) {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (value === undefined || value === null || value === "") return fallback;
  return value === "1" || value === "true";
}

function normalizePreferences(value) {
  const source = value && typeof value === "object" ? value : {};
  return {
    inAppEnabled: booleanPreference(source.inAppEnabled ?? source.in_app_enabled),
    emailEnabled: booleanPreference(source.emailEnabled ?? source.email_enabled),
  };
}

export default function Notifications({ user = null }) {
  const [notifications, setNotifications] = useState([]);
  const [preferences, setPreferences] = useState({ inAppEnabled: true, emailEnabled: true });
  const [draft, setDraft] = useState({ inAppEnabled: true, emailEnabled: true });
  const [unreadCount, setUnreadCount] = useState(0);
  const [filter, setFilter] = useState("all");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [markingAll, setMarkingAll] = useState(false);
  const [markingId, setMarkingId] = useState(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const result = await getNotifications();
      const list = Array.isArray(result.notifications) ? result.notifications : [];
      const next = normalizePreferences(result.preferences);
      setNotifications(list);
      setUnreadCount(Number.isFinite(Number(result.unreadCount))
        ? Math.max(0, Number(result.unreadCount))
        : list.filter((item) => !item.read_at).length);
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
    if (markingId !== null) return;
    setMarkingId(id);
    setError("");
    setNotice("");
    try {
      await markNotificationRead(id);
      setNotifications((current) => current.map((item) => item.id === id
        ? { ...item, read_at: item.read_at || new Date().toISOString() }
        : item));
      setUnreadCount((count) => Math.max(0, count - 1));
    } catch (err) {
      setError(err.message || "Unable to update notification");
    } finally {
      setMarkingId(null);
    }
  }

  async function markAllRead() {
    if (markingAll || unreadCount === 0) return;
    setMarkingAll(true);
    setError("");
    setNotice("");
    try {
      const result = await markAllNotificationsRead();
      const stamp = new Date().toISOString();
      setNotifications((current) => current.map((item) => (item.read_at ? item : { ...item, read_at: stamp })));
      setUnreadCount(Number.isFinite(Number(result?.unreadCount)) ? Math.max(0, Number(result.unreadCount)) : 0);
      setNotice("All notifications marked as read.");
    } catch (err) {
      setError(err.message || "Unable to mark notifications as read");
    } finally {
      setMarkingAll(false);
    }
  }

  async function savePreferences(event) {
    event.preventDefault();
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const result = await updateNotificationPreferences(draft);
      const next = normalizePreferences(result.preferences || draft);
      setPreferences(next);
      setDraft(next);
      setNotice("Notification preferences saved.");
    } catch (err) {
      setError(err.message || "Unable to save notification preferences");
    } finally {
      setSaving(false);
    }
  }

  const visibleNotifications = filter === "unread"
    ? notifications.filter((item) => !item.read_at)
    : notifications;

  return <section className="content-page notification-page">
    <div className="store-heading">
      <div>
        <p className="eyebrow">Your account</p>
        <h1>Notifications</h1>
        <p>Order updates are kept here. Email delivery depends on verified email and configured delivery infrastructure.</p>
      </div>
    </div>
    {!loading && <p className="notification-unread-summary" role="status">{unreadCount === 0 ? "All notifications are read." : `${unreadCount} unread notification${unreadCount === 1 ? "" : "s"}.`}</p>}
    {notice && <p className="state-success" role="status">{notice}</p>}
    {error && <div className="state-error order-history-error notification-error" role="alert">
      <p>{error}</p>
      <button type="button" onClick={() => load()} disabled={loading}>{loading ? "Retrying…" : "Try again"}</button>
    </div>}
    <form className="notification-preferences" onSubmit={savePreferences}>
      <h2>Preferences</h2>
      <label><input type="checkbox" checked={draft.inAppEnabled} onChange={(event) => setDraft((value) => ({ ...value, inAppEnabled: event.target.checked }))} /> In-app notifications</label>
      <label><input type="checkbox" checked={draft.emailEnabled} onChange={(event) => setDraft((value) => ({ ...value, emailEnabled: event.target.checked }))} /> Email notifications</label>
      {!preferences.emailEnabled && <p className="muted">Enable email notifications only after verifying your email address.</p>}
      <button className="primary-button" type="submit" disabled={saving}>{saving ? "Saving…" : "Save preferences"}</button>
    </form>
    <PushSettings />
    <section className="tracking-section" aria-labelledby="notification-list-heading">
      <div className="notification-heading-row">
        <h2 id="notification-list-heading">Recent updates</h2>
        <div className="notification-toolbar" role="group" aria-label="Notification controls">
          <button type="button" aria-pressed={filter === "all"} className={filter === "all" ? "is-active" : ""} onClick={() => setFilter("all")}>All</button>
          <button type="button" aria-pressed={filter === "unread"} className={filter === "unread" ? "is-active" : ""} onClick={() => setFilter("unread")}>Unread</button>
          <button type="button" onClick={() => load()} disabled={loading}>{loading ? "Refreshing…" : "Refresh"}</button>
          <button type="button" onClick={markAllRead} disabled={loading || markingAll || unreadCount === 0}>{markingAll ? "Marking…" : "Mark all as read"}</button>
        </div>
      </div>
      {loading ? <p className="page-state" role="status">Loading notifications…</p> :
        visibleNotifications.length === 0
          ? <p className="empty-state">{filter === "unread" && notifications.length > 0 ? "No unread notifications." : "There are no notifications yet."}</p>
          : <ul className="notification-list">{visibleNotifications.map((item) => <li className={item.read_at ? "is-read" : "is-unread"} key={item.id}>
            <div><h3>{item.title}</h3><p>{item.body}</p><time dateTime={item.created_at?.includes("T") ? item.created_at : `${String(item.created_at || "").replace(" ", "T")}Z`}>{formatOrderTimestamp(item.created_at)}</time>
              {item.order_id && <p><Link to={user?.role === "farmer" ? "/farmer/orders" : `/orders/${encodeURIComponent(item.order_id)}`}>Open order #{item.order_id}</Link></p>}</div>
            {!item.read_at
              ? <div className="notification-item-actions">
                <span className="status-pill status-pill--attention">Unread</span>
                <button type="button" onClick={() => markRead(item.id)} disabled={markingId !== null}>{markingId === item.id ? "Marking…" : "Mark as read"}</button>
              </div>
              : <span className="status-pill">Read</span>}
          </li>)}</ul>}
    </section>
  </section>;
}
