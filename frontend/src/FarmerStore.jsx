import { useContext, useEffect, useMemo, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { AuthContext } from "./authContext";
import { getProducts, getProductCategories } from "./api";
import ProductCard from "./components/ProductCard";
import { MarketplaceHighlights } from "./MarketplaceExperience";
import CustomerHome from "./CustomerHome";
import SearchAutocomplete from "./SearchAutocomplete";
import { addCartLine, captureAddSource, flyToCart, validateOfferForCart } from "./cartFeedback";
import { cartCount as countCartItems } from "./offlineModel.js";
import {
  MARKETPLACE_PAGE_SIZE,
  activeMarketplaceFilterCount,
  buildMarketplaceSearch,
  defaultMarketplaceFilters,
  marketplaceRequestParams,
  parseMarketplaceSearch
} from "./marketplaceDiscovery";

export default function FarmerStore({ cart, setCart }) {
  const auth = useContext(AuthContext);
  const user = auth?.user ?? null;
  const navigate = useNavigate();
  const location = useLocation();
  const searchString = location.search || "";
  const parsed = useMemo(() => parseMarketplaceSearch(searchString), [searchString]);
  const appliedFilters = parsed.filters;
  const page = parsed.page;

  const [categories, setCategories] = useState([]);
  const [categoriesLoaded, setCategoriesLoaded] = useState(false);
  const [result, setResult] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [retryToken, setRetryToken] = useState(0);
  const [filters, setFilters] = useState(() => parsed.filters);
  const [noticeState, setNoticeState] = useState(null);
  const [searchCloseSignal, setSearchCloseSignal] = useState(0);

  const selectedCategory = categories.find(category => Number(category.id) === Number(filters.category));
  const attributeSchema = selectedCategory?.effective_attribute_schema || [];
  const topLevelCategories = categories.filter(category => Number(category.depth || 0) === 0);
  const activeTopLevelCategory = selectedCategory ? findTopLevelCategory(selectedCategory, categories) : null;
  const appliedFilterCount = activeMarketplaceFilterCount(appliedFilters);
  const advancedFilterCount = [filters.minPrice, filters.maxPrice, filters.availability, filters.farmer,
    ...Object.values(filters.attributes || {})].filter(value => (Array.isArray(value) ? value.length > 0 : value !== "" && value !== undefined && value !== null)).length;
  const hasAppliedFilters = appliedFilterCount > 0;

  const activeResult = result?.key === parsed.signature ? result : null;
  const currentProducts = activeResult?.products || [];
  const total = activeResult?.total || 0;
  const totalPages = activeResult?.totalPages || 0;
  const hasNextPage = activeResult ? (activeResult.hasMore || page < totalPages) : false;
  const limit = activeResult?.limit || MARKETPLACE_PAGE_SIZE;
  const resultStart = total === 0 ? 0 : (page - 1) * limit + 1;
  const resultEnd = Math.min((page - 1) * limit + currentProducts.length, total);
  const showingLoading = loading || (!error && !activeResult);
  const noticeText = parsed.notice || (noticeState?.signature === parsed.signature ? noticeState.message : "");
  const cartCount = countCartItems(cart);

  useEffect(() => {
    let active = true;
    getProductCategories().then(data => {
      if (!active) return;
      setCategories(data.categories || []);
      setCategoriesLoaded(true);
    }).catch(() => {});
    return () => { active = false; };
  }, []);

  useEffect(() => {
    setFilters(appliedFilters);
  }, [appliedFilters]);

  useEffect(() => {
    if (!parsed.needsReplace) return;
    if (parsed.notice) setNoticeState({ signature: parsed.signature, message: parsed.notice });
    navigate({ pathname: location.pathname, search: parsed.search }, { replace: true });
  }, [parsed, location.pathname, navigate]);

  useEffect(() => {
    if (!location.state?.focusSearch) return undefined;
    const timer = window.setTimeout(() => {
      document.getElementById("market-search")?.focus();
      navigate({ pathname: location.pathname, search: location.search }, { replace: true, state: null });
    }, 80);
    return () => window.clearTimeout(timer);
  }, [location.state, location.pathname, location.search, navigate]);

  useEffect(() => {
    if (!categoriesLoaded || !appliedFilters.category) return;
    if (categories.some(category => String(category.id) === appliedFilters.category)) return;
    const next = buildMarketplaceSearch({ ...appliedFilters, category: "", attributes: {} }, 1);
    setNoticeState({ signature: next.signature, message: "That category is no longer available. Showing all categories." });
    navigate({ pathname: location.pathname, search: next.search }, { replace: true });
  }, [categoriesLoaded, categories, appliedFilters, location.pathname, navigate]);

  useEffect(() => {
    const controller = new AbortController();
    const key = parsed.signature;
    setLoading(true);
    setError("");
    getProducts(marketplaceRequestParams(appliedFilters, page), { signal: controller.signal }).then(data => {
      if (controller.signal.aborted) return;
      const list = Array.isArray(data) ? data : Array.isArray(data?.products) ? data.products : [];
      const responseTotal = Array.isArray(data) ? data.length : Math.max(0, Number(data?.total) || 0);
      const serverTotalPages = Array.isArray(data) ? Math.ceil(responseTotal / MARKETPLACE_PAGE_SIZE) : Math.max(0, Number(data?.totalPages ?? Math.ceil(responseTotal / MARKETPLACE_PAGE_SIZE)) || 0);
      const maxPage = Math.max(1, serverTotalPages);
      if (page > maxPage) {
        const next = buildMarketplaceSearch(appliedFilters, maxPage);
        setNoticeState({
          signature: next.signature,
          message: responseTotal === 0 ? "No products match these filters." : `That page is no longer available. Showing page ${maxPage} of ${serverTotalPages}.`
        });
        navigate({ pathname: location.pathname, search: next.search }, { replace: true });
        return;
      }
      setResult({
        key,
        products: list,
        total: responseTotal,
        totalPages: serverTotalPages,
        hasMore: Boolean(data?.hasMore),
        limit: Number(data?.limit) || MARKETPLACE_PAGE_SIZE
      });
      setLoading(false);
    }).catch(requestError => {
      if (controller.signal.aborted || requestError?.name === "AbortError") return;
      setError(requestError.message || "Unable to load products");
      setLoading(false);
    });
    return () => controller.abort();
  }, [appliedFilters, page, parsed.signature, retryToken, location.pathname, navigate]);

  function navigateTo(next, { replace = false } = {}) {
    if (next.signature === parsed.signature) {
      setNoticeState(next.notice ? { signature: next.signature, message: next.notice } : null);
      return;
    }
    setNoticeState(next.notice ? { signature: next.signature, message: next.notice } : null);
    navigate({ pathname: location.pathname, search: next.search }, { replace });
  }

  function applyFilters(event) {
    event.preventDefault();
    setSearchCloseSignal(value => value + 1);
    navigateTo(buildMarketplaceSearch(filters, 1));
  }

  function setFilter(name, value) {
    setFilters(current => ({ ...current, [name]: value }));
  }

  function chooseCategory(value) {
    const next = { ...filters, category: value, attributes: {} };
    setFilters(next);
    navigateTo(buildMarketplaceSearch(next, 1));
  }

  function chooseSort(value) {
    const next = { ...filters, sort: value };
    setFilters(next);
    navigateTo(buildMarketplaceSearch(next, 1));
  }

  function chooseSuggestion(item) {
    let next = { ...filters, attributes: {} };
    if (item.kind === "category") next = { ...next, q: "", category: String(item.id) };
    else if (item.kind === "farmer") next = { ...next, q: "", farmer: item.label };
    else next = { ...next, q: item.label };
    setFilters(next);
    navigateTo(buildMarketplaceSearch(next, 1));
  }

  function clearFilters() {
    const next = defaultMarketplaceFilters();
    setFilters(next);
    navigateTo(buildMarketplaceSearch(next, 1));
  }

  function removeFilter(name, attributeKey) {
    let next;
    if (name === "attribute") {
      const nextAttributes = { ...(appliedFilters.attributes || {}) };
      delete nextAttributes[attributeKey];
      next = { ...appliedFilters, attributes: nextAttributes };
    } else if (name === "category") {
      next = { ...appliedFilters, category: "", attributes: {} };
    } else {
      next = { ...appliedFilters, [name]: "" };
    }
    setFilters(next);
    navigateTo(buildMarketplaceSearch(next, 1));
  }

  const activeFilterChips = [];
  if (appliedFilters.q) activeFilterChips.push({ key: "q", label: `Search: "${appliedFilters.q}"`, onRemove: () => removeFilter("q") });
  if (appliedFilters.category) {
    const cat = categories.find(item => String(item.id) === String(appliedFilters.category));
    activeFilterChips.push({ key: "category", label: `Category: ${cat?.name || appliedFilters.category}`, onRemove: () => removeFilter("category") });
  }
  if (appliedFilters.minPrice !== "") activeFilterChips.push({ key: "minPrice", label: `Min: ₹${appliedFilters.minPrice}`, onRemove: () => removeFilter("minPrice") });
  if (appliedFilters.maxPrice !== "") activeFilterChips.push({ key: "maxPrice", label: `Max: ₹${appliedFilters.maxPrice}`, onRemove: () => removeFilter("maxPrice") });
  if (appliedFilters.availability === "available") activeFilterChips.push({ key: "availability", label: "Available only", onRemove: () => removeFilter("availability") });
  if (appliedFilters.farmer) activeFilterChips.push({ key: "farmer", label: `Farmer: ${appliedFilters.farmer}`, onRemove: () => removeFilter("farmer") });
  Object.entries(appliedFilters.attributes || {}).forEach(([key, value]) => {
    const text = Array.isArray(value) ? value.join(", ") : String(value);
    if (text) activeFilterChips.push({ key: `attr:${key}`, label: `${key}: ${text}`, onRemove: () => removeFilter("attribute", key) });
  });

  function pageNumbers(current, totalCount) {
    if (totalCount <= 7) return Array.from({ length: totalCount }, (_, i) => i + 1);
    const items = [1];
    const start = Math.max(2, current - 1);
    const end = Math.min(totalCount - 1, current + 1);
    if (start > 2) items.push("ellipsis-start");
    for (let i = start; i <= end; i += 1) items.push(i);
    if (end < totalCount - 1) items.push("ellipsis-end");
    items.push(totalCount);
    return items;
  }

  function goToPage(nextPage) {
    navigateTo(buildMarketplaceSearch(appliedFilters, nextPage));
  }

  function retry() {
    setError("");
    setLoading(true);
    setRetryToken(value => value + 1);
  }

  async function addToCart(product, options = {}) {
    if (!user) { navigate(`/login?returnTo=${encodeURIComponent(window.location.pathname + window.location.search)}`); return false; }
    const source = captureAddSource(options.source);
    const offer = await validateOfferForCart(product, cart);
    setCart(current => addCartLine(current, offer));
    flyToCart(source, offer);
  }

  function updateAttribute(key, value) {
    setFilters(current => ({ ...current, attributes: { ...current.attributes, [key]: value } }));
  }

  const resultText = showingLoading
    ? activeResult ? "Updating products…" : "Loading products…"
    : error
      ? "Products could not be loaded."
      : currentProducts.length > 0
        ? `Showing ${resultStart}–${resultEnd} of ${total} available product${total === 1 ? "" : "s"}`
        : hasAppliedFilters
          ? "No matching products"
          : "No products available yet";

  const isCustomer = user?.role === "customer";

  return <>
    <section className="store-page" aria-busy={showingLoading}>
    {isCustomer && <CustomerHome user={user} />}
    <div className="store-heading">
      <div>
        <p className="eyebrow">From Our Farms, Fresh to You.</p>
        <h1>Fresh From Farms, Straight to Your Home.</h1>
        <p>Shop fresh products directly from local farmers with transparent prices and convenient delivery options, backed by clear product and grower information.</p>
      </div>
      <div className="store-shortcuts">
        <Link className="button-link" to="/cart">View cart ({cartCount})</Link>
        <Link to="/catalogue">Browse crop catalogue</Link>
        <Link to="/wishlist">Wishlist</Link>
        <Link to="/recently-viewed">Recently viewed</Link>
      </div>
    </div>
    <form className="market-toolbar" onSubmit={applyFilters} aria-label="Marketplace search and filters">
      <label className="market-search-field" htmlFor="market-search">Search products<SearchAutocomplete value={filters.q} onChange={value => setFilter("q", value)} onChoose={chooseSuggestion} closeSignal={searchCloseSignal} /></label>
      <label>Category<select value={filters.category} onChange={event => chooseCategory(event.target.value)}><option value="">All categories</option>{categories.map(category => <option key={category.id} value={category.id}>{"– ".repeat(category.depth || 0)}{category.name} ({category.product_count || 0})</option>)}</select></label>
      <label>Sort<select value={filters.sort} onChange={event => chooseSort(event.target.value)}><option value="newest">Newest</option><option value="price_asc">Price: low to high</option><option value="price_desc">Price: high to low</option><option value="name">Name</option></select></label>
      <button className="primary-button market-submit" type="submit">Apply filters</button>
      <details className="market-more-filters">
        <summary>More filters{advancedFilterCount > 0 ? ` (${advancedFilterCount} active)` : ""}</summary>
        <div className="market-filters">
          <label>Min price ₹<input type="number" min="0" max="10000000" step="0.01" value={filters.minPrice} onChange={event => setFilter("minPrice", event.target.value)} /></label>
          <label>Max price ₹<input type="number" min="0" max="10000000" step="0.01" value={filters.maxPrice} onChange={event => setFilter("maxPrice", event.target.value)} /></label>
          <label>Availability<select value={filters.availability} onChange={event => setFilter("availability", event.target.value)}><option value="">All listed products</option><option value="available">Available only</option></select></label>
          <label>Farmer<input value={filters.farmer} onChange={event => setFilter("farmer", event.target.value)} maxLength="80" /></label>
          {attributeSchema.map(field => <label key={field.key}>{field.label}{field.unit ? ` (${field.unit})` : ""}{field.type === "select" ? <select value={filters.attributes[field.key] || ""} onChange={event => updateAttribute(field.key, event.target.value)}><option value="">Any</option>{field.options.map(option => <option key={option}>{option}</option>)}</select> : field.type === "multiselect" ? <select multiple value={filters.attributes[field.key] || []} onChange={event => updateAttribute(field.key, Array.from(event.target.selectedOptions, option => option.value))}>{field.options.map(option => <option key={option}>{option}</option>)}</select> : field.type === "boolean" ? <select value={filters.attributes[field.key] ?? ""} onChange={event => updateAttribute(field.key, event.target.value)}><option value="">Any</option><option value="true">Yes</option><option value="false">No</option></select> : <input type={field.type === "number" ? "number" : field.type === "date" ? "date" : "text"} value={filters.attributes[field.key] || ""} onChange={event => updateAttribute(field.key, event.target.value)} maxLength="200" />}</label>)}
        </div>
      </details>
    </form>
    <div className="category-strip-wrap">
      <nav className="category-strip" aria-label="Browse product categories">
        <button type="button" className={`category-chip${filters.category === "" ? " is-active" : ""}`} aria-pressed={filters.category === ""} onClick={() => chooseCategory("")}>All products</button>
        {topLevelCategories.map(category => <button type="button" key={category.id} className={`category-chip${Number(activeTopLevelCategory) === Number(category.id) ? " is-active" : ""}`} aria-pressed={Number(activeTopLevelCategory) === Number(category.id)} onClick={() => chooseCategory(String(category.id))}>{category.name}</button>)}
      </nav>
      <span className="category-strip-hint" aria-hidden="true">Swipe →</span>
    </div>
    <div className="market-results-heading">
      <div>
        <h2>{hasAppliedFilters ? "Matching products" : "Fresh listings"}</h2>
        <p className="market-result-count" aria-live="polite">{resultText}</p>
      </div>
      {hasAppliedFilters && <button type="button" className="text-button" onClick={clearFilters}>Clear all filters</button>}
    </div>
    {activeFilterChips.length > 0 && (
      <div className="active-filter-chips" role="group" aria-label="Active filters">
        {activeFilterChips.map(chip => (
          <button
            key={chip.key}
            type="button"
            className="active-filter-chip"
            aria-label={`Remove filter ${chip.label}`}
            onClick={chip.onRemove}>
            <span>{chip.label}</span>
            <span aria-hidden="true">×</span>
          </button>
        ))}
      </div>
    )}
    {noticeText && <p className="marketplace-notice" role="status">{noticeText}</p>}
    {showingLoading && <><div className="product-grid product-grid-skeleton" aria-hidden="true">{Array.from({ length: 8 }, (_, index) => <div className="product-skeleton" key={index}><span className="product-skeleton-image" /><span className="product-skeleton-line" /><span className="product-skeleton-line product-skeleton-line-short" /><span className="product-skeleton-line product-skeleton-line-price" /></div>)}</div><p className="sr-only" role="status">{activeResult ? "Updating products…" : "Loading products…"}</p></>}
    {!showingLoading && error && <p className="state-error" role="alert">{error} <button type="button" onClick={retry}>Retry</button></p>}
    {!showingLoading && !error && currentProducts.length === 0 && <div className="empty-state marketplace-empty" role="status">
      <h2>{hasAppliedFilters ? "No products match these filters" : "No products are available yet"}</h2>
      <p>{hasAppliedFilters ? "Try a different search term, category or price range." : "Approved, in-stock listings from verified farmers will appear here as soon as they are published."}</p>
      {hasAppliedFilters ? <button type="button" className="text-button" onClick={clearFilters}>Clear filters</button> : <Link className="button-link" to="/farmer-application">Apply to sell</Link>}
    </div>}
    {!showingLoading && !error && currentProducts.length > 0 && <>
      <div className="product-grid">{currentProducts.map(product => <ProductCard key={product.id} product={product} onAdd={addToCart} showAttribution />)}</div>
      {totalPages > 1 && <nav className="farmer-pagination" aria-label="Marketplace product pages">
        <span aria-live="polite">Page {page} of {totalPages} · {total} product{total === 1 ? "" : "s"}</span>
        <div className="pagination-controls">
          <button className="secondary-button" type="button" disabled={page <= 1} onClick={() => goToPage(page - 1)}>Previous</button>
          {pageNumbers(page, totalPages).map(entry =>
            typeof entry === "number" ? (
              <button
                key={entry}
                type="button"
                className={`pagination-page${entry === page ? " is-current" : ""}`}
                aria-current={entry === page ? "page" : undefined}
                aria-label={`Page ${entry}`}
                onClick={() => goToPage(entry)}>
                {entry}
              </button>
            ) : (
              <span key={entry} className="pagination-ellipsis" aria-hidden="true">…</span>
            )
          )}
          <button className="secondary-button" type="button" disabled={!hasNextPage || page >= totalPages} onClick={() => goToPage(page + 1)}>Next</button>
        </div>
      </nav>}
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
