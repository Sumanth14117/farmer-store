import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import {
  createProduct,
  deleteProduct,
  getMyProducts,
  getProductCategories,
  getMyProduct,
  getCatalogueAnchors,
  updateProduct,
  uploadProductImage,
  removeProductImage,
  setPrimaryProductImage,
  reorderProductImages,
  resubmitProduct
} from "./api";
import ProtectedProductImage from "./ProtectedProductImage";
import { applyProductSaveFeedback } from "./productSaveFeedback";
import { productDeleteNotice } from "./productDeleteFeedback";
import {
  attributeControlId,
  attributeFieldLabel,
  attributeValueFromEvent
} from "./productAttributeValues";

const blank = { name: "", description: "", category_id: "", price: "", unit: "kg", quantity: "0", harvest_date: "", location: "", available: true, catalogue_product_id: "", attributes: {} };

function AttributeField({ field, value, onChange }) {
  const id = attributeControlId(field);
  const common = { id, required: field.required, "aria-describedby": field.description ? `${id}-description` : undefined };
  let input;
  if (field.type === "boolean") {
    input = <input {...common} type="checkbox" checked={Boolean(value)} onChange={event => onChange(attributeValueFromEvent(field, event))} />;
  } else if (field.type === "select" || field.type === "multiselect") {
    input = <select {...common} value={value ?? (field.type === "multiselect" ? [] : "")} multiple={field.type === "multiselect"} onChange={event => onChange(attributeValueFromEvent(field, event))}>
      {field.type === "select" && <option value="">Choose an option</option>}
      {field.options.map(option => <option key={option} value={option}>{option}</option>)}
    </select>;
  } else {
    input = <input {...common} type={field.type === "number" ? "number" : field.type === "date" ? "date" : "text"}
      min={field.type === "number" ? field.min : undefined} max={field.type === "number" ? field.max : undefined}
      step={field.type === "number" ? "any" : undefined} value={value ?? ""}
      onChange={event => onChange(attributeValueFromEvent(field, event))} />;
  }
  return <div className="farmer-field">
    <label className={field.type === "boolean" ? "category-attribute-checkbox" : undefined} htmlFor={id}>
      {field.type === "boolean" && input}
      {attributeFieldLabel(field)}
    </label>
    {field.type !== "boolean" && input}
    {field.description && <small id={`${id}-description`}>{field.description}</small>}
  </div>;
}

function statusLabel(status) {
  if (status === "approved") return "Approved";
  if (status === "pending") return "Pending review";
  if (status === "rejected") return "Rejected";
  return status || "Unknown";
}

function primaryImageFor(product) {
  if (product?.primary_storage_key) return { storage_key: product.primary_storage_key };
  if (product?.primary_external_image_url) return { source_type: "provider", image_url: product.primary_external_image_url };
  return null;
}

