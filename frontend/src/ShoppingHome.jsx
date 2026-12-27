import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { API_BASE, getShoppingHome, getUnmatchedOffers } from "./api.js";
import { useAuth } from "./useAuth";
import { addCartLine, captureAddSource, flyToCart, validOfferPrice, validateOfferForCart } from "./cartFeedback";
import { FALLBACK_IMAGE, catalogueImageUrl } from "./imageUrlModel.js";
import UiIcon from "./components/UiIcon.jsx";

const PAGE_SIZE = 24;
const UNMATCHED_PAGE_SIZE = 12;

function currentOrigin() {
  return typeof window !== "undefined" ? window.location.origin : undefined;
}

function ShoppingProductImage({ product }) {
  const [failed, setFailed] = useState(false);
  const source = product.image
    ? catalogueImageUrl(product.image.url, API_BASE, currentOrigin())
    : FALLBACK_IMAGE;

  if (!product.image || failed || source === FALLBACK_IMAGE) {
    return <span className="shopping-card-no-image">No verified photograph yet</span>;
  }

  return <img
    className="shopping-card-image"
    src={source}
    alt={product.name}
    loading="lazy"
    decoding="async"
    onError={() => setFailed(true)}
  />;
}

function ShoppingOfferRow({ offer, offerKey, onAdd, onAdded }) {
  const [addState, setAddState] = useState("idle");
  const [addError, setAddError] = useState("");
  const addingRef = useRef(false);
  const addedTimerRef = useRef(null);
  const mountedRef = useRef(true);
  const price = validOfferPrice(offer.price);
  const stock = Math.max(0, Number(offer.quantity) || 0);
  const unit = offer.unit || "kg";
  const available = price !== null && offer.available !== false && stock > 0;
  const adding = addState === "adding";
  const added = addState === "added";

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (addedTimerRef.current) window.clearTimeout(addedTimerRef.current);
    };
  }, []);

  async function handleAdd(event) {
    if (!available || addingRef.current || typeof onAdd !== "function") return;
    addingRef.current = true;
    if (addedTimerRef.current) window.clearTimeout(addedTimerRef.current);
    setAddError("");
    setAddState("adding");
    try {
      const result = await onAdd({ ...offer, id: offer.product_id }, { source: event.currentTarget });
      if (!mountedRef.current) return;
      if (result === false) {
        setAddState("idle");
        return;
      }
      setAddState("added");
      if (typeof onAdded === "function") onAdded(offer?.name || "Item");
      addedTimerRef.current = window.setTimeout(() => {
        if (mountedRef.current) setAddState("idle");
      }, 1400);
    } catch (error) {
      if (!mountedRef.current) return;
      setAddError(error?.message || "Unable to add this offer to cart.");
      setAddState("idle");
    } finally {
      addingRef.current = false;
    }
  }

  if (price === null) return null;

  const stockText = !available
    ? "Out of stock"
    : stock <= 5
      ? `Only ${stock} ${unit} left`
      : `${stock} ${unit} in stock`;
  const addLabel = adding ? "Adding\u2026" : added ? "Added to cart" : "Add to cart";

  return <div className={`shopping-offer${available ? "" : " is-unavailable"}`} data-offer-id={offerKey} data-product-id={offer.product_id} data-price={price}>
    <div className="shopping-offer-details">
      <p className="shopping-offer-price">{"\u20b9"}{price.toFixed(2)} <small>/ {unit}</small></p>
      {(offer.farmer_is_demo || offer.demo || offer.is_demo) && <span className="demo-offer-label">Demo offer · indicative price</span>}
      <p className={`shopping-offer-stock${available && stock <= 5 ? " is-low" : ""}`}>{stockText}</p>
      <p className="shopping-offer-farmer">
        <span>Sold by </span>
        {offer.farmer_public_id
          ? <Link to={`/farmers/${offer.farmer_public_id}`}>{offer.farmer_name || "Farmer"}</Link>
          : <span className="shopping-farmer-name">{offer.farmer_name || "Farmer"}</span>}
        {offer.farmer_location ? <span className="shopping-farmer-location"> · {offer.farmer_location}</span> : null}
        {offer.farmer_is_demo && <span className="demo-farm-badge">Demo</span>}
      </p>
    </div>
    <button
      className={`primary-button add-to-cart-button${adding ? " is-loading" : ""}${added ? " is-added" : ""}`}
      type="button"
      disabled={!available || adding}
      aria-busy={adding}
      aria-label={`Add to cart: ${offer.name || "farmer offer"} from ${offer.farmer_name || "Farmer"}`}
      onClick={handleAdd}
    >
      {adding ? <span className="add-to-cart-spinner" aria-hidden="true" /> : <UiIcon name={added ? "check" : "cart"} />}
      <span>{addLabel}</span>
    </button>
    {addError && <p className="form-error" role="alert">{addError}</p>}
    {added && <span className="sr-only" role="status">Added to cart.</span>}
  </div>;
}

