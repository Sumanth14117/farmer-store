import { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { API_BASE, getCatalogueProduct } from "./api.js";
import { catalogueImageUrl } from "./imageUrlModel.js";
import ImageAttribution from "./ImageAttribution.jsx";

function currentOrigin() {
  return typeof window !== "undefined" ? window.location.origin : undefined;
}

function attributeLabel(key) {
  const label = String(key).replace(/_/g, " ");
  return label.charAt(0).toUpperCase() + label.slice(1);
}

export default function CatalogueDetail() {
  const { slug } = useParams();
  const [product, setProduct] = useState(null);
  const [offerPolicy, setOfferPolicy] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const data = await getCatalogueProduct(slug);
        if (!active) return;
        setProduct(data.catalogue_product || null);
        setOfferPolicy(data.offer_policy || "");
        setError("");
        setLoading(false);
      } catch (requestError) {
        if (!active) return;
        setProduct(null);
        setError(requestError?.status === 404 ? "Catalogue product not found." : (requestError?.message || "Unable to load the product guide"));
        setLoading(false);
      }
    })();
    return () => { active = false; };
  }, [slug]);

  if (loading) return <section className="store-page catalogue-detail-page"><p className="page-state" role="status">Loading product guide…</p></section>;
  if (error || !product) return <section className="store-page catalogue-detail-page">
    <div className="empty-state marketplace-empty" role="alert">
      <h2>{error || "Catalogue product not found"}</h2>
      <p>The product guide may have moved or the address may be incorrect.</p>
      <Link className="button-link" to="/catalogue">Back to crop catalogue</Link>
    </div>
  </section>;

  const offers = Array.isArray(product.offers) ? product.offers : [];
  const imageUrl = product.image ? catalogueImageUrl(product.image.url, API_BASE, currentOrigin()) : "";
  const attributes = Object.entries(product.attributes || {});

  return <section className="store-page catalogue-detail-page">
    <p><Link className="product-details-link" to="/catalogue"><span aria-hidden="true">←</span> Back to crop catalogue</Link></p>
    <article className="catalogue-detail">
      <div className="catalogue-detail-grid">
        <figure className="catalogue-detail-media">
          {product.image && imageUrl !== "/images/fallback.svg"
            ? <img src={imageUrl} alt={product.name} decoding="async" />
            : <div className="catalogue-card-no-image">No verified photograph is available for this product yet.</div>}
          {product.image
            ? <ImageAttribution image={product.image} />
            : <figcaption className="catalogue-image-missing">No verified, licensed product photograph is recorded for this entry.</figcaption>}
        </figure>
        <div className="catalogue-detail-copy">
          <p className="catalogue-kicker">{product.category} · {product.subcategory}</p>
          <h1>{product.name}</h1>
          <p className="catalogue-description">{product.description}</p>
          <dl className="catalogue-facts">
            <div><dt>Measurement unit</dt><dd>{product.unit}</dd></div>
            {attributes.map(([key, value]) => <div key={key}><dt>{attributeLabel(key)}</dt><dd>{value}</dd></div>)}
          </dl>
          <p className="catalogue-note">{offerPolicy || "Catalogue information is not a farmer offer. Seller, price and stock appear only when an eligible farmer offer is linked."}</p>
        </div>
      </div>

      <section className="catalogue-section" aria-labelledby="catalogue-varieties">
        <h2 id="catalogue-varieties">Common varieties</h2>
        <ul>{product.varieties.map((variety) => <li key={variety}>{variety}</li>)}</ul>
      </section>
      <section className="catalogue-section" aria-labelledby="catalogue-quality">
        <h2 id="catalogue-quality">Quality and grading</h2>
        <p>{product.quality_grading}</p>
      </section>
      <section className="catalogue-section" aria-labelledby="catalogue-storage">
        <h2 id="catalogue-storage">Storage and handling</h2>
        <p>{product.storage_handling}</p>
      </section>
      <section className="catalogue-section" aria-labelledby="catalogue-uses">
        <h2 id="catalogue-uses">Common uses</h2>
        <p>{product.uses}</p>
      </section>
      <section className="catalogue-section" aria-labelledby="catalogue-keywords">
        <h2 id="catalogue-keywords">Search keywords</h2>
        <div className="catalogue-keywords">{product.keywords.map((keyword) => <span className="catalogue-keyword" key={keyword}>{keyword}</span>)}</div>
      </section>

      <section className="catalogue-section catalogue-offers" aria-labelledby="catalogue-offers">
        <div className="section-heading">
          <h2 id="catalogue-offers">Farmer offers for this product</h2>
          <Link className="product-details-link" to={`/catalogue/${product.slug}/offers`}>View all offers <span aria-hidden="true">→</span></Link>
        </div>
        {offers.length > 0
          ? <div className="catalogue-offer-list">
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
          </div>
          : <div className="empty-state marketplace-empty" role="status">
            <h3>No farmers are currently selling this product. Check back soon.</h3>
            <p>This page is a product guide only. It does not set a price, stock quantity, seller or delivery promise.</p>
            <Link className="button-link" to="/marketplace">Browse available farmer offers</Link>
          </div>}
      </section>
    </article>
  </section>;
}
