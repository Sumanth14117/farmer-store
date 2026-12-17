import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { JSDOM } from "jsdom";
import postcss from "postcss";
import { MemoryRouter } from "react-router-dom";
import { finalizeRun, removeDirectoryWithRetry } from "../../e2e/cleanup.mjs";

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(frontendRoot, "..");
function source(name) { return readFileSync(path.join(frontendRoot, "src", name), "utf8"); }

async function createDom(t, { colorScheme = "light", mobile = false } = {}) {
  const dom = new JSDOM("<!doctype html><html><body><div id=\"root\"></div></body></html>", { url: "http://localhost/" });
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    fetch: globalThis.fetch,
    Event: globalThis.Event,
    BroadcastChannel: globalThis.BroadcastChannel,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.Event = dom.window.Event;
  globalThis.BroadcastChannel = undefined;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const listeners = new Set();
  dom.window.matchMedia = (query) => ({
    matches: query.includes("prefers-color-scheme") ? colorScheme === "dark" : query.includes("max-width") ? mobile : false,
    media: query,
    addEventListener(type, handler) { if (type === "change") listeners.add(handler); },
    removeEventListener(type, handler) { if (type === "change") listeners.delete(handler); },
    addListener(handler) { listeners.add(handler); },
    removeListener(handler) { listeners.delete(handler); },
  });
  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const act = React.act;
  const vite = await createServer({
    root: frontendRoot,
    configFile: false,
    esbuild: { jsx: "automatic" },
    cacheDir: path.join(os.tmpdir(), `farmer-phase562-vite-${Math.random().toString(36).slice(2)}`),
    server: { middlewareMode: true },
    appType: "custom",
    logLevel: "silent"
  });
  let root;
  t.after(async () => {
    try { if (root) act(() => root.unmount()); } catch { /* window may be torn down */ }
    await vite.close();
    dom.window.close();
    for (const [key, value] of Object.entries(previous)) globalThis[key] = value;
  });
  return { dom, vite, React, act, createRoot, setRoot(value) { root = value; }, emitMediaChange(matches) { for (const handler of listeners) handler({ matches, media: "" }); } };
}

test("E2E harness uses an unambiguous password locator and a real Navbar route for mobile navigation", () => {
  const e2e = readFileSync(path.join(repoRoot, "e2e", "run.mjs"), "utf8");
  assert.doesNotMatch(e2e, /getByLabel\("Password"\)/);
  assert.match(e2e, /locator\("#login-password"\)\.fill\(PASSWORD\)/);
  assert.match(e2e, /\/signup uses the standalone AuthExperience/);
  const mobileSection = e2e.slice(e2e.indexOf("await page.setViewportSize({ width: 768, height: 900 })") - 400, e2e.indexOf("await page.locator(\".nav-toggle\").click()"));
  assert.match(mobileSection, /await page\.goto\(`\$\{WEB\}\/store`\)/, "mobile navbar checks run on the marketplace route, not /signup");
});

test("E2E cleanup retries transient Windows file locks with bounded backoff", async () => {
  const delays = [];
  let calls = 0;
  const fsApi = {
    rmSync() {
      calls += 1;
      if (calls <= 3) {
        const error = new Error("resource busy or locked");
        error.code = calls === 2 ? "EPERM" : "EBUSY";
        throw error;
      }
    }
  };
  const result = await removeDirectoryWithRetry("C:/temp/e2e", {
    attempts: 6,
    initialDelayMs: 50,
    maxDelayMs: 200,
    fsApi,
    sleep: async (ms) => { delays.push(ms); }
  });
  assert.deepEqual(result, { ok: true, attempts: 4 });
  assert.deepEqual(delays, [50, 100, 200]);

  let permanentCalls = 0;
  const permanent = await removeDirectoryWithRetry("C:/temp/e2e", {
    attempts: 3,
    initialDelayMs: 10,
    fsApi: { rmSync() { permanentCalls += 1; const error = new Error("still busy"); error.code = "EBUSY"; throw error; } },
    sleep: async () => {}
  });
  assert.equal(permanent.ok, false);
  assert.equal(permanent.attempts, 3);
  assert.equal(permanent.error.code, "EBUSY");
  assert.equal(permanentCalls, 3, "retries are bounded");

  let nonTransientCalls = 0;
  const nonTransient = await removeDirectoryWithRetry("C:/temp/e2e", {
    attempts: 5,
    fsApi: { rmSync() { nonTransientCalls += 1; const error = new Error("denied"); error.code = "EACCES"; throw error; } },
    sleep: async () => {}
  });
  assert.equal(nonTransient.ok, false);
  assert.equal(nonTransientCalls, 1, "non-transient errors are not retried");
});

