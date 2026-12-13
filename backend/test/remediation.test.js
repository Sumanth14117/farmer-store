const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const sharp = require("sharp");
const { spawnSync } = require("node:child_process");
const imageStorage = require("../productImageStorage");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-m4-remediation-"));
process.env.NODE_ENV = "test";
process.env.ORDER_ADDRESS_ENCRYPTION_ACTIVE_KEY_VERSION = "1";
process.env.ORDER_ADDRESS_ENCRYPTION_KEY_V1 = "dd".repeat(32);
process.env.JWT_SECRET = "m4-remediation-test-secret-never-use-in-production-123";
process.env.DB_FILE = path.join(root, "test.sqlite");
process.env.UPLOAD_DIR = path.join(root, "uploads");
process.env.ENV_FILE = path.join(root, "absent.env");
process.env.UPLOAD_MIN_FREE_BYTES = "0";

const db = require("../db");
const { createApp } = require("../index");
const { run, get, all, transaction, observeTransactionEnqueues } = require("../sqlite");

let server, base;
let customer, farmer, other, admin;
let productId, archivedId;
let defaultCategoryId;

async function request(url, { token, method = "GET", body, form } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(`${base}${url}`, { method, headers, body: form || (body === undefined ? undefined : JSON.stringify(body)) });
  const data = response.status === 204 ? null : await response.json();
  return { response, data };
}
async function signup(name, email) {
  const result = await request("/auth/signup", { method: "POST", body: { name, email, password: "remediation-password-123" } });
  assert.equal(result.response.status, 201);
  return result.data;
}
async function makeFarmer(user) {
  await run(db, "UPDATE users SET role='farmer' WHERE id=?", [user.user.id]);
  await run(db, "INSERT INTO farmer_applications(user_id,status,farm_name,full_name) VALUES(?,'approved','Remediation Farm','Remediation Farmer')", [user.user.id]);
}
async function makeAdmin(user) {
  await run(db, "UPDATE users SET role='admin',is_admin=1 WHERE id=?", [user.user.id]);
}

function withTimeout(promise, message, ms = 5000) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); })])
    .finally(() => clearTimeout(timer));
}

async function createProduct(token, overrides = {}) {
  const body = { name: "Remediation Produce", description: "Freshly harvested", price: 30, unit: "kg", quantity: 5, available: true, location: "Farm", category_id: defaultCategoryId };
  Object.assign(body, overrides);
  const result = await request("/products/farmer", { token, method: "POST", body });
  assert.equal(result.response.status, 201);
  return result.data.product.id;
}

// Moderation decisions are content-version guarded: the version is read from the admin
// detail endpoint at the moment of the decision, so a test that has just edited a product
// always submits the version of the content it is actually moderating.
async function moderationVersion(id) {
  const detail = await request(`/admin/products/${id}`, { token: admin.accessToken });
  assert.equal(detail.response.status, 200);
  assert.match(detail.data.product.content_version, /^[0-9a-f]{64}$/);
  return detail.data.product.content_version;
}
async function moderate(id, action, extra = {}) {
  return request(`/admin/products/${id}/${action}`, { token: admin.accessToken, method: "POST", body: { ...extra, content_version: await moderationVersion(id) } });
}

// Reviews require a paid, confirmed purchase since the M1.1.3 order lifecycle: review tests
// place a real order through the public checkout API, then apply the same trusted state a
// verified provider callback would (the payment seam is server-internal, not an HTTP route).
async function orderProduct(token, productId, quantity = 1) {
  const result = await request("/orders", { token, method: "POST", body: { items: [{ productId, quantity }], address: { name: "Remediation Customer", phone: "+91 98765 43210", street: "1 Review Road", city: "Mysuru", pincode: "570001" } } });
  assert.equal(result.response.status, 201);
  await run(db, "UPDATE orders SET status='confirmed', payment_status='paid', paid_at=CURRENT_TIMESTAMP, inventory_reserved=0, reservation_expires_at=NULL WHERE id=?", [result.data.order.id]);
  return result.data.order.id;
}

