import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { JSDOM } from "jsdom";
import postcss from "postcss";

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(frontendRoot, "..");

async function createDom(t) {
  const dom = new JSDOM("<!doctype html><html><body><div id=\"root\"></div></body></html>", { url: "http://localhost/" });
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    fetch: globalThis.fetch,
    Event: globalThis.Event,
    KeyboardEvent: globalThis.KeyboardEvent,
    MouseEvent: globalThis.MouseEvent,
    BroadcastChannel: globalThis.BroadcastChannel,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.Event = dom.window.Event;
  globalThis.KeyboardEvent = dom.window.KeyboardEvent;
  globalThis.MouseEvent = dom.window.MouseEvent;
  globalThis.BroadcastChannel = undefined;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  dom.window.matchMedia = () => ({ matches: false, media: "", addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} });
  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const act = React.act;
  const vite = await createServer({
    root: frontendRoot,
    configFile: false,
    esbuild: { jsx: "automatic" },
    cacheDir: path.join(os.tmpdir(), `farmer-phase59a-vite-${Math.random().toString(36).slice(2)}`),
    server: { middlewareMode: true },
    appType: "custom",
    logLevel: "silent",
  });
  let root;
  t.after(async () => {
    try { if (root) act(() => root.unmount()); } catch { /* window may be torn down */ }
    await vite.close();
    dom.window.close();
    for (const [key, value] of Object.entries(previous)) globalThis[key] = value;
  });
  const flush = async (times = 3) => {
    for (let index = 0; index < times; index += 1) {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    }
  };
  return { dom, vite, React, act, createRoot, flush, setRoot(value) { root = value; } };
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

test("official E2E coupon workflow scopes Add to cart to the main product and checks the cart", () => {
  const source = readFileSync(path.join(repoRoot, "e2e", "run.mjs"), "utf8");
  assert.doesNotMatch(
    source,
    /couponCustomerPage\.getByRole\("button", \{ name: "Add to cart" \}\)\.click\(\)/,
    "an unscoped Add to cart locator also matches the mobile bar and related cards"
  );
  assert.match(source, /couponProductDetail = couponCustomerPage\.getByRole\("article"\)\.filter\(\{ has: couponCustomerPage\.getByRole\("heading", \{ name: "E2E Tomatoes", level: 1 \}\) \}\);/);
  assert.match(source, /couponProductDetail\.getByRole\("button", \{ name: "Add to cart" \}\)\.click\(\)/);
  assert.match(source, /couponCustomerPage\.locator\("\.cart-row"\)\.filter\(\{ hasText: "E2E Tomatoes" \}\)/);
  assert.match(source, /only the selected primary product/);
});

test("product detail renders several Add to cart buttons but exactly one in the main product article", async (t) => {
  const { dom, vite, React, act, createRoot, flush, setRoot } = await createDom(t);
  const product = {
    id: 1, name: "E2E Tomatoes", description: "Fresh tomatoes", price: 20, unit: "kg",
    quantity: 5, available: true, category: "Vegetables", farmer_name: "E2E Farm",
    primary_image: null, attributes: {},
  };
  const related = [2, 3, 4].map((id) => ({ ...product, id, name: `Related ${id}` }));
  globalThis.fetch = async (url) => {
    const value = String(url);
    if (value.includes("/marketplace/products/1/offers")) {
      return json({
        offers: [{ product_id: 1, farmer_name: "E2E Farm", price: 20, unit: "kg", quantity: 5, available: true }],
        comparison: { name: "E2E Tomatoes", unit: "kg", farmer_count: 1 },
        offers_truncated: false,
      });
    }
    if (value.includes("/products/1/related")) return json({ products: related, limit: 4 });
    if (value.includes("/products/1")) return json({ product });
    if (value.includes("/products?")) return json({ products: related, total: related.length, limit: 24, offset: 0 });
    return json({});
  };
  const [{ default: ProductDetail }, { AuthContext }, { WishlistContext }] = await Promise.all([
    vite.ssrLoadModule("/src/ProductDetail.jsx"),
    vite.ssrLoadModule("/src/authContext.js"),
    vite.ssrLoadModule("/src/wishlistContextValue.js"),
  ]);
  const { MemoryRouter, Routes, Route } = await import("react-router-dom");
  const container = dom.window.document.getElementById("root");
  const root = createRoot(container);
  setRoot(root);
  await act(async () => {
    root.render(React.createElement(AuthContext.Provider, { value: { user: null } },
      React.createElement(WishlistContext.Provider, { value: { savedIds: new Set(), pending: new Set(), toggle() {} } },
        React.createElement(MemoryRouter, { initialEntries: ["/products/1"] },
          React.createElement(Routes, null,
            React.createElement(Route, { path: "/products/:id", element: React.createElement(ProductDetail, { cart: [], setCart() {} }) })
          )
        )
      )
    ));
  });
  for (let attempt = 0; attempt < 60 && !container.querySelector(".pdp-related"); attempt += 1) await flush(1);
  assert.ok(container.querySelector(".pdp-related"), "related products render");
  const allAdd = [...container.querySelectorAll("button")].filter((button) => button.textContent.trim() === "Add to cart");
  assert.equal(allAdd.length, 5, "main button, mobile bar button and three related product buttons share the name");
  const article = container.querySelector("article.product-detail");
  assert.ok(article);
  assert.equal(article.querySelector("h1").textContent, "E2E Tomatoes");
  const mainAdd = [...article.querySelectorAll("button")].filter((button) => button.textContent.trim() === "Add to cart");
  assert.equal(mainAdd.length, 1, "the main product article scopes the locator to one control");
});

