import { Link } from "react-router-dom";
import { localProductImage } from "../productImages";
import ImageAttribution from "../ImageAttribution";
import ReviewBox from "../ReviewBox";
import { useAuth } from "../useAuth";
import { useWishlist } from "../useWishlist";

export default function ProductCard({ product, onAdd, showReviews = false, showAttribution = false }) {
  const { user } = useAuth();
  const { savedIds, pending, toggle } = useWishlist();
  const saved = savedIds.has(Number(product.id));
  const busy = pending.has(Number(product.id));
  return <article className="product-card">
    <Link className="product-card-image-link" to={`/products/${product.id}`} aria-label={`View ${product.name}`}>
      <img className="product-image" src={localProductImage(product)} alt={product.name} loading="lazy" onError={event => { event.currentTarget.src = "/images/fallback.svg"; }} />
    </Link>
    <div className="product-content">
      <p className="product-meta"><span>{product.category || "Farm fresh"}</span><span className="status-pill">In stock</span></p>
      <h2><Link className="product-title-link" to={`/products/${product.id}`}>{product.name}</Link></h2>
      {product.description && <p className="product-description">{product.description}</p>}
      {product.farmer_name && <p className="product-location">Grown by {product.farmer_name}</p>}
      <p className="product-price">₹{Number(product.price).toFixed(2)} <small>/ {product.unit || "kg"}</small></p>
      {showAttribution && <ImageAttribution image={product.primary_image} compact />}
      <div className="product-card-actions">
        {user?.role === "customer" && <button className={`wishlist-button${saved ? " is-saved" : ""}`} type="button" disabled={busy} aria-pressed={saved} aria-label={saved ? `Remove ${product.name} from wishlist` : `Save ${product.name} to wishlist`} onClick={() => toggle(product)}>{saved ? "♥ Saved" : "♡ Save"}</button>}
        {onAdd && <button className="primary-button" type="button" onClick={() => onAdd(product)}>Add to cart</button>}
      </div>
      {showReviews && <ReviewBox productId={product.id} productName={product.name} />}
    </div>
  </article>;
}
