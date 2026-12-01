import { useState } from "react";
import { Link } from "react-router-dom";
import { getPriceComparison } from "./api";
import { marketplaceState, priceLabel } from "./marketplaceModel";

const PAGE_SIZE = 10;

export default function ComparePrices() {
  const [query, setQuery] = useState("");
  const [groups, setGroups] = useState([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(0);
  const [sort, setSort] = useState("name");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [searched, setSearched] = useState(false);
  const [truncated, setTruncated] = useState(false);

  function search({ pageIndex = 0, nextSort = sort } = {}) {
    setError("");
    setLoading(true);
    getPriceComparison({ q: query.trim(), sort: nextSort, limit: PAGE_SIZE, offset: pageIndex * PAGE_SIZE }).then((data) => {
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

  return <section className="store-page compare-page">
    <div className="store-heading"><div><p className="eyebrow">Price comparison</p><h1>Compare farmer prices</h1><p>Offers are comparable only when the product name, category and unit match exactly. Prices and stock come from the marketplace database.</p></div><Link className="button-link" to="/nearby">Find nearby farms</Link></div>
    <form className="compare-form" onSubmit={(event) => { event.preventDefault(); search(); }}>
      <label>Product to compare<input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Tomato, spinach, rice…" maxLength="100" /></label>
      <label>Sort groups<select value={sort} onChange={(event) => setSort(event.target.value)}><option value="name">Product name</option><option value="price_asc">Lowest price first</option></select></label>
      <button className="primary-button" disabled={loading}>{loading ? "Comparing…" : "Compare"}</button>
    </form>
    <p className="muted">Search text is normalized for width, whitespace and ASCII case. Different units and quantities are never converted. Similar names, such as “Tomato” and “Tomatoes”, remain separate products unless a farmer lists them identically.</p>
    {truncated && state === "ready" && <p className="farmer-notice" role="status">The comparison scan reached its safety bound. This list and its total may be incomplete; narrow the search to see every matching product.</p>}

    {state === "loading" && <p className="page-state" role="status">Comparing prices…</p>}
    {state === "error" && <p className="state-error" role="alert">{error}<button className="secondary-button" onClick={() => search({ pageIndex: page })}>Retry</button></p>}
    {state === "empty" && <p className="empty-state">{searched ? "No available products match this search. Try another product name or browse the marketplace." : "Search for a product to compare offers from different farmers."}</p>}

    {state === "ready" && <>
      <div className="compare-groups">{groups.map((group) => <article className="compare-card" key={group.key}>
        <div className="compare-card-heading"><div><h2>{group.name}</h2><p className="muted">{group.category || "Uncategorised"} · per {group.unit}</p></div><div className="compare-summary"><span className="cheapest-label">Cheapest {priceLabel(group.cheapest_price, group.unit)}</span><span>{group.farmer_count} {group.farmer_count === 1 ? "farmer" : "farmers"}</span></div></div>
        <div className="offer-table-wrap"><table className="offer-table"><caption className="sr-only">Offers for {group.name}, sorted by price per {group.unit}</caption><thead><tr><th scope="col">Farmer</th><th scope="col">Price</th><th scope="col">Available</th><th scope="col"><span className="sr-only">Product</span></th></tr></thead><tbody>{group.offers.map((offer) => <tr key={offer.product_id} className={offer.is_cheapest ? "cheapest-row" : ""}><td>{offer.farmer_name || "Farmer"}</td><td>{priceLabel(offer.price, offer.unit)}{offer.is_cheapest && <span className="cheapest-pill">Cheapest</span>}</td><td>{offer.quantity} {offer.unit} in stock</td><td><Link to={`/products/${offer.product_id}`}>View product</Link></td></tr>)}</tbody></table></div>
        {group.farmer_count === 1 && <p className="muted">Only one farmer currently offers this exact product and unit.</p>}
      </article>)}</div>
      <div className="farmer-pagination"><span>{total} comparable {total === 1 ? "product" : "products"}</span><button className="secondary-button" disabled={page === 0} onClick={() => search({ pageIndex: page - 1 })}>Previous</button><button className="secondary-button" disabled={(page + 1) * PAGE_SIZE >= total} onClick={() => search({ pageIndex: page + 1 })}>Next</button></div>
    </>}
  </section>;
}