before(async () => {
  await db.ready;
  defaultCategoryId = (await get(db, "SELECT id FROM product_categories WHERE active=1 AND parent_id IS NULL ORDER BY id LIMIT 1")).id;
  const app = createApp({ database: db, secret: process.env.JWT_SECRET, allowedOrigins: ["http://localhost:5173"] });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}/api`;

  customer = await signup("Remediation Customer", "rem-customer@example.test");
  farmer = await signup("Remediation Farmer", "rem-farmer@example.test");
  other = await signup("Remediation Other", "rem-other@example.test");
  admin = await signup("Remediation Admin", "rem-admin@example.test");
  await makeFarmer(farmer);
  await makeFarmer(other);
  await makeAdmin(admin);

  productId = await createProduct(farmer.accessToken);
  assert.equal((await moderate(productId, "approve")).response.status, 200);
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  await db.closeAsync().catch(() => {});
  fs.rmSync(root, { recursive: true, force: true });
});

test("F-02: transaction observer is test-only and cannot change transaction outcomes", async () => {
  const modulePath = require.resolve("../sqlite");
  const child = spawnSync(process.execPath, ["-e", `const api=require(${JSON.stringify(modulePath)});process.stdout.write(String(Object.hasOwn(api,"observeTransactionEnqueues")))`], {
    encoding: "utf8", env: { ...process.env, NODE_ENV: "production" }
  });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout, "false", "production runtime must not export observer registration");

  await run(db, "CREATE TABLE IF NOT EXISTS transaction_observer_probe(value INTEGER)");
  const stop = observeTransactionEnqueues(db, () => { throw new Error("controlled observer exception"); });
  try {
    const inserted = await transaction(db, () => run(db, "INSERT INTO transaction_observer_probe(value) VALUES(1)"));
    assert.equal(inserted.changes, 1);
  } finally { stop(); }
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM transaction_observer_probe")).n, 1);
});

// ---------- F-01 ----------
test("F-01: an approved product cannot receive unreviewed farmer changes", async () => {
  const editedName = "Remediation Produce (edited)";
  const result = await request(`/products/mine/${productId}`, { token: farmer.accessToken, method: "PATCH", body: { name: editedName } });
  assert.equal(result.response.status, 200);
  assert.equal(result.data.product.approval_status, "pending", "an approved listing must return to review after a content edit");
  assert.equal(result.data.product.moderation_reason, null);
  assert.equal((await request(`/products/${productId}`)).response.status, 404, "edited listing must disappear from the public detail");
  assert.equal((await request("/products?limit=100")).data.products.some((product) => product.id === productId), false, "edited listing must leave the marketplace");
  const history = await request(`/admin/products/${productId}/history`, { token: admin.accessToken });
  assert.equal(history.response.status, 200);
  assert.equal(history.data.history.filter((entry) => entry.new_status === "rejected").length, 0);
  // Re-approval is required to publish the new content.
  assert.equal((await moderate(productId, "approve")).response.status, 200);
  assert.equal((await request(`/products/${productId}`)).response.status, 200);
  assert.equal((await request(`/products/${productId}`)).data.product.name, editedName);
});

test("F-01: edited rejected listings stay rejected until explicit resubmission", async () => {
  const pendingId = await createProduct(other.accessToken, { name: "Rejected Edit Probe" });
  assert.equal((await moderate(pendingId, "reject", { reason: "Please improve the product description." })).response.status, 200);
  const edited = await request(`/products/mine/${pendingId}`, { token: other.accessToken, method: "PATCH", body: { description: "Clearer description after feedback" } });
  assert.equal(edited.response.status, 200);
  assert.equal(edited.data.product.approval_status, "rejected");
  assert.match(edited.data.product.moderation_reason, /improve the product description/);
  const historyBefore = (await get(db, "SELECT COUNT(*) AS n FROM product_moderation_history WHERE product_id=?", [pendingId])).n;
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM product_moderation_history WHERE product_id=?", [pendingId])).n, historyBefore);
  assert.equal((await request(`/products/mine/${pendingId}/resubmit`, { token: other.accessToken, method: "POST" })).response.status, 200);
  assert.equal((await request(`/products/mine/${pendingId}/resubmit`, { token: other.accessToken, method: "POST" })).response.status, 409);
});

test("F-01: both serialized edit and approval orderings keep approved content reviewed", async () => {
  async function race(first) {
    const id = await createProduct(farmer.accessToken, { name: `Race ${first}` });
    const editedName = `Race ${first} edited`;
    let queueCount = 0;
    const queueWaiters = new Map();
    const waitForQueue = (target) => queueCount >= target ? Promise.resolve() : new Promise((resolve) => {
      const waiters = queueWaiters.get(target) || [];
      waiters.push(resolve);
      queueWaiters.set(target, waiters);
    });
    const stopObserving = observeTransactionEnqueues(db, () => {
      queueCount++;
      for (const [target, waiters] of queueWaiters) {
        if (queueCount >= target) { queueWaiters.delete(target); waiters.forEach((resolve) => resolve()); }
      }
    });
    let signalWrite;
    let releaseWrite;
    const writeReached = new Promise((resolve) => { signalWrite = resolve; });
    const writeGate = new Promise((resolve) => { releaseWrite = resolve; });
    const originalRun = db.run;
    let intercepted = false;
    const matchesWrite = first === "farmer"
      ? (sql) => /^UPDATE products SET name=/i.test(sql)
      : (sql) => /^UPDATE products SET approval_status=/i.test(sql);
    db.run = function (sql, ...args) {
      if (!intercepted && matchesWrite(sql)) {
        intercepted = true;
        signalWrite();
        return writeGate.then(() => originalRun.call(this, sql, ...args));
      }
      return originalRun.call(this, sql, ...args);
    };
    let firstPromise;
    let secondPromise;
    // The moderator pins the version of the content they are about to review. A decision
    // enqueued behind a farmer edit therefore carries the pre-edit version.
    const pinnedVersion = await moderationVersion(id);
    try {
      firstPromise = first === "farmer"
        ? request(`/products/mine/${id}`, { token: farmer.accessToken, method: "PATCH", body: { name: editedName } })
        : request(`/admin/products/${id}/approve`, { token: admin.accessToken, method: "POST", body: { content_version: pinnedVersion } });
      await withTimeout(waitForQueue(1), "first transaction was not enqueued");
      await withTimeout(writeReached, "first transaction did not reach its guarded update");
      secondPromise = first === "farmer"
        ? request(`/admin/products/${id}/approve`, { token: admin.accessToken, method: "POST", body: { content_version: pinnedVersion } })
        : request(`/products/mine/${id}`, { token: farmer.accessToken, method: "PATCH", body: { name: editedName } });
      await withTimeout(waitForQueue(2), "second transaction was not enqueued behind the first");
      releaseWrite();
      const [firstResult, secondResult] = await Promise.all([firstPromise, secondPromise]);
      assert.equal(firstResult.response.status, 200);
      const row = await get(db, "SELECT approval_status,name FROM products WHERE id=?", [id]);
      assert.equal(row.name, editedName, "the farmer edit must not be lost in either ordering");
      if (first === "farmer") {
        // The approval was pinned to the pre-edit content, so the guarded decision must
        // refuse it (409) instead of blessing content the moderator never saw.
        assert.equal(secondResult.response.status, 409);
        assert.equal(row.approval_status, "pending", "a stale approval must not publish unreviewed content");
        assert.equal((await request(`/products/${id}`)).response.status, 404);
        // Reloading the detail and approving the edited content completes the workflow.
        assert.equal((await moderate(id, "approve")).response.status, 200);
        assert.equal((await request(`/products/${id}`)).data.product.name, editedName);
        assert.equal((await get(db, "SELECT approval_status FROM products WHERE id=?", [id])).approval_status, "approved");
      } else {
        assert.equal(secondResult.response.status, 200);
        const history = await all(db, "SELECT previous_status,new_status FROM product_moderation_history WHERE product_id=? ORDER BY id", [id]);
        assert.equal(row.approval_status, "pending", "the farmer edit after approval must return the listing to review");
        assert.equal(history.at(-1).new_status, "approved");
        assert.equal((await request(`/products/${id}`)).response.status, 404);
      }
    } finally {
      releaseWrite();
      stopObserving();
      db.run = originalRun;
      await Promise.allSettled([firstPromise, secondPromise].filter(Boolean));
    }
  }

  await race("farmer");
  await race("admin");
});

// ---------- F-02 ----------
test("F-02: archived products cannot be purchased and inventory is untouched", async () => {
  const id = await createProduct(farmer.accessToken, { name: "Archived Checkout Probe", quantity: 5 });
  assert.equal((await moderate(id, "approve")).response.status, 200);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM product_moderation_history WHERE product_id=?", [id])).n > 0, true);

  // Archive it (has moderation history).
  assert.equal((await request(`/products/mine/${id}`, { token: farmer.accessToken, method: "DELETE" })).response.status, 200);

  // Even if someone flips available=1 directly in the database, the authoritative checkout
  // query must still reject the archived row.
  await run(db, "UPDATE products SET available=1 WHERE id=?", [id]);

  const before = (await get(db, "SELECT quantity FROM products WHERE id=?", [id])).quantity;
  const order = await request("/orders", { token: customer.accessToken, method: "POST", body: { address: { name: "Test Buyer", phone: "+91 98765 43210", street: "12 Market Road", city: "Mysuru", pincode: "570001" }, items: [{ productId: id, quantity: 1 }] } });
  assert.ok(order.response.status === 400 || order.response.status === 404, `archived product must be unorderable, got ${order.response.status}`);
  assert.equal((await get(db, "SELECT quantity FROM products WHERE id=?", [id])).quantity, before, "no inventory may be decremented");
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM orders")).n, 0, "no order may be created");
});

test("F-02: archived products cannot be made available by an administrator", async () => {
  const id = await createProduct(farmer.accessToken, { name: "Archived Availability Probe", quantity: 5 });
  assert.equal((await moderate(id, "approve")).response.status, 200);
  assert.equal((await request(`/products/mine/${id}`, { token: farmer.accessToken, method: "DELETE" })).response.status, 200);

  const attempt = await request(`/admin/products/${id}/availability`, { token: admin.accessToken, method: "PATCH", body: { available: true } });
  assert.equal(attempt.response.status, 409);
  assert.match(attempt.data.error, /archived/i);
  assert.equal((await get(db, "SELECT available FROM products WHERE id=?", [id])).available, 0);
});

test("F-02: non-archived products still support the availability workflow", async () => {
  const id = await createProduct(farmer.accessToken, { name: "Availability Workflow Probe", quantity: 3 });
  assert.equal((await moderate(id, "approve")).response.status, 200);

  assert.equal((await request(`/admin/products/${id}/availability`, { token: admin.accessToken, method: "PATCH", body: { available: false } })).response.status, 200);
  assert.equal((await get(db, "SELECT available FROM products WHERE id=?", [id])).available, 0);
  assert.equal((await request(`/admin/products/${id}/availability`, { token: admin.accessToken, method: "PATCH", body: { available: true } })).response.status, 200);
  assert.equal((await get(db, "SELECT available FROM products WHERE id=?", [id])).available, 1);
  // Zero stock still blocks enabling availability.
  await run(db, "UPDATE products SET quantity=0 WHERE id=?", [id]);
  assert.equal((await request(`/admin/products/${id}/availability`, { token: admin.accessToken, method: "PATCH", body: { available: true } })).response.status, 409);
});

test("F-02: archived products stay excluded but history remains accessible", async () => {
  const id = await createProduct(farmer.accessToken, { name: "Archived Visibility Probe", quantity: 2 });
  assert.equal((await moderate(id, "approve")).response.status, 200);
  assert.equal((await request(`/products/mine/${id}`, { token: farmer.accessToken, method: "DELETE" })).response.status, 200);

  assert.equal((await request(`/products/${id}`)).response.status, 404);
  assert.equal((await request("/products?limit=100")).data.products.some((product) => product.id === id), false);
  assert.equal((await request("/products/mine", { token: farmer.accessToken })).data.products.some((product) => product.id === id), false);
  assert.equal((await request("/admin/products?status=&limit=100", { token: admin.accessToken })).data.products.some((product) => product.id === id), false);
  const history = await request(`/admin/products/${id}/history`, { token: admin.accessToken });
  assert.equal(history.response.status, 200);
  assert.ok(history.data.history.length >= 1);
});


test("F-02: upload transaction first is serialized before archive and its file is cleaned", async () => {
  const id = await createProduct(farmer.accessToken, { name: "Upload Transaction First", quantity: 2 });
  assert.equal((await moderate(id, "approve")).response.status, 200);
  let signalInsert;
  let releaseInsert;
  const insertReached = new Promise((resolve) => { signalInsert = resolve; });
  const insertGate = new Promise((resolve) => { releaseInsert = resolve; });
  const originalRun = db.run;
  let queueCount = 0;
  const waiters = new Map();
  const waitForQueue = (target) => queueCount >= target ? Promise.resolve() : new Promise((resolve) => {
    const list = waiters.get(target) || []; list.push(resolve); waiters.set(target, list);
  });
  const stopObserving = observeTransactionEnqueues(db, () => {
    queueCount++;
    for (const [target, list] of waiters) if (queueCount >= target) { waiters.delete(target); list.forEach((resolve) => resolve()); }
  });
  let intercepted = false;
  db.run = function (sql, ...args) {
    if (!intercepted && /^INSERT INTO product_images/i.test(sql)) { intercepted = true; signalInsert(); return insertGate.then(() => originalRun.call(this, sql, ...args)); }
    return originalRun.call(this, sql, ...args);
  };
  let uploadPromise;
  let archivePromise;
  try {
    const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: "#45a66b" } }).png().toBuffer();
    const form = new FormData(); form.append("image", new Blob([png], { type: "image/png" }), "upload-first.png"); form.append("rights_confirmed", "true");
    uploadPromise = request(`/products/mine/${id}/images`, { token: farmer.accessToken, method: "POST", form });
    await withTimeout(waitForQueue(1), "upload transaction was not enqueued");
    await withTimeout(insertReached, "upload did not reach its image insert");
    archivePromise = request(`/products/mine/${id}`, { token: farmer.accessToken, method: "DELETE" });
    await withTimeout(waitForQueue(2), "archive transaction was not enqueued behind upload");
    releaseInsert();
    const [upload, archive] = await Promise.all([uploadPromise, archivePromise]);
    assert.equal(upload.response.status, 201);
    assert.equal(archive.response.status, 200);
    const key = upload.data.image.url.split("/").pop();
    assert.equal((await get(db, "SELECT COUNT(*) AS n FROM product_images WHERE product_id=?", [id])).n, 0);
    assert.ok((await get(db, "SELECT archived_at FROM products WHERE id=?", [id])).archived_at);
    assert.equal(fs.existsSync(path.join(imageStorage.storageDirectory(), key)), false);
  } finally {
    releaseInsert(); stopObserving(); db.run = originalRun;
    await Promise.allSettled([uploadPromise, archivePromise].filter(Boolean));
  }
});

test("F-02: archive transaction first rejects upload and removes its new file", async () => {
  const id = await createProduct(farmer.accessToken, { name: "Archive Transaction First", quantity: 2 });
  assert.equal((await moderate(id, "approve")).response.status, 200);
  let signalWritten;
  let releaseWrite;
  const fileWritten = new Promise((resolve) => { signalWritten = resolve; });
  const writeGate = new Promise((resolve) => { releaseWrite = resolve; });
  const originalWriteImage = imageStorage.writeImage;
  const originalRun = db.run;
  let createdFile;
  imageStorage.writeImage = async (...args) => { createdFile = await originalWriteImage(...args); signalWritten(); await writeGate; return createdFile; };
  let queueCount = 0;
  const waiters = new Map();
  const waitForQueue = (target) => queueCount >= target ? Promise.resolve() : new Promise((resolve) => { const list = waiters.get(target) || []; list.push(resolve); waiters.set(target, list); });
  const stopObserving = observeTransactionEnqueues(db, () => { queueCount++; for (const [target, list] of waiters) if (queueCount >= target) { waiters.delete(target); list.forEach((resolve) => resolve()); } });
  let uploadPromise;
  let archivePromise;
  try {
    const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: "#35a76f" } }).png().toBuffer();
    const form = new FormData(); form.append("image", new Blob([png], { type: "image/png" }), "archive-first.png"); form.append("rights_confirmed", "true");
    uploadPromise = request(`/products/mine/${id}/images`, { token: farmer.accessToken, method: "POST", form });
    await withTimeout(fileWritten, "image file was not written before the barrier");
    archivePromise = request(`/products/mine/${id}`, { token: farmer.accessToken, method: "DELETE" });
    await withTimeout(waitForQueue(1), "archive transaction was not enqueued first");
    assert.equal((await archivePromise).response.status, 200);
    releaseWrite();
    await withTimeout(waitForQueue(2), "upload transaction was not enqueued after archive");
    assert.equal((await uploadPromise).response.status, 404);
    assert.equal((await get(db, "SELECT COUNT(*) AS n FROM product_images WHERE product_id=?", [id])).n, 0);
    assert.equal(fs.existsSync(createdFile.path), false, "the rejected upload file must be removed");
  } finally {
    releaseWrite(); imageStorage.writeImage = originalWriteImage; db.run = originalRun; stopObserving();
    await Promise.allSettled([uploadPromise, archivePromise].filter(Boolean));
    if (createdFile && fs.existsSync(createdFile.path)) await fs.promises.unlink(createdFile.path);
  }
});

test("F-02: failed archive transaction keeps image records and files until a commit succeeds", async () => {
  const id = await createProduct(farmer.accessToken, { name: "Archive Rollback Probe", quantity: 1 });
  assert.equal((await moderate(id, "approve")).response.status, 200);
  const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: "#267a46" } }).png().toBuffer();
  const form = new FormData(); form.append("image", new Blob([png], { type: "image/png" }), "rollback.png"); form.append("rights_confirmed", "true");
  const upload = await request(`/products/mine/${id}/images`, { token: farmer.accessToken, method: "POST", form });
  assert.equal(upload.response.status, 201);
  const key = upload.data.image.url.split("/").pop();
  const filePath = path.join(imageStorage.storageDirectory(), key);
  const trigger = `fail_archive_image_delete_${id}`;
  await run(db, `CREATE TRIGGER ${trigger} BEFORE DELETE ON product_images WHEN OLD.product_id=${id} BEGIN SELECT RAISE(ABORT,'controlled archive rollback'); END`);
  try {
    const failed = await request(`/products/mine/${id}`, { token: farmer.accessToken, method: "DELETE" });
    assert.equal(failed.response.status, 500);
    assert.equal((await get(db, "SELECT archived_at FROM products WHERE id=?", [id])).archived_at, null);
    assert.equal((await get(db, "SELECT COUNT(*) AS n FROM product_images WHERE product_id=?", [id])).n, 1);
    assert.equal(fs.existsSync(filePath), true, "rollback must not unlink a still-referenced file");
  } finally {
    await run(db, `DROP TRIGGER IF EXISTS ${trigger}`);
  }
  const archived = await request(`/products/mine/${id}`, { token: farmer.accessToken, method: "DELETE" });
  assert.equal(archived.response.status, 200);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM product_images WHERE product_id=?", [id])).n, 0);
  assert.equal(fs.existsSync(filePath), false, "committed archive must unlink the captured file");
});

// ---------- F-03 ----------
test("F-03: reviews are available only for approved, non-archived products", async () => {
  const approvedId = await createProduct(farmer.accessToken, { name: "Review Approved Probe", quantity: 4 });
  assert.equal((await moderate(approvedId, "approve")).response.status, 200);
  await orderProduct(customer.accessToken, approvedId);

  const pendingId = await createProduct(farmer.accessToken, { name: "Review Pending Probe", quantity: 4 });
  const rejectedId = await createProduct(farmer.accessToken, { name: "Review Rejected Probe", quantity: 4 });
  assert.equal((await moderate(rejectedId, "reject", { reason: "Needs clearer product details." })).response.status, 200);

  const archivedIdLocal = await createProduct(farmer.accessToken, { name: "Review Archived Probe", quantity: 4 });
  assert.equal((await moderate(archivedIdLocal, "approve")).response.status, 200);
  await run(db, "INSERT INTO reviews(user_id, product_id, product_name, rating, review) VALUES(?,?,?,?,?)", [customer.user.id, archivedIdLocal, "Review Archived Probe", 5, "Seeded review that must survive archival."]);
  assert.equal((await request(`/products/mine/${archivedIdLocal}`, { token: farmer.accessToken, method: "DELETE" })).response.status, 200);

  // Approved: readable and writable.
  assert.equal((await request(`/products/${approvedId}/reviews`)).response.status, 200);
  const created = await request(`/products/${approvedId}/reviews`, { token: customer.accessToken, method: "POST", body: { rating: 5, review: "Excellent produce." } });
  assert.equal(created.response.status, 201);

  // Pending, rejected and archived: neither readable nor writable.
  for (const id of [pendingId, rejectedId, archivedIdLocal]) {
    assert.equal((await request(`/products/${id}/reviews`)).response.status, 404, `GET reviews for ${id} must be hidden`);
    const post = await request(`/products/${id}/reviews`, { token: customer.accessToken, method: "POST", body: { rating: 4, review: "Should not be accepted." } });
    assert.equal(post.response.status, 404, `POST review for ${id} must be rejected`);
  }

  // Unauthenticated writes are still rejected for public products.
  assert.equal((await request(`/products/${approvedId}/reviews`, { method: "POST", body: { rating: 4, review: "anon" } })).response.status, 401);
  // Authenticated non-customer roles may not submit customer reviews.
  assert.equal((await request(`/products/${approvedId}/reviews`, { token: farmer.accessToken, method: "POST", body: { rating: 4, review: "Farmer review attempt." } })).response.status, 403);
  assert.equal((await request(`/products/${approvedId}/reviews`, { token: admin.accessToken, method: "POST", body: { rating: 4, review: "Admin review attempt." } })).response.status, 403);

  // Existing review rows survive archival; they are simply not exposed.
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM reviews WHERE product_id=?", [archivedIdLocal])).n, 1);
  assert.equal((await request(`/products/${archivedIdLocal}/reviews`)).response.status, 404);
});


test("F-03: concurrent duplicate reviews serialize and preserve per-customer uniqueness", async () => {
  const id = await createProduct(farmer.accessToken, { name: "Concurrent Review Probe" });
  assert.equal((await moderate(id, "approve")).response.status, 200);
  await orderProduct(customer.accessToken, id);
  let queueCount = 0;
  const waiters = new Map();
  const waitForQueue = (target) => queueCount >= target ? Promise.resolve() : new Promise((resolve) => { const list = waiters.get(target) || []; list.push(resolve); waiters.set(target, list); });
  const stopObserving = observeTransactionEnqueues(db, () => { queueCount++; for (const [target, list] of waiters) if (queueCount >= target) { waiters.delete(target); list.forEach((resolve) => resolve()); } });
  const originalRun = db.run;
  let signalInsert;
  let releaseInsert;
  const insertReached = new Promise((resolve) => { signalInsert = resolve; });
  const insertGate = new Promise((resolve) => { releaseInsert = resolve; });
  let intercepted = false;
  db.run = function (sql, ...args) {
    if (!intercepted && /^INSERT INTO reviews/i.test(sql)) { intercepted = true; signalInsert(); return insertGate.then(() => originalRun.call(this, sql, ...args)); }
    return originalRun.call(this, sql, ...args);
  };
  let first;
  let second;
  try {
    const body = { rating: 5, review: "Fresh and excellent produce." };
    first = request(`/products/${id}/reviews`, { token: customer.accessToken, method: "POST", body });
    second = request(`/products/${id}/reviews`, { token: customer.accessToken, method: "POST", body });
    await withTimeout(waitForQueue(1), "first review transaction was not enqueued");
    await withTimeout(insertReached, "first review did not reach its insert after passing the duplicate check");
    await withTimeout(waitForQueue(2), "second review transaction was not queued behind the first");
    releaseInsert();
    const results = await Promise.all([first, second]);
    assert.deepEqual(results.map((result) => result.response.status).sort(), [201, 409]);
    assert.equal((await get(db, "SELECT COUNT(*) AS n FROM reviews WHERE product_id=? AND user_id=?", [id, customer.user.id])).n, 1);
  } finally {
    releaseInsert(); db.run = originalRun; stopObserving();
    await Promise.allSettled([first, second].filter(Boolean));
  }
  const anotherCustomer = await signup("Second Review Customer", "rem-second-review@example.test");
  await orderProduct(anotherCustomer.accessToken, id);
  const secondCustomerReview = await request(`/products/${id}/reviews`, { token: anotherCustomer.accessToken, method: "POST", body: { rating: 4, review: "Another customer likes it." } });
  assert.equal(secondCustomerReview.response.status, 201);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM reviews WHERE product_id=?", [id])).n, 2);
});

test("F-03: archived product IDs cannot be approved or rejected", async () => {
  const id = await createProduct(farmer.accessToken, { name: "Archived Moderation Probe" });
  assert.equal((await moderate(id, "approve")).response.status, 200);
  assert.equal((await request(`/products/mine/${id}`, { token: farmer.accessToken, method: "DELETE" })).response.status, 200);
  const historyBefore = (await get(db, "SELECT COUNT(*) AS n FROM product_moderation_history WHERE product_id=?", [id])).n;
  const rowBefore = await get(db, "SELECT approval_status,archived_at FROM products WHERE id=?", [id]);
  assert.ok(rowBefore.archived_at);
  for (const action of ["approve", "reject"]) {
    const result = await moderate(id, action, action === "reject" ? { reason: "This archived listing must remain untouched." } : {});
    assert.equal(result.response.status, 409);
    assert.match(result.data.error, /archived/i);
  }
  const after = await get(db, "SELECT approval_status,archived_at FROM products WHERE id=?", [id]);
  assert.equal(after.approval_status, rowBefore.approval_status);
  assert.equal(after.archived_at, rowBefore.archived_at);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM product_moderation_history WHERE product_id=?", [id])).n, historyBefore);
  const queue = await request("/admin/products?limit=100", { token: admin.accessToken });
  assert.equal(queue.response.status, 200);
  assert.equal(queue.data.products.some((product) => product.id === id), false);
  const approvedCount = (await get(db, "SELECT COUNT(*) AS n FROM products WHERE archived_at IS NULL AND approval_status='approved'", [])).n;
  assert.equal(queue.data.summary.approved || 0, approvedCount);
  const history = await request(`/admin/products/${id}/history`, { token: admin.accessToken });
  assert.equal(history.response.status, 200);
  assert.equal(history.data.history.length, historyBefore);
});

// ---------- F-06 ----------
test("F-06: images of non-public listings are not long-lived cached", async () => {
  const id = await createProduct(farmer.accessToken, { name: "Image Cache Probe", quantity: 2 });
  const jpeg = await sharp({ create: { width: 12, height: 12, channels: 3, background: "#123456" } }).jpeg().toBuffer();
  const form = new FormData();
  form.append("image", new Blob([jpeg], { type: "image/jpeg" }), "photo.jpg");
  form.append("rights_confirmed", "true");
  const upload = await request(`/products/mine/${id}/images`, { token: farmer.accessToken, method: "POST", form });
  assert.equal(upload.response.status, 201);
  const imageUrl = upload.data.image.url;

  // Pending product: no long-lived public cache.
  let served = await fetch(`${base.replace(/\/api$/, "")}${imageUrl}`);
  assert.equal(served.status, 404, "pending images are not public");
  served = await fetch(`${base.replace(/\/api$/, "")}${imageUrl}`, { headers: { Authorization: `Bearer ${farmer.accessToken}` } });
  assert.equal(served.status, 200, "the owner can view pending images");
  assert.equal(served.headers.get("cache-control"), "no-store");

  // After approval the same image becomes publicly cacheable.
  assert.equal((await moderate(id, "approve")).response.status, 200);
  served = await fetch(`${base.replace(/\/api$/, "")}${imageUrl}`);
  assert.equal(served.status, 200);
  assert.equal(served.headers.get("cache-control"), "no-store", "public images must be rechecked so archival is effective immediately");

  // Archival removes the image entirely.
  assert.equal((await moderate(id, "reject", { reason: "Archive cache probe rejection." })).response.status, 200);
  assert.equal((await request(`/products/mine/${id}`, { token: farmer.accessToken, method: "DELETE" })).response.status, 200);
  served = await fetch(`${base.replace(/\/api$/, "")}${imageUrl}`);
  assert.equal(served.status, 404);
});

test("F-06: pending images load for their owner but are hidden from anonymous users", async () => {
  const id = await createProduct(farmer.accessToken, { name: "Pending Image Probe", quantity: 1 });
  const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: "#abcdef" } }).png().toBuffer();
  const form = new FormData();
  form.append("image", new Blob([png], { type: "image/png" }), "photo.png");
  form.append("rights_confirmed", "true");
  const upload = await request(`/products/mine/${id}/images`, { token: farmer.accessToken, method: "POST", form });
  assert.equal(upload.response.status, 201);
  const imageUrl = `${base.replace(/\/api$/, "")}${upload.data.image.url}`;
  assert.equal((await fetch(imageUrl)).status, 404);
  const served = await fetch(imageUrl, { headers: { Authorization: `Bearer ${farmer.accessToken}` } });
  assert.equal(served.status, 200);
  assert.equal(served.headers.get("content-type"), "image/png");
  assert.equal(served.headers.get("x-content-type-options"), "nosniff");
});
