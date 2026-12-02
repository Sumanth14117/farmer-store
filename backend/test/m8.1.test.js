const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-m81-"));
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "m8.1-isolated-test-secret-never-use-in-production-123";
process.env.DB_FILE = path.join(root, "m81.sqlite");
process.env.UPLOAD_DIR = path.join(root, "uploads");
process.env.ENV_FILE = path.join(root, "absent.env");
process.env.AUTH_RATE_LIMIT_MAX = "1000";
const db = require("../db");
const { createApp } = require("../index");
const { get, run } = require("../sqlite");
const { createWriteLimiter } = require("../writeLimits");
const { TOKEN_CLEANUP_BATCH, TOKEN_CLEANUP_INTERVAL_MS } = require("../customerExperienceRoutes");

const sha = value => crypto.createHash("sha256").update(value).digest("hex");

async function startServer(app) {
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  return {
    server,
    close: () => new Promise(resolve => server.close(resolve)),
    async request(url, { token, method = "GET", body } = {}) {
      const headers = {};
      if (token) headers.Authorization = `Bearer ${token}`;
      if (body !== undefined) headers["Content-Type"] = "application/json";
      const response = await fetch(`${base}${url}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: response.status, headers: response.headers, data: response.status === 204 ? null : await response.json().catch(() => null) };
    }
  };
}

let emailSequence = 0;
async function signup(api, name) {
  emailSequence += 1;
  const result = await api.request("/auth/signup", {
    method: "POST",
    body: { name, email: `m81.${emailSequence}.${Date.now()}@m81.example.test`, password: "m81-test-password-123" }
  });
  assert.equal(result.status, 201, JSON.stringify(result.data));
  return result.data;
}

async function createProduct(database, farmerId, categoryId, name) {
  const row = await run(database, `INSERT INTO products(owner_user_id,name,normalized_name,description,price,price_minor,unit,normalized_unit,quantity,available,approval_status,category_id,updated_at)
    VALUES(?,?,?,'',20,2000,'kg','kg',20,1,'approved',?,CURRENT_TIMESTAMP)`, [farmerId, name, name.toLowerCase(), categoryId]);
  return row.lastID;
}

test("M8.1 view activity and wishlist limits are independent and bounded token cleanup works", async t => {
  await db.ready;
  const category = await get(db, "SELECT id FROM product_categories WHERE active=1 ORDER BY id LIMIT 1");
  assert.ok(category);
  // Small, separate buckets make exhaustion observable. The cleanup sweep is disabled by
  // interval here so the bounded-batch assertions are deterministic.
  const app = createApp({
    database: db,
    secret: process.env.JWT_SECRET,
    allowedOrigins: ["http://localhost:5173"],
    viewTokenLimit: createWriteLimiter({ name: "product view token issuance", max: 4, windowMs: 60 * 60 * 1000 }),
    viewActivityLimit: createWriteLimiter({ name: "product view recording", max: 4, windowMs: 60 * 60 * 1000 }),
    wishlistWriteLimit: createWriteLimiter({ name: "wishlist and history writes", max: 3, windowMs: 60 * 60 * 1000 }),
    tokenCleanupIntervalMs: 60 * 60 * 1000
  });
  const cleanupApp = createApp({
    database: db,
    secret: process.env.JWT_SECRET,
    allowedOrigins: ["http://localhost:5173"],
    viewTokenLimit: createWriteLimiter({ name: "product view token issuance", max: 1000, windowMs: 60 * 60 * 1000 }),
    viewActivityLimit: createWriteLimiter({ name: "product view recording", max: 1000, windowMs: 60 * 60 * 1000 }),
    wishlistWriteLimit: createWriteLimiter({ name: "wishlist and history writes", max: 1000, windowMs: 60 * 60 * 1000 }),
    tokenCleanupIntervalMs: 0
  });
  const api = await startServer(app);
  const cleanupApi = await startServer(cleanupApp);
  t.after(async () => {
    await api.close();
    await cleanupApi.close();
    await db.closeAsync().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  });

  const customerA = await signup(api, "M81 Customer A");
  const customerB = await signup(api, "M81 Customer B");
  await run(db, "UPDATE users SET created_at=datetime('now','-3 days') WHERE id IN (?,?)", [customerA.user.id, customerB.user.id]);
  const farmer = await signup(api, "M81 Farmer");
  await run(db, "UPDATE users SET role='farmer' WHERE id=?", [farmer.user.id]);
  await run(db, "INSERT INTO farmer_applications(user_id,status,farm_name,full_name) VALUES(?,'approved','M81 Farm','M81 Farmer')", [farmer.user.id]);
  const productId = await createProduct(db, farmer.user.id, category.id, "M81 Audit Apple");
  const otherProductId = await createProduct(db, farmer.user.id, category.id, "M81 Audit Pear");

  const issue = (account, target = productId, client = api) => client.request(`/customer-experience/recently-viewed/${target}/view-token`, { token: account.accessToken, method: "POST", body: {} });
  const consume = (account, viewToken, target = productId, client = api) => client.request(`/customer-experience/recently-viewed/${target}`, { token: account.accessToken, method: "POST", body: { view_token: viewToken } });

  // 1. Token issuance has its own bucket and reports a 429 with Retry-After.
  const issued = [];
  for (let index = 0; index < 4; index += 1) {
    const result = await issue(customerA);
    assert.equal(result.status, 201, JSON.stringify(result.data));
    issued.push(result.data.view_token);
  }
  const blockedIssue = await issue(customerA);
  assert.equal(blockedIssue.status, 429);
  assert.ok(Number(blockedIssue.headers.get("retry-after")) > 0, "a 429 must include Retry-After");
  assert.match(JSON.stringify(blockedIssue.data), /Too many product view token issuance requests/);

  // 2. Exhausted view issuance does not spend the wishlist budget.
  assert.equal((await api.request(`/customer-experience/wishlist/${productId}`, { token: customerA.accessToken, method: "POST", body: {} })).status, 201, "browsing must not block wishlist writes");
  assert.equal((await api.request(`/customer-experience/wishlist/${productId}`, { token: customerA.accessToken, method: "DELETE" })).status, 200);

  // 3. Consumption has its own bucket; invalid tokens still count against it.
  for (const viewToken of issued) assert.equal((await consume(customerA, viewToken)).status, 204);
  const overConsume = await consume(customerA, "x".repeat(43));
  assert.equal(overConsume.status, 429, "invalid consumption attempts must not bypass the limiter");
  assert.ok(Number(overConsume.headers.get("retry-after")) > 0);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM product_view_tokens WHERE used_at IS NULL AND expires_at>?", [new Date().toISOString()])).n, 0);

  // 4. The wishlist bucket is enforced independently (2 used, 3 allowed).
  assert.equal((await api.request(`/customer-experience/wishlist/${productId}`, { token: customerA.accessToken, method: "POST", body: {} })).status, 201);
  const overWishlist = await api.request(`/customer-experience/wishlist/${productId}`, { token: customerA.accessToken, method: "POST", body: {} });
  assert.equal(overWishlist.status, 429);
  assert.ok(Number(overWishlist.headers.get("retry-after")) > 0);

  // 5. Buckets are per account: another customer is unaffected.
  assert.equal((await issue(customerB)).status, 201);

  // 6. History deletion uses the customer-data bucket, not the viewing buckets.
  assert.equal((await api.request("/customer-experience/recently-viewed", { token: customerB.accessToken, method: "DELETE" })).status, 200);

  // 7. Bounded cleanup reclaims abandoned expired tokens only. Expired rows belong to
  // customerA, who issues no further tokens, so per-customer pruning cannot mask the sweep.
  const now = new Date();
  const expiredCount = TOKEN_CLEANUP_BATCH * 2 + 50;
  await run(db, `WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<?)
    INSERT INTO product_view_tokens(token_hash,customer_id,product_id,issued_at,expires_at)
    SELECT 'expired-'||x||'-'||?,?,?,?,? FROM n`,
    [expiredCount, Date.now(), customerA.user.id, productId, now.toISOString(), new Date(now.getTime() - 60_000).toISOString()]);
  const validTokens = [];
  for (let index = 0; index < 5; index += 1) {
    const raw = crypto.randomBytes(32).toString("base64url");
    validTokens.push(raw);
    await run(db, "INSERT INTO product_view_tokens(token_hash,customer_id,product_id,issued_at,expires_at) VALUES(?,?,?,?,?)",
      [sha(raw), customerA.user.id, productId, now.toISOString(), new Date(now.getTime() + 10 * 60 * 1000).toISOString()]);
  }
  const expiredRemaining = () => get(db, "SELECT COUNT(*) AS n FROM product_view_tokens WHERE expires_at<=?", [now.toISOString()]);
  assert.equal((await issue(customerB, productId, cleanupApi)).status, 201);
  assert.equal((await expiredRemaining()).n, expiredCount - TOKEN_CLEANUP_BATCH, "one sweep removes at most one bounded batch");

  for (let sweep = 0; sweep < 4; sweep += 1) await issue(customerB, productId, cleanupApi);
  assert.equal((await expiredRemaining()).n, 0, "repeated sweeps drain the expired backlog");

  // 8. Cleanup never affects another account's usable tokens.
  for (const raw of validTokens) {
    assert.equal((await consume(customerA, raw, productId, cleanupApi)).status, 204, "a live token must still be consumable after cleanup");
  }
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM customer_recent_views WHERE customer_id=? AND product_id=?", [customerA.user.id, productId])).n, 1);

  // 9. The sweep leaves unrelated products and accounts untouched.
  const otherIssue = await issue(customerB, otherProductId, cleanupApi);
  assert.equal(otherIssue.status, 201);
  assert.equal((await consume(customerB, otherIssue.data.view_token, otherProductId, cleanupApi)).status, 204);

  const indexes = await get(db, "PRAGMA index_list(product_view_tokens)");
  void indexes;
  assert.equal((await get(db, "PRAGMA integrity_check")).integrity_check, "ok");
  assert.equal(TOKEN_CLEANUP_INTERVAL_MS > 0, true);
  assert.equal(TOKEN_CLEANUP_BATCH > 0, true);
});

test("M8.1 concurrent token issuance and consumption stay consistent with cleanup enabled", async t => {
  // This test cleans up the first test's temp root, so it owns a separate directory.
  const concurrentRoot = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-m81-concurrent-"));
  const concurrentDb = db.createDatabase(path.join(concurrentRoot, "concurrent.sqlite"));
  await concurrentDb.ready;
  const category = await get(concurrentDb, "SELECT id FROM product_categories WHERE active=1 ORDER BY id LIMIT 1");
  const app = createApp({
    database: concurrentDb,
    secret: process.env.JWT_SECRET,
    allowedOrigins: ["http://localhost:5173"],
    viewTokenLimit: createWriteLimiter({ name: "product view token issuance", max: 100, windowMs: 60 * 60 * 1000 }),
    viewActivityLimit: createWriteLimiter({ name: "product view recording", max: 100, windowMs: 60 * 60 * 1000 }),
    wishlistWriteLimit: createWriteLimiter({ name: "wishlist and history writes", max: 100, windowMs: 60 * 60 * 1000 }),
    tokenCleanupIntervalMs: 0
  });
  const api = await startServer(app);
  t.after(async () => {
    await api.close();
    await concurrentDb.closeAsync().catch(() => {});
    fs.rmSync(concurrentRoot, { recursive: true, force: true });
  });
  const customer = await signup(api, "M81 Concurrent");
  await run(concurrentDb, "UPDATE users SET created_at=datetime('now','-3 days') WHERE id=?", [customer.user.id]);
  const farmer = await signup(api, "M81 Concurrent Farmer");
  await run(concurrentDb, "UPDATE users SET role='farmer' WHERE id=?", [farmer.user.id]);
  await run(concurrentDb, "INSERT INTO farmer_applications(user_id,status,farm_name,full_name) VALUES(?,'approved','M81 Concurrent Farm','M81 Farmer')", [farmer.user.id]);
  const productId = await createProduct(concurrentDb, farmer.user.id, category.id, "M81 Concurrent Pear");

  const issueResults = await Promise.all([...Array(5)].map(() =>
    api.request(`/customer-experience/recently-viewed/${productId}/view-token`, { token: customer.accessToken, method: "POST", body: {} })));
  assert.deepEqual(issueResults.map(result => result.status), [201, 201, 201, 201, 201]);
  const tokens = issueResults.map(result => result.data.view_token);
  const consumeResults = await Promise.all(tokens.map(viewToken =>
    api.request(`/customer-experience/recently-viewed/${productId}`, { token: customer.accessToken, method: "POST", body: { view_token: viewToken } })));
  assert.deepEqual(consumeResults.map(result => result.status), [204, 204, 204, 204, 204]);
  assert.equal((await get(concurrentDb, "SELECT COUNT(*) AS n FROM customer_recent_views WHERE customer_id=? AND product_id=?", [customer.user.id, productId])).n, 1);
  assert.equal((await get(concurrentDb, "SELECT COUNT(*) AS n FROM product_view_activity WHERE customer_id=? AND product_id=?", [customer.user.id, productId])).n, 1);
  assert.equal((await get(concurrentDb, "SELECT COUNT(*) AS n FROM product_view_tokens WHERE customer_id=? AND used_at IS NOT NULL", [customer.user.id])).n, 5);
});
