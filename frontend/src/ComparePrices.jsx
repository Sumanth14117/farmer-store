import { useState } from "react";
import { Link } from "react-router-dom";
import { getPriceComparison } from "./api";
import { marketplaceState, priceLabel } from "./marketplaceModel";
import { farmerProfilePath } from "./farmerProfileModel";
import { captureAddSource, flyToCart, validateOfferForCart } from "./cartFeedback";

const PAGE_SIZE = 10;
const AVAILABILITY_OPTIONS = [
  { value: "available", label: "Available only" },
  { value: "all", label: "All approved listings" },
];

export default function ComparePrices({ setCart }) {
  const [query, setQuery] = useState("");
  const [groups, setGroups] = useState([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(0);
  const [sort, setSort] = useState("name");
  const [offerSort, setOfferSort] = useState("price_asc");
  const [location, setLocation] = useState("");
  const [farmer, setFarmer] = useState("");
  const [availability, setAvailability] = useState("available");
  const [addingId, setAddingId] = useState(null);
  const [addError, setAddError] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [searched, setSearched] = useState(false);
  const [truncated, setTruncated] = useState(false);

  function search({ pageIndex = 0, nextSort = sort, nextAvailability = availability } = {}) {
    setError("");
    setLoading(true);
    getPriceComparison({ q: query.trim(), sort: nextSort, offerSort, location: location.trim(), farmer: farmer.trim(), availability: nextAvailability, limit: PAGE_SIZE, offset: pageIndex * PAGE_SIZE }).then((data) => {
      setGroups(Array.isArray(data.groups) ? data.groups : []);
      setTotal(Number(data.total) || 0);
      setTruncated(Boolean(data.offers_truncated || data.total_is_lower_bound));
      setPage(pageIndex);
      setSearched(true);
    }).catch((requestError) => {
      setError(requestError.message || "Unable to compare prices");
    }).finally(() => setLoading(false));
  }

  const state = marketplaceState({ loading, error, count: groups.length });
  async function addOffer(offer, event) {
    if (!setCart || !offer.available) return;
    const source = captureAddSource(event?.currentTarget);
    setAddingId(offer.product_id);
    setAddError("");
    try {
      const validated = await validateOfferForCart(offer);
      setCart((current) => {
        const found = current.find((item) => Number(item.productId ?? item.id) === validated.id);
        return found
          ? current.map((item) => Number(item.productId ?? item.id) === validated.id ? { ...item, ...validated, qty: (Number(item.qty) || 0) + 1 } : item)
          : [...current, validated];
      });
      flyToCart(source, validated);
    } catch (requestError) {
      setAddError(requestError.message || "Unable to add this offer");
    } finally {
      setAddingId(null);
    }
  }

  return <section className="store-page compare-page">
    <div className="store-heading"><div><p className="eyebrow">Price comparison</p><h1>Compare farmer prices</h1><p>Offers are comparable only when the product name, category and unit match exactly. Prices and stock come from the marketplace database.</p></div><Link className="button-link" to="/nearby">Find nearby farms</Link></div>
    <form className="compare-form" onSubmit={(event) => { event.preventDefault(); search(); }}>
      <label>Product to compare<input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Tomato, spinach, rice…" maxLength="100" /></label>
      <label>Sort groups<select value={sort} onChange={(event) => setSort(event.target.value)}><option value="name">Product name</option><option value="price_asc">Lowest price first</option></select></label>
      <label>Sort offers<select value={offerSort} onChange={(event) => setOfferSort(event.target.value)}><option value="price_asc">Lowest price</option><option value="price_desc">Highest price</option><option value="delivery_time">Fastest preparation</option><option value="farmer">Farmer name</option></select></label>
      <label>Farmer or farm<input value={farmer} onChange={(event) => setFarmer(event.target.value)} placeholder="Farm name" maxLength="100" /></label>
      <label>Location<input value={location} onChange={(event) => setLocation(event.target.value)} placeholder="City, district, state or PIN" maxLength="100" /></label>
      <label>Availability<select value={availability} onChange={(event) => { setAvailability(event.target.value); search({ nextAvailability: event.target.value }); }}>{AVAILABILITY_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}</select></label>
      <button className="primary-button" disabled={loading}>{loading ? "Comparing…" : "Compare"}</button>
    </form>
    {addError && <p className="state-error" role="alert">{addError}</p>}
    <p className="muted">Search text is normalized for width, whitespace and ASCII case. Different units and quantities are never converted. Similar names, such as “Tomato” and “Tomatoes”, remain separate products unless a farmer lists them identically.</p>
    {truncated && state === "ready" && <p className="farmer-notice" role="status">The comparison scan reached its safety bound. This list and its total may be incomplete; narrow the search to see every matching product.</p>}

    {state === "loading" && <p className="page-state" role="status">Comparing prices…</p>}
    {state === "error" && <p className="state-error" role="alert">{error}<button className="secondary-button" onClick={() => search({ pageIndex: page })}>Retry</button></p>}
    {state === "empty" && <p className="empty-state">{searched ? (availability === "all" ? "No approved listings match this search. Try another product name or browse the marketplace." : "No available products match this search. Try another product name, or include all approved listings to see sold-out produce.") : "Search for a product to compare offers from different farmers."}</p>}

    {state === "ready" && <>
      <div className="compare-groups">{groups.map((group) => <article className="compare-card" key={group.key}>
        <div className="compare-card-heading"><div><h2>{group.name}</h2><p className="muted">{group.category || "Uncategorised"} · per {group.unit}</p></div><div className="compare-summary">{group.cheapest_price == null ? <span className="sold-out-pill">No available offer</span> : <span className="cheapest-label">Cheapest {priceLabel(group.cheapest_price, group.unit)}</span>}<span>{group.farmer_count} {group.farmer_count === 1 ? "farmer" : "farmers"}</span></div></div>
        <div className="offer-table-wrap"><table className="offer-table"><caption className="sr-only">Offers for {group.name}, with available offers first</caption><thead><tr><th scope="col">Farmer</th><th scope="col">Location</th><th scope="col">Price</th><th scope="col">Availability</th><th scope="col">Delivery</th><th scope="col">Rating</th><th scope="col">Product</th></tr></thead><tbody>{group.offers.map((offer) => {
          const profileHref = farmerProfilePath(offer.farmer_public_id);
          return <tr key={offer.product_id} className={`${offer.is_cheapest && offer.available ? "cheapest-row" : ""}${offer.available ? "" : " offer-row-unavailable"}`}>
            <td>{profileHref ? <Link className="farmer-name-link" to={profileHref}>{offer.farmer_name || "Farmer"}</Link> : offer.farmer_name || "Farmer"}{offer.farmer_is_demo && <span className="demo-farm-badge">Demo</span>}</td>
            <td>{offer.farmer_location || "Not listed"}</td>
            <td>{priceLabel(offer.price, offer.unit)}{offer.normalized && offer.unit !== group.unit && <span className="muted"> · {priceLabel(offer.price_per_base_unit, group.unit)}</span>}{offer.is_cheapest && offer.available && <span className="cheapest-pill">Cheapest</span>}{!offer.available && <span className="sold-out-pill">Sold out</span>}</td>
            <td>{offer.available ? `${offer.quantity} ${offer.unit} in stock` : "Currently unavailable"}</td>
            <td>{offer.delivery_available ? <>{offer.preparation_min_minutes != null ? `Ready in ${offer.preparation_min_minutes}–${offer.preparation_max_minutes} min` : "Delivery available"}</> : offer.pickup_available ? "Pickup only" : "Not listed"}</td>
            <td>{Number(offer.review_count) > 0 ? `${Number(offer.rating_average).toFixed(1)} ★ (${offer.review_count})` : "No ratings yet"}</td>
            <td><div className="offer-actions">{offer.available ? <Link to={`/products/${offer.product_id}`}>View</Link> : <span className="muted">No public listing page</span>}{setCart && <button type="button" className="secondary-button" disabled={!offer.available || addingId === offer.product_id} onClick={(event) => addOffer(offer, event)}>{addingId === offer.product_id ? "Adding…" : offer.available ? "Add to cart" : "Out of stock"}</button>}</div></td>
          </tr>;
        })}</tbody></table></div>
        {group.farmer_count === 1 && <p className="muted">Only one farmer currently offers this exact product and unit.</p>}
      </article>)}</div>
      <div className="farmer-pagination"><span>{total} comparable {total === 1 ? "product" : "products"}</span><button className="secondary-button" disabled={page === 0} onClick={() => search({ pageIndex: page - 1 })}>Previous</button><button className="secondary-button" disabled={(page + 1) * PAGE_SIZE >= total} onClick={() => search({ pageIndex: page + 1 })}>Next</button></div>
    </>}
  </section>;
}
