"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const fsSync = require("node:fs");
const crypto = require("node:crypto");
const os = require("node:os");
const path = require("node:path");
const sqlite3 = require("sqlite3");
const sharp = require("sharp");

const root = fsSync.mkdtempSync(path.join(os.tmpdir(), "p616-storage-"));
Object.assign(process.env, {
  NODE_ENV: "test",
  DEPLOYMENT_ENV: "test",
  M3_TEST_SECURITY_BYPASS: "false",
  JWT_SECRET: "p616-storage-test-secret-not-real-1234567890",
  UPLOAD_DIR: path.join(root, "uploads"),
  DB_FILE: path.join(root, "module.sqlite"),
  ENV_FILE: path.join(root, "absent.env"),
});

const imageStorage = require("../productImageStorage");
const { LocalStorageProvider } = require("../storageAdapter");
const { wrapSqliteConnection } = require("../databaseHandle");
const { reconcileStorage, readJournal, MANAGED_IMAGE_KEY_PATTERN } = require("../scripts/reconcile-storage.cjs");
const reconcileUploads = require("../scripts/reconcile-uploads.cjs");

function openHandle() {
  return new Promise((resolve, reject) => {
    const raw = new sqlite3.Database(":memory:", (error) => {
      if (error) return reject(error);
      raw.exec(
        `CREATE TABLE products (id INTEGER PRIMARY KEY AUTOINCREMENT, owner_user_id INTEGER);
         CREATE TABLE product_images (id INTEGER PRIMARY KEY AUTOINCREMENT, product_id INTEGER NOT NULL, storage_key TEXT, file_size INTEGER NOT NULL DEFAULT 0);`,
        (execError) => {
          if (execError) return reject(execError);
          resolve({ raw, handle: wrapSqliteConnection(raw, { client: "sqlite" }) });
        }
      );
    });
  });
}

async function closeHandle(raw) {
  await new Promise((resolve) => raw.close(() => resolve()));
}

test("selected handle: aggregateBytes and product image references use the selected handle", async () => {
  const { raw, handle } = await openHandle();
  try {
    await handle.run("INSERT INTO products(id, owner_user_id) VALUES(1, 7)");
    await handle.run("INSERT INTO product_images(product_id, storage_key, file_size) VALUES(1, 'a.jpg', 10), (1, 'b.jpg', 20)");
    assert.equal(await imageStorage.aggregateBytes(handle, 7), 30);
    assert.equal(await imageStorage.aggregateBytes(handle, 8), 0);
    assert.equal(await imageStorage.keyIsReferenced(handle, "a.jpg"), true);
    assert.equal(await imageStorage.keyIsReferenced(handle, "missing.jpg"), false);
  } finally {
    await closeHandle(raw);
  }
});

test("local provider lifecycle: write, positive imagePath, read bytes, referenced-safe removal", async () => {
  const storageRoot = path.join(root, "local-lifecycle");
  const provider = new LocalStorageProvider(storageRoot);
  imageStorage.setStorageProvider(provider);
  const { raw, handle } = await openHandle();
  try {
    await handle.run("INSERT INTO products(id, owner_user_id) VALUES(1, 9)");
    const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: { r: 10, g: 20, b: 30 } } }).png().toBuffer();
    const written = await imageStorage.writeImage({ buffer: png, mimeType: "image/png" });
    assert.match(written.key, MANAGED_IMAGE_KEY_PATTERN);
    assert.equal(written.path, path.join(storageRoot, written.key));
    assert.equal(await imageStorage.imagePath(written.key), path.join(storageRoot, written.key));
    const read = await imageStorage.readImage(written.key);
    assert.equal(read.mimeType, "image/png");
    assert.ok(Buffer.isBuffer(read.buffer) && read.buffer.length > 0);

    await handle.run("INSERT INTO product_images(product_id, storage_key, file_size) VALUES(1, ?, ?)", [written.key, written.size]);
    await handle.run("INSERT INTO product_images(product_id, storage_key, file_size) VALUES(1, ?, ?)", [written.key, written.size]);
    assert.equal(await imageStorage.removeImageIfUnreferenced(handle, written.key), false);
    assert.equal(fsSync.existsSync(path.join(storageRoot, written.key)), true, "a shared object reference must protect the file");

    await handle.run("DELETE FROM product_images WHERE storage_key=?", [written.key]);
    assert.equal(await imageStorage.removeImageIfUnreferenced(handle, written.key), true);
    assert.equal(fsSync.existsSync(path.join(storageRoot, written.key)), false);
    assert.equal(await imageStorage.readImage(written.key), null);
    assert.equal(await imageStorage.imagePath(written.key), null);
    assert.equal(await imageStorage.imagePath("../escape.jpg"), null);
    assert.equal(await imageStorage.removeImage("../escape.jpg"), false);
  } finally {
    imageStorage.setStorageProvider(null);
    await closeHandle(raw);
  }
});

