import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { getFeaturedProducts, getNearbyFarmers, getProductCategories } from "./api.js";
import { locationSummary, proximityExplanation, proximityLabel, validateDiscoveryInput } from "./marketplaceModel.js";
import { farmerProfilePath } from "./farmerProfileModel.js";
import { localProductImage } from "./productImages.js";
import { pluralize } from "./pluralize.js";
import "./LandingPage.css";

const INTRO_KEY = "farmer-store-landing-intro-shown";
let introPlayedInTab = false;
const PHOTOS = {
  farmer: "/images/indian-farmer-harvest.webp",
  tomatoes: "/images/tomato-pepper-basket.webp",
  greens: "/images/leafy-greens-basket.webp",
  citrus: "/images/citrus-basket.webp",
  apples: "/images/apple-harvest.webp",
  harvest: "/images/produce-harvest-basket.webp",
};

function useOpeningIntro() {
  const [show, setShow] = useState(() => {
    if (typeof window === "undefined") return false;
    try {
      return window.sessionStorage.getItem(INTRO_KEY) !== "1" && !introPlayedInTab;
    } catch { return !introPlayedInTab; }
  });
  useEffect(() => {
    introPlayedInTab = true;
    try { window.sessionStorage.setItem(INTRO_KEY, "1"); } catch { /* In-memory state still prevents replay in this tab. */ }
    if (!show) return undefined;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    // CSS handles the staged reveal; this timer guarantees cleanup if animation events are unavailable.
    const duration = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? 100 : 4500;
    const timer = window.setTimeout(() => setShow(false), duration);
    return () => {
      window.clearTimeout(timer);
      document.body.style.overflow = previousOverflow;
    };
  }, [show]);
  return { show, finish: () => setShow(false) };
}

function Brand({ compact = false }) {
  return <Link className={`landing-brand${compact ? " landing-brand--compact" : ""}`} to="/" aria-label="Farmer Store home">
    <span className="landing-brand-image"><img src="/images/farmer-store-logo.webp" alt="" /></span>
    <span className="landing-brand-name">Farmer Store</span>
  </Link>;
}

