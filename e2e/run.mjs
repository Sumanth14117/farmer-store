// Browser-level Farmer Store regression and M10/M11 workflow tests.
//
// Runs the real test-mode backend (isolated SQLite + upload directory), builds
// and serves the production frontend bundle, and drives the locally installed Chrome
// (or Edge) through the complete farmer / admin / customer workflows.
//
//   cd e2e && npm test
//
// No browser binaries are downloaded: playwright-core attaches to a system
// browser through its channel. Everything is disposable and removed at the end.
import { chromium } from "playwright-core";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { finalizeRun, removeDirectoryWithRetry, waitForProcessExit } from "./cleanup.mjs";
import { runPhase6AccountJourneys } from "./phase6-account.mjs";
import { runPhase7FulfilmentJourneys } from "./phase7-fulfilment.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const BACKEND = path.join(ROOT, "backend");
const FRONTEND = path.join(ROOT, "frontend");
const backendRequire = createRequire(path.join(BACKEND, "package.json"));
const sqlite3 = backendRequire("sqlite3");
const sharp = backendRequire("sharp");
const { applyPaymentSucceeded, bindProviderPaymentIntent } = backendRequire("./orderLifecycle");
const { readOrderAddress } = backendRequire("./orderAddressCrypto");
// Disposable E2E-only key so the Phase 6 browser journey can decrypt its own
// isolated outbox and order-address snapshots. Never used outside this run.
const PHASE6_OUTBOX_KEY = "ef".repeat(32);
process.env.EMAIL_OUTBOX_ENCRYPTION_KEY = PHASE6_OUTBOX_KEY;
const { decryptPayload: decryptOutboxPayload } = backendRequire("./emailOutbox");

const API_PORT = Number(process.env.E2E_API_PORT || 4310);
const WEB_PORT = Number(process.env.E2E_WEB_PORT || 4311);
const API = `http://127.0.0.1:${API_PORT}`;
const WEB = `http://127.0.0.1:${WEB_PORT}`;
const utcDateOffset = days => { const date = new Date(); date.setUTCDate(date.getUTCDate() + days); return date.toISOString().slice(0, 10); };
const PASSWORD = "e2e-browser-password-123";
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-e2e-"));
const frontendDist = path.join(tempRoot, "frontend-dist");
const artifacts = path.join(tempRoot, "artifacts");
const children = [];
let browser;
let readDb;

function log(step, detail = "") {
  console.log(`[e2e] ${step}${detail ? ` — ${detail}` : ""}`);
}

function spawnService(name, command, args, options) {
  const child = spawn(command, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
  const output = [];
  child.stdout.on("data", (chunk) => output.push(chunk.toString()));
  child.stderr.on("data", (chunk) => output.push(chunk.toString()));
  child.on("exit", (code) => {
    if (code && !child.killed) console.error(`[e2e] ${name} exited with ${code}\n${output.join("")}`);
  });
  child.output = () => output.join("");
  children.push(child);
  return child;
}

async function waitFor(url, { timeout = 40000, expect = (response) => response.ok } = {}) {
  const deadline = Date.now() + timeout;
  let last = "no response";
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(3000) });
      if (expect(response)) return response;
      last = `HTTP ${response.status}`;
    } catch (error) {
      last = error.message;
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  throw new Error(`Timed out waiting for ${url} (${last})`);
}

function sql(db, statement, params = []) {
  return new Promise((resolve, reject) => db.run(statement, params, function (error) {
    if (error) reject(error);
    else resolve({ lastID: this.lastID, changes: this.changes });
  }));
}

function sqlGet(db, statement, params = []) {
  return new Promise((resolve, reject) => db.get(statement, params, (error, row) => error ? reject(error) : resolve(row)));
}

