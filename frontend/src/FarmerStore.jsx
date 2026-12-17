import { useContext, useEffect, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { AuthContext } from "./authContext";
import { getProducts, getProductCategories } from "./api";
import ProductCard from "./components/ProductCard";
import { MarketplaceHighlights } from "./MarketplaceExperience";
import CustomerHome from "./CustomerHome";
import SearchAutocomplete from "./SearchAutocomplete";
import { addCartLine, captureAddSource, flyToCart, validateOfferForCart } from "./cartFeedback";

const PAGE_SIZE = 12;
const emptyFilters = { q: "", category: "", minPrice: "", maxPrice: "", farmer: "", sort: "newest", attributes: {} };

function buildQuery(filters) {
  const attributeFilters = Object.fromEntries(Object.entries(filters.attributes || {})
    .filter(([, value]) => value !== "" && value !== undefined && value !== null)
    .map(([key, value]) => [`attr_${key}`, Array.isArray(value) ? value.join(",") : value]));
  const plainFilters = { ...filters };
  delete plainFilters.attributes;
  return { ...plainFilters, ...attributeFilters };
}

function activeFilterCount(query) {
  return Object.entries(query).filter(([key, value]) => {
    if (key === "sort" || key === "attributes" || value === "" || value === undefined || value === null) return false;
    return !Array.isArray(value) || value.length > 0;
  }).length;
}

export default function FarmerStore({ cart, setCart }) {
  const auth = useContext(AuthContext);
  const user = auth?.user ?? null;
  const navigate = useNavigate();
  const location = useLocation();
  const [products, setProducts] = useState([]);
  const [categories, setCategories] = useState([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [page, setPage] = useState(0);
  const [filters, setFilters] = useState(emptyFilters);
  const [query, setQuery] = useState(() => buildQuery(emptyFilters));
  const selectedCategory = categories.find(category => Number(category.id) === Number(filters.category));
  const attributeSchema = selectedCategory?.effective_attribute_schema || [];
  const topLevelCategories = categories.filter(category => Number(category.depth || 0) === 0);
  const activeTopLevelCategory = selectedCategory ? findTopLevelCategory(selectedCategory, categories) : null;
  const appliedFilterCount = activeFilterCount(query);
  const advancedFilterCount = Object.entries(query)
    .filter(([key]) => key === "minPrice" || key === "maxPrice" || key === "farmer" || key.startsWith("attr_"))
    .filter(([, value]) => value !== "" && value !== undefined && value !== null && (!Array.isArray(value) || value.length > 0))
    .length;
  const hasAppliedFilters = appliedFilterCount > 0;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const resultStart = total === 0 ? 0 : page * PAGE_SIZE + 1;
  const resultEnd = Math.min(page * PAGE_SIZE + products.length, total);
  const cartCount = cart.reduce((count, item) => count + (Number(item.qty) || 0), 0);

  useEffect(() => {
    let active = true;
    getProductCategories().then(data => active && setCategories(data.categories || [])).catch(() => {});
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (!location.state?.focusSearch) return undefined;
    const timer = window.setTimeout(() => {
      document.getElementById("market-search")?.focus();
      navigate(location.pathname, { replace: true, state: null });
    }, 80);
    return () => window.clearTimeout(timer);
  }, [location.state, location.pathname, navigate]);

  useEffect(() => {
    let active = true;
    getProducts({ ...query, limit: PAGE_SIZE, offset: page * PAGE_SIZE }).then(data => {
      if (!active) return;
      setProducts(Array.isArray(data) ? data : data.products || []);
      setTotal(Array.isArray(data) ? data.length : data.total || 0);
      setError("");
    }).catch(requestError => active && setError(requestError.message || "Unable to load products")).finally(() => active && setLoading(false));
    return () => { active = false; };
  }, [query, page]);

  function loadQuery(nextFilters) {
    setLoading(true);
    setError("");
    setPage(0);
    setQuery(buildQuery(nextFilters));
  }

  function applyFilters(event) {
    event.preventDefault();
    loadQuery(filters);
  }

  function setFilter(name, value) {
    setFilters(current => ({ ...current, [name]: value }));
  }

  function chooseCategory(value) {
    const next = { ...filters, category: value, attributes: {} };
    setFilters(next);
    loadQuery(next);
  }

  function chooseSort(value) {
    const next = { ...filters, sort: value };
    setFilters(next);
    loadQuery(next);
  }

  function chooseSuggestion(item) {
    let next = { ...filters, attributes: {} };
    if (item.kind === "category") next = { ...next, q: "", category: String(item.id) };
    else if (item.kind === "farmer") next = { ...next, q: "", farmer: item.label };
    else next = { ...next, q: item.label };
    setFilters(next);
    loadQuery(next);
  }

  function clearFilters() {
    setFilters(emptyFilters);
    loadQuery(emptyFilters);
  }

  async function addToCart(product, options = {}) {
    if (!user) { navigate(`/login?returnTo=${encodeURIComponent(window.location.pathname + window.location.search)}`); return false; }
    const source = captureAddSource(options.source);
    const offer = await validateOfferForCart(product);
    setCart(current => addCartLine(current, offer));
    flyToCart(source, offer);
  }

  function updateAttribute(key, value) {
    setFilters(current => ({ ...current, attributes: { ...current.attributes, [key]: value } }));
  }

  const resultText = loading
    ? "Updating products…"
    : error
      ? "Products could not be loaded."
      : products.length > 0
        ? `Showing ${resultStart}–${resultEnd} of ${total} available product${total === 1 ? "" : "s"}`
        : hasAppliedFilters
          ? "No matching products"
          : "No products available yet";

  const isCustomer = user?.role === "customer";

  return <>
    <section className="store-page" aria-busy={loading}>
    {isCustomer && <CustomerHome user={user} />}
    <div className="store-heading">
      <div>
        <p className="eyebrow">From Our Farms, Fresh to You.</p>
        <h1>Farmer marketplace</h1>
        <p>Search fresh, available produce from verified growers or browse by category.</p>
      </div>
      <div className="store-shortcuts">
        <Link className="button-link" to="/cart">View cart ({cartCount})</Link>
        <Link to="/wishlist">Wishlist</Link>
        <Link to="/recently-viewed">Recently viewed</Link>
      </div>
    </div>
    <form className="market-toolbar" onSubmit={applyFilters} aria-label="Marketplace search and filters">
      <label className="market-search-field" htmlFor="market-search">Search products<SearchAutocomplete value={filters.q} onChange={value => setFilter("q", value)} onChoose={chooseSuggestion} /></label>
      <label>Category<select value={filters.category} onChange={event => chooseCategory(event.target.value)}><option value="">All categories</option>{categories.map(category => <option key={category.id} value={category.id}>{"– ".repeat(category.depth || 0)}{category.name} ({category.product_count || 0})</option>)}</select></label>
      <label>Sort<select value={filters.sort} onChange={event => chooseSort(event.target.value)}><option value="newest">Newest</option><option value="price_asc">Price: low to high</option><option value="price_desc">Price: high to low</option><option value="name">Name</option></select></label>
      <button className="primary-button market-submit" type="submit">Apply filters</button>
      <details className="market-more-filters">
        <summary>More filters{advancedFilterCount > 0 ? ` (${advancedFilterCount} active)` : ""}</summary>
        <div className="market-filters">
          <label>Min price ₹<input type="number" min="0" step="0.01" value={filters.minPrice} onChange={event => setFilter("minPrice", event.target.value)} /></label>
          <label>Max price ₹<input type="number" min="0" step="0.01" value={filters.maxPrice} onChange={event => setFilter("maxPrice", event.target.value)} /></label>
          <label>Farmer<input value={filters.farmer} onChange={event => setFilter("farmer", event.target.value)} maxLength="80" /></label>
          {attributeSchema.map(field => <label key={field.key}>{field.label}{field.unit ? ` (${field.unit})` : ""}{field.type === "select" ? <select value={filters.attributes[field.key] || ""} onChange={event => updateAttribute(field.key, event.target.value)}><option value="">Any</option>{field.options.map(option => <option key={option}>{option}</option>)}</select> : field.type === "multiselect" ? <select multiple value={filters.attributes[field.key] || []} onChange={event => updateAttribute(field.key, Array.from(event.target.selectedOptions, option => option.value))}>{field.options.map(option => <option key={option}>{option}</option>)}</select> : field.type === "boolean" ? <select value={filters.attributes[field.key] ?? ""} onChange={event => updateAttribute(field.key, event.target.value)}><option value="">Any</option><option value="true">Yes</option><option value="false">No</option></select> : <input type={field.type === "number" ? "number" : field.type === "date" ? "date" : "text"} value={filters.attributes[field.key] || ""} onChange={event => updateAttribute(field.key, event.target.value)} maxLength="200" />}</label>)}
        </div>
      </details>
    </form>
    <nav className="category-strip" aria-label="Browse product categories">
      <button type="button" className={`category-chip${filters.category === "" ? " is-active" : ""}`} aria-pressed={filters.category === ""} onClick={() => chooseCategory("")}>All products</button>
      {topLevelCategories.map(category => <button type="button" key={category.id} className={`category-chip${Number(activeTopLevelCategory) === Number(category.id) ? " is-active" : ""}`} aria-pressed={Number(activeTopLevelCategory) === Number(category.id)} onClick={() => chooseCategory(String(category.id))}>{category.name}</button>)}
    </nav>
    <div className="market-results-heading">
      <div>
        <h2>{hasAppliedFilters ? "Matching products" : "Fresh listings"}</h2>
        <p className="market-result-count" aria-live="polite">{resultText}</p>
      </div>
      {hasAppliedFilters && <button type="button" className="text-button" onClick={clearFilters}>Clear filters</button>}
    </div>
    {loading && <><div className="product-grid product-grid-skeleton" aria-hidden="true">{Array.from({ length: 8 }, (_, index) => <div className="product-skeleton" key={index}><span className="product-skeleton-image" /><span className="product-skeleton-line" /><span className="product-skeleton-line product-skeleton-line-short" /><span className="product-skeleton-line product-skeleton-line-price" /></div>)}</div><p className="sr-only" role="status">Loading products…</p></>}
    {error && <p className="state-error" role="alert">{error} <button type="button" onClick={() => loadQuery(filters)}>Retry</button></p>}
    {!loading && !error && products.length === 0 && <div className="empty-state marketplace-empty" role="status">
      <h2>{hasAppliedFilters ? "No products match these filters" : "No products are available yet"}</h2>
      <p>{hasAppliedFilters ? "Try a different search term, category or price range." : "Approved, in-stock listings from verified farmers will appear here as soon as they are published."}</p>
      {hasAppliedFilters ? <button type="button" className="text-button" onClick={clearFilters}>Clear filters</button> : <Link className="button-link" to="/farmer-application">Apply to sell</Link>}
    </div>}
    {!loading && !error && products.length > 0 && <>
      <div className="product-grid">{products.map(product => <ProductCard key={product.id} product={product} onAdd={addToCart} showAttribution />)}</div>
      {totalPages > 1 && <div className="farmer-pagination">
        <span>Page {page + 1} of {totalPages}</span>
        <button className="secondary-button" type="button" disabled={page === 0} onClick={() => { setLoading(true); setPage(value => value - 1); }}>Previous</button>
        <button className="secondary-button" type="button" disabled={(page + 1) * PAGE_SIZE >= total} onClick={() => { setLoading(true); setPage(value => value + 1); }}>Next</button>
      </div>}
    </>}
    <div className="store-discovery">
      <MarketplaceHighlights onAdd={addToCart} />
    </div>
  </section>
  </>;
}

function findTopLevelCategory(category, categories) {
  let current = category;
  const seen = new Set();
  while (current && current.parent_id !== null && current.parent_id !== undefined) {
    if (seen.has(Number(current.id))) break;
    seen.add(Number(current.id));
    current = categories.find(item => Number(item.id) === Number(current.parent_id));
  }
  return current?.id ?? null;
}
