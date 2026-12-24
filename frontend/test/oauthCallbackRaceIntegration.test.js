import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import React, { act } from "react";
import { createServer } from "vite";
import { JSDOM, VirtualConsole } from "jsdom";
import { MemoryRouter, Routes, Route, useNavigate } from "react-router-dom";

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function harness(t, fetchImpl) {
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", () => {});
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
    url: "http://127.0.0.1:5173/",
    virtualConsole,
  });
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
  dom.window.matchMedia = () => ({ matches: false, media: "", addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} });
  dom.window.scrollTo = () => {};
  dom.window.scrollY = 0;
  globalThis.fetch = fetchImpl;

  const vite = await createServer({
    root: frontendRoot,
    configFile: path.join(frontendRoot, "vite.config.js"),
    server: { middlewareMode: true },
    optimizeDeps: { noDiscovery: true, include: [] },
    appType: "custom",
  });
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.window.document.getElementById("root"));

  const modules = await Promise.all([
    vite.ssrLoadModule("/src/AuthContext.jsx"),
    vite.ssrLoadModule("/src/AuthCallback.jsx"),
    vite.ssrLoadModule("/src/Navbar.jsx"),
    vite.ssrLoadModule("/src/useAuth.js"),
    vite.ssrLoadModule("/src/ThemeContext.jsx"),
  ]);
  const AuthProvider = modules[0].AuthProvider;
  const AuthCallback = modules[1].default;
  const Navbar = modules[2].default;
  const useAuth = modules[3].default || modules[3].useAuth;
  const ThemeProvider = modules[4].ThemeProvider;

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

  async function flush(rounds = 300) {
    for (let i = 0; i < rounds; i += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
  }

  return { dom, root, AuthProvider, AuthCallback, Navbar, useAuth, ThemeProvider, flush, React };
}

test("successful Google callback updates the authenticated navbar", async (t) => {
  const { dom, root, AuthProvider, AuthCallback, Navbar, useAuth, ThemeProvider, flush, React } = await harness(t, async (url) => {
    const pathname = new URL(String(url), "http://127.0.0.1:5173").pathname;
    if (pathname.endsWith("/auth/csrf")) return json({ csrfToken: "csrf-success" });
    if (pathname.endsWith("/auth/refresh")) {
      return json({
        accessToken: "access-new",
        user: { id: 2, name: "New User", role: "customer" },
        csrfToken: "csrf-success",
      });
    }
    if (pathname.endsWith("/auth/me")) return json({ user: { id: 2, name: "New User", role: "customer" } });
    return json({});
  });

  function AuthProbe() {
    const { user } = useAuth();
    return React.createElement("span", { "data-auth-user": user?.name || "" });
  }

  await act(async () => {
    root.render(React.createElement(AuthProvider, null,
      React.createElement(MemoryRouter, { initialEntries: ["/auth/callback?google=success"] },
        React.createElement(React.Fragment, null,
          React.createElement(ThemeProvider, null, React.createElement(Navbar, { cart: [] })),
          React.createElement(AuthProbe, null),
          React.createElement(Routes, null,
            React.createElement(Route, { path: "/auth/callback", element: React.createElement(AuthCallback) }),
            React.createElement(Route, { path: "/store", element: React.createElement(AuthProbe) })
          )
        )
      )
    ));
  });

  await flush();

  const bodyText = dom.window.document.body.textContent || "";
  assert.match(bodyText, /New User/);
  assert.match(bodyText, /My account/);
  const probe = dom.window.document.querySelector("[data-auth-user]");
  assert.equal(probe?.getAttribute("data-auth-user"), "New User");
});

test("failed Google callback clears a previously authenticated navbar", async (t) => {
  let refreshCount = 0;
  const { dom, root, AuthProvider, AuthCallback, Navbar, useAuth, ThemeProvider, flush, React } = await harness(t, async (url) => {
    const pathname = new URL(String(url), "http://127.0.0.1:5173").pathname;
    if (pathname.endsWith("/auth/csrf")) return json({ csrfToken: "csrf-token" });
    if (pathname.endsWith("/auth/refresh")) {
      refreshCount += 1;
      if (refreshCount === 1) {
        return json({
          accessToken: "old-access",
          user: { id: 1, name: "Old User", role: "customer" },
          csrfToken: "csrf-token",
        });
      }
      return new Response(JSON.stringify({ error: "invalid session" }), {
        status: 403,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (pathname.endsWith("/auth/me")) return json({ user: { id: 1, name: "Old User", role: "customer" } });
    return json({});
  });

  function StoreEntry() {
    const navigate = useNavigate();
    return React.createElement("button", { type: "button", onClick: () => navigate("/auth/callback?google=success") }, "Open callback");
  }

  function AuthProbe() {
    const { user } = useAuth();
    return React.createElement("span", { "data-auth-user": user?.name || "" });
  }

  await act(async () => {
    root.render(React.createElement(AuthProvider, null,
      React.createElement(MemoryRouter, { initialEntries: ["/store"] },
        React.createElement(React.Fragment, null,
          React.createElement(ThemeProvider, null, React.createElement(Navbar, { cart: [] })),
          React.createElement(AuthProbe, null),
          React.createElement(Routes, null,
            React.createElement(Route, { path: "/store", element: React.createElement(StoreEntry) }),
            React.createElement(Route, { path: "/auth/callback", element: React.createElement(AuthCallback) })
          )
        )
      )
    ));
  });

  await flush();
  assert.match(dom.window.document.body.textContent || "", /Old User/);
  assert.equal(dom.window.document.querySelector("[data-auth-user]")?.getAttribute("data-auth-user"), "Old User");

  const button = Array.from(dom.window.document.querySelectorAll("button")).find((item) => item.textContent === "Open callback");
  assert.ok(button);
  await act(async () => { button.click(); });
  await flush();

  const failedText = dom.window.document.body.textContent || "";
  assert.match(failedText, /could not be completed|No valid sign-in session|could not be reached/i);
  assert.doesNotMatch(failedText, /Old User/);
  assert.doesNotMatch(failedText, /Sign out/);
  assert.equal(dom.window.document.querySelector("[data-auth-user]")?.getAttribute("data-auth-user"), "");
});