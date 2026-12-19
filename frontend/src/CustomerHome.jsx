import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { getOrders } from "./api";
import { orderStatusTone, trackingStatusLabel } from "./orderTrackingModel";

function displayName(user) {
  const name = typeof user?.name === "string" ? user.name.trim() : "";
  if (name) return name;
  const email = typeof user?.email === "string" ? user.email.trim() : "";
  if (email && email.includes("@")) return email.split("@")[0];
  return "there";
}

const shortcuts = [
  { to: "/nearby", label: "Nearby farmers" },
  { to: "/compare", label: "Compare prices" },
  { to: "/wishlist", label: "Wishlist" },
  { to: "/orders", label: "My orders" },
  { to: "/recently-viewed", label: "Recently viewed" },
  { to: "/farmer-application", label: "Become a Farmer" },
];

// Customer home sits inside the same 1180px store page frame as the marketplace.
// It does not render an <h1>: the store page owns the single page heading.
export default function CustomerHome({ user }) {
  const [recentOrder, setRecentOrder] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    getOrders({ limit: 1 })
      .then((data) => {
        if (!active) return;
        const orders = Array.isArray(data?.orders) ? data.orders : [];
        setRecentOrder(orders.length ? orders[0] : null);
      })
      .catch((err) => {
        if (active) setError(err?.message || "Unable to load recent orders");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const itemCount = recentOrder && Array.isArray(recentOrder.items)
    ? recentOrder.items.reduce((count, item) => count + (Number(item.qty) || 0), 0)
    : 0;
  const statusTone = recentOrder ? orderStatusTone(recentOrder.status) : "neutral";

  return (
    <section className="customer-home" aria-labelledby="customer-home-heading">
      <div className="customer-home-welcome">
        <p className="eyebrow">Customer home</p>
        <h2 id="customer-home-heading">Welcome back, {displayName(user)}</h2>
        <p>Shop fresh produce from verified local farms, keep your favourites close and track every order in one place.</p>
        <div className="customer-home-actions">
          <a className="button-link" href="#market-listings">Shop the store</a>
          <Link className="secondary-button" to="/orders">Track orders</Link>
        </div>
      </div>

      <nav aria-label="Shopping shortcuts">
        <ul className="customer-quick-links">
          {shortcuts.map((shortcut) => (
            <li key={shortcut.to}><Link to={shortcut.to}>{shortcut.label}</Link></li>
          ))}
        </ul>
      </nav>

      <section className="customer-recent-order" aria-labelledby="recent-order-heading">
        <div className="experience-heading">
          <div>
            <p className="eyebrow">Recent order</p>
            <h2 id="recent-order-heading">Latest order</h2>
          </div>
          <Link to="/orders">View all orders</Link>
        </div>
        {loading && <p className="page-state" role="status">Loading your latest order…</p>}
        {!loading && error && <p className="state-error" role="alert">{error}</p>}
        {!loading && !error && !recentOrder && (
          <div className="empty-state">
            <p>You have not placed an order yet. Fresh listings from local farms are waiting below.</p>
            <a className="button-link" href="#market-listings">Explore the store</a>
          </div>
        )}
        {!loading && !error && recentOrder && (
          <article className="order-card customer-recent-order-card">
            <div className="order-heading">
              <div>
                <h3>Order #{recentOrder.id}</h3>
                <p>{recentOrder.createdAt ? new Date(recentOrder.createdAt + (recentOrder.createdAt.endsWith("Z") ? "" : "Z")).toLocaleString() : "Date unavailable"}</p>
              </div>
              <span className={`status-pill status-pill--${statusTone}`}>{trackingStatusLabel(recentOrder.status)}</span>
            </div>
            <p className="order-meta">{itemCount} {itemCount === 1 ? "item" : "items"} · ₹{Number(recentOrder.total || 0).toFixed(2)}</p>
            <Link className="button-link" to={`/orders/${encodeURIComponent(recentOrder.id)}`}>Track order</Link>
          </article>
        )}
      </section>
    </section>
  );
}
