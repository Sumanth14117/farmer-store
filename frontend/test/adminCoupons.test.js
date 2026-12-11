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
const coupon = (id, code) => ({
  id, code, discountType: "percentage", value: 1000, minimumSubtotalMinor: 0,
  maximumDiscountMinor: null, maxRedemptions: null, maxRedemptionsPerUser: 1,
  farmerUserId: null, farmerName: null, startsAt: null, expiresAt: null,
  active: true, archivedAt: null, productIds: [], categoryIds: [],
  usage: { total: 0, reserved: 0, consumed: 0 },
});

async function mountAdminCoupons(t, fetchImpl) {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost/" });
  const previous = { window: globalThis.window, document: globalThis.document, fetch: globalThis.fetch, BroadcastChannel: globalThis.BroadcastChannel, IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.BroadcastChannel = undefined;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.fetch = fetchImpl;
  const vite = await createServer({
    root: frontendRoot,
    configFile: false,
    esbuild: { jsx: "automatic" },
    cacheDir: path.join(os.tmpdir(), `farmer-m21-coupons-${Math.random().toString(36).slice(2)}`),
    server: { middlewareMode: true },
    appType: "custom",
    logLevel: "silent",
  });
  const container = dom.window.document.getElementById("root");
  let root;
  t.after(async () => {
    try { if (root) act(() => root.unmount()); } catch { /* Cleanup after a failed render. */ }
    await vite.close();
    dom.window.close();
    for (const [key, value] of Object.entries(previous)) globalThis[key] = value;
  });
  const [{ default: AdminCoupons }, api] = await Promise.all([
    vite.ssrLoadModule("/src/AdminCoupons.jsx"),
    vite.ssrLoadModule("/src/api.js"),
  ]);
  api.setAccessToken("m21-admin-test-token", { broadcast: false });
  root = createRoot(container);
  const flush = async (times = 1) => {
    for (let index = 0; index < times; index += 1) {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    }
  };
  await act(async () => { root.render(React.createElement(AdminCoupons)); });
  return { dom, container, flush };
}

test("admin coupon list requests bounded pages and advances to the next page", async (t) => {
  const calls = [];
  const fetchImpl = async (url) => {
    const parsed = new URL(String(url));
    calls.push(parsed);
    if (parsed.pathname.endsWith("/admin/coupons/options")) {
      return Response.json({ farmers: [], categories: [] });
    }
    if (parsed.pathname.endsWith("/admin/coupons")) {
      const offset = Number(parsed.searchParams.get("offset"));
      const limit = Number(parsed.searchParams.get("limit"));
      return Response.json({
        coupons: offset === 0 ? Array.from({ length: 25 }, (_, index) => coupon(25 - index, `PAGE${index}`)) : [coupon(26, "PAGEC")],
        pagination: { limit, offset, total: 26, hasMore: offset === 0 },
      });
    }
    throw new Error(`Unexpected request: ${parsed.pathname}`);
  };
  const { container, flush } = await mountAdminCoupons(t, fetchImpl);
  await flush(2);
  assert.match(container.textContent, /PAGE0/);
  assert.match(container.textContent, /Showing 1–25 of 26/);
  const initial = calls.find((call) => call.pathname.endsWith("/admin/coupons"));
  assert.equal(initial.searchParams.get("limit"), "25");
  assert.equal(initial.searchParams.get("offset"), "0");

  const next = [...container.querySelectorAll("button")].find((button) => button.textContent === "Next");
  await act(async () => { next.click(); });
  await flush(2);
  assert.match(container.textContent, /PAGEC/);
  assert.doesNotMatch(container.textContent, /PAGE0/);
  assert.match(container.textContent, /Showing 26–26 of 26/);
  assert.equal(calls.at(-1).searchParams.get("offset"), "25");
  const previousButton = [...container.querySelectorAll("button")].find((button) => button.textContent === "Previous");
  assert.equal(previousButton.disabled, false);
});

test("a superseded coupon response cannot overwrite newer rows or clear the current loading state", async (t) => {
  const pending = [];
  const fetchImpl = (url) => {
    const parsed = new URL(String(url));
    if (parsed.pathname.endsWith("/admin/coupons/options")) return Promise.resolve(Response.json({ farmers: [], categories: [] }));
    if (parsed.pathname.endsWith("/admin/coupons")) {
      return new Promise((resolve) => { pending.push({ parsed, resolve }); });
    }
    throw new Error(`Unexpected request: ${parsed.pathname}`);
  };
  const { dom, container, flush } = await mountAdminCoupons(t, fetchImpl);
  await flush(1);
  assert.equal(pending.length, 1, "the initial page request is in flight");

  // Changing the status filter starts a second request while the first is still pending.
  const select = container.querySelector(".farmer-admin-filters select");
  await act(async () => {
    select.value = "active";
    select.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  });
  await flush(3);
  assert.equal(pending.length, 2, "the filter change issued a superseding request");
  assert.equal(pending[1].parsed.searchParams.get("status"), "active");

  // The newer request resolves first and becomes the visible page.
  await act(async () => {
    pending[1].resolve(Response.json({
      coupons: [coupon(2, "NEWER")],
      pagination: { limit: 25, offset: 0, total: 1, hasMore: false },
    }));
  });
  await flush(2);
  assert.match(container.textContent, /NEWER/);
  assert.doesNotMatch(container.textContent, /Loading coupons/);

  // The older request then resolves with an error; it must be ignored entirely.
  await act(async () => {
    pending[0].resolve(Response.json({ error: "stale request failed" }, { status: 500 }));
  });
  await flush(2);
  assert.match(container.textContent, /NEWER/);
  assert.doesNotMatch(container.textContent, /stale request failed/);
  assert.equal(container.querySelector('[role="alert"]'), null, "a stale error must not surface");
  assert.doesNotMatch(container.textContent, /Loading coupons/);
});

test("an emptied last page recovers to the last valid page without looping", async (t) => {
  const offsets = [];
  let total = 26;
  const fetchImpl = async (url) => {
    const parsed = new URL(String(url));
    if (parsed.pathname.endsWith("/admin/coupons/options")) {
      return Response.json({ farmers: [], categories: [] });
    }
    if (parsed.pathname.endsWith("/admin/coupons")) {
      const offset = Number(parsed.searchParams.get("offset"));
      offsets.push(offset);
      if (offset === 25) {
        // The only row on page two was archived by another admin before this request.
        total = 25;
        return Response.json({ coupons: [], pagination: { limit: 25, offset: 25, total, hasMore: false } });
      }
      return Response.json({
        coupons: Array.from({ length: 25 }, (_, index) => coupon(25 - index, `PAGE${index}`)),
        pagination: { limit: 25, offset, total, hasMore: offset + 25 < total },
      });
    }
    throw new Error(`Unexpected request: ${parsed.pathname}`);
  };
  const { container, flush } = await mountAdminCoupons(t, fetchImpl);
  await flush(2);
  assert.match(container.textContent, /Showing 1–25 of 26/);

  // Start from a total that still has a second page, then remove that page.
  const next = [...container.querySelectorAll("button")].find((button) => button.textContent === "Next");
  offsets.length = 0;
  await act(async () => {
    // Simulate the pre-removal state by letting the component request page two.
    next.click();
  });
  await flush(4);

  assert.deepEqual(offsets, [25, 0], "the empty last page recovers to offset zero exactly once");
  assert.match(container.textContent, /Showing 1–25 of 25/);
  assert.doesNotMatch(container.textContent, /Loading coupons/);
  await flush(2);
  assert.deepEqual(offsets, [25, 0], "recovery must not start a request loop");
});
