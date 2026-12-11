import { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { getProduct, getProductOffers, getRecentlyViewedToken, recordRecentlyViewed } from "./api";
import { galleryImageUrl, localProductImage } from "./productImages";
import { activeGalleryImages } from "./imageUrlModel.js";
import ImageAttribution from "./ImageAttribution";
import { priceLabel } from "./marketplaceModel";
import { ratingLabel, stockLabel, unitPriceLabel } from "./comparisonModel";
import { useAuth } from "./useAuth";
import { useWishlist } from "./useWishlist";
import { captureAddSource, flyToCart, validateOfferForCart } from "./cartFeedback";

export default function ProductDetail({ cart, setCart }) {
  const { id } = useParams();
  const { user } = useAuth();
  const { savedIds, pending, toggle } = useWishlist();
  const [data, setData] = useState(null), [error, setError] = useState(null);
  const [offers, setOffers] = useState(null), [offerError, setOfferError] = useState(null);
  const [activeImage, setActiveImage] = useState(0);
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

  async function add(event) {
    const source = captureAddSource(event?.currentTarget);
    setAddError("");
    setAdding(true);
    try {
      const offer = await validateOfferForCart(data);
      setCart((current) => {
        const found = current.find((item) => Number(item.productId ?? item.id) === offer.id);
        return found
          ? current.map((item) => Number(item.productId ?? item.id) === offer.id ? { ...item, ...offer, qty: (Number(item.qty) || 0) + 1 } : item)
          : [...current, offer];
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
  // Only current photographs are gallery images; superseded rows stay in the database
  // for provenance but must never appear in the active gallery.
  const gallery = activeGalleryImages(currentProduct);
  const selectedImage = gallery[activeImage] || currentProduct.primary_image;
  const mainImageSource = selectedImage ? galleryImageUrl(selectedImage) : localProductImage(currentProduct);

  return <section className="content-page">
    <Link to="/store">← Back to marketplace</Link>
    <article className="product-detail">
      <div className="product-gallery">
        <img className="product-gallery-main" src={mainImageSource} alt={currentProduct.name} onError={(event) => { event.currentTarget.src = "/images/fallback.svg"; }} />
        {gallery.length > 1 && <div className="product-gallery-thumbnails" aria-label="Product photographs">{gallery.map((image,index)=><button type="button" className={index===activeImage?"selected":""} key={`${image.source_type}-${image.id}`} onClick={()=>setActiveImage(index)} aria-label={`Show product photograph ${index+1}`} aria-pressed={index===activeImage}><img src={galleryImageUrl(image)} alt="" loading="lazy" onError={event=>{event.currentTarget.src="/images/fallback.svg"}} /></button>)}</div>}
        <ImageAttribution image={selectedImage || currentProduct.primary_image} />
      </div>
      <div>
        <p className="eyebrow">{currentProduct.category || "Farm fresh"}</p>
        <h1>{currentProduct.name}</h1>
        <p>{currentProduct.description || "Freshly offered by a local grower."}</p>
        {currentProduct.farmer_name && <p>Grown by {currentProduct.farmer_name}{currentProduct.farmer_location ? ` · ${currentProduct.farmer_location}` : ""}{currentProduct.farmer_is_demo ? <span className="demo-farm-badge">Demo farm</span> : null}</p>}
        {Object.keys(currentProduct.attributes || {}).length > 0 && <dl className="product-attributes">{Object.entries(currentProduct.attributes).map(([key,value])=><div key={key}><dt>{currentProduct.category_attribute_schema?.find(field=>field.key===key)?.label||key}</dt><dd>{Array.isArray(value)?value.join(", "):typeof value==="boolean"?value?"Yes":"No":String(value)}</dd></div>)}</dl>}
        <p className="product-price">₹{Number(currentProduct.price).toFixed(2)} <small>/ {currentProduct.unit || "kg"}</small></p>
        <p className="status-pill">Available now</p>
        {user?.role === "customer" && <button type="button" className={`wishlist-button${savedIds.has(Number(currentProduct.id)) ? " is-saved" : ""}`} disabled={pending.has(Number(currentProduct.id))} aria-pressed={savedIds.has(Number(currentProduct.id))} aria-label={savedIds.has(Number(currentProduct.id)) ? `Remove ${currentProduct.name} from wishlist` : `Save ${currentProduct.name} to wishlist`} onClick={() => toggle(currentProduct)}>{savedIds.has(Number(currentProduct.id)) ? "♥ Saved to wishlist" : "♡ Save to wishlist"}</button>}
        <div><button className="primary-button" onClick={add} disabled={adding || Number(currentProduct.quantity) <= 0}>{adding ? "Adding…" : Number(currentProduct.quantity) > 0 ? "Add to cart" : "Out of stock"}</button> <Link to="/cart">View cart ({cart.reduce((n, item) => n + (Number(item.qty) || 0), 0)})</Link></div>
        {addError && <p className="form-error" role="alert">{addError}</p>}
      </div>
    </article>

    <section className="detail-comparison" aria-labelledby="comparison-heading">
      <h2 id="comparison-heading">Compare prices from other farmers</h2>
      {!currentOffers && !currentOfferError && <p className="muted" role="status">Loading comparable offers…</p>}
      {currentOfferError && <p className="muted">{currentOfferError}. The listed price above is still the current marketplace price.</p>}
      {currentOffers && <>
        <p className="muted">Same product name, category and unit: {currentOffers.comparison.name} · per {currentOffers.comparison.unit}. {currentOffers.comparison.farmer_count} {currentOffers.comparison.farmer_count === 1 ? "farmer" : "farmers"} currently offer it.</p>
        {currentOffers.offers_truncated && <p className="farmer-notice" role="status">This comparison reached its safety bound. Additional offers may exist; narrow the search from the comparison page to see them.</p>}
        {otherFarmers.length === 0 ? <p className="empty-state">No other farmer currently offers this exact product and unit. Similar names or different units are not treated as equivalent.</p> : <div className="offer-table-wrap"><table className="offer-table"><caption className="sr-only">Comparable offers for {currentOffers.comparison.name}</caption><thead><tr><th scope="col">Farmer</th><th scope="col">Location</th><th scope="col">Price</th><th scope="col">Stock</th><th scope="col">Delivery</th><th scope="col">Rating</th><th scope="col"><span className="sr-only">Product</span></th></tr></thead><tbody>{currentOffers.offers.map((offer) => <tr key={offer.product_id} className={offer.is_cheapest ? "cheapest-row" : ""}><td>{offer.farmer_name || "Farmer"}{offer.farmer_is_demo && <span className="demo-farm-badge">Demo</span>}{offer.product_id === currentProduct.id ? " (this listing)" : ""}</td><td>{offer.farmer_location || "Not listed"}</td><td>{priceLabel(offer.price, offer.unit)}{offer.normalized && offer.base_unit !== offer.unit && <span className="muted"> · {unitPriceLabel(offer)}</span>}{offer.is_cheapest && <span className="cheapest-pill">Cheapest</span>}</td><td>{stockLabel(offer)}</td><td>{offer.delivery_available ? offer.preparation_min_minutes != null ? `Ready in ${offer.preparation_min_minutes}–${offer.preparation_max_minutes} min` : "Delivery available" : offer.pickup_available ? "Pickup only" : "Not listed"}</td><td>{ratingLabel(offer)}</td><td>{offer.product_id === currentProduct.id ? <Link to={`/products/${offer.product_id}`} aria-current="page">This product</Link> : <Link to={`/products/${offer.product_id}`}>View product</Link>}</td></tr>)}</tbody></table></div>}
      </>}
    </section>
  </section>;
}
