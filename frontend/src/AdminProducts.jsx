import { useCallback, useEffect, useState } from "react";
import {
  createAdminCategory,
  getAdminCategories,
  getAdminProduct,
  getAdminProductHistory,
  getAdminFeaturedProducts,
  featureAdminProduct,
  unfeatureAdminProduct,
  getAdminImageSources,
  getAdminProducts,
  removeAdminCategoryImage,
  reviewAdminImageRights,
  searchPexelsImages,
  selectPexelsCategoryImage,
  selectPexelsProductImage,
  moderateProduct,
  setAdminProductAvailability,
  setLegacyProductInventory,
  updateAdminCategory,
  deleteAdminCategory
} from "./api";
import { localProductImage } from "./productImages";
import ProtectedProductImage from "./ProtectedProductImage";
import ImageAttribution from "./ImageAttribution";
import { pluralize } from "./pluralize.js";

export default function AdminProducts() {
  const [data, setData] = useState([]);
  const [summary, setSummary] = useState({});
  const [categories, setCategories] = useState([]);
  const [history, setHistory] = useState([]);
  const [status, setStatus] = useState("pending");
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(null);
  const [reason, setReason] = useState("");
  const [categoryDraft, setCategoryDraft] = useState(null);
  const [categoryEditing, setCategoryEditing] = useState(null);
  const [imageSources, setImageSources] = useState({ uploads: [], provider_images: [] });
  const [rightsDrafts, setRightsDrafts] = useState({});
  const [imageStatus, setImageStatus] = useState("farmer_attested");
  const [imageOffset, setImageOffset] = useState(0);
  const [pexelsQuery, setPexelsQuery] = useState("");
  const [pexelsResults, setPexelsResults] = useState([]);
  const [categoryImageTarget, setCategoryImageTarget] = useState("");
  const [legacyQuantity, setLegacyQuantity] = useState("");
  const [featuredIds, setFeaturedIds] = useState([]);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [products, categoryData, sources, featured] = await Promise.all([
        getAdminProducts({ status, q: query, limit: 100 }),
        getAdminCategories(),
        getAdminImageSources({ limit: 50, offset: imageOffset, status: imageStatus }),
        getAdminFeaturedProducts()
      ]);
      setData(products.products || []);
      setSummary(products.summary || {});
      setCategories(categoryData.categories || []);
      setImageSources(sources);
      setFeaturedIds((featured.products || []).map(item => Number(item.product_id)));
      setError("");
    } catch (err) {
      setError(err.message || "Unable to load product queue");
    } finally {
      setLoading(false);
    }
  }, [imageOffset, imageStatus, query, status]);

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

  function startCategory(category = null) {
    setCategoryEditing(category?.id || null);
    setCategoryDraft(category ? {
      name: category.name, description: category.description || "", parent_id: category.parent_id || "",
      display_order: category.display_order || 0, active: category.active,
      attribute_schema: category.attribute_schema || []
    } : { name: "", description: "", parent_id: "", display_order: 0, active: true, attribute_schema: [] });
  }

  async function saveCategory(event) {
    event.preventDefault();
    if (!categoryDraft) return;
    try {
      const body = { ...categoryDraft, parent_id: categoryDraft.parent_id || null, display_order: Number(categoryDraft.display_order) };
      if (categoryEditing) await updateAdminCategory(categoryEditing, body);
      else await createAdminCategory(body);
      setCategoryDraft(null);
      setCategoryEditing(null);
      setNotice(categoryEditing ? "Category updated." : "Category added.");
      await load();
    } catch (err) {
      setError(err.message || "Unable to save category");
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

  async function moveCategory(category, direction) {
      const siblings = categories.filter(item => item.parent_id === category.parent_id).sort((a,b) => a.display_order-b.display_order || a.name.localeCompare(b.name));
      const index = siblings.findIndex(item => item.id === category.id);
      const neighbor = siblings[index + direction];
      if (!neighbor) return;
      try {
        const temporaryOrder = Math.max(...siblings.map(item => Number(item.display_order || 0))) + 1;
        await updateAdminCategory(neighbor.id, { display_order: temporaryOrder });
        await updateAdminCategory(category.id, { display_order: Number(neighbor.display_order || 0) });
        await updateAdminCategory(neighbor.id, { display_order: Number(category.display_order || 0) });
        await load();
      } catch (err) {
        setError(err.message || "Unable to reorder category");
      }
    }

  async function deleteCategory(category) {
      if (category.product_count || category.child_count) {
        setError(`Cannot delete ${category.name}: ${pluralize(category.product_count, "product")} and ${pluralize(category.child_count, "child category", "child categories")} are assigned.`);
        return;
      }
      if (!window.confirm(`Delete category "${category.name}"?`)) return;
      try {
        await deleteAdminCategory(category.id);
        setNotice("Category deleted.");
        await load();
      } catch (err) {
        setError(err.message || "Unable to delete category");
      }
    }

  async function searchImages(event) {
      event.preventDefault();
      try {
        const result = await searchPexelsImages(pexelsQuery.trim());
        setPexelsResults(result.photos || []);
        setError("");
      } catch (err) {
        setPexelsResults([]);
        setError(err.message || "Licensed image search is unavailable");
      }
    }

  async function selectProviderImage(photo, target) {
      try {
        if (target === "product" && selected) await selectPexelsProductImage(selected.id, photo.id);
        else if (target === "category" && categoryImageTarget) await selectPexelsCategoryImage(categoryImageTarget, photo.id);
        else return;
        setNotice("Licensed image source recorded.");
        setPexelsResults([]);
        await load();
        if (target === "product" && selected) await inspect(selected);
      } catch (err) {
        setError(err.message || "Unable to select provider image");
      }
    }

  async function removeCategoryImage(category) {
      try {
        await removeAdminCategoryImage(category.id);
        setNotice("Category image removed.");
        await load();
      } catch (err) {
        setError(err.message || "Unable to remove category image");
      }
    }

  async function decideImageRights(image, decision) {
      const draft = rightsDrafts[image.id] || {};
      if (decision === "admin_verified" && (!draft.source_url || !draft.license_name || !draft.license_url)) {
        setError("Enter the source URL, licence name and licence URL before verifying image rights.");
        return;
      }
      try {
        await reviewAdminImageRights(image.id, { status: decision, ...draft });
        setNotice(decision === "admin_verified" ? "Image rights reviewed and approved." : "Image marked as rejected and hidden from public display.");
        await load();
      } catch (err) {
        setError(err.message || "Unable to save image rights decision");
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

  async function toggleFeatured(product) {
    setSaving(true); setError("");
    try {
      if (featuredIds.includes(Number(product.id))) {
        await unfeatureAdminProduct(product.id);
        setNotice(`${product.name} removed from featured products.`);
      } else {
        await featureAdminProduct(product.id);
        setNotice(`${product.name} added to featured products.`);
      }
      await load();
    } catch (err) { setError(err.message || "Unable to update featured products"); }
    finally { setSaving(false); }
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
        {selected.images?.length > 0 ? <div className="admin-image-gallery">{selected.images.map((image, index) => <figure key={`${image.source_type}-${image.id}`}><ProtectedProductImage image={image} className="admin-product-image" alt={`${selected.name} image ${index + 1}`} onError={event => { event.currentTarget.src = "/images/fallback.svg"; }} /><ImageAttribution image={image} compact /></figure>)}</div> : <img className="admin-product-image" src={localProductImage(selected)} alt={selected.name} onError={event => { event.currentTarget.src = "/images/fallback.svg"; }} />}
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
        <div className="featured-admin-control"><p className="muted">Featured products are public only while approved, in stock and available. Maximum 12 listings.</p><button type="button" className="secondary-button" disabled={saving || (selected.approval_status !== "approved" || !selected.available || Number(selected.quantity) <= 0) && !featuredIds.includes(Number(selected.id))} onClick={() => toggleFeatured(selected)}>{featuredIds.includes(Number(selected.id)) ? "Remove from featured" : "Feature product"}</button></div>

        <section className="farmer-history"><h3>Moderation and submission history</h3>
          {history.length === 0 ? <p>No decisions recorded yet.</p> : <ol>{history.map(event => <li key={`${event.event_type}-${event.id}`}>
            <strong>{event.previous_status || "new"} → {event.new_status}</strong><span>{new Date(event.created_at).toLocaleString()}</span>
            {event.reason && <p>{event.reason}</p>}
            {event.content_snapshot && <details><summary>Review submitted content snapshot</summary>
              <p><strong>{event.content_snapshot.name}</strong> · ₹{Number(event.content_snapshot.price_minor ?? Math.round(Number(event.content_snapshot.price) * 100)) / 100} / {event.content_snapshot.unit}</p>
              <p>{event.content_snapshot.description || "No description"}</p>
              <p>Location: {event.content_snapshot.location || "Not provided"}</p>
              <p>Images recorded: {event.content_snapshot.images?.length || 0}</p>
              <div className="admin-image-gallery">{event.content_snapshot.images?.map((image, index) => <figure key={`${image.id}-${image.storage_key || image.image_url}`}><ProtectedProductImage image={image} className="admin-product-image" alt={`Submitted image ${index + 1}`} onError={event => { event.currentTarget.src = "/images/fallback.svg"; }} /><figcaption>{image.provider ? `${image.provider} · ${image.creator || "creator not recorded"}` : `${image.mime_type || "Image"} · ${image.file_size || "size unavailable"} bytes`}</figcaption></figure>)}</div>
            </details>}
          </li>)}</ol>}
        </section>
      </aside>}
    </div>

    <section className="category-admin farmer-queue"><div className="section-heading"><div><h2>Product categories</h2><p className="muted">Manage the live hierarchy and the safe, typed fields farmers may use.</p></div><button className="primary-button" onClick={() => startCategory()}>Add category</button></div>
      {categoryDraft && <form className="category-editor farmer-form-section" onSubmit={saveCategory}>
        <h3>{categoryEditing ? "Edit category" : "Create category"}</h3>
        <div className="farmer-fields-grid">
          <label className="farmer-field">Name *<input value={categoryDraft.name} maxLength="80" required onChange={event => setCategoryDraft({...categoryDraft,name:event.target.value})} /></label>
          <label className="farmer-field">Parent category<select value={categoryDraft.parent_id} onChange={event => setCategoryDraft({...categoryDraft,parent_id:event.target.value})}><option value="">Top-level category</option>{categories.filter(category=>category.active&&category.id!==categoryEditing).map(category=><option key={category.id} value={category.id}>{"— ".repeat(category.depth||0)}{category.name}</option>)}</select></label>
          <label className="farmer-field">Display order<input type="number" min="0" max="100000" value={categoryDraft.display_order} onChange={event=>setCategoryDraft({...categoryDraft,display_order:event.target.value})}/></label>
          <label className="farmer-field">Description<textarea maxLength="500" rows="2" value={categoryDraft.description} onChange={event=>setCategoryDraft({...categoryDraft,description:event.target.value})}/></label>
        </div>
        <fieldset className="category-attributes"><legend>Category-specific attributes</legend>
          {categoryDraft.attribute_schema.map((field,index)=><div className="attribute-definition" key={`${index}-${field.key}`}>
            <label>Key<input value={field.key} maxLength="48" onChange={event=>setCategoryDraft({...categoryDraft,attribute_schema:categoryDraft.attribute_schema.map((item,i)=>i===index?{...item,key:event.target.value}:item)})}/></label>
            <label>Label<input value={field.label} maxLength="80" onChange={event=>setCategoryDraft({...categoryDraft,attribute_schema:categoryDraft.attribute_schema.map((item,i)=>i===index?{...item,label:event.target.value}:item)})}/></label>
            <label>Type<select value={field.type} onChange={event=>setCategoryDraft({...categoryDraft,attribute_schema:categoryDraft.attribute_schema.map((item,i)=>i===index?{key:item.key,label:item.label,type:event.target.value,required:item.required,...(["select","multiselect"].includes(event.target.value)?{options:item.options||[""]}:{}),...(event.target.value==="number"?{min:item.min,max:item.max,unit:item.unit}:{})}:item)})}>{["text","number","boolean","date","select","multiselect"].map(type=><option key={type}>{type}</option>)}</select></label>
            <label>Unit<input value={field.unit||""} maxLength="24" onChange={event=>setCategoryDraft({...categoryDraft,attribute_schema:categoryDraft.attribute_schema.map((item,i)=>i===index?{...item,unit:event.target.value}:item)})}/></label>
            {(field.type==="select"||field.type==="multiselect")&&<label className="attribute-options">Allowed values (comma-separated)<input value={(field.options||[]).join(", ")} onChange={event=>setCategoryDraft({...categoryDraft,attribute_schema:categoryDraft.attribute_schema.map((item,i)=>i===index?{...item,options:event.target.value.split(",").map(value=>value.trim()).filter(Boolean)}:item)})}/></label>}
            {field.type==="number"&&<><label>Minimum<input type="number" value={field.min??""} onChange={event=>setCategoryDraft({...categoryDraft,attribute_schema:categoryDraft.attribute_schema.map((item,i)=>i===index?{...item,min:event.target.value===""?undefined:Number(event.target.value)}:item)})}/></label><label>Maximum<input type="number" value={field.max??""} onChange={event=>setCategoryDraft({...categoryDraft,attribute_schema:categoryDraft.attribute_schema.map((item,i)=>i===index?{...item,max:event.target.value===""?undefined:Number(event.target.value)}:item)})}/></label></>}
            <label>Help text<input value={field.description||""} maxLength="240" onChange={event=>setCategoryDraft({...categoryDraft,attribute_schema:categoryDraft.attribute_schema.map((item,i)=>i===index?{...item,description:event.target.value}:item)})}/></label>
            <label className="attribute-required"><input type="checkbox" checked={Boolean(field.required)} onChange={event=>setCategoryDraft({...categoryDraft,attribute_schema:categoryDraft.attribute_schema.map((item,i)=>i===index?{...item,required:event.target.checked}:item)})}/> Required</label>
            <button type="button" className="danger-button" onClick={()=>setCategoryDraft({...categoryDraft,attribute_schema:categoryDraft.attribute_schema.filter((_,i)=>i!==index)})}>Remove field</button>
          </div>)}
          <button type="button" className="secondary-button" disabled={categoryDraft.attribute_schema.length>=32} onClick={()=>setCategoryDraft({...categoryDraft,attribute_schema:[...categoryDraft.attribute_schema,{key:"",label:"",type:"text",required:false}]})}>Add attribute</button>
        </fieldset>
        {categoryEditing&&<label className="image-rights-confirmation"><input type="checkbox" checked={categoryDraft.active} onChange={event=>setCategoryDraft({...categoryDraft,active:event.target.checked})}/> Category active for farmer listings</label>}
        <div className="farmer-form-actions"><button className="primary-button">Save category</button><button type="button" className="secondary-button" onClick={()=>{setCategoryDraft(null);setCategoryEditing(null);}}>Cancel</button></div>
      </form>}
      {categories.map(category => <div className="category-row" key={category.id}><span>{"— ".repeat(category.depth||0)}<strong>{category.name}</strong><small>{pluralize(category.product_count, "product")} · {pluralize(category.child_count, "child category", "child categories")}</small></span><span className="muted">{category.active ? "Active" : "Inactive"}</span><div className="action-cell"><button className="secondary-button" onClick={()=>startCategory(category)}>Edit</button><button className="secondary-button" onClick={()=>moveCategory(category,-1)} aria-label={`Move ${category.name} earlier`}>Earlier</button><button className="secondary-button" onClick={()=>moveCategory(category,1)} aria-label={`Move ${category.name} later`}>Later</button><button className="secondary-button" onClick={()=>toggleCategory(category)}>{category.active ? "Deactivate" : "Activate"}</button><button className="danger-button" disabled={Boolean(category.product_count||category.child_count)} onClick={()=>deleteCategory(category)}>Delete</button></div></div>)}
    </section>

    <section className="category-admin farmer-queue"><h2>Licensed product photography</h2>
      <p className="muted">Searches use the optional server-side Pexels API credential. Selected photos retain provider asset, creator, source and licence metadata.</p>
      <p><a href="https://www.pexels.com/" target="_blank" rel="noopener noreferrer">Photos provided by Pexels</a></p>
      <form className="inline-category-form" onSubmit={searchImages}><label>Search licensed photographs<input value={pexelsQuery} minLength="2" maxLength="100" onChange={event=>setPexelsQuery(event.target.value)} placeholder="e.g. ripe mangoes" required /></label><label>Category for category image<select value={categoryImageTarget} onChange={event=>setCategoryImageTarget(event.target.value)}><option value="">Choose category</option>{categories.map(category=><option key={category.id} value={category.id}>{category.name}</option>)}</select></label><button className="secondary-button">Search Pexels</button></form>
      {!selected&&<p className="muted">Inspect a product first to attach a selected photograph to its listing.</p>}
      {pexelsResults.length>0&&<div className="admin-image-gallery">{pexelsResults.map(photo=><figure key={photo.id}><img className="admin-product-image" src={photo.imageUrl} alt={photo.alt||"Pexels search result"} loading="lazy"/><ImageAttribution image={{...photo,provider:"pexels",source_url:photo.sourceUrl}} compact/><div className="action-cell">{selected&&<button className="secondary-button" onClick={()=>selectProviderImage(photo,"product")}>Attach to {selected.name}</button>}{categoryImageTarget&&<button className="secondary-button" onClick={()=>selectProviderImage(photo,"category")}>Set category image</button>}</div></figure>)}</div>}
      {categories.filter(category=>category.image).map(category=><div className="category-row" key={`image-${category.id}`}><span>{category.name}<ImageAttribution image={category.image} compact/></span><img className="category-thumbnail" src={category.image.url} alt={`${category.name} category photograph`} onError={event=>{event.currentTarget.src="/images/fallback.svg"}}/><button className="danger-button" onClick={()=>removeCategoryImage(category)}>Remove category image</button></div>)}
    </section>

    <section className="category-admin farmer-queue"><div className="section-heading"><div><h2>Image rights and source inventory</h2><p className="muted">Farmer attestations are not independent licence verification; approve only when the evidence and attribution are reviewed.</p></div><label>Upload status<select value={imageStatus} onChange={event=>{setImageStatus(event.target.value);setImageOffset(0);}}><option value="">All upload statuses</option><option value="farmer_attested">Farmer attested</option><option value="admin_verified">Admin verified</option><option value="legacy_unverified">Legacy unverified</option><option value="rejected">Rejected</option></select></label></div>
      {imageSources.uploads?.map(image=><article className="image-source-row" key={`upload-${image.id}`}><div><ProtectedProductImage image={image} className="source-thumbnail" alt={`Product image for ${image.product_name}`} onError={event=>{event.currentTarget.src="/images/fallback.svg"}}/><strong>{image.product_name}</strong><span>{image.source_type} · {image.rights_status}</span><small>Submitted by {image.uploader_name||"unknown"} · {image.rights_asserted_at||"date unavailable"}</small></div><div className="farmer-fields-grid"><label className="farmer-field">Source URL<input value={rightsDrafts[image.id]?.source_url??image.rights_source_url??""} onChange={event=>setRightsDrafts({...rightsDrafts,[image.id]:{...rightsDrafts[image.id],source_url:event.target.value}})}/></label><label className="farmer-field">Licence name<input value={rightsDrafts[image.id]?.license_name??image.rights_license_name??""} onChange={event=>setRightsDrafts({...rightsDrafts,[image.id]:{...rightsDrafts[image.id],license_name:event.target.value}})}/></label><label className="farmer-field">Licence URL<input value={rightsDrafts[image.id]?.license_url??image.rights_license_url??""} onChange={event=>setRightsDrafts({...rightsDrafts,[image.id]:{...rightsDrafts[image.id],license_url:event.target.value}})}/></label><label className="farmer-field">Attribution text<input value={rightsDrafts[image.id]?.attribution_text??image.rights_attribution_text??""} onChange={event=>setRightsDrafts({...rightsDrafts,[image.id]:{...rightsDrafts[image.id],attribution_text:event.target.value}})}/></label></div><div className="action-cell"><button className="primary-button" onClick={()=>decideImageRights(image,"admin_verified")}>Verify rights</button><button className="danger-button" onClick={()=>decideImageRights(image,"rejected")}>Reject</button></div></article>)}
      {imageSources.provider_images?.map(image=><article className="image-source-row" key={`provider-${image.id}`}><div><img className="source-thumbnail" src={image.image_url} alt={`${image.product_name||image.category_name||"Product"} provider image`} onError={event=>{event.currentTarget.src="/images/fallback.svg"}}/><strong>{image.product_name||image.category_name||"Unassigned category image"}</strong><span>{image.provider} · {image.creator||"creator not recorded"}</span><small>{image.license_name||"Licence not recorded"} · Retrieved {image.retrieved_at||"date unavailable"}</small><ImageAttribution image={image} compact/></div><div className="action-cell">{image.source_url&&<a href={image.source_url} target="_blank" rel="noopener noreferrer">Original source</a>}{image.license_url&&<a href={image.license_url} target="_blank" rel="noopener noreferrer">Licence</a>}</div></article>)}
      <div className="farmer-pagination"><span>Image inventory page {Math.floor(imageOffset/50)+1}</span><button className="secondary-button" disabled={imageOffset===0} onClick={()=>setImageOffset(Math.max(0,imageOffset-50))}>Previous</button><button className="secondary-button" disabled={(imageSources.uploads?.length||0)<50&&(imageSources.provider_images?.length||0)<50} onClick={()=>setImageOffset(imageOffset+50)}>Next</button></div>
    </section>
  </section>;
}
