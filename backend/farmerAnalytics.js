const express = require("express");
const { all, get } = require("./sqlite");
const { requireRoles } = require("./middleware");
const { PUBLIC_PRODUCT_PREDICATE } = require("./productVisibility");

// ---------------------------------------------------------------------------
// M9 farmer analytics.
//
// Source of truth: the `orders` table created by checkout. Each order stores its
// line items as a JSON array (`orders.items`), each with the product id, the
// product name and unit price captured at purchase time, and the quantity.
// There is no order_items table and no payment or refund table in this schema.
//
// A farmer's figures are therefore derived by expanding `orders.items`, joining
// each line to `products` to attribute it to an owner, and summing only the
// lines that belong to the authenticated farmer. An order that mixes several
// farmers' products contributes only this farmer's lines, never the order total.
//
// MILESTONE 1 metric definitions (order lifecycle):
//
//   realised revenue / sales value / units / order counts in `totals`, the
//   series, rankings and charts count only orders that are ALL of:
//     * not legacy (created after migration 19 or by checkout under the new
//       lifecycle; pre-lifecycle orders have no trustworthy payment state),
//     * payment_status = 'paid',
//     * whose canonical status is not in the deny list below.
//
//   `orderCounts` breaks every order placed in the window (with at least one of
//   this farmer's lines) into pending payment / confirmed / fulfilled /
//   cancelled / expired / legacy / other, independent of payment, so unpaid and
//   abandoned orders stay visible without being presented as revenue.
//   `fulfilledSales` is the subset of realised revenue for fulfilled orders.
//   The status distribution on /orders is likewise a lifecycle view of all
//   orders, not a revenue figure.
//
// Order status is free text (new orders use pending_payment/confirmed/fulfilled/
// cancelled/expired; historical rows keep their original value such as 'Placed').
// Statuses are compared through one canonical key (underscores and every kind of
// whitespace folded to single spaces, trimmed, lower-cased, and `cancelled`
// merged into `canceled`) so `Placed`, `placed`, ` PLACED `, `partially_refunded`,
// `Partially  Refunded` and the two spellings of cancelled are one category each.
// The exclusion list below is a *deny* list: statuses known not to represent
// realised sales are removed, and a paid order in a future fulfilment status
// still counts. Statuses carry no refund amount, so a partially refunded order is
// excluded entirely rather than credited partially; `excludedOrders` reports how
// many orders in the window were not counted as realised (unpaid, legacy or in a
// denied status).
// ---------------------------------------------------------------------------

// Canonical keys, already normalised (lower case, single spaces, no underscores).
// `cancelled` and `canceled` are both listed: the canonical key maps the first
// onto the second, so the `cancelled` entry is unreachable by construction and is
// kept only so the deny list is complete if the alias mapping is ever changed.
const EXCLUDED_ORDER_STATUSES = Object.freeze([
  "cancelled",
  "canceled",
  "refunded",
  // Retained as a defensive canonical status for legacy/malformed order data.
  // In the current lifecycle, partial refunds do NOT set a distinct order
  // status: the order keeps payment_status='paid'/'confirmed' and the refund
  // amount is tracked in payment_refund_events. Financial calculations use
  // the refund ledger (see adminRoutes / net realized revenue), not this entry.
  "partially refunded",
  "refund pending",
  "payment failed",
  "failed",
  "voided",
]);

// Display labels for known statuses, keyed by canonical key. `cancelled` and
// `canceled` share the single label "Cancelled", so the chart can never show two
// rows reading the same thing. Unknown statuses fall back to a capitalised form
// of their canonical key, so no status is ever merged with a genuinely different
// one.
const STATUS_LABELS = Object.freeze({
  placed: "Placed",
  pending: "Pending",
  confirmed: "Confirmed",
  packed: "Packed",
  shipped: "Shipped",
  delivered: "Delivered",
  completed: "Completed",
  cancelled: "Cancelled",
  canceled: "Cancelled",
  refunded: "Refunded",
  "partially refunded": "Partially refunded",
  "refund pending": "Refund pending",
  "payment failed": "Payment failed",
  failed: "Failed",
  voided: "Voided",
});

// `orders.items` is a JSON array in current rows. A few legacy orders stored
// `{"items":[...]}`; both shapes are read, and malformed JSON is skipped instead
// of aborting the whole query.
function itemSource(alias) {
  return `CASE WHEN json_valid(${alias}.items) THEN
    CASE WHEN json_type(${alias}.items)='object' THEN json_extract(${alias}.items,'$.items') ELSE ${alias}.items END
    ELSE '[]' END`;
}

