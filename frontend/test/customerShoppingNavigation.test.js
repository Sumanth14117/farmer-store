import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import React, { act } from "react";
import { createServer } from "vite";
import { JSDOM } from "jsdom";
import {
  DEFAULT_CUSTOMER_HOME,
  explicitReturnTo,
  resolvePostLoginDestination,
  roleHome,
  safeReturnTo
} from "../src/returnTo.js";

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" }
  });
}

async function createHarness(t, { url = "http://localhost/" } = {}) {
  const dom = new JSDOM("<!doctype html><html><body><div id=\"root\"></div></body></html>", { url });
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
  dom.window.matchMedia = () => ({
    matches: false,
    media: "",
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {}
  });
  dom.window.scrollTo = () => {};
  const vite = await createServer({
    root: frontendRoot,
    configFile: false,
    esbuild: { jsx: "automatic" },
    cacheDir: path.join(os.tmpdir(), `farmer-nav-customer-${Math.random().toString(36).slice(2)}`),
    server: { middlewareMode: true },
    appType: "custom",
    logLevel: "silent"
  });
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.window.document.getElementById("root"));
  t.after(async () => {
    try { await act(async () => root.unmount()); } catch { /* window may already be torn down */ }
    await vite.close();
    dom.window.close();
    globalThis.fetch = previous.fetch;
    globalThis.window = previous.window;
    globalThis.document = previous.document;
    globalThis.Event = previous.Event;
    globalThis.BroadcastChannel = previous.BroadcastChannel;
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous.IS_REACT_ACT_ENVIRONMENT;
  });
  async function flush(rounds = 1) {
    for (let index = 0; index < rounds; index += 1) {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
    }
  }
  async function waitFor(check, message, attempts = 100) {
    for (let index = 0; index < attempts; index += 1) {
      if (check()) return;
      await flush();
    }
    throw new Error(`Timed out waiting for ${message}`);
  }
  return { dom, vite, root, flush, waitFor };
}

function setInput(dom, selector, value) {
  const input = dom.window.document.querySelector(selector);
  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value").set;
  setter.call(input, value);
  input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  input.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
}

async function submitForm(dom, act, form) {
  await act(async () => {
    form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
  });
}

async function submitLogin(dom, act, { email = "user@example.test", password = "correct password value" } = {}) {
  await act(async () => {
    setInput(dom, "#login-email", email);
    setInput(dom, "#login-password", password);
  });
  await submitForm(dom, act, dom.window.document.querySelector("form"));
}

async function mountLogin(t, { role, initialEntry = "/login", fetchLogin, storedReturnTo, url } = {}) {
  const env = await createHarness(t, { url: url || "http://localhost/" });
  const { dom, vite, root, waitFor } = env;
  if (storedReturnTo !== undefined) dom.window.sessionStorage.setItem("fs:returnTo", storedReturnTo);
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    const pathname = new URL(String(url), "http://localhost").pathname;
    calls.push({ pathname, body: options.body ? JSON.parse(options.body) : null });
    if (pathname.endsWith("/auth/google/status")) return json({ enabled: false });
    if (pathname.endsWith("/auth/login")) {
      if (fetchLogin) return fetchLogin({ pathname, options, calls });
      return json({ accessToken: "access-token", user: { id: 1, role, name: "Test User" } });
    }
    if (pathname.endsWith("/auth/mfa/verify-login")) {
      return json({ accessToken: "mfa-access-token", user: { id: 1, role, name: "MFA User" } });
    }
    if (pathname.endsWith("/auth/register/otp/verify")) {
      return json({ accessToken: "otp-access-token", user: { id: 1, role, name: "OTP User" } });
    }
    throw new Error(`unexpected request ${pathname}`);
  };
  const [{ default: Login }, { AuthContext }, { ThemeProvider }, router] = await Promise.all([
    vite.ssrLoadModule("/src/Login.jsx"),
    vite.ssrLoadModule("/src/authContext.js"),
    vite.ssrLoadModule("/src/ThemeContext.jsx"),
    import("react-router-dom")
  ]);
  const { MemoryRouter, Routes, Route, useLocation } = router;
  const logins = [];
  function Destination({ label }) {
    const location = useLocation();
    return React.createElement("div", { "data-destination": location.pathname }, `${label}:${location.pathname}`);
  }
  await act(async () => {
    root.render(React.createElement(ThemeProvider, null,
      React.createElement(MemoryRouter, { initialEntries: [initialEntry] },
        React.createElement(AuthContext.Provider, { value: { login: (...args) => logins.push(args), user: null, setUser() {}, logout() {}, unverified: false, loading: false } },
          React.createElement(Routes, null,
            React.createElement(Route, { path: "/login", element: React.createElement(Login) }),
            React.createElement(Route, { path: "/signup", element: React.createElement("div", null, "Signup route") }),
            React.createElement(Route, { path: "/marketplace", element: React.createElement(Destination, { label: "Marketplace" }) }),
            React.createElement(Route, { path: "/farmer", element: React.createElement(Destination, { label: "Farmer" }) }),
            React.createElement(Route, { path: "/farmer/products", element: React.createElement(Destination, { label: "FarmerProducts" }) }),
            React.createElement(Route, { path: "/dashboard", element: React.createElement(Destination, { label: "Dashboard" }) }),
            React.createElement(Route, { path: "/orders", element: React.createElement(Destination, { label: "Orders" }) }),
            React.createElement(Route, { path: "/account/addresses", element: React.createElement(Destination, { label: "Addresses" }) })
          )
        )
      )
    ));
  });
  return { ...env, calls, logins, waitFor };
}

