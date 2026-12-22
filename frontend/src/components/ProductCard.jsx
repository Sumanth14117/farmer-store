import { useEffect, useRef, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { localProductImage } from "../productImages";
import ImageAttribution from "../ImageAttribution";
import ReviewBox from "../ReviewBox";
import { useAuth } from "../useAuth";
import { useWishlist } from "../useWishlist";
import { availabilityState, conciseLocation } from "../marketplaceModel";
import { farmerProfilePath } from "../farmerProfileModel";
import UiIcon from "./UiIcon.jsx";

const fallbackImage = "/images/fallback.svg";
const addedStateDuration = 1400;

export default function ProductCard({ product, onAdd, showReviews = false, showAttribution = false, addLabel = "Add to cart" }) {
  const { user } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const { savedIds, pending, toggle, ready, loadError = "", mutationErrors = {}, notice = null, reload } = useWishlist();
  const [imageFailed, setImageFailed] = useState(false);
  const [addState, setAddState] = useState("idle");
  const [addError, setAddError] = useState("");
  const addingRef = useRef(false);
  const addedTimerRef = useRef(null);
  const mountedRef = useRef(true);
  const saved = savedIds.has(Number(product.id));
  const busy = pending.has(Number(product.id));
  const wishlistReady = ready ?? true;
  const isCustomer = user?.role === "customer";
  const showWishlist = !user || isCustomer;
  const wishlistLoading = isCustomer && !wishlistReady && !loadError;
  const wishlistFailed = isCustomer && !wishlistReady && !!loadError;
  const showWishlistFeedback = location.pathname !== "/wishlist";
  const wishlistNotice = notice?.productId === Number(product.id) ? notice.message : "";
  const wishlistError = mutationErrors[Number(product.id)] || "";
  function openWishlistSignIn() {
    navigate(`/login?returnTo=${encodeURIComponent(location.pathname + location.search)}`);
  }
  const availability = availabilityState(product);
  const hasStock = availability.state !== "sold_out";
  const adding = addState === "adding";
  const added = addState === "added";
  const unit = product.unit || "kg";
  const imageSource = imageFailed ? fallbackImage : localProductImage(product);
  const profileHref = product.farmer_public_id ? farmerProfilePath(product.farmer_public_id) : "";
  const farmerLocation = conciseLocation(product.farmer_location);
  const stockClass = `product-stock${availability.state === "low_stock" ? " product-stock--low" : ""}`;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (addedTimerRef.current) window.clearTimeout(addedTimerRef.current);
    };
  }, []);

  async function handleAdd(event) {
    if (!onAdd || !hasStock || addingRef.current) return;
    addingRef.current = true;
    if (addedTimerRef.current) window.clearTimeout(addedTimerRef.current);
    setAddError("");
    setAddState("adding");
    try {
      // Only a resolved backend validation counts as a successful add. A handler that
      // returns false redirected the guest to sign in and did not add an offer.
      const result = await onAdd(product, { source: event.currentTarget });
      if (!mountedRef.current) return;
      if (result === false) {
        setAddState("idle");
        return;
      }
      setAddState("added");
      addedTimerRef.current = window.setTimeout(() => {
        if (mountedRef.current) setAddState("idle");
      }, addedStateDuration);
    } catch (error) {
      if (!mountedRef.current) return;
      setAddError(error?.message || "Unable to add this offer");
      setAddState("idle");
    } finally {
      addingRef.current = false;
    }
  }

  const addButtonLabel = adding ? "Adding…" : !hasStock ? "Out of stock" : added ? "Added to cart" : addLabel;

  return <article className={`product-card product-card--${availability.state}${added ? " is-just-added" : ""}`}>
    <Link className="product-card-image-link" to={`/products/${product.id}`} aria-label={`View ${product.name}`}>
      <img className={`product-image${imageFailed ? " product-image-fallback" : ""}`} src={imageSource} alt={product.name} loading="lazy" decoding="async" onError={() => { if (imageSource !== fallbackImage) setImageFailed(true); }} />
    </Link>
    <div className="product-content">
      <p className="product-meta">
        <span>{product.category || "Farm fresh"}</span>
        {product.is_demo && <span className="demo-farm-badge">DEMO</span>}
        <span className={`status-pill availability-pill availability-pill--${availability.state}`}>{availability.label}</span>
      </p>
      <h2 title={product.name}><Link className="product-title-link" to={`/products/${product.id}`}>{product.name}</Link></h2>
      <div className="product-price-row">
        <p className="product-price">₹{Number(product.price).toFixed(2)} <small>/ {unit}</small></p>
        {availability.detail && <span className={stockClass}>{availability.detail}</span>}
      </div>
      {product.description && <p className="product-description">{product.description}</p>}
      {product.farmer_name && <p className="product-location">
        <span>Grown by</span>
        {profileHref ? <Link to={profileHref}>{product.farmer_name}</Link> : <span>{product.farmer_name}</span>}
        {farmerLocation ? <span>· {farmerLocation}</span> : null}
        {product.farmer_is_demo ? <span className="demo-farm-badge">Demo farm</span> : null}
      </p>}
      {showAttribution && <ImageAttribution image={product.primary_image} compact />}
      <div className="product-card-actions">
        {showWishlist && (isCustomer ? (wishlistLoading
          ? <button className="wishlist-button is-loading" type="button" disabled aria-busy="true" aria-label={`Loading wishlist for ${product.name}`}>Loading…</button>
          : wishlistFailed
            ? <button className="wishlist-button is-unavailable" type="button" onClick={reload} aria-label={`Retry loading wishlist for ${product.name}`}>Retry wishlist</button>
            : <button className={`wishlist-button${saved ? " is-saved" : ""}`} type="button" disabled={busy} aria-busy={busy} aria-pressed={saved} aria-label={saved ? `Remove ${product.name} from wishlist` : `Save ${product.name} to wishlist`} onClick={() => toggle(product)}>{saved ? "♥ Saved" : "♡ Save"}</button>
        ) : <button className="wishlist-button is-guest" type="button" aria-label={`Sign in to save ${product.name} to wishlist`} title="Sign in to save products to your account wishlist" onClick={openWishlistSignIn}>♡ Sign in to save</button>)}
        {onAdd && <button
          className={`primary-button add-to-cart-button${adding ? " is-loading" : ""}${added ? " is-added" : ""}`}
          type="button"
          disabled={adding || !hasStock}
          aria-busy={adding}
          onClick={handleAdd}>
          {adding ? <span className="add-to-cart-spinner" aria-hidden="true" /> : <UiIcon name={added ? "check" : "cart"} />}
          <span>{addButtonLabel}</span>
        </button>}
      </div>
      {isCustomer && showWishlistFeedback && wishlistError && <p className="wishlist-feedback form-error" role="alert">{wishlistError}</p>}
      {isCustomer && showWishlistFeedback && wishlistNotice && !wishlistError && <p className="wishlist-feedback" role="status">{wishlistNotice}</p>}
      {onAdd && <span className="sr-only" role="status" aria-live="polite">{added ? `${product.name} added to cart.` : ""}</span>}
      {addError && <p className="form-error" role="alert">{addError}</p>}
      <Link className="product-details-link" to={`/products/${product.id}`}>Product details <span aria-hidden="true">→</span></Link>
      {showReviews && <ReviewBox productId={product.id} productName={product.name} />}
    </div>
  </article>;
}
