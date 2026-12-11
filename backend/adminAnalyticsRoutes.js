const express = require("express");
const { all, get } = require("./sqlite");
const { requireAdmin } = require("./middleware");
const { statusKeySql, EXCLUDED_ORDER_STATUSES } = require("./farmerAnalytics");
const { safeMetadata } = require("./adminAudit");
const { currencyMinorUnits } = require("./orderLifecycle");

const MAX_RANGE_DAYS = 366;
const MAX_EXPORT_ROWS = 5000;
const INR_MINOR_UNITS = currencyMinorUnits("INR");
if (!Number.isInteger(INR_MINOR_UNITS) || INR_MINOR_UNITS < 0 || INR_MINOR_UNITS > 6) throw new Error("INR minor-unit precision is unavailable");
const INR_MINOR_FACTOR = 10 ** INR_MINOR_UNITS;
const DENIED = EXCLUDED_ORDER_STATUSES.map(() => "?").join(",");
const eligibleSql = alias => `${alias}.legacy=0 AND ${alias}.payment_status='paid' AND ${statusKeySql(alias)} NOT IN (${DENIED})`;
const ELIGIBLE = eligibleSql("o");
const REFUNDS = "(SELECT COALESCE(SUM(r.amount_minor),0) FROM payment_refund_events r WHERE r.order_id=o.id AND r.currency=o.currency)";
const ELIGIBLE_PARAMS = [...EXCLUDED_ORDER_STATUSES];

function parseDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const parsed = new Date(value + "T00:00:00.000Z");
  return Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value ? null : parsed;
}

function dateRange(query, now = new Date()) {
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const toValue = query.to === undefined ? today.toISOString().slice(0, 10) : query.to;
  const fromDefault = new Date(today);
  fromDefault.setUTCDate(fromDefault.getUTCDate() - 29);
  const fromValue = query.from === undefined ? fromDefault.toISOString().slice(0, 10) : query.from;
  const from = parseDate(fromValue);
  const to = parseDate(toValue);
  if (!from || !to || from > to) return null;
  const days = Math.floor((to - from) / 86400000) + 1;
  if (days > MAX_RANGE_DAYS) return null;
  const end = new Date(to);
  end.setUTCDate(end.getUTCDate() + 1);
  return {
    from: fromValue,
    to: toValue,
    start: fromValue + " 00:00:00",
    end: end.toISOString().slice(0, 10) + " 00:00:00",
  };
}