test("post-login destination resolver preserves safe internal paths and rejects unsafe redirects", () => {
  assert.equal(DEFAULT_CUSTOMER_HOME, "/marketplace");
  assert.equal(roleHome("customer"), "/marketplace");
  assert.equal(roleHome("farmer"), "/farmer");
  assert.equal(roleHome("admin"), "/dashboard");
  assert.equal(resolvePostLoginDestination({ role: "customer" }), "/marketplace");
  assert.equal(resolvePostLoginDestination({ role: "farmer" }), "/farmer");
  assert.equal(resolvePostLoginDestination({ role: "admin" }), "/dashboard");
  assert.equal(resolvePostLoginDestination({ role: "customer" }, "/orders?view=recent#top"), "/orders?view=recent#top");
  assert.equal(resolvePostLoginDestination({ role: "farmer" }, "/orders"), "/orders", "an explicit safe returnTo wins over the role default");
  assert.equal(resolvePostLoginDestination({ role: "customer" }, "https://evil.example/steal"), "/marketplace");
  assert.equal(resolvePostLoginDestination({ role: "farmer" }, "//evil.example/steal"), "/farmer");
  assert.equal(resolvePostLoginDestination({ role: "admin" }, "/\\evil.example"), "/dashboard");
  assert.equal(safeReturnTo("javascript:alert(1)"), "/marketplace");
  assert.equal(safeReturnTo("/orders\nLocation: https://evil.example"), "/marketplace");
  assert.equal(explicitReturnTo("/auth/callback?google=success"), "");
  assert.equal(explicitReturnTo("/auth/google-relay"), "");
  assert.equal(explicitReturnTo("/login"), "");
  assert.equal(explicitReturnTo("/signup?returnTo=/orders"), "");
});

test("auth-route returnTo variants with trailing slashes are rejected", () => {
  for (const value of [
    "/login", "/login/", "/login///",
    "/signup", "/signup/", "/signup///",
    "/auth/callback", "/auth/callback/", "/auth/callback///",
    "/auth/google-relay", "/auth/google-relay/"
  ]) {
    assert.equal(explicitReturnTo(value), "", `${value} is not an allowed post-login destination`);
    assert.equal(resolvePostLoginDestination({ role: "customer" }, value), "/marketplace");
  }
  assert.equal(explicitReturnTo("/orders/"), "/orders/", "a valid trailing-slash destination is preserved");
});

