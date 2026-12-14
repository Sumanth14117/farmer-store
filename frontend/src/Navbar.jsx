import { useEffect, useReducer, useRef } from "react";
import { Link, NavLink, useLocation, useNavigate } from "react-router-dom";
import { useAuth } from "./useAuth";
import ThemeSelector from "./ThemeSelector";
import { adminNavigationLinks, isAdminNavigationVisible } from "./adminNavigation.js";
import {
  initialNavigationMenu,
  navigationMenuAfterKey,
  navigationMenuReducer,
} from "./navigationMenu.js";

// Shared active-route styling. NavLink also sets aria-current="page".
function navigationLinkClass({ isActive }) {
  return isActive ? "nav-link is-active" : "nav-link";
}

function NavItem({ to, children, onNavigate, ...rest }) {
  return <NavLink to={to} onClick={onNavigate} className={navigationLinkClass} {...rest}>{children}</NavLink>;
}

export default function Navbar({
  cart
}) {
  const navigate = useNavigate();
  const location = useLocation();
  const [menu, dispatch] = useReducer(navigationMenuReducer, initialNavigationMenu);
  const toggleRef = useRef(null);
  const panelRef = useRef(null);
  const {
    user,
    logout,
    unverified
  } = useAuth();
  const cartCount = cart.reduce((sum, item) => sum + (Number(item.qty) || 0), 0);
  useEffect(() => {
    dispatch({ type: "close" });
  }, [location.pathname]);
  // Move keyboard focus into the menu after React has rendered it open. The
  // effect needs no timer: the links exist once the open state is committed.
  useEffect(() => {
    if (!menu.open) return;
    panelRef.current?.querySelector(".nav-links a")?.focus();
  }, [menu.open]);
  useEffect(() => {
    if (!menu.open) return undefined;
    const onKeyDown = (event) => {
      if (navigationMenuAfterKey(menu, event.key) !== menu) {
        dispatch({ type: "close" });
        // Escape returns focus to the control that opened the menu.
        toggleRef.current?.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [menu]);
  function handleLogout() {
    dispatch({ type: "close" });
    logout();
    // The cart follows the new account or guest key after the user becomes null.
    navigate("/login", {
      replace: true
    });
  }
  const closeOnNavigate = () => dispatch({ type: "close" });
  const showAdminNavigation = isAdminNavigationVisible(user, unverified);
  return <header className="navbar">
    <Link className="brand" to="/store">🌾 Farmer Store</Link>
    <button
      ref={toggleRef}
      type="button"
      className="nav-toggle"
      aria-expanded={menu.open}
      aria-controls="main-navigation"
      aria-label={menu.open ? "Close navigation" : "Open navigation"}
      onClick={() => dispatch({ type: "toggle" })}>
      <span aria-hidden="true">☰</span> Menu
    </button>
    <div ref={panelRef} id="main-navigation" className={`nav-collapse${menu.open ? " is-open" : ""}`}>
      <nav className="nav-links" aria-label="Main navigation">
        <NavItem to="/store" onNavigate={closeOnNavigate}>Store</NavItem><NavItem to="/nearby" onNavigate={closeOnNavigate}>Nearby farmers</NavItem><NavItem to="/compare" onNavigate={closeOnNavigate}>Compare prices</NavItem>{user?.role === "customer" && <NavItem to="/orders" onNavigate={closeOnNavigate}>My orders</NavItem>}{user && <NavItem to="/notifications" onNavigate={closeOnNavigate}>Notifications</NavItem>}<NavItem to="/profile" onNavigate={closeOnNavigate}>Profile</NavItem>
        {user?.role === "customer" && <><NavItem to="/wishlist" onNavigate={closeOnNavigate}>Wishlist</NavItem><NavItem to="/recently-viewed" onNavigate={closeOnNavigate}>Recently viewed</NavItem></>}
        {user?.role === "customer" && <NavItem to="/farmer-application" onNavigate={closeOnNavigate}>Become a Farmer</NavItem>}
        {/* Privileged links stay hidden while the offline identity is unverified. */}
        {!unverified && user?.role === "farmer" && <><NavItem to="/farmer-application" onNavigate={closeOnNavigate}>Farmer status</NavItem><NavItem to="/farmer/products" onNavigate={closeOnNavigate}>My products</NavItem><NavItem to="/farmer/orders" onNavigate={closeOnNavigate}>Orders</NavItem><NavItem to="/farmer/analytics" onNavigate={closeOnNavigate}>Analytics</NavItem></>}
        {showAdminNavigation && adminNavigationLinks.map(link => <NavItem key={link.to} to={link.to} onNavigate={closeOnNavigate}>{link.label}</NavItem>)}
        <NavItem to="/cart" onNavigate={closeOnNavigate} data-cart-target>Cart <span className="cart-count" aria-live="polite">{cartCount}</span></NavItem>
        {user
          ? <button type="button" className="nav-logout" onClick={handleLogout}>Sign out</button>
          : <Link className="nav-logout" to="/login" onClick={closeOnNavigate}>Sign in</Link>}
      </nav>
    </div>
    <ThemeSelector className="theme-control--navbar" />
  </header>;
}
