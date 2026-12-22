import { useEffect, useState } from "react";
import { useContext } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router-dom";
import { getProduct, getProductOffers, getRelatedProducts, getRecentlyViewedToken, recordRecentlyViewed } from "./api";
import { galleryImageUrl, localProductImage } from "./productImages";
import { activeGalleryImages } from "./imageUrlModel.js";
import ImageAttribution from "./ImageAttribution";
import { availabilityState, conciseLocation } from "./marketplaceModel";
import { farmerProfilePath } from "./farmerProfileModel";
import { ratingLabel, stockLabel, unitPriceLabel } from "./comparisonModel";
import { AuthContext } from "./authContext";
import { useWishlist } from "./useWishlist";
import { captureAddSource, flyToCart, validateOfferForCart } from "./cartFeedback";
import ProductCard from "./components/ProductCard";

export default function ProductDetail({ cart, setCart }) {
  const { id } = useParams();
  const auth = useContext(AuthContext);
  const user = auth?.user ?? null;
  const navigate = useNavigate();
  const location = useLocation();
  const { savedIds, pending, toggle, ready, loadError = "", mutationErrors = {}, notice = null, reload } = useWishlist();
  const [data, setData] = useState(null), [error, setError] = useState(null);
  const [offers, setOffers] = useState(null), [offerError, setOfferError] = useState(null);
  const [related, setRelated] = useState([]);
  const [relatedState, setRelatedState] = useState("idle");
  const [relatedError, setRelatedError] = useState("");
  const [relatedRetry, setRelatedRetry] = useState(0);
  const [activeImage, setActiveImage] = useState(0);
  const [quantity, setQuantity] = useState(1);
  const [adding, setAdding] = useState(false), [addError, setAddError] = useState("");
  const productId = data?.id;

  useEffect(() => {
    let active = true;
    getProduct(id).then((result) => {
      if (!active) return;
      setData(result.product);
      const gallery = activeGalleryImages(result.product);
      setActiveImage(Math.max(0, gallery.findIndex(image => image.is_primary)));
      setError(null);
      setQuantity(1);
    }).catch((requestError) => {
      if (!active) return;
      setData(null);
      setError({ productId: id, message: requestError.message || "Unable to load product" });
    });
    return () => { active = false; };
  }, [id]);

  useEffect(() => {
    if (user?.role !== "customer" || !productId) return undefined;
    let active = true;
    getRecentlyViewedToken(productId)
      .then(({ view_token }) => { if (active) return recordRecentlyViewed(productId, view_token); })
      .catch(() => {});
    return () => { active = false; };
  }, [productId, user?.id, user?.role]);

  useEffect(() => {
    if (!productId) return undefined;
    let active = true;
    getProductOffers(productId).then((result) => {
      if (active) setOffers({ productId, result });
    }).catch((requestError) => {
      if (active) setOfferError({ productId, message: requestError.message || "Price comparison is unavailable" });
    });
    return () => { active = false; };
  }, [productId]);

  useEffect(() => {
    if (!productId) return undefined;
    let active = true;
    setRelated([]);
    setRelatedError("");
    setRelatedState("loading");
    getRelatedProducts(productId, 4).then((result) => {
      if (!active) return;
      setRelated(Array.isArray(result?.products) ? result.products : []);
      setRelatedState("loaded");
    }).catch((requestError) => {
      if (!active) return;
      setRelated([]);
      setRelatedError(requestError?.message || "Related products are unavailable");
      setRelatedState("error");
    });
    return () => { active = false; };
  }, [productId, relatedRetry]);

  async function add(event) {
    if (!user) { navigate(`/login?returnTo=${encodeURIComponent(window.location.pathname + window.location.search)}`); return; }
    const source = captureAddSource(event?.currentTarget);
    setAddError("");
    setAdding(true);
    try {
      const offer = await validateOfferForCart(data);
      const maxAvailable = Number.isFinite(Number(offer.quantity)) ? Math.max(0, Math.floor(Number(offer.quantity))) : null;
      const existingLine = cart.find((item) => Number(item.productId ?? item.id) === offer.id);
      const existingQty = existingLine ? Math.max(0, Number(existingLine.qty) || 0) : 0;
      const selectedQuantity = Math.max(1, Number(quantity) || 1);
      if (maxAvailable !== null && existingQty + selectedQuantity > maxAvailable) {
        const remaining = Math.max(0, maxAvailable - existingQty);
        throw new Error(remaining === 0 ? `All ${maxAvailable} available are already in your cart.` : `Only ${remaining} more available (max ${maxAvailable}).`);
      }
      setCart((current) => {
        const found = current.find((item) => Number(item.productId ?? item.id) === offer.id);
        return found
          ? current.map((item) => Number(item.productId ?? item.id) === offer.id ? { ...item, ...offer, qty: (Number(item.qty) || 0) + selectedQuantity } : item)
          : [...current, { ...offer, qty: selectedQuantity }];
      });
      flyToCart(source, offer);
    } catch (requestError) {
      setAddError(requestError.message || "Unable to add this offer");
    } finally {
      setAdding(false);
    }
  }

  const currentProduct = data && String(data.id) === String(id) ? data : null;
  const currentError = error?.productId === id ? error.message : "";

  if (!currentProduct && !currentError) return <p className="page-state" role="status">Loading product…</p>;
  if (currentError || !currentProduct) return <section className="content-page"><p className="state-error" role="alert">{currentError || "Product not found"}</p><Link to="/store">Back to marketplace</Link></section>;

  const currentOffers = offers?.productId === currentProduct.id ? offers.result : null;
  const currentOfferError = offerError?.productId === currentProduct.id ? offerError.message : "";
  const otherFarmers = currentOffers?.offers?.filter((offer) => offer.product_id !== currentProduct.id) || [];
  const gallery = activeGalleryImages(currentProduct);
  const selectedImage = gallery[activeImage] || currentProduct.primary_image;
  const mainImageSource = selectedImage ? galleryImageUrl(selectedImage) : localProductImage(currentProduct);
  const availability = availabilityState(currentProduct);
  const hasStock = availability.state !== "sold_out";
  const maxStock = (() => {
    const raw = currentProduct.quantity;
    if (raw === undefined || raw === null || raw === "") return null;
    const value = Number(raw);
    return Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
  })();
  const atMaxStock = maxStock !== null && quantity >= maxStock;
  const unit = currentProduct.unit || "kg";
  const profileHref = currentProduct.farmer_public_id ? farmerProfilePath(currentProduct.farmer_public_id) : "";
  const farmerLocation = conciseLocation(currentProduct.farmer_location);
  const saved = savedIds.has(Number(currentProduct.id));
  const wishlistBusy = pending.has(Number(currentProduct.id));
  const wishlistReady = ready ?? true;
  const isCustomer = user?.role === "customer";
  const showWishlist = !user || isCustomer;
  const wishlistLoading = isCustomer && !wishlistReady && !loadError;
  const wishlistFailed = isCustomer && !wishlistReady && !!loadError;
  const wishlistError = mutationErrors[Number(currentProduct.id)] || "";
  const wishlistNotice = notice?.productId === Number(currentProduct.id) ? notice.message : "";
  function openWishlistSignIn() {
    navigate(`/login?returnTo=${encodeURIComponent(location.pathname + location.search)}`);
  }
  const cartCount = cart.reduce((n, item) => n + (Number(item.qty) || 0), 0);

  return <section className="content-page pdp-page">
    <Link to="/store">← Back to marketplace</Link>
    <article className="product-detail pdp-section-card">
      <div className="product-gallery">
        <img className="product-gallery-main" src={mainImageSource} alt={currentProduct.name} onError={(event) => { event.currentTarget.src = "/images/fallback.svg"; }} />
        {gallery.length > 1 && <div className="product-gallery-thumbnails" aria-label="Product photographs">{gallery.map((image, index) => <button type="button" className={index === activeImage ? "selected" : ""} key={`${image.source_type}-${image.id}`} onClick={() => setActiveImage(index)} aria-label={`Show product photograph ${index + 1}`} aria-pressed={index === activeImage}><img src={galleryImageUrl(image)} alt="" loading="lazy" onError={event => { event.currentTarget.src = "/images/fallback.svg"; }} /></button>)}</div>}
        <ImageAttribution image={selectedImage || currentProduct.primary_image} />
      </div>
      <div className="pdp-info">
        <p className="eyebrow">{currentProduct.category || "Farm fresh"}</p>
        <h1>{currentProduct.name}</h1>
        {currentProduct.is_demo && <p className="demo-listing-label"><span className="demo-farm-badge">DEMO</span> Catalogue listing — not a live farmer offer.</p>}
        <p className="pdp-summary">{currentProduct.description || "Freshly offered by a local grower."}</p>
        {currentProduct.farmer_name && <div className="pdp-farmer-card">
          <p><span>Grown by</span> {profileHref ? <Link to={profileHref}>{currentProduct.farmer_name}</Link> : <span>{currentProduct.farmer_name}</span>}{currentProduct.farmer_is_demo ? <span className="demo-farm-badge">Demo farm</span> : null}</p>
          {farmerLocation && <p className="muted">{farmerLocation}</p>}
        </div>}
        <div className="pdp-price-block">
          <p className="product-price">₹{Number(currentProduct.price).toFixed(2)} <small>/ {unit}</small></p>
          <span className={`status-pill availability-pill availability-pill--${availability.state}`}>{availability.label}</span>
          {availability.detail && <span className="product-stock">{availability.detail}</span>}
        </div>
        {showWishlist && <div className="pdp-wishlist-row">
          {isCustomer ? (wishlistLoading
            ? <button type="button" className="wishlist-button pdp-wishlist is-loading" disabled aria-busy="true" aria-label={`Loading wishlist for ${currentProduct.name}`}>♡ Loading wishlist…</button>
            : wishlistFailed
              ? <button type="button" className="wishlist-button pdp-wishlist is-unavailable" onClick={reload} aria-label={`Retry loading wishlist for ${currentProduct.name}`}>♡ Retry wishlist</button>
              : <button type="button" className={`wishlist-button pdp-wishlist${saved ? " is-saved" : ""}`} disabled={wishlistBusy} aria-busy={wishlistBusy} aria-pressed={savedIds.has(Number(currentProduct.id))} aria-label={saved ? `Remove ${currentProduct.name} from wishlist` : `Save ${currentProduct.name} to wishlist`} onClick={() => toggle(currentProduct)}>{saved ? "♥ Saved" : "♡ Save"}</button>
          ) : <button type="button" className="wishlist-button pdp-wishlist is-guest" title="Sign in to save products to your account wishlist" aria-label={`Sign in to save ${currentProduct.name} to wishlist`} onClick={openWishlistSignIn}>♡ Sign in to save</button>}
          {isCustomer && wishlistError && <p className="wishlist-feedback form-error" role="alert">{wishlistError}</p>}
          {isCustomer && wishlistNotice && !wishlistError && <p className="wishlist-feedback" role="status">{wishlistNotice}</p>}
        </div>}
        <div className="pdp-buy-row">
          <div className="quantity-stepper" aria-label="Quantity">
            <button type="button" aria-label="Decrease quantity" onClick={() => setQuantity((value) => Math.max(1, value - 1))} disabled={!hasStock || quantity <= 1}>−</button>
            <span aria-live="polite">{quantity}</span>
            <button type="button" aria-label="Increase quantity" onClick={() => setQuantity((value) => maxStock !== null ? Math.min(maxStock, value + 1) : value + 1)} disabled={!hasStock || atMaxStock}>+</button>
          </div>
          <button className="primary-button pdp-add-button" onClick={add} disabled={adding || !hasStock}>{adding ? "Adding…" : hasStock ? "Add to cart" : "Out of stock"}</button>
          <Link className="secondary-button" to="/cart">View cart ({cartCount})</Link>
        </div>
        <p className="pdp-delivery-note"><strong>{currentProduct.pickup_available ? "Delivery & pickup" : "Delivery"}</strong> {currentProduct.pickup_available ? "This farmer offers pickup. " : ""}Delivery and pickup options are calculated at checkout using your address, and eligibility is confirmed again by the server. No delivery date is promised before checkout.</p>
        {addError && <p className="form-error" role="alert">{addError}</p>}
        <div className="pdp-accordions">
          <details open>
            <summary>Product details</summary>
            <div className="pdp-accordion-body">
              {Object.keys(currentProduct.attributes || {}).length > 0 ? <dl className="product-attributes">{Object.entries(currentProduct.attributes).map(([key, value]) => <div key={key}><dt>{currentProduct.category_attribute_schema?.find(field => field.key === key)?.label || key}</dt><dd>{Array.isArray(value) ? value.join(", ") : typeof value === "boolean" ? (value ? "Yes" : "No") : String(value)}</dd></div>)}</dl> : <p>No additional product details are available.</p>}
            </div>
          </details>
          <details>
            <summary>Farmer information</summary>
            <div className="pdp-accordion-body">
              <p>{currentProduct.farmer_name || "Farmer information is unavailable."}</p>
              {farmerLocation && <p>{farmerLocation}</p>}
              {profileHref && <p><Link to={profileHref}>View farmer profile</Link></p>}
            </div>
          </details>
        </div>
      </div>
    </article>

    <div className="pdp-mobile-bar" role="region" aria-label="Add to cart">
      <div className="pdp-mobile-price"><strong>₹{Number(currentProduct.price).toFixed(2)}</strong><span>per {unit}</span></div>
      <button className="primary-button" onClick={add} disabled={adding || !hasStock}>{adding ? "Adding…" : hasStock ? "Add to cart" : "Out of stock"}</button>
    </div>

    <section className="pdp-section-card detail-comparison" aria-labelledby="comparison-heading">
      <h2 id="comparison-heading">{currentOffers && otherFarmers.length === 0 ? "Price comparison" : "Compare prices from other farmers"}</h2>
      {!currentOffers && !currentOfferError && <p className="muted" role="status">Loading comparable offers…</p>}
      {currentOfferError && <p className="muted">{currentOfferError}. The listed price above is still the current marketplace price.</p>}
      {currentOffers && <>
        <p className="muted">Same product name, category and unit: {currentOffers.comparison.name} · per {currentOffers.comparison.unit}. {currentOffers.comparison.farmer_count} {currentOffers.comparison.farmer_count === 1 ? "farmer" : "farmers"} currently offer it.</p>
        {currentOffers.offers_truncated && <p className="farmer-notice" role="status">This comparison reached its safety bound. Additional offers may exist; narrow the search from the comparison page to see them.</p>}
        {otherFarmers.length === 0 ? <p className="empty-state">No other farmer currently offers this exact product and unit. Similar names or different units are not treated as equivalent.</p> : <div className="offer-table-wrap"><table className="offer-table"><caption className="sr-only">Comparable offers for {currentOffers.comparison.name}</caption><thead><tr><th scope="col">Farmer</th><th scope="col">Location</th><th scope="col">Price</th><th scope="col">Stock</th><th scope="col">Delivery</th><th scope="col">Rating</th><th scope="col"><span className="sr-only">Product</span></th></tr></thead><tbody>{currentOffers.offers.map((offer) => <tr key={offer.product_id} className={offer.is_cheapest ? "cheapest-row" : ""}><td>{offer.farmer_name || "Farmer"}{offer.farmer_is_demo && <span className="demo-farm-badge">Demo</span>}{offer.product_id === currentProduct.id ? " (this listing)" : ""}</td><td>{offer.farmer_location || "Not listed"}</td><td>{Number(offer.price).toFixed(2) === Number(offer.price).toFixed(2) ? `₹${Number(offer.price).toFixed(2)}` : "Price unavailable"} / {offer.unit}{offer.normalized && offer.base_unit !== offer.unit && <span className="muted"> · {unitPriceLabel(offer)}</span>}{offer.is_cheapest && <span className="cheapest-pill">Cheapest</span>}</td><td>{stockLabel(offer)}</td><td>{offer.delivery_available ? offer.preparation_min_minutes != null ? `Ready in ${offer.preparation_min_minutes}–${offer.preparation_max_minutes} min` : "Delivery available" : offer.pickup_available ? "Pickup only" : "Not listed"}</td><td>{ratingLabel(offer)}</td><td>{offer.product_id === currentProduct.id ? <Link to={`/products/${offer.product_id}`} aria-current="page">This product</Link> : <Link to={`/products/${offer.product_id}`}>View product</Link>}</td></tr>)}</tbody></table></div>}
        {otherFarmers.length > 0 && <ul className="offer-cards pdp-offer-cards" aria-label={`Comparable offers for ${currentOffers.comparison.name} on small screens`}>
          {currentOffers.offers.map((offer) => {
            const profileHref = offer.farmer_profile_available === true && offer.farmer_public_id ? farmerProfilePath(offer.farmer_public_id) : "";
            const isCurrent = offer.product_id === currentProduct.id;
            return <li key={offer.product_id} className={`offer-card${offer.is_cheapest ? " is-cheapest" : ""}`}>
              <div className="offer-card-head">
                <p className="offer-card-farmer">{profileHref ? <Link to={profileHref}>{offer.farmer_name || "Farmer"}</Link> : (offer.farmer_name || "Farmer")}{offer.farmer_is_demo && <span className="demo-farm-badge">Demo</span>}{isCurrent && <span className="muted"> (this listing)</span>}</p>
                {offer.is_cheapest && <span className="cheapest-pill">Cheapest</span>}
              </div>
              <p className="offer-card-location">{offer.farmer_location || "Not listed"}</p>
              <p className="offer-card-price"><strong>₹{Number(offer.price).toFixed(2)}</strong><span>/ {offer.unit}</span>{offer.normalized && offer.base_unit !== offer.unit && <span className="muted"> · {unitPriceLabel(offer)}</span>}</p>
              <dl className="offer-card-facts">
                <div><dt>Stock</dt><dd>{stockLabel(offer)}</dd></div>
                <div><dt>Delivery</dt><dd>{offer.delivery_available ? (offer.preparation_min_minutes != null ? `Ready in ${offer.preparation_min_minutes}–${offer.preparation_max_minutes} min` : "Delivery available") : (offer.pickup_available ? "Pickup only" : "Not listed")}</dd></div>
                <div><dt>Rating</dt><dd>{ratingLabel(offer)}</dd></div>
              </dl>
              <div className="offer-card-actions">
                {isCurrent ? <Link to={`/products/${offer.product_id}`} aria-current="page">This product</Link> : <Link to={`/products/${offer.product_id}`}>View product</Link>}
              </div>
            </li>;
          })}
        </ul>}
      </>}
    </section>

    {relatedState === "loading" && <section className="pdp-section-card pdp-related-state" aria-busy="true" aria-labelledby="related-heading">
      <h2 id="related-heading">Related products</h2>
      <p className="muted" role="status">Loading related products…</p>
    </section>}
    {relatedState === "error" && <section className="pdp-section-card pdp-related-state" aria-labelledby="related-heading">
      <h2 id="related-heading">Related products</h2>
      <p className="state-error" role="alert">{relatedError} <button type="button" className="text-button" onClick={() => setRelatedRetry((value) => value + 1)}>Retry</button></p>
    </section>}
    {relatedState === "loaded" && related.length === 0 && <section className="pdp-section-card pdp-related-state pdp-related-empty" aria-labelledby="related-heading">
      <h2 id="related-heading">Related products</h2>
      <p className="muted">No related products are available right now.</p>
    </section>}
    {relatedState === "loaded" && related.length > 0 && <section className="pdp-section-card pdp-related" aria-labelledby="related-heading">
      <h2 id="related-heading">Related products</h2>
      <p className="muted">More from the same category.</p>
      <div className="product-grid">{related.map((product) => <ProductCard key={product.id} product={product} onAdd={async (item, options) => {
        if (!user) { navigate(`/login?returnTo=${encodeURIComponent(window.location.pathname + window.location.search)}`); return false; }
        const source = captureAddSource(options?.source);
        const offer = await validateOfferForCart(item);
        setCart((current) => {
          const found = current.find((entry) => Number(entry.productId ?? entry.id) === offer.id);
          return found ? current.map((entry) => Number(entry.productId ?? entry.id) === offer.id ? { ...entry, ...offer, qty: (Number(entry.qty) || 0) + 1 } : entry) : [...current, offer];
        });
        flyToCart(source, offer);
      }} />)}</div>
    </section>}
  </section>;
}
