"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "demo-import-"));
const dbPath = path.join(root, "target.sqlite");
const uploadsPath = path.join(root, "uploads");
const sourceDatabase = path.join(root, "source-catalogue.sqlite");
const sourceUploads = path.join(root, "source-uploads");
const SOURCE_ROW_COUNT = 120;
const SOURCE_CATEGORIES = ["Vegetables", "Fruits", "Grains", "Spices"];
const SOURCE_IMAGE_PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");

Object.assign(process.env, {
  NODE_ENV: "test",
  DEPLOYMENT_ENV: "test",
  DB_FILE: dbPath,
  UPLOAD_DIR: uploadsPath,
  STORAGE_PROVIDER: "local",
  M3_TEST_SECURITY_BYPASS: "true",
});
fs.mkdirSync(uploadsPath, { recursive: true });

const test = require("node:test");
const assert = require("node:assert/strict");
const sqlite3 = require("sqlite3");
const database = require("../db");
const imageStorage = require("../productImageStorage");
const sharedDatabase = require("../sharedDatabase");
const importer = require("../scripts/import-demo-catalogue-to-postgres.cjs");
const { normalizeCategoryName } = require("../catalogueSchema");

imageStorage.setStorageProvider(null);

const db = database.createDatabase(dbPath);

function sqliteAll(databaseHandle, sql, params = []) {
  return new Promise((resolve, reject) => {
    databaseHandle.all(sql, params, (error, rows) => {
      if (error) reject(error);
      else resolve(rows || []);
    });
  });
}

function sqliteRun(databaseHandle, sql, params = []) {
  return new Promise((resolve, reject) => {
    databaseHandle.run(sql, params, function onResult(error) {
      if (error) reject(error);
      else resolve({ lastID: this.lastID, changes: this.changes });
    });
  });
}

function openSqlite(filename, mode) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const handle = new sqlite3.Database(filename, mode, (error) => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve(handle);
    });
    handle.on("error", (error) => {
      if (!settled) {
        settled = true;
        reject(error);
      }
    });
  });
}

function closeSqlite(databaseHandle) {
  return new Promise((resolve, reject) => {
    databaseHandle.close((error) => error ? reject(error) : resolve());
  });
}

