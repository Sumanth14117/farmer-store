const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-m8-"));
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "m8-isolated-test-secret-never-use-in-production-123";
process.env.DB_FILE = path.join(root, "m8.sqlite");
process.env.UPLOAD_DIR = path.join(root, "uploads");
process.env.ENV_FILE = path.join(root, "absent.env");
process.env.AUTH_RATE_LIMIT_MAX = "100";
const db = require("../db");
const { createApp } = require("../index");
const { all, run, get } = require("../sqlite");

let server;
let base;
async function request(url, { token, method = "GET", body, headers = {} } = {}) {
  const requestHeaders = { ...headers };
  if (token) requestHeaders.Authorization = `Bearer ${token}`;
  if (body !== undefined) requestHeaders["Content-Type"] = "application/json";
  const response = await fetch(`${base}${url}`, { method, headers: requestHeaders, body: body === undefined ? undefined : JSON.stringify(body) });
  return { response, data: response.status === 204 ? null : await response.json() };
}

test("M8 wishlist isolation, bounded recent views, safe search, and real highlights", async t => {
  await db.ready;
  const app = createApp({ database: db, secret: process.env.JWT_SECRET, allowedOrigins: ["http://localhost:5173"] });
  server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}/api`;
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await db.closeAsync().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  });
  async function customer(name, suffix = "m8") {
    const result = await request("/auth/signup", { method: "POST", body: { name, email: `${name.toLowerCase().replaceAll(" ", ".")}.${suffix}@m8.example.test`, password: "m8-test-password-123" } });
    assert.equal(result.response.status, 201);
    return result.data;
  }
  async function issueViewToken(account, productId) {
    const result = await request(`/customer-experience/recently-viewed/${productId}/view-token`, { token: account.accessToken, method: "POST", body: {} });
    assert.equal(result.response.status, 201, JSON.stringify(result.data));
    return result.data.view_token;
  }
  async function consumeView(account, productId, viewToken) {
    return request(`/customer-experience/recently-viewed/${productId}`, { token: account.accessToken, method: "POST", body: { view_token: viewToken } });
  }
  async function recordView(account, productId) {
    return consumeView(account, productId, await issueViewToken(account, productId));
  }
  const accounts = [];
  for (let index = 0; index < 6; index += 1) accounts.push(await customer(`M8 Customer ${index}`));
  const farmer = await customer("M8 Farmer");
  const admin = await customer("M8 Admin");
  // These are established customers for legitimate-view and trend coverage. Fresh
  // accounts are created later to exercise the anti-Sybil eligibility gate.
  for (const account of accounts) await run(db, "UPDATE users SET created_at=datetime('now','-2 days') WHERE id=?", [account.user.id]);
  await run(db, "UPDATE users SET role='farmer' WHERE id=?", [farmer.user.id]);
  await run(db, "INSERT INTO farmer_applications(user_id,status,farm_name,full_name) VALUES(?,'approved','M8 Local Farm','M8 Farmer')", [farmer.user.id]);
  await run(db, "UPDATE users SET role='admin',is_admin=1 WHERE id=?", [admin.user.id]);
  const category = await get(db, "SELECT id FROM product_categories WHERE active=1 ORDER BY id LIMIT 1");
  assert.ok(category);
  async function createProduct(name, overrides = {}) {
    const values = { owner: farmer.user.id, status: "approved", available: 1, quantity: 20, category: category.id, name };
    Object.assign(values, overrides);
    const result = await run(db, `INSERT INTO products(owner_user_id,name,normalized_name,description,price,price_minor,unit,normalized_unit,quantity,available,approval_status,category_id,updated_at)
      VALUES(?,?,?,'M8 isolated fixture',20,2000,'kg','kg',?,?,?,?,CURRENT_TIMESTAMP)`, [values.owner, values.name, values.name.toLowerCase(), values.quantity, values.available, values.status, values.category]);
    return result.lastID;
  }
  const apple = await createProduct("M8 Golden Apple");
  const carrot = await createProduct("M8 Sweet Carrot");
  const hidden = await createProduct("M8 Private Pending", { status: "pending" });
  const zeroStock = await createProduct("M8 Zero Stock", { quantity: 0, available: 0 });
  const freshTrend = await createProduct("M8 Fresh Account Trend");
  const freshAccounts = [];
  for (let index = 0; index < 5; index += 1) freshAccounts.push(await customer(`M8 Fresh Customer ${index}`, "fresh"));

  assert.equal((await request("/customer-experience/wishlist")).response.status, 401);
  assert.equal((await request("/customer-experience/wishlist", { token: farmer.accessToken })).response.status, 403);
  assert.equal((await request(`/customer-experience/wishlist/${apple}`, { token: accounts[0].accessToken, method: "POST", body: { customer_id: accounts[1].user.id } })).response.status, 400);
  assert.equal((await request(`/customer-experience/wishlist/${apple}`, { token: accounts[0].accessToken, method: "POST", body: {} })).response.status, 201);
  assert.equal((await request(`/customer-experience/wishlist/${apple}`, { token: accounts[0].accessToken, method: "POST" })).response.status, 200);
  assert.equal((await request(`/customer-experience/wishlist/${hidden}`, { token: accounts[0].accessToken, method: "POST" })).response.status, 404);
  assert.equal((await request(`/customer-experience/wishlist/${zeroStock}`, { token: accounts[0].accessToken, method: "POST" })).response.status, 404);
  assert.equal((await request(`/customer-experience/recently-viewed/${hidden}/view-token`, { token: accounts[0].accessToken, method: "POST", body: {} })).response.status, 404);
  assert.equal((await request(`/customer-experience/recently-viewed/${hidden}`, { token: accounts[0].accessToken, method: "POST", body: {} })).response.status, 400, "a direct request without a token is not a view");
  const archived = await createProduct("M8 Archived Listing");
  await run(db, "UPDATE products SET archived_at=CURRENT_TIMESTAMP WHERE id=?", [archived]);
  assert.equal((await request(`/customer-experience/wishlist/${archived}`, { token: accounts[0].accessToken, method: "POST", body: {} })).response.status, 404);
  await run(db, "INSERT INTO customer_wishlist(customer_id,product_id) VALUES(?,?)", [accounts[0].user.id, archived]);
  const unavailable = await request("/customer-experience/wishlist", { token: accounts[0].accessToken });
  assert.equal(unavailable.data.unavailable_count, 1);
  assert.deepEqual(unavailable.data.unavailable_product_ids, [archived]);
  assert.deepEqual(unavailable.data.products.map(product => product.id), [apple]);
  await run(db, "DELETE FROM customer_wishlist WHERE customer_id=? AND product_id=?", [accounts[0].user.id, archived]);
  await run(db, "INSERT INTO customer_recent_views(customer_id,product_id,viewed_at) VALUES(?,?,CURRENT_TIMESTAMP)", [accounts[0].user.id, archived]);
  const recentUnavailable = await request("/customer-experience/recently-viewed", { token: accounts[0].accessToken });
  assert.equal(recentUnavailable.data.unavailable_count, 1);
  await run(db, "DELETE FROM customer_recent_views WHERE customer_id=? AND product_id=?", [accounts[0].user.id, archived]);
  const ownWish = await request("/customer-experience/wishlist", { token: accounts[0].accessToken });
  assert.equal(ownWish.response.status, 200, JSON.stringify(ownWish.data));
  assert.deepEqual(ownWish.data.products.map(product => product.id), [apple]);
  assert.deepEqual((await request("/customer-experience/wishlist", { token: accounts[1].accessToken })).data.products, []);
  await request(`/customer-experience/wishlist/${apple}`, { token: accounts[1].accessToken, method: "DELETE" });
  assert.deepEqual((await request("/customer-experience/wishlist", { token: accounts[0].accessToken })).data.products.map(product => product.id), [apple]);
  assert.equal((await request("/customer-experience/wishlist/not-a-number", { token: accounts[0].accessToken, method: "POST" })).response.status, 400);
  await assert.rejects(run(db, "INSERT INTO customer_wishlist(customer_id,product_id) VALUES(?,?)", [accounts[0].user.id, apple]));
  await run(db, `WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<500)
    INSERT INTO products(owner_user_id,name,normalized_name,description,price,price_minor,unit,normalized_unit,quantity,available,approval_status,category_id,updated_at)
    SELECT ?, 'M8 WishlistCap-'||x, lower('M8 WishlistCap-'||x), '', 1, 100, 'kg', 'kg', 1, 1, 'approved', ?, CURRENT_TIMESTAMP FROM n`, [farmer.user.id, category.id]);
  await run(db, `INSERT INTO customer_wishlist(customer_id,product_id) SELECT ?,id FROM products WHERE name LIKE 'M8 WishlistCap-%'`, [accounts[0].user.id]);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM customer_wishlist WHERE customer_id=?", [accounts[0].user.id])).n, 501);
  assert.equal((await request(`/customer-experience/wishlist/${carrot}`, { token: accounts[0].accessToken, method: "POST", body: {} })).response.status, 409);

  assert.equal((await request("/customer-experience/recently-viewed/invalid", { token: accounts[0].accessToken, method: "POST", body: {} })).response.status, 400);
  assert.equal((await request(`/customer-experience/recently-viewed/${apple}`, { token: accounts[0].accessToken, method: "POST", body: { view_token: "x".repeat(43) } })).response.status, 400, "unknown tokens are rejected");
  const expiredToken = crypto.randomBytes(32).toString("base64url");
  await run(db, "INSERT INTO product_view_tokens(token_hash,customer_id,product_id,issued_at,expires_at) VALUES(?,?,?,?,?)",
    [crypto.createHash("sha256").update(expiredToken).digest("hex"), accounts[0].user.id, apple, "2020-01-01T00:00:00.000Z", "2020-01-01T00:05:00.000Z"]);
  assert.equal((await consumeView(accounts[0], apple, expiredToken)).response.status, 400, "expired tokens are rejected");
  const transferToken = await issueViewToken(accounts[1], carrot);
  assert.equal((await consumeView(accounts[0], carrot, transferToken)).response.status, 400, "tokens cannot be transferred between accounts");
  assert.equal((await consumeView(accounts[1], carrot, transferToken)).response.status, 204, "the rightful account can still use its token");
  const reusedToken = await issueViewToken(accounts[0], apple);
  assert.equal((await consumeView(accounts[0], apple, reusedToken)).response.status, 204);
  assert.equal((await consumeView(accounts[0], apple, reusedToken)).response.status, 400, "tokens are single-use");
  await recordView(accounts[0], apple);
  await recordView(accounts[0], carrot);
  const recent = await request("/customer-experience/recently-viewed", { token: accounts[0].accessToken });
  assert.deepEqual(recent.data.products.map(product => product.id), [carrot, apple]);
  assert.deepEqual((await request("/customer-experience/recently-viewed", { token: accounts[5].accessToken })).data.products, []);
  assert.deepEqual((await request("/customer-experience/recently-viewed", { token: accounts[1].accessToken })).data.products.map(product => product.id), [carrot]);
  await request(`/customer-experience/recently-viewed/${apple}`, { token: accounts[0].accessToken, method: "DELETE" });
  assert.deepEqual((await request("/customer-experience/recently-viewed", { token: accounts[0].accessToken })).data.products.map(product => product.id), [carrot]);
  const deleted = await createProduct("M8 Deleted Listing");
  await request(`/customer-experience/wishlist/${deleted}`, { token: accounts[0].accessToken, method: "POST", body: {} });
  assert.equal((await recordView(accounts[0], deleted)).response.status, 204);
  await run(db, "DELETE FROM products WHERE id=?", [deleted]);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM customer_wishlist WHERE customer_id=? AND product_id=?", [accounts[0].user.id, deleted])).n, 0);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM customer_recent_views WHERE customer_id=? AND product_id=?", [accounts[0].user.id, deleted])).n, 0);
  await run(db, `WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<51)
    INSERT INTO products(owner_user_id,name,normalized_name,description,price,price_minor,unit,normalized_unit,quantity,available,approval_status,category_id,updated_at)
    SELECT ?, 'M8 RecentCap-'||x, lower('M8 RecentCap-'||x), '', 1, 100, 'kg', 'kg', 1, 1, 'approved', ?, CURRENT_TIMESTAMP FROM n`, [farmer.user.id, category.id]);
  await run(db, `INSERT INTO customer_recent_views(customer_id,product_id,viewed_at)
    SELECT ?,id,datetime('now',printf('-%d minutes',CAST(substr(name,instr(name,'-')+1) AS INTEGER)))
    FROM products WHERE name LIKE 'M8 RecentCap-%'`, [accounts[0].user.id]);
  await recordView(accounts[0], apple);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM customer_recent_views WHERE customer_id=?", [accounts[0].user.id])).n, 50);

  const suggestion = await request("/marketplace/suggestions?q=m8%20gold");
  assert.equal(suggestion.response.status, 200);
  assert.deepEqual(suggestion.data.products.map(product => product.id), [apple]);
  assert.equal(JSON.stringify(suggestion.data).includes("M8 Private Pending"), false);
  const injection = await request("/marketplace/suggestions?q=%27%20OR%201%3D1%20--");
  assert.equal(injection.response.status, 200);
  assert.deepEqual(injection.data.products, [], "SQL-looking text must be treated as a literal parameter");
  assert.equal((await request(`/marketplace/suggestions?q=${"a".repeat(101)}`)).response.status, 400);
  assert.equal((await request(`/marketplace/suggestions?q=${encodeURIComponent("\uFDFA".repeat(8))}`)).response.status, 400, "normalized text expansion remains bounded");
  assert.deepEqual((await request("/marketplace/suggestions?q=x")).data.products, []);
  const farmerSuggestion = await request("/marketplace/suggestions?q=m8%20local");
  assert.equal(farmerSuggestion.response.status, 200);
  assert.equal(farmerSuggestion.data.farmers[0].name, "M8 Local Farm");
  assert.equal(Object.hasOwn(farmerSuggestion.data.farmers[0], "id"), false, "farmer suggestions must not expose internal account IDs");

  assert.equal((await request(`/admin/products/${apple}/featured`, { token: accounts[0].accessToken, method: "POST", body: {} })).response.status, 403);
  assert.equal((await request(`/admin/products/${hidden}/featured`, { token: admin.accessToken, method: "POST", body: {} })).response.status, 409);
  assert.equal((await request(`/admin/products/${apple}/featured`, { token: admin.accessToken, method: "POST", body: {} })).response.status, 201);
  assert.equal((await request(`/admin/products/${apple}/featured`, { token: admin.accessToken, method: "POST", body: {} })).response.status, 200);
  assert.equal((await request("/marketplace/featured")).data.products[0].id, apple);
  await request(`/admin/products/${apple}/featured`, { token: admin.accessToken, method: "DELETE" });
  assert.deepEqual((await request("/marketplace/featured")).data.products, []);
  const featuredIds = [apple, carrot];
  for (let index = 0; index < 10; index += 1) featuredIds.push(await createProduct(`M8 Featured ${index}`));
  const overflowFeatured = await createProduct("M8 Featured Overflow");
  for (const id of featuredIds) assert.equal((await request(`/admin/products/${id}/featured`, { token: admin.accessToken, method: "POST", body: {} })).response.status, 201);
  assert.equal((await request(`/admin/products/${overflowFeatured}/featured`, { token: admin.accessToken, method: "POST", body: {} })).response.status, 409);
  assert.equal((await request("/marketplace/featured")).data.products.length, 12);

  const trendEarly = await request("/marketplace/trending");
  assert.deepEqual(trendEarly.data.products, []);

  // Fresh accounts can maintain history, but cannot contribute to trend ranking
  // until the documented account-age threshold has elapsed.
  for (const account of freshAccounts) assert.equal((await recordView(account, freshTrend)).response.status, 204);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM product_view_activity WHERE product_id=?", [freshTrend])).n, 0);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM customer_recent_views WHERE product_id=?", [freshTrend])).n, 5);
  assert.equal((await request("/marketplace/trending")).data.products.some(product => product.id === freshTrend), false, "five freshly created accounts cannot make a product trend");

  for (const account of accounts.slice(0, 5)) await recordView(account, apple);
  await recordView(accounts[0], apple);
  for (const account of accounts.slice(0, 5)) await run(db, "INSERT OR IGNORE INTO product_view_activity(product_id,customer_id,viewed_day) VALUES(?,?,date('now'))", [hidden, account.user.id]);
  const trend = await request("/marketplace/trending");
  assert.equal(trend.response.status, 200);
  assert.ok(trend.data.products.some(product => product.id === apple));
  assert.equal(trend.data.products.some(product => product.id === hidden), false, "private product activity never leaks into trends");
  assert.match(trend.data.basis, /single-use product view/);
  assert.match(trend.data.basis, /at least 24 hours old/);
  const signals = await get(db, "SELECT COUNT(*) AS n FROM product_view_activity WHERE product_id=? AND customer_id=?", [apple, accounts[0].user.id]);
  assert.equal(signals.n, 1);

  // Suspension excludes existing activity; reactivation restores the retained
  // seven-day signal, which is the documented retention policy.
  await run(db, "UPDATE users SET status='suspended' WHERE id=?", [accounts[0].user.id]);
  assert.equal((await request("/marketplace/trending")).data.products.some(product => product.id === apple), false, "suspending one of five accounts drops the product below the threshold");
  await run(db, "UPDATE users SET status='active' WHERE id=?", [accounts[0].user.id]);
  assert.equal((await request("/marketplace/trending")).data.products.some(product => product.id === apple), true, "reactivation restores retained activity consistently");

  // Removing one history item also removes only that customer's corresponding
  // activity. Other customers' activity is untouched.
  const accountOneAppleActivity = (await get(db, "SELECT COUNT(*) AS n FROM product_view_activity WHERE product_id=? AND customer_id=?", [apple, accounts[1].user.id])).n;
  assert.equal((await request(`/customer-experience/recently-viewed/${carrot}`, { token: accounts[0].accessToken, method: "DELETE" })).response.status, 200);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM product_view_activity WHERE product_id=? AND customer_id=?", [carrot, accounts[0].user.id])).n, 0);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM product_view_activity WHERE product_id=? AND customer_id=?", [apple, accounts[1].user.id])).n, accountOneAppleActivity);

  // Wishlist writes never remove browsing/analytics activity.
  await recordView(accounts[1], carrot);
  const activityBeforeWishlist = (await get(db, "SELECT COUNT(*) AS n FROM product_view_activity WHERE product_id=? AND customer_id=?", [carrot, accounts[1].user.id])).n;
  assert.equal((await request(`/customer-experience/wishlist/${carrot}`, { token: accounts[1].accessToken, method: "POST", body: {} })).response.status, 201);
  assert.equal((await request(`/customer-experience/wishlist/${carrot}`, { token: accounts[1].accessToken, method: "DELETE" })).response.status, 200);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM product_view_activity WHERE product_id=? AND customer_id=?", [carrot, accounts[1].user.id])).n, activityBeforeWishlist);

  // Clear removes this customer's activity and history transactionally; another
  // customer's activity remains. The trend drops from five eligible accounts to four.
  assert.equal((await request("/customer-experience/recently-viewed", { token: accounts[0].accessToken, method: "DELETE" })).response.status, 200);
  assert.deepEqual((await request("/customer-experience/recently-viewed", { token: accounts[0].accessToken })).data.products, []);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM product_view_activity WHERE product_id=? AND customer_id=?", [apple, accounts[0].user.id])).n, 0);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM product_view_activity WHERE product_id=? AND customer_id=?", [apple, accounts[1].user.id])).n, accountOneAppleActivity);
  assert.equal((await request("/marketplace/trending")).data.products.some(product => product.id === apple), false, "activity deletion changes the threshold result");

  // A failed clear must roll back both deletes, leaving history and activity intact.
  await recordView(accounts[0], apple);
  await run(db, `CREATE TRIGGER m8_force_clear_failure BEFORE DELETE ON customer_recent_views
    WHEN old.customer_id=${Number(accounts[0].user.id)} BEGIN SELECT RAISE(ABORT,'forced clear failure'); END`);
  assert.equal((await request("/customer-experience/recently-viewed", { token: accounts[0].accessToken, method: "DELETE" })).response.status, 500);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM product_view_activity WHERE product_id=? AND customer_id=?", [apple, accounts[0].user.id])).n, 1, "failed clear must roll back activity deletion");
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM customer_recent_views WHERE product_id=? AND customer_id=?", [apple, accounts[0].user.id])).n, 1, "failed clear must roll back history deletion");
  await run(db, "DROP TRIGGER m8_force_clear_failure");
  assert.equal((await request("/customer-experience/recently-viewed", { token: accounts[0].accessToken, method: "DELETE" })).response.status, 200);

  const migrations = await all(db, "SELECT version FROM schema_migrations WHERE version IN (13,14) ORDER BY version");
  assert.deepEqual(migrations.map(row => row.version), [13, 14]);
  const integrity = await get(db, "PRAGMA integrity_check");
  assert.equal(integrity.integrity_check, "ok");
});
