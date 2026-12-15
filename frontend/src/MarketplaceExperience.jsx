import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { clearRecentlyViewed, getFeaturedProducts, getRecentlyViewed, getTrendingProducts, removeRecentlyViewed } from "./api";
import { useAuth } from "./useAuth";
import { useWishlist } from "./useWishlist";
import ProductCard from "./components/ProductCard";

function ProductGrid({ products, onAdd }) {
  return <div className="product-grid">{products.map(product => <ProductCard key={product.id} product={product} onAdd={onAdd} />)}</div>;
}

export function MarketplaceHighlights({ onAdd }) {
  const { user } = useAuth();
  const [featured, setFeatured] = useState({ loading: true, products: [], error: "" });
  const [trending, setTrending] = useState({ loading: true, products: [], error: "", basis: "" });
  const [recent, setRecent] = useState({ loading: user?.role === "customer", products: [], error: "", ownerId: null });
  const recentRequestVersion = useRef(0);
  const loadFeatured = useCallback(() => {
    setFeatured(current => ({ ...current, loading: true, error: "" }));
    getFeaturedProducts().then(data => setFeatured({ loading: false, products: data.products || [], error: "" })).catch(error => setFeatured({ loading: false, products: [], error: error.message || "Could not load featured products" }));
  }, []);
  const loadTrending = useCallback(() => {
    setTrending(current => ({ ...current, loading: true, error: "" }));
    getTrendingProducts().then(data => setTrending({ loading: false, products: data.products || [], error: "", basis: data.basis || "" })).catch(error => setTrending({ loading: false, products: [], error: error.message || "Could not load trending products", basis: "" }));
  }, []);
  const loadRecent = useCallback(() => {
    const version = ++recentRequestVersion.current;
    if (user?.role !== "customer") return;
    const ownerId = user.id;
    setRecent(current => ({ ...current, loading: true, error: "" }));
    getRecentlyViewed().then(data => { if (version === recentRequestVersion.current) setRecent({ loading: false, products: data.products || [], error: "", ownerId }); }).catch(error => { if (version === recentRequestVersion.current) setRecent({ loading: false, products: [], error: error.message || "Could not load recent views", ownerId }); });
  }, [user]);
  useEffect(() => {
    let active = true;
    getFeaturedProducts().then(data => { if (active) setFeatured({ loading: false, products: data.products || [], error: "" }); }).catch(error => { if (active) setFeatured({ loading: false, products: [], error: error.message || "Could not load featured products" }); });
    getTrendingProducts().then(data => { if (active) setTrending({ loading: false, products: data.products || [], error: "", basis: data.basis || "" }); }).catch(error => { if (active) setTrending({ loading: false, products: [], error: error.message || "Could not load trending products", basis: "" }); });
    return () => { active = false; };
  }, []);
  useEffect(() => {
    if (user?.role !== "customer") return;
    let active = true;
    const version = ++recentRequestVersion.current;
    const ownerId = user.id;
    getRecentlyViewed().then(data => { if (active && version === recentRequestVersion.current) setRecent({ loading: false, products: data.products || [], error: "", ownerId }); }).catch(error => { if (active && version === recentRequestVersion.current) setRecent({ loading: false, products: [], error: error.message || "Could not load recent views", ownerId }); });
    return () => { active = false; };
  }, [user]);
  return <div className="marketplace-highlights">
    <ExperienceSection title="Featured from local farms" state={featured} onAdd={onAdd} onRetry={loadFeatured} empty="No featured products are available yet." />
    <ExperienceSection title="Trending with customers" state={trending} onAdd={onAdd} onRetry={loadTrending} empty="Not enough recent customer activity to show trending products." detail={trending.basis} />
    {user?.role === "customer" && recent.ownerId === user.id && recent.products.length > 0 && <ExperienceSection title="Recently viewed" state={recent} onAdd={onAdd} empty="Your product views will appear here." link={<Link to="/recently-viewed">View history</Link>} />}
    {user?.role === "customer" && !recent.loading && recent.error && <p className="state-error" role="alert">Recently viewed products could not be loaded. <button type="button" onClick={loadRecent}>Retry</button></p>}
  </div>;
}

function ExperienceSection({ title, state, onAdd, onRetry, empty, detail, link }) {
  return <section className="experience-section" aria-label={title}>
    <div className="experience-heading"><div><h2>{title}</h2>{detail && <p className="muted">{detail}</p>}</div>{link}</div>
    {state.loading && <div className="experience-skeletons" role="status" aria-label={`Loading ${title}`}><span /><span /><span /></div>}
    {!state.loading && state.error && <p className="state-error" role="alert">{state.error} <button type="button" onClick={onRetry}>Retry</button></p>}
    {!state.loading && !state.error && state.products.length > 0 && <ProductGrid products={state.products.slice(0, 6)} onAdd={onAdd} />}
    {!state.loading && !state.error && !state.products.length && <p className="empty-state">{empty}</p>}
  </section>;
}

