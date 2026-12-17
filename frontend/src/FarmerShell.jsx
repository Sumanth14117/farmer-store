import { useCallback, useEffect, useRef, useState } from "react";
import { Link, NavLink, useLocation, useNavigate } from "react-router-dom";
import { useAuth } from "./useAuth";
import ThemeSelector from "./ThemeSelector";
import UiIcon from "./components/UiIcon.jsx";
import OfflineBanner from "./components/OfflineBanner.jsx";
import InstallPrompt from "./components/InstallPrompt.jsx";
import UpdateBanner from "./components/UpdateBanner.jsx";
import {
  drawerAccessibilityProps,
  focusFirstInDrawer,
  lockDocumentScroll,
  trapDrawerTab,
  useIsMobileDrawer,
} from "./shellDrawer.js";
import "./farmerShell.css";

const navGroups = [
  {
    label: "Workspace",
    items: [
      { to: "/farmer", label: "Overview", icon: "home", end: true },
      { to: "/farmer/analytics", label: "Analytics", icon: "analytics" },
    ],
  },
  {
    label: "Catalogue",
    items: [
      { to: "/farmer/products", label: "Products", icon: "products" },
    ],
  },
  {
    label: "Orders",
    items: [
      { to: "/farmer/orders", label: "Orders", icon: "orders" },
    ],
  },
  {
    label: "Settings",
    items: [
      { to: "/farmer/delivery-settings", label: "Delivery settings", icon: "delivery" },
      { to: "/farmer-application", label: "Farm profile", icon: "store" },
      { to: "/profile", label: "Profile", icon: "profile" },
    ],
  },
];

const allItems = navGroups.flatMap((group) => group.items);
const COLLAPSE_KEY = "farmer-store-farmer-sidebar-collapsed";

function linkClass({ isActive }) {
  return isActive ? "farmer-sidebar-link is-active" : "farmer-sidebar-link";
}

function readCollapsed() {
  try {
    return window.localStorage.getItem(COLLAPSE_KEY) === "1";
  } catch {
    return false;
  }
}

