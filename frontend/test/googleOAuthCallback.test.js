import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import React, { act } from "react";
import { createServer } from "vite";
import { JSDOM } from "jsdom";
import { MemoryRouter, Route, Routes } from "react-router-dom";

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

async function harness(t, url, fetchHandler) {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url });
  const old = {
    window: globalThis.window, document: globalThis.document,
    navigator: Object.getOwnPropertyDescriptor(globalThis, "navigator"),
    fetch: globalThis.fetch, BroadcastChannel: globalThis.BroadcastChannel,
    Event: globalThis.Event, act: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: dom.window.navigator });
  globalThis.BroadcastChannel = undefined;
  globalThis.Event = dom.window.Event;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.fetch = fetchHandler;
  const { createRoot } = await import("react-dom/client");
  const vite = await createServer({
    root: frontendRoot,
    configFile: path.join(frontendRoot, "vite.config.js"),
    server: { middlewareMode: true },
    optimizeDeps: { noDiscovery: true, include: [] },
    appType: "custom",
  });
  const root = createRoot(dom.window.document.getElementById("root"));
  t.after(async () => {
    await act(async () => root.unmount());
    await vite.close();
    dom.window.close();
    globalThis.fetch = old.fetch;
    globalThis.window = old.window;
    globalThis.document = old.document;
    globalThis.BroadcastChannel = old.BroadcastChannel;
    globalThis.Event = old.Event;
    globalThis.IS_REACT_ACT_ENVIRONMENT = old.act;
    if (old.navigator) Object.defineProperty(globalThis, "navigator", old.navigator);
    else delete globalThis.navigator;
  });
  return { dom, root, vite };
}