test("Store navigation opens the marketplace and Crop Guides opens the catalogue", async (t) => {
  const env = await createHarness(t);
  const { dom, vite, root, waitFor } = env;
  const [{ default: Navbar }, { AuthContext }, { ThemeProvider }, router] = await Promise.all([
    vite.ssrLoadModule("/src/Navbar.jsx"),
    vite.ssrLoadModule("/src/authContext.js"),
    vite.ssrLoadModule("/src/ThemeContext.jsx"),
    import("react-router-dom")
  ]);
  const { MemoryRouter, Routes, Route, useLocation } = router;
  function Probe({ label }) {
    const location = useLocation();
    return React.createElement("div", { "data-route": label, "data-focus-search": String(Boolean(location.state?.focusSearch)) }, label);
  }
  await act(async () => {
    root.render(React.createElement(ThemeProvider, null,
      React.createElement(MemoryRouter, { initialEntries: ["/"] },
        React.createElement(AuthContext.Provider, { value: { user: null, unverified: false, login() {}, logout() {}, setUser() {} } },
          React.createElement(Navbar, { cart: [] }),
          React.createElement(Routes, null,
            React.createElement(Route, { path: "/", element: React.createElement("div", null, "Home") }),
            React.createElement(Route, { path: "/marketplace", element: React.createElement(Probe, { label: "Marketplace route" }) }),
            React.createElement(Route, { path: "/catalogue", element: React.createElement(Probe, { label: "Catalogue route" }) })
          )
        )
      )
    ));
  });
  const store = dom.window.document.querySelector('.nav-links a[href="/marketplace"]');
  const guides = dom.window.document.querySelector('.nav-links a[href="/catalogue"]');
  assert.equal(store?.textContent.trim(), "Store");
  assert.equal(guides?.textContent.trim(), "Crop Guides");
  assert.equal(dom.window.document.querySelector('.nav-links a[href="/store"]'), null, "Store no longer opens the catalogue-only route");

  await act(async () => { store.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })); });
  await waitFor(() => dom.window.document.body.textContent.includes("Marketplace route"), "Store link to open /marketplace");
  assert.equal(dom.window.document.querySelector('[data-route="Marketplace route"]'), dom.window.document.querySelector("[data-route]"));

  await act(async () => { dom.window.document.querySelector('.nav-links a[href="/catalogue"]').dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })); });
  await waitFor(() => dom.window.document.body.textContent.includes("Catalogue route"), "Crop Guides link to open /catalogue");

  const search = dom.window.document.querySelector('.nav-icon-button[aria-label="Search products"]');
  await act(async () => { search.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })); });
  await waitFor(() => dom.window.document.querySelector('[data-route="Marketplace route"]')?.getAttribute("data-focus-search") === "true", "search button to open marketplace with focus state");
});

for (const [role, expectedPath, label] of [
  ["customer", "/marketplace", "customer"],
  ["farmer", "/farmer", "farmer"],
  ["admin", "/dashboard", "admin"]
]) {
  test(`${label} password login opens the role home (${expectedPath})`, async (t) => {
    const env = await mountLogin(t, { role });
    await submitLogin(env.dom, act);
    await env.waitFor(() => env.dom.window.document.querySelector(`[data-destination="${expectedPath}"]`), `${label} login destination ${expectedPath}`);
    assert.equal(env.logins.length, 1);
    assert.equal(env.logins[0][0], "access-token");
  });
}

test("safe internal returnTo is preserved for a signed-in farmer", async (t) => {
  const env = await mountLogin(t, { role: "farmer", initialEntry: "/login?returnTo=%2Ffarmer%2Fproducts" });
  assert.match(env.dom.window.document.body.textContent, /Sign in to continue to \/farmer\/products/);
  await submitLogin(env.dom, act);
  await env.waitFor(() => env.dom.window.document.querySelector('[data-destination="/farmer/products"]'), "explicit farmer returnTo destination");
});

test("MFA challenge completion keeps working and uses the role destination", async (t) => {
  const env = await mountLogin(t, {
    role: "admin",
    fetchLogin: () => json({ mfaRequired: true, challengeToken: "one-time-challenge" }),
    storedReturnTo: "/orders"
  });
  await submitLogin(env.dom, act);
  await env.waitFor(() => env.dom.window.document.querySelector(".mfa-digit"), "MFA authenticator inputs");
  assert.match(env.dom.window.document.body.textContent, /Verify/);
  const digits = env.dom.window.document.querySelector(".mfa-digit");
  const paste = new env.dom.window.Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(paste, "clipboardData", { value: { getData: () => "123456" } });
  await act(async () => { digits.dispatchEvent(paste); });
  await submitForm(env.dom, act, env.dom.window.document.querySelector("form"));
  await env.waitFor(() => env.dom.window.document.querySelector('[data-destination="/dashboard"]'), "admin MFA destination");
  const verifyCall = env.calls.find((call) => call.pathname.endsWith("/auth/mfa/verify-login"));
  assert.deepEqual(verifyCall.body, { challengeToken: "one-time-challenge", code: "123456" });
  assert.equal(env.dom.window.sessionStorage.getItem("fs:returnTo"), null, "stored destination is cleared after MFA success");
  assert.equal(env.dom.window.document.querySelector('[data-destination="/orders"]'), null, "a non-Google password MFA challenge does not consume a stale stored destination");
});

