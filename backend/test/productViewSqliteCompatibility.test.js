"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const jwt = require("jsonwebtoken");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-product-view-sqlite-"));
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "product-view-sqlite-isolated-test-secret-never-use-in-production-123";
process.env.DB_FILE = path.join(root, "api.sqlite");
process.env.UPLOAD_DIR = path.join(root, "uploads");
process.env.ENV_FILE = path.join(root, "absent.env");
process.env.DATABASE_CLIENT = "sqlite";

const db = require("../db");
const { get, run } = require("../sqlite");
const { createApp } = require("../index");
const { normalizeProductSearchText } = require("../productSearch");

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

function utcDay(daysAgo = 0) {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - daysAgo))
    .toISOString().slice(0, 10);
}

test("SQLite product-view recording keeps the 30-day retention policy", async () => {
  await db.ready;
  const category = await get(db, "SELECT id FROM product_categories WHERE active=1 ORDER BY id LIMIT 1");
  assert.ok(category, "a seeded active category exists");

  const token = `PVSQ${process.pid}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase().replace(/[^A-Z0-9]/g, "");
  const created = { users: [], applications: [], products: [], sessions: [] };
  let server;
  try {
    const addUser = async (name, role, createdAt = null) => {
      const result = await run(db,
        `INSERT INTO users(name,email,password,role,status,email_verified,created_at)
         VALUES(?,?,'x',?,'active',1,COALESCE(?,CURRENT_TIMESTAMP))`,
        [`${token} ${name}`, `${token.toLowerCase()}-${role}-${created.users.length + 1}@example.test`, role, createdAt]);
      created.users.push(result.lastID);
      return result.lastID;
    };

    const farmer = await addUser("Farmer", "farmer");
    const application = await run(db,
      `INSERT INTO farmer_applications(user_id,public_id,status,farm_name,full_name,directory_consent)
       VALUES(?,?,'approved',?,?,1)`,
      [farmer, crypto.randomUUID(), `${token} Farm`, `${token} Farmer`]);
    created.applications.push(application.lastID);
    const customer = await addUser("Customer", "customer", new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString());

    const product = await run(db,
      `INSERT INTO products(owner_user_id,name,normalized_name,description,price,price_minor,unit,normalized_unit,
        quantity,available,approval_status,category_id,updated_at)
       VALUES(?,?,?,'SQLite product-view regression fixture',20,2000,'kg','kg',10,1,'approved',?,CURRENT_TIMESTAMP)`,
      [farmer, `${token} View Tomato`, normalizeProductSearchText(`${token} View Tomato`), category.id]);
    const productId = product.lastID;
    created.products.push(productId);

    const now = new Date();
    const sessionId = crypto.randomUUID();
    await run(db,
      `INSERT INTO sessions(id,user_id,refresh_token_hash,csrf_token,created_at,last_used_at,expires_at,idle_expires_at,absolute_expires_at)
       VALUES(?,?,?,?,?,?,?,?,?)`,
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
      ]);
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
      await run(db, "INSERT INTO product_view_activity(product_id,customer_id,viewed_day) VALUES(?,?,?)",
        [productId, customer, viewedDay]);
    }

    const app = createApp({
      database: db,
      secret: process.env.JWT_SECRET,
      allowedOrigins: ["http://localhost:5173"],
    });
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const base = `http://127.0.0.1:${server.address().port}/api`;

    const issued = await request(base, `/customer-experience/recently-viewed/${productId}/view-token`, {
      token: accessToken,
      method: "POST",
      body: {},
    });
    assert.equal(issued.response.status, 201, JSON.stringify(issued.data));

    const viewed = await request(base, `/customer-experience/recently-viewed/${productId}`, {
      token: accessToken,
      method: "POST",
      body: { view_token: issued.data.view_token },
    });
    assert.equal(viewed.response.status, 204, "view recording and 30-day cleanup succeed");

    const count = async (viewedDay) => Number((await get(db,
      "SELECT COUNT(*) AS n FROM product_view_activity WHERE product_id=? AND customer_id=? AND viewed_day=?",
      [productId, customer, viewedDay])).n);
    assert.equal(await count(utcDay(0)), 1, "today's view is recorded");
    assert.equal(await count(oldDay), 0, "31-day-old activity is removed");
    assert.equal(await count(boundaryDay), 1, "30-day boundary activity is retained");
    assert.equal(await count(recentDay), 1, "recent activity is retained");

    const recentView = await get(db, "SELECT COUNT(*) AS n FROM customer_recent_views WHERE customer_id=? AND product_id=?", [customer, productId]);
    assert.equal(Number(recentView.n), 1, "recently viewed row is stored");
    const usedToken = await get(db, "SELECT COUNT(*) AS n FROM product_view_tokens WHERE customer_id=? AND product_id=? AND used_at IS NOT NULL", [customer, productId]);
    assert.equal(Number(usedToken.n), 1, "view token is consumed");
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    await db.closeAsync().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  }
});
