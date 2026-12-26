import { useContext, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { AuthContext } from "./authContext";
import { getPriceComparison } from "./api";
import { priceLabel } from "./marketplaceModel";
import { farmerProfilePath } from "./farmerProfileModel";
import { addCartLine, captureAddSource, flyToCart, validateOfferForCart } from "./cartFeedback";
import {
  AVAILABILITY_FILTERS, DISTANCE_SORT_NOTE, GROUP_SORTS, OFFER_SORTS, PAGE_SIZE, RATING_FILTERS, RATING_FILTER_NOTE, RATING_NOTE,
  UNIT_NORMALIZATION_NOTE, availabilityLabel, comparisonBasisLabel, comparisonQuery, comparisonState,
  groupRatingLabel, groupSummary, priceRangeError, ratingLabel, resultSummary, stockLabel, unitPriceLabel,
} from "./comparisonModel";

const EMPTY_FILTERS = {
  q: "", category: "", minPrice: "", maxPrice: "", farmer: "", location: "",
  availability: "available", minRating: "", sort: "unit_price_asc", offerSort: "unit_price_asc",
};

// One native input handler covers typing, paste, drop and composition, and the browser test
// asserts a new value reaches this state. React 19 does not run the simulated onChange for an
// untrusted input event in jsdom, so onInput is the single reliable handler for these fields.
function textField(value, onValue) {
  return { value, onInput: (event) => onValue(event.target.value) };
}

// Advanced farmer comparison (M19). The page only reads the public comparison endpoint: every
// price, stock figure and rating comes from the database, and the cart never keeps a client
// price. The server revalidates the chosen offer again when the order is placed.
export default function ComparePrices({ cart = [], setCart }) {
  const auth = useContext(AuthContext);
  const user = auth?.user ?? null;
  const navigate = useNavigate();
  const [filters, setFilters] = useState(EMPTY_FILTERS);
  const [groups, setGroups] = useState([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(0);
  const [truncated, setTruncated] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [filterError, setFilterError] = useState("");
  const [searched, setSearched] = useState(false);
  const [addingId, setAddingId] = useState(null);
  const [addError, setAddError] = useState("");
  const [notice, setNotice] = useState("");
  const requestVersion = useRef(0);

  function search({ pageIndex = 0, next = filters } = {}) {
    const version = ++requestVersion.current;
    setError("");
    setAddError("");
    setLoading(true);
    getPriceComparison(comparisonQuery({ ...next, page: pageIndex })).then((data) => {
      // A slower, older response never replaces a newer one.
      if (version !== requestVersion.current) return;
      setGroups(Array.isArray(data.groups) ? data.groups : []);
      setTotal(Number(data.total) || 0);
      setTruncated(Boolean(data.offers_truncated || data.total_is_lower_bound));
      setPage(pageIndex);
      setSearched(true);
    }).catch((requestError) => {
      if (version !== requestVersion.current) return;
      setGroups([]);
      setError(requestError.message || "Unable to compare prices");
    }).finally(() => {
      if (version === requestVersion.current) setLoading(false);
    });
  }

  function update(field, value, { immediate = false } = {}) {
    const next = { ...filters, [field]: value };
    setFilters(next);
    setFilterError("");
    if (immediate) search({ next });
  }

  function submit(event) {
    event.preventDefault();
    const message = priceRangeError(filters.minPrice, filters.maxPrice);
    if (message) {
      setFilterError(message);
      return;
    }
    search({ next: filters });
  }

  function reset() {
    setFilters(EMPTY_FILTERS);
    setFilterError("");
    search({ next: EMPTY_FILTERS });
  }

  // The cart line is created from the product endpoint's current record, never from the offer
  // row on screen. If the listing changed, the customer is told instead of keeping a stale price.
  async function addOffer(offer, event) {
    if (!user) { navigate(`/login?returnTo=${encodeURIComponent(window.location.pathname + window.location.search)}`); return; }
    if (!setCart || offer.available !== true) return;
    const source = captureAddSource(event?.currentTarget);
    setAddingId(offer.product_id);
    setAddError("");
    setNotice("");
    try {
      // The comparison row identifies its listing as product_id; the cart validator expects a
      // product id, and then re-reads the current record before anything reaches the cart.
      const validated = await validateOfferForCart({ ...offer, id: offer.product_id }, cart);
      setCart((current) => addCartLine(current, validated));
      flyToCart(source, validated);
      setNotice(`${validated.name} was added to your cart.`);
    } catch (requestError) {
      setAddError(requestError.message || "Unable to add this offer");
    } finally {
      setAddingId(null);
    }
  }

  const state = comparisonState({ loading, error, count: groups.length });
  const totals = resultSummary({ total, page, pageSize: PAGE_SIZE, truncated });

  return <section className="store-page compare-page">
    <div className="store-heading">
      <div>
        <p className="eyebrow">Farmer comparison</p>
        <h1>Compare farmer prices and offers</h1>
        <p>One product, several farmers, one table. Compare the stated price, the price per kg, litre or item, stock, rating and the farm behind each offer. Prices and stock come from the marketplace database, not from this page.</p>
      </div>
      <Link className="button-link" to="/nearby">Find nearby farms</Link>
    </div>

    <form className="compare-filters" onSubmit={submit} aria-describedby="compare-rules">
      <label>Product to compare
        <input {...textField(filters.q, (value) => update("q", value))} placeholder="Tomato, spinach, rice…" maxLength="100" />
      </label>
      <label>Category
        <input {...textField(filters.category, (value) => update("category", value))} placeholder="Vegetables" maxLength="100" />
      </label>
      <label>Farmer or farm
        <input {...textField(filters.farmer, (value) => update("farmer", value))} placeholder="Farm name" maxLength="100" />
      </label>
      <label>Location
        <input {...textField(filters.location, (value) => update("location", value))} placeholder="City, district, state or PIN" maxLength="100" />
      </label>
      <label>Lowest price (₹)
        <input type="number" inputMode="decimal" min="0" step="0.01" {...textField(filters.minPrice, (value) => update("minPrice", value))} placeholder="0.00" />
      </label>
      <label>Highest price (₹)
        <input type="number" inputMode="decimal" min="0" step="0.01" {...textField(filters.maxPrice, (value) => update("maxPrice", value))} placeholder="Any" />
      </label>
      <label>Availability
        <select value={filters.availability} onChange={(event) => update("availability", event.target.value, { immediate: true })}>
          {AVAILABILITY_FILTERS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>
      </label>
      <label>Rating
        <select value={filters.minRating} onChange={(event) => update("minRating", event.target.value, { immediate: true })}>
          {RATING_FILTERS.map((option) => <option key={option.value || "any"} value={option.value}>{option.label}</option>)}
        </select>
      </label>
      <label>Sort products
        <select value={filters.sort} onChange={(event) => update("sort", event.target.value, { immediate: true })}>
          {GROUP_SORTS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>
      </label>
      <label>Sort offers
        <select value={filters.offerSort} onChange={(event) => update("offerSort", event.target.value, { immediate: true })}>
          {OFFER_SORTS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          <option value="distance" disabled>Distance (not available)</option>
        </select>
      </label>
      <div className="compare-actions">
        <button className="primary-button" disabled={loading}>{loading ? "Comparing…" : "Compare"}</button>
        <button className="secondary-button" type="button" onClick={reset} disabled={loading}>Reset</button>
      </div>
    </form>

    {filterError && <p className="state-error" role="alert">{filterError}</p>}
    <div id="compare-rules" className="compare-hints">
      <p className="muted">{UNIT_NORMALIZATION_NOTE}</p>
      <p className="muted">{RATING_NOTE}</p>
      <p className="muted">{RATING_FILTER_NOTE}</p>
      <p className="muted">{DISTANCE_SORT_NOTE}</p>
    </div>

    <p className="compare-status" aria-live="polite">{state === "ready" ? totals : loading ? "Comparing prices…" : ""}</p>
    {notice && <p className="farmer-notice" role="status">{notice}</p>}
    {addError && <p className="state-error" role="alert">{addError}</p>}

    {state === "loading" && <div className="compare-groups compare-groups-skeleton" aria-busy="true" aria-label="Loading comparison">
      {[0, 1].map((index) => <div className="compare-card compare-skeleton" key={index}><span /><span /><span /><span /></div>)}
    </div>}

    {state === "error" && <p className="state-error" role="alert">{error} <button className="secondary-button" onClick={() => search({ pageIndex: page })}>Retry</button></p>}

    {state === "empty" && <p className="empty-state">{searched
      ? "No offer matches these filters. Widen the price range, clear the category, or include sold-out listings to see withdrawn produce."
      : "Search for a product to compare offers from different farmers."}</p>}

    {state === "ready" && <>
      <div className="compare-groups">{groups.map((group) => <article className="compare-card" key={group.key}>
        <div className="compare-card-heading">
          <div>
            <h2>{group.name}</h2>
            <p className="muted">{group.category || "Uncategorised"} · per {group.unit} · {comparisonBasisLabel(group)}</p>
            <p className="muted">{groupSummary(group)} · {groupRatingLabel(group)}</p>
          </div>
          <div className="compare-summary">
            {group.cheapest_price == null
              ? <span className="sold-out-pill">No available offer</span>
              : <span className="cheapest-label">Cheapest {priceLabel(group.cheapest_price, group.unit)}</span>}
            {Number(group.low_stock_offer_count) > 0 && <span className="stock-pill stock-pill-low">{group.low_stock_offer_count} low stock</span>}
          </div>
        </div>
        <div className="offer-table-wrap">
          <table className="offer-table">
            <caption className="sr-only">Offers for {group.name}, available offers first, with the stated price and the price per {group.unit}</caption>
            <thead><tr>
              <th scope="col">Farmer</th>
              <th scope="col">Location</th>
              <th scope="col">Stated price</th>
              <th scope="col">Price per {group.unit}</th>
              <th scope="col">Stock</th>
              <th scope="col">Rating</th>
              <th scope="col">Offer</th>
              <th scope="col">Product</th>
            </tr></thead>
            <tbody>{group.offers.map((offer) => {
              // A product-linked offer stays visible when directory consent is off, but its
              // profile route answers 404. Link only a profile the server marks public.
              const profileHref = offer.farmer_profile_available === true ? farmerProfilePath(offer.farmer_public_id) : "";
              const purchasable = offer.available === true;
              return <tr key={offer.product_id} className={`${offer.is_cheapest && purchasable ? "cheapest-row" : ""}${purchasable ? "" : " offer-row-unavailable"}`}>
                <td>
                  {profileHref ? <Link className="farmer-name-link" to={profileHref}>{offer.farmer_name || "Farmer"}</Link> : offer.farmer_name || "Farmer"}
                  {offer.farmer_is_demo && <span className="demo-farm-badge">Demo</span>}
                </td>
                <td>{offer.farmer_location || "Not listed"}</td>
                <td>
                  {priceLabel(offer.price, offer.unit)}
                  {offer.unit !== group.unit && offer.base_unit && <span className="muted"> · per {offer.base_unit}</span>}
                  {offer.is_cheapest && purchasable && <span className="cheapest-pill">Cheapest</span>}
                  {!purchasable && <span className="sold-out-pill">Sold out</span>}
                  {purchasable && offer.low_stock === true && <span className="stock-pill stock-pill-low">Low stock</span>}
                </td>
                <td>{unitPriceLabel(offer)}</td>
                <td>{stockLabel(offer)}<span className="sr-only">, {availabilityLabel(offer)}</span></td>
                <td>{ratingLabel(offer)}</td>
                <td>{offer.delivery_available
                  ? offer.preparation_min_minutes != null ? `Ready in ${offer.preparation_min_minutes}–${offer.preparation_max_minutes} min` : "Delivery available"
                  : offer.pickup_available ? "Pickup only" : "Not listed"}</td>
                <td>
                  <div className="offer-actions">
                    {purchasable ? <Link to={`/products/${offer.product_id}`}>View</Link> : <span className="muted">No public listing page</span>}
                    {setCart && <button type="button" className="secondary-button" disabled={!purchasable || addingId === offer.product_id} onClick={(event) => addOffer(offer, event)}>{addingId === offer.product_id ? "Adding…" : purchasable ? "Add to cart" : "Out of stock"}</button>}
                  </div>
                </td>
              </tr>;
            })}</tbody>
          </table>
        </div>
        <ul className="offer-cards" aria-label={`Offers for ${group.name} on small screens`}>
          {group.offers.map((offer) => {
            const profileHref = offer.farmer_profile_available === true ? farmerProfilePath(offer.farmer_public_id) : "";
            const purchasable = offer.available === true;
            return <li key={offer.product_id} className={`offer-card${offer.is_cheapest && purchasable ? " is-cheapest" : ""}${purchasable ? "" : " offer-row-unavailable"}`}>
              <div className="offer-card-head">
                <p className="offer-card-farmer">{profileHref ? <Link className="farmer-name-link" to={profileHref}>{offer.farmer_name || "Farmer"}</Link> : (offer.farmer_name || "Farmer")}{offer.farmer_is_demo && <span className="demo-farm-badge">Demo</span>}</p>
                {offer.is_cheapest && purchasable && <span className="cheapest-pill">Cheapest</span>}
                {!purchasable && <span className="sold-out-pill">Sold out</span>}
              </div>
              <p className="offer-card-location">{offer.farmer_location || "Not listed"}</p>
              <p className="offer-card-price"><strong>{priceLabel(offer.price, offer.unit)}</strong>{offer.unit !== group.unit && offer.base_unit && <span className="muted"> · per {offer.base_unit}</span>}{purchasable && offer.low_stock === true && <span className="stock-pill stock-pill-low">Low stock</span>}</p>
              <dl className="offer-card-facts">
                <div><dt>Price per {group.unit}</dt><dd>{unitPriceLabel(offer)}</dd></div>
                <div><dt>Stock</dt><dd>{stockLabel(offer)}</dd></div>
                <div><dt>Delivery</dt><dd>{offer.delivery_available ? (offer.preparation_min_minutes != null ? `Ready in ${offer.preparation_min_minutes}–${offer.preparation_max_minutes} min` : "Delivery available") : (offer.pickup_available ? "Pickup only" : "Not listed")}</dd></div>
                <div><dt>Rating</dt><dd>{ratingLabel(offer)}</dd></div>
              </dl>
              <div className="offer-card-actions">
                {purchasable ? <Link to={`/products/${offer.product_id}`}>View product</Link> : <span className="muted">No public listing page</span>}
                {setCart && <button type="button" className="secondary-button" disabled={!purchasable || addingId === offer.product_id} onClick={(event) => addOffer(offer, event)}>{addingId === offer.product_id ? "Adding…" : (purchasable ? "Add to cart" : "Out of stock")}</button>}
              </div>
            </li>;
          })}
        </ul>
        {group.farmer_count === 1 && <p className="muted">Only one farmer currently offers this exact product and unit.</p>}
      </article>)}</div>
      <div className="farmer-pagination">
        <span>{totals}</span>
        <button className="secondary-button" disabled={page === 0 || loading} onClick={() => search({ pageIndex: page - 1 })}>Previous</button>
        <button className="secondary-button" disabled={(page + 1) * PAGE_SIZE >= total || loading} onClick={() => search({ pageIndex: page + 1 })}>Next</button>
      </div>
    </>}
  </section>;
}
