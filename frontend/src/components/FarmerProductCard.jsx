import { useState } from "react";
import { Link } from "react-router-dom";
import { localProductImage } from "../productImages";
import { priceLabel } from "../marketplaceModel";
import { isPurchasable, productStatusLabel } from "../farmerProfileModel";
import UiIcon from "./UiIcon.jsx";

const fallbackImage = "/images/fallback.svg";

// Storefront card for M18. It reuses the marketplace card classes and tokens, but it never
// opens a public detail page, shows a "sold out" state and hides the add-to-cart control
// when the server says the listing is not purchasable.
export default function FarmerProductCard({ product, detailHref, onAdd, signInHref = null, busy = false }) {
  const [imageFailed, setImageFailed] = useState(false);
  const purchasable = isPurchasable(product);
  const unit = product.unit || "kg";
  // Non-purchasable listings have no public image, so the local fallback is shown instead.
  const imageSource = imageFailed || !product.image ? fallbackImage : localProductImage(product);
  const title = purchasable && detailHref
    ? <Link className="product-title-link" to={detailHref}>{product.name}</Link>
    : product.name;

  return <article className={`product-card${purchasable ? "" : " is-unavailable"}`}>
    {purchasable && detailHref
      ? <Link className="product-card-image-link" to={detailHref} aria-label={`View ${product.name}`}>
        <img className={`product-image${imageSource === fallbackImage ? " product-image-fallback" : ""}`} src={imageSource} alt={product.name} loading="lazy" decoding="async" onError={() => setImageFailed(true)} />
      </Link>
      : <div className="product-card-image-link">
        <img className={`product-image${imageSource === fallbackImage ? " product-image-fallback" : ""}`} src={imageSource} alt={product.name} loading="lazy" decoding="async" onError={() => setImageFailed(true)} />
      </div>}
    <div className="product-content">
      <p className="product-meta">
        <span>{product.category || "Farm fresh"}</span>
        <span className={`status-pill${purchasable ? "" : " status-pill-unavailable"}`}>{productStatusLabel(product)}</span>
      </p>
      <h2 title={product.name}>{title}</h2>
      <div className="product-price-row">
        <p className="product-price">{priceLabel(product.price, unit)}</p>
        {purchasable && <span className="product-stock">{Number(product.quantity)} {unit} available</span>}
      </div>
      {product.description && <p className="product-description">{product.description}</p>}
      <div className="product-card-actions">
        {purchasable && onAdd
          ? <button className={`primary-button add-to-cart-button${busy ? " is-loading" : ""}`} type="button" disabled={busy} onClick={(event) => onAdd(product, event)}>{busy ? <span className="add-to-cart-spinner" aria-hidden="true" /> : <UiIcon name="cart" />}<span>{busy ? "Adding…" : "Add to cart"}</span></button>
          : purchasable && signInHref
            ? <Link className="button-link" to={signInHref}>Sign in to add to cart</Link>
            : !purchasable
              ? <p className="farmer-product-unavailable">This listing is sold out and cannot be added to the cart.</p>
              : null}
      </div>
      {purchasable && detailHref && <Link className="product-details-link" to={detailHref}>Product details <span aria-hidden="true">→</span></Link>}
    </div>
  </article>;
}