export default function ShoppingHome({ cart, setCart }) {
  const { user } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [products, setProducts] = useState([]);
  const [categories, setCategories] = useState([]);
  const [catalogueTotal, setCatalogueTotal] = useState(0);
  const [total, setTotal] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [nextOffset, setNextOffset] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState("");
  const [error, setError] = useState("");
  const [toast, setToast] = useState("");
  const [unmatchedOffers, setUnmatchedOffers] = useState([]);
  const [unmatchedTotal, setUnmatchedTotal] = useState(0);
  const [unmatchedHasMore, setUnmatchedHasMore] = useState(false);
  const [unmatchedNextCursor, setUnmatchedNextCursor] = useState(null);
  const [unmatchedReloadToken, setUnmatchedReloadToken] = useState(0);
  const [unmatchedLoading, setUnmatchedLoading] = useState(true);
  const [unmatchedLoadingMore, setUnmatchedLoadingMore] = useState(false);
  const [unmatchedError, setUnmatchedError] = useState("");
  const [unmatchedLoadMoreError, setUnmatchedLoadMoreError] = useState("");
  const [retryToken, setRetryToken] = useState(0);
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [category, setCategory] = useState("");
  const requestVersionRef = useRef(0);
  const loadingMoreRef = useRef(false);
  const loadMoreControllerRef = useRef(null);
  const unmatchedRequestVersionRef = useRef(0);
  const unmatchedLoadingMoreRef = useRef(false);
  const unmatchedLoadMoreControllerRef = useRef(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadMoreControllerRef.current?.abort();
      unmatchedLoadMoreControllerRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(query.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    const controller = new AbortController();
    const version = ++requestVersionRef.current;
    loadMoreControllerRef.current?.abort();
    loadMoreControllerRef.current = null;
    loadingMoreRef.current = false;
    setLoadingMore(false);
    setLoading(true);
    setError("");
    setLoadMoreError("");
    getShoppingHome({ q: debouncedQuery, category, limit: PAGE_SIZE, offset: 0 }, { signal: controller.signal })
      .then((result) => {
        if (controller.signal.aborted || version !== requestVersionRef.current) return;
        const incoming = Array.isArray(result?.products) ? result.products : [];
        setProducts(incoming);
        setCategories(Array.isArray(result?.categories) ? result.categories : []);
        setCatalogueTotal(Number(result?.total_catalogue) || 0);
        setTotal(Number(result?.total) || 0);
        setHasMore(Boolean(result?.has_more));
        setNextOffset(Number(result?.offset || 0) + incoming.length);
        setLoading(false);
      })
      .catch((requestError) => {
        if (controller.signal.aborted || requestError?.name === "AbortError" || version !== requestVersionRef.current) return;
        setError(requestError?.message || "Unable to load the shopping home.");
        setLoading(false);
      });
    return () => {
      controller.abort();
    };
  }, [debouncedQuery, category, retryToken]);

  useEffect(() => {
    const controller = new AbortController();
    const version = ++unmatchedRequestVersionRef.current;
    unmatchedLoadMoreControllerRef.current?.abort();
    unmatchedLoadMoreControllerRef.current = null;
    unmatchedLoadingMoreRef.current = false;
    setUnmatchedLoadingMore(false);
    setUnmatchedLoading(true);
    setUnmatchedError("");
    setUnmatchedLoadMoreError("");
    getUnmatchedOffers({ q: debouncedQuery, category, limit: UNMATCHED_PAGE_SIZE }, { signal: controller.signal })
      .then((result) => {
        if (controller.signal.aborted || version !== unmatchedRequestVersionRef.current) return;
        const incoming = Array.isArray(result?.offers) ? result.offers : [];
        setUnmatchedOffers(incoming);
        setUnmatchedTotal(Number(result?.total) || 0);
        setUnmatchedHasMore(Boolean(result?.has_more));
        setUnmatchedNextCursor(result?.next_cursor ?? null);
        setUnmatchedLoading(false);
      })
      .catch((requestError) => {
        if (controller.signal.aborted || requestError?.name === "AbortError" || version !== unmatchedRequestVersionRef.current) return;
        setUnmatchedOffers([]);
        setUnmatchedTotal(0);
        setUnmatchedHasMore(false);
        setUnmatchedError(requestError?.message || "Unable to load unmatched farmer listings.");
        setUnmatchedLoading(false);
      });
    return () => {
      controller.abort();
    };
  }, [debouncedQuery, category, retryToken, unmatchedReloadToken]);

  useEffect(() => {
    if (!location.state?.focusSearch) return undefined;
    const timer = window.setTimeout(() => {
      document.getElementById("market-search")?.focus();
      navigate({ pathname: location.pathname, search: location.search }, { replace: true, state: null });
    }, 80);
    return () => window.clearTimeout(timer);
  }, [location.state, location.pathname, location.search, navigate]);

  const availableProductCount = useMemo(
    () => products.filter((product) => Array.isArray(product.offers) && product.offers.some((offer) => validOfferPrice(offer?.price) !== null)).length,
    [products],
  );
  const hasFilters = Boolean(query.trim() || category);
  const cartCount = (Array.isArray(cart) ? cart : []).reduce((sum, item) => sum + (Number(item.qty) || 0), 0);

  function clearFilters() {
    setQuery("");
    setDebouncedQuery("");
    setCategory("");
  }

  function retryLoad() {
    setError("");
    setRetryToken((value) => value + 1);
  }

  function retryUnmatched() {
    setUnmatchedError("");
    setRetryToken((value) => value + 1);
  }

  async function loadMore() {
    if (loading || loadingMoreRef.current || !hasMore) return;
    const version = requestVersionRef.current;
    const controller = new AbortController();
    loadMoreControllerRef.current?.abort();
    loadMoreControllerRef.current = controller;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    setLoadMoreError("");
    try {
      const result = await getShoppingHome({ q: debouncedQuery, category, limit: PAGE_SIZE, offset: nextOffset }, { signal: controller.signal });
      if (!mountedRef.current || controller.signal.aborted || version !== requestVersionRef.current) return;
      const incoming = Array.isArray(result?.products) ? result.products : [];
      setProducts((current) => {
        const seen = new Set(current.map((product) => product.slug));
        return [...current, ...incoming.filter((product) => !seen.has(product.slug))];
      });
      setNextOffset(Number(result?.offset ?? nextOffset) + incoming.length);
      setTotal(Number(result?.total) || 0);
      setHasMore(Boolean(result?.has_more));
      if (Number(result?.total_catalogue)) setCatalogueTotal(Number(result.total_catalogue));
    } catch (requestError) {
      if (mountedRef.current && !controller.signal.aborted && version === requestVersionRef.current) {
        setLoadMoreError(requestError?.message || "Unable to load more products.");
      }
    } finally {
      if (loadMoreControllerRef.current === controller) loadMoreControllerRef.current = null;
      if (version === requestVersionRef.current) {
        loadingMoreRef.current = false;
        if (mountedRef.current) setLoadingMore(false);
      }
    }
  }

  async function loadMoreUnmatched() {
    if (unmatchedLoading || unmatchedLoadingMoreRef.current || !unmatchedHasMore || !unmatchedNextCursor) return;
    const version = unmatchedRequestVersionRef.current;
    const controller = new AbortController();
    unmatchedLoadMoreControllerRef.current?.abort();
    unmatchedLoadMoreControllerRef.current = controller;
    unmatchedLoadingMoreRef.current = true;
    setUnmatchedLoadingMore(true);
    setUnmatchedLoadMoreError("");
    try {
      const result = await getUnmatchedOffers({ q: debouncedQuery, category, limit: UNMATCHED_PAGE_SIZE, cursor: unmatchedNextCursor }, { signal: controller.signal });
      if (!mountedRef.current || controller.signal.aborted || version !== unmatchedRequestVersionRef.current) return;
      const incoming = Array.isArray(result?.offers) ? result.offers : [];
      setUnmatchedOffers((current) => {
        const seen = new Set(current.map((offer) => offer.offer_id ?? offer.product_id));
        return [...current, ...incoming.filter((offer) => !seen.has(offer.offer_id ?? offer.product_id))];
      });
      setUnmatchedNextCursor(result?.next_cursor ?? null);
      setUnmatchedTotal(Number(result?.total) || 0);
      setUnmatchedHasMore(Boolean(result?.has_more));
    } catch (requestError) {
      if (mountedRef.current && !controller.signal.aborted && version === unmatchedRequestVersionRef.current) {
        if (requestError?.status === 400) {
          setUnmatchedOffers([]);
          setUnmatchedHasMore(false);
          setUnmatchedNextCursor(null);
          setUnmatchedLoading(true);
          setUnmatchedReloadToken((value) => value + 1);
        } else {
          setUnmatchedLoadMoreError(requestError?.message || "Unable to load more farmer listings.");
        }
      }
    } finally {
      if (unmatchedLoadMoreControllerRef.current === controller) unmatchedLoadMoreControllerRef.current = null;
      if (version === unmatchedRequestVersionRef.current) {
        unmatchedLoadingMoreRef.current = false;
        if (mountedRef.current) setUnmatchedLoadingMore(false);
      }
    }
  }

  async function addToCart(offer, options = {}) {
    if (!user) {
      navigate(`/login?returnTo=${encodeURIComponent(location.pathname + location.search)}`);
      return false;
    }
    if (typeof setCart !== "function") throw new Error("The cart is not available right now.");
    const source = captureAddSource(options.source);
    const validated = await validateOfferForCart({ ...offer, id: offer.product_id ?? offer.id }, cart);
    setCart((current) => addCartLine(current, validated));
    flyToCart(source, validated);
    return true;
  }

  return <section className="store-page shopping-page" aria-busy={loading}>
    <div className="store-heading">
      <div>
        <p className="eyebrow">Complete Shopping Home</p>
        <h1>Every crop in one place. Buy only what farmers have today.</h1>
        <p>Browse all catalogue products alongside live, eligible farmer offers with real selling prices and current stock. Products without an available farmer offer stay visible and honestly marked unavailable.</p>
      </div>
      <div className="store-shortcuts">
        <Link className="button-link" to="/cart">View cart ({cartCount})</Link>
        <Link to="/orders">Orders</Link>
        <Link to="/catalogue">Crop guides</Link>
      </div>
    </div>

    <form className="market-toolbar shopping-toolbar" onSubmit={(event) => event.preventDefault()} aria-label="Search all products">
      <label className="market-search-field" htmlFor="market-search">Search all products
        <input
          id="market-search"
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Tomato, rice, turmeric, apple…"
          maxLength={100}
        />
      </label>
      {hasFilters && <button type="button" className="secondary-button market-submit" onClick={clearFilters}>Clear filters</button>}
    </form>

    <div className="category-strip-wrap">
      <nav className="category-strip" aria-label="Browse shopping categories">
        <button
          type="button"
          className={`category-chip${category === "" ? " is-active" : ""}`}
          aria-pressed={category === ""}
          onClick={() => setCategory("")}
        >
          All products{catalogueTotal ? ` (${catalogueTotal})` : ""}
        </button>
        {categories.map((item) => <button
          type="button"
          key={item.slug}
          className={`category-chip${category === item.slug ? " is-active" : ""}`}
          aria-pressed={category === item.slug}
          onClick={() => setCategory(item.slug)}
        >
          {item.name} ({item.count})
        </button>)}
      </nav>
      <span className="category-strip-hint" aria-hidden="true">Swipe →</span>
    </div>

    <div className="market-results-heading shopping-results-heading">
      <div>
        <h2>{hasFilters ? "Matching products" : "All catalogue products"}</h2>
        <p className="market-result-count" aria-live="polite">
          {loading
            ? "Loading catalogue products…"
            : `${products.length} of ${total} product${total === 1 ? "" : "s"} shown · ${availableProductCount} with eligible farmer offer${availableProductCount === 1 ? "" : "s"}`}
        </p>
      </div>
    </div>

    {error && <p className="state-error" role="alert">{error} <button type="button" onClick={retryLoad}>Retry</button></p>}
    {loading && !error && <p className="page-state" role="status">Loading catalogue products…</p>}
    {!loading && !error && products.length === 0 && <div className="empty-state marketplace-empty" role="status">
      <h2>{hasFilters ? "No catalogue products match these filters" : "No catalogue products are available"}</h2>
      <p>{hasFilters ? "Try a different crop name or category. Unmatched farmer listings are shown below." : "The catalogue is temporarily empty. Please try again shortly."}</p>
      {hasFilters && <button type="button" className="text-button" onClick={clearFilters}>Clear filters</button>}
    </div>}

    {!loading && !error && products.length > 0 && <div className="shopping-grid">
      {products.map((product) => {
        const offers = Array.isArray(product.offers)
          ? product.offers.filter((offer) => offer && validOfferPrice(offer.price) !== null)
          : [];
        const hasOffers = offers.length > 0;
        const offerTotal = Math.max(Number(product.available_offer_count) || 0, offers.length);
        return <article
          className={`shopping-card${hasOffers ? " has-offers" : " is-unavailable"}`}
          key={product.slug}
          data-slug={product.slug}
          data-offer-count={offers.length}
          data-availability={hasOffers ? "available" : "unavailable"}
        >
          <Link className="shopping-card-image-link" to={`/catalogue/${product.slug}`} aria-label={`View the crop guide for ${product.name}`}>
            <ShoppingProductImage product={product} />
          </Link>
          <div className="shopping-card-content">
            <p className="shopping-meta">{product.category || "Farm product"}{product.subcategory ? ` · ${product.subcategory}` : ""}</p>
            <h2><Link className="product-title-link" to={`/catalogue/${product.slug}`}>{product.name}</Link></h2>
            <p className="shopping-card-description">{product.description}</p>
            {hasOffers
              ? <div className="shopping-offers" aria-label={`Farmer offers for ${product.name}`}>
                <p className="shopping-offers-summary">
                  {offerTotal > offers.length
                    ? `${offers.length} of ${offerTotal} eligible farmer offers shown`
                    : offers.length === 1 ? "1 eligible farmer offer" : `${offers.length} eligible farmer offers`}
                </p>
                {offers.map((offer, index) => <ShoppingOfferRow
                  key={offer.offer_id ?? offer.product_id ?? `${product.slug}-${index}`}
                  offer={{ ...offer, name: offer.name || product.name }}
                  offerKey={offer.offer_id ?? `${offer.product_id}-${index}`}
                  onAdd={addToCart}
                  onAdded={(name) => { setToast(`${name} added to cart`); window.setTimeout(() => setToast(""), 2200); }}
                />)}
              </div>
              : <div className="shopping-unavailable">
                <p className="shopping-unavailable-message">No farmers currently have {product.name} available. Check back soon.</p>
                <button
                  className="primary-button add-to-cart-button"
                  type="button"
                  disabled
                  aria-disabled="true"
                  title="No eligible farmer offer is currently available"
                >
                  <UiIcon name="cart" />
                  <span>Add to cart</span>
                </button>
              </div>}
            <div className="shopping-card-links">
              <Link className="product-details-link" to={`/catalogue/${product.slug}`}>Product guide <span aria-hidden="true">→</span></Link>
              <Link className="product-details-link view-all-offers-link" to={`/catalogue/${product.slug}/offers`} aria-label={`View all offers for ${product.name}`}>View all offers{offerTotal ? ` (${offerTotal})` : ""} <span aria-hidden="true">→</span></Link>
            </div>
          </div>
        </article>;
      })}
    </div>}

    {!loading && !error && products.length > 0 && (hasMore || loadMoreError) && <div className="farmer-pagination shopping-pagination">
      {loadMoreError && <p className="state-error" role="alert">{loadMoreError}</p>}
      {hasMore && <button className="secondary-button" type="button" onClick={loadMore} disabled={loadingMore}>
        {loadingMore ? "Loading more products…" : `Load more products (${Math.max(0, total - products.length)} remaining)`}
      </button>}
    </div>}

    <section className="shopping-unmatched" aria-labelledby="more-from-local-farmers">
      <div className="section-heading shopping-unmatched-heading">
        <div>
          <p className="eyebrow">Eligible local listings</p>
          <h2 id="more-from-local-farmers">More from local farmers</h2>
          <p>Real farmer listings that do not have a catalogue association. Their own names, prices, units, stock and sellers are shown.</p>
        </div>
        {!unmatchedLoading && !unmatchedError && <p className="market-result-count" aria-live="polite">{unmatchedOffers.length} of {unmatchedTotal} listing{unmatchedTotal === 1 ? "" : "s"} shown</p>}
      </div>
      {unmatchedError && <p className="state-error" role="alert">{unmatchedError} <button type="button" onClick={retryUnmatched}>Retry</button></p>}
      {unmatchedLoading && !unmatchedError && <p className="page-state" role="status">Loading more farmer listings…</p>}
      {!unmatchedLoading && !unmatchedError && unmatchedOffers.length === 0 && <p className="empty-state shopping-unmatched-empty">{hasFilters ? "No unmatched farmer listings match these filters." : "No unmatched farmer listings are available right now."}</p>}
      {!unmatchedLoading && !unmatchedError && unmatchedOffers.length > 0 && <div className="unmatched-offers-grid">
        {unmatchedOffers.map((offer, index) => <article className="unmatched-offer" key={offer.offer_id ?? offer.product_id ?? `unmatched-${index}`} data-offer-id={offer.offer_id} data-product-id={offer.product_id}>
          <div className="unmatched-offer-heading">
            <h3>{offer.name}</h3>
            {offer.category_name && <p className="shopping-meta">{offer.category_name}</p>}
          </div>
          <ShoppingOfferRow
            offer={offer}
            offerKey={offer.offer_id ?? `unmatched-${index}`}
            onAdd={addToCart}
          />
        </article>)}
      </div>}
      {!unmatchedLoading && !unmatchedError && unmatchedOffers.length > 0 && (unmatchedHasMore || unmatchedLoadMoreError) && <div className="farmer-pagination shopping-pagination">
        {unmatchedLoadMoreError && <p className="state-error" role="alert">{unmatchedLoadMoreError}</p>}
        {unmatchedHasMore && <button className="secondary-button" type="button" onClick={loadMoreUnmatched} disabled={unmatchedLoadingMore}>
          {unmatchedLoadingMore ? "Loading more farmer listings…" : `Load more farmer listings (${Math.max(0, unmatchedTotal - unmatchedOffers.length)} remaining)`}
        </button>}
      </div>}
    {toast && <div className="shopping-toast" role="status" aria-live="polite">{toast}</div>}
  </section>
  </section>;
}
