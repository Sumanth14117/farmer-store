const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-phase519b-"));
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "phase519b-isolated-test-secret-never-use-in-production";
process.env.DB_FILE = path.join(root, "phase519b.sqlite");
process.env.UPLOAD_DIR = path.join(root, "uploads");
process.env.ENV_FILE = path.join(root, "absent.env");
process.env.AUTH_RATE_LIMIT_MAX = "100";
const db = require("../db");
const { createApp } = require("../index");
const { run, get } = require("../sqlite");

let server;
let base;
async function request(url, { token, method = "GET", body } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(`${base}${url}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { response, data: response.status === 204 ? null : await response.json() };
}

test("Phase 5.19B wishlist API keeps customer ownership, eligibility, duplicate and persistence contracts", async t => {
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

  async function account(name, suffix) {
    const result = await request("/auth/signup", { method: "POST", body: { name, email: `${suffix}@phase519b.example.test`, password: "phase519b-test-password-123" } });
    assert.equal(result.response.status, 201, JSON.stringify(result.data));
    return result.data;
  }
  const owner = await account("Owner Customer", "owner");
  const other = await account("Other Customer", "other");
  const farmer = await account("Fixture Farmer", "farmer");
  await run(db, "UPDATE users SET role='farmer' WHERE id=?", [farmer.user.id]);
  await run(db, "INSERT INTO farmer_applications(user_id,status,farm_name,full_name) VALUES(?,'approved','Phase519B Farm','Fixture Farmer')", [farmer.user.id]);
  const category = await get(db, "SELECT id FROM product_categories WHERE active=1 ORDER BY id LIMIT 1");
  assert.ok(category);
  async function createProduct(name, overrides = {}) {
    const values = { status: "approved", available: 1, quantity: 20, ...overrides };
    const result = await run(db, `INSERT INTO products(owner_user_id,name,normalized_name,description,price,price_minor,unit,normalized_unit,quantity,available,approval_status,category_id,updated_at)
      VALUES(?,?,?,'phase519b isolated fixture',20,2000,'kg','kg',?,?,?,?,CURRENT_TIMESTAMP)`,
      [farmer.user.id, name, name.toLowerCase(), values.quantity, values.available, values.status, category.id]);
    return result.lastID;
  }
  const apple = await createProduct("Phase519B Apple");
  const pending = await createProduct("Phase519B Pending", { status: "pending" });
  const outOfStock = await createProduct("Phase519B Out Of Stock", { quantity: 0, available: 0 });

  assert.equal((await request("/customer-experience/wishlist")).response.status, 401);
  assert.equal((await request("/customer-experience/wishlist", { token: farmer.accessToken })).response.status, 403);
  assert.equal((await request(`/customer-experience/wishlist/${apple}`, { token: farmer.accessToken, method: "POST", body: {} })).response.status, 403);

  assert.equal((await request(`/customer-experience/wishlist/${apple}`, { token: owner.accessToken, method: "POST", body: { customer_id: other.user.id } })).response.status, 400);
  assert.equal((await request("/customer-experience/wishlist/not-a-number", { token: owner.accessToken, method: "POST", body: {} })).response.status, 400);
  assert.equal((await request(`/customer-experience/wishlist/${pending}`, { token: owner.accessToken, method: "POST", body: {} })).response.status, 404);
  assert.equal((await request(`/customer-experience/wishlist/${outOfStock}`, { token: owner.accessToken, method: "POST", body: {} })).response.status, 404);

  assert.equal((await request(`/customer-experience/wishlist/${apple}`, { token: owner.accessToken, method: "POST", body: {} })).response.status, 201);
  assert.equal((await request(`/customer-experience/wishlist/${apple}`, { token: owner.accessToken, method: "POST" })).response.status, 200, "duplicate add is idempotent");
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM customer_wishlist WHERE customer_id=? AND product_id=?", [owner.user.id, apple])).n, 1);

  const persisted = await request("/customer-experience/wishlist", { token: owner.accessToken });
  assert.equal(persisted.response.status, 200);
  assert.deepEqual(persisted.data.products.map(product => product.id), [apple]);
  assert.equal(persisted.data.unavailable_count, 0);

  assert.deepEqual((await request("/customer-experience/wishlist", { token: other.accessToken })).data.products, []);
  await request(`/customer-experience/wishlist/${apple}`, { token: other.accessToken, method: "DELETE" });
  assert.deepEqual((await request("/customer-experience/wishlist", { token: owner.accessToken })).data.products.map(product => product.id), [apple], "another customer cannot remove the owner's row");

  assert.equal((await request(`/customer-experience/wishlist/${apple}`, { token: owner.accessToken, method: "DELETE" })).response.status, 200);
  assert.equal((await request(`/customer-experience/wishlist/${apple}`, { token: owner.accessToken, method: "DELETE" })).response.status, 200, "remove is idempotent");
  assert.deepEqual((await request("/customer-experience/wishlist", { token: owner.accessToken })).data.products, []);
});
