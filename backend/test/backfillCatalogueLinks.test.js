"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");
const sqlite3 = require("sqlite3");

process.env.NODE_ENV = "test";
process.env.DEPLOYMENT_ENV = "test";
process.env.M3_TEST_SECURITY_BYPASS = "true";
process.env.JWT_SECRET = "backfill-test-secret-never-use-in-production-123456";
process.env.ENV_FILE = path.join(os.tmpdir(), "absent-backfill.env");
process.env.DB_FILE = ":memory:";

const database = require("../db");
const { all, get, run } = require("../sqlite");
const { backfillCatalogueLinks, matchAnchor } = require("../catalogueAssociation");

const SCRIPT = path.join(__dirname, "..", "scripts", "backfill-catalogue-links.cjs");

function sqlAll(connection, sql, params = []) {
  return new Promise((resolve, reject) => connection.all(sql, params, (error, rows) => error ? reject(error) : resolve(rows)));
}

function sqlRun(connection, sql, params = []) {
  return new Promise((resolve, reject) => connection.run(sql, params, function (error) {
    if (error) reject(error);
    else resolve({ lastID: this.lastID, changes: this.changes });
  }));
}

function closeRaw(connection) {
  return new Promise((resolve, reject) => connection.close((error) => error ? reject(error) : resolve()));
}

function openImmutable(filePath) {
  const uri = `${pathToFileURL(filePath).href}?mode=ro&immutable=1`;
  return new Promise((resolve, reject) => {
    const connection = new sqlite3.Database(uri, sqlite3.OPEN_READONLY | sqlite3.OPEN_URI, (error) => {
      if (error) reject(error);
      else resolve(connection);
    });
  });
}

async function inspectDatabase(filePath) {
  const connection = await openImmutable(filePath);
  try {
    return {
      hash: crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex"),
      journalMode: (await sqlAll(connection, "PRAGMA journal_mode"))[0]?.journal_mode,
      userVersion: (await sqlAll(connection, "PRAGMA user_version"))[0]?.user_version,
      schema: await sqlAll(connection, "SELECT type,name,sql FROM sqlite_master ORDER BY type,name"),
      migrations: await sqlAll(connection, "SELECT version,name FROM schema_migrations ORDER BY version"),
      productCount: (await sqlAll(connection, "SELECT COUNT(*) AS count FROM products"))[0]?.count,
    };
  } finally {
    await closeRaw(connection);
  }
}

async function seedDatabase(filePath) {
  const db = database.createDatabase(filePath);
  await db.ready;
  const category = await get(db, "SELECT id FROM product_categories WHERE normalized_name='vegetables'");
  assert.ok(category, "seed category exists");
  const owner = await run(db, `INSERT INTO users(name,email,password,role,status)
    VALUES('Backfill Farmer','backfill-owner@example.test','unused','farmer','active')`);
  const ownerTwo = await run(db, `INSERT INTO users(name,email,password,role,status)
    VALUES('Backfill Farmer Two','backfill-owner-two@example.test','unused','farmer','active')`);
  const ownerThree = await run(db, `INSERT INTO users(name,email,password,role,status)
    VALUES('Backfill Farmer Three','backfill-owner-three@example.test','unused','farmer','active')`);
  const ownerFour = await run(db, `INSERT INTO users(name,email,password,role,status)
    VALUES('Backfill Farmer Four','backfill-owner-four@example.test','unused','farmer','active')`);
  await run(db, `INSERT INTO farmer_applications(user_id,status,farm_name,full_name,public_id,city_village,district,state)
    VALUES(?, 'approved','Seed Farm','Seed Farmer',?,'Village','District','State')`, [owner.lastID, crypto.randomUUID()]);

  async function anchor(slug, name, anchorCategoryId = category.id) {
    const normalized = name.toLowerCase();
    const result = await run(db, `INSERT INTO products(name,normalized_name,description,price,price_minor,unit,normalized_unit,
      quantity,reserved_quantity,available,approval_status,category_id,owner_user_id,is_demo,updated_at,catalogue_seed_key)
      VALUES(?,?,?,1,100,'kg','kg',0,0,0,'pending',?,NULL,0,CURRENT_TIMESTAMP,?)`,
    [name, normalized, "anchor", anchorCategoryId, `m14:${slug}`]);
    return result.lastID;
  }
  async function listing(ownerId, name, { price = 20, anchorId = null } = {}) {
    const normalized = name.toLowerCase();
    const result = await run(db, `INSERT INTO products(owner_user_id,name,normalized_name,description,price,price_minor,
      unit,normalized_unit,quantity,reserved_quantity,available,approval_status,category_id,is_demo,updated_at,catalogue_product_id)
      VALUES(?,?,?,'farmer listing',?,?,'kg','kg',5,0,1,'approved',?,0,CURRENT_TIMESTAMP,?)`,
    [ownerId, name, normalized, price, Math.round(price * 100), category.id, anchorId]);
    return result.lastID;
  }

  const onionAnchor = await anchor("onion", "Onion");
  await anchor("tomato", "Tomato");
  await anchor("tomato-extra", "Tomato");
  const proposedId = await listing(owner.lastID, "Onion");
  const linkedConflictId = await listing(ownerTwo.lastID, "Onion", { anchorId: onionAnchor });
  const conflictId = await listing(ownerTwo.lastID, "Onion");
  const ambiguousId = await listing(ownerThree.lastID, "Tomato");
  const missingId = await listing(ownerFour.lastID, "Dragonfruit");
  await db.closeAsync();
  return { proposedId, linkedConflictId, conflictId, ambiguousId, missingId };
}

