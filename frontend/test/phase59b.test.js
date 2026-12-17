import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { JSDOM } from "jsdom";
import postcss from "postcss";
import { pluralize, pluralizeWord } from "../src/pluralize.js";
import { orderSearchSummary } from "../src/m22TrackingModel.js";
import { describeQuantityRanking, describeStatusRows, describeValueRanking } from "../src/analyticsModel.js";

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

async function createDom(t, { rechartsStub = false } = {}) {
  const dom = new JSDOM("<!doctype html><html><body><div id=\"root\"></div></body></html>", { url: "http://localhost/" });
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    fetch: globalThis.fetch,
    Event: globalThis.Event,
    KeyboardEvent: globalThis.KeyboardEvent,
    MouseEvent: globalThis.MouseEvent,
    BroadcastChannel: globalThis.BroadcastChannel,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
    ResizeObserver: globalThis.ResizeObserver,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.Event = dom.window.Event;
  globalThis.KeyboardEvent = dom.window.KeyboardEvent;
  globalThis.MouseEvent = dom.window.MouseEvent;
  globalThis.BroadcastChannel = undefined;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  dom.window.matchMedia = () => ({ matches: false, media: "", addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} });
  dom.window.HTMLElement.prototype.getBoundingClientRect = function () { return { width: 800, height: 280, top: 0, left: 0, right: 800, bottom: 280, x: 0, y: 0, toJSON() { return {}; } }; };
  globalThis.ResizeObserver = class { constructor(callback) { this.callback = callback; } observe(target) { this.callback([{ target, contentRect: { width: 800, height: 280 } }]); } unobserve() {} disconnect() {} };
  dom.window.ResizeObserver = globalThis.ResizeObserver;
  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const act = React.act;
  const vite = await createServer({
    root: frontendRoot,
    configFile: false,
    esbuild: { jsx: "automatic" },
    ...(rechartsStub ? { resolve: { alias: { recharts: path.join(frontendRoot, "test/m20RechartsStub.jsx") } } } : {}),
    cacheDir: path.join(os.tmpdir(), `farmer-phase59b-vite-${Math.random().toString(36).slice(2)}`),
    server: { middlewareMode: true },
    appType: "custom",
    logLevel: "silent",
  });
  let root;
  t.after(async () => {
    try { if (root) act(() => root.unmount()); } catch { /* window may be torn down */ }
    await vite.close();
    dom.window.close();
    for (const [key, value] of Object.entries(previous)) globalThis[key] = value;
  });
  const flush = async (times = 3) => {
    for (let index = 0; index < times; index += 1) {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    }
  };
  const waitFor = async (check, message) => {
    for (let attempt = 0; attempt < 60; attempt += 1) {
      if (check()) return;
      await flush(1);
    }
    throw new Error(message);
  };
  return { dom, vite, React, act, createRoot, flush, waitFor, setRoot(value) { root = value; } };
}

test("shared pluralization handles zero, one, two, larger counts and custom plurals", () => {
  assert.equal(pluralize(0, "order"), "0 orders");
  assert.equal(pluralize(1, "order"), "1 order");
  assert.equal(pluralize(2, "order"), "2 orders");
  assert.equal(pluralize(12, "order"), "12 orders");
  assert.equal(pluralize(1, "listing"), "1 listing");
  assert.equal(pluralize(0, "child category", "child categories"), "0 child categories");
  assert.equal(pluralize(1, "child category", "child categories"), "1 child category");
  assert.equal(pluralizeWord(1, "item"), "item");
  assert.equal(pluralizeWord(3, "item"), "items");
  assert.equal(orderSearchSummary(1, 1), "Showing 1 of 1 matching order.");
  assert.equal(orderSearchSummary(3, 1), "Showing 1 of 3 matching orders.");
  assert.equal(describeQuantityRanking([{ name: "Tomato", units: 2 }]), "Ranked by units sold, led by Tomato at 2 units. 1 product shown.");
  assert.equal(describeValueRanking([{ name: "Tomato", salesValue: 10 }]), "Sales value by product, highest first, led by Tomato at ₹10.00. ₹10.00 across 1 product.");
  assert.equal(describeStatusRows([{ status: "confirmed", count: 1 }, { status: "pending_payment", count: 2 }]), "Order statuses: confirmed, 1 order; pending_payment, 2 orders.");
});

