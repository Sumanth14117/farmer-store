import test from "node:test";
import assert from "node:assert/strict";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { createServer } from "vite";
import { JSDOM } from "jsdom";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const json = body => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
const summary = {
  range: { from: "2026-12-01", to: "2026-12-02", timezone: "UTC" },
  overview: { customers: 4, farmers: 2, farmerApproval: { approved: 1, pending: 1 }, products: 5, purchasableProducts: 3, unavailableProducts: 1, soldOutProducts: 1, totalOrders: 2, placedOrderValue: 150, pendingPaymentOrders: 1, pendingPaymentOrderValue: 50, orderStatus: { confirmed: 1, pending_payment: 1 }, currencies: { INR: { eligibleOrders: 1, grossCaptured: 100, refunded: 0, netRealized: 100 } }, inr: { eligibleOrders: 1, grossCaptured: 100, refunds: 0, netRealizedRevenue: 100, averageNetEligibleOrderValue: 100 }, repeatCustomers: 0 },
  trends: { revenue: [{ day: "2026-12-01", net_revenue: 100 }], orders: [{ day: "2026-12-01", orders: 2 }], customerRegistrations: [{ day: "2026-12-01", customers: 1 }] },
  categories: [{ category: "Grains", units: 2, gross_line_value: 100 }],
  bestSellingProducts: [{ id: 1, name: "Ragi", category: "Grains", units: 2, gross_line_value: 100 }],
  farmerPerformance: [{ id: 9, farm_name: "Green Farm", eligible_orders: 2, listings: 3, available_listings: 2, units: 2, gross_line_value: 100 }],
  inventoryByCategory: [{ category: "Grains", products: 3, purchasable: 2, unavailable: 0, sold_out: 1 }],
  unsoldProducts: [],
};
const activity = { events: [{ event_id: "event-1", actor_user_id: 7, actor_role: "admin", action: "product.approved", entity_type: "product", entity_id: "1", metadata: { to_status: "approved" }, created_at: "2026-12-02 10:00:00" }], total: 21, limit: 10, offset: 0 };

async function setup(t, responseFor) {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost/" });
  const previous = { window: globalThis.window, document: globalThis.document, fetch: globalThis.fetch, BroadcastChannel: globalThis.BroadcastChannel, ResizeObserver: globalThis.ResizeObserver, IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT };
  globalThis.window = dom.window; globalThis.document = dom.window.document; globalThis.BroadcastChannel = undefined; globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  dom.window.HTMLElement.prototype.getBoundingClientRect = function () { return { width: 800, height: 280, top: 0, left: 0, right: 800, bottom: 280, x: 0, y: 0, toJSON() { return {}; } }; };
  dom.window.HTMLAnchorElement.prototype.click = function () {};
  globalThis.ResizeObserver = class { constructor(callback) { this.callback = callback; } observe(target) { this.callback([{ target, contentRect: { width: 800, height: 280 } }]); } unobserve() {} disconnect() {} }; dom.window.ResizeObserver = globalThis.ResizeObserver;
  const calls = [];
  globalThis.fetch = async (url, options) => { calls.push({ url: String(url), options }); return responseFor(String(url), options); };
  const vite = await createServer({ root: frontendRoot, configFile: false, esbuild: { jsx: "automatic" }, resolve: { alias: { recharts: path.join(frontendRoot, "test/m20RechartsStub.jsx") } }, cacheDir: path.join(os.tmpdir(), `farmer-m20-vite-${Math.random().toString(36).slice(2)}`), server: { middlewareMode: true }, appType: "custom", logLevel: "silent" });
  const container = dom.window.document.getElementById("root");
  let root;
  t.after(async () => { try { if (root) act(() => root.unmount()); } catch { /* Window may be torn down by a failed render. */ } await vite.close(); dom.window.close(); for (const [key, value] of Object.entries(previous)) globalThis[key] = value; });
  const [{ default: Dashboard }, api, { MemoryRouter }] = await Promise.all([vite.ssrLoadModule("/src/Dashboard.jsx"), vite.ssrLoadModule("/src/api.js"), import("react-router-dom")]);
  api.setAccessToken("admin-test-token", { broadcast: false });
  root = createRoot(container);
  return { dom, container, root, calls, api, Dashboard, MemoryRouter };
}

const flush = async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); };

