import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import {
  getFarmerAnalyticsActivity,
  getFarmerAnalyticsOrders,
  getFarmerAnalyticsProducts,
  getFarmerAnalyticsSales,
  getFarmerAnalyticsSummary,
} from "./api";
import ProtectedProductImage from "./ProtectedProductImage";
import { pluralize, pluralizeWord } from "./pluralize.js";
import {
  PERIOD_OPTIONS,
  PRODUCT_PAGE_SIZE,
  SORT_OPTIONS,
  changeTone,
  describeChange,
  describeOrdersSeries,
  describeQuantityRanking,
  describeSalesSeries,
  describeStatusRows,
  describeValueRanking,
  formatCompactCurrency,
  formatCurrency,
  formatDate,
  formatNumber,
  formatPercentChange,
  isEmptyPeriod,
  listingLabel,
  periodLabel,
  rankByQuantity,
  rankByValue,
  statusChartRows,
} from "./analyticsModel";

const tooltipStyle = {
  backgroundColor: "var(--tooltip-background)",
  borderColor: "var(--border-default)",
  color: "var(--text-primary)",
};
const axisTick = { fill: "var(--chart-label)" };
const chartMargin = { top: 12, right: 16, left: 8, bottom: 8 };

function MetricCard({ metric, value, unit, note, change, period }) {
  const percent = formatPercentChange(change);
  return (
    <article className="stat-card analytics-metric">
      <span>{metric}</span>
      <strong>{value}</strong>
      {unit ? <small className="analytics-metric-unit">{unit}</small> : null}
      {note ? <small className="analytics-metric-note">{note}</small> : null}
      {change !== undefined && (
        <small className={`analytics-change analytics-change--${changeTone(change)}`}>
          {percent ? `${percent} vs previous period` : "No comparable previous period"}
          <span className="analytics-visually-hidden">{describeChange(change, period, metric)}</span>
        </small>
      )}
    </article>
  );
}

function Skeleton() {
  return (
    <div className="analytics-skeleton" role="status" aria-live="polite">
      <p className="page-state">Loading your analytics…</p>
      <div className="stats-grid analytics-metrics" aria-hidden="true">
        {[0, 1, 2, 3, 4, 5].map(index => <div key={index} className="analytics-skeleton-card" />)}
      </div>
      <div className="analytics-charts" aria-hidden="true">
        <div className="analytics-skeleton-chart" />
        <div className="analytics-skeleton-chart" />
      </div>
    </div>
  );
}

// Every chart is paired with a collapsible data table so the same values are
// available without reading an SVG. <details>/<summary> is keyboard operable and
// stays usable at mobile widths, where the shared table styles collapse rows.
function SeriesTable({ id, caption, rows, columns }) {
  const hasRows = Array.isArray(rows) && rows.length > 0;
  return (
    <details className="analytics-data-table" data-chart-table={id}>
      <summary>View {caption} as a table</summary>
      <div className="farmer-table-wrap">
        <table className="farmer-table">
          <caption className="analytics-visually-hidden">{caption}</caption>
          <thead><tr>{columns.map(column => <th key={column.key} scope="col">{column.label}</th>)}</tr></thead>
          <tbody>
            {hasRows ? rows.map((row, index) => (
              <tr key={`${row.label || row.bucket || row.name || row.status}-${index}`}>
                {columns.map(column => <td key={column.key} data-label={column.label}>{column.render ? column.render(row) : row[column.key]}</td>)}
              </tr>
            )) : (
              <tr><td colSpan={columns.length}>No data for this period.</td></tr>
            )}
          </tbody>
        </table>
      </div>
    </details>
  );
}

function ChartCard({ id, title, description, tableCaption, tableColumns, tableRows, wide, children }) {
  return (
    <article className={`chart-card${wide ? " analytics-chart-wide" : ""}`}>
      <h2 id={`analytics-chart-${id}`}>{title}</h2>
      <p id={`analytics-chart-${id}-description`} className="analytics-chart-description">{description}</p>
      <div className="chart-area" role="img" aria-labelledby={`analytics-chart-${id}`} aria-describedby={`analytics-chart-${id}-description`}>
        <ResponsiveContainer width="100%" height="100%">
          {children}
        </ResponsiveContainer>
      </div>
      <SeriesTable id={id} caption={tableCaption} rows={tableRows} columns={tableColumns} />
    </article>
  );
}