test("admin dashboard uses singular order wording for one pending and one unsupported-currency order", async (t) => {
  const { vite, React, act, createRoot, flush, setRoot, dom } = await createDom(t, { rechartsStub: true });
  const summary = {
    range: { from: "2026-12-01", to: "2026-12-16", timezone: "UTC" },
    overview: { customers: 4, farmers: 2, farmerApproval: {}, products: 5, purchasableProducts: 3, unavailableProducts: 1, soldOutProducts: 1, totalOrders: 2, placedOrderValue: 150, pendingPaymentOrders: 1, pendingPaymentOrderValue: 50, unsupportedCurrencyOrders: 1, orderStatus: { confirmed: 1 }, currencies: { INR: { eligibleOrders: 1, grossCaptured: 100, refunded: 0, netRealized: 100 } }, inr: { eligibleOrders: 1, grossCaptured: 100, refunds: 0, netRealizedRevenue: 100, averageNetEligibleOrderValue: 100 }, repeatCustomers: 0 },
    trends: { revenue: [], orders: [], customerRegistrations: [] },
    categories: [], bestSellingProducts: [], farmerPerformance: [], inventoryByCategory: [], unsoldProducts: [],
  };
  globalThis.fetch = async (url) => {
    const value = String(url);
    if (value.includes("/analytics/summary")) return json(summary);
    if (value.includes("/analytics/audit")) return json({ events: [], total: 0, limit: 10, offset: 0 });
    throw new Error(`unexpected request ${value}`);
  };
  const [{ default: Dashboard }, api] = await Promise.all([vite.ssrLoadModule("/src/Dashboard.jsx"), vite.ssrLoadModule("/src/api.js")]);
  api.setAccessToken("phase59b-admin-token", { broadcast: false });
  const { MemoryRouter } = await import("react-router-dom");
  const container = dom.window.document.getElementById("root");
  const root = createRoot(container);
  setRoot(root);
  await act(async () => { root.render(React.createElement(MemoryRouter, null, React.createElement(Dashboard))); });
  await flush(4);
  const pending = [...container.querySelectorAll(".stat-card")].find((card) => card.querySelector("span")?.textContent === "Pending payment (INR)");
  assert.ok(pending);
  assert.equal(pending.querySelector("strong").textContent, "1 order");
  assert.match(container.textContent, /1 order uses a currency not supported/);
  assert.doesNotMatch(container.textContent, /1 orders|order\(s\)/);
});

async function renderLanding(t, fetchFor) {
  const env = await createDom(t);
  const { dom, vite, React, act, createRoot, flush, waitFor, setRoot } = env;
  dom.window.sessionStorage.setItem("farmer-store-landing-intro-shown", "1");
  globalThis.fetch = fetchFor;
  const [{ default: LandingPage }, { WishlistProvider }, { AuthContext }, { MemoryRouter }] = await Promise.all([
    vite.ssrLoadModule("/src/LandingPage.jsx"),
    vite.ssrLoadModule("/src/WishlistContext.jsx"),
    vite.ssrLoadModule("/src/authContext.js"),
    import("react-router-dom"),
  ]);
  const container = dom.window.document.getElementById("root");
  const root = createRoot(container);
  setRoot(root);
  const auth = { user: null, loading: false, login() {}, logout() {}, setUser() {} };
  await act(async () => {
    root.render(React.createElement(AuthContext.Provider, { value: auth },
      React.createElement(WishlistProvider, null,
        React.createElement(MemoryRouter, null, React.createElement(LandingPage, { onAdd: async () => {} })))));
  });
  return { ...env, container, waitFor, flush };
}

