"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const jwt = require("jsonwebtoken");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const testUrl = process.env.POSTGRES_TEST_DATABASE_URL ||
  (process.env.POSTGRES_INTEGRATION_TESTS === "1" ? process.env.DATABASE_URL : "");
const hasDb = Boolean(testUrl && testUrl.trim());

const root = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-product-view-pg-"));
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "product-view-pg-isolated-test-secret-never-use-in-production-123";
process.env.DB_FILE = path.join(root, "api.sqlite");
process.env.UPLOAD_DIR = path.join(root, "uploads");
process.env.ENV_FILE = path.join(root, "absent.env");
process.env.DATABASE_CLIENT = "sqlite";

const sqliteDb = require("../db");
const { createDatabaseHandle } = require("../databaseHandle");
const { createApp } = require("../index");
const { normalizeProductSearchText } = require("../productSearch");
const { runPostgresMigrations } = require("../postgres/migrationRunner");

async function request(base, url, { token, method = "GET", body } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(`${base}${url}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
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

test("PostgreSQL product-view recording cleans old activity with a UTC cutoff", { skip: !hasDb }, async () => {
  const token = `PVPG${process.pid}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase().replace(/[^A-Z0-9]/g, "");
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

  const created = { users: [], applications: [], categories: [], products: [], sessions: [] };
  let server;
  let base;
  try {
    const addUser = async (name, role, { createdAt = null } = {}) => {
      const row = await pgDb.queryOne(
        `INSERT INTO users(name,email,password,role,status,email_verified,created_at)
         VALUES($1,$2,'x',$3,'active',TRUE,COALESCE($4::timestamptz,CURRENT_TIMESTAMP)) RETURNING id`,
        [`${token} ${name}`, `${token.toLowerCase()}-${role}-${created.users.length + 1}@example.test`, role, createdAt]
      );
      created.users.push(row.id);
      return row.id;
    };
    const category = await pgDb.queryOne(
      "INSERT INTO product_categories(name,normalized_name,slug,description,active,parent_id) VALUES($1,$2,$3,'',TRUE,NULL) RETURNING id",
      [`${token} Category`, `${token}-category`.toLowerCase(), `${token}-category`.toLowerCase()]
    );
    created.categories.push(category.id);

    const farmer = await addUser("Farmer", "farmer");
    const application = await pgDb.queryOne(
      `INSERT INTO farmer_applications(user_id,public_id,status,farm_name,full_name,state,district,city_village,pincode,directory_consent)
       VALUES($1,$2,'approved',$3,$4,'Karnataka','Mysuru','Mysuru','570001',TRUE) RETURNING id`,
      [farmer, crypto.randomUUID(), `${token} Farm`, `${token} Farmer`]
    );
    created.applications.push(application.id);
    const customer = await addUser("Customer", "customer", {
      createdAt: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString(),
    });
    const product = await pgDb.queryOne(
      `INSERT INTO products(owner_user_id,name,normalized_name,description,price,price_minor,unit,normalized_unit,
        quantity,available,approval_status,category_id,created_at,updated_at)
       VALUES($1,$2,$3,'PostgreSQL product-view regression fixture',20,2000,'kg','kg',10,TRUE,'approved',$4,
        CURRENT_TIMESTAMP,CURRENT_TIMESTAMP) RETURNING id`,
      [farmer, `${token} View Tomato`, normalizeProductSearchText(`${token} View Tomato`), category.id]
    );
    created.products.push(product.id);

    const now = new Date();
    const sessionId = crypto.randomUUID();
    await pgDb.run(
      `INSERT INTO sessions(id,user_id,refresh_token_hash,csrf_token,created_at,last_used_at,expires_at,idle_expires_at,absolute_expires_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        sessionId,
        customer,
        crypto.createHash("sha256").update(sessionId).digest("hex"),
        `csrf-${sessionId}`,
        now.toISOString(),
        now.toISOString(),
        new Date(now.getTime() + 48 * 60 * 60 * 1000).toISOString(),
        new Date(now.getTime() + 24 * 60 * 60 * 1000).toISOString(),
        new Date(now.getTime() + 48 * 60 * 60 * 1000).toISOString(),
      ]
    );
    created.sessions.push(sessionId);
    const accessToken = jwt.sign({ sub: String(customer), sid: sessionId }, process.env.JWT_SECRET, {
      algorithm: "HS256",
      expiresIn: "1h",
      issuer: "farmer-store",
      audience: "farmer-store-api",
    });

    const oldDay = utcDay(31);
    const boundaryDay = utcDay(30);
    const recentDay = utcDay(1);
    for (const viewedDay of [oldDay, boundaryDay, recentDay]) {
      await pgDb.run(
        "INSERT INTO product_view_activity(product_id,customer_id,viewed_day) VALUES($1,$2,$3)",
        [product.id, customer, viewedDay]
      );
    }
    const oldBefore = await pgDb.queryOne(
      "SELECT COUNT(*) AS count FROM product_view_activity WHERE product_id=$1 AND customer_id=$2 AND viewed_day=$3",
      [product.id, customer, oldDay]
    );
    assert.equal(Number(oldBefore.count), 1, "old activity is present before the view is recorded");

    const app = createApp({
      database: pgDb,
      sharedDatabase: pgDb,
      secret: process.env.JWT_SECRET,
      allowedOrigins: ["http://localhost:5173"],
    });
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    base = `http://127.0.0.1:${server.address().port}/api`;

    const issued = await request(base, `/customer-experience/recently-viewed/${product.id}/view-token`, {
      token: accessToken,
      method: "POST",
      body: {},
    });
    assert.equal(issued.response.status, 201, JSON.stringify(issued.data));

    const viewed = await request(base, `/customer-experience/recently-viewed/${product.id}`, {
      token: accessToken,
      method: "POST",
      body: { view_token: issued.data.view_token },
    });
    assert.equal(viewed.response.status, 204, "view recording and 30-day cleanup succeed");

    const todayCount = await pgDb.queryOne(
      "SELECT COUNT(*) AS count FROM product_view_activity WHERE product_id=$1 AND customer_id=$2 AND viewed_day=$3",
      [product.id, customer, utcDay(0)]
    );
    assert.equal(Number(todayCount.count), 1, "today's view is recorded");

    const oldAfter = await pgDb.queryOne(
      "SELECT COUNT(*) AS count FROM product_view_activity WHERE product_id=$1 AND customer_id=$2 AND viewed_day=$3",
      [product.id, customer, oldDay]
    );
    assert.equal(Number(oldAfter.count), 0, "31-day-old activity is removed");

    const boundaryAfter = await pgDb.queryOne(
      "SELECT COUNT(*) AS count FROM product_view_activity WHERE product_id=$1 AND customer_id=$2 AND viewed_day=$3",
      [product.id, customer, boundaryDay]
    );
    assert.equal(Number(boundaryAfter.count), 1, "30-day boundary activity is retained");

    const recentAfter = await pgDb.queryOne(
      "SELECT COUNT(*) AS count FROM product_view_activity WHERE product_id=$1 AND customer_id=$2 AND viewed_day=$3",
      [product.id, customer, recentDay]
    );
    assert.equal(Number(recentAfter.count), 1, "recent activity is retained");

    const recentView = await pgDb.queryOne(
      "SELECT COUNT(*) AS count FROM customer_recent_views WHERE customer_id=$1 AND product_id=$2",
      [customer, product.id]
    );
    assert.equal(Number(recentView.count), 1, "recently viewed row is stored");

    const usedToken = await pgDb.queryOne(
      "SELECT COUNT(*) AS count FROM product_view_tokens WHERE customer_id=$1 AND product_id=$2 AND used_at IS NOT NULL",
      [customer, product.id]
    );
    assert.equal(Number(usedToken.count), 1, "view token is consumed");
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    try {
      if (created.products.length) {
        await pgDb.run("DELETE FROM product_view_activity WHERE product_id = ANY($1::int[])", [created.products]);
        await pgDb.run("DELETE FROM customer_recent_views WHERE product_id = ANY($1::int[])", [created.products]);
        await pgDb.run("DELETE FROM product_view_tokens WHERE product_id = ANY($1::int[])", [created.products]);
        await pgDb.run("DELETE FROM products WHERE id = ANY($1::int[])", [created.products]);
      }
      if (created.sessions.length) await pgDb.run("DELETE FROM sessions WHERE id = ANY($1::text[])", [created.sessions]);
      if (created.applications.length) await pgDb.run("DELETE FROM farmer_applications WHERE id = ANY($1::int[])", [created.applications]);
      if (created.users.length) await pgDb.run("DELETE FROM users WHERE id = ANY($1::int[])", [created.users]);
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