const EMPTY_CHARTS = Object.freeze({ byQuantity: [], byValue: [] });

export default function FarmerAnalytics() {
  const [period, setPeriod] = useState("30d");
  const [sort, setSort] = useState("quantity");
  const [offset, setOffset] = useState(0);
  const [data, setData] = useState(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    let active = true;
    async function load() {
      setBusy(true);
      setError("");
      try {
        const [summary, sales, orders, products, activity] = await Promise.all([
          getFarmerAnalyticsSummary(period),
          getFarmerAnalyticsSales(period),
          getFarmerAnalyticsOrders(period),
          getFarmerAnalyticsProducts(period, sort, PRODUCT_PAGE_SIZE, offset),
          getFarmerAnalyticsActivity(period),
        ]);
        if (active) setData({ summary, sales, orders, products, activity });
      } catch (requestError) {
        if (active) setError(requestError?.message || "Unable to load analytics");
      } finally {
        if (active) setBusy(false);
      }
    }
    load();
    return () => { active = false; };
  }, [period, sort, offset, reloadKey]);

  const summary = data?.summary;
  const salesSeries = data?.sales?.series || [];
  const orderSeries = data?.orders?.series || [];
  const statuses = useMemo(() => statusChartRows(data?.orders?.statuses), [data]);
  const products = useMemo(() => data?.products?.products || [], [data]);
  const productPage = data?.products?.page || { offset: 0, limit: PRODUCT_PAGE_SIZE, total: products.length, totalPages: 0, hasMore: false, hasPrevious: false, showingFrom: 0, showingTo: 0 };
  const charts = data?.products?.charts || EMPTY_CHARTS;
  // Chart order comes from the server's aggregates over every eligible product
  // and is re-derived here per metric only. The product table's sort can never
  // reorder a chart, and neither ranking mutates the array it received.
  const quantityLeaders = useMemo(() => rankByQuantity(charts.byQuantity), [charts]);
  const salesLeaders = useMemo(() => rankByValue(charts.byValue), [charts]);
  const activity = data?.activity?.orders || [];
  const empty = summary ? isEmptyPeriod(summary) : false;
  // All-time series are bucketed by month, so their table captions must say so
  // instead of claiming a daily breakdown.
  const salesGrainLabel = data?.sales?.grain === "month" ? "Monthly" : "Daily";
  const ordersGrainLabel = data?.orders?.grain === "month" ? "Monthly" : "Daily";
  const currentLabel = periodLabel(period);

  function selectPeriod(value) {
    setPeriod(value);
    setOffset(0);
  }

  function selectSort(value) {
    setSort(value);
    setOffset(0);
  }

  if (!data && busy) {
    return (
      <section className="content-page farmer-analytics" aria-busy="true">
        <p className="eyebrow">Your farm performance</p>
        <h1>Analytics and insights</h1>
        <Skeleton />
      </section>
    );
  }

  if (!data && error) {
    return (
      <section className="content-page farmer-analytics">
        <p className="eyebrow">Your farm performance</p>
        <h1>Analytics and insights</h1>
        <p className="state-error" role="alert">{error}</p>
        <button type="button" className="primary-button" onClick={() => setReloadKey(key => key + 1)}>Try again</button>
      </section>
    );
  }

  return (
    <section className="content-page farmer-analytics" aria-busy={busy ? "true" : "false"}>
      <p className="eyebrow">Your farm performance</p>
      <h1>Analytics and insights</h1>
      <p className="farmer-intro">
        Figures are calculated from the orders that contain your products. Sales value is the
        order value recorded at checkout, not verified payment. Cancelled, refunded, partially
        refunded, refund pending, payment failed, failed and voided orders are excluded.
      </p>

      <div className="analytics-toolbar">
        <div className="analytics-period" role="group" aria-label="Reporting period">
          {PERIOD_OPTIONS.map(option => (
            <button
              key={option.value}
              type="button"
              className="secondary-button analytics-period-button"
              aria-pressed={period === option.value ? "true" : "false"}
              onClick={() => selectPeriod(option.value)}
            >
              {option.label}
            </button>
          ))}
        </div>
        {busy && data ? <p className="analytics-updating" role="status">Updating figures…</p> : null}
      </div>

      {error && <p className="state-error" role="alert">{error} <button type="button" className="text-button" onClick={() => setReloadKey(key => key + 1)}>Retry</button></p>}

      {summary && (
        <>
          <div className="stats-grid analytics-metrics">
            <MetricCard metric="Orders" value={formatNumber(summary.totals.orders)} unit="eligible orders" change={summary.change?.orders} period={period} />
            <MetricCard metric="Sales value" value={formatCurrency(summary.totals.salesValue)} note="Order value, not verified payment" change={summary.change?.salesValue} period={period} />
            <MetricCard metric="Units sold" value={formatNumber(summary.totals.units)} unit="items" change={summary.change?.units} period={period} />
            <MetricCard metric="Average order value" value={formatCurrency(summary.totals.averageOrderValue)} change={summary.change?.averageOrderValue} period={period} />
            <MetricCard metric="Active products" value={formatNumber(summary.activeProducts)} unit={`${formatNumber(summary.totalProducts)} total listings`} note="Approved, available and in stock" />
            <article className="stat-card analytics-metric">
              <span>Best-selling product</span>
              <strong className="analytics-best-seller">{summary.bestSeller ? summary.bestSeller.name : "No sales yet"}</strong>
              <small className="analytics-metric-note">
                {summary.bestSeller ? `${formatNumber(summary.bestSeller.units)} units · ${formatCurrency(summary.bestSeller.salesValue)}` : "Ranked by units sold in this period"}
              </small>
            </article>
          </div>

          {summary.excludedOrders > 0 && (
            <p className="analytics-note" role="status">
              {formatNumber(summary.excludedOrders)} {summary.excludedOrders === 1 ? "order was" : "orders were"} excluded from sales figures:
              cancelled, refunded, partially refunded, refund pending, payment failed, failed or voided.
            </p>
          )}

          {empty ? (
            <p className="empty-state">
              No orders included your products in {currentLabel.toLowerCase()}. Once a customer buys one
              of your listings, sales figures, trends and product rankings appear here.
            </p>
          ) : (
            <div className="analytics-charts">
              <ChartCard
                id="sales"
                title="Sales value over time"
                description={describeSalesSeries(salesSeries)}
                tableCaption={`${salesGrainLabel} sales value for ${currentLabel.toLowerCase()}`}
                tableRows={salesSeries}
                tableColumns={[
                  { key: "label", label: "Period" },
                  { key: "salesValue", label: "Sales value", render: row => formatCurrency(row.salesValue) },
                  { key: "units", label: "Units", render: row => formatNumber(row.units) },
                ]}
              >
                <AreaChart data={salesSeries} margin={chartMargin}>
                  <CartesianGrid strokeDasharray="3 3" stroke="var(--chart-grid)" />
                  <XAxis dataKey="label" stroke="var(--chart-label)" tick={axisTick} minTickGap={16} />
                  <YAxis tickFormatter={formatCompactCurrency} stroke="var(--chart-label)" tick={axisTick} width={64} />
                  <Tooltip contentStyle={tooltipStyle} labelStyle={{ color: "var(--text-primary)" }} formatter={(value) => [formatCurrency(value), "Sales value"]} />
                  <Area type="monotone" dataKey="salesValue" name="Sales value" stroke="var(--chart-series-one)" fill="var(--chart-series-one)" fillOpacity={0.18} strokeWidth={2} />
                </AreaChart>
              </ChartCard>

              <ChartCard
                id="orders"
                title="Orders over time"
                description={describeOrdersSeries(orderSeries)}
                tableCaption={`${ordersGrainLabel} eligible orders for ${currentLabel.toLowerCase()}`}
                tableRows={orderSeries}
                tableColumns={[
                  { key: "label", label: "Period" },
                  { key: "orders", label: "Eligible orders", render: row => formatNumber(row.orders) },
                  { key: "units", label: "Units", render: row => formatNumber(row.units) },
                ]}
              >
                <BarChart data={orderSeries} margin={chartMargin}>
                  <CartesianGrid strokeDasharray="3 3" stroke="var(--chart-grid)" />
                  <XAxis dataKey="label" stroke="var(--chart-label)" tick={axisTick} minTickGap={16} />
                  <YAxis allowDecimals={false} stroke="var(--chart-label)" tick={axisTick} width={40} />
                  <Tooltip contentStyle={tooltipStyle} labelStyle={{ color: "var(--text-primary)" }} formatter={(value) => [formatNumber(value), "Eligible orders"]} />
                  <Bar dataKey="orders" name="Eligible orders" fill="var(--chart-series-two)" radius={[6, 6, 0, 0]} />
                </BarChart>
              </ChartCard>

              <ChartCard
                id="top-products"
                title="Top-selling products"
                description={describeQuantityRanking(quantityLeaders)}
                tableCaption="Top-selling products by units sold"
                tableRows={quantityLeaders}
                tableColumns={[
                  { key: "name", label: "Product" },
                  { key: "units", label: "Units", render: row => formatNumber(row.units) },
                  { key: "salesValue", label: "Sales value", render: row => formatCurrency(row.salesValue) },
                ]}
              >
                <BarChart data={quantityLeaders} layout="vertical" margin={{ top: 8, right: 16, left: 8, bottom: 8 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="var(--chart-grid)" />
                  <XAxis type="number" allowDecimals={false} stroke="var(--chart-label)" tick={axisTick} />
                  <YAxis type="category" dataKey="name" width={140} stroke="var(--chart-label)" tick={axisTick} />
                  <Tooltip contentStyle={tooltipStyle} labelStyle={{ color: "var(--text-primary)" }} formatter={(value) => [formatNumber(value), "Units sold"]} />
                  <Bar dataKey="units" name="Units sold" fill="var(--chart-series-one)" radius={[0, 6, 6, 0]} />
                </BarChart>
              </ChartCard>

              <ChartCard
                id="product-values"
                title="Product-wise sales value"
                description={describeValueRanking(salesLeaders)}
                tableCaption="Product-wise sales value"
                tableRows={salesLeaders}
                tableColumns={[
                  { key: "name", label: "Product" },
                  { key: "salesValue", label: "Sales value", render: row => formatCurrency(row.salesValue) },
                  { key: "units", label: "Units", render: row => formatNumber(row.units) },
                ]}
              >
                <BarChart data={salesLeaders} layout="vertical" margin={{ top: 8, right: 24, left: 8, bottom: 8 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="var(--chart-grid)" />
                  <XAxis type="number" tickFormatter={formatCompactCurrency} stroke="var(--chart-label)" tick={axisTick} />
                  <YAxis type="category" dataKey="name" width={140} stroke="var(--chart-label)" tick={axisTick} />
                  <Tooltip contentStyle={tooltipStyle} labelStyle={{ color: "var(--text-primary)" }} formatter={(value) => [formatCurrency(value), "Sales value"]} />
                  <Bar dataKey="salesValue" name="Sales value" fill="var(--chart-series-two)" radius={[0, 6, 6, 0]} />
                </BarChart>
              </ChartCard>

              <ChartCard
                id="statuses"
                wide
                title="Order status distribution"
                description={describeStatusRows(statuses)}
                tableCaption="Order status distribution"
                tableRows={statuses}
                tableColumns={[
                  { key: "status", label: "Status" },
                  { key: "count", label: "Orders", render: row => formatNumber(row.count) },
                ]}
              >
                <BarChart data={statuses} margin={chartMargin}>
                  <CartesianGrid strokeDasharray="3 3" stroke="var(--chart-grid)" />
                  <XAxis dataKey="status" stroke="var(--chart-label)" tick={axisTick} />
                  <YAxis allowDecimals={false} stroke="var(--chart-label)" tick={axisTick} width={40} />
                  <Tooltip contentStyle={tooltipStyle} labelStyle={{ color: "var(--text-primary)" }} formatter={(value) => [formatNumber(value), "Orders"]} />
                  <Bar dataKey="count" name="Orders" fill="var(--chart-series-one)" radius={[6, 6, 0, 0]} />
                </BarChart>
              </ChartCard>
            </div>
          )}

          <p className="analytics-footnote">
            All statuses recorded for orders containing your products are shown, including the orders
            excluded from sales figures above.
          </p>

          <section className="analytics-section" aria-labelledby="analytics-products-heading">
            <div className="section-heading">
              <div>
                <h2 id="analytics-products-heading">Product performance</h2>
                <p className="muted">Every non-archived listing is included. Listings with no sales in this period are shown with zero values.</p>
              </div>
              <label className="analytics-sort">Sort by
                <select value={sort} onChange={event => selectSort(event.target.value)}>
                  {SORT_OPTIONS.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
                </select>
              </label>
            </div>
            {productPage.total === 0 ? (
              <p className="empty-state">You have no listings yet. <Link to="/farmer/products">Add a product</Link> to start selling.</p>
            ) : (
              <>
                <div className="farmer-table-wrap">
                  <table className="farmer-table analytics-product-table">
                    <caption className="analytics-visually-hidden">Product performance for {currentLabel.toLowerCase()}</caption>
                    <thead>
                      <tr><th scope="col">Product</th><th scope="col">Units sold</th><th scope="col">Sales value</th><th scope="col">Orders</th><th scope="col">Last sale</th></tr>
                    </thead>
                    <tbody>
                      {products.map(product => (
                        <tr key={`${product.archived ? "archived" : "product"}-${product.productId}`}>
                          <td>
                            <div className="analytics-product">
                              {product.image
                                ? <ProtectedProductImage image={product.image} alt="" width="44" height="44" />
                                : <img src="/images/fallback.svg" alt="" width="44" height="44" />}
                              <span>
                                <strong>{product.name}</strong>
                                <small>{listingLabel(product)}</small>
                              </span>
                            </div>
                          </td>
                          <td data-label="Units sold">{formatNumber(product.units)}</td>
                          <td data-label="Sales value">{formatCurrency(product.salesValue)}</td>
                          <td data-label="Orders">{formatNumber(product.orderCount)}</td>
                          <td data-label="Last sale">{product.lastSoldAt ? formatDate(product.lastSoldAt) : "—"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <div className="analytics-pagination">
                  <p className="analytics-pagination-summary" aria-live="polite">
                    {productPage.showingTo > 0
                      ? `Showing ${formatNumber(productPage.showingFrom)}–${formatNumber(productPage.showingTo)} of ${formatNumber(productPage.total)} ${pluralizeWord(productPage.total, "product")}`
                      : `${pluralize(productPage.total, "product")} in total. This page is empty.`}
                  </p>
                  <div className="analytics-pagination-actions">
                    <button
                      type="button"
                      className="secondary-button"
                      disabled={!productPage.hasPrevious}
                      onClick={() => setOffset(current => Math.max(0, current - PRODUCT_PAGE_SIZE))}
                    >
                      Previous
                    </button>
                    <button
                      type="button"
                      className="secondary-button"
                      disabled={!productPage.hasMore}
                      onClick={() => setOffset(current => current + PRODUCT_PAGE_SIZE)}
                    >
                      Next
                    </button>
                  </div>
                </div>
              </>
            )}
          </section>

          <section className="analytics-section" aria-labelledby="analytics-activity-heading">
            <div className="section-heading">
              <div>
                <h2 id="analytics-activity-heading">Recent business activity</h2>
                <p className="muted">The latest orders containing your products. Customer details are not shown.</p>
              </div>
            </div>
            {activity.length === 0 ? (
              <p className="empty-state">No orders in this period.</p>
            ) : (
              <ol className="analytics-activity">
                {activity.map(order => (
                  <li key={order.orderId} className="analytics-activity-item">
                    <div>
                      <strong>Order #{order.orderId}</strong>
                      <small>{formatDate(order.createdAt)} · {formatNumber(order.itemCount)} of your {order.itemCount === 1 ? "line item" : "line items"}</small>
                    </div>
                    <span className={`status-pill ${order.eligible ? "" : "analytics-status-excluded"}`}>{order.status}</span>
                    <span>{formatNumber(order.units)} units</span>
                    <span>{formatCurrency(order.salesValue)}</span>
                    {!order.eligible && <small className="analytics-metric-note">Excluded from sales figures</small>}
                  </li>
                ))}
              </ol>
            )}
          </section>

          <p className="analytics-footnote">
            Sales value is the order value recorded when an order was placed. This application does
            not process or verify payments, so these figures are not confirmed revenue.
          </p>
        </>
      )}
    </section>
  );
}