const PERIODS = Object.freeze({ "7d": 7, "30d": 30, "90d": 90, all: null });
const PRODUCT_SORTS = Object.freeze(["quantity", "value", "orders"]);
const PRODUCT_LIMIT_DEFAULT = 50;
const PRODUCT_LIMIT_MAX = 100;
const PRODUCT_OFFSET_MAX = 1000000;
const CHART_PRODUCT_LIMIT = 8;
const ACTIVITY_LIMIT_DEFAULT = 10;
const ACTIVITY_LIMIT_MAX = 20;
const MONTH_LABELS = Object.freeze(["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]);

// One canonical status key, produced identically in SQL and in JavaScript:
//
//   1. underscores become spaces             (`partially_refunded`)
//   2. every ASCII whitespace character becomes a space (tab, LF, VT, FF, CR)
//   3. leading and trailing spaces are trimmed
//   4. every internal run of spaces collapses to exactly one space
//   5. the result is lower-cased with ASCII rules, like SQLite's lower()
//   6. `cancelled` maps onto `canceled`, so the two spellings of the same status
//      cannot form two chart rows or two labels
//
// SQLite 3.52 has no regular-expression replacement, so step 4 cannot be a single
// function call. `replace(x,'  ',' ')` halves every run of spaces, and the
// recursive CTE below re-applies it *only while a doubled space still remains*.
// It therefore stops at the fixed point of the transformation rather than after a
// fixed number of passes: correctness does not depend on the length of the status,
// because each recursion strictly shortens a run and the recursion ends when no
// run can shrink further. Work is O(length) per value with O(log2 length)
// recursion steps (a 4,096-space run needs 12), so there is no length limit to
// enforce and no oversized value to special-case. statusKey() below performs the
// same six steps in JavaScript, using ASCII-only folding, trimming and lower-casing
// so it cannot disagree with SQLite on non-ASCII whitespace or letters.
const SQL_WHITESPACE_CHARACTERS = Object.freeze(["char(9)", "char(10)", "char(11)", "char(12)", "char(13)"]);
const STATUS_KEY_ALIASES = Object.freeze({ cancelled: "canceled" });

function foldSqlWhitespace(expression) {
  return SQL_WHITESPACE_CHARACTERS.reduce((sql, whitespace) => `replace(${sql},${whitespace},' ')`, expression);
}

// The fixpoint collapse. `ORDER BY pass DESC LIMIT 1` takes the last row, i.e. the
// value after the transformation stopped changing; `pass` is a plain INTEGER
// counter because a CTE row has no rowid to order by.
function canonicalStatusSql(alias) {
  const folded = foldSqlWhitespace(`replace(COALESCE(${alias}.status,''),'_',' ')`);
  return `(WITH RECURSIVE status_collapse(value, pass) AS (
      SELECT ${folded}, 0
      UNION ALL
      SELECT replace(value,'  ',' '), pass + 1
      FROM status_collapse WHERE instr(value,'  ') > 0
    )
    SELECT CASE lower(trim(value)) WHEN 'cancelled' THEN 'canceled' ELSE lower(trim(value)) END
    FROM status_collapse ORDER BY pass DESC LIMIT 1)`;
}

const STATUS_KEY = canonicalStatusSql;
// Every query reads the canonical key from the `keyed` CTE (carried through
// `expanded`, `raw_lines` and `items`), which computes it once per order rather
// than once per order line.
const ELIGIBLE_SQL = `i.status_key NOT IN (${EXCLUDED_ORDER_STATUSES.map(() => "?").join(", ")})`;
// Revenue eligibility: a denied status is excluded, and an order must also be a
// non-legacy, actually paid order. Literals (not parameters) keep every query's
// parameter order unchanged.
// Realised revenue is INR only. The project currently has no supported
// multi-currency conversion, so a non-INR paid order is reported as excluded
// rather than being added to an INR total.
const REALIZED_SQL = `(${ELIGIBLE_SQL} AND i.payment_status = 'paid' AND i.legacy = FALSE AND i.currency = 'INR')`;
const OWNED_LINE_SQL = `FROM items i JOIN products p ON p.id = i.product_id AND p.owner_user_id = ?`;

function pad(value) {
  return String(value).padStart(2, "0");
}
// SQLite CURRENT_TIMESTAMP stores UTC as "YYYY-MM-DD HH:MM:SS"; every boundary
// is produced in the same shape and UTC so string comparison is chronological.
function toSqlUtc(date) {
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`;
}
function startOfUtcDay(date) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}
function addUtcDays(date, days) {
  return new Date(date.getTime() + days * 86400000);
}
function dayKey(date) {
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
}
function monthKey(date) {
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}`;
}
function dayLabel(key) {
  const [, month, day] = key.split("-").map(Number);
  return `${pad(day)} ${MONTH_LABELS[month - 1]}`;
}
function monthLabel(key) {
  const [year, month] = key.split("-").map(Number);
  return `${MONTH_LABELS[month - 1]} ${year}`;
}

// Every analytics query shares one half-open window: [from, to) in UTC, where
// `to` is the start of the next UTC calendar day. The exclusive upper bound is
// what stops tomorrow's (or later) orders from inflating totals while being
// invisible in the daily buckets, and it still includes every order placed at
// any time during the current UTC day. All-time analytics uses the same upper
// bound with no lower bound.
function buildRange(period, now = new Date()) {
  if (!Object.prototype.hasOwnProperty.call(PERIODS, period)) return null;
  const days = PERIODS[period];
  const upperBound = toSqlUtc(addUtcDays(startOfUtcDay(now), 1));
  if (!days) {
    return { period, from: null, to: upperBound, previousFrom: null, previousTo: null, grain: "month", days: null };
  }
  const from = addUtcDays(startOfUtcDay(now), -(days - 1));
  return {
    period,
    from: toSqlUtc(from),
    to: upperBound,
    previousFrom: toSqlUtc(addUtcDays(from, -days)),
    previousTo: toSqlUtc(from),
    grain: "day",
    days,
  };
}

function rangeClause(range, column = "o.created_at") {
  const clauses = [];
  const params = [];
  if (range.from) {
    clauses.push(`${column} >= ?`);
    params.push(range.from);
  }
  if (range.to) {
    clauses.push(`${column} < ?`);
    params.push(range.to);
  }
  return { sql: clauses.length ? clauses.join(" AND ") : "1=1", params };
}

// Expands every order line in the window once. `keyed` canonicalises each order's
// status exactly once, `expanded` keeps the raw JSON quantity, `raw_lines`
// classifies it and `items` is the only table the aggregates read, so a malformed
// quantity can never reach units, sales value, rankings, status counts or order
// counts. A quantity must be a JSON number (`qty`, falling back to legacy
// `quantity`) that is integral and positive; zero, negative, fractional, string,
// missing and unparseable values are skipped instead of being clamped to one, so
// no sale is invented.
function lineItemsCte(range) {
  const window = rangeClause(range);
  return {
    sql: `WITH keyed AS (
      SELECT o.id AS order_id, o.created_at AS created_at, o.status AS status, o.items AS items,
        o.payment_status AS payment_status, o.legacy AS legacy, o.currency AS currency,
        ${STATUS_KEY("o")} AS status_key
      FROM orders o
      WHERE ${window.sql}
    ),
    expanded AS (
      SELECT k.order_id, k.created_at, k.status, k.status_key, k.payment_status, k.legacy, k.currency,
        CAST(json_extract(item.value,'$.productId') AS INTEGER) AS product_id,
        NULLIF(TRIM(CAST(json_extract(item.value,'$.name') AS TEXT)),'') AS item_name,
        (CASE WHEN json_type(item.value,'$.qty') IN ('integer','real') THEN json_extract(item.value,'$.qty')
              WHEN json_type(item.value,'$.quantity') IN ('integer','real') THEN json_extract(item.value,'$.quantity')
              ELSE NULL END) AS raw_qty,
        MAX(0, CAST(ROUND(COALESCE(json_extract(item.value,'$.price'), 0) * 100) AS INTEGER)) AS unit_paise
      FROM keyed k JOIN json_each(${itemSource("k")}) item
    ),
    raw_lines AS (
      SELECT order_id, created_at, status, status_key, payment_status, legacy, currency, product_id, item_name, unit_paise,
        CASE WHEN raw_qty = CAST(raw_qty AS INTEGER) AND raw_qty > 0 THEN CAST(raw_qty AS INTEGER) ELSE NULL END AS qty
      FROM expanded
    ),
    items AS (SELECT * FROM raw_lines WHERE qty IS NOT NULL)`,
    params: [...window.params],
  };
}

function eligibleParams() {
  return [...EXCLUDED_ORDER_STATUSES];
}

// Canonical status key shared by SQL grouping and JavaScript display mapping.
// The whitespace class, the trimming and the letter folding are all ASCII-only so
// they match the SQL expression exactly. `\s`, `String#trim()` and
// `String#toLowerCase()` are Unicode-aware and would treat U+00A0, U+2028 or
// `İ` differently from SQLite's `trim()`/`lower()`, silently splitting one status
// into two keys.
const STATUS_WHITESPACE = /[ \t\n\v\f\r]+/g;
const ASCII_SPACE_EDGES = /^ +| +$/g;
const ASCII_UPPER = /[A-Z]/g;

function statusKey(value) {
  const key = String(value ?? "")
    .replace(/_/g, " ")
    .replace(STATUS_WHITESPACE, " ")
    .replace(ASCII_SPACE_EDGES, "")
    .replace(ASCII_UPPER, letter => letter.toLowerCase());
  return STATUS_KEY_ALIASES[key] || key;
}

function statusLabel(value) {
  const key = statusKey(value);
  if (!key) return "Unknown";
  if (STATUS_LABELS[key]) return STATUS_LABELS[key];
  return key.charAt(0).toUpperCase() + key.slice(1);
}

function toPaise(value) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.round(number) : 0;
}
function fromPaise(value) {
  return Math.round(Number(value) || 0) / 100;
}

async function queryTotals(db, range, farmerId) {
  const cte = lineItemsCte(range);
  const row = await get(db, `${cte.sql}
    SELECT COUNT(DISTINCT i.order_id) AS orders,
      COALESCE(SUM(i.unit_paise * i.qty), 0) AS sales_paise,
      COALESCE(SUM(i.qty), 0) AS units
    ${OWNED_LINE_SQL}
    WHERE ${REALIZED_SQL}`,
  [...cte.params, farmerId, ...eligibleParams()]);
  const orders = Number(row?.orders) || 0;
  const salesPaise = toPaise(row?.sales_paise);
  return {
    orders,
    salesValue: fromPaise(salesPaise),
    units: Number(row?.units) || 0,
    averageOrderValue: orders > 0 ? Math.round(salesPaise / orders) / 100 : 0,
  };
}

// Lines that were skipped because their quantity was missing or not a positive
// whole number. Reported so a data-quality problem is visible instead of silent.
async function queryMalformedLines(db, range, farmerId) {
  const cte = lineItemsCte(range);
  // `raw_lines` keeps the skipped lines, which `items` deliberately drops.
  const row = await get(db, `${cte.sql}
    SELECT COUNT(*) AS malformed
    FROM raw_lines i JOIN products p ON p.id = i.product_id AND p.owner_user_id = ?
    WHERE ${REALIZED_SQL} AND i.qty IS NULL`,
  [...cte.params, farmerId, ...eligibleParams()]);
  return Number(row?.malformed) || 0;
}

// The snapshot name is taken from the most recent line: created_at has a fixed
// width, so MAX() over "created_at|name" is chronological rather than
// lexicographical and substr(...,21) recovers that line's name.
function latestSnapshotName(value) {
  const text = value === null || value === undefined ? "" : String(value);
  return text.length > 20 ? text.slice(20) : "";
}

function resolveProductName({ catalogName, archivedAt, latestSnapshot }) {
  // Active listings always show the current catalogue name; archived listings
  // fall back to the name captured on their most recent sale.
  if (catalogName && !archivedAt) return catalogName;
  const snapshot = latestSnapshotName(latestSnapshot);
  return snapshot || catalogName || "Archived listing";
}

async function queryExcludedOrders(db, range, farmerId) {
  const cte = lineItemsCte(range);
  const row = await get(db, `${cte.sql}
    SELECT COUNT(DISTINCT i.order_id) AS excluded
    ${OWNED_LINE_SQL}
    WHERE NOT (${REALIZED_SQL})`,
  [...cte.params, farmerId, ...eligibleParams()]);
  return Number(row?.excluded) || 0;
}

async function queryBestSeller(db, range, farmerId) {
  const cte = lineItemsCte(range);
  const row = await get(db, `${cte.sql}
    SELECT i.product_id AS productId,
      MAX(p.name) AS catalogName,
      MAX(p.archived_at) AS archivedAt,
      MAX(i.created_at || '|' || COALESCE(i.item_name,'')) AS latestSnapshot,
      COALESCE(SUM(i.qty), 0) AS units,
      COALESCE(SUM(i.unit_paise * i.qty), 0) AS sales_paise,
      COUNT(DISTINCT i.order_id) AS orderCount
    ${OWNED_LINE_SQL}
    WHERE ${REALIZED_SQL}
    GROUP BY i.product_id
    ORDER BY units DESC, sales_paise DESC, i.product_id ASC
    LIMIT 1`,
  [...cte.params, farmerId, ...eligibleParams()]);
  if (!row) return null;
  return {
    productId: Number(row.productId),
    name: resolveProductName({ catalogName: row.catalogName, archivedAt: row.archivedAt, latestSnapshot: row.latestSnapshot }),
    units: Number(row.units) || 0,
    salesValue: fromPaise(row.sales_paise),
    orderCount: Number(row.orderCount) || 0,
    archived: Boolean(row.archivedAt),
  };
}

// `total` is every non-archived listing (pending, rejected, unavailable and
// out-of-stock listings included); `active` is the narrower owner-side state
// approved + available + in stock. Neither is a claim of marketplace visibility.
async function queryProductCounts(db, farmerId) {
  const row = await get(db, `SELECT
      COUNT(*) AS total,
      COALESCE(SUM(CASE WHEN approval_status='approved' AND available=TRUE AND quantity>0 THEN 1 ELSE 0 END), 0) AS active
    FROM products WHERE owner_user_id = ? AND archived_at IS NULL`, [farmerId]);
  return { totalProducts: Number(row?.total) || 0, activeProducts: Number(row?.active) || 0 };
}

// Lifecycle view of every order placed in the window that includes at least one
// of this farmer's lines. Counts are order-level, so a mixed order counts once
// here and only this farmer's own lines feed revenue above. Nothing in this
// function treats an unpaid, cancelled, expired or legacy order as revenue.
async function queryLifecycle(db, range, farmerId) {
  const cte = lineItemsCte(range);
  const rows = await all(db, `${cte.sql}
    SELECT i.order_id AS orderId,
      MAX(i.status_key) AS status_key,
      MAX(i.payment_status) AS payment_status,
      MAX(i.legacy) AS legacy,
      MAX(i.currency) AS currency,
      COALESCE(SUM(i.qty), 0) AS units,
      COALESCE(SUM(i.unit_paise * i.qty), 0) AS sales_paise
    ${OWNED_LINE_SQL}
    GROUP BY i.order_id`,
  [...cte.params, farmerId]);
  const orderCounts = { placed: rows.length, pendingPayment: 0, confirmed: 0, fulfilled: 0, cancelled: 0, expired: 0, legacy: 0, other: 0 };
  const paymentCounts = { paid: 0, pending: 0, failed: 0, refunded: 0 };
  let fulfilledUnits = 0;
  let fulfilledPaise = 0;
  for (const row of rows) {
    const key = row.status_key;
    const legacy = Number(row.legacy) === 1;
    const paid = row.payment_status === "paid";
    if (Object.prototype.hasOwnProperty.call(paymentCounts, row.payment_status)) paymentCounts[row.payment_status] += 1;
    if (legacy) orderCounts.legacy += 1;
    else if (key === "pending payment") orderCounts.pendingPayment += 1;
    else if (key === "confirmed") orderCounts.confirmed += 1;
    else if (key === "fulfilled") orderCounts.fulfilled += 1;
    else if (key === "canceled") orderCounts.cancelled += 1;
    else if (key === "expired") orderCounts.expired += 1;
    else orderCounts.other += 1;
    if (paid && !legacy && row.currency === "INR" && key === "fulfilled") {
      fulfilledUnits += Number(row.units) || 0;
      fulfilledPaise += Number(row.sales_paise) || 0;
    }
  }
  return { orderCounts, paymentCounts, fulfilledSales: { units: fulfilledUnits, salesValue: fromPaise(fulfilledPaise) } };
}

function percentChange(current, previous) {
  // A percentage is only meaningful when the comparison period produced a
  // positive baseline. Zero or unknown baselines report null, never Infinity.
  if (!Number.isFinite(previous) || previous <= 0) return null;
  return Math.round(((current - previous) / previous) * 1000) / 10;
}

async function summary(db, farmerId, range) {
  const [totals, excludedOrders, bestSeller, counts, malformedLines, lifecycle] = await Promise.all([
    queryTotals(db, range, farmerId),
    queryExcludedOrders(db, range, farmerId),
    queryBestSeller(db, range, farmerId),
    queryProductCounts(db, farmerId),
    queryMalformedLines(db, range, farmerId),
    queryLifecycle(db, range, farmerId),
  ]);
  let previous = null;
  let change = null;
  if (range.previousFrom) {
    previous = await queryTotals(db, { from: range.previousFrom, to: range.previousTo }, farmerId);
    change = {
      orders: percentChange(totals.orders, previous.orders),
      salesValue: percentChange(totals.salesValue, previous.salesValue),
      units: percentChange(totals.units, previous.units),
      averageOrderValue: percentChange(totals.averageOrderValue, previous.averageOrderValue),
    };
  }
  return {
    period: range.period,
    range: { from: range.from, to: range.to },
    currency: "INR",
    totals,
    previous: previous ? { from: range.previousFrom, to: range.previousTo, totals: previous } : null,
    change,
    activeProducts: counts.activeProducts,
    totalProducts: counts.totalProducts,
    bestSeller,
    excludedOrders,
    malformedLines,
    orderCounts: lifecycle.orderCounts,
    paymentCounts: lifecycle.paymentCounts,
    fulfilledSales: lifecycle.fulfilledSales,
    generatedAt: new Date().toISOString(),
  };
}

function fillBuckets(grain, rows, range, now) {
  const byKey = new Map(rows.map(row => [row.bucket, row]));
  if (grain === "month") {
    const keys = rows.map(row => row.bucket).sort();
    if (keys.length === 0) return [];
    const first = keys[0];
    const [startYear, startMonth] = first.split("-").map(Number);
    const cursor = new Date(Date.UTC(startYear, startMonth - 1, 1));
    const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const out = [];
    while (cursor <= end && out.length < 600) {
      const key = monthKey(cursor);
      out.push({ bucket: key, label: monthLabel(key), salesValue: 0, units: 0, orders: 0, ...(byKey.get(key) || {}) });
      cursor.setUTCMonth(cursor.getUTCMonth() + 1);
    }
    return out;
  }
  const cursor = new Date(`${range.from.slice(0, 10)}T00:00:00.000Z`);
  const end = startOfUtcDay(now);
  const out = [];
  while (cursor <= end) {
    const key = dayKey(cursor);
    out.push({ bucket: key, label: dayLabel(key), salesValue: 0, units: 0, orders: 0, ...(byKey.get(key) || {}) });
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return out;
}

async function salesSeries(db, farmerId, range, now = new Date()) {
  const cte = lineItemsCte(range);
  const rows = await all(db, `${cte.sql}
    SELECT strftime('${range.grain === "month" ? "%Y-%m" : "%Y-%m-%d"}', i.created_at) AS bucket,
      COALESCE(SUM(i.unit_paise * i.qty), 0) AS sales_paise,
      COALESCE(SUM(i.qty), 0) AS units,
      COUNT(DISTINCT i.order_id) AS orders
    ${OWNED_LINE_SQL}
    WHERE ${REALIZED_SQL}
    GROUP BY bucket ORDER BY bucket ASC`,
  [...cte.params, farmerId, ...eligibleParams()]);
  const series = fillBuckets(range.grain, rows.map(row => ({
    bucket: row.bucket,
    salesValue: fromPaise(row.sales_paise),
    units: Number(row.units) || 0,
    orders: Number(row.orders) || 0,
  })), range, now);
  return { grain: range.grain, series };
}

async function orderSeries(db, farmerId, range, now = new Date()) {
  const cte = lineItemsCte(range);
  const [rows, statusRows] = await Promise.all([
    all(db, `${cte.sql}
      SELECT strftime('${range.grain === "month" ? "%Y-%m" : "%Y-%m-%d"}', i.created_at) AS bucket,
        COUNT(DISTINCT i.order_id) AS orders,
        COALESCE(SUM(i.qty), 0) AS units
      ${OWNED_LINE_SQL}
      WHERE ${REALIZED_SQL}
      GROUP BY bucket ORDER BY bucket ASC`,
    [...cte.params, farmerId, ...eligibleParams()]),
    // Group by the canonical status key only, so case, padding and
    // underscore variants cannot split one status into several chart rows.
    all(db, `${cte.sql}
      SELECT i.status_key AS status_key, COUNT(DISTINCT i.order_id) AS count
      ${OWNED_LINE_SQL}
      GROUP BY status_key
      ORDER BY count DESC, status_key ASC`,
    [...cte.params, farmerId]),
  ]);
  return {
    grain: range.grain,
    series: fillBuckets(range.grain, rows.map(row => ({
      bucket: row.bucket,
      orders: Number(row.orders) || 0,
      units: Number(row.units) || 0,
    })), range, now),
    statuses: statusRows.map(row => ({ status: statusLabel(row.status_key), key: statusKey(row.status_key), count: Number(row.count) || 0 })),
  };
}

function compareByName(a, b) {
  return a.name.localeCompare(b.name) || a.productId - b.productId;
}

// Independent chart orderings. Each sorts a copy of the rows with a comparator
// for its own metric, so neither chart can inherit the table's selected sort and
// no chart can mutate another's array.
function comparator(sort) {
  if (sort === "value") return (a, b) => b.salesValue - a.salesValue || b.units - a.units || compareByName(a, b);
  if (sort === "orders") return (a, b) => b.orderCount - a.orderCount || b.units - a.units || compareByName(a, b);
  return (a, b) => b.units - a.units || b.salesValue - a.salesValue || compareByName(a, b);
}

function chartRow(row) {
  return {
    productId: row.productId,
    name: row.name,
    units: row.units,
    salesValue: row.salesValue,
    orderCount: row.orderCount,
    archived: Boolean(row.archived),
  };
}

async function productPerformance(db, farmerId, range, { sort = "quantity", limit = PRODUCT_LIMIT_DEFAULT, offset = 0 } = {}) {
  const cte = lineItemsCte(range);
  const [catalog, sales, orderTotals] = await Promise.all([
    // The whole non-archived catalogue is aggregated (never just the visible
    // page), and the marketplace predicate is reused verbatim so a listing is
    // only described as publicly live when it really satisfies the same rules
    // the storefront applies.
    all(db, `SELECT p.id, p.name, p.unit, p.quantity, p.available, p.approval_status,
        im.storage_key AS image_storage_key, im.source_type AS image_source_type,
        pi.image_url AS image_url, pi.provider AS image_provider,
        CASE WHEN (${PUBLIC_PRODUCT_PREDICATE}) THEN 1 ELSE 0 END AS publicly_visible
      FROM products p
      LEFT JOIN users u ON u.id = p.owner_user_id
      LEFT JOIN farmer_applications a ON a.user_id = u.id
      LEFT JOIN product_images im ON im.id = p.primary_image_id AND im.product_id = p.id AND im.rights_status <> 'rejected'
      LEFT JOIN provider_images pi ON pi.id = p.primary_external_image_id AND pi.product_id = p.id
      WHERE p.owner_user_id = ? AND p.archived_at IS NULL
      ORDER BY p.name COLLATE NOCASE ASC, p.id ASC`, [farmerId]),
    all(db, `${cte.sql}
      SELECT i.product_id AS productId,
        MAX(p.name) AS catalogName,
        MAX(p.archived_at) AS archivedAt,
        MAX(i.created_at || '|' || COALESCE(i.item_name,'')) AS latestSnapshot,
        COALESCE(SUM(i.qty), 0) AS units,
        COALESCE(SUM(i.unit_paise * i.qty), 0) AS sales_paise,
        COUNT(DISTINCT i.order_id) AS orderCount,
        MAX(i.created_at) AS lastSoldAt
      ${OWNED_LINE_SQL}
      WHERE ${REALIZED_SQL}
      GROUP BY i.product_id`,
    [...cte.params, farmerId, ...eligibleParams()]),
    queryTotals(db, range, farmerId),
  ]);
  const salesById = new Map(sales.map(row => [Number(row.productId), row]));
  const rows = catalog.map(product => {
    const sold = salesById.get(Number(product.id));
    salesById.delete(Number(product.id));
    return {
      productId: Number(product.id),
      name: product.name,
      unit: product.unit,
      units: Number(sold?.units) || 0,
      salesValue: fromPaise(sold?.sales_paise),
      orderCount: Number(sold?.orderCount) || 0,
      lastSoldAt: sold?.lastSoldAt || null,
      image: product.image_storage_key ? { storage_key: product.image_storage_key, source_type: product.image_source_type || "upload" }
        : product.image_url ? { image_url: product.image_url, provider: product.image_provider || "pexels", source_type: "provider" }
        : null,
      listing: {
        approval_status: product.approval_status,
        available: Boolean(product.available),
        quantity: Number(product.quantity) || 0,
        publicly_visible: Number(product.publicly_visible) === 1,
      },
    };
  });
  // A sale can outlive the listing's visibility: archived products are excluded
  // from the active catalogue query above but still own their historical lines.
  // They are reported with the snapshot name captured on their most recent sale
  // and an `archived` marker, so the totals stay complete without implying the
  // listing is still for sale. A product row that was hard-deleted cannot be
  // attributed at all (no owner remains) and is therefore absent from every
  // farmer's figures.
  for (const [productId, sold] of salesById) {
    rows.push({
      productId,
      name: resolveProductName({ catalogName: sold.catalogName, archivedAt: sold.archivedAt, latestSnapshot: sold.latestSnapshot }),
      unit: "",
      units: Number(sold.units) || 0,
      salesValue: fromPaise(sold.sales_paise),
      orderCount: Number(sold.orderCount) || 0,
      lastSoldAt: sold.lastSoldAt || null,
      image: null,
      archived: true,
      listing: null,
    });
  }

  // Chart aggregates are computed from every eligible product, independent of
  // the table's sort, limit and offset.
  const quantityRanked = [...rows].filter(row => row.units > 0).sort(comparator("quantity")).slice(0, CHART_PRODUCT_LIMIT).map(chartRow);
  const valueRanked = [...rows].filter(row => row.salesValue > 0).sort(comparator("value")).slice(0, CHART_PRODUCT_LIMIT).map(chartRow);

  const sortedRows = [...rows].sort(comparator(sort));
  const totals = sortedRows.reduce((acc, row) => ({
    units: acc.units + row.units,
    salesValue: Math.round((acc.salesValue + row.salesValue) * 100) / 100,
  }), { units: 0, salesValue: 0 });
  totals.orderCount = orderTotals.orders;
  totals.productsWithSales = sortedRows.filter(row => row.orderCount > 0).length;
  totals.productsListed = catalog.length;

  const total = sortedRows.length;
  const pageRows = sortedRows.slice(offset, offset + limit);
  // An empty page reports the empty range 0–0 rather than an inverted one
  // (`offset + 1` to `offset`), so the displayed subset never claims rows that
  // do not exist. This covers offset === total and offset > total as well.
  const pageIsEmpty = pageRows.length === 0;
  return {
    sort,
    limit,
    offset,
    products: pageRows,
    charts: { byQuantity: quantityRanked, byValue: valueRanked },
    totals,
    page: {
      offset,
      limit,
      total,
      totalPages: total === 0 ? 0 : Math.ceil(total / limit),
      // An empty collection has no page to move between, whatever offset was
      // requested: there is neither a previous nor a next page, and the subset is
      // the empty range 0–0.
      hasMore: total > 0 && offset + pageRows.length < total,
      hasPrevious: total > 0 && offset > 0,
      showingFrom: pageIsEmpty ? 0 : offset + 1,
      showingTo: pageIsEmpty ? 0 : offset + pageRows.length,
    },
  };
}

async function recentActivity(db, farmerId, range, limit = ACTIVITY_LIMIT_DEFAULT) {
  const cte = lineItemsCte(range);
  const rows = await all(db, `${cte.sql}
    SELECT i.order_id AS orderId,
      MIN(i.created_at) AS createdAt,
      MAX(i.status_key) AS status,
      COUNT(*) AS lineCount,
      COALESCE(SUM(i.qty), 0) AS units,
      COALESCE(SUM(i.unit_paise * i.qty), 0) AS sales_paise,
      MAX(CASE WHEN ${REALIZED_SQL} THEN 1 ELSE 0 END) AS eligible
    ${OWNED_LINE_SQL}
    GROUP BY i.order_id
    ORDER BY createdAt DESC, i.order_id DESC
    LIMIT ?`,
  [...cte.params, ...eligibleParams(), farmerId, limit]);
  return {
    orders: rows.map(row => ({
      orderId: Number(row.orderId),
      createdAt: row.createdAt,
      status: statusLabel(row.status),
      units: Number(row.units) || 0,
      salesValue: fromPaise(row.sales_paise),
      itemCount: Number(row.lineCount) || 0,
      eligible: Number(row.eligible) === 1,
    })),
  };
}

function badRequest(message) {
  return Object.assign(new Error(message), { status: 400, publicMessage: message });
}

function parsePeriod(query) {
  const raw = query.period === undefined ? "30d" : String(query.period);
  if (!Object.prototype.hasOwnProperty.call(PERIODS, raw)) throw badRequest("period must be one of 7d, 30d, 90d, all");
  return raw;
}
function parseSort(query) {
  const raw = query.sort === undefined ? "quantity" : String(query.sort);
  if (!PRODUCT_SORTS.includes(raw)) throw badRequest("sort must be one of quantity, value, orders");
  return raw;
}
function parseLimit(query, fallback, max) {
  if (query.limit === undefined) return fallback;
  const raw = String(query.limit);
  if (!/^\d+$/.test(raw)) throw badRequest("limit must be a whole number");
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > max) throw badRequest(`limit must be between 1 and ${max}`);
  return value;
}
function parseOffset(query) {
  if (query.offset === undefined) return 0;
  const raw = String(query.offset);
  if (!/^\d+$/.test(raw)) throw badRequest("offset must be a whole number");
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value > PRODUCT_OFFSET_MAX) throw badRequest(`offset must be between 0 and ${PRODUCT_OFFSET_MAX}`);
  return value;
}

