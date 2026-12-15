import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { createServer } from "vite";
import { JSDOM } from "jsdom";

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const farmer = { public_id: "98d0a85e-bf2d-4a75-8760-8bb19d885c40", farm_name: "Green Valley Farm", city: "Mysuru", district: "Mysuru", state: "Karnataka", pincode: "570001", proximity: { match: "city" }, product_count: 3 };
const product = { id: 1, name: "Vine Tomatoes", price: 40, unit: "kg", quantity: 12, category: "Vegetables", image: "tomatoes.svg" };
const categories = [{ id: 1, name: "Vegetables", product_count: 2 }, { id: 2, name: "Fruits", product_count: 1 }];

function response(body, status = 200) { return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }); }
async function flush() { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); }
async function waitFor(check, message) { for (let i = 0; i < 40; i += 1) { if (check()) return; await flush(); } throw new Error(message); }

async function setup(t, { nearby = { farmers: [farmer], total: 1 }, optionalFailure = false, reducedMotion = false, returning = false, routeAware = false, manualTimers = false } = {}) {
  const dom = new JSDOM("<!doctype html><html><body><div id=\"root\"></div></body></html>", { url: "http://localhost/" });
  const previous = { window: globalThis.window, document: globalThis.document, navigator: Object.getOwnPropertyDescriptor(globalThis, "navigator"), Event: globalThis.Event, fetch: globalThis.fetch, BroadcastChannel: globalThis.BroadcastChannel, IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT };
  globalThis.window = dom.window; globalThis.document = dom.window.document; Object.defineProperty(globalThis, "navigator", { configurable: true, value: dom.window.navigator }); globalThis.Event = dom.window.Event; globalThis.BroadcastChannel = undefined; globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  dom.window.matchMedia = query => ({ matches: query.includes("prefers-reduced-motion") ? reducedMotion : query.includes("hover"), media: query, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} });
  const pendingTimers = [];
  if (manualTimers) {
    dom.window.setTimeout = (callback, delay = 0) => { const timer = { callback, delay, cleared: false }; pendingTimers.push(timer); return timer; };
    dom.window.clearTimeout = timer => { if (timer) timer.cleared = true; };
  }
  dom.window.localStorage.clear();
  dom.window.sessionStorage.clear();
  if (returning) dom.window.sessionStorage.setItem("farmer-store-landing-intro-shown", "1");
  const requests = [];
  globalThis.fetch = async (url, options = {}) => {
    const value = String(url); requests.push({ url: value, options });
    if (value.includes("/marketplace/featured")) return optionalFailure ? response({ error: "unavailable" }, 503) : response({ products: [product] });
    if (value.includes("/products/categories")) return optionalFailure ? response({ error: "unavailable" }, 503) : response({ categories });
    if (value.includes("/marketplace/farmers")) return response(nearby);
    throw new Error(`unexpected request ${value}`);
  };
  const vite = await createServer({ root: frontendRoot, server: { middlewareMode: true }, appType: "custom", logLevel: "silent" });
  const [{ default: LandingPage }, { WishlistProvider }, { AuthContext }, { MemoryRouter, Routes, Route, Link }] = await Promise.all([
    vite.ssrLoadModule("/src/LandingPage.jsx"), vite.ssrLoadModule("/src/WishlistContext.jsx"), vite.ssrLoadModule("/src/authContext.js"), import("react-router-dom")
  ]);
  const container = dom.window.document.getElementById("root");
  const root = createRoot(container);
  const auth = { user: null, loading: false, login() {}, logout() {}, setUser() {} };
  const landing = React.createElement(LandingPage, { onAdd: async () => {} });
  const routeContent = routeAware ? React.createElement(Routes, null,
    React.createElement(Route, { path: "/", element: landing }),
    React.createElement(Route, { path: "/store", element: React.createElement("main", null, React.createElement(Link, { to: "/" }, "Return home")) })) : landing;
  await act(async () => root.render(React.createElement(AuthContext.Provider, { value: auth }, React.createElement(WishlistProvider, null, React.createElement(MemoryRouter, null, routeContent)))));
  t.after(async () => { await act(async () => root.unmount()); await vite.close(); dom.window.close(); globalThis.fetch = previous.fetch; globalThis.window = previous.window; globalThis.document = previous.document; globalThis.Event = previous.Event; globalThis.BroadcastChannel = previous.BroadcastChannel; globalThis.IS_REACT_ACT_ENVIRONMENT = previous.IS_REACT_ACT_ENVIRONMENT; if (previous.navigator) Object.defineProperty(globalThis, "navigator", previous.navigator); else delete globalThis.navigator; });
  return { dom, requests, pendingTimers };
}

