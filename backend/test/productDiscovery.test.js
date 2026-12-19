const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-p518-discovery-"));
process.env.NODE_ENV = "test";
process.env.M3_TEST_SECURITY_BYPASS = "true";
process.env.ORDER_ADDRESS_ENCRYPTION_ACTIVE_KEY_VERSION = "1";
process.env.ORDER_ADDRESS_ENCRYPTION_KEY_V1 = "dd".repeat(32);
process.env.JWT_SECRET = "p518-discovery-test-secret-never-use-in-production-123";
process.env.DB_FILE = path.join(root, "discovery.sqlite");
process.env.UPLOAD_DIR = path.join(root, "uploads");
process.env.ENV_FILE = path.join(root, "absent.env");

const db = require("../db");
const { createApp } = require("../index");
const { run, get, all } = require("../sqlite");
const { normalizeProductSearchText } = require("../productSearch");
const { createRateLimiter } = require("../middleware");

let server;
let base;

async function request(pathname, { token, method = "GET", body, headers = {} } = {}) {
  const requestHeaders = { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers };
  if (token) requestHeaders.Authorization = `Bearer ${token}`;
  const response = await fetch(`${base}${pathname}`, { method, headers: requestHeaders, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = response.status === 204 ? null : await response.json();
  return { response, data };
}

async function signup(name, email) {
  const result = await request("/auth/signup", { method: "POST", body: { name, email, password: "p518-test-password-123" } });
  assert.equal(result.response.status, 201, JSON.stringify(result.data));
  return result.data;
}

async function insertCategory(name, { parentId = null, active = 1 } = {}) {
  const normalized = normalizeProductSearchText(name);
  const slug = normalized.replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const result = await run(db, `INSERT INTO product_categories(name,normalized_name,slug,parent_id,active,display_order,attribute_schema_json,updated_at)
    VALUES(?,?,?,?,?,0,'[]',CURRENT_TIMESTAMP)`, [name, normalized, slug, parentId, active]);
  return result.lastID;
}

async function insertProduct({ name, description = "", categoryId, ownerId = null, price = 10, unit = "kg", quantity = 5, available = 1, status = "approved", archived = false, attributes = {} }) {
  const priceMinor = Math.round(price * 100);
  const result = await run(db, `INSERT INTO products(owner_user_id,name,normalized_name,description,price,price_minor,location,category_id,attributes_json,unit,normalized_unit,quantity,available,approval_status,archived_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,CURRENT_TIMESTAMP)`,
  [ownerId, name, normalizeProductSearchText(name), description, price, priceMinor, "P18 Farm", categoryId, JSON.stringify(attributes), unit, normalizeProductSearchText(unit), quantity, available, status, archived ? "2026-01-01 00:00:00" : null]);
  return result.lastID;
}

function ids(result) {
  return result.data.products.map((product) => product.id);
}

test("Phase 5.18B product discovery contract, normalization, filtering, related products, farmer filters and rate limiting", async (t) => {
  await db.ready;
  const app = createApp({ database: db, secret: process.env.JWT_SECRET, allowedOrigins: ["http://localhost:5173"] });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}/api`;

  let secondServer;
  let secondBase;
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    if (secondServer) await new Promise((resolve) => secondServer.close(resolve));
    await db.closeAsync().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  });

  // Fixtures: approved farmer A, approved farmer B, pending farmer C, customer.
  const farmerA = await signup("P18 Farmer A", "p518-farmer-a@example.test");
  const farmerB = await signup("P18 Farmer B", "p518-farmer-b@example.test");
  const farmerC = await signup("P18 Farmer C", "p518-farmer-c@example.test");
  const customer = await signup("P18 Customer", "p518-customer@example.test");
  await run(db, "UPDATE users SET role='farmer' WHERE id IN (?,?,?)", [farmerA.user.id, farmerB.user.id, farmerC.user.id]);
  await run(db, "INSERT INTO farmer_applications(user_id,status,farm_name,full_name) VALUES(?,'approved','Green Valley Farm',?)", [farmerA.user.id, "P18 Farmer A"]);
  await run(db, "INSERT INTO farmer_applications(user_id,status,farm_name,full_name) VALUES(?,'approved','Hill Top Farm',?)", [farmerB.user.id, "P18 Farmer B"]);
  await run(db, "INSERT INTO farmer_applications(user_id,status,farm_name,full_name) VALUES(?,'pending','Pending Farm',?)", [farmerC.user.id, "P18 Farmer C"]);

  const parentId = await insertCategory("P18 Vegetables");
  const childId = await insertCategory("P18 Tomatoes", { parentId });
  const inactiveId = await insertCategory("P18 Hidden Greens", { parentId, active: 0 });
  const fruitId = await insertCategory("P18 Fruits");
  const aloneId = await insertCategory("P18 Alone");
  const twinId = await insertCategory("P18 Twins");

  const pTomatoA = await insertProduct({ name: "Vine Tomatoes", description: "Fresh red tomatoes", categoryId: childId, ownerId: farmerA.user.id, price: 40, quantity: 5 });
  const pTomatoB = await insertProduct({ name: "Cherry Tomatoes", description: "Sweet cherry tomatoes", categoryId: childId, ownerId: farmerB.user.id, price: 60, quantity: 3 });
  const pTomatoA2 = await insertProduct({ name: "Plum Tomatoes", description: "Firm plum tomatoes", categoryId: parentId, ownerId: farmerA.user.id, price: 40, quantity: 2 });
  const pMango = await insertProduct({ name: "Alphonso Mango", description: "Ripe mangoes", categoryId: fruitId, ownerId: farmerB.user.id, price: 100, quantity: 4 });
  const pFullwidth = await insertProduct({ name: "\uFF21\uFF50\uFF50\uFF4C\uFF45\uFF53", description: "Crisp apples", categoryId: fruitId, ownerId: farmerA.user.id, price: 25, quantity: 6 });
  const pSpecial = await insertProduct({ name: "100% Pure / Organic", description: "Cold pressed", categoryId: fruitId, ownerId: farmerA.user.id, price: 55, quantity: 2 });
  const pHiddenParent = await insertProduct({ name: "Hidden Greens", description: "Inactive category product", categoryId: inactiveId, ownerId: farmerA.user.id, price: 10, quantity: 5 });
  const pPending = await insertProduct({ name: "Pending Tomato", description: "Awaiting review", categoryId: childId, ownerId: farmerA.user.id, price: 10, quantity: 5, status: "pending" });
  const pZeroStock = await insertProduct({ name: "Zero Stock Spinach", description: "Unavailable stock", categoryId: childId, ownerId: farmerA.user.id, price: 15, quantity: 0, available: 0 });
  const pArchived = await insertProduct({ name: "Archived Tomato", description: "Archived listing", categoryId: childId, ownerId: farmerA.user.id, price: 12, quantity: 5, archived: true });
  const pUnapprovedOwner = await insertProduct({ name: "Unapproved Farmer Tomato", description: "Pending owner application", categoryId: childId, ownerId: farmerC.user.id, price: 12, quantity: 5 });
  const pOwnerless = await insertProduct({ name: "Ownerless Mango", description: "Community listing", categoryId: fruitId, ownerId: null, price: 100, quantity: 3 });
  const pAlone = await insertProduct({ name: "Lone Pumpkin", description: "Only product in its category", categoryId: aloneId, ownerId: farmerA.user.id, price: 70, quantity: 4 });
  const pSame1 = await insertProduct({ name: "Twin Apples", description: "First twin", categoryId: twinId, ownerId: farmerA.user.id, price: 30, quantity: 4 });
  const pSame2 = await insertProduct({ name: "Twin Apples", description: "Second twin", categoryId: twinId, ownerId: farmerB.user.id, price: 35, quantity: 4 });

  const publicIds = [pTomatoA, pTomatoB, pTomatoA2, pMango, pFullwidth, pSpecial, pOwnerless, pAlone, pSame1, pSame2];
  const hiddenIds = [pHiddenParent, pPending, pZeroStock, pArchived, pUnapprovedOwner];

  await t.test("listing returns a canonical envelope with accurate pagination metadata", async () => {
    const bare = await request("/products");
    assert.equal(bare.response.status, 200);
    assert.ok(Array.isArray(bare.data.products));
    assert.equal(bare.data.total, publicIds.length);
    assert.equal(bare.data.limit, 24);
    assert.equal(bare.data.offset, 0);
    assert.equal(bare.data.hasMore, false);
    assert.equal(bare.data.totalPages, 1);
    assert.equal(bare.data.sort, "newest");
    assert.deepEqual(bare.data.filters, {});
    assert.equal(Boolean(bare.data.products.some((product) => hiddenIds.includes(product.id))), false);

    const page = await request("/products?limit=3&offset=3&sort=price_asc&category=" + parentId);
    assert.equal(page.response.status, 200);
    assert.equal(page.data.filters.category, parentId);
    assert.equal(page.data.sort, "price_asc");
    assert.equal(page.data.total, 3);
    assert.equal(page.data.totalPages, 1);
    assert.equal(page.data.hasMore, false);
    assert.equal(page.data.offset, 3);
  });

  await t.test("search normalization is case-insensitive, whitespace-normalized, partial and literal", async () => {
    assert.deepEqual(new Set(ids(await request("/products?q=vInE%20%20%20tOmAtOeS"))), new Set([pTomatoA]));
    assert.ok(ids(await request("/products?q=tomato")).includes(pTomatoA));
    assert.ok(ids(await request("/products?q=tomato")).includes(pTomatoB));
    assert.equal(ids(await request("/products?q=tomato")).includes(pPending), false, "pending products stay hidden");
    assert.equal(ids(await request("/products?q=%20%20%20")).length, publicIds.length, "blank query is ignored");
    assert.ok(ids(await request("/products?q=apple")).includes(pFullwidth), "full-width name matches through normalized_name");
    const categoryMatch = await request("/products?q=fruits");
    assert.deepEqual(new Set(ids(categoryMatch)), new Set([pMango, pFullwidth, pSpecial, pOwnerless]));
    assert.deepEqual(new Set(ids(await request("/products?q=cold"))), new Set([pSpecial]), "description search remains available");
    assert.deepEqual(new Set(ids(await request("/products?q=%25"))), new Set([pSpecial]), "percent is a literal character, not a wildcard");
  });

  await t.test("invalid and dangerous query input returns 400 or empty results without SQL execution", async () => {
    const invalid = [
      "/products?q=" + "a".repeat(101),
      "/products?q=bad%0Avalue",
      "/products?q=bad%E2%80%AEvalue",
      "/products?q=" + encodeURIComponent("\u0007"),
      "/products?limit=0",
      "/products?limit=101",
      "/products?limit=2.5",
      "/products?limit=abc",
      "/products?offset=-1",
      "/products?offset=100001",
      "/products?offset=1.5",
      "/products?category=abc",
      "/products?category=0",
      "/products?minPrice=abc",
      "/products?minPrice=-1",
      "/products?minPrice=10000001",
      "/products?maxPrice=",
      "/products?minPrice=50&maxPrice=10",
      "/products?availability=unavailable",
      "/products?availability=all",
      "/products?sort=" + encodeURIComponent("p.id; DROP TABLE products"),
      "/products?sort=created_at",
      "/products?farmer=",
      "/products?farmer=" + "f".repeat(81),
      "/products?farmer=bad%0Avalue",
      "/products?attr_organic=true",
      "/products?category=abc&attr_organic=true",
      "/products?srot=price_asc",
      "/products?category=" + parentId + "&unknown=1"
    ];
    for (const pathname of invalid) {
      const result = await request(pathname);
      assert.equal(result.response.status, 400, `${pathname} must be rejected`);
      assert.ok(typeof result.data.error === "string" && result.data.error.length > 0);
    }
    for (const query of ["' OR 1=1 --", "%' OR '1'='1", "'; DROP TABLE products; --", "\\u0000"]) {
      const result = await request(`/products?q=${encodeURIComponent(query)}`);
      assert.equal(result.response.status, 200);
      assert.equal(result.data.total, 0);
    }
    const injectionFarmer = await request(`/products?farmer=${encodeURIComponent("' OR 1=1 --")}`);
    assert.equal(injectionFarmer.response.status, 200);
    assert.equal(injectionFarmer.data.total, 0);
    assert.ok((await get(db, "SELECT COUNT(*) AS n FROM products")).n > 0, "products table is intact");
  });

  await t.test("category, price boundaries, farmer and combined filters keep public eligibility", async () => {
    const parent = await request(`/products?category=${parentId}&limit=100`);
    assert.deepEqual(new Set(ids(parent)), new Set([pTomatoA, pTomatoB, pTomatoA2]));
    assert.equal(ids(parent).includes(pHiddenParent), false, "inactive category descendants are excluded");
    assert.equal(ids(parent).includes(pPending), false);
    assert.equal(ids(parent).includes(pZeroStock), false);
    assert.equal(ids(parent).includes(pArchived), false);
    assert.equal(ids(parent).includes(pUnapprovedOwner), false);

    const minBoundary = await request("/products?minPrice=40&maxPrice=60&limit=100");
    assert.deepEqual(new Set(ids(minBoundary)), new Set([pTomatoA, pTomatoB, pTomatoA2, pSpecial]));
    const aboveMin = await request("/products?minPrice=40.01&limit=100");
    assert.deepEqual(new Set(ids(aboveMin)), new Set([pTomatoB, pSpecial, pAlone, pMango, pOwnerless]));
    const maxBoundary = await request("/products?maxPrice=25&limit=100");
    assert.deepEqual(new Set(ids(maxBoundary)), new Set([pFullwidth]));

    const farmerFilter = await request(`/products?farmer=${encodeURIComponent("  GREEN   valley ")}&limit=100`);
    assert.deepEqual(new Set(ids(farmerFilter)), new Set([pTomatoA, pTomatoA2, pFullwidth, pSpecial, pAlone, pSame1]));
    assert.equal(ids(farmerFilter).includes(pOwnerless), false);

    const combined = await request(`/products?q=tomato&category=${parentId}&minPrice=40&maxPrice=60&farmer=${encodeURIComponent("green valley")}&sort=price_asc&limit=2`);
    assert.equal(combined.response.status, 200);
    assert.deepEqual(ids(combined), [pTomatoA2, pTomatoA], "combined filters and deterministic price/id tie-breaker");
    assert.equal(combined.data.total, 2);
    assert.equal(combined.data.filters.q, "tomato");
    assert.equal(combined.data.filters.category, parentId);
    assert.equal(combined.data.filters.minPrice, 40);
    assert.equal(combined.data.filters.maxPrice, 60);
    assert.equal(combined.data.filters.farmer, "green valley");
  });

  await t.test("sorting allowlist, deterministic tie-breakers and pagination boundaries are correct", async () => {
    const price = await request("/products?sort=price_asc&limit=100");
    const priceIds = ids(price);
    assert.deepEqual(priceIds, [pFullwidth, pSame1, pSame2, pTomatoA2, pTomatoA, pSpecial, pTomatoB, pAlone, pOwnerless, pMango]);
    assert.ok(priceIds.indexOf(pTomatoA2) < priceIds.indexOf(pTomatoA), "equal prices tie-break by id descending");
    const priceDesc = await request("/products?sort=price_desc&limit=100");
    assert.deepEqual(ids(priceDesc), [pOwnerless, pMango, pAlone, pTomatoB, pSpecial, pTomatoA2, pTomatoA, pSame2, pSame1, pFullwidth]);

    const nameTwin = await request("/products?sort=name&q=twin%20apples&limit=100");
    assert.deepEqual(ids(nameTwin), [pSame2, pSame1], "equal names tie-break by id descending");

    const newest = await request("/products?sort=newest&limit=100");
    const newestIds = ids(newest);
    assert.equal(newestIds[0], Math.max(...publicIds));
    assert.ok(newestIds.every((id, index) => index === 0 || newestIds[index - 1] > id));

    for (const sort of ["newest", "price_asc", "price_desc", "name"]) {
      const seen = [];
      let total = null;
      let totalPages = null;
      for (let offset = 0; offset < 100; offset += 3) {
        const page = await request(`/products?sort=${sort}&limit=3&offset=${offset}`);
        assert.equal(page.response.status, 200);
        if (total === null) { total = page.data.total; totalPages = page.data.totalPages; }
        assert.equal(page.data.total, total, "total count is stable across pages");
        assert.equal(page.data.totalPages, totalPages);
        assert.equal(page.data.totalPages, Math.ceil(total / 3));
        assert.equal(page.data.hasMore, offset + page.data.products.length < total);
        seen.push(...ids(page));
        if (!page.data.hasMore) break;
      }
      assert.equal(seen.length, total, `${sort} pages cover all rows once`);
      assert.equal(new Set(seen).size, seen.length, `${sort} pages contain no duplicates`);
    }

    const beyond = await request("/products?limit=3&offset=99");
    assert.equal(beyond.response.status, 200);
    assert.deepEqual(beyond.data.products, []);
    assert.equal(beyond.data.total, publicIds.length);
    assert.equal(beyond.data.hasMore, false);
    assert.equal(beyond.data.totalPages, 4);

    const maxPage = await request("/products?limit=100&offset=0");
    assert.equal(maxPage.response.status, 200);
    assert.equal(maxPage.data.products.length, publicIds.length);
  });

  await t.test("related products are selected on the server with exclusions and deterministic order", async () => {
    const one = await request(`/products/${pTomatoA}/related`);
    assert.equal(one.response.status, 200);
    assert.deepEqual(ids(one), [pTomatoB], "child category excludes sibling parent product and self");

    const many = await request(`/products/${pTomatoA2}/related`);
    assert.equal(many.response.status, 200);
    assert.deepEqual(ids(many), [pTomatoA, pTomatoB], "same-farmer product first, then newest id");
    assert.equal(ids(many).includes(pTomatoA2), false);

    const fruit = await request(`/products/${pMango}/related?limit=10`);
    assert.deepEqual(ids(fruit), [pOwnerless, pSpecial, pFullwidth]);
    const limited = await request(`/products/${pMango}/related?limit=1`);
    assert.deepEqual(ids(limited), [pOwnerless]);

    const none = await request(`/products/${pAlone}/related`);
    assert.deepEqual(none.data.products, []);

    for (const hidden of hiddenIds) {
      const response = await request(`/products/${hidden}/related`);
      assert.equal(response.response.status, 404, "non-public products do not reveal related items");
    }
    assert.equal((await request("/products/abc/related")).response.status, 400);
    assert.equal((await request("/products/999999/related")).response.status, 404);
    assert.equal((await request(`/products/${pTomatoA}/related?limit=0`)).response.status, 400);
    assert.equal((await request(`/products/${pTomatoA}/related?limit=13`)).response.status, 400);
    assert.equal((await request(`/products/${pTomatoA}/related?foo=1`)).response.status, 400);
  });

  await t.test("farmer product listing filters the full owned dataset and preserves isolation", async () => {
    const anonymous = await request("/products/mine");
    assert.equal(anonymous.response.status, 401);
    assert.equal((await request("/products/mine", { token: customer.accessToken })).response.status, 403);

    const mine = await request("/products/mine?limit=100", { token: farmerA.accessToken });
    assert.equal(mine.response.status, 200);
    const mineIds = mine.data.products.map((product) => product.id);
    assert.deepEqual(new Set(mineIds), new Set([pTomatoA, pTomatoA2, pFullwidth, pSpecial, pHiddenParent, pPending, pZeroStock, pAlone, pSame1]));
    assert.equal(mineIds.includes(pArchived), false, "archived products stay out of management listing");
    assert.equal(mineIds.includes(pTomatoB), false, "other farmer products stay private");
    assert.equal(mine.data.total, 9);
    assert.equal(mine.data.summary.total, 9);
    assert.equal(mine.data.summary.approved, 8);
    assert.equal(mine.data.summary.pending, 1);
    assert.equal(mine.data.summary.rejected, 0);
    assert.equal(mine.data.summary.unavailable, 1);
    assert.equal(mine.data.hasMore, false);
    assert.equal(mine.data.totalPages, 1);

    const search = await request("/products/mine?q=" + encodeURIComponent("  TOMATO  "), { token: farmerA.accessToken });
    assert.deepEqual(new Set(search.data.products.map((product) => product.id)), new Set([pTomatoA, pTomatoA2, pPending]));
    assert.equal(search.data.total, 3);
    assert.equal(search.data.summary.total, 9, "summary remains the full account total");

    const pending = await request("/products/mine?status=pending", { token: farmerA.accessToken });
    assert.deepEqual(pending.data.products.map((product) => product.id), [pPending]);
    assert.equal(pending.data.total, 1);

    const unavailable = await request("/products/mine?availability=unavailable", { token: farmerA.accessToken });
    assert.deepEqual(unavailable.data.products.map((product) => product.id), [pZeroStock]);

    const available = await request("/products/mine?availability=available&limit=100", { token: farmerA.accessToken });
    assert.equal(available.data.products.some((product) => product.id === pZeroStock), false);
    assert.equal(available.data.total, 8);

    const category = await request(`/products/mine?category=${parentId}&limit=100`, { token: farmerA.accessToken });
    assert.deepEqual(new Set(category.data.products.map((product) => product.id)), new Set([pTomatoA, pTomatoA2, pPending, pZeroStock]));
    assert.equal(category.data.filters.category, parentId);

    const combined = await request(`/products/mine?q=tomato&status=approved&sort=ignored`, { token: farmerA.accessToken });
    assert.equal(combined.response.status, 400, "unknown /mine parameters are rejected");

    const combinedValid = await request("/products/mine?q=tomato&status=approved", { token: farmerA.accessToken });
    assert.deepEqual(new Set(combinedValid.data.products.map((product) => product.id)), new Set([pTomatoA, pTomatoA2]));

    const pagesSeen = [];
    for (let offset = 0; offset < 100; offset += 4) {
      const page = await request(`/products/mine?limit=4&offset=${offset}`, { token: farmerA.accessToken });
      assert.equal(page.data.total, 9);
      assert.equal(page.data.totalPages, 3);
      assert.equal(page.data.hasMore, offset + page.data.products.length < 9);
      pagesSeen.push(...page.data.products.map((product) => product.id));
      if (!page.data.hasMore) break;
    }
    assert.equal(pagesSeen.length, 9);
    assert.equal(new Set(pagesSeen).size, 9);

    for (const pathname of [
      "/products/mine?status=all",
      "/products/mine?availability=all",
      "/products/mine?category=abc",
      "/products/mine?limit=101",
      "/products/mine?offset=-1",
      "/products/mine?foo=1",
      "/products/mine?q=" + "a".repeat(101),
      "/products/mine?q=bad%0Avalue"
    ]) {
      assert.equal((await request(pathname, { token: farmerA.accessToken })).response.status, 400, pathname);
    }

    const otherMine = await request("/products/mine?limit=100", { token: farmerB.accessToken });
    assert.equal(otherMine.data.products.some((product) => product.id === pTomatoA), false, "farmer B cannot list farmer A products");
    assert.equal((await request(`/products/mine/${pTomatoA}`, { token: farmerB.accessToken })).response.status, 404);
    assert.equal((await request("/products/farmer", { token: farmerA.accessToken, method: "POST", body: {} })).response.status, 400, "management writes remain intact");
  });

  await t.test("public product reads are rate limited with 429 while management reads bypass the budget", async () => {
    const limitedApp = createApp({
      database: db,
      secret: process.env.JWT_SECRET,
      allowedOrigins: ["http://localhost:5173"],
      trustProxy: 1,
      productReadRateLimit: createRateLimiter({ windowMs: 60000, max: 2, maxBuckets: 1000, message: "Too many product requests. Try again later." })
    });
    secondServer = limitedApp.listen(0, "127.0.0.1");
    await new Promise((resolve) => secondServer.once("listening", resolve));
    secondBase = `http://127.0.0.1:${secondServer.address().port}/api`;
    const ip = { "X-Forwarded-For": "203.0.113.10" };
    const limitedRequest = async (pathname, options = {}) => {
      const headers = { ...ip, ...(options.headers || {}) };
      if (options.token) headers.Authorization = `Bearer ${options.token}`;
      const response = await fetch(`${secondBase}${pathname}`, { method: options.method || "GET", headers });
      return { response, data: await response.json() };
    };
    assert.equal((await limitedRequest("/products?limit=1")).response.status, 200);
    assert.equal((await limitedRequest("/products?limit=1")).response.status, 200);
    const blocked = await limitedRequest("/products?limit=1");
    assert.equal(blocked.response.status, 429);
    assert.equal(blocked.response.headers.get("ratelimit-limit"), "2");
    assert.ok(Number(blocked.response.headers.get("retry-after")) >= 1);
    assert.equal(blocked.data.error, "Too many product requests. Try again later.");
    assert.equal((await limitedRequest("/products/categories")).response.status, 429, "other public product reads share the budget");
    assert.equal((await limitedRequest("/products/mine", { token: farmerA.accessToken })).response.status, 200, "farmer management reads bypass the public budget");
    assert.equal((await limitedRequest("/products/mine", { token: farmerA.accessToken })).response.status, 200);
    assert.equal((await limitedRequest("/products/farmer", { token: farmerA.accessToken, method: "POST" })).response.status, 400, "writes reach the route rather than the read limiter");
    assert.equal((await limitedRequest("/products?limit=1", { headers: { "X-Forwarded-For": "203.0.113.11" } })).response.status, 200, "trusted proxy clients use separate buckets");
  });
});
