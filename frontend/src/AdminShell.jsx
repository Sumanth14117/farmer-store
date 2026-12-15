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
import "./adminShell.css";

const navGroups = [
  {
    label: "Overview",
    items: [
      { to: "/dashboard", label: "Dashboard", icon: "dashboard" },
      { to: "/admin/analytics", label: "Analytics", icon: "analytics" },
    ],
  },
  {
    label: "People",
    items: [
      { to: "/admin/users", label: "Users", icon: "users" },
      { to: "/admin/farmer-applications", label: "Farmer applications", icon: "applications" },
    ],
  },
  {
    label: "Marketplace",
    items: [
      { to: "/admin/products", label: "Products", icon: "products" },
      { to: "/admin/coupons", label: "Coupons", icon: "coupons" },
    ],
  },
  {
    label: "Orders",
    items: [
      { to: "/admin/order-requests", label: "Order requests", icon: "orders" },
      { to: "/admin/orders", label: "Order oversight", icon: "oversight" },
    ],
  },
];

const allItems = navGroups.flatMap((group) => group.items);
const COLLAPSE_KEY = "farmer-store-admin-sidebar-collapsed";

function linkClass({ isActive }) {
  return isActive ? "admin-sidebar-link is-active" : "admin-sidebar-link";
}

function readCollapsed() {
  try {
    return window.localStorage.getItem(COLLAPSE_KEY) === "1";
  } catch {
    return false;
  }
}

export default function AdminShell({ children, unverified }) {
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
    focusFirstInDrawer(sidebarRef.current, ".admin-sidebar-close");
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

  const pageTitle = allItems.find((item) => item.to === location.pathname)?.label || "Admin";

  return (
    <div className={`admin-shell${collapsed ? " is-collapsed" : ""}`}>
      <aside
        ref={sidebarRef}
        id="admin-sidebar"
        className={`admin-sidebar${menuOpen ? " is-open" : ""}`}
        aria-label="Admin navigation"
        {...drawerAccessibilityProps(isMobile, menuOpen)}>
        <div className="admin-sidebar-head">
          <Link className="admin-sidebar-brand" to="/dashboard" onClick={() => closeMenu(false)} aria-label="Farmer Store admin workspace">
            <span className="admin-sidebar-mark"><img src="/images/farmer-store-logo.webp" alt="" /></span>
            <span className="admin-sidebar-brand-text">
              <strong>Farmer Store</strong>
              <small>Admin workspace</small>
            </span>
          </Link>
          <button type="button" className="admin-sidebar-close" aria-label="Close navigation" onClick={() => closeMenu(true)}>
            <UiIcon name="close" />
          </button>
        </div>
        <nav className="admin-sidebar-nav" aria-label="Admin workspace">
          {navGroups.map((group) => (
            <div className="admin-sidebar-group" key={group.label}>
              <p className="admin-sidebar-group-label">{group.label}</p>
              {group.items.map((item) => (
                <NavLink
                  key={item.to}
                  to={item.to}
                  className={linkClass}
                  onClick={() => closeMenu(false)}
                  title={collapsed ? item.label : undefined}
                  data-tooltip={item.label}>
                  <UiIcon name={item.icon} />
                  <span className="admin-sidebar-label">{item.label}</span>
                </NavLink>
              ))}
            </div>
          ))}
        </nav>
        <div className="admin-sidebar-footer">
          <div className="admin-sidebar-user">
            <span className="admin-sidebar-avatar" aria-hidden="true">{(user?.name || "A").trim().charAt(0).toUpperCase()}</span>
            <span className="admin-sidebar-user-text">
              <strong>{user?.name || "Admin"}</strong>
              <small>Administrator</small>
            </span>
          </div>
          <button type="button" className="admin-sidebar-logout" onClick={handleLogout} title="Sign out">
            <UiIcon name="logout" />
            <span className="admin-sidebar-label">Sign out</span>
          </button>
        </div>
      </aside>
      {menuOpen && <button type="button" className="admin-sidebar-backdrop" aria-label="Close navigation" onClick={() => closeMenu(true)} />}
      <div className="admin-shell-main" {...(menuOpen ? { inert: true } : {})}>
        <OfflineBanner unverified={unverified} />
        <InstallPrompt />
        <UpdateBanner />
        <header className="admin-topbar">
          <button ref={menuToggleRef} type="button" className="admin-menu-toggle" aria-expanded={menuOpen} aria-controls="admin-sidebar" aria-label={menuOpen ? "Close navigation" : "Open navigation"} onClick={() => (menuOpen ? closeMenu(true) : setMenuOpen(true))}>
            <UiIcon name={menuOpen ? "close" : "menu"} />
          </button>
          <button type="button" className="admin-collapse-toggle" aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"} aria-pressed={collapsed} onClick={toggleCollapsed}>
            <UiIcon name={collapsed ? "expand" : "collapse"} />
          </button>
          <div className="admin-topbar-title">
            <p className="eyebrow">Admin workspace</p>
            <p className="admin-topbar-heading">{pageTitle}</p>
          </div>
          <div className="admin-topbar-actions">
            <ThemeSelector className="theme-control--navbar" />
          </div>
        </header>
        <main className="admin-shell-content">{children}</main>
      </div>
    </div>
  );
}
