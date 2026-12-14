const test = require("node:test");
const before = require("node:test").before;
const after = require("node:test").after;
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-m4-4-"));
process.env.NODE_ENV = "test";
process.env.ORDER_ADDRESS_ENCRYPTION_ACTIVE_KEY_VERSION = "1";
process.env.ORDER_ADDRESS_ENCRYPTION_KEY_V1 = "dd".repeat(32);
process.env.JWT_SECRET = "m4-4-isolated-test-secret-never-use-in-production-123";
process.env.DB_FILE = path.join(tempRoot, "isolated.sqlite");
process.env.UPLOAD_DIR = path.join(tempRoot, "uploads");
process.env.ENV_FILE = path.join(tempRoot, "missing.env");

const sharp = require("sharp");
const database = require("../db");
const { createApp } = require("../index");
const { all, get, run } = require("../sqlite");
const imageStorage = require("../productImageStorage");
let server;
let base;

before(async () => {
  await database.ready;
  const app = createApp({ database, secret: process.env.JWT_SECRET, allowedOrigins: ["http://localhost:5173"] });
  server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}/api`;
});

after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  await database.closeAsync().catch(() => {});
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

async function request(url, { token, method = "GET", body, form, headers: extraHeaders = {} } = {}) {
  const headers = { ...extraHeaders };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(`${base}${url}`, { method, headers, body: form || (body === undefined ? undefined : JSON.stringify(body)) });
  const data = response.status === 204 ? null : await response.json();
  return { response, data };
}

async function signup(name, password = "m4-4-test-password-123") {
  const email = `${crypto.randomUUID()}@example.test`;
  const result = await request("/auth/signup", { method: "POST", body: { name, email, password } });
  assert.equal(result.response.status, 201);
  return result.data;
}

async function makeFarmer(user) {
  await run(database, "UPDATE users SET role='farmer' WHERE id=?", [user.id]);
  await run(database, "INSERT INTO farmer_applications(user_id,status,farm_name,full_name) VALUES(?,'approved',?,?)", [user.id, `${user.name} Farm`, user.name]);
}

async function makeAdmin(user) {
  await run(database, "UPDATE users SET role='admin',is_admin=1 WHERE id=?", [user.id]);
}

async function uploadPng(token, productId) {
  const png = await sharp({ create: { width: 4, height: 4, channels: 4, background: { r: 40, g: 130, b: 50, alpha: 1 } } }).png().toBuffer();
  const form = new FormData();
  form.append("image", new Blob([png], { type: "image/png" }), "farm.png");
  form.append("rights_confirmed", "true");
  return request(`/products/mine/${productId}/images`, { token, method: "POST", form });
}

async function adminProduct(id, token) {
  const result = await request(`/admin/products/${id}`, { token });
  assert.equal(result.response.status, 200);
  return result.data.product;
}

async function approve(id, token) {
  const product = await adminProduct(id, token);
  return request(`/admin/products/${id}/approve`, { token, method: "POST", body: { content_version: product.content_version } });
}

test("approved public content changes return to moderation and preserve reviewable snapshots", async () => {
  const farmer = await signup("M4.4 Farmer");
  const otherFarmer = await signup("M4.4 Other Farmer");
  const customer = await signup("M4.4 Customer");
  const admin = await signup("M4.4 Admin");
  await makeFarmer(farmer.user);
  await makeFarmer(otherFarmer.user);
  await makeAdmin(admin.user);

  const created = await request("/products/farmer", {
    token: farmer.accessToken,
    method: "POST",
    body: { name: "M4.4 Carrots", description: "Fresh carrots", price: 30, unit: "kg", quantity: 5, location: "North field", available: true }
  });
  assert.equal(created.response.status, 201);
  const id = created.data.product.id;
  const firstImage = await uploadPng(farmer.accessToken, id);
  assert.equal(firstImage.response.status, 201);
  assert.equal((await approve(id, admin.accessToken)).response.status, 200);

  const staleReview = await adminProduct(id, admin.accessToken);
  const locationEdit = await request(`/products/mine/${id}`, { token: farmer.accessToken, method: "PATCH", body: { location: "South field" } });
  assert.equal(locationEdit.response.status, 200);
  assert.equal(locationEdit.data.product.approval_status, "pending");
  assert.equal((await request(`/products/${id}`)).response.status, 404);
  const staleDecision = await request(`/admin/products/${id}/approve`, { token: admin.accessToken, method: "POST", body: { content_version: staleReview.content_version } });
  assert.equal(staleDecision.response.status, 409);
  const afterLocation = await adminProduct(id, admin.accessToken);
  assert.equal(afterLocation.location, "South field");
  let events = await request(`/admin/products/${id}/history`, { token: admin.accessToken });
  const locationSnapshot = events.data.history.find(event => event.event_type === "content_edit");
  assert.equal(locationSnapshot.content_snapshot.location, "South field");
  assert.equal((await approve(id, admin.accessToken)).response.status, 200);

  const secondImage = await uploadPng(farmer.accessToken, id);
  assert.equal(secondImage.response.status, 201);
  assert.equal((await request(`/products/${id}`)).response.status, 404);
  events = await request(`/admin/products/${id}/history`, { token: admin.accessToken });
  const addedSnapshot = events.data.history.find(event => event.event_type === "image_added");
  assert.equal(addedSnapshot.content_snapshot.images.length, 2);
  assert.equal((await approve(id, admin.accessToken)).response.status, 200);

  const beforePrimary = await adminProduct(id, admin.accessToken);
  const primary = await request(`/products/mine/${id}/images/${secondImage.data.image.id}/primary`, { token: farmer.accessToken, method: "PATCH", body: {} });
  assert.equal(primary.response.status, 200);
  assert.equal((await get(database, "SELECT approval_status,primary_image_id FROM products WHERE id=?", [id])).approval_status, "pending");
  assert.notEqual((await get(database, "SELECT primary_image_id FROM products WHERE id=?", [id])).primary_image_id, beforePrimary.images[0].id);
  assert.equal((await request(`/products/${id}`)).response.status, 404);
  events = await request(`/admin/products/${id}/history`, { token: admin.accessToken });
  assert.ok(events.data.history.some(event => event.event_type === "primary_image_changed" && event.content_snapshot.primary_image_id === secondImage.data.image.id));
  assert.equal((await approve(id, admin.accessToken)).response.status, 200);

  const removed = await request(`/products/mine/${id}/images/${firstImage.data.image.id}`, { token: farmer.accessToken, method: "DELETE" });
  assert.equal(removed.response.status, 204);
  assert.equal((await request(`/products/${id}`)).response.status, 404);
  assert.equal(fs.existsSync(path.join(imageStorage.storageDirectory(), firstImage.data.image.url.split("/").pop())), false);
  events = await request(`/admin/products/${id}/history`, { token: admin.accessToken });
  const removedSnapshot = events.data.history.find(event => event.event_type === "image_removed");
  assert.equal(removedSnapshot.content_snapshot.images.length, 1);
  assert.equal((await approve(id, admin.accessToken)).response.status, 200);

  const ownership = await request(`/products/mine/${id}/images/${secondImage.data.image.id}/primary`, { token: otherFarmer.accessToken, method: "PATCH", body: {} });
  assert.equal(ownership.response.status, 404);
  const customerMutation = await request(`/products/mine/${id}`, { token: customer.accessToken, method: "PATCH", body: { location: "Customer field" } });
  assert.equal(customerMutation.response.status, 403);

  const again = await request(`/products/mine/${id}`, { token: farmer.accessToken, method: "PATCH", body: { location: "East field" } });
  assert.equal(again.response.status, 200);
  assert.equal(again.data.product.approval_status, "pending");
  assert.equal((await request(`/products/${id}`)).response.status, 404);
  assert.equal((await get(database, "PRAGMA integrity_check")).integrity_check, "ok");
  assert.equal((await all(database, "PRAGMA foreign_key_check")).length, 0);
});

test("legacy inventory is explicit, enforced in checkout, and idempotent across retries", async () => {
  const customer = await signup("Inventory Customer");
  const admin = await signup("Inventory Admin");
  await makeAdmin(admin.user);
  const defaultCategory = await get(database, "SELECT id FROM product_categories WHERE active=1 AND parent_id IS NULL ORDER BY id LIMIT 1");
  const created = await run(database, "INSERT INTO products(name,description,price,price_minor,location,quantity,available,approval_status,category_id,updated_at) VALUES('Legacy Beans','Existing catalog item',25,2500,'Old market',0,1,'approved',?,CURRENT_TIMESTAMP)", [defaultCategory.id]);
  const id = created.lastID;
  const ordersBefore = (await get(database, "SELECT COUNT(*) AS n FROM orders")).n;
  const address = { name: "Test Buyer", phone: "+91 98765 43210", street: "12 Market Road", city: "Mysuru", pincode: "570001" };
  assert.equal((await request(`/products/${id}`)).response.status, 404);
  assert.equal((await request(`/orders`, { token: customer.accessToken, method: "POST", body: { address, items: [{ productId: id, quantity: 1 }] } })).response.status, 400);

  const unsafeSet = await request(`/admin/products/${id}/legacy-inventory`, { token: customer.accessToken, method: "PATCH", body: { quantity: 7 } });
  assert.equal(unsafeSet.response.status, 403);
  const set = await request(`/admin/products/${id}/legacy-inventory`, { token: admin.accessToken, method: "PATCH", body: { quantity: 2 } });
  assert.equal(set.response.status, 200);
  assert.equal((await get(database, "SELECT owner_user_id,quantity,available FROM products WHERE id=?", [id])).owner_user_id, null);
  assert.equal((await get(database, "SELECT quantity,available FROM products WHERE id=?", [id])).quantity, 2);
  assert.ok((await request("/products?limit=100")).data.products.some(product => product.id === id));

  const key = "legacy-order-attempt-1";
  const sendWithKey = async (payload, idempotencyKey) => request("/orders", { token: customer.accessToken, method: "POST", body: payload, headers: { "Idempotency-Key": idempotencyKey } });
  const payload = { address, items: [{ productId: id, quantity: 1 }] };
  const placed = await sendWithKey(payload, key);
  assert.equal(placed.response.status, 201);
  const replay = await sendWithKey(payload, key);
  assert.equal(replay.response.status, 200);
  assert.equal(replay.data.replayed, true);
  assert.equal(replay.data.order.id, placed.data.order.id);
  assert.equal((await sendWithKey({ address: { ...address, city: "Hassan" }, items: payload.items }, key)).response.status, 409);
  assert.equal((await sendWithKey({ address, items: [{ productId: id, quantity: 2 }] }, key)).response.status, 409);
  assert.equal((await get(database, "SELECT quantity FROM products WHERE id=?", [id])).quantity, 1);

  const finalOrder = await sendWithKey(payload, "legacy-order-attempt-2");
  assert.equal(finalOrder.response.status, 201);
  const depleted = await get(database, "SELECT quantity,available FROM products WHERE id=?", [id]);
  assert.deepEqual(depleted, { quantity: 0, available: 0 });
  assert.equal((await request(`/products/${id}`)).response.status, 404);
  assert.equal((await sendWithKey(payload, "legacy-order-attempt-3")).response.status, 400);
  assert.equal((await get(database, "SELECT COUNT(*) AS n FROM orders")).n, ordersBefore + 2);
  assert.equal((await get(database, "SELECT previous_quantity,new_quantity FROM legacy_inventory_events WHERE product_id=?", [id])).new_quantity, 2);
  const history = await request(`/admin/products/${id}/history`, { token: admin.accessToken });
  assert.ok(history.data.history.some(event => event.event_type === "legacy_inventory" && event.previous_status === "0" && event.new_status === "2"));
});

test("missing product image responses are non-cacheable too", async () => {
  const key = `${crypto.randomUUID()}.jpg`;
  const response = await fetch(`${base}/product-images/${key}`);
  assert.equal(response.status, 404);
  assert.equal(response.headers.get("cache-control"), "no-store");
});
