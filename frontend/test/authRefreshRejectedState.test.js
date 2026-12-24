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

async function harness(t, fetchHandler) {
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", () => {});
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://127.0.0.1:5173/store", virtualConsole });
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

test("a same-generation refresh 403 clears the React user", async (t) => {
  const h = await harness(t, (url) => {
    const pathname = new URL(String(url), "http://127.0.0.1:5173").pathname;
    if (pathname.endsWith("/auth/csrf")) return Promise.resolve(json({ csrfToken: "old-csrf" }));
    if (pathname.endsWith("/auth/refresh")) return Promise.resolve(json({ error: "CSRF validation failed" }, 403));
    return Promise.resolve(json({}));
  });
  const [{ AuthProvider }, { useAuth }, api] = await Promise.all([
    h.vite.ssrLoadModule("/src/AuthContext.jsx"),
    h.vite.ssrLoadModule("/src/useAuth.js"),
    h.vite.ssrLoadModule("/src/api.js"),
  ]);
  function Probe() {
    const { user, login } = useAuth();
    return React.createElement("div", null,
      React.createElement("button", { type: "button", onClick: () => login("new-token", { id: 9, name: "New User", role: "customer" }) }, "login"),
      React.createElement("div", { "data-user": user?.name || "" })
    );
  }
  await act(async () => {
    h.root.render(React.createElement(AuthProvider, null, React.createElement(Probe)));
  });
  await flush();
  await act(async () => {
    h.dom.window.document.querySelector("button")?.click();
  });
  assert.equal(h.dom.window.document.querySelector("[data-user]")?.getAttribute("data-user"), "New User");
  await act(async () => {
    await api.initializeSession();
  });
  assert.equal(h.dom.window.document.querySelector("[data-user]")?.getAttribute("data-user"), "", "a same-generation refresh 403 clears React auth state");
});

test("an ordinary protected 403 does not sign the React user out", async (t) => {
  const h = await harness(t, (url) => {
    const pathname = new URL(String(url), "http://127.0.0.1:5173").pathname;
    if (pathname.endsWith("/auth/csrf")) return Promise.resolve(json({ csrfToken: "old-csrf" }));
    if (pathname.endsWith("/auth/refresh")) return Promise.resolve(json({ error: "CSRF validation failed" }, 403));
    if (pathname.endsWith("/orders")) return Promise.resolve(json({ error: "Forbidden" }, 403));
    return Promise.resolve(json({}));
  });
  const [{ AuthProvider }, { useAuth }, api] = await Promise.all([
    h.vite.ssrLoadModule("/src/AuthContext.jsx"),
    h.vite.ssrLoadModule("/src/useAuth.js"),
    h.vite.ssrLoadModule("/src/api.js"),
  ]);
  function Probe() {
    const { user, login } = useAuth();
    return React.createElement("div", null,
      React.createElement("button", { type: "button", onClick: () => login("new-token", { id: 9, name: "New User", role: "customer" }) }, "login"),
      React.createElement("div", { "data-user": user?.name || "" })
    );
  }
  await act(async () => {
    h.root.render(React.createElement(AuthProvider, null, React.createElement(Probe)));
  });
  await flush();
  await act(async () => {
    h.dom.window.document.querySelector("button")?.click();
  });
  await act(async () => {
    await assert.rejects(api.apiRequest("/orders"), { status: 403 });
  });
  assert.equal(h.dom.window.document.querySelector("[data-user]")?.getAttribute("data-user"), "New User", "an ordinary 403 keeps the React user");
});

test("genuine expiry transitions the React user to signed out", async (t) => {
  const h = await harness(t, (url) => {
    const pathname = new URL(String(url), "http://127.0.0.1:5173").pathname;
    if (pathname.endsWith("/auth/csrf")) return Promise.resolve(json({ csrfToken: "old-csrf" }));
    if (pathname.endsWith("/auth/refresh")) return Promise.resolve(json({ error: "Session expired" }, 401));
    if (pathname.endsWith("/orders")) return Promise.resolve(json({ error: "Unauthorized" }, 401));
    return Promise.resolve(json({}));
  });
  const [{ AuthProvider }, { useAuth }, api] = await Promise.all([
    h.vite.ssrLoadModule("/src/AuthContext.jsx"),
    h.vite.ssrLoadModule("/src/useAuth.js"),
    h.vite.ssrLoadModule("/src/api.js"),
  ]);
  function Probe() {
    const { user, login } = useAuth();
    return React.createElement("div", null,
      React.createElement("button", { type: "button", onClick: () => login("new-token", { id: 9, name: "New User", role: "customer" }) }, "login"),
      React.createElement("div", { "data-user": user?.name || "" })
    );
  }
  await act(async () => {
    h.root.render(React.createElement(AuthProvider, null, React.createElement(Probe)));
  });
  await flush();
  await act(async () => {
    h.dom.window.document.querySelector("button")?.click();
  });
  await act(async () => {
    await assert.rejects(api.apiRequest("/orders"), { status: 401 });
  });
  assert.equal(h.dom.window.document.querySelector("[data-user]")?.getAttribute("data-user"), "", "genuine expiry clears React auth state");
});