test("backfill dry-run is byte-for-byte read-only and does not apply pending migrations", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-backfill-dry-run-"));
  try {
    const sourcePath = path.join(directory, "source.sqlite");
    const copyPath = path.join(directory, "copy.sqlite");
    const ids = await seedDatabase(sourcePath);
    fs.copyFileSync(sourcePath, copyPath);

    // Simulate a database that still has migration 46 pending: its marker and one
    // index are absent. A normal db.js startup would apply both.
    const writable = new sqlite3.Database(copyPath);
    await sqlRun(writable, "DELETE FROM schema_migrations WHERE version=46");
    await sqlRun(writable, "DROP INDEX IF EXISTS idx_products_discovery_name");
    await closeRaw(writable);

    const before = await inspectDatabase(copyPath);
    const filesBefore = fs.readdirSync(directory).sort();
    assert.equal(before.migrations.some((row) => Number(row.version) === 46), false);
    assert.equal(before.schema.some((row) => row.name === "idx_products_discovery_name"), false);

    const stdout = execFileSync(process.execPath, [SCRIPT, "--dry-run"], {
      cwd: path.join(__dirname, ".."),
      env: { ...process.env, DB_FILE: copyPath, ENV_FILE: path.join(directory, "absent.env"), NODE_ENV: "test" },
      encoding: "utf8",
    });
    const result = JSON.parse(stdout);
    assert.equal(result.dryRun, true);
    assert.equal(result.scanned, 4);
    assert.equal(result.linked, 1);
    assert.equal(result.ambiguous, 1);
    assert.equal(result.unmatched, 1);
    assert.equal(result.conflicts, 1);
    assert.deepEqual(result.proposed.map((item) => item.product_id), [ids.proposedId]);
    assert.deepEqual(result.ambiguousListings.map((item) => item.product_id), [ids.ambiguousId]);
    assert.deepEqual(result.unmatchedListings.map((item) => item.product_id), [ids.missingId]);
    assert.deepEqual(result.conflictListings.map((item) => item.product_id), [ids.conflictId]);
    assert.equal(result.conflictListings[0].conflict_product_id, ids.linkedConflictId);

    const after = await inspectDatabase(copyPath);
    assert.deepEqual(after, before, "dry-run must not change bytes, schema, migrations, journal mode or row counts");
    assert.deepEqual(fs.readdirSync(directory).sort(), filesBefore, "dry-run must not create WAL or shared-memory files");
    assert.equal(after.migrations.some((row) => Number(row.version) === 46), false, "pending migration stays pending");
    assert.equal(after.schema.some((row) => row.name === "idx_products_discovery_name"), false, "pending migration index stays absent");
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("backfill rolls back every update when a failure happens after the first update", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-backfill-rollback-"));
  const db = database.createDatabase(path.join(directory, "rollback.sqlite"));
  try {
    await db.ready;
    const category = await get(db, "SELECT id FROM product_categories WHERE normalized_name='vegetables'");
    const ownerOne = await run(db, `INSERT INTO users(name,email,password,role,status)
      VALUES('Rollback One','rollback-one@example.test','unused','farmer','active')`);
    const ownerTwo = await run(db, `INSERT INTO users(name,email,password,role,status)
      VALUES('Rollback Two','rollback-two@example.test','unused','farmer','active')`);
    await run(db, `INSERT INTO products(name,normalized_name,description,price,price_minor,unit,normalized_unit,
      quantity,reserved_quantity,available,approval_status,category_id,owner_user_id,is_demo,updated_at,catalogue_seed_key)
      VALUES('Onion','onion','anchor',1,100,'kg','kg',0,0,0,'pending',?,NULL,0,CURRENT_TIMESTAMP,'m14:onion')`, [category.id]);
    for (const [ownerId, name] of [[ownerOne.lastID, "Onion"], [ownerTwo.lastID, "Onion"]]) {
      await run(db, `INSERT INTO products(owner_user_id,name,normalized_name,description,price,price_minor,
        unit,normalized_unit,quantity,reserved_quantity,available,approval_status,category_id,is_demo,updated_at)
        VALUES(?,?,?,'listing',20,2000,'kg','kg',5,0,1,'approved',?,0,CURRENT_TIMESTAMP)`,
      [ownerId, name, name.toLowerCase(), category.id]);
    }

    let updateCalls = 0;
    await assert.rejects(
      backfillCatalogueLinks(db, {
        onAfterUpdate: () => {
          updateCalls += 1;
          throw new Error("forced failure after first update");
        },
      }),
      /forced failure after first update/,
    );
    assert.equal(updateCalls, 1, "the failure occurs after at least one update");
    assert.equal((await all(db, "SELECT id FROM products WHERE owner_user_id IS NOT NULL AND catalogue_product_id IS NOT NULL")).length, 0,
      "the first update was rolled back with the whole run");

    const completed = await backfillCatalogueLinks(db);
    assert.equal(completed.linked, 2);
    assert.equal((await all(db, "SELECT id FROM products WHERE owner_user_id IS NOT NULL AND catalogue_product_id IS NOT NULL")).length, 2);
    const idempotent = await backfillCatalogueLinks(db);
    assert.equal(idempotent.linked, 0);
    assert.equal(idempotent.scanned, 0);
  } finally {
    await db.closeAsync().catch(() => {});
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("category breaks a tie only and a unique exact name/unit match does not require the same category", () => {
  const vegetables = { id: 1, name: "Tomato", normalized_name: "tomato", unit: "kg", normalized_unit: "kg", category_id: 10, catalogue_seed_key: "m14:tomato" };
  const fruits = { id: 2, name: "Tomato", normalized_name: "tomato", unit: "kg", normalized_unit: "kg", category_id: 20, catalogue_seed_key: "m14:tomato-fruit" };
  const unmatched = matchAnchor([vegetables], { name: "Tomato", unit: "kg", category_id: 20 });
  assert.equal(unmatched.status, "matched");
  assert.equal(unmatched.anchorId, 1, "a unique exact name and unit matches even with a different category");

  const tied = matchAnchor([vegetables, fruits], { name: "Tomato", unit: "kg", category_id: 20 });
  assert.equal(tied.status, "matched");
  assert.equal(tied.anchorId, 2, "category safely distinguishes the correct anchor");

  const unresolved = matchAnchor([vegetables, fruits], { name: "Tomato", unit: "kg", category_id: 30 });
  assert.equal(unresolved.status, "ambiguous", "category that matches none cannot guess between candidates");
  const noCategory = matchAnchor([vegetables, fruits], { name: "Tomato", unit: "kg", category_id: null });
  assert.equal(noCategory.status, "ambiguous");
  assert.equal(matchAnchor([vegetables], { name: "Tomato", unit: "piece", category_id: 10 }).status, "none");
});
