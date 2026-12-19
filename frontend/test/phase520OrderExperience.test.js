import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { JSDOM } from "jsdom";
import {
  buildOrderApiParams,
  buildOrderHistorySearch,
  canCancelUnpaidOrder,
  cancellationEligibility,
  exceptionStateLabel,
  methodLabel,
  orderAmountLabel,
  orderItemCount,
  orderSummaryCards,
  parseOrderHistorySearch,
  paymentStatusLabel,
  paymentStatusTone,
  refundEligibility,
  refundStatusNote,
} from "../src/orderHistoryModel.js";
import { pickupReadinessHint } from "../src/orderTrackingModel.js";

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function orderFixture(overrides = {}) {
  return {
    id: 101,
    total: 120,
    status: "pending_payment",
    paymentStatus: "pending",
    createdAt: "2026-12-18 10:00:00",
    currency: "INR",
    address: { name: "Asha", street: "1 Farm Road", city: "Mysuru", pincode: "570001" },
    items: [
      { productId: 1, name: "Tomatoes", price: 40, qty: 2, lineDiscountMinor: 0 },
      { productId: 2, name: "Spinach", price: 40, qty: 1, lineDiscountMinor: 0 },
    ],
    itemCount: 3,
    methods: ["delivery"],
    trackingStatus: "pending_payment",
    fulfillmentSummary: { total: 0, statuses: {}, methods: ["delivery"], hasMixedMethods: false },
    canCancel: true,
    legacy: false,
    discountMinor: 0,
    couponCode: null,
    ...overrides,
  };
}

const trackingPayload = {
  order: {
    id: 7, status: "confirmed", paymentStatus: "paid", currency: "INR", total: 40,
    subtotalMinor: 4000, discountMinor: 0, items: [
      { productId: 1, name: "Carrots", price: 20, qty: 2 },
    ],
    address: { name: "Asha", street: "1 Farm Road", city: "Mysuru", pincode: "570001" },
    createdAt: "2026-12-01 10:00:00", paidAt: "2026-12-01 10:05:00",
    legacy: false, canCancel: false,
  },
  trackingStatus: "processing",
  events: [
    { id: 1, fulfillment_id: null, event_type: "order_placed", created_at: "2026-12-01 10:00:00", details: {} },
    { id: 2, fulfillment_id: null, event_type: "order_confirmed", created_at: "2026-12-01 10:05:00", details: {} },
    { id: 3, fulfillment_id: 11, event_type: "farmer_accepted", created_at: "2026-12-01 11:00:00", details: {} },
    { id: 4, fulfillment_id: 11, event_type: "processing_started", to_status: "processing", created_at: "2026-12-02 09:00:00", details: {} },
    { id: 5, fulfillment_id: 11, event_type: "delivery_exception_opened", created_at: "2026-12-02 10:00:00", details: { reason: "Heavy rain on route" } },
    { id: 6, fulfillment_id: 11, event_type: "delivery_exception_resolved", created_at: "2026-12-02 11:00:00", details: { resolution: "Route reopened" } },
  ],
  fulfillments: [
    {
      id: 11, status: "processing", updatedAt: "2026-12-02 09:00:00",
      farmer: { displayName: "Green Valley Farm" },
      items: [{ productId: 1, name: "Carrots", price: 20, qty: 2 }],
      delivery: {
        method: "delivery", distanceMeters: 1200, etaState: "current", etaSource: "farmer_reported",
        earliestAt: "2026-12-19T10:00:00Z", latestAt: "2026-12-19T12:00:00Z",
        etaLastUpdatedAt: "2026-12-02 08:00:00", etaStaleReason: null,
        exceptions: [{
          id: 3, state: "resolved", reason: "Heavy rain on route", resolution: "Route reopened",
          openedAt: "2026-12-02 10:00:00", updatedAt: "2026-12-02 11:00:00", resolvedAt: "2026-12-02 11:00:00",
        }],
      },
    },
  ],
  deliveryQuotes: [],
  cancellationRequests: [],
  cancellationEvents: [],
  refundRequests: [],
  refundEvents: [],
};

