import test from "node:test";
import assert from "node:assert/strict";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { createServer } from "vite";
import { JSDOM } from "jsdom";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import {
  adminOrderQuery,
  deliveryJobHint,
  deliveryJobStatusLabel,
  fulfillmentEvents,
  fulfillmentStepState,
  jobExpired,
  multiFarmerProgress,
  orderSearchSummary,
  trackingEventExplanation,
} from "../src/m22TrackingModel.js";

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const trackingPayload = {
  order: {
    id: 7, status: "confirmed", paymentStatus: "paid", currency: "INR", total: 40,
    subtotalMinor: 4000, discountMinor: 0, items: [], address: {},
    createdAt: "2026-12-01 10:00:00", paidAt: "2026-12-01 10:05:00",
  },
  trackingStatus: "processing",
  events: [
    { id: 1, fulfillment_id: null, event_type: "order_placed", created_at: "2026-12-01 10:00:00", details: {} },
    { id: 2, fulfillment_id: 11, event_type: "processing_started", to_status: "processing", created_at: "2026-12-02 09:00:00", details: {} },
    { id: 3, fulfillment_id: 12, event_type: "delivered", to_status: "delivered", created_at: "2026-12-02 08:00:00", details: {} },
  ],
  fulfillments: [
    { id: 11, status: "processing", updatedAt: "2026-12-02 09:00:00", items: [{ productId: 1, name: "Carrots", price: 20, qty: 1 }], delivery: null },
    { id: 12, status: "delivered", updatedAt: "2026-12-02 08:00:00", items: [{ productId: 2, name: "Potatoes", price: 20, qty: 1 }], delivery: null },
  ],
  deliveryQuotes: [],
  cancellationRequests: [],
  refundRequests: [],
};

const orderDetail = {
  order: { id: 5, status: "confirmed", paymentStatus: "paid", total: 20, currency: "INR", createdAt: "2026-12-01 10:00:00", address: { pincode: "570001" }, items: [] },
  customer: { id: 2, name: "M22 Buyer", email: "buyer@example.test", status: "active" },
  events: [{ id: 9, fulfillmentId: 21, actorRole: "farmer", eventType: "processing_started", toStatus: "processing", details: {}, createdAt: "2026-12-02 09:00:00" }],
  fulfillments: [{ id: 21, farmerUserId: 3, farmName: "M22 Farm", responsibleFarmerUserId: 4, responsibleFarmName: "Current Farm",
    ownershipStatus: "verified", status: "processing", updatedAt: "2026-12-02 09:00:00", items: [],
    delivery: { method: "delivery", openExceptionCount: 1, eta: { state: "stale", source: "farmer_reported",
      earliestAt: "2026-12-02T10:00:00Z", latestAt: "2026-12-02T12:00:00Z",
      lastUpdatedAt: "2026-12-02T08:00:00Z", staleReason: "responsibility_changed" } } }],
  cancellationRequests: [],
  refundRequests: [],
  notificationDeliveries: [{
    id: 77, userId: 2, eventKey: "order:5:confirmed", eventType: "order_confirmed", audience: "customer",
    status: "failed", attempts: 4, maxAttempts: 4, nextAttemptAt: null, lastAttemptAt: "2026-12-02 09:00:00",
    deliveredAt: null, expiresAt: "2099-12-02 08:00:00", errorClass: "provider_error", lastError: "provider unavailable",
    createdAt: "2026-12-02 08:00:00",
  }],
  pushConfigured: true,
  pushStatus: { configured: true, vapidStatus: "ready", workerEnabled: true, workerAvailable: true, deliveryOperational: true },
};

