import { useEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { getCatalogueOffers } from "./api.js";

const PAGE_SIZE = 12;

export default function CatalogueOffers() {
  const { slug } = useParams();
  const [name, setName] = useState("");
  const [offers, setOffers] = useState([]);
  const [total, setTotal] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [nextCursor, setNextCursor] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState("");
  const [loadMoreError, setLoadMoreError] = useState("");
  const [reloadToken, setReloadToken] = useState(0);
  const versionRef = useRef(0);
  const loadingMoreRef = useRef(false);
  const loadMoreControllerRef = useRef(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; loadMoreControllerRef.current?.abort(); };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const version = ++versionRef.current;
    loadingMoreRef.current = false;
    loadMoreControllerRef.current?.abort();
    loadMoreControllerRef.current = null;
    setLoading(true);
    setLoadingMore(false);
    setError("");
    setLoadMoreError("");
    setOffers([]);
    setTotal(0);
    setHasMore(false);
    setNextCursor(null);
    getCatalogueOffers(slug, { limit: PAGE_SIZE }, { signal: controller.signal })
      .then((result) => {
        if (controller.signal.aborted || version !== versionRef.current) return;
        const incoming = Array.isArray(result?.offers) ? result.offers : [];
        setName(result?.name || "");
        setOffers(incoming);
        setTotal(Number(result?.total) || 0);
        setHasMore(Boolean(result?.has_more));
        setNextCursor(result?.next_cursor ?? null);
        setLoading(false);
      })
      .catch((requestError) => {
        if (controller.signal.aborted || requestError?.name === "AbortError" || version !== versionRef.current) return;
        setError(requestError?.status === 404 ? "Catalogue product not found." : (requestError?.message || "Unable to load farmer offers."));
        setLoading(false);
      });
    return () => { controller.abort(); };
  }, [slug, reloadToken]);

  async function loadMore() {
    if (loading || loadingMoreRef.current || !hasMore || !nextCursor) return;
    const version = versionRef.current;
    const controller = new AbortController();
    loadMoreControllerRef.current?.abort();
    loadMoreControllerRef.current = controller;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    setLoadMoreError("");
    try {
      const result = await getCatalogueOffers(slug, { limit: PAGE_SIZE, cursor: nextCursor }, { signal: controller.signal });
      if (!mountedRef.current || controller.signal.aborted || version !== versionRef.current) return;
      const incoming = Array.isArray(result?.offers) ? result.offers : [];
      setOffers((current) => {
        const seen = new Set(current.map((offer) => offer.offer_id));
        return [...current, ...incoming.filter((offer) => !seen.has(offer.offer_id))];
      });
      setTotal(Number(result?.total) || 0);
      setHasMore(Boolean(result?.has_more));
      setNextCursor(result?.next_cursor ?? null);
    } catch (requestError) {
      if (mountedRef.current && !controller.signal.aborted && version === versionRef.current) {
        if (requestError?.status === 400) {
          setOffers([]);
          setTotal(0);
          setHasMore(false);
          setNextCursor(null);
          setLoading(true);
          setReloadToken((value) => value + 1);
        } else {
          setLoadMoreError(requestError?.message || "Unable to load more offers.");
        }
      }
    } finally {
      if (loadMoreControllerRef.current === controller) loadMoreControllerRef.current = null;
      if (version === versionRef.current) {
        loadingMoreRef.current = false;
        if (mountedRef.current) setLoadingMore(false);
      }
    }
  }

  if (loading) return <section className="store-page catalogue-detail-page"><p className="page-state" role="status">Loading farmer offers…</p></section>;
  if (error) return <section className="store-page catalogue-detail-page">
    <div className="empty-state marketplace-empty" role="alert">
      <h2>{error}</h2>
      <Link className="button-link" to="/marketplace">Back to shopping home</Link>
    </div>
  </section>;

  return <section className="store-page catalogue-detail-page catalogue-offers-page">
    <p><Link className="product-details-link" to={`/catalogue/${slug}`}>Back to {name || "product guide"}</Link></p>
    <div className="section-heading">
      <div>
        <p className="eyebrow">All eligible farmer offers</p>
        <h1>{name || "Catalogue product"} farmer offers</h1>
        <p className="market-result-count" aria-live="polite">{offers.length} of {total} offer{total === 1 ? "" : "s"} shown · sorted by price, then listing ID</p>
      </div>
    </div>
    {offers.length === 0
      ? <div className="empty-state marketplace-empty" role="status">
        <h2>No farmers are currently selling this product.</h2>
        <p>Check back soon or browse other eligible farmer offers.</p>
        <Link className="button-link" to="/marketplace">Browse shopping home</Link>
      </div>
      : <div className="catalogue-offer-list">
        {offers.map((offer) => <article className="catalogue-offer" key={offer.offer_id}>
          <div>
            <h3>{offer.name}</h3>
            <p>Sold by {offer.farmer_name}{offer.farmer_location ? ` · ${offer.farmer_location}` : ""}</p>
            <p>In stock: {offer.quantity} {offer.unit}</p>
          </div>
          <div className="catalogue-offer-side">
            <p className="catalogue-offer-price">₹{Number(offer.price).toFixed(2)} <small>/ {offer.unit}</small></p>
            <Link className="button-link" to={`/products/${offer.product_id}`}>View farmer offer</Link>
          </div>
        </article>)}
      </div>}
    {loadMoreError && <p className="state-error" role="alert">{loadMoreError}</p>}
    {hasMore && <div className="farmer-pagination shopping-pagination">
      <button className="secondary-button" type="button" onClick={loadMore} disabled={loadingMore}>
        {loadingMore ? "Loading more offers…" : `Load more offers (${Math.max(0, total - offers.length)} remaining)`}
      </button>
    </div>}
  </section>;
}