async function mount(t, modulePath, {
  handler = async () => json({}),
  entries = ["/"],
  wrapper = "bare",
  user = { id: 1, name: "Asha", role: "customer" },
} = {}) {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost/" });
  const previous = {
    window: globalThis.window, document: globalThis.document, fetch: globalThis.fetch,
    Event: globalThis.Event, InputEvent: globalThis.InputEvent, KeyboardEvent: globalThis.KeyboardEvent,
    MouseEvent: globalThis.MouseEvent, BroadcastChannel: globalThis.BroadcastChannel,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
    sessionStorage: globalThis.sessionStorage,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.Event = dom.window.Event;
  globalThis.InputEvent = dom.window.InputEvent;
  globalThis.KeyboardEvent = dom.window.KeyboardEvent;
  globalThis.MouseEvent = dom.window.MouseEvent;
  globalThis.BroadcastChannel = undefined;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.sessionStorage = dom.window.sessionStorage;
  if (wrapper === "probe" && entries[0]) dom.window.history.replaceState(null, "", entries[0]);
  const requests = [];
  globalThis.fetch = async (url, options = {}) => {
    const entry = { url: String(url), method: (options.method || "GET").toUpperCase(), body: options.body, headers: options.headers };
    requests.push(entry);
    return handler(entry);
  };
  const vite = await createServer({
    root: frontendRoot,
    configFile: false,
    esbuild: { jsx: "automatic" },
    cacheDir: path.join(os.tmpdir(), `farmer-phase520-vite-${Math.random().toString(36).slice(2)}`),
    server: { middlewareMode: true },
    appType: "custom",
    logLevel: "silent",
  });
  let root;
  t.after(async () => {
    try { if (root) await React.act(async () => root.unmount()); } catch { /* window may be torn down */ }
    await vite.close();
    dom.window.close();
    for (const [key, value] of Object.entries(previous)) globalThis[key] = value;
  });
  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const act = React.act;
  const [{ default: Component }, api] = await Promise.all([
    vite.ssrLoadModule(modulePath),
    vite.ssrLoadModule("/src/api.js"),
  ]);
  api.setAccessToken("phase520-test-token", { broadcast: false });
  const { BrowserRouter, MemoryRouter, Routes, Route } = await import("react-router-dom");
  const container = dom.window.document.getElementById("root");
  root = createRoot(container);
  const flush = async (times = 4) => {
    for (let index = 0; index < times; index += 1) {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    }
  };
  const wait = async (ms) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });
  const waitFor = async (check, message, attempts = 100) => {
    for (let index = 0; index < attempts; index += 1) {
      if (check()) return;
      await flush(1);
    }
    throw new Error(message);
  };
  await act(async () => {
    if (wrapper === "tracking") {
      root.render(React.createElement(MemoryRouter, { initialEntries: entries },
        React.createElement(Routes, null, React.createElement(Route, { path: "/orders/:id", element: React.createElement(Component) }))));
    } else if (wrapper === "probe") {
      root.render(React.createElement(BrowserRouter, null, React.createElement(Component, { user })));
    } else if (wrapper === "notifications") {
      root.render(React.createElement(MemoryRouter, { initialEntries: entries },
        React.createElement(Component, { user })));
    } else {
      root.render(React.createElement(MemoryRouter, { initialEntries: entries }, React.createElement(Component, { user })));
    }
  });
  const click = async (element) => {
    assert.ok(element, "expected element to click");
    await act(async () => {
      element.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    });
  };
  const buttonByText = (scope, text) => [...scope.querySelectorAll("button")].find((button) => button.textContent.trim() === text);
  const setInput = async (input, value) => {
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value").set;
    await act(async () => {
      setter.call(input, value);
      input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      input.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    });
  };
  const setSelect = async (select, value) => {
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, "value").set;
    await act(async () => {
      setter.call(select, value);
      select.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    });
  };
  return { dom, React, act, container, requests, flush, wait, waitFor, click, buttonByText, setInput, setSelect };
}

