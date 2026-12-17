// Pure presentation helpers for the farmer analytics page. Every authoritative
// figure comes from the API; these functions only format, describe and rank what
// the server already calculated, so they can be unit tested without a DOM.
import { pluralize, pluralizeWord } from "./pluralize.js";

export const PERIOD_OPTIONS = Object.freeze([
  { value: "7d", label: "Last 7 days", short: "7 days" },
  { value: "30d", label: "Last 30 days", short: "30 days" },
  { value: "90d", label: "Last 90 days", short: "90 days" },
  { value: "all", label: "All time", short: "all time" },
]);

const MONTHS = Object.freeze(["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]);

export function periodLabel(period) {
  return PERIOD_OPTIONS.find(option => option.value === period)?.label || "Last 30 days";
}

export function formatNumber(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return "0";
  return number.toLocaleString("en-IN", { maximumFractionDigits: 0 });
}

export function formatCurrency(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return "₹0.00";
  return `₹${number.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function formatCompactCurrency(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return "₹0";
  if (Math.abs(number) < 1000) return `₹${Math.round(number)}`;
  return `₹${new Intl.NumberFormat("en-IN", { notation: "compact", maximumFractionDigits: 1 }).format(number)}`;
}

// A change is only rendered when the API supplied a baseline. `null` means the
// previous period had no sales (or the period has no comparison at all), so the
// UI must say so instead of showing a fabricated 0% or 100% jump.
export function formatPercentChange(change) {
  if (change === null || change === undefined) return null;
  const number = Number(change);
  if (!Number.isFinite(number)) return null;
  const rounded = Math.round(number * 10) / 10;
  return `${rounded > 0 ? "+" : ""}${rounded}%`;
}

export function changeTone(change) {
  if (change === null || change === undefined) return "none";
  const number = Number(change);
  if (!Number.isFinite(number) || number === 0) return "flat";
  return number > 0 ? "up" : "down";
}

export function describeChange(change, period, metric) {
  const percent = formatPercentChange(change);
  if (!percent) return `No comparable previous period for ${metric}.`;
  const direction = Number(change) >= 0 ? "up" : "down";
  return `${metric} ${direction} ${Math.abs(Math.round(Number(change) * 10) / 10)}% compared with the previous ${period === "all" ? "period" : `${period.replace("d", "")} days`}.`;
}

export function formatDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}/.test(value)) return "Unknown date";
  const [year, month, day] = value.slice(0, 10).split("-").map(Number);
  if (!year || !month || !day || month < 1 || month > 12) return "Unknown date";
  return `${day} ${MONTHS[month - 1]} ${year}`;
}

export function totalOfSeries(series, key) {
  if (!Array.isArray(series)) return 0;
  return series.reduce((sum, row) => sum + (Number(row?.[key]) || 0), 0);
}

export function peakOfSeries(series, key) {
  if (!Array.isArray(series) || series.length === 0) return null;
  let peak = null;
  for (const row of series) {
    const value = Number(row?.[key]) || 0;
    if (!peak || value > peak.value) peak = { label: row.label, bucket: row.bucket, value };
  }
  return peak;
}

export function describeSalesSeries(series) {
  const total = Math.round(totalOfSeries(series, "salesValue") * 100) / 100;
  const peak = peakOfSeries(series, "salesValue");
  if (!Array.isArray(series) || series.length === 0) return "No sales data points for this period.";
  if (total === 0) return `Sales value over ${series.length} intervals. No sales in this period.`;
  return `Sales value over ${series.length} intervals, totalling ${formatCurrency(total)}. The highest interval is ${peak.label} at ${formatCurrency(peak.value)}.`;
}

export function describeOrdersSeries(series) {
  const total = totalOfSeries(series, "orders");
  if (!Array.isArray(series) || series.length === 0) return "No order data points for this period.";
  return `Orders over ${series.length} intervals, totalling ${formatNumber(total)} eligible orders.`;
}

// Each chart metric has exactly one ordering function. Both rank a copy of the
// rows with their own comparator, so neither chart can inherit the product
// table's selected sort, and neither can reorder an array the other one holds.
export function rankByQuantity(products, limit = 8) {
  if (!Array.isArray(products)) return [];
  return products
    .filter(product => Number(product?.units) > 0)
    .sort((a, b) => (Number(b.units) || 0) - (Number(a.units) || 0)
      || (Number(b.salesValue) || 0) - (Number(a.salesValue) || 0)
      || String(a.name).localeCompare(String(b.name)))
    .slice(0, limit);
}

export function rankByValue(products, limit = 8) {
  if (!Array.isArray(products)) return [];
  return products
    .filter(product => Number(product?.salesValue) > 0)
    .sort((a, b) => (Number(b.salesValue) || 0) - (Number(a.salesValue) || 0)
      || (Number(b.units) || 0) - (Number(a.units) || 0)
      || String(a.name).localeCompare(String(b.name)))
    .slice(0, limit);
}

export function describeQuantityRanking(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return "No products sold in this period.";
  return `Ranked by units sold, led by ${rows[0].name} at ${formatNumber(rows[0].units)} units. ${pluralize(rows.length, "product")} shown.`;
}

export function describeValueRanking(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return "No product sales to compare in this period.";
  const total = Math.round(totalOfSeries(rows, "salesValue") * 100) / 100;
  return `Sales value by product, highest first, led by ${rows[0].name} at ${formatCurrency(rows[0].salesValue)}. ${formatCurrency(total)} across ${pluralize(rows.length, "product")}.`;
}

export function describeStatusRows(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return "No order statuses in this period.";
  return `Order statuses: ${rows.map(row => `${row.status}, ${formatNumber(row.count)} ${pluralizeWord(row.count, "order")}`).join("; ")}.`;
}

export function statusChartRows(statuses) {
  if (!Array.isArray(statuses)) return [];
  return statuses.map(row => ({
    status: row.status || "Unknown",
    label: row.status || "Unknown",
    count: Number(row.count) || 0,
  }));
}

// Owner-side listing state only. A product is described as live in the
// marketplace only when the API says the shared marketplace visibility predicate
// matched; approval + stock alone are not enough (farm status and category
// visibility also decide whether the storefront lists it).
export function listingLabel(product) {
  if (!product) return "Unknown listing";
  if (product.archived) return "Archived listing";
  const listing = product.listing || {};
  if (listing.publicly_visible) return "Live in the marketplace";
  if (listing.approval_status === "pending") return "Pending approval";
  if (listing.approval_status === "rejected") return "Rejected";
  if (listing.approval_status !== "approved") return `Listing ${listing.approval_status || "unavailable"}`;
  if (!(Number(listing.quantity) > 0)) return "Out of stock";
  if (!listing.available) return "Unavailable";
  return "Not publicly visible";
}

export function isEmptyPeriod(summary) {
  return !summary || Number(summary?.totals?.orders) === 0;
}

export function hasPreviousPeriod(summary) {
  return Boolean(summary?.previous);
}

// Kept intentionally identical to the backend ordering so the rendered order is
// predictable even before a re-fetch completes.
export function sortProductRows(rows, sort) {
  if (!Array.isArray(rows)) return [];
  const value = row => ({
    quantity: Number(row.units) || 0,
    value: Math.round((Number(row.salesValue) || 0) * 100),
    orders: Number(row.orderCount) || 0,
  }[sort] ?? 0);
  return [...rows].sort((a, b) => value(b) - value(a)
    || (Number(b.units) || 0) - (Number(a.units) || 0)
    || String(a.name).localeCompare(String(b.name)));
}

export const SORT_OPTIONS = Object.freeze([
  { value: "quantity", label: "Quantity sold" },
  { value: "value", label: "Sales value" },
  { value: "orders", label: "Order count" },
]);

export const PRODUCT_PAGE_SIZE = 25;