export default function FarmerShell({ children, unverified }) {
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [menuOpen, setMenuOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const isMobile = useIsMobileDrawer();
  const sidebarRef = useRef(null);
  const menuToggleRef = useRef(null);
  const restoreFocusRef = useRef(false);
  const wasOpenRef = useRef(false);

  const closeMenu = useCallback((restoreFocus = false) => {
    restoreFocusRef.current = restoreFocus;
    setMenuOpen(false);
  }, []);

  useEffect(() => {
    // Route navigation closes the drawer without pulling focus back to the toggle.
    restoreFocusRef.current = false;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setMenuOpen(false);
  }, [location.pathname]);

  useEffect(() => {
    if (!menuOpen) {
      if (wasOpenRef.current) {
        wasOpenRef.current = false;
        if (restoreFocusRef.current) {
          restoreFocusRef.current = false;
          menuToggleRef.current?.focus();
        }
      }
      return undefined;
    }
    if (!isMobile) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setMenuOpen(false);
      return undefined;
    }
    wasOpenRef.current = true;
    const unlockScroll = lockDocumentScroll();
    focusFirstInDrawer(sidebarRef.current, ".farmer-sidebar-close");
    const onKey = (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closeMenu(true);
      } else if (event.key === "Tab") {
        trapDrawerTab(event, sidebarRef.current);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      unlockScroll();
    };
  }, [menuOpen, isMobile, closeMenu]);

  function toggleCollapsed() {
    setCollapsed((value) => {
      const next = !value;
      try { window.localStorage.setItem(COLLAPSE_KEY, next ? "1" : "0"); } catch { /* preference is optional */ }
      return next;
    });
  }

  function handleLogout() {
    closeMenu(false);
    logout();
    navigate("/login", { replace: true });
  }

  const pageTitle = allItems.find((item) => item.to === location.pathname)?.label || "Farmer workspace";

  return (
    <div className={`farmer-shell${collapsed ? " is-collapsed" : ""}`}>
      <a className="skip-link" href="#farmer-main">Skip to main content</a>
      <aside
        ref={sidebarRef}
        id="farmer-sidebar"
        className={`farmer-sidebar${menuOpen ? " is-open" : ""}`}
        aria-label="Farmer navigation"
        {...drawerAccessibilityProps(isMobile, menuOpen)}>
        <div className="farmer-sidebar-head">
          <Link className="farmer-sidebar-brand" to="/farmer" onClick={() => closeMenu(false)} aria-label="Farmer Store farmer workspace">
            <span className="farmer-sidebar-mark"><img src="/images/farmer-store-logo.webp" alt="" /></span>
            <span className="farmer-sidebar-brand-text">
              <strong>Farmer Store</strong>
              <small>Farmer workspace</small>
            </span>
          </Link>
          <button type="button" className="farmer-sidebar-close" aria-label="Close navigation" onClick={() => closeMenu(true)}>
            <UiIcon name="close" />
          </button>
        </div>
        <nav className="farmer-sidebar-nav" aria-label="Farmer workspace">
          {navGroups.map((group) => (
            <div className="farmer-sidebar-group" key={group.label}>
              <p className="farmer-sidebar-group-label">{group.label}</p>
              {group.items.map((item) => (
                <NavLink
                  key={item.to}
                  to={item.to}
                  end={item.end}
                  className={linkClass}
                  onClick={() => closeMenu(false)}
                  title={collapsed ? item.label : undefined}
                  data-tooltip={item.label}>
                  <UiIcon name={item.icon} />
                  <span className="farmer-sidebar-label">{item.label}</span>
                </NavLink>
              ))}
            </div>
          ))}
        </nav>
        <div className="farmer-sidebar-footer">
          <div className="farmer-sidebar-user">
            <span className="farmer-sidebar-avatar" aria-hidden="true">{(user?.name || "F").trim().charAt(0).toUpperCase()}</span>
            <span className="farmer-sidebar-user-text">
              <strong>{user?.name || "Farmer"}</strong>
              <small>Farmer account</small>
            </span>
          </div>
          <button type="button" className="farmer-sidebar-logout" onClick={handleLogout} title="Sign out">
            <UiIcon name="logout" />
            <span className="farmer-sidebar-label">Sign out</span>
          </button>
        </div>
      </aside>
      {menuOpen && <button type="button" className="farmer-sidebar-backdrop" aria-label="Close navigation" onClick={() => closeMenu(true)} />}
      <div className="farmer-shell-main" {...(menuOpen ? { inert: true } : {})}>
        <OfflineBanner unverified={unverified} />
        <InstallPrompt />
        <UpdateBanner />
        <header className="farmer-topbar">
          <button ref={menuToggleRef} type="button" className="farmer-menu-toggle" aria-expanded={menuOpen} aria-controls="farmer-sidebar" aria-label={menuOpen ? "Close navigation" : "Open navigation"} onClick={() => (menuOpen ? closeMenu(true) : setMenuOpen(true))}>
            <UiIcon name={menuOpen ? "close" : "menu"} />
          </button>
          <button type="button" className="farmer-collapse-toggle" aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"} aria-pressed={collapsed} onClick={toggleCollapsed}>
            <UiIcon name={collapsed ? "expand" : "collapse"} />
          </button>
          <div className="farmer-topbar-title">
            <p className="eyebrow">Farmer workspace</p>
            <p className="farmer-topbar-heading">{pageTitle}</p>
          </div>
          <div className="farmer-topbar-actions">
            <ThemeSelector className="theme-control--navbar" />
          </div>
        </header>
        <main id="farmer-main" className="farmer-shell-content" tabIndex={-1}>{children}</main>
      </div>
    </div>
  );
}