test("customer MFA completion without returnTo opens the marketplace", async (t) => {
  const env = await mountLogin(t, {
    role: "customer",
    fetchLogin: () => json({ mfaRequired: true, challengeToken: "customer-challenge" })
  });
  await submitLogin(env.dom, act);
  await env.waitFor(() => env.dom.window.document.querySelector(".mfa-digit"), "customer MFA authenticator inputs");
  const digits = env.dom.window.document.querySelector(".mfa-digit");
  const paste = new env.dom.window.Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(paste, "clipboardData", { value: { getData: () => "123456" } });
  await act(async () => { digits.dispatchEvent(paste); });
  await submitForm(env.dom, act, env.dom.window.document.querySelector("form"));
  await env.waitFor(() => env.dom.window.document.querySelector('[data-destination="/marketplace"]'), "customer MFA destination /marketplace");
});

test("customer OTP completion without returnTo opens the marketplace", async (t) => {
  const env = await mountLogin(t, {
    role: "customer",
    fetchLogin: () => json({
      error: "Email verification required",
      otpRequired: true,
      email: "user@example.test",
      expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
      resendAfterSeconds: 30
    }, 403)
  });
  await submitLogin(env.dom, act);
  await env.waitFor(() => env.dom.window.document.querySelector(".otp-digit"), "customer OTP inputs");
  const paste = new env.dom.window.Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(paste, "clipboardData", { value: { getData: () => "123456" } });
  await act(async () => { env.dom.window.document.querySelector(".otp-digit").dispatchEvent(paste); });
  await submitForm(env.dom, act, env.dom.window.document.querySelector("form"));
  await env.waitFor(() => env.dom.window.document.querySelector('[data-destination="/marketplace"]'), "customer OTP destination /marketplace");
});

test("customer signup without returnTo opens the marketplace", async (t) => {
  const env = await createHarness(t);
  const { dom, vite, root, waitFor } = env;
  globalThis.fetch = async (url) => {
    const pathname = new URL(String(url), "http://localhost").pathname;
    if (pathname.endsWith("/auth/google/status")) return json({ enabled: false });
    if (pathname.endsWith("/auth/signup")) return json({ accessToken: "signup-access-token", user: { id: 2, role: "customer", name: "New Customer" } }, 201);
    throw new Error(`unexpected request ${pathname}`);
  };
  const [{ default: Signup }, { AuthContext }, { ThemeProvider }, router] = await Promise.all([
    vite.ssrLoadModule("/src/Signup.jsx"),
    vite.ssrLoadModule("/src/authContext.js"),
    vite.ssrLoadModule("/src/ThemeContext.jsx"),
    import("react-router-dom")
  ]);
  const { MemoryRouter, Routes, Route, useLocation } = router;
  function Destination({ label }) {
    const location = useLocation();
    return React.createElement("div", { "data-destination": location.pathname }, label);
  }
  await act(async () => {
    root.render(React.createElement(ThemeProvider, null,
      React.createElement(MemoryRouter, { initialEntries: ["/signup"] },
        React.createElement(AuthContext.Provider, { value: { login() {}, user: null, setUser() {}, logout() {}, unverified: false, loading: false } },
          React.createElement(Routes, null,
            React.createElement(Route, { path: "/signup", element: React.createElement(Signup) }),
            React.createElement(Route, { path: "/marketplace", element: React.createElement(Destination, { label: "Marketplace signup destination" }) })
          )
        )
      )
    ));
  });
  await act(async () => {
    setInput(dom, "#signup-name", "New Customer");
    setInput(dom, "#signup-email", "new@example.test");
    setInput(dom, "#signup-password", "a reasonably long password");
    setInput(dom, "#signup-confirm", "a reasonably long password");
  });
  await submitForm(dom, act, dom.window.document.querySelector("form"));
  await waitFor(() => dom.window.document.querySelector('[data-destination="/marketplace"]'), "customer signup destination /marketplace");
});