export default function FarmerProducts() {
  const [products, setProducts] = useState([]);
  const [summary, setSummary] = useState({ total: 0, approved: 0, pending: 0, rejected: 0, unavailable: 0 });
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(0);
  const [categories, setCategories] = useState([]);
  const [catalogueAnchors, setCatalogueAnchors] = useState([]);
  const [catalogueAnchorError, setCatalogueAnchorError] = useState("");
  const [form, setForm] = useState(blank);
  const [editing, setEditing] = useState(null);
  const [files, setFiles] = useState([]);
  const [filePreviews, setFilePreviews] = useState([]);
  const previewUrls = useRef(new Set());
  const [images, setImages] = useState([]);
  const [rightsConfirmed, setRightsConfirmed] = useState(false);
  const [uploadProgress, setUploadProgress] = useState({ completed: 0, total: 0 });
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [categoryFilter, setCategoryFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const [availabilityFilter, setAvailabilityFilter] = useState("");
  const [stockSavingId, setStockSavingId] = useState(null);
  const [stockDrafts, setStockDrafts] = useState({});
  const requestId = useRef(0);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(search.trim()), 250);
    return () => clearTimeout(timer);
  }, [search]);

  const load = useCallback(async () => {
    const currentRequest = ++requestId.current;
    setLoading(true);
    try {
      const params = { limit: 25, offset: page * 25 };
      if (debouncedSearch) params.q = debouncedSearch;
      if (categoryFilter) params.category = categoryFilter;
      if (statusFilter) params.status = statusFilter;
      if (availabilityFilter) params.availability = availabilityFilter;
      const [data, categoryData] = await Promise.all([getMyProducts(params), getProductCategories()]);
      if (currentRequest !== requestId.current) return;
      setProducts(data.products || []);
      setTotal(data.total || 0);
      setSummary(data.summary || { total: 0, approved: 0, pending: 0, rejected: 0, unavailable: 0 });
      setCategories(categoryData.categories || []);
      setError("");
    } catch (requestError) {
      if (currentRequest !== requestId.current) return;
      setError(requestError.message || "Unable to load products");
    } finally {
      if (currentRequest === requestId.current) setLoading(false);
    }
  }, [page, debouncedSearch, categoryFilter, statusFilter, availabilityFilter]);

  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    let active = true;
    getCatalogueAnchors()
      .then(data => { if (active) { setCatalogueAnchors(Array.isArray(data?.anchors) ? data.anchors : []); setCatalogueAnchorError(""); } })
      .catch(() => { if (active) setCatalogueAnchorError("Catalogue products could not be loaded. You can still save this listing without a catalogue link."); });
    return () => { active = false; };
  }, []);
  useEffect(() => () => previewUrls.current.forEach(url => URL.revokeObjectURL(url)), []);

  async function edit(id) {
    setError("");
    try {
      const data = await getMyProduct(id);
      const product = data.product;
      setEditing(product.id);
      setImages(product.images || []);
      setForm({
        name: product.name, description: product.description, category_id: product.category_id || "",
        price: product.price, unit: product.unit, quantity: product.quantity,
        harvest_date: product.harvest_date || "", location: product.location, available: product.available,
        catalogue_product_id: product.catalogue_product_id || "", attributes: product.attributes || {}
      });
    } catch (requestError) {
      setError(requestError.message || "Unable to load product");
    }
  }

  function clearFilePreviews() {
    filePreviews.forEach(url => {
      URL.revokeObjectURL(url);
      previewUrls.current.delete(url);
    });
    setFilePreviews([]);
    setFiles([]);
    setRightsConfirmed(false);
    setUploadProgress({ completed: 0, total: 0 });
  }

  function selectFiles(list) {
    clearFilePreviews();
    const remaining = Math.max(0, 8 - images.length);
    const next = Array.from(list || []).slice(0, remaining);
    setFiles(next);
    const previews = next.map(file => URL.createObjectURL(file));
    previews.forEach(url => previewUrls.current.add(url));
    setFilePreviews(previews);
    setUploadProgress({ completed: 0, total: next.length });
  }

  function reset() {
    setEditing(null);
    setImages([]);
    clearFilePreviews();
    setForm(blank);
    setNotice("");
  }

  function changeCategory(value) {
    const nextId = value ? Number(value) : "";
    setForm(current => ({ ...current, category_id: nextId, attributes: nextId === current.category_id ? current.attributes : {} }));
  }

  function updateAttribute(key, value) {
    setForm(current => ({ ...current, attributes: { ...current.attributes, [key]: value } }));
  }

  async function refreshImages(productId = editing) {
    const data = await getMyProduct(productId);
    setImages(data.product.images || []);
  }

  async function save(event) {
    event.preventDefault();
    if (saving) return;
    if (files.length && !rightsConfirmed) {
      setError("Confirm that you have permission to submit each selected photograph.");
      return;
    }
    setSaving(true);
    setError("");
    setNotice("");
    const initialTotal = files.length;
    setUploadProgress({ completed: 0, total: initialTotal });
    let productId = editing;
    try {
      const payload = { ...form, category_id: form.category_id || null, price: Number(form.price), quantity: Number(form.quantity), harvest_date: form.harvest_date || null, catalogue_product_id: form.catalogue_product_id ? Number(form.catalogue_product_id) : (editing ? null : undefined) };
      let product;
      if (editing) {
        product = (await updateProduct(editing, payload)).product;
      } else {
        product = (await createProduct(payload)).product;
        productId = product.id;
        setEditing(productId);
      }
      const pendingFiles = [...files];
      const pendingPreviews = [...filePreviews];
      let completed = 0;
      while (pendingFiles.length) {
        const file = pendingFiles[0];
        await uploadProductImage(productId, file);
        if (pendingPreviews[0]) {
          URL.revokeObjectURL(pendingPreviews[0]);
          previewUrls.current.delete(pendingPreviews[0]);
        }
        pendingFiles.shift();
        pendingPreviews.shift();
        completed += 1;
        setFiles([...pendingFiles]);
        setFilePreviews([...pendingPreviews]);
        setUploadProgress({ completed, total: initialTotal });
      }
      setRightsConfirmed(false);
      applyProductSaveFeedback({ reset, setNotice, approvalStatus: product.approval_status });
      await load();
    } catch (requestError) {
      setError(requestError.message || "Unable to save product");
      if (productId) await refreshImages(productId).catch(() => {});
    } finally {
      setSaving(false);
    }
  }

  async function remove(id) {
    if (!window.confirm("Delete this product and its images? Products with moderation history are archived instead of erased.")) return;
    try {
      const result = await deleteProduct(id);
      setNotice(productDeleteNotice(result));
      if (products.length === 1 && page > 0) setPage(value => value - 1);
      else await load();
    } catch (requestError) {
      setError(requestError.message || "Unable to delete product");
    }
  }

  async function resubmit(id) {
    if (!window.confirm("Resubmit this product for admin review? Its moderation history is kept.")) return;
    try {
      await resubmitProduct(id);
      setNotice("Product resubmitted for admin review.");
      await load();
    } catch (requestError) {
      setError(requestError.message || "Unable to resubmit product");
    }
  }

  async function imageAction(action, image) {
    try {
      if (action === "delete") {
        if (!window.confirm("Remove this product image?")) return;
        await removeProductImage(editing, image.id, image.source_type);
      } else {
        await setPrimaryProductImage(editing, image.id, image.source_type);
      }
      await refreshImages();
      await load();
    } catch (requestError) {
      setError(requestError.message || "Unable to update image");
    }
  }

  async function moveImage(index, direction) {
    const reordered = [...images];
    const nextIndex = index + direction;
    if (nextIndex < 0 || nextIndex >= reordered.length) return;
    [reordered[index], reordered[nextIndex]] = [reordered[nextIndex], reordered[index]];
    try {
      await reorderProductImages(editing, reordered.map(({ id, source_type }) => ({ id, source_type })));
      setImages(reordered.map((image, order) => ({ ...image, sort_order: order })));
      await load();
    } catch (requestError) {
      setError(requestError.message || "Unable to reorder images");
    }
  }

  function clearFilters() {
    setSearch("");
    setDebouncedSearch("");
    setCategoryFilter("");
    setStatusFilter("");
    setAvailabilityFilter("");
    setPage(0);
  }

  function stockDraft(product) {
    return stockDrafts[product.id] || { quantity: product.quantity, available: Boolean(product.available) };
  }

  async function saveStock(product) {
    if (stockSavingId !== null) return;
    const draft = stockDraft(product);
    const quantity = Number(draft.quantity);
    if (!Number.isFinite(quantity) || quantity < 0) {
      setError("Stock quantity must be zero or greater.");
      return;
    }
    setStockSavingId(product.id);
    setError("");
    setNotice("");
    try {
      await updateProduct(product.id, { quantity, available: Boolean(draft.available) });
      setNotice("Stock updated.");
      setStockDrafts(current => {
        const next = { ...current };
        delete next[product.id];
        return next;
      });
      await load();
    } catch (requestError) {
      setError(requestError.message || "Unable to update stock");
    } finally {
      setStockSavingId(null);
    }
  }

  const selectedCategory = categories.find(category => Number(category.id) === Number(form.category_id));
  const attributeSchema = selectedCategory?.effective_attribute_schema || [];

  const filteredProducts = products;
  const totalPages = Math.max(1, Math.ceil(total / 25));

  const hasActiveFilters = Boolean(search.trim() || categoryFilter || statusFilter || availabilityFilter);

  return <section className="content-page farmer-products">
    <p className="eyebrow">Your farm catalogue</p>
    <h1>Product management</h1>
    <p className="farmer-intro">Add and maintain your listings. New products and important edits go to the admin review queue before appearing in the marketplace.</p>

    {loading ? (
      <p className="page-state" role="status">Loading product summary…</p>
    ) : (
      <div className="stats-grid farmer-summary">
        <article className="stat-card"><span>Total</span><strong>{summary.total}</strong></article>
        <article className="stat-card"><span>Approved</span><strong>{summary.approved}</strong></article>
        <article className="stat-card"><span>Pending</span><strong>{summary.pending}</strong></article>
        <article className="stat-card"><span>Rejected</span><strong>{summary.rejected}</strong></article>
        <article className="stat-card"><span>Unavailable</span><strong>{summary.unavailable}</strong></article>
      </div>
    )}

    {error && <p className="state-error" role="alert">{error}</p>}
    {notice && <p className="farmer-notice" role="status">{notice}</p>}

    {!editing && (
      <div className="section-heading"><h2>Your products</h2><button className="primary-button" onClick={() => { reset(); document.getElementById("product-editor")?.scrollIntoView({ behavior: "smooth" }); }}>Add product</button></div>
    )}

    {!editing && (
      <div className="farmer-product-toolbar" role="search" aria-label="Product search and filters">
        <label className="farmer-field">Search products
          <input type="search" value={search} onChange={event => { setSearch(event.target.value); setPage(0); }} placeholder="Search by name" />
        </label>
        <label className="farmer-field">Filter by type
          <select value={categoryFilter} onChange={event => { setCategoryFilter(event.target.value); setPage(0); }}>
            <option value="">All categories</option>
            {categories.map(category => <option key={category.id} value={String(category.id)}>{category.name}</option>)}
          </select>
        </label>
        <label className="farmer-field">Status
          <select value={statusFilter} onChange={event => { setStatusFilter(event.target.value); setPage(0); }}>
            <option value="">All statuses</option>
            <option value="approved">Approved</option>
            <option value="pending">Pending review</option>
            <option value="rejected">Rejected</option>
          </select>
        </label>
        <label className="farmer-field">Availability
          <select value={availabilityFilter} onChange={event => { setAvailabilityFilter(event.target.value); setPage(0); }}>
            <option value="">All availability</option>
            <option value="available">Available</option>
            <option value="unavailable">Unavailable</option>
          </select>
        </label>
        <button type="button" className="secondary-button" onClick={clearFilters} disabled={!hasActiveFilters}>Clear filters</button>
      </div>
    )}

    {!editing && <p className="page-state" role="status" aria-live="polite">{loading ? "Loading your products…" : `${total} of ${summary.total} products shown`}</p>}

    {!editing && (loading ? <p className="page-state" role="status">Loading your products…</p> : summary.total === 0 ? <p className="empty-state">Your catalogue is empty. Add a product to get started.</p> : filteredProducts.length === 0 ? <p className="empty-state">No products match these filters. <button type="button" className="text-button" onClick={clearFilters}>Clear filters</button></p> : <>
      <div className="farmer-table-wrap"><table className="farmer-table"><thead><tr><th>Image</th><th>Product</th><th>Price / unit</th><th>Stock</th><th>Status</th><th>Actions</th></tr></thead><tbody>
        {filteredProducts.map(product => {
          const draft = stockDraft(product);
          const primaryImage = primaryImageFor(product);
          return <tr key={product.id}>
            <td className="product-image-cell">
              {primaryImage ? <ProtectedProductImage image={primaryImage} alt={product.name} onError={event => { event.currentTarget.src = "/images/fallback.svg"; }} style={{ width: 48, height: 48, objectFit: "cover", borderRadius: 8 }} /> : <img src="/images/fallback.svg" alt="" style={{ width: 48, height: 48, objectFit: "cover", borderRadius: 8 }} />}
            </td>
            <td>
              <strong>{product.name}</strong>
              <small>{product.category || "Uncategorized"}</small>
              {product.moderation_reason && <small className="product-reason">Feedback: {product.moderation_reason}</small>}
              {product.updated_at && <small className="muted">Updated {product.updated_at}</small>}
            </td>
            <td>₹{Number(product.price).toFixed(2)} / {product.unit}</td>
            <td>
              {product.quantity}{product.available ? "" : " · unavailable"}
              <div className="farmer-stock-quick">
                <label>Quantity
                  <input type="number" min="0" max="100000000" step="1" value={draft.quantity} disabled={stockSavingId === product.id}
                    onChange={event => setStockDrafts(current => ({ ...current, [product.id]: { ...stockDraft(product), quantity: event.target.value } }))} />
                </label>
                <label><input type="checkbox" checked={Boolean(draft.available)} disabled={stockSavingId === product.id}
                  onChange={event => setStockDrafts(current => ({ ...current, [product.id]: { ...stockDraft(product), available: event.target.checked } }))} /> Available</label>
                <button type="button" className="secondary-button" onClick={() => saveStock(product)} disabled={stockSavingId === product.id}>
                  {stockSavingId === product.id ? "Saving…" : "Update stock"}
                </button>
              </div>
            </td>
            <td><span className={`status-pill status-pill-${product.approval_status}`}>{statusLabel(product.approval_status)}</span></td>
            <td className="action-cell">
              <button className="secondary-button" onClick={() => edit(product.id)}>Edit</button>
              <button className="danger-button" onClick={() => remove(product.id)}>Delete</button>
              {product.approval_status === "rejected" && <button className="secondary-button" onClick={() => resubmit(product.id)}>Resubmit</button>}
            </td>
          </tr>;
        })}
      </tbody></table></div>
      <nav className="farmer-pagination" aria-label="Your product pages"><span aria-live="polite">{total ? `Page ${page + 1} of ${totalPages} · ${total} filtered product${total === 1 ? "" : "s"}` : "No products"}</span><button type="button" className="secondary-button" disabled={page === 0} onClick={() => setPage(value => value - 1)}>Previous</button><button type="button" className="secondary-button" disabled={page + 1 >= totalPages} onClick={() => setPage(value => value + 1)}>Next</button></nav>
    </>)}

    {!editing && <div className="section-heading"><h2>Add a product</h2><button className="primary-button" onClick={() => { reset(); document.getElementById("product-editor")?.scrollIntoView({ behavior: "smooth" }); }}>Add your first product</button></div>}

    <form id="product-editor" className="product-editor farmer-form-section" onSubmit={save}>
      <div className="section-heading"><div><h2>{editing ? "Edit product" : "Add a product"}</h2><p className="muted">Fields marked required must be filled in.</p></div>{editing && <button type="button" className="text-button" onClick={reset}>Cancel</button>}</div>
      <div className="farmer-fields-grid">
        <label className="farmer-field">Product name *<input required minLength="2" maxLength="120" value={form.name} onChange={event => setForm({ ...form, name: event.target.value })} /></label>
        <label className="farmer-field">Category<select value={form.category_id} onChange={event => changeCategory(event.target.value)}><option value="">Choose later</option>{form.category_id && !categories.some(category => Number(category.id) === Number(form.category_id)) && <option value={form.category_id}>{form.category || "Inactive category"}</option>}{categories.map(category => <option key={category.id} value={category.id}>{"— ".repeat(category.depth || 0)}{category.name}{category.product_count ? ` (${category.product_count})` : ""}</option>)}</select></label>
        <label className="farmer-field">Price (₹) *<input required type="number" min="0.01" max="10000000" step="0.01" value={form.price} onChange={event => setForm({ ...form, price: event.target.value })} /></label>
        <label className="farmer-field">Catalogue product (optional)
          <select value={form.catalogue_product_id} onChange={event => setForm({ ...form, catalogue_product_id: event.target.value ? Number(event.target.value) : "" })}>
            <option value="">Not linked — show under More from local farmers</option>
            {form.catalogue_product_id && !catalogueAnchors.some(anchor => Number(anchor.id) === Number(form.catalogue_product_id)) && <option value={form.catalogue_product_id}>Current catalogue product #{form.catalogue_product_id}</option>}
            {catalogueAnchors.map(anchor => <option key={anchor.id} value={anchor.id}>{anchor.name}{anchor.category ? ` · ${anchor.category}` : ""} ({anchor.unit})</option>)}
          </select>
          <small>Optional. Choose a matching product guide only when it describes this listing. A new listing is linked automatically only when its exact name and unit match one catalogue product; otherwise it appears under More from local farmers.</small>
          {catalogueAnchorError && <small className="form-error">{catalogueAnchorError}</small>}
        </label>
        <label className="farmer-field">Unit *<input required maxLength="24" value={form.unit} onChange={event => setForm({ ...form, unit: event.target.value })} placeholder="kg, bunch, litre" /></label>
        <label className="farmer-field">Available quantity *<input required type="number" min="0" max="100000000" step="1" value={form.quantity} onChange={event => setForm({ ...form, quantity: event.target.value })} /></label>
        <label className="farmer-field">Harvest date<input type="date" value={form.harvest_date} onChange={event => setForm({ ...form, harvest_date: event.target.value })} /></label>
        <label className="farmer-field">Farm location<input maxLength="160" value={form.location} onChange={event => setForm({ ...form, location: event.target.value })} /></label>
        <label className="farmer-field availability-control"><span>Marketplace availability</span><span><input type="checkbox" checked={form.available} onChange={event => setForm({ ...form, available: event.target.checked })} /> Available for purchase</span></label>
        <label className="farmer-field">Description<textarea maxLength="4000" rows="4" value={form.description} onChange={event => setForm({ ...form, description: event.target.value })} /></label>
      </div>

      {attributeSchema.length > 0 && <fieldset className="category-attributes"><legend>Category details</legend><div className="farmer-fields-grid">{attributeSchema.map(field => <AttributeField key={field.key} field={field} value={form.attributes[field.key]} onChange={value => updateAttribute(field.key, value)} />)}</div></fieldset>}

      <label className="farmer-field">Product photographs (JPEG, PNG, WebP · max 5 MB each)
        <input type="file" accept="image/jpeg,image/png,image/webp" multiple onChange={event => selectFiles(event.target.files)} />
        <small>Up to {Math.max(0, 8 - images.length)} additional image(s). The server checks file signatures and image dimensions.</small>
      </label>
      {files.length > 0 && <label className="image-rights-confirmation"><input type="checkbox" checked={rightsConfirmed} onChange={event => setRightsConfirmed(event.target.checked)} /> I confirm that I have permission to submit these photographs for this product listing. This is my attestation; the platform does not independently verify image ownership.</label>}
      {uploadProgress.total > 0 && <div className="upload-progress" role="status"><span>Photographs uploaded: {uploadProgress.completed} of {uploadProgress.total}</span><progress max={uploadProgress.total} value={uploadProgress.completed} /></div>}

      {images.length > 0 && <div className="image-manager" aria-label="Product image gallery">{images.map((image, index) => <figure key={`${image.source_type}-${image.id}`}><ProtectedProductImage image={image} alt={`Product photograph ${index + 1}`} onError={event => { event.currentTarget.src = "/images/fallback.svg"; }} /><figcaption>{image.is_primary ? "Primary image" : image.source_type === "provider" ? `Photo by ${image.creator} on Pexels` : image.rights_status === "rejected" ? "Not approved for display" : "Farmer-uploaded photograph"}</figcaption><div className="image-actions"><button type="button" className="secondary-button" disabled={index === 0} onClick={() => moveImage(index, -1)} aria-label={`Move image ${index + 1} earlier`}>Move earlier</button><button type="button" className="secondary-button" disabled={index === images.length - 1} onClick={() => moveImage(index, 1)} aria-label={`Move image ${index + 1} later`}>Move later</button><button type="button" className="secondary-button" onClick={() => imageAction("primary", image)}>Make primary</button><button type="button" className="danger-button" onClick={() => imageAction("delete", image)}>Remove</button></div></figure>)}</div>}
      {files.length > 0 && <div className="image-manager" aria-label="Selected image previews">{files.map((file, index) => <figure key={`${file.name}-${file.lastModified}`}><img src={filePreviews[index]} alt={`Preview ${file.name}`} /><figcaption>{file.name}</figcaption></figure>)}</div>}
      <div className="farmer-form-actions"><button className="primary-button" disabled={saving}>{saving ? "Saving…" : editing ? "Save changes" : "Create product"}</button>{editing && <button type="button" className="secondary-button" onClick={reset}>Cancel</button>}</div>
    </form>
    <p className="muted"><Link to="/store">Return to marketplace</Link></p>
  </section>;
}