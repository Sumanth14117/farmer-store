import { useState } from "react";
import { Link } from "react-router-dom";
import { localProductImage } from "../productImages";
import ImageAttribution from "../ImageAttribution";
import ReviewBox from "../ReviewBox";
import { useAuth } from "../useAuth";
import { useWishlist } from "../useWishlist";
import { availabilityState, conciseLocation } from "../marketplaceModel";
import { farmerProfilePath } from "../farmerProfileModel";

const fallbackImage = "/images/fallback.svg";

export default function ProductCard({ product, onAdd, showReviews = false, showAttribution = false, addLabel = "Add to cart" }) {
  const { user } = useAuth();
  const { savedIds, pending, toggle } = useWishlist();
  const [imageFailed, setImageFailed] = useState(false);
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState("");
  const saved = savedIds.has(Number(product.id));
  const busy = pending.has(Number(product.id));
  const availability = availabilityState(product);
  const hasStock = availability.state !== "sold_out";
  const unit = product.unit || "kg";
  const imageSource = imageFailed ? fallbackImage : localProductImage(product);
  const profileHref = product.farmer_public_id ? farmerProfilePath(product.farmer_public_id) : "";
  const farmerLocation = conciseLocation(product.farmer_location);
  const stockClass = `product-stock${availability.state === "low_stock" ? " product-stock--low" : ""}`;

  return <article className={`product-card product-card--${availability.state}`}>
    <Link className="product-card-image-link" to={`/products/${product.id}`} aria-label={`View ${product.name}`}>
      <img className={`product-image${imageFailed ? " product-image-fallback" : ""}`} src={imageSource} alt={product.name} loading="lazy" decoding="async" onError={() => { if (imageSource !== fallbackImage) setImageFailed(true); }} />
    </Link>
    <div className="product-content">
      <p className="product-meta">
        <span>{product.category || "Farm fresh"}</span>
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
        {user?.role === "customer" && <button className={`wishlist-button${saved ? " is-saved" : ""}`} type="button" disabled={busy} aria-pressed={saved} aria-label={saved ? `Remove ${product.name} from wishlist` : `Save ${product.name} to wishlist`} onClick={() => toggle(product)}>{saved ? "♥ Saved" : "♡ Save"}</button>}
        {onAdd && <button className="primary-button" type="button" disabled={adding || !hasStock} onClick={async (event) => { setAddError(""); setAdding(true); try { await onAdd(product, { source: event.currentTarget }); } catch (error) { setAddError(error.message || "Unable to add this offer"); } finally { setAdding(false); } }}>{adding ? "Adding…" : hasStock ? addLabel : "Out of stock"}</button>}
      </div>
      {addError && <p className="form-error" role="alert">{addError}</p>}
      <Link className="product-details-link" to={`/products/${product.id}`}>Product details <span aria-hidden="true">→</span></Link>
      {showReviews && <ReviewBox productId={product.id} productName={product.name} />}
    </div>
  </article>;
}