async function buildSourceFixture() {
  fs.mkdirSync(sourceUploads, { recursive: true });
  const sourceDb = await openSqlite(sourceDatabase, sqlite3.OPEN_READWRITE | sqlite3.OPEN_CREATE);
  try {
    await sqliteRun(sourceDb, `CREATE TABLE product_categories (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      normalized_name TEXT NOT NULL,
      active INTEGER NOT NULL
    )`);
    await sqliteRun(sourceDb, `CREATE TABLE products (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT,
      price REAL NOT NULL,
      price_minor INTEGER NOT NULL,
      unit TEXT,
      quantity INTEGER NOT NULL,
      available INTEGER NOT NULL,
      approval_status TEXT NOT NULL,
      location TEXT,
      attributes_json TEXT,
      normalized_name TEXT,
      normalized_unit TEXT,
      catalogue_product_id INTEGER,
      offer_seed_key TEXT NOT NULL UNIQUE,
      created_at TEXT,
      updated_at TEXT,
      category_id INTEGER NOT NULL
    )`);
    await sqliteRun(sourceDb, `CREATE TABLE product_images (
      id INTEGER PRIMARY KEY,
      product_id INTEGER NOT NULL,
      storage_key TEXT NOT NULL,
      original_name TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      file_size INTEGER NOT NULL,
      sort_order INTEGER NOT NULL,
      source_type TEXT,
      rights_status TEXT
    )`);
    await sqliteRun(sourceDb, `CREATE TABLE demo_image_attributions (
      id INTEGER PRIMARY KEY,
      product_id INTEGER NOT NULL,
      product_image_id INTEGER NOT NULL,
      provider TEXT,
      provider_asset_id TEXT,
      original_image_url TEXT,
      source_url TEXT,
      title TEXT,
      creator TEXT,
      creator_url TEXT,
      license TEXT,
      license_version TEXT,
      license_url TEXT,
      attribution_text TEXT,
      verified_source_license_url TEXT,
      original_metadata_json TEXT,
      imported_at TEXT
    )`);
    await sqliteRun(sourceDb, "BEGIN IMMEDIATE");
    try {
      for (const [index, category] of SOURCE_CATEGORIES.entries()) {
        await sqliteRun(sourceDb,
          "INSERT INTO product_categories(id,name,normalized_name,active) VALUES(?,?,?,1)",
          [index + 1, category, normalizeCategoryName(category)]);
      }
      const fileSize = SOURCE_IMAGE_PNG.length;
      const timestamp = "2026-01-01T00:00:00.000Z";
      for (let index = 1; index <= SOURCE_ROW_COUNT; index += 1) {
        const code = String(index).padStart(3, "0");
        const name = `Demo Product ${code}`;
        const storageKey = `demo-product-${code}.png`;
        const categoryId = ((index - 1) % SOURCE_CATEGORIES.length) + 1;
        const priceMinor = 1000 + index * 25;
        await sqliteRun(sourceDb, `INSERT INTO products(
          id,name,description,price,price_minor,unit,quantity,available,approval_status,location,
          attributes_json,normalized_name,normalized_unit,catalogue_product_id,offer_seed_key,
          created_at,updated_at,category_id
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [
          index, name, `Demo catalogue item ${code}`, priceMinor / 100, priceMinor, "kg", 5 + (index % 10), 1,
          "approved", "Demo Farm", "{}", name.toLowerCase(), "kg", null, `demo-offer-${code}`, timestamp, timestamp, categoryId,
        ]);
        await sqliteRun(sourceDb, `INSERT INTO product_images(
          id,product_id,storage_key,original_name,mime_type,file_size,sort_order,source_type,rights_status
        ) VALUES(?,?,?,?,?,?,?,?,?)`, [
          index, index, storageKey, `${name}.png`, "image/png", fileSize, 0, "demo", "verified",
        ]);
        await sqliteRun(sourceDb, `INSERT INTO demo_image_attributions(
          id,product_id,product_image_id,provider,provider_asset_id,original_image_url,source_url,title,creator,
          creator_url,license,license_version,license_url,attribution_text,verified_source_license_url,
          original_metadata_json,imported_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [
          index, index, index, "demo-provider", `asset-${code}`, `https://example.test/original/${code}`,
          `https://example.test/source/${code}`, name, "Demo Creator", "https://example.test/creator", "cc0",
          "1.0", "https://creativecommons.org/publicdomain/zero/1.0/", `Demo attribution ${code}`,
          "https://example.test/license", "{}", timestamp,
        ]);
        fs.writeFileSync(path.join(sourceUploads, storageKey), SOURCE_IMAGE_PNG);
      }
      await sqliteRun(sourceDb, "COMMIT");
    } catch (error) {
      await sqliteRun(sourceDb, "ROLLBACK").catch(() => {});
      throw error;
    }
  } finally {
    await closeSqlite(sourceDb);
  }
}

function clone(value) {
  return structuredClone(value);
}

function createFakePostgresDb(categories) {
  const state = {
    categories: clone(categories),
    products: [],
    product_images: [],
    demo_image_attributions: [],
  };

  function runQuery(sql, params = []) {
    const normalized = String(sql).replace(/\$\d+/g, "?").replace(/\s+/g, " ").trim();

    if (/^SELECT id, normalized_name, active FROM product_categories$/i.test(normalized)) {
      return clone(state.categories.map((row) => ({
        id: row.id,
        normalized_name: row.normalized_name,
        active: row.active,
      })));
    }

    if (/^SELECT id, normalized_name, active, name FROM product_categories$/i.test(normalized)) {
      return clone(state.categories);
    }

    if (/^SELECT offer_seed_key FROM products WHERE offer_seed_key IS NOT NULL$/i.test(normalized)) {
      return state.products
        .filter((row) => row.offer_seed_key != null)
        .map((row) => ({ offer_seed_key: row.offer_seed_key }));
    }

    const existingMatch = normalized.match(/^SELECT id, primary_image_id FROM products WHERE offer_seed_key = \?$/i);
    if (existingMatch) {
      const row = state.products.find((item) => item.offer_seed_key === params[0]);
      return row ? [clone(row)] : [];
    }

    if (/^SELECT COUNT\(\*\) AS count FROM products WHERE offer_seed_key IS NOT NULL$/i.test(normalized)) {
      return [{ count: state.products.filter((row) => row.offer_seed_key != null).length }];
    }

    if (/^SELECT COUNT\(\*\) AS count FROM products WHERE offer_seed_key IS NOT NULL AND is_demo = \?$/i.test(normalized)) {
      return [{ count: state.products.filter((row) => row.offer_seed_key != null && row.is_demo === params[0]).length }];
    }

    if (/^SELECT COUNT\(\*\) AS count[\s\S]*WHERE p\.offer_seed_key IS NOT NULL[\s\S]*AND p\.approval_status = 'approved'/i.test(normalized)) {
      return [{ count: state.products.filter((row) =>
        row.offer_seed_key != null &&
        row.approval_status === "approved" &&
        row.available === params[0] &&
        Number(row.quantity) > 0 &&
        row.archived_at == null &&
        row.owner_user_id == null
      ).length }];
    }

    if (/^SELECT COUNT\(\*\) AS count FROM product_images im JOIN products p ON p\.id = im\.product_id WHERE p\.offer_seed_key IS NOT NULL$/i.test(normalized)) {
      return [{ count: state.product_images.filter((image) => {
        const product = state.products.find((row) => row.id === image.product_id);
        return product && product.offer_seed_key != null;
      }).length }];
    }

    if (/^SELECT COUNT\(\*\) AS count FROM demo_image_attributions dia JOIN products p ON p\.id = dia\.product_id WHERE p\.offer_seed_key IS NOT NULL$/i.test(normalized)) {
      return [{ count: state.demo_image_attributions.filter((item) => {
        const product = state.products.find((row) => row.id === item.product_id);
        return product && product.offer_seed_key != null;
      }).length }];
    }

    if (/information_schema\.columns/i.test(normalized)) {
      return [{ ok: 1 }];
    }

    return [];
  }

  function runMutation(sql, params = []) {
    const normalized = String(sql).replace(/\$\d+/g, "?").replace(/\s+/g, " ").trim();

    const insertProduct = normalized.match(/^INSERT INTO products \(/i);
    if (insertProduct) {
      if (globalThis.__FAIL_PRODUCT_INSERT__) throw new Error("PRODUCT_INSERT_FAILED_TEST");
      const id = state.products.length + 1;
      const product = {
        id,
        name: params[0],
        description: params[1],
        price: params[2],
        image: null,
        location: params[3],
        owner_user_id: null,
        category_id: params[4],
        price_minor: params[5],
        unit: params[6],
        quantity: params[7],
        available: params[8],
        approval_status: params[9],
        attributes_json: params[10],
        normalized_name: params[11],
        normalized_unit: params[12],
        catalogue_product_id: params[13],
        offer_seed_key: params[14],
        is_demo: params[15],
        archived_at: params[16],
        reserved_quantity: params[17],
        auto_sold_out: params[18],
        created_at: params[19],
        updated_at: params[20],
        primary_image_id: null,
      };
      state.products.push(product);
      return { rowCount: 1, lastId: id, lastID: id };
    }

    const insertImage = normalized.match(/^INSERT INTO product_images \(/i);
    if (insertImage) {
      if (globalThis.__FAIL_IMAGE_INSERT__) throw new Error("IMAGE_INSERT_FAILED_TEST");
      const id = state.product_images.length + 1;
      state.product_images.push({
        id,
        product_id: params[0],
        storage_key: params[1],
        original_name: params[2],
        mime_type: params[3],
        file_size: params[4],
        sort_order: params[5],
        source_type: params[6],
        rights_status: params[7],
      });
      return { rowCount: 1, lastId: id, lastID: id };
    }

    const updateProduct = normalized.match(/^UPDATE products SET primary_image_id = \? WHERE id = \? AND primary_image_id IS NULL$/i);
    if (updateProduct) {
      const product = state.products.find((row) => row.id === params[1]);
      if (product && product.primary_image_id == null) product.primary_image_id = params[0];
      return { rowCount: 1, lastId: params[1], lastID: params[1] };
    }

    const insertAttribution = normalized.match(/^INSERT INTO demo_image_attributions \(/i);
    if (insertAttribution) {
      if (globalThis.__FAIL_ATTRIBUTION_INSERT__) throw new Error("ATTRIBUTION_INSERT_FAILED_TEST");
      state.demo_image_attributions.push({
        product_id: params[0],
        product_image_id: params[1],
      });
      return { rowCount: 1, lastId: params[1], lastID: params[1] };
    }

    return { rowCount: 0, lastId: undefined, lastID: undefined };
  }

  const db = {
    client: "postgres",
    config: {
      client: "postgres",
      postgres: {
        poolMax: 1,
        connectionTimeoutMs: 1,
        idleTimeoutMs: 1,
        ssl: false,
      },
    },
    async query(sql, params = []) {
      return { rows: runQuery(sql, params), rowCount: 0 };
    },
    async queryOne(sql, params = []) {
      const rows = runQuery(sql, params);
      return rows[0] || null;
    },
    async run(sql, params = []) {
      return runMutation(sql, params);
    },
    async transaction(callback) {
      const snapshot = clone(state);
      const tx = {
        client: "postgres",
        query: async (sql, params = []) => ({ rows: runQuery(sql, params), rowCount: 0 }),
        queryOne: async (sql, params = []) => (runQuery(sql, params)[0] || null),
        run: async (sql, params = []) => runMutation(sql, params),
      };
      try {
        return await callback(tx);
      } catch (error) {
        state.categories = snapshot.categories;
        state.products = snapshot.products;
        state.product_images = snapshot.product_images;
        state.demo_image_attributions = snapshot.demo_image_attributions;
        throw error;
      }
    },
  };

  return { db, state };
}

let sourceCategories = [];

test.before(async () => {
  await db.ready;
  await buildSourceFixture();
  const sourceDb = await openSqlite(sourceDatabase, sqlite3.OPEN_READONLY);
  try {
    sourceCategories = await sqliteAll(sourceDb, "SELECT id, normalized_name, active, name FROM product_categories ORDER BY id");
  } finally {
    await closeSqlite(sourceDb);
  }
  // Normalize to PostgreSQL-style booleans for the fake client.
  sourceCategories = sourceCategories.map((row) => ({ ...row, active: Number(row.active) === 1 }));
});

test.after(async () => {
  await db.closeAsync().catch(() => {});
  await require("../db").closeAsync().catch(() => {});
  try { fs.rmSync(root, { recursive: true, force: true }); } catch (_) {}
});

test("SQLite target is rejected before dry-run", async () => {
  const sqliteDb = sharedDatabase.createSharedDatabase({ env: process.env });
  const before = await sqliteDb.queryOne("SELECT COUNT(*) AS n FROM products WHERE offer_seed_key IS NOT NULL");
  assert.equal(Number(before.n), 0);
  await assert.rejects(
    () => importer.main({ sourceDatabase, sourceUploads, db: sqliteDb, dryRun: true }),
    (error) => error.message.includes("POSTGRES_TARGET_REQUIRED")
  );
  const count = await sqliteDb.queryOne("SELECT COUNT(*) AS n FROM products WHERE offer_seed_key IS NOT NULL");
  assert.equal(Number(count.n), 0);
  await sqliteDb.close();
});

test("PostgreSQL dry-run is accepted and reports 120 rows", async () => {
  const { db: fakeDb } = createFakePostgresDb(sourceCategories);
  const result = await importer.main({ sourceDatabase, sourceUploads, db: fakeDb, dryRun: true });
  assert.equal(result.dryRun, true);
  assert.equal(result.targetClient, "postgres");
  assert.equal(result.sourceProducts, 120);
  assert.equal(result.wouldImport, 120);
  assert.equal(result.wouldSkip, 0);
});

test("PostgreSQL apply imports all 120 rows and is idempotent", async () => {
  const { db: fakeDb, state } = createFakePostgresDb(sourceCategories);
  const storage = {
    uploaded: new Map(),
    deleted: new Set(),
    async put(key, buffer) {
      this.uploaded.set(key, buffer);
      return { ok: true };
    },
    async delete(key) {
      this.deleted.add(key);
      this.uploaded.delete(key);
      return { deleted: true };
    },
  };

  const applied = await importer.main({ sourceDatabase, sourceUploads, db: fakeDb, apply: true, storageProvider: storage });
  assert.equal(applied.imported, 120);
  assert.equal(applied.skipped, 0);
  assert.equal(applied.imagesUploaded, 120);
  assert.equal(state.products.length, 120);
  assert.equal(state.product_images.length, 120);
  assert.equal(state.demo_image_attributions.length, 120);
  assert.ok(state.products.every((row) => row.is_demo === true));
  assert.ok(state.products.every((row) => row.owner_user_id == null));
  assert.equal(storage.uploaded.size, 120);

  const rerun = await importer.main({ sourceDatabase, sourceUploads, db: fakeDb, apply: true, storageProvider: storage });
  assert.equal(rerun.imported, 0);
  assert.equal(rerun.skipped, 120);
  assert.equal(state.products.length, 120);
});

test("image upload failure leaves no database rows", async () => {
  const { db: fakeDb, state } = createFakePostgresDb(sourceCategories);
  const storage = {
    async put() {
      throw new Error("STORAGE_PUT_FAILED");
    },
    async delete() {
      return { deleted: true };
    },
  };

  await assert.rejects(
    () => importer.main({ sourceDatabase, sourceUploads, db: fakeDb, apply: true, storageProvider: storage }),
    (error) => error.message.includes("STORAGE_PUT_FAILED") || error.message.includes("IMAGE_UPLOAD_FAILED")
  );
  assert.equal(state.products.length, 0);
  assert.equal(state.product_images.length, 0);
});

test("database insertion failure after upload rolls back and cleans uploaded object", async () => {
  const { db: fakeDb, state } = createFakePostgresDb(sourceCategories);
  const storage = {
    uploaded: new Map(),
    deleted: new Set(),
    async put(key, buffer) {
      this.uploaded.set(key, buffer);
      return { ok: true };
    },
    async delete(key) {
      this.deleted.add(key);
      this.uploaded.delete(key);
      return { deleted: true };
    },
  };
  storage.uploaded.set("existing-object.webp", Buffer.from("existing"));

  globalThis.__FAIL_IMAGE_INSERT__ = true;
  try {
    await assert.rejects(
      () => importer.main({ sourceDatabase, sourceUploads, db: fakeDb, apply: true, storageProvider: storage }),
      (error) => error.message.includes("IMAGE_INSERT_FAILED")
    );
  } finally {
    delete globalThis.__FAIL_IMAGE_INSERT__;
  }

  assert.equal(state.products.length, 0);
  assert.equal(state.product_images.length, 0);
  assert.equal(storage.uploaded.size, 1);
  assert.equal(storage.deleted.size, 1);
  assert.ok(!storage.deleted.has("existing-object.webp"));
});

test("cleanup failure reports exact object keys", async () => {
  const { db: fakeDb } = createFakePostgresDb(sourceCategories);
  const storage = {
    uploaded: new Map(),
    async put(key, buffer) {
      this.uploaded.set(key, buffer);
      return { ok: true };
    },
    async delete(key) {
      throw new Error(`DELETE_FAILED:${key}`);
    },
  };

  globalThis.__FAIL_IMAGE_INSERT__ = true;
  let error;
  try {
    await importer.main({ sourceDatabase, sourceUploads, db: fakeDb, apply: true, storageProvider: storage });
  } catch (caught) {
    error = caught;
  } finally {
    delete globalThis.__FAIL_IMAGE_INSERT__;
  }

  assert.ok(error);
  assert.equal(error.cleanupFailedKeys.length, 1);
  assert.match(error.cleanupFailedKeys[0], /^[0-9a-f-]{36}\.webp$/i);
});
