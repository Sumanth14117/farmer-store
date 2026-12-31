import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import { Link, NavLink, useLocation, useNavigate } from "react-router-dom";
import { useAuth } from "./useAuth";
import ThemeSelector from "./ThemeSelector";
import AppearanceOptions from "./AppearanceOptions";
import UiIcon from "./components/UiIcon.jsx";
import { cartCount as countCartItems, cartPrice, cartQuantity, cartTotals } from "./offlineModel.js";
import { adminNavigationLinks, isAdminNavigationVisible } from "./adminNavigation.js";
import { forgetReturnTo } from "./returnTo";
import {
  initialNavigationMenu,
  navigationMenuAfterKey,
  navigationMenuReducer,
} from "./navigationMenu.js";

function navigationLinkClass({ isActive }) {
  return isActive ? "nav-link is-active" : "nav-link";
}

export default function Navbar({ cart }) {
  const navigate = useNavigate();
  const location = useLocation();
  const [scrolled, setScrolled] = useState(() => (typeof window !== "undefined" ? window.scrollY > 8 : false));
  const [accountOpen, setAccountOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [cartPreviewOpen, setCartPreviewOpen] = useState(false);
  const toggleRef = useRef(null);
  const panelRef = useRef(null);
  const accountRef = useRef(null);
  const accountToggleRef = useRef(null);
  const moreRef = useRef(null);
  const moreToggleRef = useRef(null);
  const cartPreviewRef = useRef(null);
  const cartPreviewToggleRef = useRef(null);
  const {
    user,
    logout,
    unverified
  } = useAuth();
  const cartCount = countCartItems(cart);
  const { subtotal: cartSubtotal } = cartTotals(cart);
  const [menuState, menuDispatch] = useReducer(navigationMenuReducer, initialNavigationMenu);
  const closeMenu = useCallback((restoreFocus = false) => {
    menuDispatch({ type: "close" });
    if (restoreFocus) toggleRef.current?.focus();
  }, []);

  useEffect(() => {
    menuDispatch({ type: "close" });
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setAccountOpen(false);
    setMoreOpen(false);
    setCartPreviewOpen(false);
  }, [location.pathname]);

  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 8);
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  useEffect(() => {
    if (!menuState.open) return;
    panelRef.current?.querySelector(".nav-links a")?.focus();
  }, [menuState.open]);

  useEffect(() => {
    if (!menuState.open) return undefined;
    const onKeyDown = (event) => {
      if (navigationMenuAfterKey(menuState, event.key) !== menuState) closeMenu(true);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [menuState, closeMenu]);

  useEffect(() => {
    if (!accountOpen) return undefined;
    const onClick = (event) => {
      // The backdrop button closes the popover and restores focus itself.
      if (event.target?.closest?.(".nav-account-backdrop")) return;
      if (accountRef.current && !accountRef.current.contains(event.target)) setAccountOpen(false);
    };
    document.addEventListener("mousedown", onClick);
    return () => document.removeEventListener("mousedown", onClick);
  }, [accountOpen]);

  useEffect(() => {
    if (!accountOpen) return undefined;
    const onKey = (event) => {
      if (event.key !== "Escape") return;
      event.stopImmediatePropagation();
      accountToggleRef.current?.focus();
      setAccountOpen(false);
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [accountOpen]);

  useEffect(() => {
    if (!moreOpen) return undefined;
    const onClick = (event) => {
      if (moreRef.current && !moreRef.current.contains(event.target)) setMoreOpen(false);
    };
    document.addEventListener("mousedown", onClick);
    return () => document.removeEventListener("mousedown", onClick);
  }, [moreOpen]);

  useEffect(() => {
    if (!moreOpen) return undefined;
    const onKey = (event) => {
      if (event.key !== "Escape") return;
      moreToggleRef.current?.focus();
      setMoreOpen(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [moreOpen]);

  useEffect(() => {
    if (!cartPreviewOpen) return undefined;
    const onClick = (event) => {
      if (cartPreviewRef.current && !cartPreviewRef.current.contains(event.target)) setCartPreviewOpen(false);
    };
    const onKey = (event) => {
      if (event.key !== "Escape") return;
      cartPreviewToggleRef.current?.focus();
      setCartPreviewOpen(false);
    };
    document.addEventListener("mousedown", onClick);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onClick);
      document.removeEventListener("keydown", onKey);
    };
  }, [cartPreviewOpen]);

  function closeAccountMenu(restoreFocus = false) {
    if (restoreFocus) accountToggleRef.current?.focus();
    setAccountOpen(false);
  }

  function handleLogout() {
    menuDispatch({ type: "close" });
    setAccountOpen(false);
    setMoreOpen(false);
    setCartPreviewOpen(false);
    forgetReturnTo();
    logout();
    navigate("/login", { replace: true });
  }

  const closeOnNavigate = () => {
    setMoreOpen(false);
    setAccountOpen(false);
    setCartPreviewOpen(false);
    closeMenu(false);
  };

  function openSearch() {
    menuDispatch({ type: "close" });
    setMoreOpen(false);
    if (location.pathname === "/marketplace") {
      window.setTimeout(() => document.getElementById("market-search")?.focus(), 30);
    } else {
      navigate("/marketplace", { state: { focusSearch: true } });
    }
  }

  const showAdminNavigation = isAdminNavigationVisible(user, unverified);
  const showAccountGroup = Boolean(user);
  const hasMoreLinks = showAccountGroup || showAdminNavigation;
  const moreDestinations = [];
  if (user?.role === "customer") moreDestinations.push("/orders");
  if (user) moreDestinations.push("/notifications", "/profile");
  if (user?.role === "customer") moreDestinations.push("/account/addresses");
  if (user?.role === "customer") moreDestinations.push("/wishlist", "/recently-viewed", "/farmer-application");
  if (!unverified && user?.role === "farmer") moreDestinations.push("/farmer-application", "/farmer/products", "/farmer/orders", "/farmer/analytics");
  if (showAdminNavigation) moreDestinations.push(...adminNavigationLinks.map(link => link.to));
  const moreActive = moreDestinations.some(destination => location.pathname === destination || location.pathname.startsWith(`${destination}/`));

  return (
    <>
      {menuState.open && <button type="button" className="nav-backdrop" aria-label="Close navigation" onClick={() => closeMenu(true)} />}
      {accountOpen && <button type="button" className="nav-account-backdrop" aria-label="Close account menu" onClick={() => closeAccountMenu(true)} />}
      <header className={`navbar${scrolled ? " is-scrolled" : ""}${menuState.open ? " is-open" : ""}`}>
        <Link className="brand" to="/" aria-label="Farmer Store home">
          <span className="brand-mark"><img src="/images/farmer-store-logo.webp" alt="" /></span>
          <span className="brand-name">Farmer Store</span>
        </Link>
        <Link className="nav-mobile-cart" to="/cart" aria-label={`Cart, ${cartCount} ${cartCount === 1 ? "item" : "items"}`} onClick={closeOnNavigate}>
          <UiIcon name="cart" />
          <span className="cart-count" aria-hidden="true">{cartCount}</span>
        </Link>
        <button
          ref={toggleRef}
          type="button"
          className="nav-toggle"
          aria-expanded={menuState.open}
          aria-controls="main-navigation"
          aria-label={menuState.open ? "Close navigation" : "Open navigation"}
          onClick={() => (menuState.open ? closeMenu(true) : menuDispatch({ type: "open" }))}>
          <UiIcon name={menuState.open ? "close" : "menu"} />
          <span>{menuState.open ? "Close" : "Menu"}</span>
        </button>
        <div ref={panelRef} id="main-navigation" className={`nav-collapse${menuState.open ? " is-open" : ""}`}>
          <nav className="nav-links" aria-label="Main navigation">
            <div className="nav-group nav-group--primary">
              <span className="nav-group-label">Browse</span>
              <NavLink to="/marketplace" onClick={closeOnNavigate} className={navigationLinkClass}>Store</NavLink>
              <NavLink to="/catalogue" onClick={closeOnNavigate} className={navigationLinkClass}>Crop Guides</NavLink>
              <NavLink to="/nearby" onClick={closeOnNavigate} className={navigationLinkClass}>Nearby farmers</NavLink>
              <NavLink to="/compare" onClick={closeOnNavigate} className={navigationLinkClass}>Compare prices</NavLink>
              <NavLink to="/cart" onClick={closeOnNavigate} className={navigationLinkClass} data-cart-target>
                <UiIcon name="cart" /><span>Cart</span> <span className="cart-count" aria-live="polite">{cartCount}</span>
              </NavLink>
            </div>
            {hasMoreLinks && <div ref={moreRef} className={`nav-more${moreOpen ? " is-open" : ""}`}>
              <button
                ref={moreToggleRef}
                type="button"
                className={`nav-more-toggle${moreActive ? " is-active" : ""}`}
                aria-expanded={moreOpen}
                aria-controls="nav-more-panel"
                onClick={() => {
                  setAccountOpen(false);
                  setMoreOpen(value => !value);
                }}>
                <UiIcon name={moreOpen ? "close" : "menu"} />
                <span>More</span>
              </button>
              <div id="nav-more-panel" className="nav-more-panel">
                {showAccountGroup && <div className="nav-group nav-group--account-area">
                  <span className="nav-group-label">My account</span>
                  {user?.role === "customer" && <NavLink to="/orders" onClick={closeOnNavigate} className={navigationLinkClass}>My orders</NavLink>}
                  {user && <NavLink to="/notifications" onClick={closeOnNavigate} className={navigationLinkClass}>Notifications</NavLink>}
                  <NavLink to="/profile" onClick={closeOnNavigate} className={navigationLinkClass}>Profile</NavLink>
                  {user?.role === "customer" && <NavLink to="/account/addresses" onClick={closeOnNavigate} className={navigationLinkClass}>Addresses</NavLink>}
                  {user?.role === "customer" && <>
                    <NavLink to="/wishlist" onClick={closeOnNavigate} className={navigationLinkClass}>Wishlist</NavLink>
                    <NavLink to="/recently-viewed" onClick={closeOnNavigate} className={navigationLinkClass}>Recently viewed</NavLink>
                  </>}
                  {user?.role === "customer" && <NavLink to="/farmer-application" onClick={closeOnNavigate} className={navigationLinkClass}>Become a Farmer</NavLink>}
                </div>}
                {!unverified && user?.role === "farmer" && <div className="nav-group nav-group--farmer">
                  <span className="nav-group-label">Farmer tools</span>
                  <NavLink to="/farmer-application" onClick={closeOnNavigate} className={navigationLinkClass}>Farmer status</NavLink>
                  <NavLink to="/farmer/products" onClick={closeOnNavigate} className={navigationLinkClass}>My products</NavLink>
                  <NavLink to="/farmer/orders" onClick={closeOnNavigate} className={navigationLinkClass}>Orders</NavLink>
                  <NavLink to="/farmer/analytics" onClick={closeOnNavigate} className={navigationLinkClass}>Analytics</NavLink>
                </div>}
                {showAdminNavigation && <div className="nav-group nav-group--admin">
                  <span className="nav-group-label">Administration</span>
                  {adminNavigationLinks.map(link => <NavLink key={link.to} to={link.to} onClick={closeOnNavigate} className={navigationLinkClass}>{link.label}</NavLink>)}
                </div>}
              </div>
            </div>}
          </nav>
          <div className="nav-actions">
            <button type="button" className="nav-icon-button" aria-label="Search products" title="Search products" onClick={openSearch}>
              <UiIcon name="search" />
            </button>
            <div className="nav-cart-preview" ref={cartPreviewRef}>
              <button
                ref={cartPreviewToggleRef}
                type="button"
                className="nav-icon-button nav-cart-preview-toggle"
                aria-expanded={cartPreviewOpen}
                aria-controls="nav-cart-popover"
                aria-label={`Preview cart, ${cartCount} ${cartCount === 1 ? "item" : "items"}`}
                title="Quick cart preview"
                onClick={() => {
                  setAccountOpen(false);
                  setMoreOpen(false);
                  setCartPreviewOpen(value => !value);
                }}>
                <UiIcon name="cart" />
                {cartCount > 0 && <span className="nav-cart-dot" aria-hidden="true">{cartCount > 99 ? "99+" : cartCount}</span>}
              </button>
              {cartPreviewOpen && (
                <div id="nav-cart-popover" className="nav-cart-popover" role="region" aria-label="Cart preview">
                  <div className="nav-cart-popover-head">
                    <strong>Your cart</strong>
                    <span>{cartCount} {cartCount === 1 ? "item" : "items"}</span>
                  </div>
                  {cart.length === 0 ? (
                    <p className="nav-cart-popover-empty">Your cart is empty. Add fresh produce from the marketplace.</p>
                  ) : (
                    <>
                      <ul className="nav-cart-popover-list">
                        {cart.slice(0, 5).map((item, idx) => (
                          <li key={`${item.productId ?? item.id ?? item.name}-${idx}`}>
                            <span className="nav-cart-popover-name">{item.name}</span>
                            <span className="nav-cart-popover-meta">{cartQuantity(item.qty)} × ₹{cartPrice(item.price).toFixed(2)}</span>
                          </li>
                        ))}
                      </ul>
                      {cart.length > 5 && <p className="nav-cart-popover-more">+{cart.length - 5} more {cart.length - 5 === 1 ? "item" : "items"} in cart</p>}
                      <div className="nav-cart-popover-subtotal">
                        <span>Subtotal</span>
                        <strong>₹{cartSubtotal.toFixed(2)}</strong>
                      </div>
                    </>
                  )}
                  <div className="nav-cart-popover-actions">
                    <Link className="secondary-button" to="/cart" onClick={closeOnNavigate}>View cart</Link>
                    {cart.length > 0 && <Link className="primary-button" to="/checkout" onClick={closeOnNavigate}>Checkout</Link>}
                  </div>
                </div>
              )}
            </div>
            {user?.role === "customer" && (
              <NavLink to="/wishlist" className="nav-icon-button" aria-label="Wishlist" title="Wishlist" onClick={closeOnNavigate}>
                <UiIcon name="heart" />
              </NavLink>
            )}
            {user ? (
              <div className="nav-account" ref={accountRef}>
                <button
                  ref={accountToggleRef}
                  type="button"
                  className="nav-account-toggle"
                  aria-expanded={accountOpen}
                  aria-controls="account-popover"
                  onClick={() => {
                    if (accountOpen) closeAccountMenu(false);
                    else {
                      setMoreOpen(false);
                      setAccountOpen(true);
                    }
                  }}>
                  <span className="nav-account-avatar" aria-hidden="true">{(user.name || "A").trim().charAt(0).toUpperCase()}</span>
                  <span className="nav-account-name">{user.name || "Account"}</span>
                </button>
                {accountOpen && (
                  <div id="account-popover" className="nav-account-menu">
                    <NavLink to="/profile" onClick={closeOnNavigate} className="nav-account-item">Profile</NavLink>
                    {user?.role === "customer" && <NavLink to="/account/addresses" onClick={closeOnNavigate} className="nav-account-item">Addresses</NavLink>}
                    <NavLink to="/account-security" onClick={closeOnNavigate} className="nav-account-item">Account security</NavLink>
                    <AppearanceOptions />
                    <button type="button" className="nav-account-item" onClick={handleLogout}>Sign out</button>
                  </div>
                )}
              </div>
            ) : (
              <div className="nav-guest-actions">
                <Link className="nav-logout" to="/login" onClick={closeOnNavigate}>Sign in</Link>
                <Link className="nav-signup" to="/signup" onClick={closeOnNavigate}>Sign up</Link>
              </div>
            )}
            <ThemeSelector className="theme-control--navbar" />
          </div>
        </div>
      </header>
    </>
  );
}
