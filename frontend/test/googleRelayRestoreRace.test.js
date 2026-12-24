import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import React, { act } from "react";
import { createServer } from "vite";
import { JSDOM, VirtualConsole } from "jsdom";

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

async function harness(t, url, fetchHandler) {
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", () => {});
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url, virtualConsole });
  const old = {
    window: globalThis.window,
    document: globalThis.document,
    navigator: Object.getOwnPropertyDescriptor(globalThis, "navigator"),
    fetch: globalThis.fetch,
    BroadcastChannel: globalThis.BroadcastChannel,
    Event: globalThis.Event,
    act: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: dom.window.navigator });
  globalThis.BroadcastChannel = undefined;
  globalThis.Event = dom.window.Event;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.fetch = fetchHandler;
  dom.window.matchMedia = () => ({ matches: false, media: "", addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} });
  dom.window.scrollTo = () => {};
  dom.window.scrollY = 0;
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

test("Full App at /auth/google-relay with stale cookies does not start automatic refresh", async (t) => {
  const calls = [];
  const h = await harness(t, "http://127.0.0.1:5173/auth/google-relay#state=old-state&code=old-code", (url, options = {}) => {
    const pathname = new URL(String(url), "http://127.0.0.1:5173").pathname;
    const method = options.method || "GET";
    calls.push({ pathname, method });
    if (pathname.endsWith("/auth/csrf")) return Promise.resolve(json({ csrfToken: "stale-csrf" }));
    if (pathname.endsWith("/auth/refresh")) return Promise.resolve(json({ error: "CSRF validation failed" }, 403));
    if (pathname.endsWith("/auth/google/callback")) return new Promise(() => {});
    return Promise.resolve(json({}));
  });
  const [{ default: App }, { BrowserRouter }] = await Promise.all([
    h.vite.ssrLoadModule("/src/App.jsx"),
    import("react-router-dom"),
  ]);
  await act(async () => {
    h.root.render(React.createElement(BrowserRouter, null, React.createElement(App)));
  });
  await flush();
  await flush();
  assert.equal(calls.some((call) => call.method === "POST" && call.pathname.endsWith("/auth/google/callback")), true, "the relay callback still posts");
  assert.equal(calls.some((call) => call.pathname.endsWith("/auth/refresh")), false, "the relay must not start an old-session refresh");
  assert.equal(calls.some((call) => call.pathname.endsWith("/auth/csrf")), false, "the relay must not start session restore");
});

test("AuthProvider still restores the session on a normal application route", async (t) => {
  const calls = [];
  const h = await harness(t, "http://127.0.0.1:5173/store", (url, options = {}) => {
    const pathname = new URL(String(url), "http://127.0.0.1:5173").pathname;
    calls.push({ pathname, method: options.method || "GET" });
    if (pathname.endsWith("/auth/csrf")) return Promise.resolve(json({ csrfToken: "valid-csrf" }));
    if (pathname.endsWith("/auth/refresh")) return Promise.resolve(json({
      accessToken: "normal-access",
      user: { id: 8, name: "Normal User", role: "customer" },
      csrfToken: "valid-csrf",
    }));
    if (pathname.endsWith("/auth/me")) return Promise.resolve(json({ user: { id: 8, name: "Normal User", role: "customer" } }));
    return Promise.resolve(json({}));
  });
  const [{ AuthProvider }, { useAuth }] = await Promise.all([
    h.vite.ssrLoadModule("/src/AuthContext.jsx"),
    h.vite.ssrLoadModule("/src/useAuth.js"),
  ]);
  function Probe() {
    const { user } = useAuth();
    return React.createElement("div", { "data-user": user?.name || "" });
  }
  await act(async () => {
    h.root.render(React.createElement(AuthProvider, null, React.createElement(Probe)));
  });
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (h.dom.window.document.querySelector("[data-user]")?.getAttribute("data-user") === "Normal User") break;
    await flush();
  }
  assert.equal(h.dom.window.document.querySelector("[data-user]")?.getAttribute("data-user"), "Normal User");
  assert.equal(calls.filter((call) => call.pathname.endsWith("/auth/refresh")).length, 1);
});
