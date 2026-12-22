"use strict";

// P6.17 storage reliability: mocked S3-compatible provider, upload/DB failure
// recovery, deletion failure journaling and reconciliation. No live cloud
// credentials are used or claimed.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const sharp = require("sharp");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "p617-storage-"));
const journalPath = path.join(root, "reconcile-journal.jsonl");
Object.assign(process.env, {
  NODE_ENV: "test",
  DEPLOYMENT_ENV: "test",
  M3_TEST_SECURITY_BYPASS: "false",
  JWT_SECRET: "p617-storage-reliability-test-secret-1234567890",
  DB_FILE: path.join(root, "p617.sqlite"),
  UPLOAD_DIR: path.join(root, "uploads"),
  STORAGE_RECONCILE_JOURNAL: journalPath,
  ENV_FILE: path.join(root, "absent.env"),
});

const db = require("../db");
const { createApp } = require("../index");
const { run, get } = require("../sqlite");
const imageStorage = require("../productImageStorage");
const { S3CompatibleStorageProvider } = require("../storageAdapter");
const { reconcileStorage, readJournal } = require("../scripts/reconcile-storage.cjs");

let server, base, farmer, productId;

function fakeS3(options = {}) {
  const objects = new Map();
  const calls = [];
  let failPut = options.failPut === true;
  let failDelete = options.failDelete === true;
  const client = {
    objects,
    calls,
    setFailPut(value) { failPut = value; },
    setFailDelete(value) { failDelete = value; },
    async putObject(input) {
      calls.push(["putObject", input.Key]);
      if (failPut) throw Object.assign(new Error("simulated put failure"), { code: "InternalError" });
      objects.set(input.Key, Buffer.from(input.Body));
      return { ETag: "etag" };
    },
    async getObject(input) {
      calls.push(["getObject", input.Key]);
      if (!objects.has(input.Key)) throw Object.assign(new Error("missing"), { name: "NoSuchKey" });
      const bytes = objects.get(input.Key);
      return { Body: { transformToByteArray: async () => new Uint8Array(bytes) } };
    },
    async deleteObject(input) {
      calls.push(["deleteObject", input.Key]);
      if (failDelete) throw Object.assign(new Error("simulated delete failure"), { code: "ServiceUnavailable" });
      if (!objects.has(input.Key)) throw Object.assign(new Error("missing"), { name: "NoSuchKey" });
      objects.delete(input.Key);
      return {};
    },
    async headObject(input) {
      calls.push(["headObject", input.Key]);
      if (!objects.has(input.Key)) throw Object.assign(new Error("missing"), { $metadata: { httpStatusCode: 404 } });
      return { ContentLength: String(objects.get(input.Key).length) };
    },
    async headBucket() { calls.push(["headBucket"]); return {}; },
    async listObjectsV2() {
      calls.push(["listObjectsV2"]);
      return { Contents: [...objects.keys()].sort().map((Key) => ({ Key })), IsTruncated: false };
    },
  };
  return client;
}

async function request(url, { token, method = "GET", body, form } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(`${base}${url}`, { method, headers, body: form || (body === undefined ? undefined : JSON.stringify(body)) });
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { response, data };
}

function uploadForm(buffer) {
  const form = new FormData();
  form.append("image", new Blob([buffer], { type: "image/png" }), "photo.png");
  form.append("rights_confirmed", "true");
  return form;
}

async function png() {
  return sharp({ create: { width: 8, height: 8, channels: 3, background: { r: 20, g: 120, b: 60 } } }).png().toBuffer();
}

let client, provider;

