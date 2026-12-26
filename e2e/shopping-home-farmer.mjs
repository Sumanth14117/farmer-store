// Focused browser regression for the farmer-created catalogue offer, unmatched
// eligible listings, paginated offers and in-flight filter changes. It runs the
// real test-mode backend (isolated SQLite + upload directory), the production
// frontend build and a local Chrome/Edge browser.
//
//   cd e2e && npm run test:shopping-home
//
// Everything is disposable and removed at the end.
import { chromium } from "playwright-core";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { finalizeRun, removeDirectoryWithRetry, waitForProcessExit } from "./cleanup.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const BACKEND = path.join(ROOT, "backend");
const FRONTEND = path.join(ROOT, "frontend");
const backendRequire = createRequire(path.join(BACKEND, "package.json"));
const sqlite3 = backendRequire("sqlite3");

const API_PORT = Number(process.env.E2E_SHOPPING_API_PORT || 4320);
const WEB_PORT = Number(process.env.E2E_SHOPPING_WEB_PORT || 4321);
const API = `http://127.0.0.1:${API_PORT}`;
const WEB = `http://127.0.0.1:${WEB_PORT}`;
const PASSWORD = "e2e-shopping-password-123";
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-e2e-shopping-"));
const frontendDist = path.join(tempRoot, "frontend-dist");
const artifacts = path.join(tempRoot, "artifacts");
const children = [];
let browser;
let readDb;

function log(step, detail = "") {
  console.log(`[e2e-shopping] ${step}${detail ? ` — ${detail}` : ""}`);
}

