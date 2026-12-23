"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const testUrl = process.env.POSTGRES_TEST_DATABASE_URL ||
  (process.env.POSTGRES_INTEGRATION_TESTS === "1" ? process.env.DATABASE_URL : "");
const hasDb = Boolean(testUrl && testUrl.trim());

const root = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-marketplace-pg-"));
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "marketplace-pg-isolated-test-secret-never-use-in-production-123";
process.env.DB_FILE = path.join(root, "api.sqlite");
process.env.UPLOAD_DIR = path.join(root, "uploads");
process.env.ENV_FILE = path.join(root, "absent.env");
process.env.DATABASE_CLIENT = "sqlite";

const sqliteDb = require("../db");
const { createDatabaseHandle } = require("../databaseHandle");
const { createApp } = require("../index");
const { normalizeProductSearchText } = require("../productSearch");
const { runPostgresMigrations } = require("../postgres/migrationRunner");

async function request(base, url) {
  const response = await fetch(`${base}${url}`);
  const data = response.status === 204 ? null : await response.json();
  return { response, data };
}

// Build fixture dates from UTC calendar parts in JavaScript, independent of the
// PostgreSQL session timezone and independent of the SQL expression under test.
function utcDay(daysAgo = 0) {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - daysAgo))
    .toISOString().slice(0, 10);
}