export function WishlistPage({ onAdd }) {
  const { products, unavailableCount, unavailableProductIds, pending, removeById, loading, error, reload } = useWishlist();
  return <section className="content-page experience-page"><div className="experience-heading"><div><p className="eyebrow">Your saved harvests</p><h1>Wishlist</h1><p>Products are saved to your customer account.</p></div><Link to="/store">Continue shopping</Link></div>
    {loading && <p className="page-state" role="status">Loading your wishlist…</p>}
    {!loading && error && <p className="state-error" role="alert">{error} <button type="button" onClick={reload}>Retry</button></p>}
    {!loading && !error && unavailableCount > 0 && <div className="unavailable-saved"><p role="status">{unavailableCount} saved listing(s) are no longer available and are hidden. You can remove them from this account.</p>{unavailableProductIds.map(id => <button key={id} type="button" className="history-remove" disabled={pending.has(Number(id))} onClick={() => removeById(id)}>Remove unavailable saved listing</button>)}</div>}
    {!loading && !error && products.length === 0 && <div className="empty-state"><p>Your wishlist is empty. Save products from the marketplace to keep them here.</p><Link className="button-link" to="/store">Browse products</Link></div>}
    {!loading && !error && products.length > 0 && <ProductGrid products={products} onAdd={onAdd} />}
  </section>;
}

export function RecentlyViewedPage({ onAdd }) {
  const { user } = useAuth();
  const [state, setState] = useState({ loading: true, products: [], error: "", unavailableCount: 0 });
  const [ownerId, setOwnerId] = useState(null);
  const requestVersion = useRef(0);
  const navigate = useNavigate();
  const refresh = useCallback(() => {
    const version = ++requestVersion.current;
    const accountId = user?.id;
    setState(current => ({ ...current, loading: true, error: "" }));
    getRecentlyViewed().then(data => {
      if (version === requestVersion.current) { setOwnerId(accountId); setState({ loading: false, products: data.products || [], error: "", unavailableCount: Number(data.unavailable_count || 0) }); }
    }).catch(error => {
      if (version === requestVersion.current) { setOwnerId(accountId); setState({ loading: false, products: [], error: error.message || "Unable to load browsing history", unavailableCount: 0 }); }
    });
  }, [user?.id]);
  useEffect(() => { refresh(); return () => { requestVersion.current += 1; }; }, [refresh]);
  const visible = ownerId === user?.id ? state.products : [];
  async function clear() { if (!window.confirm("Clear your recently viewed history? This cannot be undone.")) return; try { await clearRecentlyViewed(); setState({ loading: false, products: [], error: "", unavailableCount: 0 }); } catch (error) { setState(current => ({ ...current, error: error.message || "Unable to clear browsing history" })); } }
  async function remove(id) { try { await removeRecentlyViewed(id); setState(current => ({ ...current, products: current.products.filter(product => Number(product.id) !== Number(id)) })); } catch (error) { setState(current => ({ ...current, error: error.message || "Unable to remove history item" })); } }
  return <section className="content-page experience-page"><div className="experience-heading"><div><p className="eyebrow">Your account history</p><h1>Recently viewed</h1><p>Only you can see this list. The newest 50 eligible products are retained.</p></div><div className="experience-actions"><Link to="/store">Continue shopping</Link>{(visible.length > 0 || state.unavailableCount > 0) && <button type="button" className="secondary-button" onClick={clear}>Clear history</button>}</div></div>
    {!state.loading && !state.error && state.unavailableCount > 0 && <p className="muted" role="status">{state.unavailableCount} unavailable listing(s) are hidden from your history.</p>}
    {state.loading && <p className="page-state" role="status">Loading recently viewed products…</p>}{!state.loading && state.error && <p className="state-error" role="alert">{state.error} <button type="button" onClick={refresh}>Retry</button></p>}
    {!state.loading && !state.error && !visible.length && <div className="empty-state"><p>{state.unavailableCount ? "No currently eligible products are in your history. Some older listings are hidden." : "You have not viewed any eligible products yet."}</p><button className="primary-button" type="button" onClick={() => navigate("/store")}>Browse products</button></div>}
    {!state.loading && !state.error && visible.length > 0 && <div className="product-grid">{visible.map(product => <div className="history-card" key={product.id}><ProductCard product={product} onAdd={onAdd} /><button className="history-remove" type="button" aria-label={`Remove ${product.name} from recently viewed`} onClick={() => remove(product.id)}>Remove from history</button></div>)}</div>}
  </section>;
}