test("startup orphan cleanup removes only unreferenced managed keys and preserves manifest-protected keys", async () => {
  const storageRoot = path.join(root, "orphan-cleanup");
  await fs.mkdir(storageRoot, { recursive: true });
  const provider = new LocalStorageProvider(storageRoot);
  imageStorage.setStorageProvider(provider);
  const { raw, handle } = await openHandle();
  try {
    const protectedKeys = imageStorage.protectedImageKeys();
    const protectedManagedKey = [...protectedKeys].find((key) => MANAGED_IMAGE_KEY_PATTERN.test(key));
    assert.ok(protectedManagedKey, "the manifest includes a managed-pattern key for protection testing");
    const referencedKey = `${crypto.randomUUID()}.jpg`;
    const orphanKey = `${crypto.randomUUID()}.jpg`;
    await handle.run("INSERT INTO product_images(product_id, storage_key, file_size) VALUES(1, ?, 1)", [referencedKey]);
    await fs.writeFile(path.join(storageRoot, referencedKey), "referenced");
    await fs.writeFile(path.join(storageRoot, orphanKey), "orphan");
    await fs.writeFile(path.join(storageRoot, protectedManagedKey), "protected");
    await fs.writeFile(path.join(storageRoot, "manual.txt"), "manual");

    assert.equal(await imageStorage.cleanupOrphanedImages(handle), 1);
    assert.equal(fsSync.existsSync(path.join(storageRoot, orphanKey)), false);
    assert.equal(fsSync.existsSync(path.join(storageRoot, referencedKey)), true);
    assert.equal(fsSync.existsSync(path.join(storageRoot, protectedManagedKey)), true);
    assert.equal(fsSync.existsSync(path.join(storageRoot, "manual.txt")), true);
  } finally {
    imageStorage.setStorageProvider(null);
    await closeHandle(raw);
  }
});

function fakeProvider(objects) {
  const store = new Map(Object.entries(objects));
  const deleted = [];
  return {
    kind: "fake",
    deleted,
    async listKeys() { return [...store.keys()].sort(); },
    async exists(key) { return { ok: true, key, exists: store.has(key) }; },
    async get(key) {
      if (!store.has(key)) throw Object.assign(new Error("missing"), { code: "STORAGE_NOT_FOUND" });
      return { ok: true, key, buffer: Buffer.from(store.get(key)) };
    },
    async delete(key) {
      deleted.push(key);
      return { ok: true, key, deleted: store.delete(key) };
    },
    store,
  };
}

