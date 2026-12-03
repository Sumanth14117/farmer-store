import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { createServer } from "vite";
import { JSDOM } from "jsdom";

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function json(body) {
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
}

function emptySummary(period) {
  return {
    period,
    range: { from: period === "all" ? null : "2026-11-01 00:00:00", to: "2026-12-04 00:00:00" },
    currency: "INR",
    totals: { orders: 0, salesValue: 0, units: 0, averageOrderValue: 0 },
    previous: period === "all" ? null : { from: "2026-10-01 00:00:00", to: "2026-11-01 00:00:00", totals: { orders: 0, salesValue: 0, units: 0, averageOrderValue: 0 } },
    change: period === "all" ? null : { orders: null, salesValue: null, units: null, averageOrderValue: null },
    activeProducts: 0,
    totalProducts: 0,
    bestSeller: null,
    excludedOrders: 0,
    malformedLines: 0,
    generatedAt: "2026-12-03T10:00:00.000Z",
  };
}

function summaryFor(period) {
  if (period === "90d") return emptySummary(period);
  if (period === "7d") {
    return {
      ...emptySummary(period),
      totals: { orders: 1, salesValue: 70, units: 2, averageOrderValue: 70 },
      bestSeller: { productId: 1, name: "M9 Apples", units: 2, salesValue: 70, orderCount: 1 },
      activeProducts: 1,
      totalProducts: 2,
      excludedOrders: 0,
    };
  }
  return {
    ...emptySummary(period),
    totals: { orders: 3, salesValue: 240, units: 10, averageOrderValue: 80 },
    previous: { from: "2026-10-01 00:00:00", to: "2026-11-01 00:00:00", totals: { orders: 1, salesValue: 100, units: 3, averageOrderValue: 100 } },
    change: { orders: 200, salesValue: 140, units: 233.3, averageOrderValue: -20 },
    activeProducts: 2,
    totalProducts: 3,
    bestSeller: { productId: 2, name: "M9 Corn", units: 5, salesValue: 150, orderCount: 2 },
    excludedOrders: 1,
    malformedLines: 2,
  };
}

function salesFor(period) {
  if (period === "90d") return { period, grain: "day", series: [], totals: { orders: 0, salesValue: 0, units: 0, averageOrderValue: 0 } };
  if (period === "7d") {
    return { period, grain: "day", series: [{ bucket: "2026-12-02", label: "02 Dec", salesValue: 70, units: 2, orders: 1 }], totals: { orders: 1, salesValue: 70, units: 2, averageOrderValue: 70 } };
  }
  // All-time responses are bucketed by month, as the real API reports.
  const monthly = period === "all";
  return {
    period,
    grain: monthly ? "month" : "day",
    series: monthly
      ? [
        { bucket: "2026-11", label: "Nov 2026", salesValue: 40, units: 2, orders: 1 },
        { bucket: "2026-12", label: "Dec 2026", salesValue: 200, units: 8, orders: 2 },
      ]
      : [
        { bucket: "2026-12-01", label: "01 Dec", salesValue: 100, units: 4, orders: 1 },
        { bucket: "2026-12-02", label: "02 Dec", salesValue: 140, units: 6, orders: 2 },
      ],
    totals: { orders: 3, salesValue: 240, units: 10, averageOrderValue: 80 },
  };
}

function ordersFor(period) {
  if (period === "90d") return { period, grain: "day", series: [], statuses: [], totals: { orders: 0, salesValue: 0, units: 0, averageOrderValue: 0 } };
  if (period === "7d") return { period, grain: "day", series: [{ bucket: "2026-12-02", label: "02 Dec", orders: 1, units: 2 }], statuses: [{ status: "Placed", key: "placed", count: 1 }], totals: { orders: 1, salesValue: 70, units: 2, averageOrderValue: 70 } };
  const monthly = period === "all";
  return {
    period,
    grain: monthly ? "month" : "day",
    series: monthly
      ? [
        { bucket: "2026-11", label: "Nov 2026", orders: 1, units: 2 },
        { bucket: "2026-12", label: "Dec 2026", orders: 2, units: 8 },
      ]
      : [
        { bucket: "2026-12-01", label: "01 Dec", orders: 1, units: 4 },
        { bucket: "2026-12-02", label: "02 Dec", orders: 2, units: 6 },
      ],
    statuses: [{ status: "Placed", key: "placed", count: 3 }, { status: "Cancelled", key: "canceled", count: 1 }],
    totals: { orders: 3, salesValue: 240, units: 10, averageOrderValue: 80 },
  };
}