test("Google MFA challenge keeps a remembered safe returnTo", async (t) => {
  const env = await mountLogin(t, {
    role: "customer",
    url: "http://localhost/login#mfa_challenge=google-challenge",
    storedReturnTo: "/orders"
  });
  const { dom, waitFor } = env;
  await waitFor(() => dom.window.document.querySelector(".mfa-digit"), "Google MFA challenge form");
  const toggle = [...dom.window.document.querySelectorAll("button")].find((button) => button.textContent.includes("recovery code"));
  await act(async () => { toggle.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
  await act(async () => { setInput(dom, "#mfa-code", "ABCD-EFGH"); });
  await submitForm(dom, act, dom.window.document.querySelector("form"));
  await waitFor(() => dom.window.document.querySelector('[data-destination="/orders"]'), "remembered Google MFA returnTo");
  assert.equal(dom.window.sessionStorage.getItem("fs:returnTo"), null);
});

test("Google OAuth callback sends a customer to the marketplace and admins to the dashboard", async (t) => {
  for (const [role, expectedPath] of [["customer", "/marketplace"], ["admin", "/dashboard"]]) {
    const env = await createHarness(t);
    const { dom, vite, root, waitFor } = env;
    globalThis.fetch = async (url) => {
      const pathname = new URL(String(url), "http://localhost").pathname;
      if (pathname.endsWith("/auth/csrf")) return json({ csrfToken: "csrf-token" });
      if (pathname.endsWith("/auth/refresh")) {
        return json({
          accessToken: "verified-access",
          user: { id: 7, role, name: "Google User" },
          csrfToken: "csrf-token"
        });
      }
      throw new Error(`unexpected request ${pathname}`);
    };
    const [{ default: AuthCallback }, { AuthContext }, router] = await Promise.all([
      vite.ssrLoadModule("/src/AuthCallback.jsx"),
      vite.ssrLoadModule("/src/authContext.js"),
      import("react-router-dom")
    ]);
    const { MemoryRouter, Routes, Route, useLocation } = router;
    function Destination({ label }) {
      const location = useLocation();
      return React.createElement("div", { "data-destination": location.pathname }, label);
    }
    await act(async () => {
      root.render(React.createElement(MemoryRouter, { initialEntries: ["/auth/callback?google=success"] },
        React.createElement(AuthContext.Provider, { value: { login() {}, setUser() {}, setUnverified() {} } },
          React.createElement(Routes, null,
            React.createElement(Route, { path: "/auth/callback", element: React.createElement(AuthCallback) }),
            React.createElement(Route, { path: "/marketplace", element: React.createElement(Destination, { label: "Marketplace callback destination" }) }),
            React.createElement(Route, { path: "/farmer", element: React.createElement(Destination, { label: "Farmer callback destination" }) }),
            React.createElement(Route, { path: "/dashboard", element: React.createElement(Destination, { label: "Dashboard callback destination" }) })
          )
        )
      ));
    });
    await waitFor(() => dom.window.document.querySelector(`[data-destination="${expectedPath}"]`), `${role} callback destination`);
    await act(async () => { root.unmount(); });
  }
});

test("out-of-stock marketplace cards stay disabled while eligible cards can add to cart", async (t) => {
  const env = await createHarness(t);
  const { dom, vite, root, waitFor } = env;
  const [{ default: ProductCard }, { AuthContext }, { WishlistContext }, router] = await Promise.all([
    vite.ssrLoadModule("/src/components/ProductCard.jsx"),
    vite.ssrLoadModule("/src/authContext.js"),
    vite.ssrLoadModule("/src/wishlistContextValue.js"),
    import("react-router-dom")
  ]);
  const { MemoryRouter } = router;
  const added = [];
  const inStock = { id: 1, name: "Fresh Tomatoes", price: 40, unit: "kg", quantity: 8, available: true, category: "Vegetables", farmer_name: "Green Farm" };
  const soldOut = { id: 2, name: "Sold Out Greens", price: 25, unit: "kg", quantity: 0, available: false, category: "Vegetables", farmer_name: "Green Farm" };
  await act(async () => {
    root.render(React.createElement(AuthContext.Provider, { value: { user: { id: 1, role: "customer", name: "Asha" }, unverified: false, logout() {}, login() {}, setUser() {} } },
      React.createElement(WishlistContext.Provider, { value: { savedIds: new Set(), pending: new Set(), toggle() {}, ready: true } },
        React.createElement(MemoryRouter, null,
          React.createElement(ProductCard, { product: inStock, onAdd: async (product) => { added.push(product.id); } }),
          React.createElement(ProductCard, { product: soldOut, onAdd: async (product) => { added.push(product.id); } })
        )
      )
    ));
  });
  const cards = [...dom.window.document.querySelectorAll(".product-card")];
  const inStockButton = cards[0].querySelector(".add-to-cart-button");
  const soldOutButton = cards[1].querySelector(".add-to-cart-button");
  assert.equal(inStockButton.disabled, false);
  assert.match(inStockButton.textContent, /Add to cart/);
  assert.equal(soldOutButton.disabled, true);
  assert.match(soldOutButton.textContent, /Out of stock/);

  await act(async () => { inStockButton.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })); });
  await waitFor(() => inStockButton.textContent.includes("Added to cart"), "in-stock card to add");
  assert.deepEqual(added, [1]);
  await act(async () => { soldOutButton.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })); });
  assert.deepEqual(added, [1], "a sold-out card cannot add to cart");
});