test("reconciliation dry-run and apply: only unreferenced managed unprotected keys are deleted", async () => {
  const { raw, handle } = await openHandle();
  const manifestPath = path.join(root, "manifest.json");
  const journalPath = path.join(root, "journal.jsonl");
  try {
    const referencedKey = `${crypto.randomUUID()}.jpg`;
    const missingKey = `${crypto.randomUUID()}.png`;
    const orphanKey = `${crypto.randomUUID()}.webp`;
    const protectedKey = `${crypto.randomUUID()}.jpg`;
    await handle.run("INSERT INTO product_images(product_id, storage_key, file_size) VALUES(1, ?, 1), (1, ?, 1)", [referencedKey, missingKey]);
    await fs.writeFile(manifestPath, JSON.stringify({ items: [{ storageKey: protectedKey }], rejectedItems: [] }));
    await fs.writeFile(journalPath, [
      JSON.stringify({ timestamp: "2026-01-01T00:00:00.000Z", storageKey: orphanKey, action: "image_delete_cleanup", reason: "STORAGE_DELETE_FAILED" }),
      "",
    ].join("\n"));
    const provider = fakeProvider({ [referencedKey]: "existing", [orphanKey]: "orphan", [protectedKey]: "protected", "notes.txt": "keep" });

    const dry = await reconcileStorage({ env: {}, provider, db: handle, manifestPath, journalPath });
    assert.equal(dry.mode, "dry-run");
    assert.equal(dry.ok, true);
    assert.equal(dry.listingSupported, true);
    assert.equal(dry.referenced, 2);
    assert.deepEqual(dry.missing, [missingKey]);
    assert.deepEqual(dry.orphans, [orphanKey]);
    assert.deepEqual(dry.protectedKeys, [protectedKey]);
    assert.ok(dry.unmanaged.includes(protectedKey));
    assert.ok(dry.unmanaged.includes("notes.txt"));
    assert.equal(dry.deleted.length, 0);
    assert.equal(provider.deleted.length, 0);
    assert.equal(dry.interruptedOperations.length, 1);
    assert.equal(dry.interruptedOperations[0].resolvedByOrphanReport, true);
    assert.equal(readJournal(journalPath).length, 1);

    const applied = await reconcileStorage({ env: {}, provider, db: handle, manifestPath, journalPath, apply: true });
    assert.equal(applied.mode, "apply");
    assert.equal(applied.ok, true);
    assert.deepEqual(applied.deleted, [{ key: orphanKey, deleted: true }]);
    assert.deepEqual(provider.deleted, [orphanKey]);
    assert.equal(provider.store.has(orphanKey), false);
    assert.equal(provider.store.has(protectedKey), true);
    assert.equal(provider.store.has(referencedKey), true);
    assert.equal(provider.store.has("notes.txt"), true);
  } finally {
    await closeHandle(raw);
  }
});

test("reconciliation without provider listing checks referenced objects and skips orphan deletion", async () => {
  const { raw, handle } = await openHandle();
  try {
    const existing = `${crypto.randomUUID()}.jpg`;
    const missing = `${crypto.randomUUID()}.jpg`;
    await handle.run("INSERT INTO product_images(product_id, storage_key, file_size) VALUES(1, ?, 1), (1, ?, 1)", [existing, missing]);
    const deleted = [];
    const provider = {
      kind: "no-list",
      async exists(key) { return { ok: true, key, exists: key === existing }; },
      async delete(key) { deleted.push(key); return { ok: true, key, deleted: true }; },
    };
    const report = await reconcileStorage({ env: {}, provider, db: handle, manifestPath: path.join(root, "empty-manifest.json"), apply: true });
    assert.equal(report.listingSupported, false);
    assert.deepEqual(report.missing, [missing]);
    assert.deepEqual(report.orphans, []);
    assert.equal(report.deleted.length, 0);
    assert.deepEqual(deleted, []);
    assert.match(report.unmanaged[0], /orphan detection skipped/);
  } finally {
    await closeHandle(raw);
  }
});

test("failed cleanup journal records are written and legacy reconcile-uploads delegates to reconcileStorage", async () => {
  const journalPath = path.join(root, "cleanup-journal.jsonl");
  const previous = process.env.STORAGE_RECONCILE_JOURNAL;
  process.env.STORAGE_RECONCILE_JOURNAL = journalPath;
  try {
    assert.equal(await imageStorage.recordStorageCleanupFailure(`${crypto.randomUUID()}.jpg`, "STORAGE_DELETE_FAILED", "rejected_upload_cleanup"), true);
    const entries = readJournal(journalPath);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].action, "rejected_upload_cleanup");
    assert.equal(entries[0].reason, "STORAGE_DELETE_FAILED");
  } finally {
    if (previous === undefined) delete process.env.STORAGE_RECONCILE_JOURNAL;
    else process.env.STORAGE_RECONCILE_JOURNAL = previous;
  }
  assert.equal(reconcileUploads.reconcileStorage, reconcileStorage);
  assert.equal(typeof reconcileUploads.main, "function");
});

test.after(async () => {
  imageStorage.setStorageProvider(null);
  await fs.rm(root, { recursive: true, force: true });
});
