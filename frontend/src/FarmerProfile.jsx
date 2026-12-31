import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { getFarmerProducts, getFarmerProfile } from "./api";
import { addCartLine, captureAddSource, flyToCart, validateOfferForCart } from "./cartFeedback";
import { cartCount as countCartItems } from "./offlineModel.js";
import FarmerProductCard from "./components/FarmerProductCard";
import {
  LISTING_AVAILABILITY, LISTING_SORTS, emptyListingMessage, farmSizeLabel, farmingTypeLabel, listingCountLabel,
  listingQuery, locationLabel, profileViewState, productDetailHref,
  yearsExperienceLabel, isValidFarmerPublicId, isPurchasable,
} from "./farmerProfileModel";

const PAGE_SIZE = 12;

// Public farm profile and storefront. It reads only the public marketplace profile endpoint:
// no account email, contact phone/email, street address, internal user id or coordinate is
// ever rendered, and the farm name is never turned into an invented distance or locality.
// The page is reachable without a session; adding to the cart still needs a signed-in user.
export default function FarmerProfile({ cart = [], setCart, user = null }) {
  const { publicId } = useParams();
  const validId = isValidFarmerPublicId(publicId);
  const [profile, setProfile] = useState({ loading: validId, error: "", notFound: !validId, farmer: null });
  const [listings, setListings] = useState({ loading: validId, error: "", products: [], total: 0 });
  const [page, setPage] = useState(0);
  const [sort, setSort] = useState("name");
  const [availability, setAvailability] = useState("available");
  const [listingsReload, setListingsReload] = useState(0);
  const [notice, setNotice] = useState({ error: "", message: "" });
  const [pendingId, setPendingId] = useState(null);
  const profileVersion = useRef(0);
  const listingsVersion = useRef(0);

  const loadProfile = useCallback(() => {
    const version = ++profileVersion.current;
    if (!validId) {
      setProfile({ loading: false, error: "", notFound: true, farmer: null });
      return;
    }
    setProfile(current => ({ ...current, loading: true, error: "" }));
    getFarmerProfile(publicId).then(data => {
      if (version !== profileVersion.current) return;
      setProfile({ loading: false, error: "", notFound: false, farmer: data.farmer || null });
    }).catch(requestError => {
      if (version !== profileVersion.current) return;
      if (requestError.status === 404) setProfile({ loading: false, error: "", notFound: true, farmer: null });
      else setProfile({ loading: false, error: requestError.message || "Unable to load this farm", notFound: false, farmer: null });
    });
  }, [publicId, validId]);

  useEffect(() => {
    loadProfile();
    return () => { profileVersion.current += 1; };
  }, [loadProfile]);

  useEffect(() => {
    if (!validId) {
      setListings({ loading: false, error: "", products: [], total: 0 });
      return undefined;
    }
    const version = ++listingsVersion.current;
    setListings(current => ({ ...current, loading: true, error: "" }));
    getFarmerProducts(publicId, listingQuery({ page, pageSize: PAGE_SIZE, sort, availability })).then(data => {
      if (version !== listingsVersion.current) return;
      setListings({
        loading: false, error: "",
        products: Array.isArray(data.products) ? data.products : [],
        total: Number(data.total) || 0,
      });
    }).catch(requestError => {
      if (version !== listingsVersion.current) return;
      setListings({ loading: false, error: requestError.message || "Unable to load this farm's products", products: [], total: 0 });
    });
    return () => { listingsVersion.current += 1; };
  }, [publicId, validId, page, sort, availability, listingsReload]);

  // A profile failure retries only the profile. A listings failure retries only the
  // listings, so a transient product error does not reload the farm header.
  function retryProfile() {
    loadProfile();
  }

  function retryListings() {
    setListingsReload(current => current + 1);
  }

  function chooseSort(value) {
    setSort(value);
    setPage(0);
  }

  function chooseAvailability(value) {
    setAvailability(value);
    setPage(0);
  }

  // The cart never uses a client price or stock figure. The public product endpoint is asked
  // for the current server record first; the order API validates it again at checkout.
  async function addToCart(product, event) {
    if (!isPurchasable(product) || !setCart || !user) return;
    const source = captureAddSource(event?.currentTarget);
    setNotice({ error: "", message: "" });
    setPendingId(product.id);
    try {
      const validated = await validateOfferForCart(product, cart);
      setCart(items => addCartLine(items, validated));
      flyToCart(source, validated);
      setNotice({ error: "", message: `${validated.name} was added to your cart.` });
    } catch (requestError) {
      setNotice({ error: requestError.message || "This listing is no longer available.", message: "" });
    } finally {
      setPendingId(null);
    }
  }

  const state = profileViewState(profile);
  const farmer = profile.farmer;
  const totalPages = Math.max(1, Math.ceil(listings.total / PAGE_SIZE));
  const cartCount = countCartItems(cart);
  const canAddToCart = Boolean(user && setCart);

  if (state === "not-found") return <section className="store-page farmer-profile">
    <div className="empty-state" role="status">
      <h1>Farmer not found</h1>
      <p>This farm is not in the public directory. It may not be approved yet, may have turned public visibility off, or the address may be incorrect.</p>
      <div className="button-row">
        <Link className="button-link" to="/nearby">Find nearby farms</Link>
        <Link className="text-button" to="/store">Browse the marketplace</Link>
      </div>
    </div>
  </section>;

  if (state === "loading" && !farmer) return <section className="store-page farmer-profile" aria-busy="true">
    <div className="profile-skeleton" role="status" aria-label="Loading farm profile">
      <span /><span /><span /><span /><span />
    </div>
  </section>;

  if (state === "error") return <section className="store-page farmer-profile">
    <p className="state-error" role="alert">{profile.error} <button className="secondary-button" type="button" onClick={retryProfile}>Retry</button></p>
    <p><Link to="/nearby">Back to nearby farms</Link></p>
  </section>;

  return <section className="store-page farmer-profile">
    <p className="eyebrow">Public farm profile</p>
    <div className="profile-hero">
      <div>
        <h1>{farmer.farm_name}</h1>
        <p className="profile-location">{locationLabel(farmer)}</p>
        {farmer.description ? <p className="profile-description">{farmer.description}</p> : <p className="muted">This farm has not added a public description yet.</p>}
      </div>
      <div className="profile-counts">
        <span className="profile-count">{listingCountLabel(farmer)}</span>
        <span className="profile-count profile-count--muted">Administrative-area location only · no distance calculated</span>
      </div>
      <dl className="profile-facts">
        <div><dt>Farming type</dt><dd>{farmingTypeLabel(farmer)}</dd></div>
        <div><dt>Primary crops</dt><dd>{farmer.primary_crops || "Not published"}</dd></div>
        {farmer.additional_crop_info && <div><dt>Additional crop information</dt><dd>{farmer.additional_crop_info}</dd></div>}
        {farmSizeLabel(farmer) && <div><dt>Farm size</dt><dd>{farmSizeLabel(farmer)}</dd></div>}
        {yearsExperienceLabel(farmer) && <div><dt>Experience</dt><dd>{yearsExperienceLabel(farmer)}</dd></div>}
        {farmer.farming_practices && <div><dt>Farming practices</dt><dd>{farmer.farming_practices}</dd></div>}
      </dl>
    </div>

    <div className="storefront-heading">
      <div>
        <h2>Products from this farm</h2>
        <p className="muted">Prices, stock and availability come from the marketplace database. Only listings the server marks as purchasable can be added to a cart.</p>
      </div>
      <Link className="button-link" to="/cart">View cart ({cartCount})</Link>
    </div>

    <div className="storefront-toolbar">
      <label>Sort
        <select value={sort} onChange={event => chooseSort(event.target.value)}>
          {LISTING_SORTS.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>
      </label>
      <label>Availability
        <select value={availability} onChange={event => chooseAvailability(event.target.value)}>
          {LISTING_AVAILABILITY.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>
      </label>
    </div>

    {notice.message && <p className="farmer-notice" role="status">{notice.message}</p>}
    {notice.error && <p className="state-error" role="alert">{notice.error}</p>}

    {listings.loading && <div className="product-grid product-grid-skeleton" role="status" aria-label="Loading products">
      {Array.from({ length: 4 }, (_, index) => <div className="product-skeleton" key={index}><span className="product-skeleton-image" /><span className="product-skeleton-line" /><span className="product-skeleton-line product-skeleton-line-short" /><span className="product-skeleton-line product-skeleton-line-price" /></div>)}
    </div>}
    {!listings.loading && listings.error && <p className="state-error" role="alert">{listings.error} <button className="secondary-button" type="button" onClick={retryListings}>Retry</button></p>}
    {!listings.loading && !listings.error && listings.products.length === 0 && <div className="empty-state" role="status">
      <h3>No products to show</h3>
      <p>{emptyListingMessage(availability)}</p>
    </div>}
    {!listings.loading && !listings.error && listings.products.length > 0 && <>
      <div className="product-grid">{listings.products.map(product => <FarmerProductCard
        key={product.id}
        product={product}
        detailHref={productDetailHref(product)}
        onAdd={canAddToCart ? addToCart : null}
        signInHref={user ? null : "/login"}
        busy={Number(pendingId) === Number(product.id)}
      />)}</div>
      {totalPages > 1 && <div className="farmer-pagination">
        <span>Page {page + 1} of {totalPages} · {listings.total} approved {listings.total === 1 ? "listing" : "listings"}</span>
        <button className="secondary-button" type="button" disabled={page === 0} onClick={() => setPage(value => Math.max(0, value - 1))}>Previous</button>
        <button className="secondary-button" type="button" disabled={(page + 1) * PAGE_SIZE >= listings.total} onClick={() => setPage(value => value + 1)}>Next</button>
      </div>}
    </>}
    <p className="muted profile-privacy">Only the public fields of an approved farm application are shown. Contact details, street addresses, account email and farm coordinates are never published.</p>
  </section>;
}