async function apiRequest(pathname, { token, method = "GET", body } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(`${API}/api${pathname}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  let data = null;
  try { data = await response.json(); } catch { data = null; }
  return { status: response.status, data };
}

async function captureE2EOrder(db, orderId, amountMinor) {
  const providerPaymentIntentId = `intent_e2e_${orderId}`;
  const providerPaymentReference = `payment_e2e_${orderId}`;
  await bindProviderPaymentIntent(db, { orderId, provider: "e2e", providerPaymentIntentId, providerPaymentReference });
  return applyPaymentSucceeded(db, {
    orderId,
    provider: "e2e",
    providerEventId: `event_e2e_${orderId}`,
    amountMinor,
    currency: "INR",
    providerPaymentIntentId,
    providerPaymentReference,
    verifiedAt: new Date().toISOString(),
  });
}

async function signup(name, email) {
  const result = await apiRequest("/auth/signup", { method: "POST", body: { name, email, password: PASSWORD } });
  assert.equal(result.status, 201, `signup ${email} failed: ${JSON.stringify(result.data)}`);
  return result.data;
}

async function login(page, email, destination) {
  await page.goto(`${WEB}/login`);
  await page.getByLabel("Email").fill(email);
  await page.locator("#login-password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL((url) => url.pathname === destination, { timeout: 20000 });
}

async function openRoleContext(email, destination) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  page.setDefaultTimeout(20000);
  page.on("pageerror", (error) => console.error(`[e2e] page error: ${error.message}`));
  // The application confirms moderation, resubmission and destructive actions.
  page.on("dialog", (dialog) => dialog.accept());
  await login(page, email, destination);
  return { context, page };
}

async function assertTheme(page, preference, theme) {
  await page.waitForFunction(({ expectedPreference, expectedTheme }) => (
    document.documentElement.dataset.themePreference === expectedPreference &&
    document.documentElement.dataset.theme === expectedTheme
  ), { expectedPreference: preference, expectedTheme: theme });
}

async function clickTheme(page, mode) {
  await page.getByRole("button", { name: mode === "dark" ? "Use dark theme" : "Use light theme" }).click();
}

async function verifyThemeBehavior({ customerPage, farmerPage, adminPage }) {
  log("theme selector follows system settings, persists choices and remains accessible");
  const guestContext = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    colorScheme: "light"
  });
  try {
    const page = await guestContext.newPage();
    await page.goto(`${WEB}/login`);
    const selector = page.getByRole("group", { name: "Color theme" });
    assert.equal(await selector.getByRole("button").count(), 2, "Light and Dark stay visible in the compact theme control");
    assert.equal(await selector.locator(".theme-control-option[aria-pressed='true']").getAttribute("aria-label"), "Use light theme");
    await assertTheme(page, "system", "light");

    await clickTheme(page, "dark");
    await assertTheme(page, "dark", "dark");
    assert.equal(await page.evaluate(() => getComputedStyle(document.body).backgroundColor), "rgb(17, 26, 22)");
    assert.equal(await page.evaluate(() => localStorage.getItem("farmer-store-theme")), "dark");
    await page.reload();
    await assertTheme(page, "dark", "dark");
    await page.goto(`${WEB}/signup`);
    assert.equal(await page.locator(".theme-control-option[aria-pressed='true']").getAttribute("aria-label"), "Use dark theme", "preference persists across unauthenticated routes");

    await page.emulateMedia({ colorScheme: "light" });
    await assertTheme(page, "dark", "dark");
    await clickTheme(page, "light");
    await page.emulateMedia({ colorScheme: "dark" });
    await assertTheme(page, "light", "light");
    await page.evaluate(() => localStorage.removeItem("farmer-store-theme"));
    await page.reload();
    await assertTheme(page, "system", "dark");
    await page.emulateMedia({ colorScheme: "light" });
    await assertTheme(page, "system", "light");
    assert.equal(await page.evaluate(() => getComputedStyle(document.body).backgroundColor), "rgb(247, 249, 245)");

    // /signup uses the standalone AuthExperience and has no marketplace Navbar.
    // Mobile navigation lives on the public marketplace routes.
    await page.goto(`${WEB}/store`);
    await page.setViewportSize({ width: 768, height: 900 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, "the theme control must not cause tablet overflow");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator(".nav-toggle").click();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, "the guest theme control must not cause mobile overflow");
    const controlBounds = await page.getByRole("group", { name: "Color theme" }).boundingBox();
    assert.ok(controlBounds.x >= 0 && controlBounds.x + controlBounds.width <= 390, "theme selector must remain within the mobile viewport");
  } finally {
    await guestContext.close();
  }

  const restrictedContext = await browser.newContext();
  try {
    const page = await restrictedContext.newPage();
    await page.addInitScript(() => {
      Object.defineProperty(window, "localStorage", {
        configurable: true,
        get() {
          throw new Error("localStorage unavailable");
        }
      });
    });
    await page.goto(`${WEB}/login`);
    await clickTheme(page, "dark");
    await assertTheme(page, "dark", "dark");
  } finally {
    await restrictedContext.close();
  }

  await customerPage.goto(`${WEB}/store`);
  await clickTheme(customerPage, "dark");
  await customerPage.goto(`${WEB}/cart`);
  await assertTheme(customerPage, "dark", "dark");
  await customerPage.locator(".nav-account-toggle").click();
  const appearance = customerPage.getByRole("group", { name: "Appearance" });
  await appearance.getByRole("button", { name: "System" }).click();
  await assertTheme(customerPage, "system", "light");
  assert.equal(await customerPage.evaluate(() => localStorage.getItem("farmer-store-theme")), "system");
  await customerPage.emulateMedia({ colorScheme: "dark" });
  await assertTheme(customerPage, "system", "dark");
  await customerPage.emulateMedia({ colorScheme: "light" });
  await assertTheme(customerPage, "system", "light");
  await customerPage.keyboard.press("Escape");
  assert.equal(await customerPage.locator("#account-popover").count(), 0, "Escape closes the account popover");
  assert.equal(await customerPage.evaluate(() => document.activeElement?.classList.contains("nav-account-toggle")), true, "Escape returns focus to the account button");
  await clickTheme(customerPage, "dark");
  await assertTheme(customerPage, "dark", "dark");
  await customerPage.setViewportSize({ width: 390, height: 844 });
  assert.equal(await customerPage.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, "the mobile customer navigation must not overflow");

  await farmerPage.goto(`${WEB}/farmer/products`);
  await clickTheme(farmerPage, "light");
  await farmerPage.goto(`${WEB}/farmer-application`);
  await assertTheme(farmerPage, "light", "light");

  await adminPage.goto(`${WEB}/admin/users`);
  await clickTheme(adminPage, "dark");
  await adminPage.getByRole("heading", { name: "User management" }).waitFor();
  await assertTheme(adminPage, "dark", "dark");
}

// Clicking Edit loads the product asynchronously; interacting before the editor
// is populated would silently target the blank "Add a product" form.
async function openFarmerEditor(page, name) {
  const row = page.locator("tr").filter({ has: page.getByText(name, { exact: true }) });
  await row.getByRole("button", { name: "Edit" }).click();
  await page.getByRole("heading", { name: "Edit product" }).waitFor();
  await page.waitForFunction((expected) => {
    const input = document.querySelector("#product-editor input");
    return Boolean(input) && input.value === expected;
  }, name);
}

async function productFromApi(query) {
  const response = await fetch(`${API}/api/products?limit=100&q=${encodeURIComponent(query)}`);
  assert.equal(response.status, 200);
  const body = await response.json();
  return body.products.find((product) => product.name === query);
}

// Moderation is content-version guarded since M4.4: read the current version from the admin
// detail endpoint immediately before each decision and never reuse a stale value.
async function productContentVersion(productId, token) {
  const detail = await apiRequest(`/admin/products/${productId}`, { token });
  assert.equal(detail.status, 200, JSON.stringify(detail.data));
  const version = detail.data?.product?.content_version;
  assert.match(String(version), /^[0-9a-f]{64}$/, "admin detail must expose a sha256 content version");
  return version;
}
async function moderationRequest(productId, action, { token, reason } = {}) {
  const contentVersion = await productContentVersion(productId, token);
  return apiRequest(`/admin/products/${productId}/${action}`, {
    token,
    method: "POST",
    body: { content_version: contentVersion, ...(reason ? { reason } : {}) },
  });
}

async function main() {
  fs.mkdirSync(artifacts, { recursive: true });
  const dbPath = path.join(tempRoot, "e2e.sqlite");
  const uploadDir = path.join(tempRoot, "uploads");
  const png = await sharp({ create: { width: 320, height: 240, channels: 3, background: "#2f6b2f" } }).png().toBuffer();

  log("building the production frontend bundle");
  const build = spawnSync(process.execPath, [
    path.join(FRONTEND, "node_modules", "vite", "bin", "vite.js"),
    "build",
    "--outDir",
    frontendDist,
    "--emptyOutDir"
  ], {
    cwd: FRONTEND,
    env: { ...process.env, VITE_API_BASE_URL: `${API}/api`, VITE_E2E_ALLOW_ABSOLUTE_API_BASE: "true" },
    encoding: "utf8"
  });
  if (build.status !== 0) throw new Error(`frontend build failed:\n${build.stdout}\n${build.stderr}`);

  log("starting the isolated backend", `port ${API_PORT}`);
  const backend = spawnService("backend", process.execPath, ["index.js"], {
    cwd: BACKEND,
    env: {
      ...process.env,
      NODE_ENV: "test",
      DEPLOYMENT_ENV: "test",
      M3_TEST_SECURITY_BYPASS: "true",
      // This bypass is test-only and applies only to the disposable E2E server/database.
      PORT: String(API_PORT),
      DB_FILE: dbPath,
      UPLOAD_DIR: uploadDir,
      ENV_FILE: path.join(tempRoot, "absent.env"),
      JWT_SECRET: "e2e-browser-test-secret-never-use-in-production-123456",
      CORS_ALLOWED_ORIGINS: WEB,
      FRONTEND_BASE_URL: WEB,
      COOKIE_SECURE: "false",
      SESSION_COOKIE_SAME_SITE: "lax",
      // M23 encrypts order address snapshots. This disposable key belongs to the
      // throwaway E2E database only; production requires its own configured keyring.
      ORDER_ADDRESS_ENCRYPTION_ACTIVE_KEY_VERSION: "1",
      ORDER_ADDRESS_ENCRYPTION_KEY_V1: "dd".repeat(32),
      // Disposable key for saved delivery addresses on the isolated E2E database.
      DELIVERY_LOCATION_ENCRYPTION_KEY: "ce".repeat(32),
      // The isolated browser journey signs up and logs in more than ten synthetic accounts
      // from one loopback client; keep the production default untouched and raise only this
      // disposable E2E server's authentication request budget.
      AUTH_RATE_LIMIT_MAX: "80",
      EMAIL_OUTBOX_ENCRYPTION_KEY: PHASE6_OUTBOX_KEY,
      // The M21 coupon pagination fixture creates and archives more than thirty coupons
      // from one synthetic admin; raise only this disposable server's write budget.
      ORDER_RATE_LIMIT_MAX: "1000",
      EMAIL_PROVIDER: "test",
      UPLOAD_MIN_FREE_BYTES: "0",
      HEALTH_TIMEOUT_MS: "2000",
      GOOGLE_CLIENT_ID: "",
      GOOGLE_CLIENT_SECRET: "",
      GOOGLE_CALLBACK_URL: ""
    }
  });
  await waitFor(`${API}/health`);

  log("seeding users, applications and products through the public API");
  const customer = await signup("E2E Customer", "e2e-customer@example.test");
  const customerTwo = await signup("E2E Customer Two", "e2e-customer-two@example.test");
  const farmer = await signup("E2E Farmer", "e2e-farmer@example.test");
  const farmer2 = await signup("E2E Farmer Two", "e2e-farmer2@example.test");
  const farmer3 = await signup("E2E Farmer Three", "e2e-farmer3@example.test");
  const admin = await signup("E2E Admin", "e2e-admin@example.test");
  const publicCategories = await apiRequest("/products/categories");
  assert.equal(publicCategories.status, 200);
  const defaultCategoryId = publicCategories.data.categories.find((category) => category.active && category.parent_id === null)?.id;
  assert.ok(defaultCategoryId, "E2E requires an active top-level product category");
  const db = new sqlite3.Database(dbPath);
  db.configure("busyTimeout", 5000);
  try {
    await sql(db, "UPDATE users SET role='farmer' WHERE id IN (?,?,?)", [farmer.user.id, farmer2.user.id, farmer3.user.id]);
    await sql(db, "UPDATE users SET role='admin', is_admin=1 WHERE id=?", [admin.user.id]);
    await sql(db, "INSERT OR IGNORE INTO payment_providers(provider,display_name,active) VALUES('e2e','E2E test provider',1)");
    // M5.2 discovery fixtures for the disposable database. Consent is explicit: existing
    // farmers do not become visible merely because a later migration added the column.
    // Some fixtures retain private coordinates and one has none; discovery must match by
    // locality/PIN and must never return either coordinate.
    // Every approved farm carries an opaque public identifier, exactly as the API creates it.
    await sql(db, "INSERT INTO farmer_applications(user_id,public_id,status,farm_name,full_name,state,district,city_village,pincode,latitude,longitude,directory_consent) VALUES(?,?,'approved','E2E Farm','E2E Farmer','Karnataka','Mysuru','Mysuru','570001',12.2958,76.6394,1)", [farmer.user.id, "11111111-1111-4111-8111-111111111111"]);
    await sql(db, "INSERT INTO farmer_applications(user_id,public_id,status,farm_name,full_name,state,district,city_village,pincode,latitude,longitude,directory_consent) VALUES(?,?,'approved','Second Farm','E2E Farmer Two','Karnataka','Mysuru','Mysuru','570002',12.3112,76.6521,1)", [farmer2.user.id, "22222222-2222-4222-8222-222222222222"]);
    await sql(db, "INSERT INTO farmer_applications(user_id,public_id,status,farm_name,full_name,state,district,city_village,pincode,latitude,longitude,directory_consent) VALUES(?,?,'approved','No Coordinates Farm','E2E Farmer Three','Karnataka','Mysuru','Mysuru','570003',NULL,NULL,1)", [farmer3.user.id, "33333333-3333-4333-8333-333333333333"]);
    await sql(db, "INSERT INTO products(name,description,price,price_minor,unit,quantity,available,approval_status,owner_user_id,category_id,updated_at) VALUES('E2E No Coord Spinach','No coordinate test listing',40,4000,'kg',5,1,'approved',?,?,CURRENT_TIMESTAMP)", [farmer3.user.id, defaultCategoryId]);
  } finally {
    await new Promise((resolve) => db.close(resolve));
  }
  readDb = new sqlite3.Database(dbPath);
  readDb.configure("busyTimeout", 5000);

  const productBody = (name, price, quantity, available) => ({ name, description: `${name} grown for the browser workflow test.`, price, unit: "kg", quantity, available, location: "E2E Farm", category_id: defaultCategoryId });
  const tomatoes = await apiRequest("/products/farmer", { token: farmer.accessToken, method: "POST", body: productBody("E2E Tomatoes", 20, 5, true) });
  assert.equal(tomatoes.status, 201, JSON.stringify(tomatoes.data));
  const cucumbers = await apiRequest("/products/farmer", { token: farmer.accessToken, method: "POST", body: productBody("E2E Cucumbers", 30, 4, true) });
  assert.equal(cucumbers.status, 201, JSON.stringify(cucumbers.data));
  const zeroStock = await apiRequest("/products/farmer", { token: farmer.accessToken, method: "POST", body: productBody("E2E Zero Stock", 25, 0, false) });
  assert.equal(zeroStock.status, 201, JSON.stringify(zeroStock.data));
  // One product starts approved and one starts pending, so both the customer and the
  // moderation paths are exercised against realistic queue states.
  const approvedSeed = await moderationRequest(tomatoes.data.product.id, "approve", { token: admin.accessToken });
  assert.equal(approvedSeed.status, 200, JSON.stringify(approvedSeed.data));
  const featuredSeed = await apiRequest(`/admin/products/${tomatoes.data.product.id}/featured`, { token: admin.accessToken, method: "POST", body: {} });
  assert.equal(featuredSeed.status, 201, JSON.stringify(featuredSeed.data));
  const featuredAudit = await apiRequest(`/admin/analytics/audit?from=${utcDateOffset(-1)}&to=${utcDateOffset(0)}`, { token: admin.accessToken });
  assert.ok(featuredAudit.data.events.some(event => event.action === "product.featured" && event.entity_id === String(tomatoes.data.product.id)));
  assert.deepEqual((await apiRequest("/marketplace/featured")).data.products.map(product => product.id), [tomatoes.data.product.id]);
  assert.deepEqual((await apiRequest("/marketplace/trending")).data.products, [], "trend listings stay empty without five distinct customer accounts");

  // Identical product name, category and unit from two different farmers, priced differently,
  // so the comparison page has a real cheapest offer to identify.
  const compareBody = (price) => ({ name: "E2E Compare Spinach", description: "Comparison fixture grown for the browser workflow test.", price, unit: "kg", quantity: 6, available: true, location: "E2E Farm", category_id: defaultCategoryId });
  const compareA = await apiRequest("/products/farmer", { token: farmer.accessToken, method: "POST", body: compareBody(40) });
  assert.equal(compareA.status, 201, JSON.stringify(compareA.data));
  const compareB = await apiRequest("/products/farmer", { token: farmer2.accessToken, method: "POST", body: compareBody(35) });
  assert.equal(compareB.status, 201, JSON.stringify(compareB.data));
  for (const id of [compareA.data.product.id, compareB.data.product.id]) {
    const approved = await moderationRequest(id, "approve", { token: admin.accessToken });
    assert.equal(approved.status, 200, JSON.stringify(approved.data));
  }

  log("starting the production frontend server", `port ${WEB_PORT}`);
  spawnService("frontend", process.execPath, ["server.js"], {
    cwd: FRONTEND,
    env: { ...process.env, PORT: String(WEB_PORT), CSP_CONNECT_SRC: API, CSP_IMG_SRC: API, FRONTEND_DIST_DIR: frontendDist }
  });
  await waitFor(`${WEB}/healthz`);

  log("launching the system browser");
  try {
    browser = await chromium.launch({ channel: "chrome", headless: true });
  } catch (error) {
    log("Chrome channel unavailable, falling back to Edge", error.message.split("\n")[0]);
    browser = await chromium.launch({ channel: "msedge", headless: true });
  }

  const customerSession = await openRoleContext("e2e-customer@example.test", "/marketplace");
  const customerTwoSession = await openRoleContext("e2e-customer-two@example.test", "/marketplace");
  const farmerSession = await openRoleContext("e2e-farmer@example.test", "/farmer");
  const adminSession = await openRoleContext("e2e-admin@example.test", "/dashboard");

  try {
    await verifyThemeBehavior({
      customerPage: customerSession.page,
      farmerPage: farmerSession.page,
      adminPage: adminSession.page
    });
    log("M20 admin analytics, audit, authorization and CSV workflow");
    const adminPage = adminSession.page;
    assert.equal((await apiRequest("/admin/analytics/summary")).status, 401, "anonymous analytics access is rejected");
    assert.equal((await apiRequest("/admin/analytics/audit", { token: customer.accessToken })).status, 403, "customer audit access is rejected");
    assert.equal((await apiRequest("/admin/analytics/reports/audit.csv", { token: customer.accessToken })).status, 403, "customer CSV export is rejected");
    await customerSession.page.goto(`${WEB}/dashboard`);
    await customerSession.page.waitForURL(`${WEB}/store`, { timeout: 20000 });
    await adminPage.goto(`${WEB}/dashboard`);
    await adminPage.getByRole("heading", { name: "Admin analytics & audit" }).waitFor();
    await adminPage.getByRole("heading", { name: "Admin activity" }).waitFor();
    await adminPage.getByText("product.approved", { exact: true }).first().waitFor();
    await adminPage.getByLabel("From (UTC)").fill(utcDateOffset(-7));
    await adminPage.getByLabel("To (UTC)").fill(new Date().toISOString().slice(0, 10));
    await adminPage.getByRole("button", { name: "Apply range" }).click();
    await adminPage.getByRole("heading", { name: "Admin activity" }).waitFor();
    const auditDownload = adminPage.waitForEvent("download");
    await adminPage.getByLabel("Export report").selectOption("audit");
    assert.match((await auditDownload).suggestedFilename(), /farmer-store-audit-.*\.csv/);
    await adminPage.setViewportSize({ width: 390, height: 844 });
    assert.equal(await adminPage.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, "admin analytics must fit a mobile viewport");
    await adminPage.setViewportSize({ width: 1280, height: 900 });
    log("M8 customer uses search suggestions, wishlist, account isolation and recently viewed");
    const customerPage = customerSession.page;
    await customerPage.setViewportSize({ width: 1280, height: 900 });
    await customerPage.goto(`${WEB}/marketplace`);
    await customerPage.getByRole("heading", { name: "Featured from local farms" }).waitFor();
    await customerPage.locator("#market-search").fill("E2E Tom");
    await customerPage.getByRole("option", { name: /E2E Tomatoes product/ }).waitFor();
    await customerPage.locator("#market-search").press("ArrowDown");
    await customerPage.locator("#market-search").press("Enter");
    await customerPage.getByRole("link", { name: "View E2E Tomatoes" }).last().click();
    await customerPage.getByRole("button", { name: "Save E2E Tomatoes to wishlist" }).last().click();
    await customerPage.getByRole("link", { name: "Wishlist", exact: true }).first().click();
    await customerPage.getByRole("heading", { name: "E2E Tomatoes" }).waitFor();
    await customerTwoSession.page.goto(`${WEB}/wishlist`);
    await customerTwoSession.page.getByText(/Your wishlist is empty/).waitFor();
    await customerPage.reload();
    await customerPage.getByRole("heading", { name: "E2E Tomatoes" }).waitFor();
    await customerPage.getByRole("button", { name: "Remove E2E Tomatoes from wishlist" }).click();
    await customerPage.getByText(/Your wishlist is empty/).waitFor();
    await customerPage.goto(`${WEB}/products/${tomatoes.data.product.id}`);
    await customerPage.getByRole("heading", { name: "E2E Tomatoes" }).waitFor();
    const recentStatus = await apiRequest("/customer-experience/recently-viewed", { token: customer.accessToken });
    assert.equal(recentStatus.status, 200);
    assert.ok(recentStatus.data.products.some(product => product.id === tomatoes.data.product.id));
    await customerPage.locator(".nav-more-toggle").click();
    await customerPage.getByRole("link", { name: "Recently viewed", exact: true }).first().click();
    await customerPage.getByRole("heading", { name: "Recently viewed" }).waitFor();
    await customerPage.getByRole("heading", { name: "E2E Tomatoes" }).waitFor();
    await customerTwoSession.page.goto(`${WEB}/recently-viewed`);
    await customerTwoSession.page.getByText(/You have not viewed any eligible products yet/).waitFor();
    await customerPage.getByRole("button", { name: "Clear history" }).click();
    await customerPage.getByText(/You have not viewed any eligible products yet/).waitFor();
    await customerPage.goto(`${WEB}/marketplace`);
    await customerPage.setViewportSize({ width: 390, height: 844 });
    assert.equal(await customerPage.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, "marketplace highlights and search must fit mobile width");
    await customerPage.setViewportSize({ width: 1280, height: 900 });
    await customerPage.getByRole("region", { name: "Featured from local farms" }).getByRole("link", { name: "View E2E Tomatoes" }).click();
    await customerPage.waitForURL(`${WEB}/products/${tomatoes.data.product.id}`);
    const productDetail = customerPage.getByRole("article").filter({ has: customerPage.getByRole("heading", { name: "E2E Tomatoes", level: 1 }) });
    await productDetail.getByRole("button", { name: "Add to cart" }).click();
    await customerPage.getByRole("link", { name: /View cart/ }).click();
    await customerPage.getByRole("button", { name: "Continue to checkout" }).click();
    await customerPage.getByLabel("Full name").fill("E2E Buyer");
    await customerPage.getByLabel("Phone number").fill("+91 90000 00000");
    await customerPage.getByLabel("Street and house number").fill("1 Test Lane");
    await customerPage.getByLabel("City").fill("Mysuru");
    await customerPage.getByLabel("Postal code").fill("570001");
    await customerPage.getByRole("button", { name: "Check delivery and pickup options" }).click();
    await customerPage.getByText(/Coverage is unknown for this existing farmer/).waitFor();
    // M23 requires an explicit method per farmer group; a legacy farmer offers delivery.
    await customerPage.getByRole("radio", { name: "Delivery", exact: true }).check();
    await customerPage.getByRole("button", { name: "Place order" }).click();
    await customerPage.waitForURL(/\/success\?id=\d+/, { timeout: 20000 });
    await customerPage.getByRole("heading", { name: "Thank you!" }).waitFor();
    const confirmation = await customerPage.getByText(/^Order #\d+/).textContent();
    assert.match(confirmation, /^Order #\d+/);
    const orderId = Number(confirmation.match(/\d+/)[0]);
    const stock = await sqlGet(readDb, "SELECT quantity FROM products WHERE id=?", [tomatoes.data.product.id]);
    assert.equal(stock.quantity, 4, "checkout must decrement inventory transactionally");
    const captured = await captureE2EOrder(readDb, orderId, 2000);
    assert.equal(captured.outcome, "applied", "the E2E test provider consumes the order through the existing internal verified-payment seam");
    log("checkout confirmed", `order ${orderId}, tomatoes stock ${stock.quantity}`);

    log("2/15 farmer creates a product and uploads an image");
    const farmerPage = farmerSession.page;
    await farmerPage.goto(`${WEB}/farmer/products`);
    await farmerPage.getByRole("button", { name: /Add product/ }).click();
    await farmerPage.getByLabel(/Product name/).fill("E2E Cucumbers Fresh");
    const publicCategories = await apiRequest("/products/categories");
    const vegetableCategory = publicCategories.data.categories.find((category) => category.slug === "vegetables");
    assert.ok(vegetableCategory, "the seeded dynamic category taxonomy must be available");
    await farmerPage.getByLabel("Category").selectOption(String(vegetableCategory.id));
    const organicCheckbox = farmerPage.getByRole("checkbox", { name: /^Organic/ });
    const farmingMethodSelect = farmerPage.getByLabel("Farming method", { exact: true });
    assert.equal(await organicCheckbox.count(), 1, "Organic must have one accessible checkbox");
    assert.equal(await farmingMethodSelect.count(), 1, "Farming method must have one accessible select");
    await organicCheckbox.check();
    await farmingMethodSelect.selectOption("Organic");
    await farmerPage.getByLabel(/Price/).fill("45");
    await farmerPage.getByLabel(/Unit/).fill("kg");
    await farmerPage.getByLabel(/Available quantity/).fill("7");
    await farmerPage.getByLabel(/Harvest date/).fill("2026-11-20");
    await farmerPage.getByLabel(/Farm location/).fill("E2E Farm");
    await farmerPage.getByLabel(/Description/).fill("Crisp cucumbers with a browser-uploaded image.");
    await farmerPage.locator('input[type="file"]').setInputFiles({ name: "private-client-name.png", mimeType: "image/png", buffer: png });
    await farmerPage.getByLabel(/I confirm that I have permission to submit these photographs/).check();
    await farmerPage.getByRole("button", { name: "Create product" }).click();
    await farmerPage.getByRole("status").filter({ hasText: /awaiting admin review/i }).waitFor();
    const createdRow = farmerPage.locator("tr", { hasText: "E2E Cucumbers Fresh" });
    await createdRow.waitFor();
    assert.match(await createdRow.textContent(), /pending/i);
    await openFarmerEditor(farmerPage, "E2E Cucumbers Fresh");
    await farmerPage.waitForFunction(() => [...document.querySelectorAll('.image-manager[aria-label="Product image gallery"] img')].some((image) => image.complete && image.naturalWidth > 0));
    const created = await apiRequest("/admin/products?limit=100&q=E2E%20Cucumbers%20Fresh", { token: admin.accessToken });
    const createdProduct = created.data.products.find((product) => product.name === "E2E Cucumbers Fresh");
    assert.ok(createdProduct, "created product must exist");
    const savedAttributes = await sqlGet(readDb, "SELECT attributes_json FROM products WHERE id=?", [createdProduct.id]);
    assert.deepEqual(JSON.parse(savedAttributes.attributes_json), { organic: true, farming_method: "Organic" });
    const imageRow = await sqlGet(readDb, "SELECT storage_key FROM product_images WHERE product_id=? ORDER BY id DESC LIMIT 1", [createdProduct.id]);
    assert.ok(imageRow?.storage_key, "the upload must be recorded against the product");
    const imageUrl = `${API}/api/product-images/${imageRow.storage_key}`;
    assert.equal((await fetch(imageUrl)).status, 404, "pending images must not be public");
    const privateImage = await fetch(imageUrl, { headers: { Authorization: `Bearer ${farmer.accessToken}` } });
    assert.equal(privateImage.status, 200, "the owner can read a pending upload");
    const storedBytes = Buffer.from(await privateImage.arrayBuffer());
    const metadata = await sharp(storedBytes).metadata();
    assert.equal(metadata.format, "png");
    assert.equal(metadata.exif, undefined, "uploaded metadata must be stripped");

    log("3/15 admin approves the newly created product");
    await adminPage.goto(`${WEB}/admin/products`);
    await adminPage.getByLabel("Search products or farmers").fill("E2E Cucumbers Fresh");
    await adminPage.getByLabel("Review status").selectOption("");
    await adminPage.getByRole("button", { name: "Search / refresh" }).click();
    await adminPage.getByRole("button", { name: "Inspect" }).first().click();
    await adminPage.getByRole("button", { name: "Approve product" }).click();
    let approvedProduct = null;
    for (let attempt = 0; attempt < 30; attempt += 1) {
      approvedProduct = await productFromApi("E2E Cucumbers Fresh");
      if (approvedProduct) break;
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    assert.ok(approvedProduct, "approved product must appear in the public marketplace API");

    log("4/15 customer sees the approved product");
    await customerPage.goto(`${WEB}/marketplace`);
    await customerPage.getByRole("link", { name: "View E2E Cucumbers Fresh" }).waitFor();
    await adminPage.goto(`${WEB}/admin/products`);
    await adminPage.getByLabel("Search products or farmers").fill("E2E Cucumbers Fresh");
    await adminPage.getByLabel("Review status").selectOption("");
    await adminPage.getByRole("button", { name: "Search / refresh" }).click();
    await adminPage.locator("tr").filter({ hasText: "E2E Cucumbers Fresh" }).getByRole("button", { name: "Inspect" }).click();
    await adminPage.getByRole("button", { name: "Feature product" }).click();
    await adminPage.getByRole("status").filter({ hasText: "added to featured products" }).waitFor();
    const featuredAfterUi = await apiRequest("/marketplace/featured");
    assert.ok(featuredAfterUi.data.products.some(product => Number(product.id) === Number(createdProduct.id)), JSON.stringify({ expectedProductId: createdProduct.id, featuredProductIds: featuredAfterUi.data.products.map(product => product.id) }));
    await adminPage.getByRole("button", { name: "Remove from featured" }).click();
    await adminPage.getByRole("status").filter({ hasText: "removed from featured products" }).waitFor();
    const unfeaturedAudit = await apiRequest(`/admin/analytics/audit?from=${utcDateOffset(-1)}&to=${utcDateOffset(0)}`, { token: admin.accessToken });
    assert.ok(unfeaturedAudit.data.events.some(event => event.action === "product.unfeatured" && event.entity_id === String(createdProduct.id)));

    log("5/15 admin rejects another product with a reason");
    const reason = "Please add clearer harvest and storage details.";
    await adminPage.goto(`${WEB}/admin/products`);
    await adminPage.getByLabel("Search products or farmers").fill("E2E Cucumbers");
    await adminPage.getByLabel("Review status").selectOption("");
    await adminPage.getByRole("button", { name: "Search / refresh" }).click();
    const rejectRow = adminPage.locator("tr").filter({ has: adminPage.getByText("E2E Cucumbers", { exact: true }) });
    await rejectRow.getByRole("button", { name: "Inspect" }).click();
    await adminPage.getByLabel(/Rejection reason/).fill(reason);
    await adminPage.getByRole("button", { name: "Reject product" }).click();
    // The click dispatches the async React handler; wait for its success state before
    // reading the API so this assertion cannot race the moderation request.
    await adminPage.getByRole("status").filter({ hasText: "Product rejected." }).waitFor();
    const rejected = await apiRequest(`/admin/products/${cucumbers.data.product.id}`, { token: admin.accessToken });
    assert.equal(rejected.data.product.approval_status, "rejected");
    assert.equal(rejected.data.product.moderation_reason, reason);

    log("6/15 farmer edits the rejected product and resubmits it");
    await farmerPage.goto(`${WEB}/farmer/products`);
    const rejectedRow = farmerPage.locator("tr").filter({ has: farmerPage.getByText("E2E Cucumbers", { exact: true }) });
    await rejectedRow.waitFor();
    assert.match(await rejectedRow.textContent(), /Feedback: Please add clearer harvest/);
    await openFarmerEditor(farmerPage, "E2E Cucumbers");
    await farmerPage.getByLabel(/Description/).fill("Harvested this morning and stored at 4°C; delivery within 24 hours.");
    await farmerPage.getByRole("button", { name: "Save changes" }).click();
    const stillRejected = farmerPage.getByRole("status").filter({ hasText: /still rejected/i });
    await stillRejected.waitFor();
    await farmerPage.goto(`${WEB}/farmer/products`);
    const afterEdit = farmerPage.locator("tr").filter({ has: farmerPage.getByText("E2E Cucumbers", { exact: true }) });
    assert.match(await afterEdit.textContent(), /Feedback: Please add clearer harvest/, "the rejection reason must stay visible after editing");
    await afterEdit.getByRole("button", { name: "Resubmit" }).click();
    await farmerPage.getByRole("status").filter({ hasText: /resubmitted for admin review/i }).waitFor();
    const resubmitted = await apiRequest(`/admin/products/${cucumbers.data.product.id}`, { token: admin.accessToken });
    assert.equal(resubmitted.data.product.approval_status, "pending");
    assert.equal(resubmitted.data.product.moderation_reason, null);

    log("7/15 admin approves the resubmitted product and history keeps the resubmission");
    await adminPage.goto(`${WEB}/admin/products`);
    await adminPage.getByLabel("Search products or farmers").fill("E2E Cucumbers");
    await adminPage.getByLabel("Review status").selectOption("");
    await adminPage.getByRole("button", { name: "Search / refresh" }).click();
    await adminPage.locator("tr").filter({ has: adminPage.getByText("E2E Cucumbers", { exact: true }) }).getByRole("button", { name: "Inspect" }).click();
    await adminPage.getByText("Resubmitted by the farmer for review").waitFor({ timeout: 15000 });
    const historyText = await adminPage.locator(".farmer-history").textContent();
    assert.match(historyText, /Resubmitted by the farmer for review/);
    assert.match(historyText, /Please add clearer harvest and storage details/);
    await adminPage.getByRole("button", { name: "Approve product" }).click();
    let finalProduct = null;
    for (let attempt = 0; attempt < 30; attempt += 1) {
      finalProduct = await productFromApi("E2E Cucumbers");
      if (finalProduct) break;
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    assert.ok(finalProduct, "the resubmitted product must be live after approval");

    log("8/15 a zero-stock product cannot become purchasable");
    await farmerPage.goto(`${WEB}/farmer/products`);
    await openFarmerEditor(farmerPage, "E2E Zero Stock");
    if (!(await farmerPage.getByLabel(/Available for purchase/).isChecked())) await farmerPage.getByLabel(/Available for purchase/).check();
    await farmerPage.getByRole("button", { name: "Save changes" }).click();
    await farmerPage.getByRole("alert").filter({ hasText: /positive quantity/i }).waitFor();
    await customerPage.goto(`${WEB}/marketplace`);
    await customerPage.getByPlaceholder("Tomatoes, grains…").fill("E2E Zero Stock");
    await customerPage.getByRole("button", { name: "Apply filters" }).click();
    await customerPage.getByText(/No products match/).waitFor();

    log("9/15 another farmer cannot read or modify these products");
    const otherContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const otherPage = await otherContext.newPage();
    otherPage.setDefaultTimeout(20000);
    await login(otherPage, "e2e-farmer2@example.test", "/farmer");
    await otherPage.goto(`${WEB}/farmer/products`);
    assert.equal(await otherPage.getByText("E2E Tomatoes").count(), 0);
    assert.equal(await otherPage.getByText("E2E Cucumbers").count(), 0);
    const foreignUpdate = await apiRequest(`/products/mine/${tomatoes.data.product.id}`, { token: farmer2.accessToken, method: "PATCH", body: { price: 1 } });
    assert.equal(foreignUpdate.status, 404, "a farmer must not update another farmer's product");
    const foreignDelete = await apiRequest(`/products/mine/${tomatoes.data.product.id}`, { token: farmer2.accessToken, method: "DELETE" });
    assert.equal(foreignDelete.status, 404, "a farmer must not delete another farmer's product");
    await otherContext.close();

    log("10/15 customer discovers approved farmers by locality and PIN without coordinate probing");
    const coordinateProbe = await apiRequest("/marketplace/farmers?latitude=12.2958&longitude=76.6394&sort=distance");
    assert.equal(coordinateProbe.status, 400, "public discovery must reject arbitrary coordinates");
    const pinProbe = await apiRequest("/marketplace/farmers?location=570001&limit=10");
    assert.equal(pinProbe.status, 200, JSON.stringify(pinProbe.data));
    assert.equal(JSON.stringify(pinProbe.data).includes("latitude"), false, "public discovery must not return farm coordinates");
    assert.equal(JSON.stringify(pinProbe.data).includes("distance_km"), false, "public discovery must not return exact distances");
    await customerPage.goto(`${WEB}/nearby`);
    await customerPage.getByLabel("City, locality or PIN code").fill("Mysuru");
    await customerPage.getByRole("button", { name: "Find farmers" }).click();
    await customerPage.getByRole("heading", { name: "E2E Farm" }).waitFor();
    await customerPage.getByText("Same city or village").first().waitFor();
    assert.match(await customerPage.locator(".nearby-card").first().textContent(), /administrative-area match, not a distance/, "locality results must not invent a distance");
    const noCoordinatesCard = customerPage.locator(".nearby-card").filter({ hasText: "No Coordinates Farm" });
    await noCoordinatesCard.waitFor();
    assert.match(await noCoordinatesCard.textContent(), /Same city or village/, "farms without private coordinates must still be discoverable by locality");
    assert.equal((await customerPage.locator("body").textContent()).includes("12.2958"), false, "the page must not render farm coordinates");
    await customerPage.setViewportSize({ width: 390, height: 844 });
    assert.equal(await customerPage.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, "nearby discovery must not overflow horizontally at 390px");

    log("10b/15 farmer controls public directory visibility and opt-out is immediate");
    await farmerPage.setViewportSize({ width: 1280, height: 900 });
    await farmerPage.goto(`${WEB}/farmer-application`);
    const visibility = farmerPage.getByLabel(/Allow my farm to appear in the public farmer directory/);
    await visibility.waitFor();
    assert.equal(await visibility.isChecked(), true, "the seeded fixture explicitly opted in");
    await visibility.uncheck();
    await farmerPage.getByRole("status").filter({ hasText: "removed from the public directory" }).waitFor();
    await customerPage.goto(`${WEB}/nearby`);
    await customerPage.getByLabel("City, locality or PIN code").fill("Mysuru");
    await customerPage.getByRole("button", { name: "Find farmers" }).click();
    await customerPage.getByRole("heading", { name: "Second Farm" }).waitFor();
    assert.equal(await customerPage.getByRole("heading", { name: "E2E Farm" }).count(), 0, "opt-out must hide the farm immediately");
    await visibility.check();
    await farmerPage.getByRole("status").filter({ hasText: "now listed in the public directory" }).waitFor();
    await customerPage.getByRole("button", { name: "Find farmers" }).click();
    await customerPage.getByRole("heading", { name: "E2E Farm" }).waitFor();

    await customerPage.setViewportSize({ width: 1280, height: 900 });
    log("11/15 customer compares identical products and sees the cheapest offer");
    await customerPage.goto(`${WEB}/compare`);
    await customerPage.getByLabel("Product to compare").fill("E2E Compare Spinach");
    await customerPage.getByRole("button", { name: "Compare" }).click();
    const compareGroup = customerPage.locator(".compare-card").filter({ hasText: "E2E Compare Spinach" });
    await compareGroup.waitFor();
    await customerPage.getByText(/A rating filter hides listings that have no rating yet/).waitFor();
    const offerRows = compareGroup.locator(".offer-table tbody tr");
    assert.equal(await offerRows.count(), 2, "both farmers' offers must be compared");
    assert.match(await offerRows.first().textContent(), /₹35\.00/);
    assert.match(await offerRows.first().textContent(), /Cheapest/);
    assert.match(await compareGroup.textContent(), /E2E Farm/);
    assert.match(await compareGroup.textContent(), /Second Farm/);

    // M19: offer sorting and filters work in the browser, and an unrated offer is never
    // described with a rating it does not have.
    await customerPage.getByLabel("Sort offers").selectOption("stated_price_desc");
    await customerPage.locator(".offer-table tbody tr", { hasText: "₹40.00" }).first().waitFor();
    assert.match(await offerRows.first().textContent(), /₹40\.00/, "the highest stated price sorts first");
    await customerPage.getByLabel("Highest price (₹)").fill("36");
    await customerPage.getByRole("button", { name: "Compare" }).click();
    await customerPage.locator(".offer-table tbody tr", { hasText: "₹35.00" }).first().waitFor();
    assert.equal(await offerRows.count(), 1, "the price filter keeps only the offer inside the range");
    const ratingFilter = customerPage.getByRole("combobox", { name: /^Rating/ });
    await ratingFilter.selectOption("4");
    await customerPage.getByText(/No offer matches these filters/).waitFor();
    await ratingFilter.selectOption("");
    await customerPage.locator(".offer-table tbody tr", { hasText: "₹35.00" }).first().waitFor();
    // The offer table scrolls inside .offer-table-wrap. A 375px client width matches a
    // classic desktop scrollbar, as used by the CI browser; the page must not widen there.
    for (const width of [390, 375]) {
      await customerPage.setViewportSize({ width, height: 844 });
      assert.equal(await customerPage.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, `price comparison must not overflow horizontally at ${width}px`);
    }
    await customerPage.setViewportSize({ width: 390, height: 844 });

    log("12/15 farmer reviews analytics calculated from real orders and filters by period");
    const basilListing = await apiRequest("/products/farmer", { token: farmer.accessToken, method: "POST", body: { name: "E2E Basil", description: "Analytics fixture grown for the browser workflow test.", price: 25, unit: "kg", quantity: 20, available: true, location: "E2E Farm", category_id: defaultCategoryId } });
    assert.equal(basilListing.status, 201, JSON.stringify(basilListing.data));
    assert.equal((await moderationRequest(basilListing.data.product.id, "approve", { token: admin.accessToken })).status, 200);
    const olderOrder = await apiRequest("/orders", { token: customer.accessToken, method: "POST", body: { items: [{ productId: basilListing.data.product.id, quantity: 4 }], address: { name: "E2E Buyer", phone: "+91 90000 00000", street: "1 Test Lane", city: "Mysuru", pincode: "570001" } } });
    assert.equal(olderOrder.status, 201, JSON.stringify(olderOrder.data));
    assert.equal((await captureE2EOrder(readDb, olderOrder.data.order.id, 10000)).outcome, "applied");
    // Backdate the second real order so the 30-day and 90-day windows differ. This proves
    // the filter reaches the query, not only the label.
    await sql(readDb, "UPDATE orders SET created_at=datetime('now','-45 days') WHERE id=?", [olderOrder.data.order.id]);

    // A single expensive unit makes the quantity and sales-value rankings diverge:
    // E2E Saffron leads the value chart while E2E Basil still leads units sold.
    const saffronListing = await apiRequest("/products/farmer", { token: farmer.accessToken, method: "POST", body: { name: "E2E Saffron", description: "High-value analytics fixture for the ranking workflow.", price: 500, unit: "kg", quantity: 10, available: true, location: "E2E Farm", category_id: defaultCategoryId } });
    assert.equal(saffronListing.status, 201, JSON.stringify(saffronListing.data));
    assert.equal((await moderationRequest(saffronListing.data.product.id, "approve", { token: admin.accessToken })).status, 200);
    const saffronOrder = await apiRequest("/orders", { token: customer.accessToken, method: "POST", body: { items: [{ productId: saffronListing.data.product.id, quantity: 1 }], address: { name: "E2E Buyer", phone: "+91 90000 00000", street: "1 Test Lane", city: "Mysuru", pincode: "570001" } } });
    assert.equal(saffronOrder.status, 201, JSON.stringify(saffronOrder.data));
    assert.equal((await captureE2EOrder(readDb, saffronOrder.data.order.id, 50000)).outcome, "applied");
    await sql(readDb, "UPDATE orders SET created_at=datetime('now','-45 days') WHERE id=?", [saffronOrder.data.order.id]);

    // An approved listing with no stock is not publicly live, so its label has to
    // say so honestly instead of calling it a live listing.
    const emptyListing = await apiRequest("/products/farmer", { token: farmer.accessToken, method: "POST", body: productBody("E2E Out Of Stock", 40, 0, false) });
    assert.equal(emptyListing.status, 201, JSON.stringify(emptyListing.data));
    assert.equal((await moderationRequest(emptyListing.data.product.id, "approve", { token: admin.accessToken })).status, 200);

    await farmerPage.setViewportSize({ width: 1280, height: 900 });
    await farmerPage.goto(`${WEB}/farmer/analytics`);
    await farmerPage.getByRole("heading", { name: "Analytics and insights" }).waitFor();
    const salesCard = farmerPage.locator(".analytics-metric").filter({ hasText: "Sales value" });
    await salesCard.getByText("₹20.00").waitFor();
    assert.match(await farmerPage.locator(".analytics-metric").filter({ hasText: "Orders" }).textContent(), /1/);
    assert.equal(await farmerPage.locator(".analytics-charts svg.recharts-surface").count(), 5, "all five charts render real SVG series");
    assert.equal(await farmerPage.locator(".chart-area[role='img'][aria-labelledby][aria-describedby]").count(), 5, "each chart has an accessible name and description");
    const chartTables = farmerPage.locator("details.analytics-data-table");
    assert.equal(await chartTables.count(), 5, "exactly five accessible chart data tables");
    for (const id of ["sales", "orders", "top-products", "product-values", "statuses"]) {
      const table = farmerPage.locator(`details[data-chart-table="${id}"]`);
      assert.equal(await table.count(), 1, `${id} must expose a collapsible data table`);
      await table.locator("summary").waitFor();
      assert.ok((await table.locator("tbody tr").count()) >= 1, `${id} data table must contain values`);
    }
    await farmerPage.locator('details[data-chart-table="sales"] summary').click();
    assert.equal(await farmerPage.locator('details[data-chart-table="sales"]').getAttribute("open"), "", "the data table opens on demand");
    await farmerPage.getByRole("button", { name: "Last 7 days" }).click();
    await salesCard.getByText("₹20.00").waitFor();
    assert.match(await farmerPage.locator(".analytics-metric").filter({ hasText: "Units sold" }).textContent(), /1/, "the 7-day window only contains today's checkout");
    await farmerPage.getByRole("button", { name: "Last 90 days" }).click();
    await salesCard.getByText("₹620.00").waitFor();
    assert.match(await farmerPage.locator(".analytics-metric").filter({ hasText: "Units sold" }).textContent(), /6/);
    assert.match(await farmerPage.locator(".analytics-metric").filter({ hasText: "Best-selling product" }).textContent(), /E2E Basil/);
    const basilRow = farmerPage.locator(".analytics-product-table tbody tr").filter({ hasText: "E2E Basil" });
    assert.match(await basilRow.textContent(), /4/);
    assert.match(await basilRow.textContent(), /₹100\.00/);
    assert.match(await farmerPage.locator(".analytics-product-table tbody tr").filter({ hasText: "E2E Zero Stock" }).textContent(), /₹0\.00/, "a listing with no sales is shown honestly");
    const liveListingRow = farmerPage.locator(".analytics-product-table tbody tr").filter({ hasText: "E2E Basil" });
    assert.match(await liveListingRow.textContent(), /Live in the marketplace/, "an approved in-stock listing is described as publicly live");
    const emptyListingRow = farmerPage.locator(".analytics-product-table tbody tr").filter({ hasText: "E2E Out Of Stock" });
    assert.equal(await emptyListingRow.count(), 1, "the approved out-of-stock listing is on the first page");
    assert.match(await emptyListingRow.textContent(), /Out of stock/, "an out-of-stock listing is labelled honestly");
    assert.equal((await farmerPage.locator(".analytics-product-table").textContent()).includes("Live listing"), false, "approval and stock alone are not called a live listing");
    assert.match(await farmerPage.locator(".analytics-metric").filter({ hasText: "Active products" }).textContent(), /total listings/);
    // Ranking and accessibility evidence from the same 90-day view: the unit
    // chart is led by E2E Basil, the value chart by E2E Saffron, and both data
    // tables carry the underlying numbers.
    assert.match(await farmerPage.locator('details[data-chart-table="top-products"] tbody tr').first().textContent(), /E2E Basil/, "the quantity chart ranks by units sold");
    assert.match(await farmerPage.locator('details[data-chart-table="product-values"] tbody tr').first().textContent(), /E2E Saffron/, "the value chart ranks by sales value");
    const valueTableText = await farmerPage.locator('details[data-chart-table="product-values"]').textContent();
    for (const value of ["₹500.00", "₹100.00", "₹20.00"]) {
      assert.equal(valueTableText.includes(value), true, `the value table must show ${value}`);
    }
    const quantityChartBeforeSort = await farmerPage.locator('details[data-chart-table="top-products"] tbody tr').first().textContent();
    const valueChartBeforeSort = await farmerPage.locator('details[data-chart-table="product-values"] tbody tr').first().textContent();

    await farmerPage.getByLabel("Sort by").selectOption("value");
    await farmerPage.waitForFunction(() => document.querySelector(".analytics-product-table tbody tr")?.textContent.includes("E2E Saffron"));
    assert.equal(await farmerPage.locator('details[data-chart-table="top-products"] tbody tr').first().textContent(), quantityChartBeforeSort, "the table sort must not reorder the quantity chart");
    assert.equal(await farmerPage.locator('details[data-chart-table="product-values"] tbody tr').first().textContent(), valueChartBeforeSort, "the table sort must not reorder the value chart");
    assert.match(await farmerPage.locator(".analytics-activity-item").first().textContent(), /Order #\d+/);
    assert.match(await farmerPage.locator(".analytics-pagination-summary").textContent(), /^Showing 1–\d+ of \d+ products$/);

    const customerAnalytics = await apiRequest("/farmer/analytics/summary", { token: customer.accessToken });
    assert.equal(customerAnalytics.status, 403, "customers must not read farmer analytics");
    const adminAnalytics = await apiRequest("/farmer/analytics/summary", { token: admin.accessToken });
    assert.equal(adminAnalytics.status, 403, "administrators must not read farmer analytics");
    await customerPage.goto(`${WEB}/farmer/analytics`);
    await customerPage.waitForURL(/\/store$/, { timeout: 20000 });

    await clickTheme(farmerPage, "dark");
    await farmerPage.setViewportSize({ width: 390, height: 844 });
    await farmerPage.waitForFunction(() => document.documentElement.dataset.theme === "dark");
    const analyticsOverflow = await farmerPage.evaluate(() => ({
      documentWidth: document.documentElement.scrollWidth,
      viewportWidth: document.documentElement.clientWidth,
      elements: [...document.querySelectorAll("body *")].filter((element) => {
        const bounds = element.getBoundingClientRect();
        return bounds.width > 0 && (bounds.left < -1 || bounds.right > innerWidth + 1);
      }).slice(0, 12).map((element) => ({
        tag: element.tagName.toLowerCase(), className: String(element.className).slice(0, 80),
        left: Math.round(element.getBoundingClientRect().left), right: Math.round(element.getBoundingClientRect().right),
        width: Math.round(element.getBoundingClientRect().width),
      })),
    }));
    assert.ok(analyticsOverflow.documentWidth <= analyticsOverflow.viewportWidth, `analytics must not overflow at 390px: ${JSON.stringify(analyticsOverflow)}`);
    const analyticsWidth = await farmerPage.locator(".analytics-chart-wide").boundingBox();
    assert.ok(analyticsWidth.x >= 0 && analyticsWidth.x + analyticsWidth.width <= 390, "charts must fit the mobile viewport");
    const mobileTable = await farmerPage.locator('details[data-chart-table="top-products"]').boundingBox();
    assert.ok(mobileTable.x >= 0 && mobileTable.x + mobileTable.width <= 390, "chart data tables must fit the mobile viewport");
    await clickTheme(farmerPage, "light");
    await farmerPage.setViewportSize({ width: 1280, height: 900 });

    log("13/15 another farmer cannot see these analytics");
    const otherAnalyticsContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const otherAnalyticsPage = await otherAnalyticsContext.newPage();
    otherAnalyticsPage.setDefaultTimeout(20000);
    await login(otherAnalyticsPage, "e2e-farmer2@example.test", "/farmer");
    await otherAnalyticsPage.goto(`${WEB}/farmer/analytics`);
    await otherAnalyticsPage.getByRole("heading", { name: "Analytics and insights" }).waitFor();
    await otherAnalyticsPage.getByText(/No orders included your products/).waitFor();
    assert.equal(await otherAnalyticsPage.getByText("E2E Basil").count(), 0, "another farmer must not see this farmer's product");
    const otherSummary = await apiRequest("/farmer/analytics/summary?period=all", { token: farmer2.accessToken });
    assert.equal(otherSummary.status, 200);
    assert.equal(otherSummary.data.totals.orders, 0);
    assert.equal(JSON.stringify(otherSummary.data).includes("E2E Basil"), false);
    await otherAnalyticsContext.close();

    log("14/15 admin creates a coupon and customer reserves, cancels and releases it");
    await adminPage.goto(`${WEB}/admin/coupons`);
    await adminPage.getByRole("heading", { name: "Coupons and discounts" }).waitFor();
    await adminPage.getByRole("button", { name: "Create coupon" }).click();
    await adminPage.setViewportSize({ width: 390, height: 844 });
    assert.equal(await adminPage.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, "coupon editor must not overflow at 390px");
    await adminPage.setViewportSize({ width: 1280, height: 900 });
    await adminPage.getByLabel("Code", { exact: true }).fill("E2E10");
    await adminPage.getByLabel("Percentage (up to 2 decimals)").fill("10");
    await adminPage.getByLabel("Global redemption limit").fill("1");
    await adminPage.getByLabel("Uses per customer").fill("1");
    await adminPage.getByRole("button", { name: "Save coupon" }).click();
    await adminPage.getByRole("status").filter({ hasText: "Coupon created." }).waitFor();
    const couponRow = adminPage.locator("tr").filter({ has: adminPage.getByText("E2E10", { exact: true }) });
    await couponRow.waitFor();
    assert.match(await couponRow.textContent(), /Active/);

    const couponCustomerPage = customerTwoSession.page;
    await couponCustomerPage.goto(`${WEB}/products/${tomatoes.data.product.id}`);
    await couponCustomerPage.getByRole("heading", { name: "E2E Tomatoes" }).waitFor();
    const couponProductDetail = couponCustomerPage.getByRole("article").filter({ has: couponCustomerPage.getByRole("heading", { name: "E2E Tomatoes", level: 1 }) });
    await couponProductDetail.getByRole("button", { name: "Add to cart" }).click();
    await couponCustomerPage.getByRole("link", { name: /View cart/ }).click();
    await couponCustomerPage.getByRole("heading", { name: "Your cart" }).waitFor();
    const couponCartRow = couponCustomerPage.locator(".cart-row").filter({ hasText: "E2E Tomatoes" });
    await couponCartRow.waitFor();
    assert.equal(await couponCustomerPage.locator(".cart-row").count(), 1, "the cart must contain only the selected primary product");
    assert.match(await couponCartRow.textContent(), /E2E Tomatoes/);
    await couponCustomerPage.getByRole("button", { name: "Continue to checkout" }).click();
    await couponCustomerPage.setViewportSize({ width: 390, height: 844 });
    assert.equal(await couponCustomerPage.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, "coupon checkout must not overflow at 390px");
    await couponCustomerPage.setViewportSize({ width: 1280, height: 900 });
    await couponCustomerPage.getByLabel("Enter a coupon code").fill(" e2e10 ");
    await couponCustomerPage.getByRole("button", { name: "Apply" }).click();
    await couponCustomerPage.getByRole("status").filter({ hasText: /E2E10 applied/ }).waitFor();
    await couponCustomerPage.getByText("−₹2.00").waitFor();
    await couponCustomerPage.getByLabel("Full name").fill("E2E Coupon Buyer");
    await couponCustomerPage.getByLabel("Phone number").fill("+91 90000 00001");
    await couponCustomerPage.getByLabel("Street and house number").fill("2 Coupon Lane");
    await couponCustomerPage.getByLabel("City").fill("Mysuru");
    await couponCustomerPage.getByLabel("Postal code").fill("570001");
    await couponCustomerPage.getByRole("button", { name: "Check delivery and pickup options" }).click();
    await couponCustomerPage.getByText(/Coverage is unknown for this existing farmer/).waitFor();
    await couponCustomerPage.getByRole("button", { name: "Place order" }).click();
    await couponCustomerPage.waitForURL(/\/success\?id=\d+/, { timeout: 20000 });
    const couponConfirmation = await couponCustomerPage.getByText(/^Order #\d+/).textContent();
    const couponOrderId = Number(couponConfirmation.match(/\d+/)[0]);
    const couponOrder = await sqlGet(readDb, "SELECT coupon_id,coupon_code_snapshot,subtotal_minor,discount_minor,payable_minor,total,coupon_snapshot_json FROM orders WHERE id=?", [couponOrderId]);
    assert.equal(couponOrder.coupon_code_snapshot, "E2E10");
    assert.equal(couponOrder.subtotal_minor, 2000);
    assert.equal(couponOrder.discount_minor, 200);
    assert.equal(couponOrder.payable_minor, 1800);
    assert.equal(couponOrder.total, 18);
    assert.equal(JSON.parse(couponOrder.coupon_snapshot_json).discountMinor, 200);
    const redemption = await sqlGet(readDb, "SELECT status FROM coupon_redemptions WHERE order_id=?", [couponOrderId]);
    assert.equal(redemption.status, "reserved");
    const blockedPreview = await apiRequest("/orders/coupons/validate", {
      token: customer.accessToken,
      method: "POST",
      body: { code: "E2E10", items: [{ productId: tomatoes.data.product.id, quantity: 1 }] }
    });
    assert.equal(blockedPreview.status, 422, "another customer's preview must respect a live global reservation");

    const cancellation = await apiRequest(`/orders/${couponOrderId}/cancel`, { token: customerTwo.accessToken, method: "POST" });
    assert.equal(cancellation.status, 200, JSON.stringify(cancellation.data));
    const released = await sqlGet(readDb, "SELECT status,release_reason FROM coupon_redemptions WHERE order_id=?", [couponOrderId]);
    assert.equal(released.status, "released");
    assert.equal(released.release_reason, "customer_cancelled");
    const availableAgain = await apiRequest("/orders/coupons/validate", {
      token: customer.accessToken,
      method: "POST",
      body: { code: "E2E10", items: [{ productId: tomatoes.data.product.id, quantity: 1 }] }
    });
    assert.equal(availableAgain.status, 200, JSON.stringify(availableAgain.data));
    await adminPage.getByRole("button", { name: "Search / refresh" }).click();
    assert.match(await couponRow.textContent(), /0 consumed · 0 reserved of 1/);

    log("14b/15 M21 admin coupon pagination and scheduled filtering");
    const m21CouponBody = (code, extra = {}) => ({
      code, discountType: "percentage", value: 1000, minimumSubtotalMinor: 0,
      maximumDiscountMinor: null, maxRedemptions: null, maxRedemptionsPerUser: 1,
      farmerUserId: null, startsAt: null, expiresAt: null, active: true,
      productIds: [], categoryIds: [], ...extra
    });
    const m21CouponIds = [];
    for (let index = 1; index <= 25; index += 1) {
      const code = `M21PAGE${String(index).padStart(2, "0")}`;
      const created = await apiRequest("/admin/coupons", { token: admin.accessToken, method: "POST", body: m21CouponBody(code) });
      assert.equal(created.status, 201, JSON.stringify(created.data));
      m21CouponIds.push(created.data.coupon.id);
    }
    const scheduledCoupon = await apiRequest("/admin/coupons", {
      token: admin.accessToken,
      method: "POST",
      body: m21CouponBody("M21FUTURE", { startsAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString() })
    });
    assert.equal(scheduledCoupon.status, 201, JSON.stringify(scheduledCoupon.data));
    m21CouponIds.push(scheduledCoupon.data.coupon.id);

    // E2E10 plus the 26 M21 fixtures span two pages at the 25-row admin page size.
    await adminPage.goto(`${WEB}/admin/coupons`);
    await adminPage.getByRole("heading", { name: "Coupons and discounts" }).waitFor();
    await adminPage.getByText(/Showing 1.25 of 27/).waitFor();
    await adminPage.getByRole("button", { name: "Next" }).click();
    await adminPage.getByText(/Showing 26.27 of 27/).waitFor();
    assert.equal(await adminPage.getByRole("button", { name: "Previous" }).isEnabled(), true);
    await adminPage.getByRole("button", { name: "Previous" }).click();
    await adminPage.getByText(/Showing 1.25 of 27/).waitFor();

    await adminPage.getByLabel("Status").selectOption("scheduled");
    await adminPage.getByText("M21FUTURE", { exact: true }).waitFor();
    assert.equal(await adminPage.getByText("M21PAGE25", { exact: true }).count(), 0, "active coupons must not appear in the scheduled filter");
    await adminPage.getByLabel("Status").selectOption("active");
    await adminPage.getByText("M21PAGE25", { exact: true }).waitFor();
    assert.equal(await adminPage.getByText("M21FUTURE", { exact: true }).count(), 0, "a scheduled coupon must not appear in the active filter");
    for (const id of m21CouponIds) {
      const archived = await apiRequest(`/admin/coupons/${id}/archive`, { token: admin.accessToken, method: "POST", body: {} });
      assert.equal(archived.status, 200, JSON.stringify(archived.data));
    }

    log("15/15 customer tracks an order, farmer completes fulfillment and customer receives in-app updates");
    await customerPage.goto(`${WEB}/orders/${orderId}`);
    await customerPage.getByRole("heading", { name: `Order #${orderId}` }).waitFor();
    await customerPage.getByRole("heading", { name: "Order timeline" }).waitFor();
    await customerPage.setViewportSize({ width: 390, height: 844 });
    assert.equal(await customerPage.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, "order tracking must fit mobile width");
    await customerPage.setViewportSize({ width: 1280, height: 900 });
    const isolatedTracking = await apiRequest(`/order-tracking/orders/${orderId}`, { token: customerTwo.accessToken });
    assert.equal(isolatedTracking.status, 404, "customers cannot access another customer's order tracking");

    const farmerOrdersPage = farmerSession.page;
    await farmerOrdersPage.goto(`${WEB}/farmer/orders`);
    await farmerOrdersPage.getByRole("heading", { name: "Farmer order management" }).waitFor();
    const farmerOrderCard = farmerOrdersPage.locator(".farmer-order-card").filter({ hasText: `Order #${orderId}` });
    await farmerOrderCard.waitFor();
    await farmerOrderCard.getByRole("button", { name: "Accept order" }).click();
    await farmerOrderCard.getByRole("button", { name: "Mark processing" }).waitFor();
    for (const [label, next] of [["Mark processing", "Mark packed"], ["Mark packed", "Mark dispatched"], ["Mark dispatched", "Mark in transit"], ["Mark in transit", "Mark out for delivery"], ["Mark out for delivery", "Mark delivered"]]) {
      await farmerOrderCard.getByRole("button", { name: label }).click();
      await farmerOrderCard.getByRole("button", { name: next }).waitFor();
    }
    await farmerOrderCard.getByRole("button", { name: "Mark delivered" }).click();
    await customerPage.reload();
    await customerPage.locator(".tracking-page .store-heading .status-pill").filter({ hasText: "Delivered" }).waitFor();
    await customerPage.goto(`${WEB}/notifications`);
    await customerPage.getByRole("heading", { name: "Notifications" }).waitFor();
    await customerPage.getByText(`Order #${orderId} is confirmed and ready for fulfillment.`).waitFor();
    const customerNotifications = await apiRequest("/notifications", { token: customer.accessToken });
    assert.equal(customerNotifications.status, 200);
    assert.ok(customerNotifications.data.notifications.some(item => item.order_id === orderId && item.event_type === "delivered"));

    // M22: the customer timeline is derived from the same order events that the farmer
    // transitions produced, and each fulfillment keeps its own timestamped history.
    await customerPage.goto(`${WEB}/orders/${orderId}`);
    await customerPage.getByRole("heading", { name: "Order timeline" }).waitFor();
    await customerPage.getByText(/You placed this order/).waitFor();
    await customerPage.locator(".fulfillment-progress").first().waitFor();
    const fulfillmentHistory = customerPage.locator(".fulfillment-history").first();
    await fulfillmentHistory.locator("summary").click();
    assert.ok((await fulfillmentHistory.locator(".order-timeline-compact li").count()) >= 2, "per-fulfillment history lists real events");
    await customerPage.setViewportSize({ width: 390, height: 844 });
    assert.equal(await customerPage.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, "M22 tracking must not overflow at 390px");
    await customerPage.setViewportSize({ width: 1280, height: 900 });

    log("15b/15 M22 admin order oversight and truthful push delivery state");
    assert.equal((await apiRequest("/admin/order-oversight/orders")).status, 401, "anonymous oversight access is rejected");
    assert.equal((await apiRequest("/admin/order-oversight/orders", { token: customer.accessToken })).status, 403, "customer oversight access is rejected");
    const oversightSearch = await apiRequest(`/admin/order-oversight/orders?q=${orderId}`, { token: admin.accessToken });
    assert.equal(oversightSearch.status, 200, JSON.stringify(oversightSearch.data));
    assert.equal(oversightSearch.data.orders.length, 1, "the order is searchable by its identifier");
    const oversightDetail = await apiRequest(`/admin/order-oversight/orders/${orderId}`, { token: admin.accessToken });
    assert.equal(oversightDetail.status, 200, JSON.stringify(oversightDetail.data));
    assert.equal(oversightDetail.data.pushConfigured, false, "the unconfigured push state is reported truthfully");
    assert.ok(oversightDetail.data.events.some(event => event.actorRole === "farmer"), "farmer lifecycle events are visible to an administrator");
    assert.equal(JSON.stringify(oversightDetail.data).includes("push.example"), false, "no push endpoint is disclosed");
    await adminPage.setViewportSize({ width: 1280, height: 900 });
    await adminPage.goto(`${WEB}/admin/orders`);
    await adminPage.getByRole("heading", { name: "Order oversight" }).waitFor();
    await adminPage.getByLabel("Order, customer name or email").fill(String(orderId));
    await adminPage.getByRole("button", { name: "Search orders" }).click();
    const oversightRow = adminPage.getByRole("rowheader", { name: `#${orderId}` });
    await oversightRow.waitFor();
    await oversightRow.locator("xpath=ancestor::tr").getByRole("button", { name: "Open" }).click();
    await adminPage.getByRole("heading", { name: `Order #${orderId}` }).waitFor();
    await adminPage.getByRole("heading", { name: "Lifecycle and tracking history" }).waitFor();
    await adminPage.getByText(/Push delivery is not configured on this server/).first().waitFor();
    await adminPage.getByText(/No failed push delivery is recorded/).waitFor();
    await adminPage.setViewportSize({ width: 390, height: 844 });
    assert.equal(await adminPage.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, "admin order oversight must fit a mobile viewport");
    await adminPage.setViewportSize({ width: 1280, height: 900 });

    log("16/16 Phase 5.20 customer order history, cancellation, notifications and responsive screenshots");
    const screenshotDir = process.env.E2E_SCREENSHOT_DIR || "C:/Users/Public/fs-audit/phase5.20/screenshots";
    fs.mkdirSync(screenshotDir, { recursive: true });
    const captureShot = async (page, name) => {
      await page.screenshot({ path: path.join(screenshotDir, `${name}.png`), fullPage: true });
    };
    const themeButton = (page, mode) => page.getByRole("button", { name: mode === "dark" ? "Use dark theme" : "Use light theme" });
    const setTheme = async (page, mode) => {
      const button = themeButton(page, mode);
      if (!(await button.isVisible())) await page.locator(".nav-toggle").click();
      await button.click();
      if (await page.locator(".navbar.is-open").count()) await page.keyboard.press("Escape");
      await assertTheme(page, mode, mode);
    };
    const orderViewports = [
      { name: "360", width: 360, height: 800 },
      { name: "390", width: 390, height: 844 },
      { name: "768", width: 768, height: 1024 },
      { name: "1440", width: 1440, height: 900 },
    ];
    const captureCustomerState = async (page, route, stateName) => {
      await page.goto(`${WEB}${route}`);
      await page.getByRole("heading", { level: 1 }).first().waitFor();
      if (route === "/orders") await page.locator(".order-history-card").first().waitFor();
      for (const theme of ["light", "dark"]) {
        await setTheme(page, theme);
        for (const viewport of orderViewports) {
          await page.setViewportSize({ width: viewport.width, height: viewport.height });
          await page.waitForTimeout(80);
          const overflow = await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
          assert.equal(overflow, true, `${stateName} must not overflow horizontally at ${viewport.width}px (${theme})`);
          const bounds = await page.evaluate(() => [...document.querySelectorAll(".order-history-page button, .order-history-page .button-link, .tracking-page button, .tracking-page .button-link, .notification-page button, .notification-page .button-link")].filter((element) => {
            const rect = element.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0;
          }).some((element) => element.getBoundingClientRect().height < 40));
          assert.equal(bounds, false, `${stateName} must keep tappable controls at least 40px tall at ${viewport.width}px (${theme})`);
          await captureShot(page, `${stateName}-${viewport.name}-${theme}`);
        }
      }
      await setTheme(page, "light");
      await page.setViewportSize({ width: 1440, height: 900 });
    };
    const e2eAddress = { name: "E2E Buyer", phone: "+91 90000 00000", street: "1 Test Lane", city: "Mysuru", pincode: "570001" };

    // 1. A real customer with no orders sees the empty state, not fabricated cards.
    const emptyCustomer = await signup("E2E Orders Empty", "e2e-orders-empty@example.test");
    assert.ok(emptyCustomer.accessToken);
    const emptyOrdersContext = await browser.newContext({ viewport: { width: 360, height: 800 } });
    try {
      const emptyOrdersPage = await emptyOrdersContext.newPage();
      emptyOrdersPage.setDefaultTimeout(20000);
      await login(emptyOrdersPage, "e2e-orders-empty@example.test", "/marketplace");
      await emptyOrdersPage.goto(`${WEB}/orders`);
      await emptyOrdersPage.getByRole("heading", { name: "My orders" }).waitFor();
      await emptyOrdersPage.getByText(/You have not placed an order yet/).waitFor();
      assert.equal(await emptyOrdersPage.locator(".order-history-card").count(), 0);
      assert.equal(await emptyOrdersPage.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, "empty order history must fit 360px");
      await setTheme(emptyOrdersPage, "dark");
      await captureShot(emptyOrdersPage, "orders-empty-360-dark");
      await setTheme(emptyOrdersPage, "light");
      await captureShot(emptyOrdersPage, "orders-empty-360-light");
    } finally {
      await emptyOrdersContext.close();
    }

    // 2. Unpaid order created through the API is cancelled from the customer UI.
    const uiOrderResponse = await apiRequest("/orders", {
      token: customer.accessToken, method: "POST",
      body: { items: [{ productId: tomatoes.data.product.id, quantity: 1 }], address: e2eAddress },
    });
    assert.equal(uiOrderResponse.status, 201, JSON.stringify(uiOrderResponse.data));
    const uiOrderId = uiOrderResponse.data.order.id;
    await customerPage.setViewportSize({ width: 1440, height: 900 });
    await customerPage.goto(`${WEB}/orders`);
    await customerPage.getByRole("heading", { name: "My orders" }).waitFor();
    await customerPage.locator(".order-summary-strip").waitFor();
    const uiOrderCard = customerPage.locator(".order-history-card").filter({ hasText: `Order #${uiOrderId}` });
    await uiOrderCard.waitFor();
    assert.match(await uiOrderCard.textContent(), /Payment pending/);
    await uiOrderCard.getByRole("button", { name: "Cancel order" }).click();
    const unpaidDialog = customerPage.getByRole("dialog");
    await unpaidDialog.getByRole("heading", { name: `Cancel order #${uiOrderId}?` }).waitFor();
    assert.match(await unpaidDialog.textContent(), /no money has been taken/);
    await customerPage.setViewportSize({ width: 390, height: 844 });
    const dialogBounds = await unpaidDialog.boundingBox();
    assert.ok(dialogBounds.x >= 0 && dialogBounds.x + dialogBounds.width <= 390, "cancel dialog must fit a 390px viewport");
    await captureShot(customerPage, "order-cancel-dialog-390-light");
    await customerPage.setViewportSize({ width: 1440, height: 900 });
    await unpaidDialog.getByRole("button", { name: "Cancel order" }).click();
    await customerPage.getByText(`Order #${uiOrderId} was cancelled`).waitFor();
    await uiOrderCard.filter({ hasText: "Cancelled" }).waitFor();
    assert.equal(await uiOrderCard.getByRole("button", { name: "Cancel order" }).count(), 0, "a cancelled order no longer offers cancellation");
    assert.equal((await sqlGet(readDb, "SELECT status FROM orders WHERE id=?", [uiOrderId])).status, "cancelled");

    // 3. Search, filters and URL state work against real order rows.
    await customerPage.locator("#order-history-search-input").fill("Tomatoes");
    await customerPage.waitForURL(/q=Tomatoes/, { timeout: 15000 });
    await customerPage.locator(".order-history-card").filter({ hasText: "Tomatoes" }).first().waitFor();
    await customerPage.locator("#order-history-status").selectOption("cancelled");
    await customerPage.waitForURL(/status=cancelled/, { timeout: 15000 });
    await customerPage.locator(".order-history-card").filter({ hasText: `Order #${uiOrderId}` }).waitFor();
    await customerPage.getByRole("button", { name: "Clear filters" }).click();
    await customerPage.waitForURL((url) => url.pathname === "/orders" && url.search === "", { timeout: 15000 });

    // 4. Paid order: farmer label, paid cancellation request, approval and refund-request visibility.
    const paidCancelResponse = await apiRequest("/orders", {
      token: customer.accessToken, method: "POST",
      body: { items: [{ productId: tomatoes.data.product.id, quantity: 1 }], address: e2eAddress },
    });
    assert.equal(paidCancelResponse.status, 201, JSON.stringify(paidCancelResponse.data));
    const paidCancelId = paidCancelResponse.data.order.id;
    assert.equal((await captureE2EOrder(readDb, paidCancelId, 2000)).outcome, "applied");
    await customerPage.goto(`${WEB}/orders/${paidCancelId}`);
    await customerPage.getByRole("heading", { name: `Order #${paidCancelId}` }).waitFor();
    await customerPage.getByText(/Fulfilled by E2E Farm/).waitFor();
    await customerPage.getByRole("button", { name: "Request cancellation" }).click();
    const paidCancelDialog = customerPage.getByRole("dialog");
    await paidCancelDialog.getByRole("button", { name: "Request cancellation" }).click();
    await customerPage.getByText("Cancellation request submitted.").waitFor();
    const paidTracking = await apiRequest(`/order-tracking/orders/${paidCancelId}`, { token: customer.accessToken });
    assert.equal(paidTracking.status, 200);
    const cancellationRequestId = paidTracking.data.cancellationRequests[0].id;
    const decision = await apiRequest(`/farmer/orders/cancellation-requests/${cancellationRequestId}/decision`, {
      token: farmer.accessToken, method: "POST", body: { decision: "approved", reason: "Approved in E2E" },
    });
    assert.equal(decision.status, 200, JSON.stringify(decision.data));
    await customerPage.reload();
    await customerPage.getByText(/Cancellation · Approved/).waitFor();
    await customerPage.getByText(/Refund · Requested/).waitFor();
    await customerPage.getByText(/A refund request is not a refund/).waitFor();
    assert.equal((await customerPage.textContent(".tracking-page")).includes("Verified refund evidence was recorded"), false, "a requested refund never claims completion");

    // 5. Notifications: unread/read state, mark all as read, order navigation and account isolation.
    await customerPage.goto(`${WEB}/notifications`);
    await customerPage.getByRole("heading", { name: "Notifications" }).waitFor();
    await customerPage.locator(".notification-list li").first().waitFor();
    const unreadBefore = await apiRequest("/notifications", { token: customer.accessToken });
    assert.ok(unreadBefore.data.unreadCount > 0, "order events create unread customer notifications");
    await captureCustomerState(customerPage, "/notifications", "notifications");
    await customerPage.getByRole("button", { name: "Unread", exact: true }).click();
    const unreadLink = customerPage.getByRole("link", { name: /Open order #/ }).first();
    await unreadLink.waitFor();
    const unreadHref = await unreadLink.getAttribute("href");
    assert.match(unreadHref, /^\/orders\/\d+$/);
    await customerPage.getByRole("button", { name: "Mark all as read" }).click();
    await customerPage.getByText("All notifications marked as read.").waitFor();
    await customerPage.getByText("All notifications are read.").waitFor();
    await customerPage.getByRole("button", { name: "All", exact: true }).click();
    await customerPage.locator(".notification-list .is-unread").waitFor({ state: "detached" });
    await customerPage.getByRole("link", { name: /Open order #/ }).first().click();
    await customerPage.waitForURL(new RegExp(`${unreadHref.replace(/\//g, "\\/")}$`), { timeout: 15000 });
    await customerPage.getByRole("heading", { name: /^Order #\d+$/ }).waitFor();

    // Another real customer never sees these orders in the browser.
    await customerTwoSession.page.goto(`${WEB}/orders`);
    await customerTwoSession.page.getByRole("heading", { name: "My orders" }).waitFor();
    await customerTwoSession.page.locator(".order-history-card").first().waitFor();
    assert.equal(await customerTwoSession.page.getByText(`Order #${paidCancelId}`).count(), 0, "another customer's history must not list this order");

    // 6. Responsive/theme screenshots for history and tracking, including all four widths.
    await captureCustomerState(customerPage, "/orders", "order-history");
    await captureCustomerState(customerPage, `/orders/${paidCancelId}`, "order-tracking");

    await runPhase6AccountJourneys({
      browser, WEB, readDb, mainDbPath: dbPath, productId: compareA.data.product.id, PASSWORD,
      spawnService, waitFor, sqlGet, sql, sqlite3, log, tempRoot, BACKEND, FRONTEND,
      decryptOutboxPayload, readOrderAddress, PHASE6_OUTBOX_KEY,
      captureShot, captureCustomerState, assertTheme, orderViewports,
      signup, login, apiRequest,
    });

    await runPhase7FulfilmentJourneys({
      browser, WEB, readDb, mainDbPath: dbPath, tomatoes, customer, farmer, admin,
      customerPage, farmerPage, adminPage, customerSession, farmerSession, adminSession,
      captureE2EOrder, captureShot, setTheme, captureCustomerState, assertTheme,
      orderViewports, log, apiRequest, screenshotDir: process.env.E2E_SCREENSHOT_DIR || artifacts,
    });


    console.log("\n[e2e] PASS — all 19 browser workflows completed");
  } catch (error) {
    for (const [name, session] of Object.entries({ customer: customerSession, farmer: farmerSession, admin: adminSession })) {
      try { await session.page.screenshot({ path: path.join(artifacts, `failure-${name}.png`), fullPage: true }); } catch {}
    }
    throw error;
  } finally {
    for (const session of [customerSession, customerTwoSession, farmerSession, adminSession]) await session.context.close().catch(() => {});
    if (readDb) await new Promise((resolve) => readDb.close(resolve)).catch(() => {});
  }
}

const cleanup = async () => {
  await browser?.close().catch(() => {});
  if (readDb) {
    try { await new Promise((resolve) => readDb.close(() => resolve())); } catch {}
    readDb = null;
  }
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill(); } catch {}
      if (process.platform === "win32" && child.pid) {
        spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
      }
      await waitForProcessExit(child, 5000);
    }
  }
  return removeDirectoryWithRetry(tempRoot, { attempts: 8, initialDelayMs: 100, maxDelayMs: 1000 });
};

let mainError = null;
try {
  await main();
} catch (error) {
  mainError = error;
}
const cleanupResult = await cleanup();
if (mainError) console.error("[e2e] screenshots (if any) were written to", artifacts);
process.exit(finalizeRun({ mainError, cleanupResult }));