test.before(async () => {
  await db.ready;
  const app = createApp({ database: db, secret: process.env.JWT_SECRET, allowedOrigins: ["http://localhost:5173"] });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}/api`;

  client = fakeS3();
  provider = new S3CompatibleStorageProvider(client, "farmer-store-test-bucket");
  imageStorage.setStorageProvider(provider);

  const signed = await request("/auth/signup", {
    method: "POST",
    body: { name: "P617 Farmer", email: "p617-farmer@example.test", password: "p617-password-123" },
  });
  assert.equal(signed.response.status, 201);
  farmer = signed.data;
  await run(db, "UPDATE users SET role='farmer' WHERE id=?", [farmer.user.id]);
  await run(db, "INSERT INTO farmer_applications(user_id,status,farm_name,full_name) VALUES(?,'approved','P617 Farm','P617 Farmer')", [farmer.user.id]);
  const created = await request("/products/farmer", {
    token: farmer.accessToken,
    method: "POST",
    body: { name: "P617 Produce", description: "Storage reliability target", price: 20, unit: "kg", quantity: 5, available: true, location: "Farm" },
  });
  assert.equal(created.response.status, 201);
  productId = created.data.product.id;
});

test("S3-compatible provider serves an uploaded image through the authenticated route and deletes it", async () => {
  const upload = await request(`/products/mine/${productId}/images`, { token: farmer.accessToken, method: "POST", form: uploadForm(await png()) });
  assert.equal(upload.response.status, 201);
  const key = upload.data.image.url.split("/").pop();
  assert.equal(client.objects.has(key), true, "the object must be written to the configured bucket");

  const served = await fetch(`${base}/product-images/${key}`, { headers: { Authorization: `Bearer ${farmer.accessToken}` } });
  assert.equal(served.status, 200);
  assert.equal(served.headers.get("content-type"), "image/png");
  assert.equal((await served.arrayBuffer()).byteLength > 0, true);

  const removed = await request(`/products/mine/${productId}/images/${upload.data.image.id}`, { token: farmer.accessToken, method: "DELETE" });
  assert.equal(removed.response.status, 204);
  assert.equal(client.objects.has(key), false, "the object must be deleted after the database commit");
  const row = await get(db, "SELECT COUNT(*) AS n FROM product_images WHERE product_id=?", [productId]);
  assert.equal(Number(row.n), 0);
});

test("S3 put failure rejects the upload without a database record or partial object", async () => {
  const before = await get(db, "SELECT COUNT(*) AS n FROM product_images WHERE product_id=?", [productId]);
  const beforeObjects = client.objects.size;
  client.setFailPut(true);
  try {
    const upload = await request(`/products/mine/${productId}/images`, { token: farmer.accessToken, method: "POST", form: uploadForm(await png()) });
    assert.equal(upload.response.status, 500);
    assert.match(upload.data.error, /Unable to save image/i);
  } finally {
    client.setFailPut(false);
  }
  const after = await get(db, "SELECT COUNT(*) AS n FROM product_images WHERE product_id=?", [productId]);
  assert.equal(Number(after.n), Number(before.n));
  assert.equal(client.objects.size, beforeObjects);
});

test("database failure after a successful S3 write removes the orphaned object", async () => {
  const trigger = `fail_p617_image_insert_${productId}`;
  await run(db, `CREATE TRIGGER ${trigger} BEFORE INSERT ON product_images WHEN NEW.product_id=${productId} BEGIN SELECT RAISE(ABORT,'controlled p617 insert failure'); END`);
  const beforeObjects = client.objects.size;
  try {
    const upload = await request(`/products/mine/${productId}/images`, { token: farmer.accessToken, method: "POST", form: uploadForm(await png()) });
    assert.equal(upload.response.status, 500);
  } finally {
    await run(db, `DROP TRIGGER IF EXISTS ${trigger}`);
  }
  assert.equal(client.objects.size, beforeObjects, "the uploaded object must be removed when the database transaction fails");
  const row = await get(db, "SELECT COUNT(*) AS n FROM product_images WHERE product_id=?", [productId]);
  assert.equal(Number(row.n), 0);
});

test("deletion failure after database commit is journaled and resolved by reconciliation", async () => {
  const upload = await request(`/products/mine/${productId}/images`, { token: farmer.accessToken, method: "POST", form: uploadForm(await png()) });
  assert.equal(upload.response.status, 201);
  const key = upload.data.image.url.split("/").pop();

  client.setFailDelete(true);
  try {
    const removed = await request(`/products/mine/${productId}/images/${upload.data.image.id}`, { token: farmer.accessToken, method: "DELETE" });
    assert.equal(removed.response.status, 204);
  } finally {
    client.setFailDelete(false);
  }
  assert.equal(client.objects.has(key), true, "the failed delete leaves the object for reconciliation");
  const entries = readJournal(journalPath).filter((entry) => entry.storageKey === key);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].action, "image_delete_cleanup");
  assert.equal(entries[0].reason, "STORAGE_DELETE_FAILED");

  const dry = await reconcileStorage({ env: {}, provider, db, manifestPath: path.join(root, "absent-manifest.json"), journalPath });
  assert.equal(dry.ok, true);
  assert.deepEqual(dry.orphans, [key]);
  assert.ok(dry.interruptedOperations.some((entry) => entry.storageKey === key && entry.resolvedByOrphanReport === true));
  assert.equal(client.objects.has(key), true, "dry-run must not delete");

  const applied = await reconcileStorage({ env: {}, provider, db, manifestPath: path.join(root, "absent-manifest.json"), journalPath, apply: true });
  assert.equal(applied.ok, true);
  assert.deepEqual(applied.deleted, [{ key, deleted: true }]);
  assert.equal(client.objects.has(key), false);
});

test.after(async () => {
  imageStorage.setStorageProvider(null);
  if (server) await new Promise((resolve) => server.close(resolve));
  await db.closeAsync().catch(() => {});
  fs.rmSync(root, { recursive: true, force: true });
});