test("order history model helpers derive labels, summaries, URL state and eligibility without inventing data", () => {
  assert.deepEqual(parseOrderHistorySearch("?status=fulfilled&paymentStatus=paid&method=pickup&q=%20carrots%20&page=2&limit=10"), {
    status: "fulfilled", paymentStatus: "paid", method: "pickup", q: "carrots", page: 2, limit: 10,
  });
  assert.deepEqual(parseOrderHistorySearch("?status=weird&page=-1&limit=500"), {
    status: "all", paymentStatus: "all", method: "all", q: "", page: 1, limit: 20,
  });
  assert.equal(buildOrderHistorySearch({ status: "all", paymentStatus: "all", method: "all", q: "" }), "");
  assert.equal(buildOrderHistorySearch({ status: "confirmed", paymentStatus: "paid", method: "delivery", q: " #12 ", page: 3 }), "status=confirmed&paymentStatus=paid&method=delivery&q=%2312&page=3");
  assert.deepEqual(buildOrderApiParams({ status: "confirmed", paymentStatus: "all", method: "pickup", q: "  ", page: 2, limit: 10 }), {
    status: "confirmed", method: "pickup", page: 2, limit: 10,
  });

  assert.equal(paymentStatusLabel("pending"), "Payment pending");
  assert.equal(paymentStatusLabel("paid"), "Paid");
  assert.equal(paymentStatusTone("paid"), "success");
  assert.equal(paymentStatusTone("pending"), "attention");
  assert.equal(methodLabel(["delivery"]), "Delivery");
  assert.equal(methodLabel(["delivery", "pickup"]), "Delivery & pickup");
  assert.equal(methodLabel([]), "Method not recorded");
  assert.equal(orderItemCount({ items: [{ qty: 2 }, { qty: 3 }] }), 5);
  assert.equal(orderItemCount({ itemCount: 4, items: [{ qty: 9 }] }), 4);
  assert.equal(orderAmountLabel("paid"), "Amount paid");
  assert.equal(orderAmountLabel("pending"), "Amount payable");
  assert.equal(orderAmountLabel("refunded"), "Order total");

  assert.deepEqual(orderSummaryCards({ total: 6, pendingPayment: 1, inProgress: 2, completed: 2, cancelled: 1, other: 0 }).map((card) => [card.key, card.value]), [
    ["total", 6], ["pendingPayment", 1], ["inProgress", 2], ["completed", 2], ["cancelled", 1],
  ]);
  assert.equal(orderSummaryCards({ total: 2, other: 1 }).some((card) => card.key === "other"), true);

  assert.equal(canCancelUnpaidOrder(orderFixture()), true);
  assert.equal(canCancelUnpaidOrder(orderFixture({ canCancel: false })), false);
  assert.equal(canCancelUnpaidOrder(orderFixture({ paymentStatus: "paid", status: "confirmed", canCancel: false })), false);
  assert.equal(canCancelUnpaidOrder({ status: "pending_payment", paymentStatus: "pending", legacy: true }), false);

  assert.equal(cancellationEligibility({ id: 1, status: "confirmed" }, []).eligible, true);
  assert.equal(cancellationEligibility({ id: 1, status: "packed" }, []).eligible, true);
  assert.equal(cancellationEligibility({ id: 1, status: "confirmed" }, [{ fulfillment_id: 1, status: "pending" }]).pending, true);
  assert.match(cancellationEligibility({ id: 1, status: "dispatched" }, []).reason, /not available after dispatch/);
  assert.match(cancellationEligibility({ id: 1, status: "delivered" }, []).reason, /already delivered/);

  assert.equal(refundEligibility({ id: 1, status: "delivered" }, { paymentStatus: "paid" }).eligible, true);
  assert.equal(refundEligibility({ id: 1, status: "cancelled" }, { paymentStatus: "paid" }).eligible, true);
  assert.equal(refundEligibility({ id: 1, status: "confirmed" }, { paymentStatus: "paid" }).eligible, false);
  assert.equal(refundEligibility({ id: 1, status: "delivered" }, { paymentStatus: "pending" }).eligible, false);

  assert.match(refundStatusNote("requested"), /not a refund/);
  assert.match(refundStatusNote("approved"), /has not been returned/);
  assert.match(refundStatusNote("completed"), /Verified refund evidence/);
  assert.equal(exceptionStateLabel("open"), "Open");
  assert.equal(exceptionStateLabel("resolved"), "Resolved");
  assert.match(pickupReadinessHint("processing"), /Pickup progress follows the recorded fulfillment status/);
  assert.match(pickupReadinessHint("delivered"), /handed over/);
});

