import { useState } from "react";
import { Link } from "react-router-dom";
import { getNearbyFarmers } from "./api";
import { locationSummary, marketplaceState, proximityExplanation, proximityLabel, validateDiscoveryInput } from "./marketplaceModel";
import { farmerProfilePath } from "./farmerProfileModel";

const PAGE_SIZE = 12;

export default function NearbyFarmers() {
  const [place, setPlace] = useState("");
  const [sort, setSort] = useState("proximity");
  const [farmers, setFarmers] = useState([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [searched, setSearched] = useState(false);

  function search({ pageIndex = 0, nextSort = sort } = {}) {
    const validation = validateDiscoveryInput({ location: place, sort: nextSort });
    if (validation) {
      setError(validation);
      return;
    }
    setError("");
    setLoading(true);
    getNearbyFarmers({
      location: place.trim(),
      sort: nextSort,
      limit: PAGE_SIZE,
      offset: pageIndex * PAGE_SIZE,
    }).then((data) => {
      setFarmers(Array.isArray(data.farmers) ? data.farmers : []);
      setTotal(Number(data.total) || 0);
      setPage(pageIndex);
      setSearched(true);
    }).catch((requestError) => {
      setError(requestError.message || "Unable to load nearby farmers");
    }).finally(() => setLoading(false));
  }

  const state = marketplaceState({ loading, error, count: farmers.length });

  return <section className="store-page discovery-page">
    <div className="store-heading"><div><p className="eyebrow">Nearby farmer discovery</p><h1>Find farms near you</h1><p>Search by city, locality or six-digit PIN code. Results are matched by the public administrative area on each approved farm application. No coordinates are accepted and no exact distance is shown.</p></div><Link className="button-link" to="/compare">Compare prices</Link></div>
    <form className="discovery-form" onSubmit={(event) => { event.preventDefault(); search(); }}>
      <label>City, locality or PIN code<input value={place} onChange={(event) => setPlace(event.target.value)} placeholder="Mysuru, ಬೆಂಗಳೂರು or 570001" maxLength="100" autoComplete="address-level2" /></label>
      <label>Sort<select value={sort} onChange={(event) => setSort(event.target.value)}><option value="proximity">Best locality match</option><option value="name">Farm name</option><option value="newest">Recently updated</option></select></label>
      <div className="discovery-actions">
        <button className="primary-button" disabled={loading}>{loading ? "Searching…" : "Find farmers"}</button>
      </div>
    </form>
    <p className="muted discovery-privacy">Farmer locations come from approved applications whose owners chose to appear in the public directory. A result may match the same PIN code, city or village, district or state. This is an administrative-area match, not a measured distance, and it cannot be used to probe farm coordinates.</p>

    {state === "loading" && <p className="page-state" role="status">Finding farmers…</p>}
    {state === "error" && <p className="state-error" role="alert">{error}<button className="secondary-button" onClick={() => search({ pageIndex: page })}>Retry</button></p>}
    {state === "empty" && <p className="empty-state">{searched ? "No approved farmers match this location yet. Try a nearby city, district or another PIN code." : "Enter a city, locality or six-digit PIN code to see approved farms."}</p>}

    {state === "ready" && <>
      <div className="nearby-grid">{farmers.map((farmer, index) => {
        const profileHref = farmerProfilePath(farmer.public_id);
        return <article className="nearby-card" key={`${farmer.farm_name}-${farmer.pincode}-${index}`}>
        <div className="nearby-card-heading"><div><h2>{profileHref ? <Link className="farmer-name-link" to={profileHref}>{farmer.farm_name}</Link> : farmer.farm_name}</h2><p className="product-location">{locationSummary(farmer)}{farmer.pincode ? ` · ${farmer.pincode}` : ""}</p></div><span className="proximity-badge">{proximityLabel(farmer)}</span></div>
        <p className="muted">{proximityExplanation(farmer)}</p>
        <p>{farmer.product_count} available {farmer.product_count === 1 ? "product" : "products"}</p>
        {farmer.sample_products?.length > 0 && <ul className="nearby-products">{farmer.sample_products.map((product) => <li key={product.product_id}><Link to={`/products/${product.product_id}`}>{product.name}</Link><span>₹{Number(product.price).toFixed(2)} / {product.unit}</span></li>)}</ul>}
      </article>;
      })}</div>
      <div className="farmer-pagination"><span>{total} approved {total === 1 ? "farmer" : "farmers"}</span><button className="secondary-button" disabled={page === 0} onClick={() => search({ pageIndex: page - 1 })}>Previous</button><button className="secondary-button" disabled={(page + 1) * PAGE_SIZE >= total} onClick={() => search({ pageIndex: page + 1 })}>Next</button></div>
    </>}
  </section>;
}