test("PostgreSQL marketplace trending and price comparison compatibility", { skip: !hasDb }, async () => {
  const token = `MPG${process.pid}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase().replace(/[^A-Z0-9]/g, "");
  const pgEnv = {
    ...process.env,
    DATABASE_CLIENT: "postgres",
    DATABASE_URL: testUrl.trim(),
    DATABASE_SSL: process.env.DATABASE_SSL || "disable",
  };
  await runPostgresMigrations({ env: pgEnv, logger: { info() {} } });

  const pgDb = createDatabaseHandle({ env: pgEnv });
  assert.equal(pgDb.client, "postgres");
  if (process.env.EXPECTED_PG_TIMEZONE) {
    const timezone = await pgDb.queryOne("SELECT current_setting('TimeZone') AS timezone");
    assert.equal(timezone.timezone, process.env.EXPECTED_PG_TIMEZONE, "test runs in the requested PostgreSQL session timezone");
  }
  const created = { users: [], applications: [], categories: [], products: [] };
  let server;
  let base;

  const addCategory = async (name, { active = true, parentId = null } = {}) => {
    const key = `${token}-${name}`.toLowerCase();
    const row = await pgDb.queryOne(
      "INSERT INTO product_categories(name,normalized_name,slug,description,active,parent_id) VALUES($1,$2,$3,'',$4,$5) RETURNING id",
      [`${token} ${name}`, key, key, active, parentId]
    );
    created.categories.push(row.id);
    return row.id;
  };

  const addUser = async (name, role, status = "active") => {
    const row = await pgDb.queryOne(
      "INSERT INTO users(name,email,password,role,status,email_verified) VALUES($1,$2,'x',$3,$4,TRUE) RETURNING id",
      [`${token} ${name}`, `${token.toLowerCase()}-${role}-${created.users.length + 1}@example.test`, role, status]
    );
    created.users.push(row.id);
    return row.id;
  };

  const addFarmerApplication = async (userId, name) => {
    const row = await pgDb.queryOne(
      `INSERT INTO farmer_applications(user_id,public_id,status,farm_name,full_name,state,district,city_village,pincode,directory_consent)
       VALUES($1,$2,'approved',$3,$4,'Karnataka','Mysuru','Mysuru','570001',TRUE) RETURNING id`,
      [userId, crypto.randomUUID(), `${token} ${name}`, `${token} ${name}`]
    );
    created.applications.push(row.id);
  };

  const addProduct = async ({ owner, categoryId, name, updatedAt = null }) => {
    const row = await pgDb.queryOne(
      `INSERT INTO products(owner_user_id,name,normalized_name,description,price,price_minor,unit,normalized_unit,
        quantity,available,approval_status,category_id,created_at,updated_at)
       VALUES($1,$2,$3,'PostgreSQL marketplace regression fixture',20,2000,'kg','kg',10,TRUE,'approved',$4,
        '2025-12-01 00:00:00+00'::timestamptz,COALESCE($5::timestamptz,CURRENT_TIMESTAMP)) RETURNING id`,
      [owner, `${token} ${name}`, normalizeProductSearchText(`${token} ${name}`), categoryId, updatedAt]
    );
    created.products.push(row.id);
    return row.id;
  };

  const addActivity = async (productId, customerIds, daysAgo) => {
    const viewedDay = utcDay(daysAgo);
    for (const customerId of customerIds) {
      await pgDb.run(
        "INSERT INTO product_view_activity(product_id,customer_id,viewed_day) VALUES($1,$2,$3)",
        [productId, customerId, viewedDay]
      );
    }
  };

  try {
    const app = createApp({
      database: pgDb,
      sharedDatabase: pgDb,
      secret: process.env.JWT_SECRET,
      allowedOrigins: ["http://localhost:5173"],
    });
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    base = `http://127.0.0.1:${server.address().port}/api`;

    // Empty-result behavior: both endpoints answer 200 without SQLite-only function errors.
    const productCount = Number((await pgDb.queryOne("SELECT COUNT(*) AS count FROM products")).count);
    const emptyTrending = await request(base, "/marketplace/trending");
    assert.equal(emptyTrending.response.status, 200, JSON.stringify(emptyTrending.data));
    assert.ok(Array.isArray(emptyTrending.data.products));
    if (productCount === 0) assert.deepEqual(emptyTrending.data.products, []);

    const emptyComparison = await request(base, `/marketplace/price-comparison?q=${encodeURIComponent(`${token} Missing`)}`);
    assert.equal(emptyComparison.response.status, 200, JSON.stringify(emptyComparison.data));
    assert.deepEqual(emptyComparison.data.groups, []);

    const activeRoot = await addCategory("Active Root");
    const activeChild = await addCategory("Active Child", { parentId: activeRoot });
    const activeLeaf = await addCategory("Active Leaf", { parentId: activeChild });
    const inactiveRoot = await addCategory("Inactive Root", { active: false });
    const inactiveChild = await addCategory("Inactive Child", { parentId: inactiveRoot });
    const mixedRoot = await addCategory("Mixed Root");
    const mixedInactive = await addCategory("Mixed Inactive", { active: false, parentId: mixedRoot });
    const mixedLeaf = await addCategory("Mixed Leaf", { parentId: mixedInactive });

    const farmer = await addUser("Farmer", "farmer");
    await addFarmerApplication(farmer, "Farmer");
    const customers = [];
    for (let index = 0; index < 5; index += 1) customers.push(await addUser(`Customer ${index + 1}`, "customer"));
    const suspendedCustomer = await addUser("Suspended Customer", "customer", "suspended");

    const activeProduct = await addProduct({
      owner: farmer,
      categoryId: activeLeaf,
      name: "Active Tomato",
      updatedAt: "2026-01-02 03:04:05+00",
    });
    const boundaryProduct = await addProduct({ owner: farmer, categoryId: activeChild, name: "Boundary Tomato" });
    const oldProduct = await addProduct({ owner: farmer, categoryId: activeLeaf, name: "Old Tomato" });
    const inactiveAncestorProduct = await addProduct({ owner: farmer, categoryId: inactiveChild, name: "Inactive Ancestor Tomato" });
    const inactiveMiddleProduct = await addProduct({ owner: farmer, categoryId: mixedLeaf, name: "Inactive Middle Tomato" });
    const fourCustomerProduct = await addProduct({ owner: farmer, categoryId: activeLeaf, name: "Four Customer Tomato" });

    await addActivity(activeProduct, customers, 0);
    await addActivity(boundaryProduct, customers, 6);
    await addActivity(oldProduct, customers, 7);
    await addActivity(inactiveAncestorProduct, customers, 0);
    await addActivity(inactiveMiddleProduct, customers, 0);
    await addActivity(fourCustomerProduct, customers.slice(0, 4), 0);
    await addActivity(fourCustomerProduct, [suspendedCustomer], 0);

    const trending = await request(base, "/marketplace/trending");
    assert.equal(trending.response.status, 200, JSON.stringify(trending.data));
    const trendingIds = trending.data.products.map((product) => product.id);
    assert.ok(trendingIds.includes(activeProduct), "active product with five eligible customer views is trending");
    assert.ok(trendingIds.includes(boundaryProduct), "views exactly six days old remain inside the seven-day window");
    assert.equal(trendingIds.includes(oldProduct), false, "views seven days old are outside the window");
    assert.equal(trendingIds.includes(inactiveAncestorProduct), false, "inactive ancestor category hides a product");
    assert.equal(trendingIds.includes(inactiveMiddleProduct), false, "inactive intermediate category hides a product");
    assert.equal(trendingIds.includes(fourCustomerProduct), false, "four active customers are below the threshold");

    const activeName = `${token} Active Tomato`;
    const activeComparison = await request(base, `/marketplace/price-comparison?q=${encodeURIComponent(activeName)}&limit=10`);
    assert.equal(activeComparison.response.status, 200, JSON.stringify(activeComparison.data));
    assert.equal(activeComparison.data.groups.length, 1);
    const activeOffer = activeComparison.data.groups[0].offers.find((offer) => offer.product_id === activeProduct);
    assert.ok(activeOffer, "active-category offer is returned");
    const expectedUpdatedAt = (await pgDb.queryOne("SELECT updated_at FROM products WHERE id=$1", [activeProduct])).updated_at;
    assert.equal(activeOffer.listed_at, expectedUpdatedAt, "listing timestamp is read without an empty-string timestamp cast");

    const inactiveAncestorComparison = await request(base, `/marketplace/price-comparison?q=${encodeURIComponent(`${token} Inactive Ancestor Tomato`)}`);
    assert.equal(inactiveAncestorComparison.response.status, 200, JSON.stringify(inactiveAncestorComparison.data));
    assert.deepEqual(inactiveAncestorComparison.data.groups, [], "inactive ancestor category hides the offer");

    const inactiveMiddleComparison = await request(base, `/marketplace/price-comparison?q=${encodeURIComponent(`${token} Inactive Middle Tomato`)}`);
    assert.equal(inactiveMiddleComparison.response.status, 200, JSON.stringify(inactiveMiddleComparison.data));
    assert.deepEqual(inactiveMiddleComparison.data.groups, [], "inactive intermediate category hides the offer");

    const oldComparison = await request(base, `/marketplace/price-comparison?q=${encodeURIComponent(`${token} Old Tomato`)}`);
    assert.equal(oldComparison.response.status, 200, JSON.stringify(oldComparison.data));
    assert.ok(oldComparison.data.groups.some((group) => group.offers.some((offer) => offer.product_id === oldProduct)), "price comparison has no activity date filter");

    const unfilteredComparison = await request(base, "/marketplace/price-comparison?limit=5");
    assert.equal(unfilteredComparison.response.status, 200, JSON.stringify(unfilteredComparison.data));
    assert.ok(Array.isArray(unfilteredComparison.data.groups));
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    try {
      if (created.products.length) {
        await pgDb.run("DELETE FROM product_view_activity WHERE product_id = ANY($1::int[])", [created.products]);
        await pgDb.run("DELETE FROM products WHERE id = ANY($1::int[])", [created.products]);
      }
      if (created.applications.length) {
        await pgDb.run("DELETE FROM farmer_applications WHERE id = ANY($1::int[])", [created.applications]);
      }
      if (created.users.length) {
        await pgDb.run("DELETE FROM users WHERE id = ANY($1::int[])", [created.users]);
      }
      for (const categoryId of [...created.categories].reverse()) {
        await pgDb.run("DELETE FROM product_categories WHERE id=$1", [categoryId]);
      }
    } finally {
      await pgDb.close();
      await sqliteDb.closeAsync().catch(() => {});
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});