function page(total, offset, limit) {
  const count = Math.max(0, Math.min(limit, total - offset));
  return {
    offset,
    limit,
    total,
    totalPages: total === 0 ? 0 : Math.ceil(total / limit),
    hasMore: total > 0 && offset + count < total,
    hasPrevious: total > 0 && offset > 0,
    showingFrom: count === 0 ? 0 : offset + 1,
    showingTo: count === 0 ? 0 : offset + count,
  };
}

function smallProductRows(period) {
  const rows = [
    { productId: 2, name: "M9 Corn", unit: "kg", units: 5, salesValue: 150, orderCount: 2, lastSoldAt: "2026-12-02 09:00:00", image: null, listing: { approval_status: "approved", available: true, quantity: 4, publicly_visible: true } },
    { productId: 1, name: "M9 Apples", unit: "kg", units: 3, salesValue: 60, orderCount: 2, lastSoldAt: "2026-12-01 09:00:00", image: null, listing: { approval_status: "approved", available: true, quantity: 5, publicly_visible: true } },
    { productId: 3, name: "M9 Idle Ginger", unit: "kg", units: 0, salesValue: 0, orderCount: 0, lastSoldAt: null, image: null, listing: { approval_status: "pending", available: true, quantity: 2, publicly_visible: false } },
  ];
  if (period === "7d") return rows.slice(1, 2);
  if (period === "90d") return [];
  return rows;
}

function orderRows(rows, sort) {
  const metric = row => (sort === "value" ? row.salesValue : sort === "orders" ? row.orderCount : row.units);
  const secondary = row => (sort === "value" ? row.units : row.units);
  return [...rows].sort((a, b) => metric(b) - metric(a) || secondary(b) - secondary(a) || a.name.localeCompare(b.name));
}

function productsFor(period, sort, limit = 25, offset = 0) {
  const rows = orderRows(smallProductRows(period), sort);
  return {
    period,
    sort,
    limit,
    offset,
    products: rows.slice(offset, offset + limit),
    charts: {
      byQuantity: rows.filter(row => row.units > 0).slice(0, 8).map(row => ({ productId: row.productId, name: row.name, units: row.units, salesValue: row.salesValue, orderCount: row.orderCount, archived: false })),
      byValue: [...rows].filter(row => row.salesValue > 0).sort((a, b) => b.salesValue - a.salesValue).slice(0, 8).map(row => ({ productId: row.productId, name: row.name, units: row.units, salesValue: row.salesValue, orderCount: row.orderCount, archived: false })),
    },
    totals: { units: 8, salesValue: 210, orderCount: 4, productsWithSales: 2, productsListed: rows.length },
    page: page(rows.length, offset, limit),
  };
}

function activityFor(period) {
  if (period === "90d") return { period, orders: [] };
  return {
    period,
    orders: [
      { orderId: 7, createdAt: "2026-12-02 09:00:00", status: "Placed", units: 3, salesValue: 60, itemCount: 2, eligible: true },
      { orderId: 8, createdAt: "2026-12-01 09:00:00", status: "Partially refunded", units: 4, salesValue: 80, itemCount: 1, eligible: false },
    ],
  };
}

async function setup(t, respond) {
  const dom = new JSDOM("<!doctype html><html><body><div id=\"root\"></div></body></html>", { url: "http://localhost/" });
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    fetch: globalThis.fetch,
    BroadcastChannel: globalThis.BroadcastChannel,
    ResizeObserver: globalThis.ResizeObserver,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.BroadcastChannel = undefined;
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  dom.window.ResizeObserver = globalThis.ResizeObserver;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push(String(url));
    return respond(String(url), options);
  };
  const vite = await createServer({ root: frontendRoot, server: { middlewareMode: true }, appType: "custom", logLevel: "silent" });
  const container = dom.window.document.getElementById("root");
  let root = null;
  t.after(async () => {
    // Unmount while the window still exists: React reads the event timestamp from it.
    try { if (root) act(() => root.unmount()); } catch { /* the window may already be torn down */ }
    await vite.close();
    dom.window.close();
    for (const [key, value] of Object.entries(previous)) globalThis[key] = value;
  });
  const { default: FarmerAnalytics } = await vite.ssrLoadModule("/src/FarmerAnalytics.jsx");
  const { MemoryRouter } = await import("react-router-dom");
  root = createRoot(container);
  const element = () => React.createElement(MemoryRouter, null, React.createElement(FarmerAnalytics));
  return { dom, container, root, calls, element };
}