test("E2E cleanup failure is reported separately and preserves the original test failure", () => {
  const errors = [];
  const original = new Error("original workflow failure");
  const cleanupError = new Error("EBUSY: resource busy or locked");
  const exitCode = finalizeRun({
    mainError: original,
    cleanupResult: { ok: false, attempts: 8, error: cleanupError },
    errorLog: (...args) => errors.push(args.map(String).join(" ")),
  });
  assert.equal(exitCode, 1);
  assert.match(errors[0], /original workflow failure/, "the original failure is printed first");
  assert.match(errors[1], /cleanup failed after 8 attempt\(s\): EBUSY/, "cleanup failure is reported separately");
  assert.equal(finalizeRun({ cleanupResult: { ok: true, attempts: 1 } }), 0);
  assert.equal(finalizeRun({ cleanupResult: { ok: false, attempts: 2, error: cleanupError }, errorLog: () => {} }), 1);
});

test("Recently viewed navigation is never hidden at laptop widths", () => {
  const css = postcss.parse(readFileSync(path.join(frontendRoot, "src", "index.css"), "utf8"));
  let hidesRecentlyViewed = false;
  css.walkRules((rule) => {
    if (!rule.selector.includes("recently-viewed")) return;
    rule.walkDecls("display", (declaration) => { if (declaration.value === "none") hidesRecentlyViewed = true; });
  });
  assert.equal(hidesRecentlyViewed, false);
  assert.match(source("Navbar.jsx"), /to="\/recently-viewed"[^>]*>Recently viewed<\/NavLink>/);
});

test("Shells render a non-heading topbar title and each Farmer/Admin page owns one primary H1", () => {
  for (const shell of ["FarmerShell.jsx", "AdminShell.jsx"]) {
    const src = source(shell);
    assert.doesNotMatch(src, /<h1[\s>]/, `${shell} must not render an h1`);
    assert.match(src, /className="(farmer|admin)-topbar-heading"/, `${shell} keeps its visible topbar title`);
  }
  const pages = [
    ["Dashboard.jsx", /<h1 id="admin-dashboard-title">/],
    ["AdminOrderOversight.jsx", /<h1>Order oversight<\/h1>/],
    ["FarmerApplicationAdmin.jsx", /<h1>Farmer applications<\/h1>/],
    ["FarmerOverview.jsx", /<h1>Your farm at a glance<\/h1>/],
    ["FarmerProducts.jsx", /<h1>Product management<\/h1>/],
    ["FarmerOrders.jsx", /<h1>Farmer order management<\/h1>/],
    ["FarmerAnalytics.jsx", /<h1>Analytics and insights<\/h1>/],
  ];
  for (const [file, pattern] of pages) assert.match(source(file), pattern, `${file} has its page heading`);
});

