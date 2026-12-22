"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

process.env.NODE_ENV = "test";
process.env.DEPLOYMENT_ENV = "test";
process.env.M3_TEST_SECURITY_BYPASS = "true";
process.env.JWT_SECRET = "demo-checkout-protection-test-secret";
process.env.DB_FILE = ":memory:";
process.env.ENV_FILE = path.join(os.tmpdir(), "absent.env");
process.env.ORDER_RATE_LIMIT_MAX = "1000";
process.env.EMAIL_PROVIDER = "test";
process.env.ORDER_ADDRESS_ENCRYPTION_ACTIVE_KEY_VERSION = "1";
process.env.ORDER_ADDRESS_ENCRYPTION_KEY_V1 = "dd".repeat(32);

const database = require("../db");
const { all, get, run } = require("../sqlite");
const { createApp } = require("../index");

const ADDRESS = { name: "Demo Guard Customer", phone: "+91 98765 43210", street: "1 Demo Road", city: "Mysuru", pincode: "570001" };

async function harness(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "demo-checkout-"));
  const db = database.createDatabase(path.join(directory, "demo-checkout.sqlite"));
  await db.ready;
  const app = createApp({ database: db, secret: process.env.JWT_SECRET });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const api = {
    db,
    close: () => new Promise((resolve) => server.close(resolve)),
    async request(url, options = {}) {
      const headers = { ...(options.headers || {}) };
      if (options.body !== undefined) headers["Content-Type"] = "application/json";
      if (options.token) headers.Authorization = `Bearer ${options.token}`;
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api${url}`, {
        method: options.method || "GET",
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
      });
      return { status: response.status, data: await response.json().catch(() => null) };
    },
  };
  t.after(async () => {
    await api.close();
    await db.closeAsync().catch(() => {});
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return api;
}

async function signup(api, name, role = "customer") {
  const email = `${name.toLowerCase().replace(/\s+/g, "-")}-${Date.now()}@example.test`;
  const response = await api.request("/auth/signup", {
    method: "POST",
    body: { name, email, password: "demo-checkout-password-123" },
  });
  assert.equal(response.status, 201, JSON.stringify(response.data));
  const userId = response.data.user.id;
  await run(api.db, "UPDATE users SET email_verified=1,role=?,is_admin=? WHERE id=?", [role, role === "admin" ? 1 : 0, userId]);
  if (role === "farmer") {
    await run(api.db, "INSERT INTO farmer_applications(user_id,status,farm_name,full_name) VALUES(?,'approved',?,?)", [userId, `${name} Farm`, name]);
  }
  return { ...response.data, userId };
}

async function categoryId(db) {
  return (await get(db, "SELECT id FROM product_categories WHERE active=1 AND parent_id IS NULL ORDER BY id LIMIT 1")).id;
}

test("demo products are rejected from checkout while genuine products remain orderable", async (t) => {
  const api = await harness(t);
  const customer = await signup(api, "Demo Guard Customer");
  const farmer = await signup(api, "Demo Guard Farmer", "farmer");

  const category = await categoryId(api.db);
  const demoResult = await run(api.db, `INSERT INTO products(name,normalized_name,description,price,price_minor,unit,normalized_unit,quantity,reserved_quantity,available,approval_status,category_id,owner_user_id,is_demo,updated_at)
    VALUES('Demo Guard Product','demo guard product','',10,1000,'kg','kg',5,0,1,'approved',?,NULL,1,CURRENT_TIMESTAMP)`, [category]);
  const demoProductId = demoResult.lastID;

  const genuineResult = await run(api.db, `INSERT INTO products(owner_user_id,name,normalized_name,description,price,price_minor,unit,normalized_unit,quantity,reserved_quantity,available,approval_status,category_id,is_demo,updated_at)
    VALUES(?, 'Genuine Guard Product','genuine guard product','',10,1000,'kg','kg',5,0,1,'approved',?,0,CURRENT_TIMESTAMP)`, [farmer.userId, category]);
  const genuineProductId = genuineResult.lastID;

  const demoCheckout = await api.request("/orders", {
    method: "POST",
    token: customer.accessToken,
    body: { items: [{ productId: demoProductId, quantity: 1 }], address: ADDRESS },
  });
  assert.equal(demoCheckout.status, 400, JSON.stringify(demoCheckout.data));
  assert.match(demoCheckout.data.error, /unavailable/i);

  const genuineCheckout = await api.request("/orders", {
    method: "POST",
    token: customer.accessToken,
    body: { items: [{ productId: genuineProductId, quantity: 1 }], address: ADDRESS },
  });
  assert.equal(genuineCheckout.status, 201, JSON.stringify(genuineCheckout.data));
});