function createFarmerAnalyticsRouter({ db, auth, analyticsLimit, now = () => new Date() }) {
  const router = express.Router();
  // `Cache-Control: no-store` is set before authentication and rate limiting, so
  // an anonymous 401, a customer or admin 403 and a 429 are uncacheable too — not
  // only a successful 200. This middleware is scoped to the router's own mount
  // point (`/api/farmer/analytics`), which is the narrowest scope that still
  // covers every response the five endpoints can produce.
  router.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });
  // Every route then authenticates, then requires the farmer role. The farmer
  // identity always comes from the server-side session; no route reads a
  // farmer, owner or user id from the query string or body. The optional
  // limiter runs after authentication so it is keyed by farmer id.
  router.use(auth, requireRoles("farmer"));
  if (analyticsLimit) router.use(analyticsLimit);

  function handler(work) {
    return async (req, res) => {
      try {
        const period = parsePeriod(req.query);
        const result = await work(req, period);
        return res.json(result);
      } catch (error) {
        if (error.status) return res.status(error.status).json({ error: error.publicMessage });
        return res.status(500).json({ error: "Unable to load analytics" });
      }
    };
  }

  router.get("/summary", handler(async (req, period) => {
    const range = buildRange(period, now());
    return summary(db, req.user.id, range);
  }));

  router.get("/sales", handler(async (req, period) => {
    const range = buildRange(period, now());
    const [totals, series] = await Promise.all([queryTotals(db, range, req.user.id), salesSeries(db, req.user.id, range, now())]);
    return { period, range: { from: range.from, to: range.to }, currency: "INR", totals, ...series };
  }));

  router.get("/orders", handler(async (req, period) => {
    const range = buildRange(period, now());
    const [totals, data, lifecycle] = await Promise.all([
      queryTotals(db, range, req.user.id),
      orderSeries(db, req.user.id, range, now()),
      queryLifecycle(db, range, req.user.id),
    ]);
    return { period, range: { from: range.from, to: range.to }, totals, ...data, orderCounts: lifecycle.orderCounts, paymentCounts: lifecycle.paymentCounts };
  }));

  router.get("/products", handler(async (req, period) => {
    const range = buildRange(period, now());
    const sort = parseSort(req.query);
    const limit = parseLimit(req.query, PRODUCT_LIMIT_DEFAULT, PRODUCT_LIMIT_MAX);
    const offset = parseOffset(req.query);
    return { period, range: { from: range.from, to: range.to }, ...(await productPerformance(db, req.user.id, range, { sort, limit, offset })) };
  }));

  router.get("/activity", handler(async (req, period) => {
    const range = buildRange(period, now());
    const limit = parseLimit(req.query, ACTIVITY_LIMIT_DEFAULT, ACTIVITY_LIMIT_MAX);
    return { period, range: { from: range.from, to: range.to }, ...(await recentActivity(db, req.user.id, range, limit)) };
  }));

  return router;
}

module.exports = {
  createFarmerAnalyticsRouter,
  buildRange,
  summary,
  productPerformance,
  recentActivity,
  salesSeries,
  orderSeries,
  queryTotals,
  percentChange,
  statusKey,
  statusKeySql: canonicalStatusSql,
  statusLabel,
  resolveProductName,
  EXCLUDED_ORDER_STATUSES,
  PERIODS,
  PRODUCT_SORTS,
  PRODUCT_LIMIT_MAX,
  PRODUCT_OFFSET_MAX,
  ACTIVITY_LIMIT_MAX,
};