function spawnService(name, command, args, options) {
  const child = spawn(command, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
  const output = [];
  child.stdout.on("data", (chunk) => output.push(chunk.toString()));
  child.stderr.on("data", (chunk) => output.push(chunk.toString()));
  child.on("exit", (code) => {
    if (code && !child.killed) console.error(`[e2e-shopping] ${name} exited with ${code}\n${output.join("")}`);
  });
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

async function apiRequest(pathname, { token, method = "GET", body } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(`${API}/api${pathname}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  let data = null;
  try { data = await response.json(); } catch { data = null; }
  return { status: response.status, data };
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

async function approveProduct(productId, adminToken) {
  const detail = await apiRequest(`/admin/products/${productId}`, { token: adminToken });
  assert.equal(detail.status, 200, JSON.stringify(detail.data));
  const contentVersion = detail.data?.product?.content_version;
  assert.match(String(contentVersion), /^[0-9a-f]{64}$/);
  const approved = await apiRequest(`/admin/products/${productId}/approve`, {
    token: adminToken,
    method: "POST",
    body: { content_version: contentVersion },
  });
  assert.equal(approved.status, 200, JSON.stringify(approved.data));
}

async function main() {
  fs.mkdirSync(artifacts, { recursive: true });
  const dbPath = path.join(tempRoot, "shopping-home.sqlite");
  const uploadDir = path.join(tempRoot, "uploads");

  log("building the production frontend bundle");
  const build = spawnSync(process.execPath, [
    path.join(FRONTEND, "node_modules", "vite", "bin", "vite.js"),
    "build",
    "--outDir",
    frontendDist,
    "--emptyOutDir",
  ], {
    cwd: FRONTEND,
    env: { ...process.env, VITE_API_BASE_URL: `${API}/api`, VITE_E2E_ALLOW_ABSOLUTE_API_BASE: "true" },
    encoding: "utf8",
  });
  if (build.status !== 0) throw new Error(`frontend build failed:\n${build.stdout}\n${build.stderr}`);

  log("starting the isolated backend", `port ${API_PORT}`);
  spawnService("backend", process.execPath, ["index.js"], {
    cwd: BACKEND,
    env: {
      ...process.env,
      NODE_ENV: "test",
      DEPLOYMENT_ENV: "test",
      M3_TEST_SECURITY_BYPASS: "true",
      PORT: String(API_PORT),
      DB_FILE: dbPath,
      UPLOAD_DIR: uploadDir,
      ENV_FILE: path.join(tempRoot, "absent.env"),
      JWT_SECRET: "e2e-shopping-test-secret-never-use-in-production-123456",
      CORS_ALLOWED_ORIGINS: WEB,
      FRONTEND_BASE_URL: WEB,
      COOKIE_SECURE: "false",
      SESSION_COOKIE_SAME_SITE: "lax",
      ORDER_ADDRESS_ENCRYPTION_ACTIVE_KEY_VERSION: "1",
      ORDER_ADDRESS_ENCRYPTION_KEY_V1: "aa".repeat(32),
      DELIVERY_LOCATION_ENCRYPTION_KEY: "bb".repeat(32),
      AUTH_RATE_LIMIT_MAX: "100",
      EMAIL_PROVIDER: "test",
      UPLOAD_MIN_FREE_BYTES: "0",
      HEALTH_TIMEOUT_MS: "2000",
      GOOGLE_CLIENT_ID: "",
      GOOGLE_CLIENT_SECRET: "",
      GOOGLE_CALLBACK_URL: "",
    },
  });
  await waitFor(`${API}/health`);

  log("seeding catalogue anchors, farmers and 30 extra eligible offers in the isolated database");
  const customer = await signup("Shopping Home Customer", "shopping-home-customer@example.test");
  const farmer = await signup("Shopping Home Farmer", "shopping-home-farmer@example.test");
  const admin = await signup("Shopping Home Admin", "shopping-home-admin@example.test");
  const categories = await apiRequest("/products/categories");
  assert.equal(categories.status, 200, JSON.stringify(categories.data));
  const vegetables = categories.data.categories.find((category) => category.slug === "vegetables" || category.normalized_name === "vegetables");
  assert.ok(vegetables, "the seeded catalogue exposes the Vegetables category");

  let anchorId;
  let legacyTomatoId;
  const db = new sqlite3.Database(dbPath);
  db.configure("busyTimeout", 5000);
  try {
    await sql(db, "UPDATE users SET role='farmer' WHERE id=?", [farmer.user.id]);
    await sql(db, "UPDATE users SET role='admin', is_admin=1 WHERE id=?", [admin.user.id]);
    await sql(db, `INSERT INTO farmer_applications(user_id,public_id,status,farm_name,full_name,state,district,city_village,pincode,directory_consent)
      VALUES(?,?,'approved','Browser Farm','Shopping Home Farmer','Karnataka','Mysuru','Mysuru','570001',1)`,
    [farmer.user.id, "44444444-4444-4444-8444-444444444444"]);
    const anchor = await sql(db, `INSERT INTO products(name,normalized_name,description,price,price_minor,unit,normalized_unit,
      quantity,reserved_quantity,available,approval_status,category_id,owner_user_id,is_demo,updated_at,catalogue_seed_key)
      VALUES('Tomato','tomato','Catalogue anchor for the browser shopping home test',1,100,'kg','kg',0,0,0,'pending',?,NULL,0,CURRENT_TIMESTAMP,'m14:tomato')`,
    [vegetables.id]);
    anchorId = anchor.lastID;
    const legacy = await sql(db, `INSERT INTO products(owner_user_id,name,normalized_name,description,price,price_minor,unit,normalized_unit,
      quantity,reserved_quantity,available,approval_status,category_id,is_demo,updated_at,catalogue_product_id)
      VALUES(?, 'Tomato', 'tomato', 'Same-farmer unlinked legacy Tomato', 36.5, 3650, 'kg', 'kg', 3, 0, 1, 'approved', ?, 0, CURRENT_TIMESTAMP, NULL)`,
    [farmer.user.id, vegetables.id]);
    legacyTomatoId = legacy.lastID;
    for (let index = 0; index < 30; index += 1) {
      const label = String(index + 1).padStart(2, "0");
      const bulkFarmer = await sql(db, `INSERT INTO users(name,email,password,role,status,is_demo)
        VALUES(?,?,?,?,?,0)`, [`Bulk Farmer ${label}`, `bulk-farmer-${label}@example.test`, "unused", "farmer", "active"]);
      await sql(db, `INSERT INTO farmer_applications(user_id,public_id,status,farm_name,full_name,state,district,city_village,pincode,directory_consent)
        VALUES(?,?,'approved',?,?,?,?,?,?,1)`, [
        bulkFarmer.lastID,
        `55555555-5555-4555-8555-${String(index + 1).padStart(12, "0")}`,
        `Bulk Farm ${label}`,
        `Bulk Farmer ${label}`,
        "Karnataka",
        "Mysuru",
        "Mysuru",
        "570001",
      ]);
      const price = 50 + index;
      await sql(db, `INSERT INTO products(owner_user_id,name,normalized_name,description,price,price_minor,unit,normalized_unit,
        quantity,reserved_quantity,available,approval_status,category_id,is_demo,updated_at,catalogue_product_id)
        VALUES(?,?,?,'Bulk eligible tomato offer',?,?,'kg','kg',4,0,1,'approved',?,0,CURRENT_TIMESTAMP,?)`, [
        bulkFarmer.lastID,
        `Bulk Tomato ${label}`,
        `bulk tomato ${label}`,
        price,
        price * 100,
        vegetables.id,
        anchorId,
      ]);
    }
  } finally {
    await new Promise((resolve) => db.close(resolve));
  }
  readDb = new sqlite3.Database(dbPath);
  readDb.configure("busyTimeout", 5000);

  const linked = await apiRequest("/products/farmer", {
    token: farmer.accessToken,
    method: "POST",
    body: {
      name: "Tomato",
      description: "Farmer-created browser offer.",
      price: 47.5,
      unit: "kg",
      quantity: 6,
      available: true,
      location: "Browser Farm",
      category_id: vegetables.id,
    },
  });
  assert.equal(linked.status, 201, JSON.stringify(linked.data));
  assert.equal(linked.data.product.catalogue_product_id, anchorId, "the normal farmer API associated the catalogue anchor");
  await approveProduct(linked.data.product.id, admin.accessToken);

  const unmatched = await apiRequest("/products/farmer", {
    token: farmer.accessToken,
    method: "POST",
    body: {
      name: "Farm Fresh Cucumbers",
      description: "Farmer-created non-exact browser listing.",
      price: 36.75,
      unit: "kg",
      quantity: 7,
      available: true,
      location: "Browser Farm",
      category_id: vegetables.id,
    },
  });
  assert.equal(unmatched.status, 201, JSON.stringify(unmatched.data));
  assert.equal(unmatched.data.product.catalogue_product_id, null, "non-exact listing stays unmatched");
  await approveProduct(unmatched.data.product.id, admin.accessToken);

  log("starting the production frontend server", `port ${WEB_PORT}`);
  spawnService("frontend", process.execPath, ["server.js"], {
    cwd: FRONTEND,
    env: { ...process.env, PORT: String(WEB_PORT), CSP_CONNECT_SRC: API, CSP_IMG_SRC: API, FRONTEND_DIST_DIR: frontendDist },
  });
  await waitFor(`${WEB}/healthz`);

  log("launching the system browser");
  try {
    browser = await chromium.launch({ channel: "chrome", headless: true });
  } catch (error) {
    log("Chrome channel unavailable, falling back to Edge", error.message.split("\n")[0]);
    browser = await chromium.launch({ channel: "msedge", headless: true });
  }

  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  page.setDefaultTimeout(20000);
  page.on("pageerror", (error) => console.error(`[e2e-shopping] page error: ${error.message}`));
  try {
    await login(page, "shopping-home-customer@example.test", "/marketplace");
    const search = page.locator("#market-search");
    await search.waitFor();

    log("customer adds the linked catalogue offer and the unmatched farmer listing to the cart");
    await search.fill("Tomato");
    const card = page.locator('.shopping-card[data-slug="tomato"]');
    await card.waitFor();
    const linkedOffer = card.locator(`.shopping-offer[data-product-id="${linked.data.product.id}"]`);
    await linkedOffer.waitFor();
    await linkedOffer.getByText("₹47.50").waitFor();
    await linkedOffer.getByText("Browser Farm").waitFor();
    await linkedOffer.locator(".add-to-cart-button").click();
    await page.locator("#main-navigation .cart-count").getByText("1", { exact: true }).waitFor();
    const legacyOffer = card.locator(`.shopping-offer[data-product-id="${legacyTomatoId}"]`);
    await legacyOffer.waitFor();
    await legacyOffer.getByText("₹36.50").waitFor();
    await legacyOffer.getByText("Only 3 kg left").waitFor();
    await legacyOffer.getByText("Browser Farm").waitFor();
    await legacyOffer.locator(".add-to-cart-button").click();
    await page.locator("#main-navigation .cart-count").getByText("2", { exact: true }).waitFor();

    await search.fill("Farm Fresh Cucumbers");
    const unmatchedRow = page.locator(`.unmatched-offer[data-product-id="${unmatched.data.product.id}"]`);
    await unmatchedRow.waitFor();
    assert.equal(await unmatchedRow.locator("h3").textContent(), "Farm Fresh Cucumbers");
    await unmatchedRow.getByText("₹36.75").waitFor();
    await unmatchedRow.getByText("7 kg in stock").waitFor();
    await unmatchedRow.getByText("Browser Farm").waitFor();
    assert.equal(await page.locator(".shopping-card .shopping-offer").count(), 0, "unmatched listing is not placed in a catalogue card");
    await unmatchedRow.locator(".add-to-cart-button").click();
    await page.locator("#main-navigation .cart-count").getByText("3", { exact: true }).waitFor();
    log("PASS — linked, same-farmer unlinked and unmatched eligible listings all appear once and can be added to cart");

    log("customer opens View all offers and paginates all 32 offers for Tomato");
    await search.fill("Tomato");
    await card.waitFor();
    const viewAll = card.locator(".view-all-offers-link");
    await Promise.all([
      page.waitForURL((url) => url.pathname === "/catalogue/tomato/offers", { timeout: 20000 }),
      viewAll.click(),
    ]);
    await page.getByRole("heading", { name: "Tomato farmer offers" }).waitFor();
    await page.locator(".catalogue-offer").first().waitFor();
    assert.equal(await page.locator(".catalogue-offer").count(), 12, "first offer page shows 12 offers");
    await page.getByRole("button", { name: /Load more offers/ }).click();
    await page.waitForFunction(() => document.querySelectorAll(".catalogue-offer").length === 24);
    await page.getByRole("button", { name: /Load more offers/ }).click();
    await page.waitForFunction(() => document.querySelectorAll(".catalogue-offer").length === 32);
    await page.getByText("32 of 32 offers shown").waitFor();
    assert.equal(await page.getByRole("button", { name: /Load more offers/ }).count(), 0, "pagination ends after all offers");
    const offerLinks = await page.locator('.catalogue-offer a[href^="/products/"]').evaluateAll((links) => links.map((link) => link.getAttribute("href")));
    assert.equal(new Set(offerLinks).size, 32, "all 32 offers are unique across pages");
    await page.locator(`.catalogue-offer a[href="/products/${linked.data.product.id}"]`).waitFor();
    await page.locator(`.catalogue-offer a[href="/products/${legacyTomatoId}"]`).waitFor();
    log("PASS — every eligible Tomato offer is reachable through Load more without duplicates");

    log("customer increases cart quantity after the fresh server price changes");
    await sql(readDb, "UPDATE products SET price=?, price_minor=? WHERE id=?", [52.25, 5225, linked.data.product.id]);
    await page.goto(`${WEB}/cart`);
    await page.getByRole("heading", { name: "Your cart" }).waitFor();
    const linkedCartRow = page.locator(`.cart-row[data-product-id="${linked.data.product.id}"]`);
    const legacyCartRow = page.locator(`.cart-row[data-product-id="${legacyTomatoId}"]`);
    await linkedCartRow.locator(".cart-unit-price").getByText("₹47.50 / kg").waitFor();
    await legacyCartRow.locator(".cart-unit-price").getByText("₹36.50 / kg").waitFor();
    await linkedCartRow.getByRole("button", { name: "Increase quantity for Tomato" }).click();
    await linkedCartRow.locator(".cart-unit-price").getByText("₹52.25 / kg").waitFor();
    await linkedCartRow.locator(".cart-row-controls strong").getByText("₹104.50").waitFor();
    await linkedCartRow.locator(".quantity-value").getByText("2", { exact: true }).waitFor();
    await legacyCartRow.locator(".quantity-value").getByText("1", { exact: true }).waitFor();
    await page.locator(".cart-summary").getByText("₹177.75").first().waitFor();
    log("PASS — cart quantity increase refreshed the price and totals while same-farmer offers stayed separate");

    log("customer changes category and search while a Load more products request is pending");
    await page.goto(`${WEB}/marketplace`);
    await page.waitForFunction(() => document.querySelectorAll(".shopping-card").length === 24);
    let releaseStale;
    let markStaleStarted;
    const staleStarted = new Promise((resolve) => { markStaleStarted = resolve; });
    let staleRequestSeen = false;
    await page.route("**/api/catalogue/shopping-home?*", async (route) => {
      const url = new URL(route.request().url());
      if (!staleRequestSeen
        && url.searchParams.get("offset") === "24"
        && !url.searchParams.get("q")
        && !url.searchParams.get("category")) {
        staleRequestSeen = true;
        markStaleStarted();
        await new Promise((resolve) => { releaseStale = resolve; });
        await route.continue().catch(() => {});
        return;
      }
      await route.continue();
    });
    await page.getByRole("button", { name: /Load more products/ }).click();
    await staleStarted;
    await page.locator(".category-chip").filter({ hasText: /^Vegetables/ }).click();
    await page.locator(".shopping-results-heading").getByText("24 of 26 products shown").waitFor();
    await page.locator("#market-search").fill("Tomato");
    await page.waitForFunction(() => document.querySelectorAll(".shopping-card").length === 1);
    await page.locator(".shopping-results-heading").getByText("1 of 1 product shown").waitFor();
    releaseStale?.();
    await page.waitForTimeout(350);
    assert.equal(await page.locator(".shopping-card").count(), 1, "the stale Load more response does not append after filter changes");
    await page.locator("#market-search").fill("");
    await page.waitForFunction(() => document.querySelectorAll(".shopping-card").length === 24);
    await page.locator(".shopping-results-heading").getByText("24 of 26 products shown").waitFor();
    const remainingButton = page.getByRole("button", { name: /Load more products \(2 remaining\)/ });
    await remainingButton.waitFor();
    assert.equal(await remainingButton.isDisabled(), false, "Load more is still usable after the race");
    await remainingButton.click();
    await page.waitForFunction(() => document.querySelectorAll(".shopping-card").length === 26);
    const racedSlugs = await page.locator(".shopping-card").evaluateAll((cards) => cards.map((card) => card.dataset.slug));
    assert.equal(new Set(racedSlugs).size, 26, "the new filter paginates without duplicates");
    log("PASS — stale Load more results are discarded and pagination stays usable");
  } finally {
    await context.close().catch(() => {});
  }
  assert.ok(customer.accessToken, "customer session was created");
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
if (mainError) console.error("[e2e-shopping] screenshots (if any) were written to", artifacts);
process.exit(finalizeRun({ mainError, cleanupResult }));