test("landing page loads marketplace sections and keeps working when optional APIs fail", async t => {
  const { dom, requests } = await setup(t, { optionalFailure: true });
  const body = dom.window.document.body;
  assert.match(body.textContent, /Fresh from our farms/);
  assert.ok(body.querySelector('a[href="/store"]'));
  assert.ok(body.querySelector('a[href="/login"]'));
  assert.ok(body.querySelector('a[href="/signup"]'));
  assert.ok(body.querySelector('a[href="/nearby"]'));
  assert.ok(body.querySelector('a[href="/farmer-application"]'));
  await waitFor(() => requests.length >= 2, "featured requests did not run");
  await waitFor(() => body.textContent.includes("Current listings could not be loaded"), "failed listing API did not show an unavailable state");
});

test("featured products and categories render only data returned by the marketplace APIs", async t => {
  const { dom } = await setup(t);
  await waitFor(() => dom.window.document.body.textContent.includes("Vine Tomatoes"), "featured listing did not appear");
  const body = dom.window.document.body;
  assert.match(body.textContent, /₹40\.00/);
  assert.match(body.textContent, /2 listings/);
  assert.ok(body.querySelector('a[href="/products/1"]'));
});

test("farmer search uses the public locality API and renders returned farmer profile", async t => {
  const { dom, requests } = await setup(t);
  const body = dom.window.document.body;
  const input = body.querySelector("#landing-place");
  await act(async () => { Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value").set.call(input, "Mysuru"); input._valueTracker?.setValue("__stale__"); input.dispatchEvent(new dom.window.InputEvent("input", { bubbles: true, data: "Mysuru", inputType: "insertText" })); input.dispatchEvent(new dom.window.Event("change", { bubbles: true })); });
  await act(async () => body.querySelector(".landing-farmer-search").dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })));
  await waitFor(() => body.textContent.includes("Green Valley Farm"), `farmer result did not render; requests=${JSON.stringify(requests.map(item => item.url))}; status=${body.querySelector(".landing-search-status")?.textContent}; error=${body.querySelector(".landing-error")?.textContent}; input=${input.value}`);
  assert.ok(requests.some(request => request.url.includes("/marketplace/farmers?") && request.url.includes("location=Mysuru")));
  assert.ok(body.querySelector('a[href="/farmers/98d0a85e-bf2d-4a75-8760-8bb19d885c40"]'));
  assert.match(body.textContent, /Same city or village/);
});

test("the first-visit intro shows only the official mark and name, then reveals the page", async t => {
  const { dom } = await setup(t);
  const body = dom.window.document.body;
  const intro = body.querySelector(".landing-intro");
  assert.ok(intro, "first visit should show the optional intro");
  assert.equal(intro.querySelector("img").getAttribute("src"), "/images/farmer-store-logo.webp");
  assert.equal(intro.querySelector(".landing-intro-name").textContent, "Farmer Store");
  assert.equal(intro.querySelectorAll(".landing-intro-letter").length, 12);
  assert.equal(intro.querySelector(".landing-intro-tagline").textContent, "From Our Farms, Fresh to You.");
  assert.equal(intro.querySelectorAll("button, a, p, svg").length, 0);
  assert.equal(intro.querySelector(".landing-intro-lockup").getAttribute("aria-hidden"), "true");
  assert.ok(body.querySelector(".landing-content").hasAttribute("inert"), "underlying site must be inert during the intro");
  assert.equal(dom.window.sessionStorage.getItem("farmer-store-landing-intro-shown"), "1");
  assert.equal(dom.window.document.body.style.overflow, "hidden");
  await act(async () => { const event = new dom.window.Event("animationend", { bubbles: true }); Object.defineProperty(event, "animationName", { value: "landing-intro-exit" }); intro.dispatchEvent(event); });
  assert.equal(body.querySelector(".landing-intro"), null, "the exit animation should finish the intro");
  assert.equal(body.querySelector(".landing-content").hasAttribute("inert"), false);
  assert.equal(dom.window.document.body.style.overflow, "");
});