test("order history renders summary cards, filters, pagination, cancel confirmation and phone-friendly states", async (t) => {
  let cancelled = false;
  const env = await mount(t, "/src/OrderHistory.jsx", {
    wrapper: "probe",
    entries: ["/orders"],
    handler: async (entry) => {
      if (entry.method === "POST" && entry.url.endsWith("/orders/101/cancel")) {
        if (cancelled) return json({ error: "Only orders awaiting payment can be cancelled" }, 409);
        cancelled = true;
        return json({ order: orderFixture({ status: "cancelled", trackingStatus: "cancelled", canCancel: false }), replayed: false });
      }
      if (entry.method === "GET" && entry.url.includes("/orders")) {
        const page = new URL(entry.url, "http://localhost").searchParams.get("page");
        if (page === "2") {
          return json({
            orders: [orderFixture({
              id: 103, status: "confirmed", paymentStatus: "paid", trackingStatus: "processing",
              canCancel: false, itemCount: 1, items: [{ productId: 3, name: "Beans", price: 30, qty: 1 }],
              methods: ["pickup"],
              fulfillmentSummary: { total: 1, statuses: { processing: 1 }, methods: ["pickup"], hasMixedMethods: false },
            })],
            page: 2, limit: 20, total: 21, hasMore: false, summary: { total: 21, pendingPayment: 1, inProgress: 18, completed: 1, cancelled: 1 },
          });
        }
        const unpaid = orderFixture({ canCancel: !cancelled, status: cancelled ? "cancelled" : "pending_payment", trackingStatus: cancelled ? "cancelled" : "pending_payment" });
        const paid = orderFixture({
          id: 102, status: "confirmed", paymentStatus: "paid", total: 250, canCancel: false, trackingStatus: "processing",
          methods: ["pickup"], itemCount: 1, items: [{ productId: 2, name: "Mangoes", price: 250, qty: 1 }],
        });
        return json({
          orders: [unpaid, paid],
          page: 1, limit: 20, total: 21, hasMore: true,
          summary: { total: 21, pendingPayment: 1, inProgress: 18, completed: 1, cancelled: 1 },
        });
      }
      throw new Error(`unexpected request ${entry.method} ${entry.url}`);
    },
  });
  await env.flush(5);
  const { container } = env;
  assert.match(container.textContent, /My orders/);
  assert.match(container.textContent, /Total orders\s*21/);
  assert.match(container.textContent, /Awaiting payment\s*1/);
  assert.match(container.textContent, /In progress\s*18/);
  assert.match(container.textContent, /Completed\s*1/);
  assert.match(container.textContent, /Cancelled or expired\s*1/);
  assert.match(container.textContent, /Order #101/);
  assert.match(container.textContent, /Payment pending/);
  assert.match(container.textContent, /Order #102/);
  assert.match(container.textContent, /Paid/);
  assert.match(container.textContent, /3 items · Delivery/);
  assert.match(container.textContent, /1 item · Pickup/);
  assert.match(container.textContent, /Amount payable: ₹120.00/);
  assert.match(container.textContent, /Amount paid: ₹250.00/);
  const links = [...container.querySelectorAll("a")].filter((anchor) => anchor.textContent.includes("View order details"));
  assert.equal(links.length, 2);
  assert.equal(links[0].getAttribute("href"), "/orders/101");

  const cards = [...container.querySelectorAll(".order-history-card")];
  const unpaidCard = cards.find((card) => card.textContent.includes("Order #101"));
  const paidCard = cards.find((card) => card.textContent.includes("Order #102"));
  assert.ok(env.buttonByText(unpaidCard, "Cancel order"), "an eligible unpaid order offers direct cancellation");
  assert.equal(env.buttonByText(paidCard, "Cancel order"), undefined, "a paid order never offers direct cancellation");

  // Confirmation dialog: keep order sends no request.
  await env.click(env.buttonByText(unpaidCard, "Cancel order"));
  let dialog = container.querySelector("[role='dialog']");
  assert.ok(dialog);
  assert.match(dialog.textContent, /Cancel order #101\?/);
  assert.match(dialog.textContent, /no money has been taken/);
  assert.match(dialog.textContent, /reserved stock and any coupon/);
  await env.click(env.buttonByText(dialog, "Keep order"));
  await env.flush(2);
  assert.equal(container.querySelector("[role='dialog']"), null);
  assert.equal(env.requests.filter((entry) => entry.method === "POST").length, 0);

  // Confirm cancellation: one POST, notice shown, state refreshes without another cancel button.
  await env.click(env.buttonByText(unpaidCard, "Cancel order"));
  dialog = container.querySelector("[role='dialog']");
  const confirmButton = env.buttonByText(dialog, "Cancel order");
  await env.click(confirmButton);
  await env.waitFor(() => container.textContent.includes("Order #101 was cancelled"), "cancellation notice should appear");
  const posts = env.requests.filter((entry) => entry.method === "POST");
  assert.equal(posts.length, 1);
  assert.match(posts[0].url, /\/orders\/101\/cancel$/);
  assert.equal(posts[0].body, "{}");
  assert.match(container.textContent, /This order was cancelled/);
  const refreshedUnpaidCard = [...container.querySelectorAll(".order-history-card")].find((card) => card.textContent.includes("Order #101"));
  assert.equal(env.buttonByText(refreshedUnpaidCard, "Cancel order"), undefined);
  assert.match(refreshedUnpaidCard.textContent, /Cancelled/);

  // Filters update the URL and send server-side parameters; page resets to 1.
  const statusSelect = container.querySelector("#order-history-status");
  await env.setSelect(statusSelect, "fulfilled");
  await env.waitFor(() => env.requests.some((entry) => entry.url.includes("status=fulfilled")), "status filter should call the API");
  await env.waitFor(() => env.dom.window.location.search.includes("status=fulfilled"), "status filter should update the URL");
  const paymentSelect = container.querySelector("#order-history-payment");
  await env.setSelect(paymentSelect, "paid");
  await env.waitFor(() => env.requests.some((entry) => entry.url.includes("paymentStatus=paid")), "payment filter should call the API");
  const methodSelect = container.querySelector("#order-history-method");
  await env.setSelect(methodSelect, "pickup");
  await env.waitFor(() => env.requests.some((entry) => entry.url.includes("method=pickup")), "method filter should call the API");

  // Debounced search sends q after the short delay and clear search restores the list.
  const searchInput = container.querySelector("#order-history-search-input");
  await env.setInput(searchInput, "Mangoes");
  await env.wait(350);
  await env.waitFor(() => env.requests.some((entry) => entry.url.includes("q=Mangoes")), "debounced search should call the API");
  await env.waitFor(() => env.dom.window.location.search.includes("q=Mangoes"), "search should update the URL");
  await env.click(env.buttonByText(container, "Clear search"));
  await env.flush(4);
  assert.equal(container.querySelector("#order-history-search-input").value, "");

  // Next page updates URL and shows page 2.
  await env.waitFor(() => env.buttonByText(container, "Next"), "pagination controls should render");
  await env.click(env.buttonByText(container, "Next"));
  await env.waitFor(() => container.textContent.includes("Order #103"), "page 2 should render");
  await env.waitFor(() => env.dom.window.location.search.includes("page=2"), "pagination should update the URL");
  assert.match(container.textContent, /Page 2 of 2/);
  assert.equal(env.buttonByText(container, "Next").disabled, true);
});

test("order history handles loading, error retry, empty states and a 409 refresh", async (t) => {
  let attempts = 0;
  const env = await mount(t, "/src/OrderHistory.jsx", {
    wrapper: "probe",
    entries: ["/orders?q=nothing"],
    handler: async (entry) => {
      if (entry.method === "GET") {
        attempts += 1;
        if (attempts === 1) return json({ error: "Order service is unavailable" }, 500);
        if (attempts === 2) return json({ orders: [], page: 1, limit: 20, total: 0, hasMore: false, summary: { total: 2, pendingPayment: 0, inProgress: 0, completed: 2, cancelled: 0 } });
        return json({ orders: [], page: 1, limit: 20, total: 0, hasMore: false, summary: { total: 0 } });
      }
      throw new Error(`unexpected request ${entry.method} ${entry.url}`);
    },
  });
  await env.waitFor(() => env.container.textContent.includes("Order service is unavailable"), "error state should render");
  const retry = env.buttonByText(env.container, "Try again");
  assert.ok(retry, "an error state offers retry");
  await env.click(retry);
  await env.waitFor(() => env.container.textContent.includes("No orders match these search or filter choices"), "no-match state should render");
  const clear = env.buttonByText(env.container, "Clear search and filters");
  assert.ok(clear);
  await env.click(clear);
  await env.waitFor(() => env.container.textContent.includes("You have not placed an order yet"), "true empty state should render after clearing");
});

test("order history skeleton shows while loading and cancel conflicts refresh the list", async (t) => {
  const pending = deferred();
  let state = "loading";
  let getCount = 0;
  const env = await mount(t, "/src/OrderHistory.jsx", {
    entries: ["/orders"],
    handler: async (entry) => {
      if (entry.method === "GET") {
        getCount += 1;
        if (state === "loading") return pending.promise;
        return json({
          orders: [orderFixture({ canCancel: state === "refresh" })],
          page: 1, limit: 20, total: 1, hasMore: false,
          summary: { total: 1, pendingPayment: 1, inProgress: 0, completed: 0, cancelled: 0 },
        });
      }
      if (entry.method === "POST") {
        state = "refresh";
        return json({ error: "Only orders awaiting payment can be cancelled" }, 409);
      }
      throw new Error(`unexpected request ${entry.method} ${entry.url}`);
    },
  });
  await env.flush(2);
  assert.match(env.container.textContent, /Loading your orders/);
  state = "loaded";
  await env.React.act(async () => { pending.resolve(json({
    orders: [orderFixture()], page: 1, limit: 20, total: 1, hasMore: false,
    summary: { total: 1, pendingPayment: 1, inProgress: 0, completed: 0, cancelled: 0 },
  })); });
  await env.waitFor(() => env.container.textContent.includes("Order #101"), "order should render after load");

  const card = env.container.querySelector(".order-history-card");
  await env.click(env.buttonByText(card, "Cancel order"));
  const dialog = env.container.querySelector("[role='dialog']");
  await env.click(env.buttonByText(dialog, "Cancel order"));
  await env.waitFor(() => env.container.textContent.includes("Only orders awaiting payment can be cancelled"), "server message should appear after conflict");
  assert.match(env.container.textContent, /The order list was refreshed/);
  assert.equal(env.container.querySelector("[role='dialog']"), null);
  assert.ok(getCount >= 2, "the list reloads after a conflict");
});

test("order tracking shows farmer label, real timeline, exceptions, delivery eligibility and confirmation", async (t) => {
  let requested = false;
  const env = await mount(t, "/src/OrderTracking.jsx", {
    wrapper: "tracking",
    entries: ["/orders/7"],
    handler: async (entry) => {
      if (entry.method === "POST" && entry.url.includes("/order-tracking/orders/7/cancellation-requests")) {
        requested = true;
        return json({ request: { id: 1, status: "pending" }, replayed: false }, 201);
      }
      if (entry.method === "GET" && entry.url.includes("/order-tracking/orders/7")) {
        const payload = structuredClone(trackingPayload);
        if (requested) payload.cancellationRequests = [{ id: 1, fulfillment_id: 11, status: "pending", reason: "Ordered by mistake", created_at: "2026-12-02 12:00:00", updated_at: "2026-12-02 12:00:00", decided_at: null }];
        return json(payload);
      }
      throw new Error(`unexpected request ${entry.method} ${entry.url}`);
    },
  });
  await env.waitFor(() => env.container.textContent.includes("Order #7"), "tracking page should load");
  const { container } = env;
  assert.match(container.textContent, /Fulfilled by Green Valley Farm/);
  assert.match(container.textContent, /Payment confirmed/);
  assert.match(container.textContent, /Accepted by farmer/);
  assert.match(container.textContent, /Delivery exception recorded/);
  assert.match(container.textContent, /Delivery exception resolved/);
  assert.match(container.textContent, /Heavy rain on route/);
  assert.match(container.textContent, /Route reopened/);
  assert.match(container.textContent, /Delivery updates/);
  assert.match(container.textContent, /Farmer fulfillment/);
  assert.match(container.textContent, /Delivery/);
  assert.match(container.textContent, /Current approximate estimate/);
  assert.equal(container.textContent.includes("proof of delivery"), false);

  // Paid cancellation opens a confirmation dialog and submits once with the fulfillment ID.
  const requestButton = env.buttonByText(container, "Request cancellation");
  assert.ok(requestButton);
  await env.click(requestButton);
  let dialog = container.querySelector("[role='dialog']");
  assert.ok(dialog);
  assert.match(dialog.textContent, /Request cancellation\?/);
  assert.match(dialog.textContent, /must approve it/);
  await env.click(env.buttonByText(dialog, "Go back"));
  await env.flush(2);
  assert.equal(env.requests.filter((entry) => entry.method === "POST").length, 0);
  await env.click(requestButton);
  dialog = container.querySelector("[role='dialog']");
  await env.click(env.buttonByText(dialog, "Request cancellation"));
  await env.waitFor(() => container.textContent.includes("Cancellation request submitted"), "submission notice should appear");
  const posts = env.requests.filter((entry) => entry.method === "POST");
  assert.equal(posts.length, 1);
  assert.deepEqual(JSON.parse(posts[0].body), { fulfillmentId: 11 });
  assert.match(container.textContent, /Cancellation request submitted/);
  assert.match(container.textContent, /Cancellation · Pending/);
});

test("order tracking handles dispatched paid orders, unpaid cancellation, pickup and refund history", async (t) => {
  const payload = structuredClone(trackingPayload);
  payload.order.status = "confirmed";
  payload.order.paymentStatus = "paid";
  payload.order.canCancel = false;
  payload.trackingStatus = "dispatched";
  payload.events = [
    { id: 1, fulfillment_id: null, event_type: "order_placed", created_at: "2026-12-01 10:00:00", details: {} },
    { id: 2, fulfillment_id: 21, event_type: "dispatched", to_status: "dispatched", created_at: "2026-12-02 09:00:00", details: {} },
  ];
  payload.fulfillments = [{
    id: 21, status: "dispatched", updatedAt: "2026-12-02 09:00:00",
    farmer: { displayName: "" },
    items: [{ productId: 1, name: "Carrots", price: 20, qty: 2 }],
    delivery: { method: "pickup", etaState: "not_applicable", etaSource: "none", exceptions: [],
      pickupDetails: { pickupAddress: "Farm collection shed", pickupInstructions: "Call at the gate" } },
  }];
  payload.cancellationRequests = [{ id: 4, fulfillment_id: 21, status: "rejected", reason: "Too late", decision_reason: "Already dispatched", decided_by_role: "admin", created_at: "2026-12-02 10:00:00", updated_at: "2026-12-02 11:00:00", decided_at: "2026-12-02 11:00:00" }];
  payload.cancellationEvents = [{ request_id: 4, event_type: "requested", reason: "Too late", created_at: "2026-12-02 10:00:00" }];
  payload.refundRequests = [{ id: 9, fulfillment_id: 21, amount_minor: 1000, currency: "INR", status: "requested",
    reason: "Changed my mind", decision_reason: null, created_at: "2026-12-02 12:00:00", updated_at: "2026-12-02 12:00:00", completed_at: null }];
  payload.refundEvents = [{ refund_request_id: 9, from_status: null, to_status: "requested", reason: "Changed my mind", created_at: "2026-12-02 12:00:00" }];
  const env = await mount(t, "/src/OrderTracking.jsx", {
    wrapper: "tracking",
    entries: ["/orders/7"],
    handler: async () => json(payload),
  });
  await env.waitFor(() => env.container.textContent.includes("Order #7"), "tracking page should load");
  const { container } = env;
  assert.match(container.textContent, /Fulfilled by a local farmer/);
  assert.match(container.textContent, /Pickup status:\s*Dispatched/);
  assert.match(container.textContent, /Pickup location: Farm collection shed/);
  assert.match(container.textContent, /Instructions: Call at the gate/);
  assert.equal(container.textContent.includes("Current approximate estimate"), false, "pickup orders do not show delivery ETA components");
  assert.equal(container.textContent.includes("Approximate delivery window"), false);
  assert.match(container.textContent, /Cancellation requests are not available after dispatch\./);
  assert.equal(env.buttonByText(container, "Request cancellation"), undefined);
  assert.match(container.textContent, /Cancellation and refund history/);
  assert.match(container.textContent, /Cancellation · Rejected/);
  assert.match(container.textContent, /Decision: Already dispatched/);
  assert.match(container.textContent, /Decided by: Support team/);
  assert.match(container.textContent, /Refund · Requested · ₹10\.00/);
  assert.match(container.textContent, /A refund request is not a refund/);
  assert.equal(container.textContent.includes("Verified refund evidence was recorded"), false, "requested refunds never claim completion");

  // Unpaid order offers direct cancellation from the detail page, with confirmation.
  let cancelled = false;
  const unpaidPayload = structuredClone(trackingPayload);
  unpaidPayload.order.status = "pending_payment";
  unpaidPayload.order.paymentStatus = "pending";
  unpaidPayload.order.canCancel = true;
  unpaidPayload.trackingStatus = "pending_payment";
  unpaidPayload.events = [{ id: 1, fulfillment_id: null, event_type: "order_placed", created_at: "2026-12-01 10:00:00", details: {} }];
  unpaidPayload.fulfillments = [];
  const unpaidEnv = await mount(t, "/src/OrderTracking.jsx", {
    wrapper: "tracking",
    entries: ["/orders/7"],
    handler: async (entry) => {
      if (entry.method === "POST" && entry.url.endsWith("/orders/7/cancel")) {
        cancelled = true;
        return json({ order: { ...unpaidPayload.order, status: "cancelled", canCancel: false }, replayed: false });
      }
      const fresh = structuredClone(unpaidPayload);
      if (cancelled) {
        fresh.order.status = "cancelled";
        fresh.order.canCancel = false;
        fresh.trackingStatus = "cancelled";
        fresh.events.push({ id: 2, fulfillment_id: null, event_type: "order_cancelled", created_at: "2026-12-01 10:10:00", details: {} });
      }
      return json(fresh);
    },
  });
  await unpaidEnv.waitFor(() => unpaidEnv.container.textContent.includes("Order #7"), "unpaid tracking page should load");
  const unpaidCard = unpaidEnv.container;
  assert.match(unpaidCard.textContent, /no money has been taken/);
  const cancelButton = unpaidEnv.buttonByText(unpaidCard, "Cancel order");
  assert.ok(cancelButton);
  await unpaidEnv.click(cancelButton);
  const unpaidDialog = unpaidCard.querySelector("[role='dialog']");
  assert.match(unpaidDialog.textContent, /Cancel order #7\?/);
  await unpaidEnv.click(unpaidEnv.buttonByText(unpaidDialog, "Cancel order"));
  await unpaidEnv.waitFor(() => unpaidCard.textContent.includes("Order cancelled"), "unpaid cancel should refresh the order");
  const post = unpaidEnv.requests.find((entry) => entry.method === "POST");
  assert.match(post.url, /\/orders\/7\/cancel$/);
  assert.equal(unpaidEnv.buttonByText(unpaidCard, "Cancel order"), undefined);
});

test("order tracking offers refund review only after delivery and confirms before submit", async (t) => {
  const payload = structuredClone(trackingPayload);
  payload.fulfillments[0].status = "delivered";
  payload.fulfillments[0].deliveredAt = "2026-12-02 12:00:00";
  payload.fulfillments[0].delivery.exceptions = [];
  payload.refundRequests = [{ id: 9, fulfillment_id: 11, amount_minor: 1000, currency: "INR", status: "completed",
    reason: "Damaged", decision_reason: "Approved by support", created_at: "2026-12-02 12:00:00", updated_at: "2026-12-02 13:00:00", completed_at: "2026-12-02 13:00:00" }];
  const env = await mount(t, "/src/OrderTracking.jsx", {
    wrapper: "tracking",
    entries: ["/orders/7"],
    handler: async (entry) => {
      if (entry.method === "POST" && entry.url.includes("/refund-requests")) {
        return json({ request: { id: 10, status: "requested" }, replayed: false }, 201);
      }
      return json(payload);
    },
  });
  await env.waitFor(() => env.container.textContent.includes("Order #7"), "tracking page should load");
  const { container } = env;
  assert.match(container.textContent, /Refund · Completed · ₹10\.00/);
  assert.match(container.textContent, /Verified refund evidence was recorded/);
  assert.match(container.textContent, /Request refund review/);
  const refundButton = env.buttonByText(container, "Request refund review");
  await env.click(refundButton);
  const dialog = container.querySelector("[role='dialog']");
  assert.match(dialog.textContent, /does not return money immediately/);
  await env.click(env.buttonByText(dialog, "Request refund review"));
  await env.waitFor(() => env.requests.some((entry) => entry.method === "POST"), "refund request should be sent");
  const post = env.requests.find((entry) => entry.method === "POST");
  assert.match(post.url, /\/order-tracking\/orders\/7\/refund-requests$/);
  const idempotencyKey = typeof post.headers?.get === "function" ? post.headers.get("Idempotency-Key") : post.headers?.["Idempotency-Key"];
  assert.ok(idempotencyKey, "refund requests keep the idempotency key");
  await env.waitFor(() => container.textContent.includes("does not indicate that money has been returned"), "refund notice should be truthful");
});

test("notification centre filters, marks read, marks all read and handles errors and retry", async (t) => {
  let allRead = false;
  let oneRead = false;
  let failOnce = true;
  const env = await mount(t, "/src/Notifications.jsx", {
    wrapper: "notifications",
    entries: ["/notifications"],
    handler: async (entry) => {
      if (entry.method === "GET" && entry.url.includes("/notifications") && !entry.url.includes("/push/")) {
        if (failOnce) {
          failOnce = false;
          return json({ error: "Notification service is unavailable" }, 500);
        }
        const notifications = [
          { id: 1, order_id: 5, event_type: "order_confirmed", title: "Payment confirmed", body: "Order #5 is confirmed.", read_at: oneRead || allRead ? "2026-12-02 10:00:00" : null, created_at: "2026-12-02 09:00:00" },
          { id: 2, order_id: null, event_type: "refund_completed", title: "Refund evidence recorded", body: "Verified refund evidence was recorded.", read_at: "2026-12-01 10:00:00", created_at: "2026-12-01 09:00:00" },
        ];
        return json({
          notifications,
          unreadCount: (oneRead || allRead) ? 0 : 1,
          preferences: { in_app_enabled: 1, email_enabled: 0 },
        });
      }
      if (entry.method === "PATCH" && entry.url.endsWith("/notifications/1/read")) {
        oneRead = true;
        return json({ id: 1, read: true });
      }
      if (entry.method === "PATCH" && entry.url.endsWith("/notifications/read-all")) {
        allRead = true;
        return json({ updated: 1, unreadCount: 0 });
      }
      if (entry.url.includes("/push/")) {
        return json({ configured: false, subscribed: false, canEnable: false, message: "Push is not configured in this test." });
      }
      throw new Error(`unexpected request ${entry.method} ${entry.url}`);
    },
  });
  await env.waitFor(() => env.container.textContent.includes("Notification service is unavailable"), "error state should render");
  const retry = env.buttonByText(env.container, "Try again");
  assert.ok(retry);
  await env.click(retry);
  await env.waitFor(() => env.container.textContent.includes("Payment confirmed"), "notifications should load after retry");
  const { container } = env;
  assert.match(container.textContent, /1 unread notification/);
  assert.match(container.textContent, /Unread/);
  assert.match(container.textContent, /Refund evidence recorded/);
  const link = [...container.querySelectorAll("a")].find((anchor) => anchor.textContent.includes("Open order #5"));
  assert.ok(link);
  assert.equal(link.getAttribute("href"), "/orders/5");
  assert.equal(container.querySelector("#save-preferences"), null);

  // Unread filter hides read notifications.
  await env.click(env.buttonByText(container, "Unread"));
  assert.match(container.textContent, /Payment confirmed/);
  assert.equal(container.textContent.includes("Refund evidence recorded"), false);
  await env.click(env.buttonByText(container, "All"));
  assert.match(container.textContent, /Refund evidence recorded/);

  // Mark one read updates the unread summary and pill.
  await env.click(env.buttonByText(container, "Mark as read"));
  await env.waitFor(() => container.textContent.includes("All notifications are read."), "unread summary should update after mark read");
  const readCall = env.requests.find((entry) => entry.method === "PATCH" && entry.url.endsWith("/notifications/1/read"));
  assert.ok(readCall);
  assert.equal(env.buttonByText(container, "Mark as read"), undefined);
  assert.match(container.textContent, /All notifications marked as read|All notifications are read/);

  // Mark all as read calls the account-scoped endpoint.
  const env2 = await mount(t, "/src/Notifications.jsx", {
    wrapper: "notifications",
    entries: ["/notifications"],
    handler: async (entry) => {
      if (entry.method === "GET" && entry.url.includes("/notifications") && !entry.url.includes("/push/")) {
        return json({
          notifications: [{ id: 1, order_id: 5, event_type: "order_confirmed", title: "Payment confirmed", body: "Order #5 is confirmed.", read_at: null, created_at: "2026-12-02 09:00:00" }],
          unreadCount: 1,
          preferences: { in_app_enabled: 1, email_enabled: 1 },
        });
      }
      if (entry.method === "PATCH" && entry.url.endsWith("/notifications/read-all")) {
        return json({ updated: 1, unreadCount: 0 });
      }
      if (entry.url.includes("/push/")) {
        return json({ configured: false, subscribed: false, canEnable: false, message: "Push is not configured in this test." });
      }
      throw new Error(`unexpected request ${entry.method} ${entry.url}`);
    },
  });
  await env2.waitFor(() => env2.container.textContent.includes("Payment confirmed"), "second notification list should load");
  const markAll = env2.buttonByText(env2.container, "Mark all as read");
  assert.ok(markAll);
  await env2.click(markAll);
  await env2.waitFor(() => env2.container.textContent.includes("All notifications marked as read."), "mark-all notice should appear");
  assert.ok(env2.requests.some((entry) => entry.method === "PATCH" && entry.url.endsWith("/notifications/read-all")));
  assert.match(env2.container.textContent, /All notifications are read\./);
  assert.equal(env2.buttonByText(env2.container, "Mark as read"), undefined);
});

test("farmer notification links open the farmer order queue while customer links open order details", async (t) => {
  const handler = async (entry) => {
    if (entry.method === "GET" && entry.url.includes("/notifications") && !entry.url.includes("/push/")) {
      return json({
        notifications: [{ id: 4, order_id: 12, event_type: "order_confirmed", title: "New fulfillment", body: "A paid fulfillment is ready.", read_at: null, created_at: "2026-12-02 09:00:00" }],
        unreadCount: 1,
        preferences: { in_app_enabled: 1, email_enabled: 1 },
      });
    }
    if (entry.url.includes("/push/")) return json({ configured: false, subscribed: false, canEnable: false, message: "Push unavailable." });
    throw new Error(`unexpected request ${entry.method} ${entry.url}`);
  };
  const env = await mount(t, "/src/Notifications.jsx", {
    wrapper: "notifications",
    entries: ["/notifications"],
    user: { id: 3, name: "Farmer", role: "farmer" },
    handler,
  });
  await env.waitFor(() => env.container.textContent.includes("New fulfillment"), "farmer notifications should load");
  const link = [...env.container.querySelectorAll("a")].find((anchor) => anchor.textContent.includes("Open order #12"));
  assert.ok(link);
  assert.equal(link.getAttribute("href"), "/farmer/orders");
});
