import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { getFarmerAnalyticsSummary, getFarmerOrders, getMyProducts } from "./api";
import { formatCurrency } from "./analyticsModel";
import { pluralize } from "./pluralize.js";
import { trackingStatusLabel, formatOrderTimestamp } from "./orderTrackingModel";
import { buildFarmerAttentionItems } from "./farmerAttentionModel";

export default function FarmerOverview() {
  const [products, setProducts] = useState({ summary: { total: 0, approved: 0, pending: 0, rejected: 0, unavailable: 0 }, total: 0 });
  const [orders, setOrders] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [overviewReloadKey, setOverviewReloadKey] = useState(0);

  const [analyticsSummary, setAnalyticsSummary] = useState(null);
  const [analyticsLoading, setAnalyticsLoading] = useState(true);
  const [analyticsError, setAnalyticsError] = useState("");
  const [analyticsReloadKey, setAnalyticsReloadKey] = useState(0);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoading(true);
      setError("");
      try {
        const [productData, orderData] = await Promise.all([
          getMyProducts({ limit: 1, offset: 0 }),
          getFarmerOrders({ status: "all" }),
        ]);
        if (cancelled) return;
        setProducts({ summary: productData.summary || { total: 0, approved: 0, pending: 0, rejected: 0, unavailable: 0 }, total: productData.total || 0 });
        setOrders(Array.isArray(orderData.orders) ? orderData.orders.slice(0, 5) : []);
      } catch (requestError) {
        if (cancelled) return;
        setError(requestError.message || "Unable to load overview");
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [overviewReloadKey]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setAnalyticsLoading(true);
      setAnalyticsError("");
      try {
        const result = await getFarmerAnalyticsSummary("30d");
        if (cancelled) return;
        setAnalyticsSummary(result);
      } catch (requestError) {
        if (cancelled) return;
        setAnalyticsError(requestError?.message || "Analytics are temporarily unavailable.");
        setAnalyticsSummary(null);
      } finally {
        if (!cancelled) setAnalyticsLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [analyticsReloadKey]);

  const productSummary = products.summary;
  const recentOrders = orders;
  const attentionItems = buildFarmerAttentionItems({ productSummary, orders, analyticsSummary });

  const analyticsTotals = analyticsSummary?.totals || null;

  return (
    <section className="content-page farmer-overview">
      <p className="eyebrow">Your farm business</p>
      <h1>Your farm at a glance</h1>
      <p className="farmer-intro">A quick view of your products, orders and recent activity. All figures come from your authorised data.</p>

      {error && <p className="state-error" role="alert">{error} <button type="button" className="text-button" onClick={() => setOverviewReloadKey((key) => key + 1)}>Retry</button></p>}

      <section className="farmer-attention" aria-labelledby="needs-attention-heading">
        <div className="section-heading">
          <div>
            <p className="eyebrow">Priority</p>
            <h2 id="needs-attention-heading">Needs your attention</h2>
          </div>
        </div>
        {loading && <p className="page-state" role="status">Loading overview…</p>}
        {!loading && attentionItems.length === 0 && (
          <div className="empty-state">
            <p>Nothing needs your attention right now. Your listings, orders and delivery estimates look up to date.</p>
            <Link className="button-link" to="/farmer/orders">View orders</Link>
          </div>
        )}
        {!loading && attentionItems.length > 0 && (
          <ul className="farmer-attention-list">
            {attentionItems.map((item) => (
              <li key={item.id} className={`farmer-attention-item farmer-attention-item--${item.tone}`}>
                <div>
                  <strong>{item.title}</strong>
                  <p className="muted">{item.detail}</p>
                </div>
                <Link className="secondary-button" to={item.to}>{item.actionLabel}</Link>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="farmer-business-summary" aria-labelledby="business-summary-heading">
        <div className="section-heading">
          <div>
            <p className="eyebrow">Last 30 days</p>
            <h2 id="business-summary-heading">Business performance</h2>
          </div>
        </div>
        {analyticsLoading && <p className="page-state" role="status">Loading analytics summary…</p>}
        {!analyticsLoading && analyticsError && (
          <p className="state-error" role="alert">
            {analyticsError} <button type="button" className="text-button" onClick={() => setAnalyticsReloadKey((key) => key + 1)}>Retry</button>
          </p>
        )}
        {!analyticsLoading && !analyticsError && analyticsTotals && (
          <div className="stats-grid farmer-summary">
            <article className="stat-card"><span>Orders</span><strong>{analyticsTotals.orders ?? 0}</strong></article>
            <article className="stat-card"><span>Sales value</span><strong>{formatCurrency(analyticsTotals.salesValue)}</strong></article>
            <article className="stat-card"><span>Units sold</span><strong>{analyticsTotals.units ?? 0}</strong></article>
            <article className="stat-card"><span>Average order value</span><strong>{formatCurrency(analyticsTotals.averageOrderValue)}</strong></article>
            {analyticsSummary?.activeProducts !== undefined && (
              <article className="stat-card"><span>Active products</span><strong>{analyticsSummary.activeProducts}</strong></article>
            )}
            {analyticsSummary?.bestSeller && (
              <article className="stat-card"><span>Best seller</span><strong>{analyticsSummary.bestSeller.name}</strong></article>
            )}
          </div>
        )}
        {!analyticsLoading && !analyticsError && !analyticsTotals && (
          <p className="empty-state">No analytics data is available for the last 30 days yet.</p>
        )}
      </section>

      <div className="farmer-quick-actions">
        <Link className="primary-button" to="/farmer/products">Manage products</Link>
        <Link className="secondary-button" to="/farmer/orders">View orders</Link>
        <Link className="secondary-button" to="/farmer/analytics">View analytics</Link>
        <Link className="secondary-button" to="/farmer/delivery-settings">Delivery settings</Link>
        <Link className="secondary-button" to="/farmer-application">Farm profile</Link>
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
            {recentOrders.map(({ order, items, fulfillment }) => {
              const total = Array.isArray(items)
                ? items.reduce((sum, item) => sum + (Number(item.price) || 0) * (Number(item.qty) || 0), 0)
                : 0;
              return (
                <article className="farmer-order-card" key={fulfillment?.id || order.id}>
                  <header className="order-heading">
                    <div>
                      <h3>Order #{order.id}</h3>
                      <p>{order.createdAt ? formatOrderTimestamp(order.createdAt + (order.createdAt.endsWith("Z") ? "" : "Z")) : "Date unavailable"}</p>
                    </div>
                    {fulfillment?.status && <span className="status-pill">{trackingStatusLabel(fulfillment.status)}</span>}
                  </header>
                  <p className="muted">{pluralize(Array.isArray(items) ? items.length : 0, "item")} · {formatCurrency(total)}</p>
                </article>
              );
            })}
          </div>
        )}
      </section>

      <section className="farmer-product-summary" aria-labelledby="product-summary-heading">
        <div className="section-heading">
          <div>
            <p className="eyebrow">Catalogue</p>
            <h2 id="product-summary-heading">Product performance</h2>
          </div>
          <Link to="/farmer/products">Manage products</Link>
        </div>
        <div className="stats-grid farmer-summary">
          <article className="stat-card"><span>Total products</span><strong>{productSummary.total}</strong></article>
          <article className="stat-card"><span>Approved</span><strong>{productSummary.approved}</strong></article>
          <article className="stat-card"><span>Pending review</span><strong>{productSummary.pending}</strong></article>
          <article className="stat-card"><span>Rejected</span><strong>{productSummary.rejected}</strong></article>
          <article className="stat-card"><span>Unavailable</span><strong>{productSummary.unavailable}</strong></article>
        </div>
        {!loading && productSummary.total === 0 && (
          <div className="empty-state">
            <h3>No products yet</h3>
            <p>Add your first product to start selling on the marketplace.</p>
            <Link className="button-link" to="/farmer/products">Add a product</Link>
          </div>
        )}
      </section>
    </section>
  );
}