test("farmer delivery settings layout classes and heading hierarchy work standalone and embedded", async (t) => {
  const { dom, vite, React, act, createRoot, flush, setRoot } = await createDom(t);
  const settings = {
    configured: true, deliveryEnabled: true, pickupEnabled: true, coverageMode: "radius",
    radiusMeters: 5000, supportedPinCodes: [], serviceLatitude: 12.1, serviceLongitude: 77.1,
    preparationMinMinutes: 20, preparationMaxMinutes: 40,
    pickupAddress: "Farm gate", pickupInstructions: "Call on arrival", deliveryLocationConsent: true,
  };
  globalThis.fetch = async () => json({ settings });
  const [{ default: FarmerDeliverySettings }, api] = await Promise.all([
    vite.ssrLoadModule("/src/FarmerDeliverySettings.jsx"),
    vite.ssrLoadModule("/src/api.js"),
  ]);
  api.setAccessToken("phase59a-token", { broadcast: false });
  const container = dom.window.document.getElementById("root");
  const root = createRoot(container);
  setRoot(root);
  await act(async () => { root.render(React.createElement(FarmerDeliverySettings, { standalone: true })); });
  await flush(3);
  const section = container.querySelector(".farmer-delivery-settings");
  assert.ok(section);
  assert.equal(container.querySelectorAll("h1").length, 1, "the dedicated route has one page-level heading");
  assert.equal(container.querySelector("h1").textContent, "Delivery and pickup settings");
  assert.equal(section.querySelectorAll("h2").length, 0);
  const form = container.querySelector("form.farmer-delivery-form");
  assert.ok(form, "form uses the scoped layout class");
  const radiusLabel = form.querySelector('input[name="radiusMeters"]').closest("label");
  assert.ok(radiusLabel, "the input stays associated with its label");
  for (const name of ["deliveryEnabled", "pickupEnabled", "deliveryLocationConsent"]) {
    const checkbox = form.querySelector(`input[name="${name}"]`);
    assert.ok(checkbox.closest("label").classList.contains("checkbox-row"), `${name} uses the shared checkbox row`);
  }
  const submit = form.querySelector('button[type="submit"]');
  assert.equal(submit.closest("label"), null, "the save button is not inside the consent label");
  assert.ok(form.compareDocumentPosition(submit) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING);

  await act(async () => { root.render(React.createElement(FarmerDeliverySettings)); });
  await flush(2);
  assert.equal(container.querySelectorAll("h1").length, 0, "the embedded section does not add a heading outside its section level");
  assert.equal(container.querySelector("h2").textContent, "Delivery and pickup settings");
});

test("farmer forms, mobile navigation targets and admin users table define scoped responsive styles", () => {
  const root = postcss.parse(readFileSync(path.join(frontendRoot, "src", "index.css"), "utf8"));
  function declarations(selector, { maxWidth = null } = {}) {
    const map = new Map();
    root.walkRules(rule => {
      if (!rule.selectors?.includes(selector)) return;
      let active = true;
      for (let parent = rule.parent; parent && parent.type !== "root"; parent = parent.parent) {
        if (parent.type !== "atrule" || parent.name !== "media") continue;
        const max = /max-width:\s*(\d+)px/.exec(parent.params);
        const min = /min-width:\s*(\d+)px/.exec(parent.params);
        if (maxWidth === null) {
          if (max || min) active = false;
        } else {
          if (max && maxWidth > Number(max[1])) active = false;
          if (min && maxWidth < Number(min[1])) active = false;
        }
      }
      if (active) rule.walkDecls(declaration => map.set(declaration.prop, declaration.value));
    });
    return map;
  }
  const label = declarations(".farmer-delivery-settings label:not(.checkbox-row)");
  assert.equal(label.get("display"), "grid");
  assert.equal(label.get("gap"), "6px");
  const form = declarations(".farmer-delivery-form");
  assert.match(form.get("display"), /grid/);
  assert.match(form.get("gap"), /14px/);
  const mobileIcon = declarations(".navbar .nav-icon-button", { maxWidth: 390 });
  assert.equal(mobileIcon.get("width"), "44px");
  assert.equal(mobileIcon.get("height"), "44px");
  const mobileThemeOption = declarations(".navbar .theme-control-option", { maxWidth: 390 });
  assert.equal(mobileThemeOption.get("width"), "44px");
  assert.equal(mobileThemeOption.get("height"), "44px");
  const mobileGuest = declarations(".navbar .nav-guest-actions .nav-logout", { maxWidth: 390 });
  assert.equal(mobileGuest.get("min-height"), "44px");
  const mobileToggle = declarations(".navbar .nav-toggle", { maxWidth: 390 });
  assert.equal(mobileToggle.get("min-height"), "44px");
  const adminWrap = declarations(".admin-users-table-wrap");
  assert.equal(adminWrap.get("overflow-x"), "auto");
  const adminTableBlock = declarations(".admin-users-table", { maxWidth: 390 });
  assert.equal(adminTableBlock.get("display"), "block");
  const adminLabel = declarations(".admin-users-table td::before", { maxWidth: 390 });
  assert.match(adminLabel.get("content"), /attr\(data-label\)/);
});