test("landing categories hide zero-listing categories, keep singular counts and add footer contact paths", async (t) => {
  const categories = [
    { id: 1, name: "Vegetables", product_count: 2 },
    { id: 2, name: "Empty Fruit", product_count: 0 },
    { id: 3, name: "Fruits", product_count: 1 },
    { id: 4, name: "Zero Greens", product_count: 0 },
  ];
  const { container, waitFor } = await renderLanding(t, async (url) => {
    const value = String(url);
    if (value.includes("/marketplace/featured")) return json({ products: [] });
    if (value.includes("/products/categories")) return json({ categories });
    if (value.includes("/marketplace/farmers")) return json({ farmers: [], total: 0 });
    throw new Error(`unexpected request ${value}`);
  });
  await waitFor(() => container.querySelectorAll(".landing-category-tile").length > 0, "category tiles did not render");
  const tiles = [...container.querySelectorAll(".landing-category-tile")];
  assert.equal(tiles.length, 2, "zero-listing categories are excluded before the six-tile slice");
  assert.match(tiles[0].textContent, /Vegetables/);
  assert.match(tiles[0].textContent, /2 listings/);
  assert.match(tiles[1].textContent, /Fruits/);
  assert.match(tiles[1].textContent, /1 listing/);
  assert.doesNotMatch(container.textContent, /Empty Fruit|Zero Greens|0 listings/);
  const footer = container.querySelector(".landing-footer");
  assert.ok(footer);
  const contact = footer.querySelector(".landing-footer-contact");
  assert.ok(contact, "footer has a contact path group");
  assert.match(contact.textContent, /Contact/);
  assert.ok(contact.querySelector('a[href="/orders"]'));
  assert.ok(contact.querySelector('a[href="/profile"]'));
  assert.match(contact.textContent, /sign in and open the order or account page/);
  for (const href of ["/store", "/nearby", "#how-it-works", "/login", "/signup", "/farmer-application", "/orders", "/profile"]) {
    assert.ok(footer.querySelector(`a[href="${href}"]`), `footer link ${href} remains`);
  }
});

test("landing shows an honest empty state when every category has zero listings", async (t) => {
  const { container, waitFor } = await renderLanding(t, async (url) => {
    const value = String(url);
    if (value.includes("/marketplace/featured")) return json({ products: [] });
    if (value.includes("/products/categories")) return json({ categories: [{ id: 1, name: "Empty Fruit", product_count: 0 }, { id: 2, name: "Empty Greens", product_count: 0 }] });
    if (value.includes("/marketplace/farmers")) return json({ farmers: [], total: 0 });
    throw new Error(`unexpected request ${value}`);
  });
  await waitFor(() => container.textContent.includes("Categories will appear when products are listed."), "all-zero categories did not show the empty state");
  assert.equal(container.querySelectorAll(".landing-category-tile").length, 0);
  assert.doesNotMatch(container.textContent, /Empty Fruit|Empty Greens|0 listings/);
});

test("landing keeps category loading and API failure states", async (t) => {
  let pendingCategories;
  const loading = await renderLanding(t, async (url) => {
    const value = String(url);
    if (value.includes("/marketplace/featured")) return json({ products: [] });
    if (value.includes("/products/categories")) return new Promise((resolve) => { pendingCategories = resolve; });
    if (value.includes("/marketplace/farmers")) return json({ farmers: [], total: 0 });
    throw new Error(`unexpected request ${value}`);
  });
  await loading.waitFor(() => loading.container.textContent.includes("Loading current categories…"), "loading state did not render");
  assert.ok(loading.container.querySelector(".landing-category-empty[role=status]"));
  assert.ok(pendingCategories, "category request is still pending");
  assert.equal(loading.container.querySelectorAll(".landing-category-tile").length, 0);

  const failed = await renderLanding(t, async (url) => {
    const value = String(url);
    if (value.includes("/marketplace/featured")) return json({ products: [] });
    if (value.includes("/products/categories")) return json({ error: "unavailable" }, 503);
    if (value.includes("/marketplace/farmers")) return json({ farmers: [], total: 0 });
    throw new Error(`unexpected request ${value}`);
  });
  await failed.waitFor(() => failed.container.textContent.includes("Categories are temporarily unavailable."), "category failure state did not render");
  assert.equal(failed.container.querySelectorAll(".landing-category-tile").length, 0);
});