test("intro motion timings preserve logo-first sequence and finish within 4.5 seconds", async () => {
  const css = await readFile(path.join(frontendRoot, "src", "LandingPage.css"), "utf8");
  const jsx = await readFile(path.join(frontendRoot, "src", "LandingPage.jsx"), "utf8");
  assert.match(css, /landing-intro-mark-slide\s+\.7s[^;]*\.5s/);
  assert.match(css, /landing-intro-letter\s+200ms[^;]*1\.2s \+ var\(--letter-index\) \* 118ms/);
  assert.match(css, /landing-intro-tagline\s+500ms[^;]*2\.7s/);
  assert.match(css, /landing-intro-exit 1\.3s[^;]*3\.2s/);
  assert.match(jsx, /src="\/images\/farmer-store-logo\.webp"/);
  assert.ok(css.includes("height:calc(var(--intro-mark-width) * .76)"));
  assert.match(css, /landing-intro-mark \{[^}]*mix-blend-mode:multiply/);
  assert.match(css, /@media \(prefers-reduced-motion:reduce\)/);
});

test("intro lockup fits all requested viewport widths without wrapping", async () => {
  const css = await readFile(path.join(frontendRoot, "src", "LandingPage.css"), "utf8");
  const widths = [1536, 1366, 768, 390, 360];
  const clamp = (minimum, preferred, maximum) => Math.max(minimum, Math.min(preferred, maximum));
  for (const viewport of widths) {
    const mark = clamp(86, viewport * 0.16, 200);
    const word = clamp(150, viewport * 0.42, 430);
    const gap = clamp(12, viewport * 0.03, 36);
    assert.ok(mark + word + gap <= viewport, `lockup exceeds ${viewport}px viewport`);
  }
  assert.match(css, /\.landing-intro-name[^}]*white-space:nowrap/);
  assert.match(css, /\.landing-intro-tagline[^}]*white-space:nowrap/);
});

test("intro timeout fallback releases the page when animationend never fires", async t => {
  const { dom, pendingTimers } = await setup(t, { manualTimers: true });
  const body = dom.window.document.body;
  assert.ok(body.querySelector(".landing-intro"));
  const fallback = pendingTimers.find(timer => timer.delay === 4500 && !timer.cleared);
  assert.ok(fallback, "a 4.5-second fallback timer should be scheduled");
  await act(async () => fallback.callback());
  assert.equal(body.querySelector(".landing-intro"), null);
  assert.equal(body.querySelector(".landing-content").hasAttribute("inert"), false);
  assert.equal(body.style.overflow, "");
});

test("intro does not replay after navigating away and back within the same tab", async t => {
  const { dom } = await setup(t, { routeAware: true });
  const body = dom.window.document.body;
  assert.ok(body.querySelector(".landing-intro"));
  await act(async () => body.querySelector('a[href="/store"]').dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true })));
  assert.match(body.textContent, /Return home/);
  await act(async () => body.querySelector('a[href="/"]').dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true })));
  assert.equal(body.querySelector(".landing-intro"), null);
});

test("mobile navigation toggles after the intro completes", async t => {
  const { dom } = await setup(t, { returning: true });
  const body = dom.window.document.body;
  const toggle = body.querySelector(".landing-menu-toggle");
  await act(async () => toggle.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })));
  assert.equal(toggle.getAttribute("aria-expanded"), "true");
  assert.ok(body.querySelector("#landing-navigation").classList.contains("is-open"));
  await act(async () => body.querySelector('#landing-navigation a[href="/store"]').dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true })));
  assert.ok(!body.querySelector("#landing-navigation").classList.contains("is-open"));
});

test("reduced-motion preference shows a static brand lockup briefly", async t => {
  const reduced = await setup(t, { reducedMotion: true, manualTimers: true });
  const intro = reduced.dom.window.document.querySelector(".landing-intro");
  assert.ok(intro, "reduced motion should show the completed brand lockup briefly");
  assert.equal(intro.querySelector(".landing-intro-name").textContent, "Farmer Store");
  const briefTimer = reduced.pendingTimers.find(timer => timer.delay === 100 && !timer.cleared);
  assert.ok(briefTimer, "reduced-motion intro should use a nearly immediate timeout");
  await act(async () => briefTimer.callback());
  assert.equal(reduced.dom.window.document.querySelector(".landing-intro"), null);
});

test("returning visitors skip the opening animation", async t => {
  const returning = await setup(t, { returning: true });
  assert.equal(returning.dom.window.document.querySelector(".landing-intro"), null);
});

test("follow your appetite category tiles become visible after categories load", async t => {
  const { dom } = await setup(t);
  await waitFor(() => dom.window.document.body.textContent.includes("2 listings"), "categories did not render");
  const tile = dom.window.document.querySelector(".landing-category-tile");
  assert.ok(tile, "category tile rendered");
  assert.ok(tile.classList.contains("is-visible"), "category tile must be revealed, not stuck invisible");
});