async function mount(t, modulePath, { fetchImpl, router = false, entries = ["/"] } = {}) {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost/" });
  const previous = {
    window: globalThis.window, document: globalThis.document, fetch: globalThis.fetch,
    BroadcastChannel: globalThis.BroadcastChannel, IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.BroadcastChannel = undefined;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.fetch = fetchImpl;
  const vite = await createServer({
    root: frontendRoot,
    configFile: false,
    esbuild: { jsx: "automatic" },
    cacheDir: path.join(os.tmpdir(), `farmer-m22-${Math.random().toString(36).slice(2)}`),
    server: { middlewareMode: true },
    appType: "custom",
    logLevel: "silent",
  });
  let root;
  t.after(async () => {
    try { if (root) act(() => root.unmount()); } catch { /* Cleanup after a failed render. */ }
    await vite.close();
    dom.window.close();
    for (const [key, value] of Object.entries(previous)) globalThis[key] = value;
  });
  const [{ default: Component }, api] = await Promise.all([
    vite.ssrLoadModule(modulePath),
    vite.ssrLoadModule("/src/api.js"),
  ]);
  api.setAccessToken("m22-frontend-test-token", { broadcast: false });
  const container = dom.window.document.getElementById("root");
  root = createRoot(container);
  const flush = async (times = 3) => {
    for (let index = 0; index < times; index += 1) {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    }
  };
  await act(async () => {
    if (router === "bare") {
      const { MemoryRouter } = await import("react-router-dom");
      root.render(React.createElement(MemoryRouter, { initialEntries: entries }, React.createElement(Component)));
    } else if (router) {
      const { MemoryRouter, Routes, Route } = await import("react-router-dom");
      root.render(React.createElement(MemoryRouter, { initialEntries: entries },
        React.createElement(Routes, null, React.createElement(Route, { path: "/orders/:id", element: React.createElement(Component) }))));
    } else {
      root.render(React.createElement(Component));
    }
  });
  return { container, flush };
}

test("M22 models describe delivery truthfully and never call a queued job delivered", () => {
  assert.equal(deliveryJobStatusLabel("retrying"), "Retry scheduled");
  assert.match(deliveryJobHint({ status: "delivered" }), /may still be offline/);
  assert.match(deliveryJobHint({ status: "failed", errorClass: "subscription_gone" }), /no longer valid/);
  assert.equal(deliveryJobHint({ status: "pending" }), "The job is stored durably and not yet sent.");
  assert.equal(orderSearchSummary(0, 0), "No orders match these filters.");
  assert.equal(orderSearchSummary(3, 1), "Showing 1 of 3 matching orders.");
  assert.equal(adminOrderQuery({ query: " 12 ", status: "all", paymentStatus: "paid", from: "2026-12-01" }), "q=12&paymentStatus=paid&from=2026-12-01");
  assert.equal(fulfillmentStepState("processing", "confirmed"), "complete");
  assert.equal(fulfillmentStepState("processing", "processing"), "current");
  assert.equal(fulfillmentStepState("processing", "packed"), "pending");
  assert.equal(fulfillmentStepState("cancelled", "packed"), "skipped");
  assert.equal(jobExpired({ expiresAt: "2026-12-01 00:00:00" }), true);
  assert.equal(jobExpired({ expiresAt: "2099-12-01 00:00:00" }), false);
  assert.equal(jobExpired({}), false);
  assert.match(trackingEventExplanation("refund_approved"), /Money has not moved yet/);
  const events = fulfillmentEvents([{ id: 1, fulfillment_id: 4 }, { id: 2, fulfillment_id: 5 }, { id: 3, fulfillment_id: 4 }], 4);
  assert.deepEqual(events.map((event) => event.id), [1, 3]);
  assert.deepEqual(multiFarmerProgress([{ status: "delivered" }, { status: "processing" }, { status: "cancelled" }]),
    { farmerCount: 3, delivered: 1, active: 1, cancelled: 1, allDelivered: false });
});

test("customer tracking shows explanations, per-farmer progress and per-fulfillment history", async (t) => {
  const { container, flush } = await mount(t, "/src/OrderTracking.jsx", {
    router: true,
    entries: ["/orders/7"],
    fetchImpl: async (url) => {
      assert.match(String(url), /\/order-tracking\/orders\/7/);
      return Response.json(trackingPayload);
    },
  });
  await flush(4);
  const text = container.textContent;
  assert.match(text, /Order #7/);
  assert.match(text, /You placed this order/);
  assert.match(text, /2 farmer fulfillments · 1 delivered · 1 in progress/);
  assert.match(text, /Status history for this fulfillment/);
  assert.match(text, /The farmer started preparing this part of your order/);
  assert.equal(container.querySelectorAll(".fulfillment-progress").length, 2);
  assert.equal(container.querySelectorAll(".fulfillment-progress li.step-current").length >= 1, true);
});

test("admin oversight searches, opens an order and retries a failed delivery after confirmation", async (t) => {
  const calls = [];
  let retried = false;
  const fetchImpl = async (url, options = {}) => {
    const value = String(url);
    calls.push({ value, method: options.method || "GET" });
    if (value.includes("/admin/order-oversight/notifications/77/retry")) {
      retried = true;
      return Response.json({ job: { id: 77, status: "pending", attempts: 0, maxAttempts: 4 } });
    }
    if (value.includes("/admin/order-oversight/orders/5")) return Response.json(orderDetail);
    if (value.includes("/admin/order-oversight/orders")) {
      return Response.json({
        orders: [{
          id: 5, customer_name: "M22 Buyer", customer_email: "buyer@example.test", status: "confirmed",
          payment_status: "paid", total: 20, currency: "INR", created_at: "2026-12-01 10:00:00",
          fulfillment_count: 1, event_count: 1, failed_notification_count: 1,
        }],
        total: 1, limit: 25, offset: 0,
      });
    }
    if (value.includes("/admin/order-oversight/notifications")) {
      return Response.json({
        deliveries: [{
          id: 77, orderId: 5, eventType: "order_confirmed", audience: "customer", status: retried ? "pending" : "failed",
          attempts: 4, maxAttempts: 4, errorClass: "provider_error", lastError: "provider unavailable",
          nextAttemptAt: null, deliveredAt: null, expiresAt: "2099-12-02 08:00:00", createdAt: "2026-12-02 08:00:00",
        }],
        summary: { pending: retried ? 1 : 0, retrying: 0, delivered: 0, failed: retried ? 0 : 1, expired: 0 },
        pushConfigured: true,
        pushStatus: { configured: true, deliveryOperational: true, workerAvailable: true },
      });
    }
    throw new Error(`Unexpected request: ${value}`);
  };
  const { container, flush } = await mount(t, "/src/AdminOrderOversight.jsx", { fetchImpl });
  await flush(4);
  assert.match(container.textContent, /M22 Buyer/);
  assert.match(container.textContent, /Failed push deliveries/);

  const statusSelect = [...container.querySelectorAll("select")][1];
  await act(async () => {
    statusSelect.value = "paid";
    statusSelect.dispatchEvent(new container.ownerDocument.defaultView.Event("change", { bubbles: true }));
  });
  const searchButton = [...container.querySelectorAll("button")].find((button) => button.textContent === "Search orders");
  await act(async () => { searchButton.click(); });
  await flush(3);
  assert.ok(calls.some((call) => call.value.includes("paymentStatus=paid")), "the payment filter reaches the API");

  const openButton = [...container.querySelectorAll("button")].find((button) => button.textContent === "Open");
  await act(async () => { openButton.click(); });
  await flush(4);
  assert.match(container.textContent, /M22 Farm/);
  assert.match(container.textContent, /Destination PIN: 570001/);
  assert.match(container.textContent, /Current responsible farmer: Current Farm/);
  assert.match(container.textContent, /Estimate needs an update/);
  assert.match(container.textContent, /Responsibility changed after this window was recorded/);
  assert.match(container.textContent, /1 open delivery exception/);
  assert.match(container.textContent, /not carrier-confirmed or proof of physical receipt/);
  assert.match(container.textContent, /Lifecycle and tracking history/);
  assert.match(container.textContent, /provider unavailable/);

  const retryButton = [...container.querySelectorAll("button")].find((button) => button.textContent === "Retry");
  await act(async () => { retryButton.click(); });
  await flush(2);
  assert.match(container.textContent, /Retry once\?/, "a retry needs an explicit confirmation");
  assert.match(container.textContent, /resets the attempt counter/, "the confirmation states that retry resets attempts");
  assert.equal(retried, false, "opening the confirmation must not send a retry");
  const confirm = [...container.querySelectorAll("button")].find((button) => button.textContent === "Confirm retry");
  await act(async () => { confirm.click(); });
  await flush(4);
  assert.equal(retried, true);
  assert.match(container.textContent, /requeued with a reset attempt counter/);
  assert.match(container.textContent, /Delivery is not guaranteed/, "a requeue is never shown as a delivery promise");
});

test("admin oversight refuses to offer a retry for an expired notification", async (t) => {
  const fetchImpl = async (url) => {
    const value = String(url);
    if (value.includes("/admin/order-oversight/orders")) return Response.json({ orders: [], total: 0, limit: 25, offset: 0 });
    if (value.includes("/admin/order-oversight/notifications")) {
      return Response.json({
        deliveries: [{
          id: 88, orderId: 5, eventType: "order_confirmed", audience: "customer", status: "failed",
          attempts: 6, maxAttempts: 6, errorClass: "provider_error", lastError: "provider unavailable",
          nextAttemptAt: null, deliveredAt: null, expiresAt: "2020-01-01 00:00:00", createdAt: "2020-01-01 00:00:00",
        }],
        summary: { pending: 0, retrying: 0, delivered: 0, failed: 1, expired: 0 },
        pushConfigured: true,
        pushStatus: { configured: true, vapidStatus: "ready", deliveryOperational: true },
      });
    }
    throw new Error(`Unexpected request: ${value}`);
  };
  const { container, flush } = await mount(t, "/src/AdminOrderOversight.jsx", { fetchImpl });
  await flush(4);
  assert.match(container.textContent, /Expired\. A new event is needed\./);
  const retryButtons = [...container.querySelectorAll("button")].filter((button) => button.textContent === "Retry");
  assert.equal(retryButtons.length, 0, "an expired job cannot be retried from the UI");
});

test("admin oversight hides retry while the delivery worker is not operational", async (t) => {
  const fetchImpl = async (url) => {
    const value = String(url);
    if (value.includes("/admin/order-oversight/orders")) return Response.json({ orders: [], total: 0, limit: 25, offset: 0 });
    if (value.includes("/admin/order-oversight/notifications")) {
      return Response.json({
        deliveries: [{
          id: 89, orderId: 5, eventType: "order_confirmed", audience: "customer", status: "failed",
          attempts: 4, maxAttempts: 6, errorClass: "provider_error", lastError: "provider unavailable",
          nextAttemptAt: null, deliveredAt: null, expiresAt: "2099-01-01 00:00:00", createdAt: "2026-01-01 00:00:00",
        }],
        summary: { pending: 0, retrying: 0, delivered: 0, failed: 1, expired: 0 },
        pushConfigured: true,
        pushStatus: { configured: true, deliveryOperational: false, deliveryReason: "worker_unavailable" },
      });
    }
    throw new Error(`Unexpected request: ${value}`);
  };
  const { container, flush } = await mount(t, "/src/AdminOrderOversight.jsx", { fetchImpl });
  await flush(4);
  assert.match(container.textContent, /Retry unavailable until push delivery is operational/);
  assert.equal([...container.querySelectorAll("button")].some((button) => button.textContent === "Retry"), false);
});

test("admin oversight shows honest empty and unconfigured push states", async (t) => {
  const fetchImpl = async (url) => {
    const value = String(url);
    if (value.includes("/admin/order-oversight/orders")) return Response.json({ orders: [], total: 0, limit: 25, offset: 0 });
    if (value.includes("/admin/order-oversight/notifications")) {
      return Response.json({ deliveries: [], summary: { pending: 0, retrying: 0, delivered: 0, failed: 0, expired: 0 }, pushConfigured: false });
    }
    throw new Error(`Unexpected request: ${value}`);
  };
  const { container, flush } = await mount(t, "/src/AdminOrderOversight.jsx", { fetchImpl });
  await flush(4);
  assert.match(container.textContent, /No orders match these filters/);
  assert.match(container.textContent, /No failed push delivery is recorded/);
  assert.match(container.textContent, /Push delivery is not configured on this server/);
});

test("notification centre shows unread state and links an order", async (t) => {
  const fetchImpl = async (url) => {
    const value = String(url);
    if (value.includes("/notifications") && !value.includes("/push/")) {
      return Response.json({
        notifications: [
          { id: 1, order_id: 5, event_type: "order_confirmed", title: "Payment confirmed", body: "Order #5 is confirmed.", read_at: null, created_at: "2026-12-02 09:00:00" },
          { id: 2, order_id: null, event_type: "refund_completed", title: "Refund evidence recorded", body: "Verified refund evidence was recorded.", read_at: "2026-12-02 10:00:00", created_at: "2026-12-02 08:00:00" },
        ],
        preferences: { in_app_enabled: 1, email_enabled: 1 },
      });
    }
    throw new Error(`Unexpected request: ${value}`);
  };
  const { container, flush } = await mount(t, "/src/Notifications.jsx", { fetchImpl, router: "bare" });
  await flush(4);
  assert.match(container.textContent, /1 unread notification/);
  const link = [...container.querySelectorAll("a")].find((anchor) => anchor.textContent.includes("Open order #5"));
  assert.ok(link, "an order notification links to its order");
  assert.equal(link.getAttribute("href"), "/orders/5");
});


test("customer tracking labels stale ETA separately from manually reported fulfillment progress", async (t) => {
  const payload = structuredClone(trackingPayload);
  payload.fulfillments[0].delivery = {
    method: "delivery",
    distanceMeters: 1200,
    etaApproximate: true,
    etaState: "stale",
    etaSource: "farmer_reported",
    etaLastUpdatedAt: "2026-12-02 08:00:00",
    etaStaleReason: "progress_changed",
    earliestAt: "2026-12-02T10:00:00Z",
    latestAt: "2026-12-02T12:00:00Z",
  };
  const { container, flush } = await mount(t, "/src/OrderTracking.jsx", {
    router: true,
    entries: ["/orders/7"],
    fetchImpl: async () => Response.json(payload),
  });
  await flush(4);
  assert.match(container.textContent, /Estimate needs an update/);
  assert.match(container.textContent, /Reported by the responsible farmer/);
  assert.match(container.textContent, /Last recorded window \(stale\)/);
  assert.match(container.textContent, /Fulfillment progress changed after this window was recorded/);
  assert.match(container.textContent, /shown in your local time/);
  assert.match(container.textContent, /not independent proof of physical receipt/);
});

test("customer tracking shows pickup details or a clear unavailable state", async (t) => {
  const payload = structuredClone(trackingPayload);
  payload.deliveryQuotes = [{ method: "pickup", pickupDetails: { pickupAddress: "  ", pickupInstructions: "" } }];
  const { container, flush } = await mount(t, "/src/OrderTracking.jsx", {
    router: true,
    entries: ["/orders/7"],
    fetchImpl: async () => Response.json(payload),
  });
  await flush(4);
  assert.match(container.textContent, /Pickup location and instructions are currently unavailable/);
  assert.equal(container.querySelector(".delivery-summary address"), null);
  assert.equal(container.querySelectorAll(".fulfillment-card address").length, 0);
});

test("customer tracking renders the configured pickup location and instructions", async (t) => {
  const payload = structuredClone(trackingPayload);
  payload.deliveryQuotes = [{ method: "pickup", pickupDetails: {
    pickupAddress: "Configured collection point", pickupInstructions: "Use the pickup desk",
  } }];
  const { container, flush } = await mount(t, "/src/OrderTracking.jsx", {
    router: true,
    entries: ["/orders/7"],
    fetchImpl: async () => Response.json(payload),
  });
  await flush(4);
  assert.match(container.textContent, /Pickup location: Configured collection point/);
  assert.match(container.textContent, /Instructions: Use the pickup desk/);
});

test("customer tracking renders fulfillment pickup details and handles absent details", async (t) => {
  const detailed = structuredClone(trackingPayload);
  detailed.fulfillments[0].delivery = {
    method: "pickup",
    pickupDetails: { pickupAddress: "Farm collection shed", pickupInstructions: "Call at the gate" },
  };
  const rendered = await mount(t, "/src/OrderTracking.jsx", {
    router: true,
    entries: ["/orders/7"],
    fetchImpl: async () => Response.json(detailed),
  });
  await rendered.flush(4);
  const summary = rendered.container.querySelector(".delivery-summary");
  assert.ok(summary, "a pickup fulfillment renders its delivery summary");
  assert.match(summary.textContent, /Pickup location: Farm collection shed/);
  assert.match(summary.textContent, /Instructions: Call at the gate/);

  for (const pickupDetails of [null, undefined]) {
    const payload = structuredClone(trackingPayload);
    payload.fulfillments[0].delivery = { method: "pickup", ...(pickupDetails === undefined ? {} : { pickupDetails }) };
    const unavailable = await mount(t, "/src/OrderTracking.jsx", {
      router: true,
      entries: ["/orders/7"],
      fetchImpl: async () => Response.json(payload),
    });
    await unavailable.flush(4);
    const unavailableSummary = unavailable.container.querySelector(".delivery-summary");
    assert.ok(unavailableSummary);
    assert.match(unavailableSummary.textContent, /Pickup location and instructions are currently unavailable/);
    assert.equal(unavailableSummary.querySelector("address"), null);
  }
});
