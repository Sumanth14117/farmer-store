import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import React, { act } from "react";
import { createServer } from "vite";
import { JSDOM } from "jsdom";

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

test("a stale refresh 403 cannot clear a newer React user or access token", async (t) => {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://127.0.0.1:5173/store" });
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
  let releaseOldRefresh;
  let markRefreshStarted;
  const refreshStarted = new Promise((resolve) => { markRefreshStarted = resolve; });
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    const pathname = new URL(String(url), "http://127.0.0.1:5173").pathname;
    const headers = new Headers(options.headers || {});
    calls.push({ pathname, authorization: headers.get("Authorization") });
    if (pathname.endsWith("/auth/csrf")) return json({ csrfToken: "old-csrf" });
    if (pathname.endsWith("/auth/refresh")) {
      markRefreshStarted();
      await new Promise((resolve) => { releaseOldRefresh = resolve; });
      return json({ error: "CSRF validation failed" }, 403);
    }
    if (pathname.endsWith("/orders")) return json({ orders: [] });
    return json({});
  };
  const vite = await createServer({
    root: frontendRoot,
    configFile: path.join(frontendRoot, "vite.config.js"),
    server: { middlewareMode: true },
    optimizeDeps: { noDiscovery: true, include: [] },
    appType: "custom",
  });
  const { createRoot } = await import("react-dom/client");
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
  const [{ AuthProvider }, { useAuth }, api] = await Promise.all([
    vite.ssrLoadModule("/src/AuthContext.jsx"),
    vite.ssrLoadModule("/src/useAuth.js"),
    vite.ssrLoadModule("/src/api.js"),
  ]);
  function Probe() {
    const { user, login } = useAuth();
    return React.createElement("div", null,
      React.createElement("button", { type: "button", onClick: () => login("new-token", { id: 9, name: "New User", role: "customer" }) }, "login"),
      React.createElement("div", { "data-user": user?.name || "" })
    );
  }
  await act(async () => {
    root.render(React.createElement(AuthProvider, null, React.createElement(Probe)));
  });
  await refreshStarted;
  await act(async () => {
    dom.window.document.querySelector("button")?.click();
  });
  assert.equal(dom.window.document.querySelector("[data-user]")?.getAttribute("data-user"), "New User");
  await act(async () => {
    releaseOldRefresh();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  assert.equal(dom.window.document.querySelector("[data-user]")?.getAttribute("data-user"), "New User", "the stale 403 must not clear the newer React user");
  await act(async () => {
    await api.apiRequest("/orders");
  });
  const orderCall = calls.find((call) => call.pathname.endsWith("/orders"));
  assert.equal(orderCall.authorization, "Bearer new-token", "the stale 403 must not clear the newer access token");
});
