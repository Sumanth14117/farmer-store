const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const sharp = require("sharp");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-m4-hardening-"));
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "m4-hardening-test-secret-never-use-in-production-123";
process.env.DB_FILE = path.join(root, "test.sqlite");
process.env.UPLOAD_DIR = path.join(root, "uploads");
process.env.ENV_FILE = path.join(root, "absent.env");
process.env.UPLOAD_MAX_BYTES_PER_FARMER = "40000";
process.env.UPLOAD_MAX_UPLOADS_PER_HOUR = "4";
process.env.UPLOAD_MIN_FREE_BYTES = "0";
process.env.HEALTH_TIMEOUT_MS = "2000";

const db = require("../db");
const { createApp } = require("../index");
const { run, get, all } = require("../sqlite");
const imageStorage = require("../productImageStorage");

let server, base, customer, farmer, other, admin, productId;
let concurrent, diskUser, concurrentProductId;

async function request(url, { token, method = "GET", body, form } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(`${base}${url}`, { method, headers, body: form || (body === undefined ? undefined : JSON.stringify(body)) });
  const data = response.status === 204 ? null : await response.json();
  return { response, data };
}
async function signup(name, email) {
  const result = await request("/auth/signup", { method: "POST", body: { name, email, password: "hardening-password-123" } });
  assert.equal(result.response.status, 201);
  return result.data;
}
function uploadForm(buffer, type = "image/jpeg", filename = "photo.jpg") {
  const form = new FormData();
  form.append("image", new Blob([buffer], { type }), filename);
  form.append("rights_confirmed", "true");
  return form;
}
function storedFiles() {
  try { return fs.readdirSync(imageStorage.storageDirectory()).length; } catch { return 0; }
}

// Moderation decisions require the current content version, read from the admin detail
// endpoint at decision time so the decision always targets the content just reviewed.
async function moderationVersion(id) {
  const detail = await request(`/admin/products/${id}`, { token: admin.accessToken });
  assert.equal(detail.response.status, 200);
  assert.match(detail.data.product.content_version, /^[0-9a-f]{64}$/);
  return detail.data.product.content_version;
}
async function moderate(id, action, extra = {}) {
  return request(`/admin/products/${id}/${action}`, { token: admin.accessToken, method: "POST", body: { ...extra, content_version: await moderationVersion(id) } });
}

