import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { API_BASE, getCatalogue, getCatalogueCategories } from "./api.js";
import { catalogueImageUrl } from "./imageUrlModel.js";
import ImageAttribution from "./ImageAttribution.jsx";

const PAGE_SIZE = 24;

function currentOrigin() {
  return typeof window !== "undefined" ? window.location.origin : undefined;
}

function pageNumbers(page, totalPages) {
  if (totalPages <= 7) return Array.from({ length: totalPages }, (_, index) => index + 1);
  const pages = [1];
  if (page > 4) pages.push("…");
  for (let value = Math.max(2, page - 2); value <= Math.min(totalPages - 1, page + 2); value += 1) pages.push(value);
  if (page < totalPages - 3) pages.push("…");
  pages.push(totalPages);
  return pages;
}

export default function Catalogue() {
  const [searchParams, setSearchParams] = useSearchParams();
  const q = searchParams.get("q") || "";
  const category = searchParams.get("category") || "";
  const page = Math.max(1, Number.parseInt(searchParams.get("page") || "1", 10) || 1);
  const [queryInput, setQueryInput] = useState(q);
  const [categories, setCategories] = useState([]);
  const [result, setResult] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);

  useEffect(() => { setQueryInput(q); }, [q]);

  useEffect(() => {
    let active = true;
    getCatalogueCategories()
      .then((data) => { if (active) setCategories(Array.isArray(data.categories) ? data.categories : []); })
      .catch(() => { if (active) setCategories([]); });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    setLoading(true);
    setError("");
    getCatalogue({ q, category, limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE }, { signal: controller.signal })
      .then((data) => {
        if (!active) return;
        setResult(data);
        setLoading(false);
      })
      .catch((requestError) => {
        if (!active || requestError?.name === "AbortError") return;
        setError(requestError?.message || "Unable to load the crop catalogue");
        setLoading(false);
      });
    return () => { active = false; controller.abort(); };
  }, [q, category, page, retry]);

  function applyFilters(next = {}) {
    const nextQ = next.q === undefined ? queryInput.trim() : next.q;
    const nextCategory = next.category === undefined ? category : next.category;
    const nextPage = next.page || 1;
    const params = new URLSearchParams();
    if (nextQ) params.set("q", nextQ);
    if (nextCategory) params.set("category", nextCategory);
    if (nextPage > 1) params.set("page", String(nextPage));
    setSearchParams(params);
  }

  const products = result?.products || [];
  const total = result?.total || 0;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const hasFilters = Boolean(q || category);
  const categoryName = categories.find((item) => item.slug === category)?.name || "";

  return <section className="store-page catalogue-page">
    <div className="store-heading">
      <div>
        <p className="eyebrow">Agricultural Product Guide</p>
        <h1>Crop Catalogue</h1>
        <p>Browse crop types and product characteristics for the Indian market. Farmer offers, prices and stock appear only on product pages when eligible farmer listings are linked.</p>
      </div>
      <div className="store-shortcuts">
        <Link className="button-link" to="/marketplace">Shop farmer offers</Link>
      </div>
    </div>

    <form className="market-toolbar" onSubmit={(event) => { event.preventDefault(); applyFilters(); }} aria-label="Catalogue search and filters">
      <label className="market-search-field" htmlFor="catalogue-search">Search catalogue
        <input id="catalogue-search" type="search" value={queryInput} onChange={(event) => setQueryInput(event.target.value)} placeholder="Tomato, millet, turmeric, cotton…" maxLength="100" />
      </label>
      <label>Category
        <select value={category} onChange={(event) => applyFilters({ category: event.target.value, q: queryInput.trim() })}>
          <option value="">All categories</option>
          {categories.map((item) => <option key={item.slug} value={item.slug}>{item.name} ({item.count})</option>)}
        </select>
      </label>
      <button className="primary-button market-submit" type="submit">Search catalogue</button>
      {hasFilters && <button className="secondary-button market-submit" type="button" onClick={() => { setQueryInput(""); applyFilters({ q: "", category: "", page: 1 }); }}>Clear filters</button>}
    </form>

    <div className="category-strip-wrap">
      <nav className="category-strip" aria-label="Browse catalogue categories">
        <button type="button" className={`category-chip${category === "" ? " is-active" : ""}`} aria-pressed={category === ""} onClick={() => applyFilters({ category: "", page: 1 })}>All catalogue products</button>
        {categories.map((item) => <button type="button" key={item.slug} className={`category-chip${category === item.slug ? " is-active" : ""}`} aria-pressed={category === item.slug} onClick={() => applyFilters({ category: item.slug, page: 1 })}>{item.name} ({item.count})</button>)}
      </nav>
      <span className="category-strip-hint" aria-hidden="true">Swipe →</span>
    </div>

    <div className="market-results-heading">
      <div>
        <h2>{hasFilters ? "Matching catalogue products" : "Product types"}</h2>
        <p className="market-result-count" aria-live="polite">{loading ? "Loading catalogue…" : `${total} product type${total === 1 ? "" : "s"}${q ? ` for “${q}”` : ""}${categoryName ? ` in ${categoryName}` : ""}`}</p>
      </div>
    </div>

    {error && <p className="state-error" role="alert">{error} <button type="button" onClick={() => setRetry((value) => value + 1)}>Retry</button></p>}
    {loading && !error && <p className="page-state" role="status">Loading catalogue…</p>}
    {!loading && !error && products.length === 0 && <div className="empty-state marketplace-empty" role="status">
      <h2>No catalogue products match these filters</h2>
      <p>Try a different crop name or category. The catalogue covers vegetables, fruits, grains, pulses, spices, oilseeds, plantation crops and other farm products.</p>
      {hasFilters && <button type="button" className="text-button" onClick={() => { setQueryInput(""); applyFilters({ q: "", category: "", page: 1 }); }}>Clear filters</button>}
    </div>}
    {!loading && !error && products.length > 0 && <>
      <div className="catalogue-grid">{products.map((product) => <article className="catalogue-card" key={product.slug}>
        <Link className="catalogue-card-image-link" to={`/catalogue/${product.slug}`} aria-label={`Read the product guide for ${product.name}`}>
          {product.image
            ? <img className="catalogue-card-image" src={catalogueImageUrl(product.image.url, API_BASE, currentOrigin())} alt={product.name} loading="lazy" decoding="async" />
            : <span className="catalogue-card-no-image">No verified photograph yet</span>}
        </Link>
        <div className="catalogue-card-content">
          <p className="catalogue-meta">{product.category} · {product.subcategory}</p>
          <h2><Link className="product-title-link" to={`/catalogue/${product.slug}`}>{product.name}</Link></h2>
          <p className="catalogue-card-description">{product.description}</p>
          <p className={`catalogue-availability${Number(product.available_offer_count) > 0 ? " is-available" : " is-unavailable"}`}>{Number(product.available_offer_count) > 0 ? `Available from ${product.available_offer_count} farmer${Number(product.available_offer_count) === 1 ? "" : "s"}` : "No farmers currently have this product available."}</p>
          <Link className="product-details-link" to={`/catalogue/${product.slug}`}>Product guide <span aria-hidden="true">→</span></Link>
          {product.image && <ImageAttribution image={product.image} compact />}
        </div>
      </article>)}</div>
      {totalPages > 1 && <nav className="farmer-pagination" aria-label="Catalogue product pages">
        <span aria-live="polite">Page {page} of {totalPages} · {total} product types</span>
        <div className="pagination-controls">
          <button className="secondary-button" type="button" disabled={page <= 1} onClick={() => applyFilters({ page: page - 1 })}>Previous</button>
          {pageNumbers(page, totalPages).map((entry, index) => typeof entry === "number"
            ? <button key={entry} type="button" className={`pagination-page${entry === page ? " is-current" : ""}`} aria-current={entry === page ? "page" : undefined} aria-label={`Page ${entry}`} onClick={() => applyFilters({ page: entry })}>{entry}</button>
            : <span key={`ellipsis-${index}`} className="pagination-ellipsis" aria-hidden="true">…</span>)}
          <button className="secondary-button" type="button" disabled={page >= totalPages} onClick={() => applyFilters({ page: page + 1 })}>Next</button>
        </div>
      </nav>}
    </>}
  </section>;
}