test("Mobile shell drawers hide closed content and support focus, inert, Escape, backdrop and scroll restore", async (t) => {
  const { dom, vite, React, act, createRoot, setRoot } = await createDom(t, { mobile: true });
  const [{ default: FarmerShell }, { AuthContext }, { ThemeProvider }] = await Promise.all([
    vite.ssrLoadModule("/src/FarmerShell.jsx"),
    vite.ssrLoadModule("/src/authContext.js"),
    vite.ssrLoadModule("/src/ThemeContext.jsx")
  ]);
  const container = dom.window.document.getElementById("root");
  const root = createRoot(container);
  setRoot(root);
  const user = { id: 1, name: "Farmer", role: "farmer" };
  await act(async () => {
    root.render(React.createElement(MemoryRouter, { initialEntries: ["/farmer"] },
      React.createElement(AuthContext.Provider, { value: { user, logout() {}, unverified: false } },
        React.createElement(ThemeProvider, null, React.createElement(FarmerShell, null, React.createElement("h1", null, "Overview"))))));
  });
  const sidebar = container.querySelector("#farmer-sidebar");
  const main = container.querySelector(".farmer-shell-main");
  assert.notEqual(sidebar.getAttribute("inert"), null, "closed mobile drawer is inert");
  assert.equal(sidebar.getAttribute("aria-hidden"), "true");
  assert.equal(container.querySelectorAll("h1").length, 1, "shell does not add a second h1");
  assert.equal(container.querySelector("h1").textContent, "Overview");

  const toggle = container.querySelector(".farmer-menu-toggle");
  await act(async () => { toggle.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
  assert.equal(toggle.getAttribute("aria-expanded"), "true");
  assert.equal(sidebar.classList.contains("is-open"), true);
  assert.equal(sidebar.getAttribute("inert"), null);
  assert.notEqual(main.getAttribute("inert"), null, "background is inert while the drawer is open");
  assert.equal(sidebar.contains(dom.window.document.activeElement), true, "focus moves into the open drawer");
  assert.equal(dom.window.document.body.style.overflow, "hidden", "body scroll is locked while open");

  await act(async () => {
    dom.window.document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  assert.equal(sidebar.classList.contains("is-open"), false);
  assert.equal(dom.window.document.activeElement, toggle, "Escape closes and restores focus to the toggle");
  assert.equal(dom.window.document.body.style.overflow, "", "body scroll is restored");

  await act(async () => { toggle.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
  const backdrop = container.querySelector(".farmer-sidebar-backdrop");
  assert.ok(backdrop);
  await act(async () => { backdrop.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
  assert.equal(sidebar.classList.contains("is-open"), false);
  assert.equal(dom.window.document.activeElement, toggle, "backdrop closes and restores focus to the toggle");

  const drawerCss = readFileSync(path.join(frontendRoot, "src", "farmerShell.css"), "utf8");
  const adminCss = readFileSync(path.join(frontendRoot, "src", "adminShell.css"), "utf8");
  for (const css of [drawerCss, adminCss]) {
    const parsed = postcss.parse(css);
    let hidden = false;
    let visible = false;
    parsed.walkAtRules("media", (rule) => {
      if (!rule.params.includes("max-width: 900px")) return;
      rule.walkRules((nested) => {
        if (!nested.selector.includes(".is-open")) nested.walkDecls("visibility", (decl) => { if (decl.value === "hidden") hidden = true; });
        if (nested.selector.includes(".is-open")) nested.walkDecls("visibility", (decl) => { if (decl.value === "visible") visible = true; });
      });
    });
    assert.equal(hidden, true);
    assert.equal(visible, true);
  }
  assert.match(source("AdminShell.jsx"), /drawerAccessibilityProps/);
  assert.match(source("AdminShell.jsx"), /trapDrawerTab/);
  assert.match(source("AdminShell.jsx"), /lockDocumentScroll/);
});

test("OTP countdown is not a live region and meaningful timer events are announced", async (t) => {
  const { dom, vite, React, act, createRoot, setRoot } = await createDom(t);
  globalThis.fetch = async () => { throw new Error("no network"); };
  let tick;
  dom.window.setInterval = (handler) => { tick = handler; return 1; };
  dom.window.clearInterval = () => {};
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  t.after(() => { Date.now = realNow; });
  const { default: OtpForm } = await vite.ssrLoadModule("/src/components/OtpForm.jsx");
  const container = dom.window.document.getElementById("root");
  const root = createRoot(container);
  setRoot(root);
  const expiresAt = new Date(now + 5000).toISOString();
  await act(async () => {
    root.render(React.createElement(OtpForm, { email: "grower@example.test", expiresAt, resendAfterSeconds: 2, onVerified() {} }));
  });
  const help = container.querySelector("#otp-help");
  assert.equal(help.getAttribute("role"), null, "visible countdown does not use a live role");
  assert.equal(help.getAttribute("aria-live"), null, "visible countdown is not a live region");
  assert.match(help.textContent, /Code expires in 00:05\./);
  const live = container.querySelector("[data-otp-announcement]");
  assert.equal(live.getAttribute("role"), "status");
  assert.equal(live.getAttribute("aria-live"), "polite");
  assert.equal(live.textContent, "", "ticking seconds are not announced");

  now += 1000;
  await act(async () => { tick(); });
  assert.match(container.querySelector("#otp-help").textContent, /Code expires in 00:04\./);
  assert.equal(container.querySelector("[data-otp-announcement]").textContent, "", "the countdown tick itself is silent");

  now += 1000;
  await act(async () => { tick(); });
  assert.equal(container.querySelector(".otp-secondary").disabled, false, "resend becomes available");
  assert.match(container.querySelector("[data-otp-announcement]").textContent, /resend wait has ended/i);

  now += 10000;
  await act(async () => { tick(); });
  assert.match(container.querySelector("#otp-help").textContent, /may have expired/);
  assert.match(container.querySelector("[data-otp-announcement]").textContent, /expired/i);
});

test("Navbar account popover is an accessible disclosure with System appearance selection", async (t) => {
  const { dom, vite, React, act, createRoot, setRoot, emitMediaChange } = await createDom(t);
  const [{ default: Navbar }, { AuthContext }, { ThemeProvider }, { default: AppearanceOptions }] = await Promise.all([
    vite.ssrLoadModule("/src/Navbar.jsx"),
    vite.ssrLoadModule("/src/authContext.js"),
    vite.ssrLoadModule("/src/ThemeContext.jsx"),
    vite.ssrLoadModule("/src/AppearanceOptions.jsx")
  ]);
  const container = dom.window.document.getElementById("root");
  const root = createRoot(container);
  setRoot(root);
  const user = { id: 1, name: "Customer", role: "customer" };
  await act(async () => {
    root.render(React.createElement(MemoryRouter, { initialEntries: ["/store"] },
      React.createElement(AuthContext.Provider, { value: { user, logout() {}, unverified: false } },
        React.createElement(ThemeProvider, null, React.createElement(Navbar, { cart: [] })))));
  });
  const toggle = container.querySelector(".nav-account-toggle");
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  assert.equal(toggle.getAttribute("aria-controls"), "account-popover");
  assert.equal(container.querySelector("#account-popover"), null);
  await act(async () => { toggle.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
  assert.equal(toggle.getAttribute("aria-expanded"), "true");
  const popover = container.querySelector("#account-popover");
  assert.ok(popover);
  assert.equal(popover.getAttribute("role"), null, "uses disclosure semantics, not incomplete menu roles");
  assert.equal(popover.querySelectorAll("[role='menuitem']").length, 0);
  assert.ok(container.querySelector(".nav-account-backdrop"), "backdrop closes the disclosure");

  const appearance = container.querySelector("[role='group'][aria-label='Appearance']");
  assert.ok(appearance);
  const system = [...appearance.querySelectorAll("button")].find((button) => button.textContent === "System");
  await act(async () => { system.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
  assert.equal(dom.window.document.documentElement.dataset.themePreference, "system");
  assert.equal(dom.window.localStorage.getItem("farmer-store-theme"), "system");
  assert.equal(system.getAttribute("aria-pressed"), "true");
  await act(async () => { emitMediaChange(true); });
  assert.equal(dom.window.document.documentElement.dataset.theme, "dark", "System follows live OS changes");
  await act(async () => { emitMediaChange(false); });
  assert.equal(dom.window.document.documentElement.dataset.theme, "light");

  await act(async () => {
    dom.window.document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  assert.equal(container.querySelector("#account-popover"), null);
  assert.equal(dom.window.document.activeElement, toggle, "Escape returns focus to the account button");
  await act(async () => { toggle.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
  const backdrop = container.querySelector(".nav-account-backdrop");
  await act(async () => { backdrop.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
  assert.equal(container.querySelector("#account-popover"), null);
  assert.equal(dom.window.document.activeElement, toggle, "backdrop closes and returns focus to the toggle");

  // Direct AppearanceOptions smoke check keeps System selectable after Light/Dark.
  await act(async () => { root.render(React.createElement(ThemeProvider, null, React.createElement(AppearanceOptions))); });
  const [light, dark, systemAgain] = [...container.querySelectorAll(".nav-appearance-option")];
  await act(async () => { dark.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
  assert.equal(dom.window.localStorage.getItem("farmer-store-theme"), "dark");
  await act(async () => { systemAgain.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
  assert.equal(dom.window.localStorage.getItem("farmer-store-theme"), "system");
  await act(async () => { light.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
  assert.equal(dom.window.localStorage.getItem("farmer-store-theme"), "light");
});

test("Favicon asset and declaration are present", () => {
  const ico = fs.readFileSync(path.join(frontendRoot, "public", "favicon.ico"));
  assert.equal(ico.readUInt16LE(0), 0);
  assert.equal(ico.readUInt16LE(2), 1, "ICO type");
  assert.equal(ico.readUInt16LE(4), 1, "one icon image");
  assert.equal(ico.readUInt32BE(22), 0x89504e47, "embedded PNG image");
  assert.match(readFileSync(path.join(frontendRoot, "index.html"), "utf8"), /<link rel="icon" href="\/favicon\.ico" sizes="any" \/>/);
});