function LandingNav() {
  const [open, setOpen] = useState(false);
  const [scrolled, setScrolled] = useState(false);
  const toggleRef = useRef(null);
  const panelRef = useRef(null);
  useEffect(() => {
    const update = () => setScrolled(window.scrollY > 36);
    update();
    window.addEventListener("scroll", update, { passive: true });
    return () => window.removeEventListener("scroll", update);
  }, []);
  useEffect(() => {
    if (!open) return undefined;
    panelRef.current?.querySelector("a")?.focus();
    const onKeyDown = event => {
      if (event.key === "Escape") { setOpen(false); toggleRef.current?.focus(); }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open]);
  const close = () => setOpen(false);
  return <header className={`landing-nav-wrap${scrolled ? " is-scrolled" : ""}`}>
    <div className="landing-nav">
      <Brand compact />
      <button ref={toggleRef} className="landing-menu-toggle" type="button" aria-expanded={open} aria-controls="landing-navigation" aria-label={open ? "Close navigation" : "Open navigation"} onClick={() => setOpen(value => !value)}><span aria-hidden="true">{open ? "×" : "☰"}</span><span>{open ? "Close" : "Menu"}</span></button>
      <nav ref={panelRef} id="landing-navigation" className={`landing-nav-links${open ? " is-open" : ""}`} aria-label="Main navigation">
        <Link to="/" onClick={close}>Home</Link><Link to="/store" onClick={close}>Explore Store</Link><Link to="/nearby" onClick={close}>Nearby Farmers</Link><a href="#how-it-works" onClick={close}>How It Works</a>
        <span className="landing-nav-actions"><Link to="/login" onClick={close}>Login</Link><Link className="landing-nav-signup" to="/signup" onClick={close}>Sign Up</Link></span>
      </nav>
    </div>
  </header>;
}

function useRevealOnScroll() {
  useEffect(() => {
    const reducedMotion = Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
    const hasIntersectionObserver = "IntersectionObserver" in window;
    let observer = null;
    if (hasIntersectionObserver && !reducedMotion) {
      observer = new IntersectionObserver(entries => entries.forEach(entry => {
        if (entry.isIntersecting || entry.boundingClientRect.top < 0) { entry.target.classList.add("is-visible"); observer?.unobserve(entry.target); }
      }), { threshold: 0.12, rootMargin: "0px 0px -30px 0px" });
    }
    const revealElement = element => {
      if (reducedMotion || !hasIntersectionObserver) { element.classList.add("is-visible"); return; }
      observer?.observe(element);
    };
    const scan = () => {
      document.querySelectorAll(".landing-reveal:not(.is-visible)").forEach(revealElement);
    };
    scan();
    // Reveal elements are sometimes rendered after this effect runs (for example category tiles after the categories API resolves), so keep scanning for newly added nodes.
    const MutationObserverImpl = (typeof window !== "undefined" && window.MutationObserver) || (typeof globalThis !== "undefined" && globalThis.MutationObserver);
    const mutationObserver = MutationObserverImpl ? new MutationObserverImpl(scan) : null;
    if (mutationObserver) mutationObserver.observe(document.body, { childList: true, subtree: true });
    return () => { observer?.disconnect(); mutationObserver?.disconnect(); };
  }, []);
}

function bestLocalPhoto(product) {
  const name = `${product?.name || ""} ${product?.category || ""}`.toLowerCase();
  if (/citrus|orange|lemon|lime/.test(name)) return PHOTOS.citrus;
  if (/apple/.test(name)) return PHOTOS.apples;
  if (/leaf|green|spinach|lettuce|cabbage/.test(name)) return PHOTOS.greens;
  if (/tomato|pepper|chilli|chili/.test(name)) return PHOTOS.tomatoes;
  return PHOTOS.harvest;
}

function productImage(product) {
  const source = localProductImage(product);
  return /\.svg(?:$|\?)/i.test(source) ? bestLocalPhoto(product) : source;
}

function Photo({ src, alt, className = "", eager = false }) {
  const [failed, setFailed] = useState(false);
  return <img className={className} src={failed ? PHOTOS.harvest : src} alt={alt} loading={eager ? "eager" : "lazy"} fetchPriority={eager ? "high" : "auto"} decoding="async" onError={() => { if (!failed) setFailed(true); }} />;
}

function FeaturedProduct({ product, onAdd, index = 0 }) {
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState("");
  const quantity = Number(product.quantity);
  const available = Number.isFinite(quantity) && quantity > 0;
  async function add(event) {
    if (!onAdd || !available) return;
    setAdding(true); setError("");
    try { await onAdd(product, { source: event.currentTarget }); }
    catch (requestError) { setError(requestError.message || "Unable to add this offer"); }
    finally { setAdding(false); }
  }
  const image = productImage(product);
  return index === 0 ? <article className="landing-feature-lead landing-reveal">
    <Link className="landing-feature-photo" to={`/products/${product.id}`} aria-label={`View ${product.name}`}><Photo src={image} alt={product.name} /></Link>
    <div className="landing-feature-copy"><span className="landing-kicker">Featured listing · {product.category || "Farm produce"}</span><h3><Link to={`/products/${product.id}`}>{product.name}</Link></h3>
      <div className="landing-feature-facts"><strong>₹{Number(product.price).toFixed(2)} <small>/ {product.unit || "kg"}</small></strong><span>{available ? `${quantity} ${product.unit || "kg"} available` : "Currently unavailable"}</span></div>
      {product.farmer_name && <p className="landing-grown-by">Listed by {product.farmer_name}{product.farmer_location ? ` · ${product.farmer_location}` : ""}</p>}
      <Link className="landing-link-arrow" to={`/products/${product.id}`}>Discover this listing <span aria-hidden="true">↗</span></Link>
      {onAdd && <button className="landing-add-button" type="button" disabled={!available || adding} onClick={add}>{adding ? "Adding…" : available ? "Add to cart" : "Unavailable"}<span aria-hidden="true">＋</span></button>}
      {error && <p role="alert" className="landing-error-light">{error}</p>}
    </div>
  </article> : <article className="landing-feature-row landing-reveal">
    <Link className="landing-feature-row-photo" to={`/products/${product.id}`} aria-label={`View ${product.name}`}><Photo src={image} alt={product.name} /></Link>
    <div className="landing-feature-row-copy"><span className="landing-kicker">{product.category || "Farm produce"}</span><h3><Link to={`/products/${product.id}`}>{product.name}</Link></h3><p>{product.farmer_name ? `Listed by ${product.farmer_name} · ` : ""}₹{Number(product.price).toFixed(2)} / {product.unit || "kg"}</p></div>
    <button className="landing-round-add" type="button" disabled={!available || adding || !onAdd} aria-label={available ? `Add ${product.name} to cart` : `${product.name} unavailable`} onClick={add}>{adding ? "…" : "+"}</button>
    {error && <p role="alert" className="landing-error-light">{error}</p>}
  </article>;
}

function CategoryTile({ category, index }) {
  const name = String(category.name || "").toLowerCase();
  const photo = /fruit|citrus/.test(name) ? (index % 2 ? PHOTOS.apples : PHOTOS.citrus) : /green|leaf|salad/.test(name) ? PHOTOS.greens : /tomato|pepper/.test(name) ? PHOTOS.tomatoes : PHOTOS.harvest;
  return <Link className={`landing-category-tile landing-category-tile--${index + 1} landing-reveal`} to="/store">
    <Photo src={photo} alt="" /><span className="landing-category-shade" /><span className="landing-category-copy"><strong>{category.name}</strong><small>{pluralize(Number(category.product_count) || 0, "listing")} <b aria-hidden="true">↗</b></small></span>
  </Link>;
}

function FarmerResult({ farmer, index }) {
  const profileHref = farmerProfilePath(farmer.public_id);
  return <article className="landing-farmer-result landing-reveal" style={{ "--result-index": index }}>
    <span className="landing-farmer-index">0{index + 1}</span>
    <div className="landing-farmer-result-copy"><h3>{profileHref ? <Link to={profileHref}>{farmer.farm_name}</Link> : farmer.farm_name}</h3><p>{locationSummary(farmer)}{farmer.pincode ? ` · ${farmer.pincode}` : ""}</p><small>{proximityLabel(farmer)} · {proximityExplanation(farmer)}</small></div>
    {profileHref && <Link className="landing-farmer-arrow" to={profileHref} aria-label={`View ${farmer.farm_name} profile`}>↗</Link>}
  </article>;
}

export default function LandingPage({ onAdd }) {
  useRevealOnScroll();
  const { show: intro, finish: finishIntro } = useOpeningIntro();
  const [products, setProducts] = useState([]);
  const [categories, setCategories] = useState([]);
  const [featuredState, setFeaturedState] = useState("loading");
  const [categoryState, setCategoryState] = useState("loading");
  const [place, setPlace] = useState("");
  const [farmers, setFarmers] = useState([]);
  const [farmerState, setFarmerState] = useState("idle");
  const [farmerError, setFarmerError] = useState("");
  const [selectedSeason, setSelectedSeason] = useState("harvest");
  const heroRef = useRef(null);

  useEffect(() => {
    let active = true;
    getFeaturedProducts().then(data => {
      if (!active) return;
      const results = Array.isArray(data.products) ? data.products.slice(0, 4) : [];
      setProducts(results);
      setFeaturedState(results.length ? "ready" : "empty");
    }).catch(() => { if (active) setFeaturedState("error"); });
    getProductCategories().then(data => {
      if (!active) return;
      const results = Array.isArray(data.categories) ? data.categories.filter(category => Number(category.product_count) > 0).slice(0, 6) : [];
      setCategories(results);
      setCategoryState(results.length ? "ready" : "empty");
    }).catch(() => { if (active) setCategoryState("error"); });
    return () => { active = false; };
  }, []);

  function moveHero(event) {
    if (!window.matchMedia?.("(hover: hover) and (pointer: fine)").matches || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    const rect = heroRef.current?.getBoundingClientRect();
    if (!rect) return;
    const x = ((event.clientX - rect.left) / rect.width - 0.5) * 22;
    const y = ((event.clientY - rect.top) / rect.height - 0.5) * 16;
    heroRef.current.style.setProperty("--pointer-x", `${x.toFixed(1)}px`);
    heroRef.current.style.setProperty("--pointer-y", `${y.toFixed(1)}px`);
  }
  function resetHeroPointer() {
    heroRef.current?.style.setProperty("--pointer-x", "0px");
    heroRef.current?.style.setProperty("--pointer-y", "0px");
  }

  async function searchFarmers(event) {
    event.preventDefault();
    const validation = validateDiscoveryInput({ location: place });
    if (validation) { setFarmerError(validation); setFarmerState("error"); return; }
    setFarmerError(""); setFarmerState("loading");
    try {
      const data = await getNearbyFarmers({ location: place.trim(), sort: "proximity", limit: 4, offset: 0 });
      setFarmers(Array.isArray(data.farmers) ? data.farmers : []); setFarmerState("ready");
    } catch (error) { setFarmerError(error.message || "Unable to load nearby farmers"); setFarmerState("error"); }
  }

  const heroPhoto = selectedSeason === "greens" ? PHOTOS.greens : selectedSeason === "fruit" ? PHOTOS.citrus : PHOTOS.tomatoes;

  return <div className="landing-page">
    {intro && <div className="landing-intro" role="status" aria-live="polite" aria-label="Farmer Store introduction" onAnimationEnd={event => { if (event.target === event.currentTarget && event.animationName === "landing-intro-exit") finishIntro(); }}><div className="landing-intro-lockup" aria-hidden="true">
      <span className="landing-intro-mark"><span className="landing-intro-mark-art"><img src="/images/farmer-store-logo.webp" alt="" /></span></span>
      <span className="landing-intro-brand"><span className="landing-intro-name">{Array.from("Farmer Store").map((letter, index) => <span className="landing-intro-letter" style={{ "--letter-index": index }} key={`${letter}-${index}`}>{letter === " " ? "\u00a0" : letter}</span>)}</span><span className="landing-intro-tagline">From Our Farms, Fresh to You.</span></span>
    </div></div>}
    <div className="landing-content" inert={intro} aria-hidden={intro || undefined}>
    <LandingNav />
    <main>
      <section className="landing-hero" ref={heroRef} onPointerMove={moveHero} onPointerLeave={resetHeroPointer}>
        <Photo className="landing-hero-photograph" src={PHOTOS.farmer} alt="A farmer harvesting beetroot in a sunlit field in Nagpur, India; representative stock photography." eager />
        <span className="landing-hero-shade" aria-hidden="true" />
        <div className="landing-hero-copy">
          <span className="landing-eyebrow"><i /> Farm to home, made closer</span>
          <h1>Fresh From Farms,<br />Straight to Your Home.</h1>
          <p>Buy directly from farmers. Fresh farm products, transparent farmer and product information, and convenient shopping.</p>
          <div className="landing-hero-actions"><Link className="landing-button landing-button--primary" to="/store">Explore Fresh Produce <span aria-hidden="true">↗</span></Link><Link className="landing-button landing-button--glass" to="/nearby">Meet Our Farmers</Link></div>
          <small className="landing-photo-note">Farm photography is representative; farmer listings come from the public directory.</small>
        </div>
        <div className="landing-hero-collage" aria-label="Photographs of fresh farm produce">
          <Photo className="landing-hero-produce-main" src={heroPhoto} alt="Fresh tomatoes and peppers in a woven basket" eager />
          <Photo className="landing-hero-produce-detail" src={PHOTOS.greens} alt="Fresh leafy greens in a basket" eager />
          <div className="landing-photo-label"><span className="landing-photo-label-dot" /><span>Harvest<br /><b>in season</b></span></div>
          <span className="landing-photo-ring" aria-hidden="true" />
        </div>
        <div className="landing-hero-switch" role="group" aria-label="Change the hero produce photograph">
          <span>Explore produce</span><button type="button" aria-pressed={selectedSeason === "harvest"} onClick={() => setSelectedSeason("harvest")}>Harvest</button><button type="button" aria-pressed={selectedSeason === "greens"} onClick={() => setSelectedSeason("greens")}>Greens</button><button type="button" aria-pressed={selectedSeason === "fruit"} onClick={() => setSelectedSeason("fruit")}>Fruit</button>
        </div>
        <a className="landing-scroll-cue" href="#fresh-from-farms"><span aria-hidden="true">↓</span> Scroll to explore</a>
      </section>

      <section className="landing-section landing-fresh" id="fresh-from-farms">
        <div className="landing-section-intro landing-reveal"><div><span className="landing-kicker">Fresh from our farms</span><h2>Good things are<br /><em>growing nearby.</em></h2></div><div className="landing-section-aside"><p>Explore current featured listings from farmers on the marketplace. Product details and prices come directly from the store.</p><Link className="landing-link-arrow" to="/store">Browse all listings <span aria-hidden="true">↗</span></Link></div></div>
        {products.length ? <div className="landing-featured-layout"><FeaturedProduct product={products[0]} onAdd={onAdd} index={0} /><div className="landing-feature-list">{products.slice(1).map((product, index) => <FeaturedProduct key={product.id} product={product} onAdd={onAdd} index={index + 1} />)}</div></div> : <div className="landing-empty-products landing-reveal" role={featuredState === "loading" ? "status" : undefined}><Photo src={PHOTOS.harvest} alt="A basket of fresh vegetables and fruit" /><div><span className="landing-kicker">{featuredState === "loading" ? "Loading marketplace" : featuredState === "error" ? "Marketplace unavailable" : "Explore the marketplace"}</span><h3>{featuredState === "loading" ? "Finding current listings." : featuredState === "error" ? "Current listings could not be loaded." : "No featured listings are available right now."}</h3><p>{featuredState === "error" ? "Visit the store to check marketplace availability." : "Browse produce and farmer listings as they are published."}</p><Link className="landing-link-arrow" to="/store">Explore the store <span aria-hidden="true">↗</span></Link></div></div>}
      </section>

      <section className="landing-category-section">
        <div className="landing-section-intro landing-reveal"><div><span className="landing-kicker">A market of good things</span><h2>Follow your<br /><em>appetite.</em></h2></div><div className="landing-section-aside"><p>Browse the product categories currently available in Farmer Store.</p><Link className="landing-link-arrow" to="/store">See the full marketplace <span aria-hidden="true">↗</span></Link></div></div>
        {categories.length ? <div className="landing-category-gallery">{categories.map((category, index) => <CategoryTile key={category.id ?? category.name} category={category} index={index} />)}</div> : <div className="landing-category-empty" role={categoryState === "loading" ? "status" : undefined}><Photo src={PHOTOS.citrus} alt="Citrus fruits in a basket" /><div><p>{categoryState === "loading" ? "Loading current categories…" : categoryState === "error" ? "Categories are temporarily unavailable." : "Categories will appear when products are listed."}</p><Link className="landing-link-arrow" to="/store">Browse the store <span aria-hidden="true">↗</span></Link></div></div>}
      </section>

      <section className="landing-farmers-section" id="nearby-farmers">
        <div className="landing-farmers-photo-wrap"><Photo className="landing-farmers-photo" src={PHOTOS.farmer} alt="Indian farmer harvesting beetroot in a field" /></div>
        <div className="landing-farmers-content"><span className="landing-kicker">Meet our farmers</span><h2>Find a farm<br /><em>close to home.</em></h2><p>Search approved farmer profiles by city or PIN code. Results use published administrative areas; no exact distance or private farm address is shown.</p>
          <form className="landing-farmer-search" onSubmit={searchFarmers}><label htmlFor="landing-place">City or six-digit PIN code</label><div><input id="landing-place" value={place} maxLength={100} onChange={event => setPlace(event.target.value)} onInput={event => setPlace(event.currentTarget.value)} placeholder="For example, Mysuru or 570001" /><button className="landing-search-button" type="submit" disabled={farmerState === "loading"}>{farmerState === "loading" ? "Searching…" : "Find farms"}<span aria-hidden="true">↗</span></button></div></form>
          {farmerState === "error" && <p className="landing-error" role="alert">{farmerError}</p>}
          {farmerState === "ready" && <p className="landing-search-status" role="status">{farmers.length ? `${farmers.length} matching ${farmers.length === 1 ? "farmer" : "farmers"} shown` : "No approved farmers match this location yet. Try another city or PIN code."}</p>}
          <div className="landing-farmer-results">{farmerState === "ready" && farmers.map((farmer, index) => <FarmerResult key={farmer.public_id || `${farmer.farm_name}-${index}`} farmer={farmer} index={index} />)}{farmerState === "idle" && <p className="landing-farmer-prompt">Search to see approved farmers who chose to appear in the public directory.</p>}</div>
          <Link className="landing-link-arrow" to="/nearby">Visit Nearby Farmers <span aria-hidden="true">↗</span></Link>
        </div>
      </section>

      <section className="landing-how-section" id="how-it-works"><div className="landing-how-heading landing-reveal"><span className="landing-kicker">Simple by design</span><h2>From discovery<br />to <em>your table.</em></h2><p>Use Farmer Store to explore listings, compare offers and choose from the fulfillment options available for your order.</p></div>
        <div className="landing-how-steps">
          <article className="landing-how-step landing-reveal"><div className="landing-how-image"><Photo src={PHOTOS.greens} alt="Fresh leafy greens in a basket" /><span>01</span></div><h3>Explore what's listed</h3><p>Browse products and details shared by farmers on the marketplace.</p></article>
          <article className="landing-how-step landing-reveal"><div className="landing-how-image"><Photo src={PHOTOS.harvest} alt="A basket with freshly harvested produce" /><span>02</span></div><h3>Choose what suits you</h3><p>Compare available offers, review quantities and add products to your cart.</p></article>
          <article className="landing-how-step landing-reveal"><div className="landing-how-image"><Photo src={PHOTOS.tomatoes} alt="Farm produce being gathered into a basket" /><span>03</span></div><h3>Select fulfillment</h3><p>Review the delivery or pickup options shown for your destination at checkout.</p></article>
        </div>
      </section>

      <section className="landing-why-section"><div className="landing-why-copy landing-reveal"><span className="landing-kicker">Why Farmer Store?</span><h2>A closer look<br />at what you <em>eat.</em></h2><p>Farmer Store brings marketplace listings and public farmer profiles into one place, so you can explore products, compare offers and review fulfillment details before ordering.</p><ul><li>Product and offer details from current listings</li><li>Public farmer profiles and location matching</li><li>Order tracking and fulfillment information</li></ul><Link className="landing-link-arrow" to="/store">Discover the marketplace <span aria-hidden="true">↗</span></Link></div><div className="landing-why-photo-wrap landing-reveal"><Photo className="landing-why-photo" src={PHOTOS.apples} alt="A harvest basket of fresh apples outdoors" /><span className="landing-why-photo-note">Fresh produce, thoughtfully found.</span></div></section>

      <section className="landing-fulfillment-section"><div className="landing-fulfillment-heading landing-reveal"><span className="landing-kicker">Your order, your way</span><h2>Delivery or pickup.<br /><em>Check what’s available.</em></h2><p>Available fulfillment methods depend on the farmer and your order destination. Review the options and details shown at checkout before placing an order.</p></div><div className="landing-fulfillment-image landing-reveal"><Photo src={PHOTOS.harvest} alt="Fresh produce collected in a harvest basket" /><div className="landing-fulfillment-tags"><span>Delivery availability varies</span><span>Pickup details when offered</span></div></div></section>

      <section className="landing-final-cta"><Photo className="landing-final-photo" src={PHOTOS.tomatoes} alt="Fresh tomatoes and peppers in a harvest basket" /><span className="landing-final-shade" /><div className="landing-final-copy landing-reveal"><span className="landing-kicker">From our farms, fresh to you</span><h2>Find something<br /><em>good today.</em></h2><p>Explore current products and farmer listings in the marketplace.</p><Link className="landing-button landing-button--primary" to="/store">Explore Fresh Produce <span aria-hidden="true">↗</span></Link></div></section>
    </main>
    <footer className="landing-footer"><div className="landing-footer-brand"><img src="/images/farmer-store-logo.webp" alt="Farmer Store — From Our Farms, Fresh to You." /><p>From Our Farms, Fresh to You.</p></div><div className="landing-footer-links"><div><span>Explore</span><Link to="/store">Explore Store</Link><Link to="/nearby">Nearby Farmers</Link><a href="#how-it-works">How It Works</a></div><div><span>Your account</span><Link to="/login">Login</Link><Link to="/signup">Sign Up</Link><Link to="/farmer-application">Become a Farmer</Link></div><div className="landing-footer-contact"><span>Contact</span><Link to="/orders">Order help</Link><Link to="/profile">Account help</Link><p>For help with an order or account, sign in and open the order or account page.</p></div></div><small className="landing-footer-note">Farm and produce photographs are representative stock images; public farmer information comes from the directory.</small></footer>
    </div>
  </div>;
}