test("M20 dashboard renders API metrics, charts, activity pagination and authenticated exports", async t => {
  const { dom, container, root, calls, Dashboard, MemoryRouter } = await setup(t, async (url, options) => {
    assert.equal(new Headers(options.headers).get("authorization"), "Bearer admin-test-token");
    if (url.includes("/reports/inventory.csv")) return new Response("id,name\r\n", { status: 200, headers: { "Content-Type": "text/csv" } });
    if (url.includes("/analytics/audit")) return json({ ...activity, offset: Number(new URL(url).searchParams.get("offset") || 0) });
    if (url.includes("/analytics/summary")) return json(summary);
    throw new Error(`Unexpected API request ${url}`);
  });
  await act(async () => root.render(React.createElement(MemoryRouter, null, React.createElement(Dashboard))));
  await flush();
  assert.match(container.textContent, /Net realized revenue/);
  assert.match(container.textContent, /₹100\.00/);
  assert.match(container.textContent, /Order value, not revenue/);
  assert.match(container.textContent, /Ragi/);
  assert.match(container.textContent, /Inventory by category/);
  assert.match(container.textContent, /Products without eligible sales/);
  assert.match(container.textContent, /Green Farm/);
  const farmerRow = [...container.querySelectorAll("tbody tr")].find(row => row.textContent.includes("Green Farm"));
  assert.equal(farmerRow.cells[1].textContent, "2", "the eligible order fixture renders its value");
  assert.match(container.textContent, /product\.approved/);
  assert.equal(container.querySelectorAll(".admin-analytics-filters input[type=date]").length, 2);
  assert.equal(container.querySelectorAll("svg[role=img]").length, 4, "four chart components render for available trends");
  const next = [...container.querySelectorAll("button")].find(button => button.textContent.trim() === "Next");
  await act(async () => next.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })));
  await flush();
  assert.ok(calls.some(call => call.url.includes("/analytics/audit") && call.url.includes("offset=10")));

  const select = container.querySelector("select[aria-label='Export report']");
  await act(async () => { select.value = "inventory"; select.dispatchEvent(new dom.window.Event("change", { bubbles: true })); });
  await flush();
  assert.ok(calls.some(call => call.url.includes("/reports/inventory.csv")));
  assert.equal(calls.find(call => call.url.includes("/reports/inventory.csv")).options.headers && new Headers(calls.find(call => call.url.includes("/reports/inventory.csv")).options.headers).get("authorization"), "Bearer admin-test-token");
  assert.match(container.textContent, /Inventory report downloaded/);
});

test("M20 audit pagination disables controls and ignores late page responses", async t => {
  let finishPage10;
  const page10 = new Promise(resolve => { finishPage10 = resolve; });
  let initialAuditCalls = 0;
  const auditUrls = [];
  const view = await setup(t, async url => {
    if (url.includes("/analytics/summary")) return json(summary);
    if (url.includes("/analytics/audit")) {
      const offset = Number(new URL(url).searchParams.get("offset") || 0);
      auditUrls.push(url);
      if (offset === 10) return page10;
      initialAuditCalls += 1;
      return json({ events: [{ ...activity.events[0], action: initialAuditCalls === 1 ? "page-zero" : "new-range" }], total: 31, limit: 10, offset });
    }
    throw new Error(`Unexpected API request ${url}`);
  });
  await act(async () => view.root.render(React.createElement(view.MemoryRouter, null, React.createElement(view.Dashboard))));
  await flush();
  const next = [...view.container.querySelectorAll("button")].find(button => button.textContent.trim() === "Next");
  await act(async () => next.dispatchEvent(new view.dom.window.MouseEvent("click", { bubbles: true })));
  assert.equal(next.disabled, true, "pagination controls are disabled while a page loads");
  assert.match(view.container.textContent, /Loading activity/);
  await act(async () => next.dispatchEvent(new view.dom.window.MouseEvent("click", { bubbles: true })));
  assert.equal(auditUrls.filter(url => new URL(url).searchParams.get("offset") === "10").length, 1, "repeat interactions during pending are ignored");
  await act(async () => view.container.querySelector("form[aria-label='Analytics date range']").dispatchEvent(new view.dom.window.Event("submit", { bubbles: true, cancelable: true })));
  await flush();
  assert.match(view.container.textContent, /new-range/);
  finishPage10(json({ events: [{ ...activity.events[0], action: "page-ten" }], total: 31, limit: 10, offset: 10 }));
  await flush();
  assert.match(view.container.textContent, /new-range/);
  assert.doesNotMatch(view.container.textContent, /page-ten/);
  assert.match(view.container.textContent, /1–1 of 31/);
});

test("M20 dashboard exposes empty and retryable error states", async t => {
  let failed = true;
  const empty = { ...summary, categories: [], bestSellingProducts: [], farmerPerformance: [], inventoryByCategory: [], unsoldProducts: [], trends: { revenue: [], orders: [], customerRegistrations: [] }, overview: { ...summary.overview, customers: 0, farmers: 0, products: 0, totalOrders: 0, orderStatus: {}, farmerApproval: {}, currencies: {}, inr: { eligibleOrders: 0, grossCaptured: 0, refunds: 0, netRealizedRevenue: 0, averageNetEligibleOrderValue: 0 }, pendingPaymentOrders: 0, pendingPaymentOrderValue: 0 } };
  const view = await setup(t, async url => {
    if (url.includes("/analytics/summary")) { if (failed) { failed = false; return new Response(JSON.stringify({ error: "Analytics unavailable" }), { status: 503, headers: { "Content-Type": "application/json" } }); } return json(empty); }
    if (url.includes("/analytics/audit")) return json({ events: [], total: 0, limit: 10, offset: 0 });
    throw new Error(`Unexpected API request ${url}`);
  });
  await act(async () => view.root.render(React.createElement(view.MemoryRouter, null, React.createElement(view.Dashboard))));
  await flush();
  assert.match(view.container.textContent, /Analytics unavailable/);
  const retry = [...view.container.querySelectorAll("button")].find(button => button.textContent === "Retry");
  await act(async () => retry.dispatchEvent(new view.dom.window.MouseEvent("click", { bubbles: true })));
  await flush();
  assert.match(view.container.textContent, /No eligible paid sales in this date range/);
  assert.match(view.container.textContent, /No administrative activity found/);
  assert.match(view.container.textContent, /No farmer accounts/);
});
