import { useState } from "react";
import { Link } from "react-router-dom";
import { localProductImage } from "../productImages";
import ImageAttribution from "../ImageAttribution";
import ReviewBox from "../ReviewBox";
import { useAuth } from "../useAuth";
import { useWishlist } from "../useWishlist";

const fallbackImage = "/images/fallback.svg";

export default function ProductCard({ product, onAdd, showReviews = false, showAttribution = false }) {
  const { user } = useAuth();
  const { savedIds, pending, toggle } = useWishlist();
  const [imageFailed, setImageFailed] = useState(false);
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState("");
  const saved = savedIds.has(Number(product.id));
  const busy = pending.has(Number(product.id));
  const quantity = Number(product.quantity);
  const hasStock = Number.isFinite(quantity) && quantity > 0;
  const unit = product.unit || "kg";
  const imageSource = imageFailed ? fallbackImage : localProductImage(product);
  return <article className="product-card">
    <Link className="product-card-image-link" to={`/products/${product.id}`} aria-label={`View ${product.name}`}>
      <img className={`product-image${imageFailed ? " product-image-fallback" : ""}`} src={imageSource} alt={product.name} loading="lazy" decoding="async" onError={() => { if (imageSource !== fallbackImage) setImageFailed(true); }} />
    </Link>
    <div className="product-content">
      <p className="product-meta"><span>{product.category || "Farm fresh"}</span><span className={`status-pill${hasStock ? "" : " status-pill-unavailable"}`}>{hasStock ? "In stock" : "Unavailable"}</span></p>
      <h2 title={product.name}><Link className="product-title-link" to={`/products/${product.id}`}>{product.name}</Link></h2>
      <div className="product-price-row">
        <p className="product-price">₹{Number(product.price).toFixed(2)} <small>/ {unit}</small></p>
        {hasStock && <span className="product-stock">{quantity} {unit} available</span>}
      </div>
      {product.description && <p className="product-description">{product.description}</p>}
      {product.farmer_name && <p className="product-location">Grown by {product.farmer_name}{product.farmer_location ? ` · ${product.farmer_location}` : ""}{product.farmer_is_demo ? <span className="demo-farm-badge">Demo farm</span> : null}</p>}
      {showAttribution && <ImageAttribution image={product.primary_image} compact />}
      <div className="product-card-actions">
        {user?.role === "customer" && <button className={`wishlist-button${saved ? " is-saved" : ""}`} type="button" disabled={busy} aria-pressed={saved} aria-label={saved ? `Remove ${product.name} from wishlist` : `Save ${product.name} to wishlist`} onClick={() => toggle(product)}>{saved ? "♥ Saved" : "♡ Save"}</button>}
        {onAdd && <button className="primary-button" type="button" disabled={adding || !hasStock} onClick={async (event) => { setAddError(""); setAdding(true); try { await onAdd(product, { source: event.currentTarget }); } catch (error) { setAddError(error.message || "Unable to add this offer"); } finally { setAdding(false); } }}>{adding ? "Adding…" : hasStock ? "Add to cart" : "Out of stock"}</button>}
      </div>
      {addError && <p className="form-error" role="alert">{addError}</p>}
      <Link className="product-details-link" to={`/products/${product.id}`}>Product details <span aria-hidden="true">→</span></Link>
      {showReviews && <ReviewBox productId={product.id} productName={product.name} />}
    </div>
  </article>;
}