function byText(container, text) {
  return [...container.querySelectorAll("button")].find(button => button.textContent.trim() === text);
}

function productRowsOf(container) {
  return container.querySelectorAll(".analytics-product-table tbody tr");
}

test("FarmerAnalytics renders five accessible charts with data tables, filters and empty states", async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { dom, container, root, calls, element } = await setup(t, async url => {
    await gate;
    const parsed = new URL(url);
    const period = parsed.searchParams.get("period") || "30d";
    const pathname = parsed.pathname;
    if (pathname.endsWith("/summary")) return json(summaryFor(period));
    if (pathname.endsWith("/sales")) return json(salesFor(period));
    if (pathname.endsWith("/orders")) return json(ordersFor(period));
    if (pathname.endsWith("/products")) {
      return json(productsFor(period, parsed.searchParams.get("sort") || "quantity", Number(parsed.searchParams.get("limit") || 25), Number(parsed.searchParams.get("offset") || 0)));
    }
    if (pathname.endsWith("/activity")) return json(activityFor(period));
    throw new Error(`unexpected analytics request ${url}`);
  });

  await act(async () => {
    root.render(element());
  });
  assert.match(container.textContent, /Loading your analytics/);
  assert.equal(container.querySelector("[aria-busy=\"true\"]") !== null, true);

  await act(async () => { release(); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });

  const text = container.textContent;
  assert.match(text, /Analytics and insights/);
  assert.match(text, /₹240\.00/, "summary sales value is rendered from the API");
  assert.match(text, /₹150\.00/);
  assert.match(text, /M9 Corn/);
  assert.match(text, /5 units/);
  assert.match(text, /\+140% vs previous period/);
  assert.match(text, /1 order was excluded from sales figures: cancelled, refunded, partially refunded, refund pending, payment failed, failed or voided\./);
  assert.match(text, /Cancelled, refunded, partially\s+refunded, refund pending, payment failed, failed and voided orders are excluded/);
  assert.match(text, /Order value, not verified payment/);
  assert.match(text, /totalling ₹240\.00/);
  assert.match(text, /3 total listings/, "the aggregate listing count is not described as live");

  // Every chart has a heading, a description and a collapsible data table that
  // contains the same underlying values.
  const tables = [...container.querySelectorAll("details.analytics-data-table")];
  assert.equal(tables.length, 5, "exactly five chart data tables");
  assert.deepEqual(tables.map(table => table.dataset.chartTable), ["sales", "orders", "top-products", "product-values", "statuses"]);
  for (const table of tables) {
    assert.ok(table.querySelector("summary"), "each table is collapsible through a summary");
    assert.match(table.querySelector("summary").textContent, /^View .+ as a table$/);
    assert.ok(table.querySelector("table"), "each table contains a table element");
  }

  const charts = [...container.querySelectorAll(".chart-area[role=\"img\"]")];
  assert.equal(charts.length, 5, "exactly five accessible chart regions");
  for (const chart of charts) {
    const nameId = chart.getAttribute("aria-labelledby");
    const descriptionId = chart.getAttribute("aria-describedby");
    assert.ok(nameId && descriptionId);
    const heading = container.querySelector(`#${nameId}`);
    const description = container.querySelector(`#${descriptionId}`);
    assert.ok(heading && heading.textContent.trim().length > 0, "each chart is named by its heading");
    assert.ok(description && description.textContent.trim().length > 10, "each chart has a meaningful description");
  }

  const tableFor = id => container.querySelector(`[data-chart-table="${id}"] table`);
  const salesTable = tableFor("sales");
  assert.equal(salesTable.querySelectorAll("tbody tr").length, 2);
  assert.match(salesTable.querySelector("tbody tr").textContent, /01 Dec/);
  assert.match(salesTable.querySelector("tbody tr").textContent, /₹100\.00/);
  assert.match(salesTable.querySelectorAll("tbody tr")[1].textContent, /₹140\.00/);

  // A daily window says so; all-time is bucketed by month and must not claim a
  // daily breakdown (checked again after switching to All time below).
  assert.match(container.querySelector('[data-chart-table="sales"] summary').textContent, /^View Daily sales value for last 30 days as a table$/);
  assert.match(container.querySelector('[data-chart-table="orders"] summary').textContent, /^View Daily eligible orders for last 30 days as a table$/);

  const ordersTable = tableFor("orders");
  assert.equal(ordersTable.querySelectorAll("tbody tr").length, 2);
  assert.match(ordersTable.querySelector("tbody tr").textContent, /1/);
  assert.match(ordersTable.textContent, /Eligible orders/);

  const topTable = tableFor("top-products");
  assert.equal(topTable.querySelectorAll("tbody tr").length, 2);
  assert.match(topTable.querySelector("tbody tr").textContent, /M9 Corn/);
  assert.match(topTable.querySelector("tbody tr").textContent, /5/);
  assert.match(topTable.querySelector("tbody tr").textContent, /₹150\.00/);

  const valueTable = tableFor("product-values");
  assert.match(valueTable.querySelector("tbody tr").textContent, /M9 Corn/);
  assert.match(valueTable.querySelector("tbody tr").textContent, /₹150\.00/);

  const statusTable = tableFor("statuses");
  assert.equal(statusTable.querySelectorAll("tbody tr").length, 2);
  assert.match(statusTable.querySelector("tbody tr").textContent, /Placed/);
  assert.match(statusTable.querySelector("tbody tr").textContent, /3/);
  assert.match(statusTable.textContent, /Cancelled/);

  // Product rows carry owner-side labels and honest pagination information.
  assert.equal(productRowsOf(container).length, 3, "products without sales are listed honestly");
  assert.match(text, /M9 Idle Ginger/);
  assert.match(text, /Live in the marketplace/);
  assert.match(text, /Pending approval/);
  assert.equal(text.includes("Live listing"), false, "no product claims marketplace visibility without the predicate");
  assert.match(text, /Showing 1–3 of 3 products/);
  assert.equal(byText(container, "Next").disabled, true, "a single page disables forward navigation");
  assert.equal(byText(container, "Previous").disabled, true);

  assert.match(text, /Order #7/);
  assert.match(text, /Excluded from sales figures/);
  assert.equal(calls.length, 5, "one request per endpoint on first load");
  assert.equal(calls.some(url => url.includes("limit=25") && url.includes("offset=0")), true);

  // Changing the period refetches every endpoint for that window.
  calls.length = 0;
  await act(async () => { byText(container, "Last 7 days").dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  assert.equal(calls.length, 5);
  assert.equal(calls.every(url => url.includes("period=7d")), true, "every request uses the selected period");
  assert.match(container.textContent, /₹70\.00/);
  assert.match(container.textContent, /No comparable previous period/, "a zero baseline is labelled instead of a fake percentage");
  assert.equal(byText(container, "Last 7 days").getAttribute("aria-pressed"), "true");
  assert.equal(byText(container, "Last 30 days").getAttribute("aria-pressed"), "false");
  assert.equal(container.querySelectorAll("details.analytics-data-table").length, 5, "the five data tables survive a period change");

  // Sorting is delegated to the API and re-renders the table only.
  calls.length = 0;
  const chartOrderBefore = [...container.querySelectorAll("[data-chart-table=\"top-products\"] tbody tr")].map(row => row.textContent);
  const select = container.querySelector(".analytics-sort select");
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, "value").set;
    setter.call(select, "value");
    select.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  assert.equal(calls.some(url => url.includes("sort=value")), true);
  assert.equal(select.value, "value");
  assert.equal(calls.some(url => url.includes("offset=0")), true, "changing the sort returns to the first page");
  const chartOrderAfter = [...container.querySelectorAll("[data-chart-table=\"top-products\"] tbody tr")].map(row => row.textContent);
  assert.deepEqual(chartOrderAfter, chartOrderBefore, "the quantity chart ignores the table sort");

  // All-time series are monthly, so both data-table captions must say monthly.
  await act(async () => { byText(container, "All time").dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  assert.match(container.querySelector('[data-chart-table="sales"] summary').textContent, /^View Monthly sales value for all time as a table$/);
  assert.match(container.querySelector('[data-chart-table="orders"] summary').textContent, /^View Monthly eligible orders for all time as a table$/);
  assert.match(tableFor("sales").textContent, /Nov 2026/, "the all-time table lists monthly buckets");

  // A period with no orders shows the empty state instead of fabricated charts.
  await act(async () => { byText(container, "Last 90 days").dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  assert.match(container.textContent, /No orders included your products/);
  assert.match(container.textContent, /No orders in this period/);
  assert.equal(container.querySelectorAll("details.analytics-data-table").length, 0, "no charts means no empty tables");
});

test("FarmerAnalytics keeps chart rankings independent of table sort and paginates the catalogue", async t => {
  const bulkNames = ["A", "B", "C", "D", "E", "F", "G", "H", "I"];
  const rows = [
    { productId: 1, name: "M9 Premium Saffron", unit: "kg", units: 1, salesValue: 1000, orderCount: 1, lastSoldAt: "2026-12-02 09:00:00", image: null, listing: { approval_status: "approved", available: true, quantity: 9, publicly_visible: true } },
    ...bulkNames.map((letter, index) => ({
      productId: 10 + index,
      name: `M9 Bulk ${letter}`,
      unit: "kg",
      units: 10,
      salesValue: 50,
      orderCount: 1,
      lastSoldAt: "2026-12-02 09:00:00",
      image: null,
      listing: { approval_status: "approved", available: true, quantity: 40, publicly_visible: true },
    })),
    { productId: 31, name: "M9 Pending Chilli", unit: "kg", units: 0, salesValue: 0, orderCount: 0, lastSoldAt: null, image: null, listing: { approval_status: "pending", available: true, quantity: 5, publicly_visible: false } },
    { productId: 32, name: "M9 Rejected Okra", unit: "kg", units: 0, salesValue: 0, orderCount: 0, lastSoldAt: null, image: null, listing: { approval_status: "rejected", available: true, quantity: 5, publicly_visible: false } },
    { productId: 33, name: "M9 Empty Corn", unit: "kg", units: 0, salesValue: 0, orderCount: 0, lastSoldAt: null, image: null, listing: { approval_status: "approved", available: true, quantity: 0, publicly_visible: false } },
    { productId: 34, name: "M9 Hidden Beans", unit: "kg", units: 0, salesValue: 0, orderCount: 0, lastSoldAt: null, image: null, listing: { approval_status: "approved", available: true, quantity: 5, publicly_visible: false } },
  ];
  for (let index = rows.length; index < 60; index += 1) {
    rows.push({
      productId: 100 + index,
      name: `M9 Zeta Filler ${String(index).padStart(2, "0")}`,
      unit: "kg",
      units: 0,
      salesValue: 0,
      orderCount: 0,
      lastSoldAt: null,
      image: null,
      listing: { approval_status: "approved", available: true, quantity: 5, publicly_visible: true },
    });
  }

  const { dom, container, root, calls, element } = await setup(t, async url => {
    const parsed = new URL(url);
    const period = parsed.searchParams.get("period") || "30d";
    const pathname = parsed.pathname;
    const sort = parsed.searchParams.get("sort") || "quantity";
    const limit = Number(parsed.searchParams.get("limit") || 25);
    const offset = Number(parsed.searchParams.get("offset") || 0);
    if (pathname.endsWith("/summary")) return json({ ...summaryFor(period), activeProducts: 10, totalProducts: 60 });
    if (pathname.endsWith("/sales")) return json(salesFor(period));
    if (pathname.endsWith("/orders")) return json(ordersFor(period));
    if (pathname.endsWith("/activity")) return json(activityFor(period));
    if (pathname.endsWith("/products")) {
      const ordered = orderRows(rows, sort);
      return json({
        period,
        sort,
        limit,
        offset,
        products: ordered.slice(offset, offset + limit),
        charts: {
          byQuantity: [...rows].filter(row => row.units > 0).sort((a, b) => b.units - a.units || b.salesValue - a.salesValue || a.name.localeCompare(b.name)).slice(0, 8)
            .map(row => ({ productId: row.productId, name: row.name, units: row.units, salesValue: row.salesValue, orderCount: row.orderCount, archived: false })),
          byValue: [...rows].filter(row => row.salesValue > 0).sort((a, b) => b.salesValue - a.salesValue || b.units - a.units || a.name.localeCompare(b.name)).slice(0, 8)
            .map(row => ({ productId: row.productId, name: row.name, units: row.units, salesValue: row.salesValue, orderCount: row.orderCount, archived: false })),
        },
        totals: { units: 91, salesValue: 1450, orderCount: 10, productsWithSales: 10, productsListed: 60 },
        page: page(60, offset, limit),
      });
    }
    throw new Error(`unexpected analytics request ${url}`);
  });

  await act(async () => { root.render(element()); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });

  const firstCellOf = id => container.querySelector(`[data-chart-table="${id}"] tbody tr`).textContent;
  assert.match(firstCellOf("top-products"), /M9 Bulk A/, "the quantity chart is ranked by units");
  assert.match(firstCellOf("product-values"), /M9 Premium Saffron/, "the value chart is ranked by sales value");
  assert.match(firstCellOf("product-values"), /₹1,000\.00/);
  assert.equal(container.querySelectorAll("[data-chart-table=\"top-products\"] tbody tr").length, 8);
  assert.equal(container.querySelectorAll("[data-chart-table=\"product-values\"] tbody tr").length, 8);

  // Pagination shows the subset explicitly and keeps totals independent of it.
  assert.match(container.textContent, /Showing 1–25 of 60 products/);
  assert.equal(productRowsOf(container).length, 25);
  assert.equal(byText(container, "Previous").disabled, true);
  assert.equal(byText(container, "Next").disabled, false);
  assert.match(container.textContent, /60 total listings/);

  // Listing labels distinguish owner-side state from real marketplace visibility.
  assert.match(container.textContent, /M9 Bulk ALive in the marketplace/);
  assert.match(container.textContent, /M9 Pending ChilliPending approval/);
  assert.match(container.textContent, /M9 Rejected OkraRejected/);
  assert.match(container.textContent, /M9 Empty CornOut of stock/);
  assert.match(container.textContent, /M9 Hidden BeansNot publicly visible/);

  const quantityChart = firstCellOf("top-products");
  const valueChart = firstCellOf("product-values");
  calls.length = 0;
  await act(async () => { byText(container, "Next").dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  assert.equal(calls.length, 5, "a page change refetches every endpoint once");
  assert.equal(calls.some(url => url.includes("offset=25")), true, "the next page requests the next offset");
  assert.match(container.textContent, /Showing 26–50 of 60 products/);
  assert.equal(productRowsOf(container).length, 25);
  assert.equal(byText(container, "Previous").disabled, false);
  assert.equal(byText(container, "Next").disabled, false);
  assert.equal(firstCellOf("top-products"), quantityChart, "paging does not reorder the quantity chart");
  assert.equal(firstCellOf("product-values"), valueChart, "paging does not reorder the value chart");

  // Sorting the table must not contaminate either chart ranking.
  const select = container.querySelector(".analytics-sort select");
  for (const value of ["value", "orders", "quantity"]) {
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, "value").set;
      setter.call(select, value);
      select.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    assert.equal(firstCellOf("top-products"), quantityChart, `sort=${value} must not reorder the quantity chart`);
    assert.equal(firstCellOf("product-values"), valueChart, `sort=${value} must not reorder the value chart`);
  }
  assert.match(productRowsOf(container)[0].textContent, /M9 Bulk A/, "the table itself is back on the quantity sort");
});

test("FarmerAnalytics reports a load failure and retries on demand", async t => {
  let failing = true;
  const { dom, container, root, element } = await setup(t, async url => {
    if (failing) throw new Error("Network unavailable");
    const parsed = new URL(url);
    const period = parsed.searchParams.get("period") || "30d";
    if (parsed.pathname.endsWith("/summary")) return json(summaryFor(period));
    if (parsed.pathname.endsWith("/sales")) return json(salesFor(period));
    if (parsed.pathname.endsWith("/orders")) return json(ordersFor(period));
    if (parsed.pathname.endsWith("/products")) return json(productsFor(period, "quantity"));
    return json(activityFor(period));
  });

  await act(async () => {
    root.render(element());
  });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  const alert = container.querySelector("[role=\"alert\"]");
  assert.ok(alert, "a failed load must surface an alert");
  assert.match(alert.textContent, /Network unavailable/);

  failing = false;
  await act(async () => { byText(container, "Try again").dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  assert.equal(container.querySelector("[role=\"alert\"]"), null);
  assert.match(container.textContent, /₹240\.00/);
});
