import { useCallback, useEffect, useState } from "react";
import {
  API_BASE,
  createAdminCategory,
  getAdminCategories,
  getAdminProduct,
  getAdminProductHistory,
  getAdminProducts,
  moderateProduct,
  setAdminProductAvailability,
  setLegacyProductInventory,
  updateAdminCategory
} from "./api";
import { localProductImage } from "./productImages";

function imageUrl(key) {
  const base = API_BASE.startsWith("http") ? API_BASE : window.location.origin;
  return new URL(`/api/product-images/${encodeURIComponent(key)}`, base).toString();
}

export default function AdminProducts() {
  const [data, setData] = useState([]);
  const [summary, setSummary] = useState({});
  const [categories, setCategories] = useState([]);
  const [history, setHistory] = useState([]);
  const [status, setStatus] = useState("pending");
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(null);
  const [reason, setReason] = useState("");
  const [newCategory, setNewCategory] = useState("");
  const [legacyQuantity, setLegacyQuantity] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [products, categoryData] = await Promise.all([
        getAdminProducts({ status, q: query, limit: 100 }),
        getAdminCategories()
      ]);
      setData(products.products || []);
      setSummary(products.summary || {});
      setCategories(categoryData.categories || []);
      setError("");
    } catch (err) {
      setError(err.message || "Unable to load product queue");
    } finally {
      setLoading(false);
    }
  }, [query, status]);

  useEffect(() => { load(); }, [load]);

  async function inspect(product) {
    setSelected(product);
    setReason("");
    setHistory([]);
    setError("");
    try {
      const [details, events] = await Promise.all([
        getAdminProduct(product.id),
        getAdminProductHistory(product.id)
      ]);
      setSelected(details.product);
      setLegacyQuantity(String(details.product.quantity ?? 0));
      setHistory(events.history || []);
    } catch (err) {
      setError(err.message || "Unable to inspect product");
    }
  }

  async function decide(action) {
    if (!selected || saving) return;
    if (action === "reject" && reason.trim().length < 10) {
      setError("Enter a meaningful rejection reason (at least 10 characters).");
      return;
    }
    const message = action === "approve" ? `Approve ${selected.name}?` : `Reject ${selected.name} with the reason shown?`;
    if (!window.confirm(message)) return;
    setSaving(true);
    setError("");
    try {
      await moderateProduct(selected.id, action, reason, selected.content_version);
      setNotice(action === "approve" ? "Product approved." : "Product rejected.");
      setSelected(null);
      setHistory([]);
      await load();
    } catch (err) {
      setError(err.message || "Unable to save moderation decision. Reload the product before retrying.");
    } finally {
      setSaving(false);
    }
  }

  async function saveLegacyInventory(event) {
    event.preventDefault();
    if (!selected || selected.farmer?.id !== null || saving) return;
    setSaving(true);
    setError("");
    try {
      const result = await setLegacyProductInventory(selected.id, Number(legacyQuantity));
      setNotice(`Legacy inventory set to ${result.inventory.quantity}.`);
      await inspect(selected);
      await load();
    } catch (err) {
      setError(err.message || "Unable to set legacy inventory");
    } finally {
      setSaving(false);
    }
  }

  async function addCategory(event) {
    event.preventDefault();
    if (!newCategory.trim()) return;
    try {
      await createAdminCategory({ name: newCategory.trim() });
      setNewCategory("");
      setNotice("Category added.");
      await load();
    } catch (err) {
      setError(err.message || "Unable to add category");
    }
  }

  async function toggleCategory(category) {
    try {
      await updateAdminCategory(category.id, { active: !category.active });
      await load();
    } catch (err) {
      setError(err.message || "Unable to update category");
    }
  }

  async function toggleAvailability(product) {
    try {
      await setAdminProductAvailability(product.id, !product.available);
      await load();
      if (selected?.id === product.id) await inspect(product);
    } catch (err) {
      setError(err.message || "Unable to update availability");
    }
  }

  return <section className="content-page admin-products">
    <p className="eyebrow">Marketplace governance</p>
    <h1>Product moderation</h1>
    <p className="farmer-intro">Review farmer submissions before they reach customers. Decisions and submitted content are recorded in immutable history.</p>
    {error && <p className="state-error" role="alert">{error}</p>}
    {notice && <p className="farmer-notice" role="status">{notice}</p>}
    <div className="stats-grid farmer-summary">
      <article className="stat-card"><span>Pending review</span><strong>{summary.pending || 0}</strong></article>
      <article className="stat-card"><span>Approved</span><strong>{summary.approved || 0}</strong></article>
      <article className="stat-card"><span>Rejected</span><strong>{summary.rejected || 0}</strong></article>
    </div>
    <div className="farmer-admin-filters">
      <label>Search products or farmers<input value={query} onChange={event => setQuery(event.target.value)} maxLength="100" onKeyDown={event => event.key === "Enter" && load()} /></label>
      <label>Review status<select value={status} onChange={event => setStatus(event.target.value)}><option value="pending">Pending</option><option value="approved">Approved</option><option value="rejected">Rejected</option><option value="">All statuses</option></select></label>
      <button className="secondary-button" onClick={load}>Search / refresh</button>
    </div>

    <div className="admin-product-layout">
      <section className="farmer-queue">
        <h2>Products <span className="muted">({data.length})</span></h2>
        {loading ? <p role="status">Loading moderation queue…</p> : data.length === 0 ? <p className="empty-state">No products match this queue.</p> :
          <div className="farmer-table-wrap"><table className="farmer-table"><thead><tr><th>Product</th><th>Farmer</th><th>Price</th><th>Status</th><th></th></tr></thead><tbody>
            {data.map(product => <tr key={product.id} className={selected?.id === product.id ? "selected" : ""}>
              <td><strong>{product.name}</strong><small>{product.category || "Uncategorized"}</small></td>
              <td>{product.farmer?.name || "Legacy listing"}</td>
              <td>₹{Number(product.price).toFixed(2)} / {product.unit}</td>
              <td><span className={`status-pill status-pill-${product.approval_status}`}>{product.approval_status}</span></td>
              <td><button className="secondary-button" onClick={() => inspect(product)}>Inspect</button></td>
            </tr>)}
          </tbody></table></div>}
      </section>

      {selected && <aside className="farmer-detail">
        <div className="section-heading"><div><p className="eyebrow">Product #{selected.id}</p><h2>{selected.name}</h2></div><button className="text-button" onClick={() => setSelected(null)}>Close</button></div>
        {selected.images?.length > 0 ? <div className="admin-image-gallery">{selected.images.map((image, index) => <img key={image.id} className="admin-product-image" src={imageUrl(image.storage_key)} alt={`${selected.name} image ${index + 1}`} onError={event => { event.currentTarget.src = "/images/fallback.svg"; }} />)}</div> : <img className="admin-product-image" src={localProductImage(selected)} alt={selected.name} onError={event => { event.currentTarget.src = "/images/fallback.svg"; }} />}
        <dl className="farmer-detail-list">
          <div><dt>Farmer</dt><dd>{selected.farmer?.name || "Legacy listing"}</dd></div>
          <div><dt>Unit price</dt><dd>₹{Number(selected.price).toFixed(2)} / {selected.unit}</dd></div>
          <div><dt>Category</dt><dd>{selected.category || "Uncategorized"}</dd></div>
          <div><dt>Inventory</dt><dd>{selected.quantity} · {selected.available ? "available" : "unavailable"}</dd></div>
          <div><dt>Product description</dt><dd>{selected.description || "No description provided"}</dd></div>
          <div><dt>Farmer account</dt><dd>{selected.farmer?.email || "Legacy listing"}</dd></div>
        </dl>

        {selected.farmer?.id === null && !selected.archived_at && <form className="farmer-review-actions" onSubmit={saveLegacyInventory}>
          <label>Explicit inventory for this legacy listing<input type="number" min="0" max="100000000" step="1" value={legacyQuantity} onChange={event => setLegacyQuantity(event.target.value)} required /></label>
          <p className="muted">Legacy listings stay unavailable at zero stock. Enter only a verified quantity.</p>
          <button className="secondary-button" disabled={saving}>Save inventory</button>
        </form>}

        {selected.approval_status === "pending" && <div className="farmer-review-actions">
          <label>Rejection reason (required to reject)<textarea value={reason} onChange={event => setReason(event.target.value)} minLength="10" maxLength="1000" rows="3" /></label>
          <div className="button-row"><button className="primary-button" disabled={saving} onClick={() => decide("approve")}>Approve product</button><button className="danger-button" disabled={saving || reason.trim().length < 10} onClick={() => decide("reject")}>Reject product</button></div>
        </div>}
        {selected.approval_status !== "pending" && <button className="secondary-button" onClick={() => toggleAvailability(selected)}>{selected.available ? "Mark unavailable" : "Mark available"}</button>}

        <section className="farmer-history"><h3>Moderation and submission history</h3>
          {history.length === 0 ? <p>No decisions recorded yet.</p> : <ol>{history.map(event => <li key={`${event.event_type}-${event.id}`}>
            <strong>{event.previous_status || "new"} → {event.new_status}</strong><span>{new Date(event.created_at).toLocaleString()}</span>
            {event.reason && <p>{event.reason}</p>}
            {event.content_snapshot && <details><summary>Review submitted content snapshot</summary>
              <p><strong>{event.content_snapshot.name}</strong> · ₹{Number(event.content_snapshot.price_minor ?? Math.round(Number(event.content_snapshot.price) * 100)) / 100} / {event.content_snapshot.unit}</p>
              <p>{event.content_snapshot.description || "No description"}</p>
              <p>Location: {event.content_snapshot.location || "Not provided"}</p>
              <p>Images recorded: {event.content_snapshot.images?.length || 0}</p>
              <div className="admin-image-gallery">{event.content_snapshot.images?.map((image, index) => <figure key={`${image.id}-${image.storage_key}`}><img className="admin-product-image" src={imageUrl(image.storage_key)} alt={`Submitted image ${index + 1}`} onError={event => { event.currentTarget.style.display = "none"; }} /><figcaption>{image.mime_type} · {image.file_size} bytes</figcaption></figure>)}</div>
            </details>}
          </li>)}</ol>}
        </section>
      </aside>}
    </div>

    <section className="category-admin farmer-queue"><h2>Product categories</h2>
      <form className="inline-category-form" onSubmit={addCategory}><label>Add category<input value={newCategory} onChange={event => setNewCategory(event.target.value)} required minLength="2" maxLength="80" /></label><button className="primary-button">Add category</button></form>
      {categories.map(category => <div className="category-row" key={category.id}><span>{category.name}</span><span className="muted">{category.active ? "Active" : "Inactive"}</span><button className="secondary-button" onClick={() => toggleCategory(category)}>{category.active ? "Deactivate" : "Activate"}</button></div>)}
    </section>
  </section>;
}