test("desktop navbar compact rules cover 1440, 1366 and 1280 while mobile keeps its drawer layout", () => {
  const root = postcss.parse(readFileSync(path.join(frontendRoot, "src", "index.css"), "utf8"));
  const media = [];
  root.walkAtRules("media", (rule) => media.push(rule.params));
  assert.ok(media.some((params) => /min-width:\s*821px/.test(params) && !/max-width/.test(params)), "desktop navbar compact media query has no upper width cap");
  assert.ok(media.some((params) => /max-width:\s*820px/.test(params)), "mobile drawer breakpoint remains");
  function declarations(selector, width) {
    const map = new Map();
    root.walkRules((rule) => {
      if (!rule.selectors?.includes(selector)) return;
      let active = true;
      for (let parent = rule.parent; parent && parent.type !== "root"; parent = parent.parent) {
        if (parent.type !== "atrule" || parent.name !== "media") continue;
        const max = /max-width:\s*(\d+)px/.exec(parent.params);
        const min = /min-width:\s*(\d+)px/.exec(parent.params);
        if (max && width > Number(max[1])) active = false;
        if (min && width < Number(min[1])) active = false;
      }
      if (active) rule.walkDecls((declaration) => map.set(declaration.prop, declaration.value));
    });
    return map;
  }
  for (const width of [1440, 1366, 1280]) {
    const link = declarations(".navbar .nav-links a", width);
    assert.equal(link.get("font-size"), ".76rem", `compact nav font applies at ${width}px`);
    assert.equal(link.get("padding"), "5px 6px");
    assert.equal(link.get("white-space"), "nowrap");
    assert.equal(declarations(".navbar .theme-control", width).get("width"), "72px");
  }
  const mobileLink = declarations(".navbar .nav-collapse .nav-links a", 390);
  assert.equal(mobileLink.get("min-height"), "44px");
  assert.equal(mobileLink.get("white-space"), "normal");
});