test("mobile navigation opens and exposes Store and Crop Guides", async (t) => {
  const env = await createHarness(t);
  const { dom, vite, root } = env;
  const [{ default: Navbar }, { AuthContext }, { ThemeProvider }, router] = await Promise.all([
    vite.ssrLoadModule("/src/Navbar.jsx"),
    vite.ssrLoadModule("/src/authContext.js"),
    vite.ssrLoadModule("/src/ThemeContext.jsx"),
    import("react-router-dom")
  ]);
  const { MemoryRouter, Routes, Route, useLocation } = router;
  function LocationProbe() {
    const location = useLocation();
    return React.createElement("span", { "data-path": location.pathname }, location.pathname);
  }
  await act(async () => {
    root.render(React.createElement(ThemeProvider, null,
      React.createElement(MemoryRouter, { initialEntries: ["/"] },
        React.createElement(AuthContext.Provider, { value: { user: null, unverified: false, login() {}, logout() {}, setUser() {} } },
          React.createElement(Navbar, { cart: [] }),
          React.createElement(Routes, null,
            React.createElement(Route, { path: "*", element: React.createElement(LocationProbe) }),
            React.createElement(Route, { path: "/catalogue", element: React.createElement(LocationProbe) }),
            React.createElement(Route, { path: "/marketplace", element: React.createElement(LocationProbe) })
          )
        )
      )
    ));
  });
  const toggle = dom.window.document.querySelector(".nav-toggle");
  const panel = dom.window.document.querySelector("#main-navigation");
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  await act(async () => { toggle.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })); });
  assert.equal(toggle.getAttribute("aria-expanded"), "true");
  assert.match(panel.className, /is-open/);
  const store = panel.querySelector('.nav-links a[href="/marketplace"]');
  const guides = panel.querySelector('.nav-links a[href="/catalogue"]');
  assert.equal(store?.textContent.trim(), "Store");
  assert.equal(guides?.textContent.trim(), "Crop Guides");
  await act(async () => { guides.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })); });
  assert.equal(dom.window.document.querySelector("[data-path]")?.getAttribute("data-path"), "/catalogue");
  assert.doesNotMatch(panel.className, /is-open/);
});

test("catalogue, catalogue detail, store and marketplace routes stay mapped without redirect loops", () => {
  const app = readFileSync(path.join(frontendRoot, "src", "App.jsx"), "utf8");
  assert.match(app, /<Route path="\/marketplace" element=\{<Shell[^>]*><ShoppingHome /, "/marketplace renders the unified shopping home");
  assert.match(app, /<Route path="\/catalogue" element=\{<Shell[^>]*><Catalogue \/>/, "/catalogue renders Crop Guides");
  assert.match(app, /<Route path="\/catalogue\/:slug" element=\{<Shell[^>]*><CatalogueDetail \/>/, "/catalogue/:slug renders crop guide details");
  assert.match(app, /<Route path="\/store" element=\{<Shell[^>]*><Catalogue \/>/, "/store remains compatible");
  assert.match(app, /<Route path="\*" element=\{<UnknownRouteRedirect \/>\}/, "unknown URLs resolve through the role-aware fallback");
  assert.match(app, /function UnknownRouteRedirect\(\)[\s\S]*?roleHome\(user\?\.role\)/, "unknown URLs send customers to the marketplace and keep farmer/admin homes");
  assert.doesNotMatch(app, /<Route path="\/marketplace"[^>]*element=\{<Navigate/, "/marketplace does not redirect");
  assert.doesNotMatch(app, /<Route path="\/catalogue"[^>]*element=\{<Navigate/, "/catalogue does not redirect");
});
