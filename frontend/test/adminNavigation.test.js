import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { createServer } from "vite";
import { JSDOM } from "jsdom";

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function mount(t, { role = "admin", path: initialPath = "/store", unverified = false } = {}) {
  const dom = new JSDOM("<!doctype html><html><body><div id=\"root\"></div></body></html>", { url: "http://localhost/" });
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    BroadcastChannel: globalThis.BroadcastChannel,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.BroadcastChannel = undefined;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  const vite = await createServer({
    root: frontendRoot,
    configFile: false,
    esbuild: { jsx: "automatic" },
    cacheDir: path.join(os.tmpdir(), `farmer-nav-vite-${Math.random().toString(36).slice(2)}`),
    server: { middlewareMode: true },
    appType: "custom",
    logLevel: "silent"
  });
  let root;
  t.after(async () => {
    try { if (root) act(() => root.unmount()); } catch { /* Window may already be torn down. */ }
    await vite.close();
    dom.window.close();
    for (const [key, value] of Object.entries(previous)) globalThis[key] = value;
  });

  const [{ default: Navbar }, { AuthContext }, { ThemeProvider }, { MemoryRouter }] = await Promise.all([
    vite.ssrLoadModule("/src/Navbar.jsx"),
    vite.ssrLoadModule("/src/authContext.js"),
    vite.ssrLoadModule("/src/ThemeContext.jsx"),
    import("react-router-dom")
  ]);

  const auth = {
    user: role ? { id: 1, role, name: "Test User" } : null,
    unverified,
    logout() {},
    login() {},
    setUser() {}
  };
  const container = dom.window.document.getElementById("root");
  root = createRoot(container);
  await act(async () => {
    root.render(React.createElement(ThemeProvider, null,
      React.createElement(AuthContext.Provider, { value: auth },
        React.createElement(MemoryRouter, { initialEntries: [initialPath] },
          React.createElement(Navbar, { cart: [] })
        )
      )
    ));
  });

  const links = () => [...container.querySelectorAll(".nav-links a")];
  const linkTo = target => links().find(link => link.getAttribute("href") === target);
  const click = async element => {
    await act(async () => {
      element.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    });
  };
  return { dom, container, links, linkTo, click };
}

test("admin navigation shows all requested and existing admin destinations", async t => {
  const view = await mount(t, { role: "admin", path: "/admin/analytics" });
  const targets = view.links().map(link => link.getAttribute("href"));
  for (const destination of ["/dashboard", "/admin/users", "/admin/farmer-applications", "/admin/analytics"]) {
    assert.ok(targets.includes(destination), `missing admin destination ${destination}`);
  }
  for (const existing of ["/admin/products", "/admin/coupons", "/admin/order-requests", "/admin/orders"]) {
    assert.ok(targets.includes(existing), `missing existing admin link ${existing}`);
  }
  assert.equal(view.container.querySelectorAll("nav[aria-label='Main navigation']").length, 1);
  assert.match(view.container.textContent, /Farmer applications/);
  assert.match(view.container.textContent, /Order oversight/);
});

test("the current admin route is highlighted and navigation changes the highlight", async t => {
  const view = await mount(t, { role: "admin", path: "/admin/analytics" });
  const analytics = view.linkTo("/admin/analytics");
  assert.match(analytics.className, /is-active/);
  assert.equal(analytics.getAttribute("aria-current"), "page");
  assert.doesNotMatch(view.linkTo("/admin/users").className, /is-active/);
  assert.equal(view.linkTo("/admin/users").getAttribute("aria-current"), null);

  await view.click(view.linkTo("/admin/users"));
  assert.match(view.linkTo("/admin/users").className, /is-active/);
  assert.equal(view.linkTo("/admin/users").getAttribute("aria-current"), "page");
  assert.doesNotMatch(view.linkTo("/admin/analytics").className, /is-active/);

  await view.click(view.linkTo("/dashboard"));
  assert.match(view.linkTo("/dashboard").className, /is-active/);
  assert.doesNotMatch(view.linkTo("/admin/users").className, /is-active/);
});

test("mobile menu opens, closes with Escape and closes after choosing a destination", async t => {
  const view = await mount(t, { role: "admin", path: "/admin/analytics" });
  const toggle = view.container.querySelector(".nav-toggle");
  const panel = view.container.querySelector("#main-navigation");
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  assert.doesNotMatch(panel.className, /is-open/);

  await view.click(toggle);
  assert.equal(toggle.getAttribute("aria-expanded"), "true");
  assert.match(panel.className, /is-open/);

  await act(async () => {
    view.dom.window.document.dispatchEvent(new view.dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  assert.equal(view.dom.window.document.activeElement, toggle, "Escape returns focus to the menu toggle");

  await view.click(toggle);
  assert.match(panel.className, /is-open/);
  await view.click(view.linkTo("/admin/farmer-applications"));
  assert.doesNotMatch(panel.className, /is-open/);
  assert.match(view.linkTo("/admin/farmer-applications").className, /is-active/);
});

test("focus moves to the first link on open and back to the toggle after Escape", async t => {
  const view = await mount(t, { role: "admin", path: "/admin/analytics" });
  const toggle = view.container.querySelector(".nav-toggle");
  const panel = view.container.querySelector("#main-navigation");
  assert.equal(view.dom.window.document.activeElement, view.dom.window.document.body);

  await view.click(toggle);
  const firstLink = view.container.querySelector("#main-navigation .nav-links a");
  assert.equal(firstLink.getAttribute("href"), "/marketplace");
  assert.equal(view.dom.window.document.activeElement, firstLink, "opening the menu moves focus to the first link");

  await act(async () => {
    view.dom.window.document.dispatchEvent(new view.dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  assert.doesNotMatch(panel.className, /is-open/);
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  assert.equal(view.dom.window.document.activeElement, toggle, "Escape restores focus to the toggle");

  await view.click(toggle);
  assert.match(panel.className, /is-open/);
  assert.equal(view.dom.window.document.activeElement, firstLink, "focus returns to the first link on every open");
});

test("admin navigation stays hidden from guests, customers, farmers and unverified admins", async t => {
  const customer = await mount(t, { role: "customer", path: "/orders" });
  const customerTargets = customer.links().map(link => link.getAttribute("href"));
  assert.ok(!customerTargets.includes("/dashboard"));
  assert.ok(!customerTargets.includes("/admin/users"));
  assert.ok(customerTargets.includes("/orders"), "customer orders link must remain");
  assert.ok(customerTargets.includes("/wishlist"), "customer wishlist link must remain");

  const farmer = await mount(t, { role: "farmer", path: "/farmer/products" });
  const farmerTargets = farmer.links().map(link => link.getAttribute("href"));
  assert.ok(!farmerTargets.includes("/dashboard"));
  assert.ok(farmerTargets.includes("/farmer/products"), "farmer products link must remain");
  assert.ok(farmerTargets.includes("/farmer/analytics"), "farmer analytics link must remain");
  assert.match(farmer.linkTo("/farmer/products").className, /is-active/);

  const guest = await mount(t, { role: null, path: "/store" });
  assert.ok(!guest.links().map(link => link.getAttribute("href")).includes("/dashboard"));

  const unverifiedAdmin = await mount(t, { role: "admin", path: "/store", unverified: true });
  assert.ok(!unverifiedAdmin.links().map(link => link.getAttribute("href")).includes("/dashboard"));
  assert.equal(unverifiedAdmin.linkTo("/profile").getAttribute("aria-current"), null);
});
