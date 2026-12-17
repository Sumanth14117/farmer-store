import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { getFarmerAnalyticsSummary, getFarmerOrders, getMyProducts } from "./api";
import { pluralize } from "./pluralize.js";

function money(value) {
  return `₹${Number(value || 0).toFixed(2)}`;
}

export default function FarmerOverview() {
  const [products, setProducts] = useState({ summary: { total: 0, approved: 0, pending: 0, rejected: 0, unavailable: 0 }, total: 0 });
  const [orders, setOrders] = useState([]);
  const [summary, setSummary] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const [productData, orderData, analyticsSummary] = await Promise.all([
        getMyProducts({ limit: 1, offset: 0 }),
        getFarmerOrders({ status: "all" }),
        getFarmerAnalyticsSummary("30d").catch(() => null),
      ]);
      setProducts({ summary: productData.summary || { total: 0, approved: 0, pending: 0, rejected: 0, unavailable: 0 }, total: productData.total || 0 });
      setOrders(Array.isArray(orderData.orders) ? orderData.orders.slice(0, 5) : []);
      setSummary(analyticsSummary);
    } catch (requestError) {
      setError(requestError.message || "Unable to load overview");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const productSummary = products.summary;
  const recentOrders = orders;

  return (
    <section className="content-page farmer-overview">
      <p className="eyebrow">Your farm business</p>
      <h1>Overview</h1>
      <p className="farmer-intro">A quick view of your products, orders and recent activity. All figures come from your authorised data.</p>

      {error && <p className="state-error" role="alert">{error} <button type="button" className="text-button" onClick={load}>Retry</button></p>}

      <div className="stats-grid farmer-summary">
        <article className="stat-card"><span>Total products</span><strong>{productSummary.total}</strong></article>
        <article className="stat-card"><span>Approved</span><strong>{productSummary.approved}</strong></article>
        <article className="stat-card"><span>Pending review</span><strong>{productSummary.pending}</strong></article>
        <article className="stat-card"><span>Rejected</span><strong>{productSummary.rejected}</strong></article>
        <article className="stat-card"><span>Unavailable</span><strong>{productSummary.unavailable}</strong></article>
        {summary && (
          <>
            <article className="stat-card"><span>Orders (30d)</span><strong>{summary.totals?.orders ?? 0}</strong></article>
            <article className="stat-card"><span>Sales value (30d)</span><strong>{money(summary.totals?.salesValue)}</strong></article>
            <article className="stat-card"><span>Units sold (30d)</span><strong>{summary.totals?.units ?? 0}</strong></article>
          </>
        )}
      </div>

      <div className="farmer-quick-actions">
        <Link className="primary-button" to="/farmer/products">Manage products</Link>
        <Link className="secondary-button" to="/farmer/orders">View orders</Link>
        <Link className="secondary-button" to="/farmer/analytics">View analytics</Link>
        <Link className="secondary-button" to="/farmer-application">Storefront</Link>
      </div>

      <section className="farmer-recent-orders" aria-labelledby="recent-orders-heading">
        <div className="section-heading">
          <div>
            <p className="eyebrow">Recent orders</p>
            <h2 id="recent-orders-heading">Latest orders containing your products</h2>
          </div>
          <Link to="/farmer/orders">View all</Link>
        </div>
        {loading && <p className="page-state" role="status">Loading overview…</p>}
        {!loading && recentOrders.length === 0 && (
          <div className="empty-state">
            <p>No orders yet. Once customers buy your products, they will appear here.</p>
            <Link className="button-link" to="/farmer/products">Add a product</Link>
          </div>
        )}
        {!loading && recentOrders.length > 0 && (
          <div className="order-list">
            {recentOrders.map(({ order, items, fulfillment }) => (
              <article className="farmer-order-card" key={fulfillment?.id || order.id}>
                <header className="order-heading">
                  <div>
                    <h3>Order #{order.id}</h3>
                    <p>{order.createdAt ? new Date(order.createdAt + (order.createdAt.endsWith("Z") ? "" : "Z")).toLocaleString() : "Date unavailable"}</p>
                  </div>
                  {fulfillment?.status && <span className="status-pill">{fulfillment.status}</span>}
                </header>
                <p className="muted">{pluralize(Array.isArray(items) ? items.length : 0, "item")}</p>
              </article>
            ))}
          </div>
        )}
      </section>

      {loading && !error && <p className="page-state" role="status">Loading overview…</p>}

      {!loading && productSummary.total === 0 && (
        <div className="empty-state">
          <h2>No products yet</h2>
          <p>Add your first product to start selling on the marketplace.</p>
          <Link className="button-link" to="/farmer/products">Add a product</Link>
        </div>
      )}
    </section>
  );
}