test("admin order requests show names and emails instead of numeric user identifiers", async (t) => {
  const { vite, React, act, createRoot, flush, setRoot, dom } = await createDom(t);
  const users = [
    { id: 1, name: "Admin User", email: "admin@example.test", role: "admin", status: "active" },
    { id: 2, name: "Asha Customer", email: "asha@example.test", role: "customer", status: "active" },
    { id: 3, name: "Ravi Farmer", email: "ravi@example.test", role: "farmer", status: "active" },
  ];
  globalThis.fetch = async (url) => {
    const value = String(url);
    if (value.includes("/admin/users")) return json({ users, total: users.length });
    if (value.includes("/admin/order-requests/cancellations")) return json({ requests: [{ id: 1, order_id: 9, fulfillment_id: 4, customer_user_id: 2, farmer_user_id: 3, reason: "Test cancellation", status: "pending", fulfillment_status: "confirmed", created_at: "2026-12-16 08:00:00" }] });
    if (value.includes("/admin/order-requests/refunds")) return json({ requests: [] });
    if (value.includes("/admin/order-requests/fulfillments/reassignable")) return json({ fulfillments: [{ fulfillmentId: 6, orderId: 10, status: "confirmed", currentResponsibleFarmName: "Ravi Farmer", currentResponsibleFarmerUserId: 3, eligibleFarmers: [{ id: 3, farmName: "Green Farm" }] }] });
    if (value.includes("/admin/order-requests/fulfillments?status=")) return json({ fulfillments: [{ fulfillment: { id: 5, status: "confirmed", ownershipStatus: "legacy_unassigned" }, order: { id: 8, paymentStatus: "pending", createdAt: "2026-12-16 08:00:00" }, items: [{ productId: 1, name: "Tomato", qty: 1, price: 20 }] }], farmers: [{ id: 3, farm_name: "Green Farm" }] });
    if (value.includes("/admin/order-requests/delivery-exceptions/11")) return json({ actionHistory: [{ id: 1, createdAt: "2026-12-16 08:05:00", action: "opened", lifecycleCycle: 1, fromState: null, toState: "open", note: "Opened", actorUserId: 1, actorRole: "admin" }], progressHistory: [] });
    if (value.includes("/admin/order-requests/delivery-exceptions")) return json({ exceptions: [{ id: 11, orderId: 9, fulfillmentId: 4, state: "open", selectedMethod: "delivery", fulfillmentStatus: "confirmed", lifecycleCycle: 1, responsibleFarmName: "Ravi Farmer", reason: "Late delivery", destinationPin: "570001", ageHours: 2, createdAt: "2026-12-16 08:05:00", earliestAt: null }], pagination: { page: 1, pageSize: 10, total: 1, pageCount: 1, hasMore: false } });
    throw new Error(`unexpected request ${value}`);
  };
  const [{ default: AdminOrderRequests }, api] = await Promise.all([vite.ssrLoadModule("/src/AdminOrderRequests.jsx"), vite.ssrLoadModule("/src/api.js")]);
  api.setAccessToken("phase59b-admin-token", { broadcast: false });
  const { MemoryRouter } = await import("react-router-dom");
  const container = dom.window.document.getElementById("root");
  const root = createRoot(container);
  setRoot(root);
  await act(async () => { root.render(React.createElement(MemoryRouter, null, React.createElement(AdminOrderRequests))); });
  await flush(5);
  assert.match(container.textContent, /Test cancellation/);
  const cancellation = [...container.querySelectorAll(".request-review-row")].find((row) => row.textContent.includes("Test cancellation"));
  assert.ok(cancellation);
  assert.match(cancellation.textContent, /Customer: Asha Customer \(asha@example\.test\)/);
  assert.match(cancellation.textContent, /Farmer: Ravi Farmer \(ravi@example\.test\)/);
  assert.doesNotMatch(container.textContent, /Customer #|Farmer #|user #/);
  assert.match(container.textContent, /1 exception/);
  assert.doesNotMatch(container.textContent, /exception\(s\)/);
  const optionTexts = [...container.querySelectorAll("option")].map((option) => option.textContent.trim());
  assert.ok(optionTexts.includes("Green Farm"));
  assert.ok(!optionTexts.some((text) => /\(#\d+\)/.test(text)), "farmer dropdown options do not show numeric IDs");
  const detailsButton = [...container.querySelectorAll("button")].find((button) => button.textContent.trim() === "View details");
  assert.ok(detailsButton);
  await act(async () => { detailsButton.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
  await flush(3);
  const detail = container.querySelector(".exception-detail");
  assert.ok(detail);
  assert.match(detail.textContent, /Administrator Admin User \(admin@example\.test\)/);
  assert.doesNotMatch(detail.textContent, /user #/);
  assert.ok([...container.querySelectorAll("button")].some((button) => button.textContent.trim() === "Approve cancellation"));
});

test("admin order requests fall back to non-identifying labels without exposing numeric IDs when the directory fails", async (t) => {
  const { vite, React, act, createRoot, flush, setRoot, dom } = await createDom(t);
  globalThis.fetch = async (url) => {
    const value = String(url);
    if (value.includes("/admin/users")) return json({ error: "unavailable" }, 503);
    if (value.includes("/admin/order-requests/cancellations")) return json({ requests: [{ id: 1, order_id: 9, fulfillment_id: 4, customer_user_id: 2, farmer_user_id: 3, reason: "Fallback cancellation", status: "pending", fulfillment_status: "confirmed", created_at: "2026-12-16 08:00:00" }] });
    if (value.includes("/admin/order-requests/refunds")) return json({ requests: [] });
    if (value.includes("/admin/order-requests/fulfillments")) return json({ fulfillments: [], farmers: [] });
    if (value.includes("/admin/order-requests/delivery-exceptions")) return json({ exceptions: [], pagination: { page: 1, pageSize: 10, total: 0, pageCount: 1, hasMore: false } });
    throw new Error(`unexpected request ${value}`);
  };
  const [{ default: AdminOrderRequests }, api] = await Promise.all([vite.ssrLoadModule("/src/AdminOrderRequests.jsx"), vite.ssrLoadModule("/src/api.js")]);
  api.setAccessToken("phase59b-admin-token", { broadcast: false });
  const { MemoryRouter } = await import("react-router-dom");
  const container = dom.window.document.getElementById("root");
  const root = createRoot(container);
  setRoot(root);
  await act(async () => { root.render(React.createElement(MemoryRouter, null, React.createElement(AdminOrderRequests))); });
  await flush(5);
  const row = [...container.querySelectorAll(".request-review-row")].find((item) => item.textContent.includes("Fallback cancellation"));
  assert.ok(row);
  assert.match(row.textContent, /Customer: Customer account · Farmer: Farmer account/);
  assert.doesNotMatch(row.textContent, /#2|#3|Customer #|Farmer #|user #/);
});

test("admin user management uses singular user count and keeps identity without numeric IDs", async (t) => {
  const { vite, React, act, createRoot, flush, setRoot, dom } = await createDom(t);
  globalThis.fetch = async () => json({ users: [{ id: 1, name: "Solo User", email: "solo@example.test", role: "customer", status: "active" }], total: 1 });
  const [{ default: AdminUsers }, api] = await Promise.all([vite.ssrLoadModule("/src/AdminUsers.jsx"), vite.ssrLoadModule("/src/api.js")]);
  api.setAccessToken("phase59b-admin-token", { broadcast: false });
  const container = dom.window.document.getElementById("root");
  const root = createRoot(container);
  setRoot(root);
  await act(async () => { root.render(React.createElement(AdminUsers)); });
  await flush(3);
  assert.match(container.textContent, /1 user/);
  assert.doesNotMatch(container.textContent, /1 users|User #1/);
  assert.match(container.textContent, /solo@example\.test/);
});

test("admin request and oversight sources contain no numeric user-ID display patterns", () => {
  const requests = readFileSync(path.join(frontendRoot, "src", "AdminOrderRequests.jsx"), "utf8");
  const oversight = readFileSync(path.join(frontendRoot, "src", "AdminOrderOversight.jsx"), "utf8");
  assert.doesNotMatch(requests, /Customer #|Farmer #|user #|\(#\{/);
  assert.doesNotMatch(oversight, /"farmer #"|user #\d/);
});

test("anonymous restore skips GET /auth/csrf tokenless refresh without reporting a session", async (t) => {
  const { vite } = await createDom(t);
  const requests = [];
  globalThis.fetch = async (url, options = {}) => {
    requests.push({ url: String(url), method: options.method || "GET" });
    if (String(url).endsWith("/auth/csrf")) return json({ csrfToken: null });
    throw new Error(`unexpected network request ${url}`);
  };
  const api = await vite.ssrLoadModule("/src/api.js");
  const result = await api.initializeSession();
  assert.equal(result, null);
  assert.equal(api.getSessionTrust(), "anonymous");
  assert.equal(requests.length, 1);
  assert.ok(requests[0].url.endsWith("/auth/csrf"));
  assert.ok(!requests.some((request) => request.url.endsWith("/auth/refresh")), "anonymous restore does not send POST /auth/refresh");
});

test("valid csrf proof still refreshes a session and sends the proof header", async (t) => {
  const { vite } = await createDom(t);
  const requests = [];
  globalThis.fetch = async (url, options = {}) => {
    const value = String(url);
    requests.push({ url: value, method: options.method || "GET", csrf: new Headers(options.headers).get("X-CSRF-Token") });
    if (value.endsWith("/auth/csrf")) return json({ csrfToken: "valid-proof" });
    if (value.endsWith("/auth/refresh")) return json({ accessToken: "fresh-token", user: { id: 1, name: "Restored", role: "customer" }, csrfToken: "rotated-proof" });
    throw new Error(`unexpected network request ${value}`);
  };
  const api = await vite.ssrLoadModule("/src/api.js");
  const result = await api.initializeSession();
  assert.equal(result.accessToken, "fresh-token");
  assert.equal(api.getSessionTrust(), "verified");
  const refresh = requests.find((request) => request.url.endsWith("/auth/refresh"));
  assert.equal(refresh.method, "POST");
  assert.equal(refresh.csrf, "valid-proof");
});

test("a rejected refresh remains observable and clears the cached identity", async (t) => {
  const { vite } = await createDom(t);
  const requests = [];
  globalThis.fetch = async (url, options = {}) => {
    const value = String(url);
    requests.push({ url: value, method: options.method || "GET" });
    if (value.endsWith("/auth/csrf")) return json({ csrfToken: "stale-proof" });
    if (value.endsWith("/auth/refresh")) return json({ error: "CSRF validation failed" }, 403);
    throw new Error(`unexpected network request ${value}`);
  };
  const [api, session, summary] = await Promise.all([
    vite.ssrLoadModule("/src/api.js"),
    vite.ssrLoadModule("/src/sessionRestore.js"),
    vite.ssrLoadModule("/src/authSummary.js"),
  ]);
  const data = new Map([[summary.AUTH_SUMMARY_KEY, JSON.stringify({ id: 2, name: "Cached identity", role: "customer" })]]);
  const storage = { getItem: (key) => (data.has(key) ? data.get(key) : null), setItem: (key, value) => data.set(key, String(value)), removeItem: (key) => data.delete(key) };
  const result = await session.restoreSession({ storage });
  assert.equal(result.status, "anonymous");
  assert.equal(api.getSessionTrust(), "anonymous");
  assert.equal(storage.getItem(summary.AUTH_SUMMARY_KEY), null, "a server-rejected refresh clears the cached summary");
  assert.equal(requests.filter((request) => request.url.endsWith("/auth/refresh")).length, 1, "invalid refresh is attempted once and not looped");
});

test("a 401 retry with a tokenless csrf check does not make a refresh request or retry loop", async (t) => {
  const { vite } = await createDom(t);
  const requests = [];
  globalThis.fetch = async (url, options = {}) => {
    const value = String(url);
    requests.push({ url: value, method: options.method || "GET" });
    if (value.includes("/orders")) return json({ error: "Authentication required" }, 401);
    if (value.endsWith("/auth/csrf")) return json({ csrfToken: null });
    throw new Error(`unexpected network request ${value}`);
  };
  const api = await vite.ssrLoadModule("/src/api.js");
  api.setAccessToken("expired-token", { broadcast: false });
  await assert.rejects(api.apiRequest("/orders"), { status: 401 });
  assert.equal(api.getSessionTrust(), "anonymous");
  assert.equal(requests.filter((request) => request.url.includes("/orders")).length, 1, "the original 401 is not retried without a refreshed session");
  assert.equal(requests.filter((request) => request.url.endsWith("/auth/csrf")).length, 1);
  assert.equal(requests.filter((request) => request.url.endsWith("/auth/refresh")).length, 0);
});

test("no hardcoded placeholder pluralization patterns remain in frontend source", () => {
  const sourceRoot = path.join(frontendRoot, "src");
  const files = readdirSync(sourceRoot, { recursive: true }).filter((name) => /\.(jsx|js)$/.test(name) && !name.includes(".test."));
  const offenders = [];
  for (const relative of files) {
    const text = readFileSync(path.join(sourceRoot, relative), "utf8");
    for (const pattern of [/item\(s\)/, /order\(s\)/, /product\(s\)/, /category\(ies\)/, /exception\(s\)/, /restriction\(s\)/, /\} orders\b/, /\} users\b/, /\} items\b/, /\} listings\b/]) {
      if (pattern.test(text)) offenders.push(`${relative}: ${pattern}`);
    }
  }
  assert.deepEqual(offenders, []);
});