test("mobile navigation backdrop and Escape close the drawer and restore focus to the toggle", async (t) => {
  const { dom, vite, React, act, createRoot, setRoot } = await createDom(t);
  const [{ default: Navbar }, { AuthContext }, { ThemeContext }] = await Promise.all([
    vite.ssrLoadModule("/src/Navbar.jsx"),
    vite.ssrLoadModule("/src/authContext.js"),
    vite.ssrLoadModule("/src/themeContext.js"),
  ]);
  const { MemoryRouter } = await import("react-router-dom");
  const container = dom.window.document.getElementById("root");
  const root = createRoot(container);
  setRoot(root);
  await act(async () => {
    root.render(React.createElement(AuthContext.Provider, { value: { user: null, logout() {}, unverified: false } },
      React.createElement(ThemeContext.Provider, { value: { theme: "light", setPreference() {} } },
        React.createElement(MemoryRouter, { initialEntries: ["/store"] },
          React.createElement(Navbar, { cart: [] })
        )
      )
    ));
  });
  const toggle = container.querySelector(".nav-toggle");
  assert.ok(toggle);
  const click = async (element) => act(async () => {
    element.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  });
  await click(toggle);
  assert.equal(toggle.getAttribute("aria-expanded"), "true");
  assert.ok(container.querySelector(".nav-backdrop"));
  assert.equal(dom.window.document.activeElement, container.querySelector(".nav-links a"), "opening focuses the first navigation link");
  await click(container.querySelector(".nav-backdrop"));
  assert.equal(container.querySelector(".nav-backdrop"), null, "backdrop click closes the drawer");
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  assert.equal(dom.window.document.activeElement, toggle, "backdrop close restores focus to the toggle");
  await click(toggle);
  await act(async () => {
    dom.window.document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  assert.equal(dom.window.document.activeElement, toggle, "Escape keeps its focus restoration");
  await click(toggle);
  await click(toggle);
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  assert.equal(dom.window.document.activeElement, toggle, "the visible Close toggle also restores focus");
});

test("admin user management keeps identity, role, status and actions for every user in responsive markup", async (t) => {
  const { dom, vite, React, act, createRoot, flush, setRoot } = await createDom(t);
  const users = [
    { id: 1, name: "Asha Rao", email: "asha@example.test", role: "farmer", status: "active" },
    { id: 2, name: "Ravi Kumar", email: "ravi@example.test", role: "customer", status: "suspended" },
  ];
  const requests = [];
  globalThis.fetch = async (url, options = {}) => {
    const method = String(options.method || "GET").toUpperCase();
    requests.push({ url: String(url), method, body: options.body ? JSON.parse(options.body) : null });
    if (method === "PATCH") return json({ ok: true });
    return json({ users, total: users.length });
  };
  const [{ default: AdminUsers }, api] = await Promise.all([
    vite.ssrLoadModule("/src/AdminUsers.jsx"),
    vite.ssrLoadModule("/src/api.js"),
  ]);
  api.setAccessToken("phase59a-admin-token", { broadcast: false });
  const container = dom.window.document.getElementById("root");
  const root = createRoot(container);
  setRoot(root);
  await act(async () => { root.render(React.createElement(AdminUsers)); });
  await flush(3);
  const rows = [...container.querySelectorAll(".admin-users-table tbody tr")];
  assert.equal(rows.length, 2);
  assert.equal(container.querySelectorAll("h1").length, 1);
  assert.ok(container.querySelector(".admin-users-table-wrap"), "table sits in a bounded scroll container");
  for (const [index, row] of rows.entries()) {
    assert.deepEqual([...row.querySelectorAll("td")].map((cell) => cell.dataset.label), ["User", "Role", "Status", "Actions"]);
    assert.equal(row.querySelector("select").getAttribute("aria-label"), `Role for ${users[index].email}`);
    assert.ok(row.querySelector("button"));
    assert.ok(row.textContent.includes(users[index].email));
  }
  const firstToggle = rows[0].querySelector("button");
  assert.equal(firstToggle.textContent, "Suspend");
  await act(async () => {
    firstToggle.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  });
  await flush(2);
  const patch = requests.find((request) => request.method === "PATCH");
  assert.ok(patch, "the status action still sends the existing API request");
  assert.match(patch.url, /\/admin\/users\/1\/status$/);
  assert.deepEqual(patch.body, { status: "suspended" });
});
