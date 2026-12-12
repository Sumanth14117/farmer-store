import { useEffect, useReducer } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { useAuth } from "./useAuth";
import ThemeSelector from "./ThemeSelector";
import {
  initialNavigationMenu,
  navigationMenuAfterKey,
  navigationMenuReducer,
} from "./navigationMenu.js";

export default function Navbar({
  cart
}) {
  const navigate = useNavigate();
  const location = useLocation();
  const [menu, dispatch] = useReducer(navigationMenuReducer, initialNavigationMenu);
  const {
    user,
    logout,
    unverified
  } = useAuth();
  const cartCount = cart.reduce((sum, item) => sum + (Number(item.qty) || 0), 0);
  useEffect(() => {
    dispatch({ type: "close" });
  }, [location.pathname]);
  useEffect(() => {
    if (!menu.open) return undefined;
    const onKeyDown = (event) => {
      if (navigationMenuAfterKey(menu, event.key) !== menu) dispatch({ type: "close" });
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
  return <header className="navbar">
    <Link className="brand" to="/store">🌾 Farmer Store</Link>
    <button
      type="button"
      className="nav-toggle"
      aria-expanded={menu.open}
      aria-controls="main-navigation"
      aria-label={menu.open ? "Close navigation" : "Open navigation"}
      onClick={() => dispatch({ type: "toggle" })}>
      <span aria-hidden="true">☰</span> Menu
    </button>
    <div id="main-navigation" className={`nav-collapse${menu.open ? " is-open" : ""}`}>
      <nav className="nav-links" aria-label="Main navigation">
        <Link to="/store" onClick={closeOnNavigate}>Store</Link><Link to="/nearby" onClick={closeOnNavigate}>Nearby farmers</Link><Link to="/compare" onClick={closeOnNavigate}>Compare prices</Link>{user?.role === "customer" && <Link to="/orders" onClick={closeOnNavigate}>My orders</Link>}{user && <Link to="/notifications" onClick={closeOnNavigate}>Notifications</Link>}<Link to="/profile" onClick={closeOnNavigate}>Profile</Link>
        {user?.role === "customer" && <><Link to="/wishlist" onClick={closeOnNavigate}>Wishlist</Link><Link to="/recently-viewed" onClick={closeOnNavigate}>Recently viewed</Link></>}
        {user?.role === "customer" && <Link to="/farmer-application" onClick={closeOnNavigate}>Become a Farmer</Link>}
        {/* Privileged links stay hidden while the offline identity is unverified. */}
        {!unverified && user?.role === "farmer" && <><Link to="/farmer-application" onClick={closeOnNavigate}>Farmer status</Link><Link to="/farmer/products" onClick={closeOnNavigate}>My products</Link><Link to="/farmer/orders" onClick={closeOnNavigate}>Orders</Link><Link to="/farmer/analytics" onClick={closeOnNavigate}>Analytics</Link></>}
        {!unverified && user?.role === "admin" && <><Link to="/dashboard" onClick={closeOnNavigate}>Admin dashboard</Link><Link to="/admin/products" onClick={closeOnNavigate}>Products</Link><Link to="/admin/coupons" onClick={closeOnNavigate}>Coupons</Link><Link to="/admin/order-requests" onClick={closeOnNavigate}>Order requests</Link><Link to="/admin/orders" onClick={closeOnNavigate}>Order oversight</Link><Link to="/admin/users" onClick={closeOnNavigate}>Users</Link><Link to="/admin/farmer-applications" onClick={closeOnNavigate}>Farmer applications</Link></>}
        <Link to="/cart" onClick={closeOnNavigate} data-cart-target>Cart <span className="cart-count" aria-live="polite">{cartCount}</span></Link>
        {user
          ? <button type="button" className="nav-logout" onClick={handleLogout}>Sign out</button>
          : <Link className="nav-logout" to="/login" onClick={closeOnNavigate}>Sign in</Link>}
      </nav>
    </div>
    <ThemeSelector className="theme-control--navbar" />
  </header>;
}