function csvCell(value) {
  let text = value === null || value === undefined ? "" : String(value);
  if (/^[\s]*[=+\-@]/.test(text)) text = "'" + text;
  return '"' + text.replace(/"/g, '""') + '"';
}

function toCsv(rows, columns) {
  return [columns.map(csvCell).join(","), ...rows.map((row) => columns.map((key) => csvCell(row[key])).join(","))].join("\r\n") + "\r\n";
}

function setCsv(res, name, rows, columns) {
  if (rows.length > MAX_EXPORT_ROWS) return res.status(413).json({ error: "Report exceeds the 5,000 row export limit. Narrow the date range." });
  res.set({
    "Content-Type": "text/csv; charset=utf-8",
    "Content-Disposition": 'attachment; filename="' + name + '"',
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
  });
  return res.send("\uFEFF" + toCsv(rows, columns));
}

function rangeWhere(alias, range) {
  return { sql: alias + ".created_at>=? AND " + alias + ".created_at<?", params: [range.start, range.end] };
}

async function revenueByCurrency(db, range) {
  const where = range ? "WHERE " + rangeWhere("o", range).sql : "";
  const rangeParams = range ? rangeWhere("o", range).params : [];
  const eligible = eligibleSql("ord");
  return all(db,
    "WITH ord AS (SELECT o.id,o.currency,o.total,o.payment_status,o.legacy,o.status,o.created_at," + REFUNDS + " AS refunded_minor FROM orders o " + where + ") " +
    "SELECT currency,SUM(CASE WHEN " + eligible + " THEN 1 ELSE 0 END) AS eligible_orders," +
    "ROUND(SUM(CASE WHEN " + eligible + " THEN MAX(0,CAST(ROUND(total*" + INR_MINOR_FACTOR + ") AS INTEGER)-refunded_minor) ELSE 0 END),0) AS net_minor," +
    "ROUND(SUM(CASE WHEN " + eligible + " THEN CAST(ROUND(total*" + INR_MINOR_FACTOR + ") AS INTEGER) ELSE 0 END),0) AS gross_minor," +
    "ROUND(SUM(CASE WHEN " + eligible + " THEN refunded_minor ELSE 0 END),0) AS refunded_minor " +
    "FROM ord WHERE currency='INR' GROUP BY currency ORDER BY currency", [...rangeParams, ...ELIGIBLE_PARAMS, ...ELIGIBLE_PARAMS, ...ELIGIBLE_PARAMS, ...ELIGIBLE_PARAMS]);
}

async function dashboardSummary(db, range) {
  const day = rangeWhere("o", range);
  const [customerCount, farmerCounts, productCounts, orderCounts, statusRows, currencyRows, pendingValue, revenueTrend, orderTrend, registrationTrend, categories, products, farmers, inventoryByCategory, unsoldProducts, repeat] = await Promise.all([
    get(db, "SELECT COUNT(*) AS total FROM users WHERE role='customer'"),
    all(db, "SELECT COALESCE(a.status,'no_application') AS status,COUNT(*) AS count FROM users u LEFT JOIN farmer_applications a ON a.user_id=u.id WHERE u.role='farmer' GROUP BY COALESCE(a.status,'no_application')"),
    get(db, "SELECT COUNT(*) AS total, SUM(CASE WHEN available=1 AND quantity>0 AND approval_status='approved' AND archived_at IS NULL THEN 1 ELSE 0 END) AS purchasable, SUM(CASE WHEN available=1 AND archived_at IS NULL THEN 1 ELSE 0 END) AS flagged_available, SUM(CASE WHEN available=0 AND archived_at IS NULL THEN 1 ELSE 0 END) AS unavailable, SUM(CASE WHEN quantity=0 AND archived_at IS NULL THEN 1 ELSE 0 END) AS sold_out FROM products WHERE archived_at IS NULL"),
    get(db, "SELECT COUNT(*) AS total,COALESCE(SUM(CASE WHEN currency='INR' THEN total ELSE 0 END),0) AS placed_value,SUM(CASE WHEN currency<>'INR' THEN 1 ELSE 0 END) AS unsupported_currency_orders FROM orders o WHERE " + day.sql, day.params),
    all(db, "SELECT " + statusKeySql("o") + " AS status,COUNT(*) AS count FROM orders o WHERE " + day.sql + " GROUP BY status ORDER BY count DESC", day.params),
    revenueByCurrency(db, range),
    get(db, "SELECT COUNT(*) AS count,COALESCE(SUM(total),0) AS value FROM orders o WHERE currency='INR' AND payment_status='pending' AND legacy=0 AND " + statusKeySql("o") + "='pending payment' AND " + day.sql, day.params),
    all(db, "SELECT substr(o.created_at,1,10) AS day,ROUND(SUM(MAX(0,CAST(ROUND(o.total*" + INR_MINOR_FACTOR + ") AS INTEGER)-" + REFUNDS + "))/" + INR_MINOR_FACTOR + ".0,2) AS net_revenue FROM orders o WHERE " + ELIGIBLE + " AND o.currency='INR' AND " + day.sql + " GROUP BY substr(o.created_at,1,10) ORDER BY day", [...ELIGIBLE_PARAMS, ...day.params]),
    all(db, "SELECT substr(created_at,1,10) AS day,COUNT(*) AS orders FROM orders o WHERE " + day.sql + " GROUP BY substr(created_at,1,10) ORDER BY day", day.params),
    all(db, "SELECT substr(created_at,1,10) AS day,COUNT(*) AS customers FROM users WHERE role='customer' AND " + rangeWhere("users", range).sql + " GROUP BY substr(created_at,1,10) ORDER BY day", rangeWhere("users", range).params),
    all(db, "WITH lines AS (SELECT p.category_id,COALESCE(c.name,'Uncategorized') AS category,CAST(ROUND(COALESCE(json_extract(li.value,'$.lineSubtotalMinor'),json_extract(li.value,'$.price')*COALESCE(json_extract(li.value,'$.qty'),json_extract(li.value,'$.quantity'),1)*" + INR_MINOR_FACTOR + ")-COALESCE(json_extract(li.value,'$.lineDiscountMinor'),0)) AS INTEGER) AS amount_minor,CAST(COALESCE(json_extract(li.value,'$.qty'),json_extract(li.value,'$.quantity'),1) AS INTEGER) AS units FROM orders o JOIN json_each(CASE WHEN json_valid(o.items) THEN o.items ELSE '[]' END) li JOIN products p ON p.id=CAST(COALESCE(json_extract(li.value,'$.productId'),json_extract(li.value,'$.id')) AS INTEGER) LEFT JOIN product_categories c ON c.id=p.category_id WHERE " + ELIGIBLE + " AND " + day.sql + " AND o.currency='INR') SELECT category,SUM(units) AS units,ROUND(SUM(amount_minor)/" + INR_MINOR_FACTOR + ".0,2) AS gross_line_value FROM lines GROUP BY category ORDER BY gross_line_value DESC", [...ELIGIBLE_PARAMS, ...day.params]),
    all(db, "WITH lines AS (SELECT p.id,p.name,COALESCE(c.name,'Uncategorized') AS category,CAST(COALESCE(json_extract(li.value,'$.qty'),json_extract(li.value,'$.quantity'),1) AS INTEGER) AS units,CAST(ROUND(COALESCE(json_extract(li.value,'$.lineSubtotalMinor'),json_extract(li.value,'$.price')*COALESCE(json_extract(li.value,'$.qty'),json_extract(li.value,'$.quantity'),1)*" + INR_MINOR_FACTOR + ")-COALESCE(json_extract(li.value,'$.lineDiscountMinor'),0)) AS INTEGER) AS amount_minor FROM orders o JOIN json_each(CASE WHEN json_valid(o.items) THEN o.items ELSE '[]' END) li JOIN products p ON p.id=CAST(COALESCE(json_extract(li.value,'$.productId'),json_extract(li.value,'$.id')) AS INTEGER) LEFT JOIN product_categories c ON c.id=p.category_id WHERE " + ELIGIBLE + " AND " + day.sql + " AND o.currency='INR') SELECT id,name,category,SUM(units) AS units,ROUND(SUM(amount_minor)/" + INR_MINOR_FACTOR + ".0,2) AS gross_line_value FROM lines GROUP BY id,name,category ORDER BY units DESC,gross_line_value DESC LIMIT 10", [...ELIGIBLE_PARAMS, ...day.params]),
    all(db, "WITH lines AS (SELECT o.id AS order_id,p.owner_user_id,CAST(COALESCE(json_extract(li.value,'$.qty'),json_extract(li.value,'$.quantity'),1) AS INTEGER) AS units,CAST(ROUND(COALESCE(json_extract(li.value,'$.lineSubtotalMinor'),json_extract(li.value,'$.price')*COALESCE(json_extract(li.value,'$.qty'),json_extract(li.value,'$.quantity'),1)*" + INR_MINOR_FACTOR + ")-COALESCE(json_extract(li.value,'$.lineDiscountMinor'),0)) AS INTEGER) AS amount_minor FROM orders o JOIN json_each(CASE WHEN json_valid(o.items) THEN o.items ELSE '[]' END) li JOIN products p ON p.id=CAST(COALESCE(json_extract(li.value,'$.productId'),json_extract(li.value,'$.id')) AS INTEGER) WHERE " + ELIGIBLE + " AND " + day.sql + " AND o.currency='INR' AND p.owner_user_id IS NOT NULL), sales AS (SELECT owner_user_id,COUNT(DISTINCT order_id) AS eligible_orders,SUM(units) AS units,SUM(amount_minor) AS amount_minor FROM lines GROUP BY owner_user_id), listings AS (SELECT owner_user_id,COUNT(*) AS listings,SUM(CASE WHEN available=1 AND quantity>0 AND approval_status='approved' AND archived_at IS NULL THEN 1 ELSE 0 END) AS available_listings FROM products WHERE archived_at IS NULL GROUP BY owner_user_id) SELECT u.id,COALESCE(a.farm_name,'Farmer') AS farm_name,COALESCE(listings.listings,0) AS listings,COALESCE(listings.available_listings,0) AS available_listings,sales.eligible_orders,COALESCE(sales.units,0) AS units,ROUND(COALESCE(sales.amount_minor,0)/" + INR_MINOR_FACTOR + ".0,2) AS gross_line_value FROM sales JOIN users u ON u.id=sales.owner_user_id AND u.role='farmer' LEFT JOIN farmer_applications a ON a.user_id=u.id LEFT JOIN listings ON listings.owner_user_id=u.id ORDER BY gross_line_value DESC LIMIT 10", [...ELIGIBLE_PARAMS, ...day.params]),
    all(db, "SELECT COALESCE(c.name,'Uncategorized') AS category,COUNT(*) AS products,SUM(CASE WHEN p.available=1 AND p.quantity>0 AND p.approval_status='approved' THEN 1 ELSE 0 END) AS purchasable,SUM(CASE WHEN p.available=0 THEN 1 ELSE 0 END) AS unavailable,SUM(CASE WHEN p.quantity=0 THEN 1 ELSE 0 END) AS sold_out FROM products p LEFT JOIN product_categories c ON c.id=p.category_id WHERE p.archived_at IS NULL GROUP BY category ORDER BY products DESC,category LIMIT 100"),
    all(db, "SELECT p.id,p.name,COALESCE(c.name,'Uncategorized') AS category FROM products p LEFT JOIN product_categories c ON c.id=p.category_id WHERE p.archived_at IS NULL AND NOT EXISTS (SELECT 1 FROM orders o JOIN json_each(CASE WHEN json_valid(o.items) THEN o.items ELSE '[]' END) li WHERE " + ELIGIBLE + " AND " + day.sql + " AND o.currency='INR' AND CAST(COALESCE(json_extract(li.value,'$.productId'),json_extract(li.value,'$.id')) AS INTEGER)=p.id) ORDER BY p.name COLLATE NOCASE,p.id LIMIT 10", [...ELIGIBLE_PARAMS, ...day.params]),
    get(db, "SELECT COUNT(*) AS repeat_customers FROM (SELECT o.user_id FROM orders o WHERE " + ELIGIBLE + " AND o.currency='INR' AND " + day.sql + " GROUP BY o.user_id HAVING COUNT(*)>1)", [...ELIGIBLE_PARAMS, ...day.params]),
  ]);

  const currency = Object.fromEntries(currencyRows.map((row) => [row.currency || "INR", {
    eligibleOrders: Number(row.eligible_orders || 0),
    grossCaptured: Number(row.gross_minor || 0) / INR_MINOR_FACTOR,
    refunded: Number(row.refunded_minor || 0) / INR_MINOR_FACTOR,
    netRealized: Number(row.net_minor || 0) / INR_MINOR_FACTOR,
  }]));
  const statusCounts = Object.fromEntries(statusRows.map((row) => [row.status, Number(row.count)]));
  const farmerApproval = Object.fromEntries(farmerCounts.map((row) => [row.status, Number(row.count)]));
  const inr = currency.INR || { eligibleOrders: 0, grossCaptured: 0, refunded: 0, netRealized: 0 };
  return {
    range: { from: range.from, to: range.to, timezone: "UTC" },
    overview: {
      customers: Number(customerCount.total || 0),
      farmers: Object.values(farmerApproval).reduce((sum, count) => sum + count, 0),
      farmerApproval,
      products: Number(productCounts.total || 0),
      purchasableProducts: Number(productCounts.purchasable || 0),
      flaggedAvailableProducts: Number(productCounts.flagged_available || 0),
      unavailableProducts: Number(productCounts.unavailable || 0),
      soldOutProducts: Number(productCounts.sold_out || 0),
      totalOrders: Number(orderCounts.total || 0),
      placedOrderValue: Number(orderCounts.placed_value || 0),
      unsupportedCurrencyOrders: Number(orderCounts.unsupported_currency_orders || 0),
      pendingPaymentOrders: Number(pendingValue.count || 0),
      pendingPaymentOrderValue: Number(pendingValue.value || 0),
      orderStatus: statusCounts,
      currencies: currency,
      inr: { eligibleOrders: inr.eligibleOrders, grossCaptured: inr.grossCaptured, refunds: inr.refunded, netRealizedRevenue: inr.netRealized, averageNetEligibleOrderValue: inr.eligibleOrders ? inr.netRealized / inr.eligibleOrders : 0 },
      repeatCustomers: Number(repeat.repeat_customers || 0),
    },
    trends: {
      revenue: revenueTrend,
      orders: orderTrend,
      customerRegistrations: registrationTrend,
    },
    categories,
    bestSellingProducts: products,
    farmerPerformance: farmers,
    inventoryByCategory,
    unsoldProducts,
  };
}

function createAdminAnalyticsRouter({ db, auth, now = () => new Date() }) {
  const router = express.Router();
  router.use((_req, res, next) => { res.set("Cache-Control", "no-store"); next(); });
  router.use(auth, requireAdmin);
  router.get("/summary", async (req, res) => {
    const range = dateRange(req.query, now());
    if (!range) return res.status(400).json({ error: "Use valid UTC dates with a range no longer than 366 days" });
    try { return res.json(await dashboardSummary(db, range)); }
    catch { return res.status(500).json({ error: "Unable to load admin analytics" }); }
  });
  router.get("/audit", async (req, res) => {
    const range = dateRange(req.query, now());
    const limit = req.query.limit === undefined ? 25 : Number(req.query.limit);
    const offset = req.query.offset === undefined ? 0 : Number(req.query.offset);
    const action = req.query.action === undefined ? "" : String(req.query.action);
    const entityType = req.query.entityType === undefined ? "" : String(req.query.entityType);
    if (!range || !Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isInteger(offset) || offset < 0 || offset > 100000 ||
        (action && !/^[a-z][a-z0-9_.-]{1,79}$/.test(action)) || (entityType && !/^[a-z][a-z0-9_.-]{1,39}$/.test(entityType))) {
      return res.status(400).json({ error: "Invalid audit filters or pagination" });
    }
    const filters = ["created_at>=?", "created_at<?"];
    const params = [range.start, range.end];
    if (action) { filters.push("action=?"); params.push(action); }
    if (entityType) { filters.push("entity_type=?"); params.push(entityType); }
    const where = filters.join(" AND ");
    try {
      const [events, count] = await Promise.all([
        all(db, "SELECT event_id,actor_user_id,actor_role,action,entity_type,entity_id,request_id,metadata_json,created_at FROM admin_activity_events WHERE " + where + " ORDER BY created_at DESC,id DESC LIMIT ? OFFSET ?", [...params, limit, offset]),
        get(db, "SELECT COUNT(*) AS total FROM admin_activity_events WHERE " + where, params),
      ]);
      return res.json({ events: events.map((event) => ({ ...event, metadata: safeMetadata(JSON.parse(event.metadata_json || "{}")), metadata_json: undefined })), total: Number(count.total), limit, offset, range: { from: range.from, to: range.to, timezone: "UTC" } });
    } catch { return res.status(500).json({ error: "Unable to load admin activity" }); }
  });
  router.get("/reports/:kind.csv", async (req, res) => {
    const range = dateRange(req.query, now());
    if (!range) return res.status(400).json({ error: "Use valid UTC dates with a range no longer than 366 days" });
    try {
      let rows, columns;
      if (req.params.kind === "sales") {
        rows = await all(db, "SELECT substr(o.created_at,1,10) AS date,o.currency,COUNT(*) AS eligible_orders,ROUND(SUM(CAST(ROUND(o.total*" + INR_MINOR_FACTOR + ") AS INTEGER))/" + INR_MINOR_FACTOR + ".0,2) AS gross_captured,ROUND(SUM(" + REFUNDS + ")/" + INR_MINOR_FACTOR + ".0,2) AS refunded,ROUND(SUM(MAX(0,CAST(ROUND(o.total*" + INR_MINOR_FACTOR + ") AS INTEGER)-" + REFUNDS + "))/" + INR_MINOR_FACTOR + ".0,2) AS net_realized FROM orders o WHERE " + ELIGIBLE + " AND o.currency='INR' AND " + rangeWhere("o", range).sql + " GROUP BY date,o.currency ORDER BY date,o.currency LIMIT ?", [...ELIGIBLE_PARAMS, ...rangeWhere("o", range).params, MAX_EXPORT_ROWS + 1]);
        columns = ["date", "currency", "eligible_orders", "gross_captured", "refunded", "net_realized"];
      } else if (req.params.kind === "orders") {
        rows = await all(db, "SELECT o.id AS order_id,o.created_at,o.status,o.payment_status,o.currency,o.total AS order_value,o.legacy FROM orders o WHERE " + rangeWhere("o", range).sql + " ORDER BY o.created_at DESC,o.id DESC LIMIT ?", [...rangeWhere("o", range).params, MAX_EXPORT_ROWS + 1]);
        columns = ["order_id", "created_at", "status", "payment_status", "currency", "order_value", "legacy"];
      } else if (req.params.kind === "farmers") {
        const date = rangeWhere("o", range);
        rows = await all(db, "WITH lines AS (SELECT o.id AS order_id,p.owner_user_id,CAST(COALESCE(json_extract(li.value,'$.qty'),json_extract(li.value,'$.quantity'),1) AS INTEGER) AS units,CAST(ROUND(COALESCE(json_extract(li.value,'$.lineSubtotalMinor'),json_extract(li.value,'$.price')*COALESCE(json_extract(li.value,'$.qty'),json_extract(li.value,'$.quantity'),1)*" + INR_MINOR_FACTOR + ")-COALESCE(json_extract(li.value,'$.lineDiscountMinor'),0)) AS INTEGER) AS amount_minor FROM orders o JOIN json_each(CASE WHEN json_valid(o.items) THEN o.items ELSE '[]' END) li JOIN products p ON p.id=CAST(COALESCE(json_extract(li.value,'$.productId'),json_extract(li.value,'$.id')) AS INTEGER) WHERE " + ELIGIBLE + " AND " + date.sql + " AND o.currency='INR' AND p.owner_user_id IS NOT NULL), sales AS (SELECT owner_user_id,COUNT(DISTINCT order_id) AS eligible_orders,SUM(units) AS units,SUM(amount_minor) AS amount_minor FROM lines GROUP BY owner_user_id), listings AS (SELECT owner_user_id,COUNT(*) AS listings,SUM(CASE WHEN available=1 AND quantity>0 AND approval_status='approved' AND archived_at IS NULL THEN 1 ELSE 0 END) AS available_listings FROM products WHERE archived_at IS NULL GROUP BY owner_user_id) SELECT u.id,COALESCE(a.farm_name,'Farmer') AS farm_name,COALESCE(a.status,'no_application') AS status,COALESCE(listings.listings,0) AS listings,COALESCE(listings.available_listings,0) AS available_listings,COALESCE(sales.eligible_orders,0) AS eligible_orders,COALESCE(sales.units,0) AS units,ROUND(COALESCE(sales.amount_minor,0)/" + INR_MINOR_FACTOR + ".0,2) AS eligible_line_sales_inr FROM users u LEFT JOIN farmer_applications a ON a.user_id=u.id LEFT JOIN listings ON listings.owner_user_id=u.id LEFT JOIN sales ON sales.owner_user_id=u.id WHERE u.role='farmer' ORDER BY eligible_line_sales_inr DESC,farm_name LIMIT ?", [...ELIGIBLE_PARAMS, ...date.params, MAX_EXPORT_ROWS + 1]);
        columns = ["id", "farm_name", "status", "listings", "available_listings", "eligible_orders", "units", "eligible_line_sales_inr"];
      } else if (req.params.kind === "inventory") {
        rows = await all(db, "SELECT p.id,p.name,COALESCE(c.name,'Uncategorized') AS category,p.quantity,p.reserved_quantity,p.available,p.approval_status,p.archived_at FROM products p LEFT JOIN product_categories c ON c.id=p.category_id WHERE p.archived_at IS NULL ORDER BY p.quantity ASC,p.id LIMIT ?", [MAX_EXPORT_ROWS + 1]);
        columns = ["id", "name", "category", "quantity", "reserved_quantity", "available", "approval_status", "archived_at"];
      } else if (req.params.kind === "audit") {
        rows = await all(db, "SELECT event_id,actor_user_id,actor_role,action,entity_type,entity_id,request_id,metadata_json,created_at FROM admin_activity_events WHERE created_at>=? AND created_at<? ORDER BY created_at DESC,id DESC LIMIT ?", [range.start, range.end, MAX_EXPORT_ROWS + 1]);
        for (const row of rows) { row.metadata_json = JSON.stringify(safeMetadata(JSON.parse(row.metadata_json || "{}"))); }
        columns = ["event_id", "actor_user_id", "actor_role", "action", "entity_type", "entity_id", "request_id", "metadata_json", "created_at"];
      } else return res.status(404).json({ error: "Unknown report type" });
      return setCsv(res, "farmer-store-" + req.params.kind + "-" + range.from + "-to-" + range.to + ".csv", rows, columns);
    } catch { return res.status(500).json({ error: "Unable to export admin report" }); }
  });
  return router;
}

module.exports = { createAdminAnalyticsRouter, dateRange, csvCell, toCsv, dashboardSummary, MAX_EXPORT_ROWS };
