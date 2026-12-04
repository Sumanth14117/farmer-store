const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-gallery-"));
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "gallery-test-secret-never-use-in-production-123456";
process.env.DB_FILE = path.join(root, "gallery.sqlite");
process.env.UPLOAD_DIR = path.join(root, "uploads");
process.env.ENV_FILE = path.join(root, "absent.env");

const db = require("../db");
const { createApp } = require("../index");
const { run, get } = require("../sqlite");

let server, base, farmer, admin, categoryId;

async function request(url, { token, method = "GET", body } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(`${base}${url}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { response, data: await response.json() };
}

async function moderate(id, action) {
  const detail = await request(`/admin/products/${id}`, { token: admin.accessToken });
  assert.equal(detail.response.status, 200);
  return request(`/admin/products/${id}/${action}`, { token: admin.accessToken, method: "POST", body: { content_version: detail.data.product.content_version } });
}

async function approvedProduct(name) {
  const created = await request("/products/farmer", {
    token: farmer.accessToken, method: "POST",
    body: { name, description: `${name} for gallery verification`, price: 20, unit: "kg", quantity: 4, available: true, location: "Farm" },
  });
  assert.equal(created.response.status, 201);
  const id = created.data.product.id;
  await run(db, "UPDATE products SET category_id=? WHERE id=?", [categoryId, id]);
  assert.equal((await moderate(id, "approve")).response.status, 200);
  return id;
}

async function addImage(productId, rightsStatus = "admin_verified") {
  const key = `${crypto.randomUUID()}.jpg`;
  const result = await run(db, "INSERT INTO product_images(product_id,storage_key,original_name,mime_type,file_size,sort_order,source_type,rights_status) VALUES(?,?,?,?,?,0,'legacy',?)", [productId, key, "photo.jpg", "image/jpeg", 4096, rightsStatus]);
  fs.mkdirSync(process.env.UPLOAD_DIR, { recursive: true });
  fs.writeFileSync(path.join(process.env.UPLOAD_DIR, key), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  return { id: Number(result.lastID), key };
}

before(async () => {
  await db.ready;
  const app = createApp({ database: db, secret: process.env.JWT_SECRET, allowedOrigins: ["http://localhost:5173"] });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}/api`;
  farmer = (await request("/auth/signup", { method: "POST", body: { name: "Gallery Farmer", email: "gallery-farmer@example.test", password: "gallery-password-123" } })).data;
  admin = (await request("/auth/signup", { method: "POST", body: { name: "Gallery Admin", email: "gallery-admin@example.test", password: "gallery-password-123" } })).data;
  await run(db, "UPDATE users SET role='farmer' WHERE id=?", [farmer.user.id]);
  await run(db, "UPDATE users SET role='admin',is_admin=1 WHERE id=?", [admin.user.id]);
  await run(db, "INSERT INTO farmer_applications(user_id,status,farm_name,full_name) VALUES(?,'approved','Gallery Farm','Gallery Farmer')", [farmer.user.id]);
  categoryId = (await get(db, "SELECT id FROM product_categories WHERE active=1 ORDER BY id LIMIT 1")).id;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await db.closeAsync().catch(() => {});
  fs.rmSync(root, { recursive: true, force: true });
});

test("the product detail gallery shows the current primary image only", async () => {
  const productId = await approvedProduct("Gallery Produce");
  const superseded = await addImage(productId);
  const current = await addImage(productId);
  await run(db, "UPDATE products SET primary_image_id=? WHERE id=?", [current.id, productId]);
  await run(db, "INSERT INTO image_rights_events(product_image_id,actor_user_id,action,before_json,after_json) VALUES(?,?,'admin_reviewed',NULL,?)",
    [current.id, admin.user.id, JSON.stringify({ rights_status: "admin_verified" })]);
  await run(db, "INSERT INTO image_rights_events(product_image_id,actor_user_id,action,before_json,after_json) VALUES(?,?,'admin_reviewed',?,?)",
    [superseded.id, admin.user.id, JSON.stringify({ rights_status: "admin_verified", storage_key: superseded.key }),
      JSON.stringify({ superseded: true, superseded_by_product_image_id: current.id, storage_key_retained: superseded.key })]);

  const detail = await request(`/products/${productId}`);
  assert.equal(detail.response.status, 200);
  const images = detail.data.product.images;
  assert.equal(images.length, 1, "a superseded photograph must not appear in the active gallery");
  assert.equal(images[0].id, current.id);
  assert.equal(images[0].storage_key, current.key);
  assert.match(images[0].storage_key, /\.jpg$/, "the real .jpg storage key is returned unchanged");
  assert.equal(images.some((image) => image.id === superseded.id), false);

  const imageResponse = await fetch(`${base}/product-images/${current.key}`);
  assert.equal(imageResponse.status, 200, "the .jpg storage key must reach the public image route");
  assert.equal(imageResponse.headers.get("content-type"), "image/jpeg");
  assert.ok((await imageResponse.arrayBuffer()).byteLength > 0);

  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM product_images WHERE product_id=?", [productId])).n, 2, "historical image rows are retained");
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM image_rights_events WHERE product_image_id IN (?,?)", [superseded.id, current.id])).n, 2, "rights events are retained");
});

test("products with several current approved photographs keep their gallery", async () => {
  const productId = await approvedProduct("Gallery Multi");
  const first = await addImage(productId);
  const second = await addImage(productId);
  await run(db, "UPDATE products SET primary_image_id=? WHERE id=?", [second.id, productId]);
  const detail = await request(`/products/${productId}`);
  assert.equal(detail.response.status, 200);
  assert.deepEqual(detail.data.product.images.map((image) => image.id).sort((a, b) => a - b), [first.id, second.id]);
});

test("rejected photographs never reach the active gallery", async () => {
  const productId = await approvedProduct("Gallery Rejected");
  const current = await addImage(productId);
  const rejected = await addImage(productId, "rejected");
  await run(db, "UPDATE products SET primary_image_id=? WHERE id=?", [current.id, productId]);
  const detail = await request(`/products/${productId}`);
  assert.equal(detail.response.status, 200);
  assert.deepEqual(detail.data.product.images.map((image) => image.id), [current.id]);
  assert.equal(detail.data.product.images.some((image) => image.id === rejected.id), false);
});
