import { useCallback, useEffect, useRef, useState } from "react";
import {
  archiveAdminCoupon,
  createAdminCoupon,
  getAdminCouponOptions,
  getAdminCoupons,
  updateAdminCoupon,
} from "./api";
import { draftFromCoupon, payloadFromDraft, statusFor } from "./couponModel";
import { pluralize } from "./pluralize.js";

const emptyDraft = {
  code: "", discountType: "percentage", value: "10", minimum: "0", maximum: "",
  globalLimit: "", customerLimit: "1", farmerUserId: "", startsAt: "", expiresAt: "",
  active: true, categoryIds: [], productIds: "",
};

export default function AdminCoupons() {
  const [coupons, setCoupons] = useState([]);
  const [options, setOptions] = useState({ farmers: [], categories: [] });
  const [draft, setDraft] = useState(null);
  const [editingId, setEditingId] = useState(null);
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("");
  const [offset, setOffset] = useState(0);
  const [pagination, setPagination] = useState({ limit: 25, total: 0, hasMore: false });
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const requestId = useRef(0);

  const load = useCallback(async () => {
    const request = ++requestId.current;
    setLoading(true); setError("");
    try {
      const result = await getAdminCoupons({ q: query, status, limit: pagination.limit, offset });
      if (request !== requestId.current) return;
      const rows = Array.isArray(result.coupons) ? result.coupons : [];
      const page = result.pagination || {};
      if (!rows.length && offset > 0 && offset >= Number(page.total || 0)) {
        const lastOffset = Math.max(0, Math.floor(Math.max(0, Number(page.total || 0) - 1) / pagination.limit) * pagination.limit);
        if (lastOffset !== offset) { setOffset(lastOffset); return; }
      }
      setCoupons(rows);
      setPagination(current => ({ ...current, ...page }));
    } catch (err) { if (request === requestId.current) setError(err.message || "Unable to load coupons."); }
    finally { if (request === requestId.current) setLoading(false); }
  }, [query, status, pagination.limit, offset]);

  useEffect(() => {
    let active = true;
    getAdminCouponOptions().then((result) => { if (active) setOptions(result); })
      .catch((err) => { if (active) setError(err.message || "Unable to load coupon options."); });
    return () => { active = false; };
  }, []);
  useEffect(() => { load(); }, [load]);

  function startCreate() { setEditingId(null); setDraft({ ...emptyDraft }); setError(""); setNotice(""); }
  function startEdit(coupon) { setEditingId(coupon.id); setDraft(draftFromCoupon(coupon)); setError(""); setNotice(""); }
  function updateDraft(key, value) { setDraft((current) => ({ ...current, [key]: value })); }

  async function save(event) {
    event.preventDefault(); setSaving(true); setError(""); setNotice("");
    try {
      const payload = payloadFromDraft(draft);
      if (editingId) await updateAdminCoupon(editingId, payload);
      else await createAdminCoupon(payload);
      setDraft(null); setEditingId(null); setNotice(editingId ? "Coupon updated." : "Coupon created.");
      await load();
    } catch (err) { setError(err.message || "Unable to save coupon."); }
    finally { setSaving(false); }
  }

  async function archive(coupon) {
    if (!window.confirm(`Archive coupon ${coupon.code}? Existing order records will remain unchanged.`)) return;
    setError(""); setNotice("");
    try { await archiveAdminCoupon(coupon.id); setNotice(`${coupon.code} archived.`); await load(); }
    catch (err) { setError(err.message || "Unable to archive coupon."); }
  }

  return <section className="content-page admin-coupons">
    <p className="eyebrow">Marketplace governance</p>
    <div className="section-heading"><div><h1>Coupons and discounts</h1><p className="muted">Manage single-use-per-order offers. Redemption limits include unpaid checkout reservations.</p></div><button className="primary-button" onClick={startCreate}>Create coupon</button></div>
    {error && <p className="state-error" role="alert">{error}</p>}
    {notice && <p className="farmer-notice" role="status">{notice}</p>}
    <div className="farmer-admin-filters">
      <label>Search coupon code<input value={query} onChange={(event) => { setOffset(0); setQuery(event.target.value); }} maxLength={40} onKeyDown={(event) => event.key === "Enter" && load()} /></label>
      <label>Status<select value={status} onChange={(event) => { setOffset(0); setStatus(event.target.value); }}><option value="">All coupons</option><option value="active">Active</option><option value="scheduled">Scheduled</option><option value="inactive">Inactive</option><option value="expired">Expired</option><option value="archived">Archived</option></select></label>
      <button className="secondary-button" onClick={load} disabled={loading}>Search / refresh</button>
    </div>
    {draft && <form className="coupon-editor farmer-form-section" onSubmit={save}>
      <h2>{editingId ? `Edit ${draft.code}` : "Create coupon"}</h2>
      <div className="farmer-fields-grid">
        <label className="farmer-field">Code<input required minLength={3} maxLength={40} pattern="[A-Za-z0-9][A-Za-z0-9_-]{2,39}" value={draft.code} onChange={(event) => updateDraft("code", event.target.value)} /></label>
        <label className="farmer-field">Discount type<select value={draft.discountType} onChange={(event) => updateDraft("discountType", event.target.value)}><option value="percentage">Percentage</option><option value="fixed">Fixed amount</option></select></label>
        <label className="farmer-field">{draft.discountType === "percentage" ? "Percentage (up to 2 decimals)" : "Fixed discount (₹)"}<input type="number" min={draft.discountType === "percentage" ? "0.01" : "0.01"} max={draft.discountType === "percentage" ? "100" : undefined} step="0.01" required value={draft.value} onChange={(event) => updateDraft("value", event.target.value)} /></label>
        <label className="farmer-field">Minimum eligible subtotal (₹)<input type="number" min="0" step="0.01" required value={draft.minimum} onChange={(event) => updateDraft("minimum", event.target.value)} /></label>
        <label className="farmer-field">Maximum discount (₹, optional)<input type="number" min="0.01" step="0.01" value={draft.maximum} onChange={(event) => updateDraft("maximum", event.target.value)} /></label>
        <label className="farmer-field">Global redemption limit<input type="number" min="1" step="1" placeholder="Unlimited" value={draft.globalLimit} onChange={(event) => updateDraft("globalLimit", event.target.value)} /></label>
        <label className="farmer-field">Uses per customer<input type="number" min="1" step="1" placeholder="Unlimited" value={draft.customerLimit} onChange={(event) => updateDraft("customerLimit", event.target.value)} /></label>
        <label className="farmer-field">Farmer restriction<select value={draft.farmerUserId} onChange={(event) => updateDraft("farmerUserId", event.target.value)}><option value="">All farmers</option>{options.farmers.map((farmer) => <option key={farmer.id} value={farmer.id}>{farmer.name} (#{farmer.id})</option>)}</select></label>
        <label className="farmer-field">Eligible categories (optional)<select multiple value={draft.categoryIds} onChange={(event) => updateDraft("categoryIds", [...event.target.selectedOptions].map((option) => option.value))}>{options.categories.map((category) => <option key={category.id} value={category.id}>{category.name}</option>)}</select><small>Hold Ctrl/Command to select more than one.</small></label>
        <label className="farmer-field">Eligible product IDs (optional, comma-separated)<input inputMode="numeric" value={draft.productIds} onChange={(event) => updateDraft("productIds", event.target.value)} /><small>Product restrictions combine with farmer/category restrictions.</small></label>
        <label className="farmer-field">Starts at<input type="datetime-local" value={draft.startsAt} onChange={(event) => updateDraft("startsAt", event.target.value)} /></label>
        <label className="farmer-field">Expires at<input type="datetime-local" value={draft.expiresAt} onChange={(event) => updateDraft("expiresAt", event.target.value)} /></label>
      </div>
      <label className="image-rights-confirmation"><input type="checkbox" checked={draft.active} onChange={(event) => updateDraft("active", event.target.checked)} /> Active</label>
      <div className="farmer-form-actions"><button className="primary-button" disabled={saving}>{saving ? "Saving…" : "Save coupon"}</button><button type="button" className="secondary-button" onClick={() => setDraft(null)} disabled={saving}>Cancel</button></div>
    </form>}
    {loading ? <p role="status">Loading coupons…</p> : coupons.length === 0 ? <p className="empty-state">No coupons match this filter.</p> :
      <div className="farmer-table-wrap"><table className="farmer-table"><thead><tr><th>Code</th><th>Offer</th><th>Eligibility</th><th>Usage</th><th>Status</th><th>Actions</th></tr></thead><tbody>
        {coupons.map((coupon) => <tr key={coupon.id}>
          <td><strong>{coupon.code}</strong></td>
          <td>{coupon.discountType === "percentage" ? `${(coupon.value / 100).toFixed(2)}%` : `₹${(coupon.value / 100).toFixed(2)}`}{coupon.maximumDiscountMinor !== null && <small> · max ₹{(coupon.maximumDiscountMinor / 100).toFixed(2)}</small>}</td>
          <td>{coupon.farmerName || "All farmers"}{coupon.categoryIds.length > 0 && <small>{pluralize(coupon.categoryIds.length, "category restriction")}</small>}{coupon.productIds.length > 0 && <small>{pluralize(coupon.productIds.length, "product restriction")}</small>}</td>
          <td>{coupon.usage.consumed} consumed · {coupon.usage.reserved} reserved{coupon.maxRedemptions !== null && <small> of {coupon.maxRedemptions}</small>}</td>
          <td><span className="status-pill">{statusFor(coupon)}</span></td>
          <td><div className="action-cell"><button className="secondary-button" onClick={() => startEdit(coupon)} disabled={Boolean(coupon.archivedAt)}>Edit</button>{!coupon.archivedAt && <button className="danger-button" onClick={() => archive(coupon)}>Archive</button>}</div></td>
        </tr>)}
      </tbody></table></div>}
    {!loading && pagination.total > 0 && <div className="coupon-pagination" aria-label="Coupon list pagination">
      <span>Showing {offset + 1}–{offset + coupons.length} of {pagination.total}</span>
      <div className="action-cell">
        <button type="button" className="secondary-button" onClick={() => setOffset((current) => Math.max(0, current - pagination.limit))} disabled={offset === 0}>Previous</button>
        <button type="button" className="secondary-button" onClick={() => setOffset((current) => current + pagination.limit)} disabled={!pagination.hasMore}>Next</button>
      </div>
    </div>}
  </section>;
}