async function flush() {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

async function renderCallback(t, url, fetchHandler, { storedReturnTo } = {}) {
  const h = await harness(t, url, fetchHandler);
  if (storedReturnTo !== undefined) h.dom.window.sessionStorage.setItem("fs:returnTo", storedReturnTo);
  const { default: AuthCallback } = await h.vite.ssrLoadModule("/src/AuthCallback.jsx");
  const { AuthContext } = await h.vite.ssrLoadModule("/src/authContext.js");
  const logins = [];
  const location = new URL(url);
  const element = React.createElement(
    AuthContext.Provider,
    { value: { login: (...args) => logins.push(args) } },
    React.createElement(
      MemoryRouter,
      { initialEntries: [location.pathname + location.search] },
      React.createElement(
        Routes,
        null,
        React.createElement(Route, { path: "/auth/callback", element: React.createElement(AuthCallback) }),
        React.createElement(Route, { path: "/store", element: React.createElement("div", null, "Store destination") }),
        React.createElement(Route, { path: "/orders", element: React.createElement("div", null, "Orders destination") }),
        React.createElement(Route, { path: "/login", element: React.createElement("div", null, "Login destination") }),
        React.createElement(Route, { path: "/profile", element: React.createElement("div", null, "Profile destination") }),
      ),
    ),
  );
  await act(async () => { h.root.render(element); });
  await flush();
  return { ...h, logins };
}

test("callback shows loading text, verifies the backend session, and redirects", async (t) => {
  let releaseRefresh;
  const calls = [];
  const { dom, logins } = await renderCallback(t, "http://127.0.0.1:5173/auth/callback?google=success", (url, options = {}) => {
    const pathname = new URL(String(url), "http://127.0.0.1:5173").pathname;
    calls.push({ pathname, method: options.method || "GET" });
    if (pathname.endsWith("/auth/csrf")) return Promise.resolve(json({ csrfToken: "csrf-1" }));
    if (pathname.endsWith("/auth/refresh")) return new Promise((resolve) => { releaseRefresh = resolve; });
    return Promise.resolve(json({}));
  }, { storedReturnTo: "/orders" });

  assert.match(dom.window.document.body.textContent, /Completing your Google sign-in\.\.\./);
  assert.equal(dom.window.document.querySelector('[data-oauth-callback="loading"]')?.getAttribute("role"), "status");
  assert.equal(logins.length, 0, "google=success alone must not sign the user in");

  await act(async () => {
    releaseRefresh(json({ accessToken: "verified-access", user: { id: 7, email: "google@example.test" }, csrfToken: "csrf-2" }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  assert.equal(logins.length, 1);
  assert.equal(logins[0][0], "verified-access");
  assert.equal(logins[0][1].email, "google@example.test");
  assert.equal(calls.some((call) => call.pathname.endsWith("/auth/refresh") && call.method === "POST"), true);
  assert.equal(dom.window.sessionStorage.getItem("fs:returnTo"), null, "stored return destination is cleared after success");
  assert.match(dom.window.document.body.textContent, /Orders destination/, "the safe return destination renders");
});

test("google=success without a backend-confirmed session shows an error, not a blank page", async (t) => {
  const { dom, logins } = await renderCallback(t, "http://127.0.0.1:5173/auth/callback?google=success", () => Promise.resolve(json({})));
  assert.equal(logins.length, 0, "no session may be created from the query parameter");
  const alert = dom.window.document.querySelector('[role="alert"]');
  assert.ok(alert, "a failure state must render");
  assert.match(alert.textContent, /No valid sign-in session was returned/);
  assert.ok(dom.window.document.querySelector('a[href="/login"]'), "a safe way back to sign in is present");
});

test("invalid_state shows a useful error and a login retry link", async (t) => {
  let fetched = 0;
  const { dom, logins } = await renderCallback(t, "http://127.0.0.1:5173/auth/callback?error=invalid_state", () => {
    fetched += 1;
    return Promise.resolve(json({}));
  });
  assert.equal(fetched, 0, "an error callback must not attempt a session restore");
  assert.equal(logins.length, 0);
  const alert = dom.window.document.querySelector('[role="alert"]');
  assert.ok(alert);
  assert.match(alert.textContent, /sign-in request was not valid/);
  const link = dom.window.document.querySelector('a[href="/login"]');
  assert.ok(link, "the callback failure offers a retry path");
  assert.match(link.textContent, /Return to sign in/);
});

for (const [error, pattern] of [
  ["expired_flow", /took too long or was already used/],
  ["access_denied", /cancelled/],
  ["account_suspended", /suspended/],
  ["google_signin_failed", /could not be completed/],
]) {
  test(`OAuth failure ${error} shows a distinct message and never stays blank`, async (t) => {
    const { dom } = await renderCallback(t, `http://127.0.0.1:5173/auth/callback?error=${error}`, () => Promise.resolve(json({})));
    const alert = dom.window.document.querySelector('[role="alert"]');
    assert.ok(alert, `${error} must render an error state`);
    assert.match(alert.textContent, pattern);
    assert.ok(dom.window.document.querySelector('a[href="/login"]'));
  });
}

test("an unreachable sign-in service renders an error with a retry link", async (t) => {
  const { dom, logins } = await renderCallback(t, "http://127.0.0.1:5173/auth/callback?google=success", () => Promise.reject(new TypeError("Failed to fetch")));
  assert.equal(logins.length, 0);
  const alert = dom.window.document.querySelector('[role="alert"]');
  assert.ok(alert);
  assert.match(alert.textContent, /could not be reached/);
  assert.ok(dom.window.document.querySelector('a[href="/login"]'));
});

test("a callback returnTo cannot point back at the callback route or another origin", async (t) => {
  const h = await harness(t, "http://127.0.0.1:5173/auth/callback", () => Promise.resolve(json({})));
  const { safeCallbackReturnTo, authCallbackErrorMessage } = await h.vite.ssrLoadModule("/src/oauthCallbackModel.js");
  assert.equal(safeCallbackReturnTo("/auth/callback?google=success"), "/marketplace");
  assert.equal(safeCallbackReturnTo("/auth/callback"), "/marketplace");
  assert.equal(safeCallbackReturnTo("//evil.test/store"), "/marketplace");
  assert.equal(safeCallbackReturnTo("/orders"), "/orders");
  assert.match(authCallbackErrorMessage("invalid_state"), /not valid/);
  assert.match(authCallbackErrorMessage("unknown_error"), /could not be completed/);
});

test("google=success restores the session and renders the authenticated navbar", async (t) => {
  const requests = [];
  const fetchHandler = (url, options = {}) => {
    const pathname = new URL(String(url), "http://127.0.0.1:5173").pathname;
    const method = options.method || "GET";
    const headers = new Headers(options.headers || {});
    requests.push({
      pathname,
      method,
      credentials: options.credentials,
      csrf: headers.get("X-CSRF-Token"),
      authorization: headers.get("Authorization"),
    });
    if (pathname.endsWith("/auth/csrf")) return Promise.resolve(json({ csrfToken: "csrf-restore" }));
    if (pathname.endsWith("/auth/refresh")) return Promise.resolve(json({
      accessToken: "restored-access",
      user: { id: 7, name: "Google Customer", email: "google@example.test", role: "customer" },
      csrfToken: "csrf-restore",
    }));
    if (pathname.endsWith("/auth/me")) return Promise.resolve(json({ user: { id: 7, name: "Google Customer", email: "google@example.test", role: "customer" } }));
    return Promise.reject(new Error(`unexpected request ${method} ${pathname}`));
  };
  const h = await harness(t, "http://127.0.0.1:5173/auth/callback?google=success", fetchHandler);
  h.dom.window.matchMedia = () => ({ matches: false, media: "", addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} });
  const [{ default: AuthCallback }, { default: Navbar }, { AuthProvider }, { ThemeProvider }] = await Promise.all([
    h.vite.ssrLoadModule("/src/AuthCallback.jsx"),
    h.vite.ssrLoadModule("/src/Navbar.jsx"),
    h.vite.ssrLoadModule("/src/AuthContext.jsx"),
    h.vite.ssrLoadModule("/src/ThemeContext.jsx"),
  ]);
  const { MemoryRouter, Routes, Route } = await import("react-router-dom");
  const container = h.dom.window.document.getElementById("root");
  await act(async () => {
    h.root.render(
      React.createElement(AuthProvider, null,
        React.createElement(ThemeProvider, null,
          React.createElement(MemoryRouter, { initialEntries: ["/auth/callback?google=success"] },
            React.createElement(Navbar, { cart: [] }),
            React.createElement(Routes, null,
              React.createElement(Route, { path: "/auth/callback", element: React.createElement(AuthCallback) }),
              React.createElement(Route, { path: "/marketplace", element: React.createElement("div", null, "Marketplace destination") })
            )
          )
        )
      )
    );
  });
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (container.querySelector(".nav-account-name")?.textContent === "Google Customer") break;
    await flush();
  }
  assert.equal(container.querySelector(".nav-account-name")?.textContent, "Google Customer", "the navbar shows the backend-confirmed user");
  assert.equal(container.querySelector(".nav-guest-actions"), null, "Sign in and Sign up are replaced by the account menu");
  assert.doesNotMatch(container.textContent, /Sign in|Sign up/);
  assert.match(container.textContent, /Marketplace destination/);
  assert.ok(requests.some((item) => item.pathname.endsWith("/auth/csrf") && item.credentials === "include"), "session initialization requests CSRF with credentials");
  const refreshCalls = requests.filter((item) => item.pathname.endsWith("/auth/refresh"));
  assert.equal(refreshCalls.length, 1, "the callback and app restore share one refresh request");
  assert.equal(refreshCalls[0].method, "POST");
  assert.equal(refreshCalls[0].credentials, "include");
  assert.equal(refreshCalls[0].csrf, "csrf-restore", "refresh sends the CSRF proof header");
});

test("the callback route is statically imported so a chunk failure cannot blank the page", () => {
  const app = readFileSync(fileURLToPath(new URL("../src/App.jsx", import.meta.url)), "utf8");
  assert.match(app, /import AuthCallback from "\.\/AuthCallback"/);
  assert.doesNotMatch(app, /lazy\(\(\) => import\("\.\/AuthCallback"\)\)/);
});
