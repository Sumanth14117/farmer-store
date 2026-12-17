import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { Bar, BarChart, CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { getAdminAnalytics, getAdminAudit, getAdminReport } from "./api";
import { pluralize } from "./pluralize.js";

const todayUtc = () => new Date().toISOString().slice(0, 10);
const daysAgoUtc = days => { const date = new Date(); date.setUTCDate(date.getUTCDate() - days); return date.toISOString().slice(0, 10); };
const money = (value, currency = "INR") => new Intl.NumberFormat("en-IN", { style: "currency", currency, maximumFractionDigits: 2 }).format(Number(value || 0));

export default function Dashboard() {
  const initialRange = useRef({ from: daysAgoUtc(29), to: todayUtc() });
  const [range, setRange] = useState(initialRange.current);
  const [filters, setFilters] = useState(initialRange.current);
  const [analytics, setAnalytics] = useState(null);
  const [audit, setAudit] = useState({ events: [], total: 0, offset: 0 });
  const [auditLoading, setAuditLoading] = useState(false);
  const auditRequestId = useRef(0);
  const auditOffset = useRef(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [auditError, setAuditError] = useState("");
  const [exportStatus, setExportStatus] = useState("");

  const load = useCallback(async (selectedRange) => {
    const requestId = ++auditRequestId.current;
    auditOffset.current = 0;
    setAuditLoading(true);
    setLoading(true); setError("");
    try {
      const [summaryResult, activityResult] = await Promise.allSettled([getAdminAnalytics(selectedRange), getAdminAudit({ ...selectedRange, limit: 10, offset: 0 })]);
      if (summaryResult.status === "rejected") throw summaryResult.reason;
      setAnalytics(summaryResult.value);
      if (requestId === auditRequestId.current) {
        if (activityResult.status === "fulfilled") { setAudit(activityResult.value); auditOffset.current = 0; setAuditError(""); }
        else setAuditError(activityResult.reason?.message || "Unable to load activity");
      }
    } catch (err) { setError(err.message || "Unable to load admin analytics"); }
    finally { setLoading(false); if (requestId === auditRequestId.current) setAuditLoading(false); }
  }, []);
  useEffect(() => { load(initialRange.current); }, [load]);

  const loadAuditPage = async offset => {
    const requestId = ++auditRequestId.current;
    auditOffset.current = offset;
    setAuditLoading(true);
    setAuditError("");
    try {
      const result = await getAdminAudit({ ...range, limit: 10, offset });
      if (requestId === auditRequestId.current) setAudit(result);
    } catch (err) { if (requestId === auditRequestId.current) setAuditError(err.message || "Unable to load activity"); }
    finally { if (requestId === auditRequestId.current) setAuditLoading(false); }
  };
  const exportReport = async kind => {
    setExportStatus(`Preparing ${kind} report…`);
    try {
      const blob = await getAdminReport(kind, range);
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a"); anchor.href = url; anchor.download = `farmer-store-${kind}-${range.from}-to-${range.to}.csv`;
      document.body.append(anchor); anchor.click(); anchor.remove(); window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setExportStatus(`${kind[0].toUpperCase()}${kind.slice(1)} report downloaded.`);
    } catch (err) { setExportStatus(err.message || "Unable to export report"); }
  };

  const applyFilters = event => { event.preventDefault(); if (filters.from && filters.to && filters.from <= filters.to) { setRange(filters); load(filters); } };
  const overview = analytics?.overview;
  const orderStatus = Object.entries(overview?.orderStatus || {}).map(([name, value]) => ({ name, value }));
  const currencyRows = Object.entries(overview?.currencies || {});

  return <section className="content-page admin-analytics" aria-labelledby="admin-dashboard-title">
    <p className="eyebrow">Store operations</p><h1 id="admin-dashboard-title">Admin analytics &amp; audit</h1>
    <p className="dashboard-actions"><Link className="button-link" to="/admin/farmer-applications">Review farmer applications</Link><Link className="button-link" to="/admin/products">Moderate products</Link><Link className="button-link" to="/admin/users">Manage users</Link><Link className="button-link" to="/admin/coupons">Manage coupons</Link></p>
    <form className="admin-analytics-filters" onSubmit={applyFilters} aria-label="Analytics date range">
      <label>From (UTC)<input type="date" value={filters.from} max={filters.to || undefined} onChange={event => setFilters(value => ({ ...value, from: event.target.value }))} required /></label>
      <label>To (UTC)<input type="date" value={filters.to} min={filters.from || undefined} max={todayUtc()} onChange={event => setFilters(value => ({ ...value, to: event.target.value }))} required /></label>
      <button className="primary-button" type="submit" disabled={loading}>Apply range</button>
      <span className="admin-analytics-range">All activity metrics use UTC dates. Revenue includes eligible paid orders only.</span>
    </form>
    {loading && <p role="status" className="page-state">Loading admin analytics…</p>}
    {!loading && error && <div className="state-error" role="alert"><p>{error}</p><button className="secondary-button" onClick={() => load(range)}>Retry</button></div>}
    {!loading && !error && analytics && <>
      <h2>Overview</h2>
      <div className="stats-grid admin-stats-grid">
        <article className="stat-card"><span>Customers</span><strong>{overview.customers}</strong></article>
        <article className="stat-card"><span>Farmers</span><strong>{overview.farmers}</strong><small>{Object.entries(overview.farmerApproval).map(([status, count]) => `${status}: ${count}`).join(" · ") || "No farmer accounts"}</small></article>
        <article className="stat-card"><span>Products</span><strong>{overview.products}</strong><small>{overview.purchasableProducts} purchasable · {overview.unavailableProducts} unavailable · {overview.soldOutProducts} sold out</small></article>
        <article className="stat-card"><span>Orders in range</span><strong>{overview.totalOrders}</strong><small>Placed INR order value: {money(overview.placedOrderValue)}</small></article>
        <article className="stat-card"><span>Net realized revenue (INR)</span><strong>{money(overview.inr.netRealizedRevenue)}</strong><small>Eligible paid: {overview.inr.eligibleOrders} · Refunds: {money(overview.inr.refunds)}</small></article>
        <article className="stat-card"><span>Pending payment (INR)</span><strong>{pluralize(overview.pendingPaymentOrders, "order")}</strong><small>Order value, not revenue: {money(overview.pendingPaymentOrderValue)}</small></article>
        <article className="stat-card"><span>Average eligible order value (INR)</span><strong>{money(overview.inr.averageNetEligibleOrderValue)}</strong><small>Net realized revenue divided by eligible paid orders</small></article>
        <article className="stat-card"><span>Repeat customers</span><strong>{overview.repeatCustomers}</strong><small>Customers with more than one eligible paid order in range</small></article>
      </div>
      <p className="admin-analytics-definition">Revenue is captured order value less recorded refund-ledger amounts for non-legacy paid orders outside excluded lifecycle states. Order value includes unpaid orders and is not revenue.</p>
      {overview.unsupportedCurrencyOrders > 0 && <p role="status" className="admin-analytics-definition">{pluralize(overview.unsupportedCurrencyOrders, "order")} {overview.unsupportedCurrencyOrders === 1 ? "uses" : "use"} a currency not supported by current analytics and are excluded from INR monetary totals.</p>}
      <div className="dashboard-charts admin-analytics-charts">
        <article className="chart-card"><h2>Net realized revenue by day (INR)</h2>{analytics.trends.revenue.length ? <><p className="sr-only">Line chart of daily net realized revenue in Indian rupees.</p><div className="chart-area"><ResponsiveContainer width="100%" height="100%"><LineChart data={analytics.trends.revenue}><CartesianGrid strokeDasharray="3 3" stroke="var(--chart-grid)"/><XAxis dataKey="day" stroke="var(--chart-label)" tick={{ fill: "var(--chart-label)" }}/><YAxis stroke="var(--chart-label)" tick={{ fill: "var(--chart-label)" }}/><Tooltip formatter={value => [money(value), "Net realized"]}/><Line dataKey="net_revenue" name="Net realized" stroke="var(--chart-series-one)" dot={false}/></LineChart></ResponsiveContainer></div></> : <p>No eligible paid sales in this date range.</p>}</article>
        <article className="chart-card"><h2>Orders by day</h2>{analytics.trends.orders.length ? <><p className="sr-only">Bar chart of orders placed per day.</p><div className="chart-area"><ResponsiveContainer width="100%" height="100%"><BarChart data={analytics.trends.orders}><CartesianGrid strokeDasharray="3 3" stroke="var(--chart-grid)"/><XAxis dataKey="day" stroke="var(--chart-label)" tick={{ fill: "var(--chart-label)" }}/><YAxis allowDecimals={false} stroke="var(--chart-label)" tick={{ fill: "var(--chart-label)" }}/><Tooltip/><Bar dataKey="orders" name="Orders" fill="var(--chart-series-two)"/></BarChart></ResponsiveContainer></div></> : <p>No orders in this date range.</p>}</article>
        <article className="chart-card"><h2>Order status</h2>{orderStatus.length ? <div className="chart-area"><ResponsiveContainer width="100%" height="100%"><BarChart data={orderStatus}><CartesianGrid strokeDasharray="3 3" stroke="var(--chart-grid)"/><XAxis dataKey="name" stroke="var(--chart-label)" tick={{ fill: "var(--chart-label)" }}/><YAxis allowDecimals={false} stroke="var(--chart-label)" tick={{ fill: "var(--chart-label)" }}/><Tooltip/><Bar dataKey="value" name="Orders" fill="var(--chart-series-one)"/></BarChart></ResponsiveContainer></div> : <p>No orders in this date range.</p>}</article>
        <article className="chart-card"><h2>Customer registrations</h2>{analytics.trends.customerRegistrations.length ? <div className="chart-area"><ResponsiveContainer width="100%" height="100%"><LineChart data={analytics.trends.customerRegistrations}><CartesianGrid strokeDasharray="3 3" stroke="var(--chart-grid)"/><XAxis dataKey="day" stroke="var(--chart-label)" tick={{ fill: "var(--chart-label)" }}/><YAxis allowDecimals={false} stroke="var(--chart-label)" tick={{ fill: "var(--chart-label)" }}/><Tooltip/><Line dataKey="customers" name="Customers" stroke="var(--chart-series-two)"/></LineChart></ResponsiveContainer></div> : <p>No registrations in this date range.</p>}</article>
      </div>
      <div className="admin-analytics-tables">
        <article className="chart-card"><h2>Inventory by category</h2>{analytics.inventoryByCategory.length ? <div className="table-scroll"><table><thead><tr><th>Category</th><th>Listings</th><th>Purchasable</th><th>Unavailable</th><th>Sold out</th></tr></thead><tbody>{analytics.inventoryByCategory.map(row => <tr key={row.category}><td>{row.category}</td><td>{row.products}</td><td>{row.purchasable}</td><td>{row.unavailable}</td><td>{row.sold_out}</td></tr>)}</tbody></table></div> : <p>No inventory in the catalogue.</p>}</article>
        <article className="chart-card"><h2>Sales by category (INR)</h2>{analytics.categories.length ? <div className="table-scroll"><table><thead><tr><th>Category</th><th>Units</th><th>Line value before refunds</th></tr></thead><tbody>{analytics.categories.map(row => <tr key={row.category}><td>{row.category}</td><td>{row.units}</td><td>{money(row.gross_line_value)}</td></tr>)}</tbody></table></div> : <p>No category sales in this date range.</p>}</article>
        <article className="chart-card"><h2>Best-selling products</h2>{analytics.bestSellingProducts.length ? <div className="table-scroll"><table><thead><tr><th>Product</th><th>Category</th><th>Units</th><th>Line value before refunds</th></tr></thead><tbody>{analytics.bestSellingProducts.map(row => <tr key={row.id}><td>{row.name}</td><td>{row.category}</td><td>{row.units}</td><td>{money(row.gross_line_value)}</td></tr>)}</tbody></table></div> : <p>No product sales in this date range.</p>}</article>
        <article className="chart-card"><h2>Top farmer performance</h2>{analytics.farmerPerformance.length ? <div className="table-scroll"><table><thead><tr><th>Farm</th><th>Eligible orders</th><th>Listings</th><th>Available</th><th>Units</th><th>Eligible line value before refunds (INR)</th></tr></thead><tbody>{analytics.farmerPerformance.map(row => <tr key={row.id}><td>{row.farm_name}</td><td>{row.eligible_orders}</td><td>{row.listings}</td><td>{row.available_listings}</td><td>{row.units}</td><td>{money(row.gross_line_value)}</td></tr>)}</tbody></table></div> : <p>No eligible farmer sales in this date range.</p>}</article>
        <article className="chart-card"><h2>Products without eligible sales</h2>{analytics.unsoldProducts.length ? <ul>{analytics.unsoldProducts.map(row => <li key={row.id}>{row.name} <span>({row.category})</span></li>)}</ul> : <p>Every non-archived product has eligible sales in this range, or the list is empty.</p>}<small>At most 10 products are shown. Sales are matched by current product ID and eligible paid order lines.</small></article>
      </div>
      {currencyRows.length > 1 && <section className="chart-card"><h2>Eligible sales by currency</h2><ul>{currencyRows.map(([currency, value]) => <li key={currency}>{currency}: {value.eligibleOrders} eligible orders · net {money(value.netRealized, currency)} · average {money(value.eligibleOrders ? value.netRealized / value.eligibleOrders : 0, currency)}</li>)}</ul></section>}
    </>}
    <section className="chart-card admin-audit-section" aria-labelledby="admin-audit-title">
      <div className="admin-audit-heading"><div><h2 id="admin-audit-title">Admin activity</h2><p>Supported activity is recorded from M20 onward. Earlier actions may remain in legacy history tables; absence here does not show that no earlier action occurred.</p></div><label>Export report<select aria-label="Export report" defaultValue="" onChange={event => { if (event.target.value) exportReport(event.target.value); event.target.value = ""; }}><option value="" disabled>Select CSV…</option><option value="sales">Sales</option><option value="orders">Orders</option><option value="farmers">Farmers</option><option value="inventory">Inventory</option><option value="audit">Audit activity</option></select></label></div>
      {exportStatus && <p className="admin-export-status" role="status">{exportStatus}</p>}
      {auditLoading && <p role="status" aria-live="polite">Loading activity…</p>}
      {auditError && <div role="alert" className="state-error"><span>{auditError}</span><button className="secondary-button" disabled={auditLoading} onClick={() => loadAuditPage(auditOffset.current)}>Retry</button></div>}
      {!auditLoading && !auditError && !audit.events.length && <p>No administrative activity found for this date range.</p>}
      {audit.events.length > 0 && <><div className="table-scroll" aria-busy={auditLoading}><table><thead><tr><th>Time (UTC)</th><th>Actor</th><th>Action</th><th>Target</th><th>Details</th></tr></thead><tbody>{audit.events.map(event => <tr key={event.event_id}><td>{event.created_at}</td><td>{event.actor_user_id} ({event.actor_role})</td><td>{event.action}</td><td>{event.entity_type} {event.entity_id}</td><td>{Object.keys(event.metadata || {}).length ? Object.entries(event.metadata).map(([key,value]) => `${key}: ${String(value)}`).join(" · ") : "—"}</td></tr>)}</tbody></table></div><div className="admin-audit-pagination"><span>{audit.total ? `${audit.offset + 1}–${Math.min(audit.offset + audit.events.length, audit.total)} of ${audit.total}` : "0 events"}</span><button className="secondary-button" disabled={auditLoading || audit.offset <= 0} onClick={() => loadAuditPage(Math.max(0, auditOffset.current - 10))}>Previous</button><button className="secondary-button" disabled={auditLoading || audit.offset + audit.events.length >= audit.total} onClick={() => loadAuditPage(auditOffset.current + 10)}>Next</button></div></>}
    </section>
  </section>;
}