before(async () => {
  await db.ready;
  const app = createApp({ database: db, secret: process.env.JWT_SECRET, allowedOrigins: ["http://localhost:5173"] });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}/api`;

  customer = await signup("Hardening Customer", "hardening-customer@example.test");
  farmer = await signup("Hardening Farmer", "hardening-farmer@example.test");
  other = await signup("Hardening Other", "hardening-other@example.test");
  admin = await signup("Hardening Admin", "hardening-admin@example.test");
  concurrent = await signup("Hardening Concurrent", "hardening-concurrent@example.test");
  diskUser = await signup("Hardening Disk", "hardening-disk@example.test");
  await run(db, "UPDATE users SET role='farmer' WHERE id IN (?, ?, ?, ?)", [farmer.user.id, other.user.id, concurrent.user.id, diskUser.user.id]);
  await run(db, "UPDATE users SET role='admin',is_admin=1 WHERE id=?", [admin.user.id]);
  await run(db, "INSERT INTO farmer_applications(user_id,status,farm_name,full_name) VALUES(?,'approved','Hardening Farm','Hardening Farmer')", [farmer.user.id]);
  await run(db, "INSERT INTO farmer_applications(user_id,status,farm_name,full_name) VALUES(?,'approved','Other Farm','Hardening Other')", [other.user.id]);
  await run(db, "INSERT INTO farmer_applications(user_id,status,farm_name,full_name) VALUES(?,'approved','Concurrent Farm','Hardening Concurrent')", [concurrent.user.id]);
  await run(db, "INSERT INTO farmer_applications(user_id,status,farm_name,full_name) VALUES(?,'approved','Disk Farm','Hardening Disk')", [diskUser.user.id]);
  const concurrentProduct = await request("/products/farmer", { token: concurrent.accessToken, method: "POST", body: { name: "Concurrent Produce", description: "Parallel upload target", price: 12, unit: "kg", quantity: 3, available: true, location: "Farm" } });
  assert.equal(concurrentProduct.response.status, 201);
  concurrentProductId = concurrentProduct.data.product.id;

  const created = await request("/products/farmer", {
    token: farmer.accessToken, method: "POST",
    body: { name: "Hardening Produce", description: "Fresh produce", price: 30, unit: "kg", quantity: 5, available: true, location: "Farm" }
  });
  assert.equal(created.response.status, 201);
  productId = created.data.product.id;
  assert.equal((await moderate(productId, "approve")).response.status, 200);
});

test("legacy admin product creation is retired and cannot create ownerless stock", async () => {
  const before = (await get(db, "SELECT COUNT(*) AS n FROM products")).n;
  const attempt = await request("/products", { token: admin.accessToken, method: "POST", body: { name: "Legacy Retired Product", price: 10 } });
  assert.equal(attempt.response.status, 410);
  assert.match(attempt.data.error, /retired/i);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM products")).n, before);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM products WHERE name='Legacy Retired Product'")).n, 0);
  const ownerless = await get(db, "SELECT COUNT(*) AS n FROM products WHERE owner_user_id IS NULL");
  assert.equal(ownerless.n, 0);
  assert.equal((await request("/products", { token: customer.accessToken, method: "POST", body: { name: "Customer Attempt", price: 10 } })).response.status, 403);
});

test("concurrent uploads cannot bypass the per-farmer storage quota", async () => {
  const noise = () => sharp(crypto.randomBytes(200 * 200 * 3), { raw: { width: 200, height: 200, channels: 3 } }).jpeg({ quality: 90 }).toBuffer();
  const images = await Promise.all([noise(), noise(), noise()]);
  const before = storedFiles();
  const statuses = await Promise.all(images.map(async (buffer) => (await request(`/products/mine/${concurrentProductId}/images`, { token: concurrent.accessToken, method: "POST", form: uploadForm(buffer) })).response.status));

  const successes = statuses.filter((status) => status === 201).length;
  const quotaFailures = statuses.filter((status) => status === 409).length;
  assert.ok(successes >= 1, `expected at least one accepted upload, received ${statuses.join(",")}`);
  assert.ok(quotaFailures >= 1, `expected the quota to reject an overlapping upload, received ${statuses.join(",")}`);
  assert.equal(statuses.every((status) => status === 201 || status === 409), true);

  const [stored] = await all(db, "SELECT COALESCE(SUM(file_size),0) AS bytes, COUNT(*) AS images FROM product_images WHERE product_id=?", [concurrentProductId]);
  assert.ok(Number(stored.bytes) <= 40000, `stored bytes must remain within the configured quota: ${JSON.stringify({ statuses, stored })}`);
  assert.equal(Number(stored.images), successes);
  assert.equal(storedFiles() - before, successes);
});

test("upload endpoints reject unauthenticated and non-farmer callers", async () => {
  const image = await sharp({ create: { width: 10, height: 10, channels: 3, background: "#654321" } }).jpeg().toBuffer();
  const anonymous = await request(`/products/mine/${productId}/images`, { method: "POST", form: uploadForm(image) });
  assert.equal(anonymous.response.status, 401);
  const customerAttempt = await request(`/products/mine/${productId}/images`, { token: customer.accessToken, method: "POST", form: uploadForm(image) });
  assert.equal(customerAttempt.response.status, 403);
  const foreign = await request(`/products/mine/${productId}/images`, { token: other.accessToken, method: "POST", form: uploadForm(image) });
  assert.equal(foreign.response.status, 404);
});

test("a full disk fails the upload safely with 507 and leaves no file behind", async () => {
  const fsp = require("node:fs/promises");
  const original = fsp.statfs;
  const before = storedFiles();
  fsp.statfs = async () => ({ bavail: 1, bsize: 1, blocks: 1, bfree: 1 });
  try {
    const image = await sharp({ create: { width: 40, height: 40, channels: 3, background: "#abcdef" } }).jpeg().toBuffer();
    const response = await request(`/products/mine/${concurrentProductId}/images`, { token: diskUser.accessToken, method: "POST", form: uploadForm(image) });
    assert.equal(response.response.status, 404, "a farmer cannot upload to another farmer's product");
    const own = await request("/products/farmer", { token: diskUser.accessToken, method: "POST", body: { name: "Disk Probe", description: "Disk guard target", price: 9, unit: "kg", quantity: 1, available: true, location: "Farm" } });
    assert.equal(own.response.status, 201);
    const upload = await request(`/products/mine/${own.data.product.id}/images`, { token: diskUser.accessToken, method: "POST", form: uploadForm(image) });
    assert.equal(upload.response.status, 507);
    assert.match(upload.data.error, /storage/i);
    assert.equal(storedFiles(), before);
  } finally {
    fsp.statfs = original;
  }
});

test("uploaded images have metadata stripped while content is preserved", async () => {
  const original = await sharp({ create: { width: 80, height: 60, channels: 3, background: "#2e7d32" } })
    .jpeg().withMetadata({ orientation: 1, exif: { IFD0: { Copyright: "audit-test", Software: "hardening-probe" } } }).toBuffer();
  assert.ok((await sharp(original).metadata()).exif);

  const upload = await request(`/products/mine/${productId}/images`, { token: farmer.accessToken, method: "POST", form: uploadForm(original, "image/jpeg", "private-original-name.jpg") });
  assert.equal(upload.response.status, 201);
  assert.equal(upload.data.image.original_name, undefined);
  assert.equal(upload.data.image.mime_type, "image/jpeg");

  const served = await fetch(`${base.replace(/\/api$/, "")}${upload.data.image.url}`, { headers: { Authorization: `Bearer ${farmer.accessToken}` } });
  assert.equal(served.status, 200);
  const stored = Buffer.from(await served.arrayBuffer());
  const metadata = await sharp(stored).metadata();
  assert.equal(metadata.format, "jpeg");
  assert.equal(metadata.width, 80);
  assert.equal(metadata.height, 60);
  assert.equal(metadata.exif, undefined);
  const text = stored.toString("latin1");
  assert.equal(text.includes("hardening-probe"), false);
  assert.equal(text.includes("audit-test"), false);
});

test("upload failures leave no files, quota is enforced, and rate limiting responds with 429", async () => {
  const before = storedFiles();
  const invalid = await request(`/products/mine/${productId}/images`, { token: farmer.accessToken, method: "POST", form: uploadForm(Buffer.from("<svg><script>alert(1)</script></svg>\u0000"), "image/jpeg", "fake.jpg") });
  assert.equal(invalid.response.status, 400);
  assert.equal(storedFiles(), before);

  await run(db, "INSERT INTO product_images(product_id,storage_key,original_name,mime_type,file_size,sort_order) VALUES(?,?,?,?,?,0)", [productId, `${crypto.randomUUID()}.jpg`, "seeded.jpg", "image/jpeg", 50000]);
  const valid = await sharp({ create: { width: 20, height: 20, channels: 3, background: "#123456" } }).jpeg().toBuffer();

  const overQuota = await request(`/products/mine/${productId}/images`, { token: farmer.accessToken, method: "POST", form: uploadForm(valid) });
  assert.equal(overQuota.response.status, 409);
  assert.match(overQuota.data.error, /quota/i);

  const secondQuota = await request(`/products/mine/${productId}/images`, { token: farmer.accessToken, method: "POST", form: uploadForm(valid) });
  assert.equal(secondQuota.response.status, 409);

  const limited = await request(`/products/mine/${productId}/images`, { token: farmer.accessToken, method: "POST", form: uploadForm(valid) });
  assert.equal(limited.response.status, 429);
  assert.ok(Number(limited.response.headers.get("retry-after")) >= 1);

  assert.equal((await request(`/products/mine/${productId}/images`, { token: other.accessToken, method: "POST", form: uploadForm(valid) })).response.status, 404);
});

test("rejected products can be resubmitted with an immutable audit event", async () => {
  assert.equal((await moderate(productId, "reject", { reason: "Please improve the harvest details." })).response.status, 200);
  const edited = await request(`/products/mine/${productId}`, { token: farmer.accessToken, method: "PATCH", body: { description: "Clearer harvest and storage details after feedback" } });
  assert.equal(edited.response.status, 200);
  assert.equal(edited.data.product.approval_status, "rejected", "editing a rejected product must not silently resubmit it");
  assert.match(edited.data.product.moderation_reason, /harvest details/);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM product_moderation_history WHERE product_id=?", [productId])).n, 2, "editing must not append or remove moderation history");
  assert.equal((await request(`/products/mine/${productId}/resubmit`, { token: other.accessToken, method: "POST" })).response.status, 404);
  assert.equal((await request(`/products/mine/${productId}/resubmit`, { token: customer.accessToken, method: "POST" })).response.status, 403);

  const resubmitted = await request(`/products/mine/${productId}/resubmit`, { token: farmer.accessToken, method: "POST" });
  assert.equal(resubmitted.response.status, 200);
  assert.equal(resubmitted.data.product.approval_status, "pending");
  assert.equal(resubmitted.data.product.moderation_reason, null);

  const history = await request(`/admin/products/${productId}/history`, { token: admin.accessToken });
  assert.equal(history.response.status, 200);
  const resubmission = history.data.history.find((entry) => String(entry.reason || "").includes("Resubmitted"));
  assert.ok(resubmission, "resubmission event is visible in moderation history");
  assert.equal(resubmission.previous_status, "rejected");
  assert.equal(resubmission.new_status, "pending");
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM product_submission_events WHERE product_id=?", [productId])).n, 1);
  await assert.rejects(run(db, "UPDATE product_submission_events SET new_status='approved' WHERE product_id=?", [productId]));
  await assert.rejects(run(db, "DELETE FROM product_submission_events WHERE product_id=?", [productId]));

  assert.equal((await request(`/products/mine/${productId}/resubmit`, { token: farmer.accessToken, method: "POST" })).response.status, 409);
  assert.equal((await moderate(productId, "approve")).response.status, 200);
  assert.equal((await request(`/products/mine/${productId}/resubmit`, { token: farmer.accessToken, method: "POST" })).response.status, 409);
});

test("products with moderation history are archived instead of erased", async () => {
  const created = await request("/products/farmer", { token: other.accessToken, method: "POST", body: { name: "Archive Probe", description: "Archival target", price: 15, unit: "kg", quantity: 2, available: true, location: "Farm" } });
  assert.equal(created.response.status, 201);
  const id = created.data.product.id;
  assert.equal((await moderate(id, "approve")).response.status, 200);
  assert.equal((await moderate(id, "reject", { reason: "Archive probe rejection reason." })).response.status, 200);
  const historyBefore = (await get(db, "SELECT COUNT(*) AS n FROM product_moderation_history WHERE product_id=?", [id])).n;

  const removed = await request(`/products/mine/${id}`, { token: other.accessToken, method: "DELETE" });
  assert.equal(removed.response.status, 200);
  assert.equal(removed.data.archived, true);
  assert.match(removed.data.message, /preserved/i);

  const row = await get(db, "SELECT archived_at,available FROM products WHERE id=?", [id]);
  assert.ok(row.archived_at, "the product row must be archived, not erased");
  assert.equal(row.available, 0);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM product_moderation_history WHERE product_id=?", [id])).n, historyBefore, "moderation history must be preserved");

  const mine = await request("/products/mine", { token: other.accessToken });
  assert.equal(mine.data.products.some((product) => product.id === id), false);
  assert.equal(mine.data.summary.total, 0);
  assert.equal((await request(`/products/${id}`)).response.status, 404);
  const queue = await request("/admin/products?limit=100", { token: admin.accessToken });
  assert.equal(queue.data.products.some((product) => product.id === id), false);
  const history = await request(`/admin/products/${id}/history`, { token: admin.accessToken });
  assert.equal(history.response.status, 200);
  assert.ok(history.data.history.length >= historyBefore);
  assert.equal((await request(`/products/mine/${id}`, { token: other.accessToken, method: "DELETE" })).response.status, 404);
});

test("image helpers reject malformed content, decompression bombs and full disks", async () => {
  const validJpeg = await sharp({ create: { width: 12, height: 12, channels: 3, background: "#334455" } }).jpeg().toBuffer();
  await assert.rejects(imageStorage.normaliseImage(validJpeg, "image/png"), (error) => error.code === "INVALID_IMAGE");
  await assert.rejects(imageStorage.normaliseImage(Buffer.from("<svg><script/></svg>"), "image/jpeg"), (error) => error.code === "INVALID_IMAGE");
  const huge = await sharp({ create: { width: 10, height: 10, channels: 3, background: "#ffffff" } }).jpeg().toBuffer();
  await assert.rejects(imageStorage.ensureFreeSpace(imageStorage.storageDirectory(), Number.MAX_SAFE_INTEGER, 1), (error) => error.code === "DISK_FULL");
  assert.equal(imageStorage.detectImage(huge), "image/jpeg");

  const zlib = require("node:zlib");
  const chunk = (type, data) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(body) >>> 0);
    return Buffer.concat([length, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(30000, 0);
  ihdr.writeUInt32BE(30000, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const bomb = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(Buffer.alloc(64))),
    chunk("IEND", Buffer.alloc(0))
  ]);
  assert.equal(imageStorage.detectImage(bomb), "image/png", "the crafted file has a valid signature");
  await assert.rejects(imageStorage.normaliseImage(bomb, "image/png"), (error) => error.code === "INVALID_IMAGE", "images above the pixel limit must be rejected before decoding");
  assert.equal(imageStorage.detectImage(bomb.subarray(0, 40)), null, "truncated images must not be detected as valid");
  assert.equal(imageStorage.detectImage(Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBPX"), Buffer.alloc(8)])), null);
});

test("health endpoint verifies the database and fails safely when it is unusable", async () => {
  const healthy = await fetch(`${base.replace(/\/api$/, "")}/health`);
  assert.equal(healthy.status, 200);
  assert.equal((await healthy.json()).ok, true);

  await db.closeAsync();
  const unhealthy = await fetch(`${base.replace(/\/api$/, "")}/health`);
  assert.equal(unhealthy.status, 503);
  const body = await unhealthy.json();
  assert.equal(body.ok, false);
  assert.equal(body.error, "Service unavailable");
  assert.equal(JSON.stringify(body).includes("sqlite"), false);
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  await db.closeAsync().catch(() => {});
  fs.rmSync(root, { recursive: true, force: true });
});
