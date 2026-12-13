const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-m122-"));
process.env.NODE_ENV = "test";
process.env.ORDER_ADDRESS_ENCRYPTION_ACTIVE_KEY_VERSION = "1";
process.env.ORDER_ADDRESS_ENCRYPTION_KEY_V1 = "dd".repeat(32);
process.env.JWT_SECRET = "test-only-secret-which-is-not-a-real-key-123456";
process.env.DB_FILE = path.join(tempRoot, "m122.sqlite");
process.env.ENV_FILE = path.join(tempRoot, "no-env-file");
process.env.ORDER_CANCEL_RATE_LIMIT_MAX = "2";
process.env.ORDER_RATE_LIMIT_WINDOW_MS = "60000";
const db = require("../db");
const { createApp } = require("../index");
const { run, get, all, transaction } = require("../sqlite");
const { createSessionInTransaction } = require("../authSessions");
const { applyPaymentSucceeded, applyRefundSucceeded, bindProviderPaymentIntent } = require("../orderLifecycle");
const jwt = require("jsonwebtoken");
const secret = process.env.JWT_SECRET;

async function main(t) {
  await db.ready;
  const app = createApp({ database: db, secret, allowedOrigins: ["http://localhost:5173"] });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  t.after(async () => { await new Promise((r) => server.close(r)); await db.closeAsync().catch(() => {}); fs.rmSync(tempRoot, { recursive: true, force: true }); });

  async function request(pathname, { token, method = "GET", body } = {}) {
    const headers = { ...(body === undefined ? {} : { "Content-Type": "application/json" }) };
    if (token) headers.Authorization = `Bearer ${token}`;
    const response = await fetch(`${base}${pathname}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    let data = null; try { data = await response.json(); } catch {}
    return { response, data };
  }

  const su = await request("/auth/signup", { method: "POST", body: { name: "Cust", email: "c@example.test", password: "password-1234567890" } });
  const userToken = su.data.accessToken; const userId = su.data.user.id;
  await run(db, "UPDATE users SET email_verified=1, email_verified_at=COALESCE(email_verified_at,CURRENT_TIMESTAMP) WHERE id=?", [userId]);
  const sa = await request("/auth/signup", { method: "POST", body: { name: "Admin", email: "a@example.test", password: "password-1234567890" } });
  const adminId = sa.data.user.id;
  await run(db, "UPDATE users SET role='admin', is_admin=1, email_verified=1, mfa_enabled=1 WHERE id=?", [adminId]);
  // M23.10: real session row with a completed second factor for the admin gate.
  const adminUser = await get(db, "SELECT * FROM users WHERE id=?", [adminId]);
  let adminSession;
  await transaction(db, async () => {
    adminSession = await createSessionInTransaction(db, adminUser,
      { get: () => "M23.10 m1.2.2 remediation test", ip: "127.0.0.1", socket: { remoteAddress: "127.0.0.1" } },
      secret, { mfaCompleted: true });
  });
  const adminToken = adminSession.response.accessToken;

  // no-store headers
  {
    const u = await fetch(`${base}/orders`);
    assert.equal(u.headers.get("cache-control"), "no-store");
    const l = await fetch(`${base}/orders`, { headers: { Authorization: `Bearer ${userToken}` } });
    assert.equal(l.headers.get("cache-control"), "no-store");
    const d = await fetch(`${base}/orders/999999`, { headers: { Authorization: `Bearer ${userToken}` } });
    assert.equal(d.headers.get("cache-control"), "no-store");
  }

  // cancellation rate limit
  {
    const cat = await get(db, "SELECT id FROM product_categories WHERE active=1 ORDER BY id LIMIT 1");
    const prod = await run(db, "INSERT INTO products(owner_user_id,name,normalized_name,description,price,price_minor,category_id,unit,normalized_unit,quantity,reserved_quantity,available,approval_status,updated_at) VALUES(NULL,'P','p','',10,1000,?,'kg','kg',5,0,1,'approved',CURRENT_TIMESTAMP)", [cat.id]);
    const o1 = await request("/orders", { token: userToken, method: "POST", body: { items: [{ productId: prod.lastID, quantity: 1 }], address: { name: "Test Customer", phone: "+91 98765 43210", street: "12 Test Road", city: "Mysuru", pincode: "570001" } } });
    assert.equal(o1.response.status, 201);
    const c1 = await request(`/orders/${o1.data.order.id}/cancel`, { token: userToken, method: "POST" });
    assert.ok([200, 409].includes(c1.response.status));
    const o2 = await request("/orders", { token: userToken, method: "POST", body: { items: [{ productId: prod.lastID, quantity: 1 }], address: { name: "Test Customer", phone: "+91 98765 43210", street: "12 Test Road", city: "Mysuru", pincode: "570001" } } });
    const c2 = await request(`/orders/${o2.data.order.id}/cancel`, { token: userToken, method: "POST" });
    assert.ok([200, 409].includes(c2.response.status));
    const o3 = await request("/orders", { token: userToken, method: "POST", body: { items: [{ productId: prod.lastID, quantity: 1 }], address: { name: "Test Customer", phone: "+91 98765 43210", street: "12 Test Road", city: "Mysuru", pincode: "570001" } } });
    if (o3.data?.order?.id) {
      const c3 = await request(`/orders/${o3.data.order.id}/cancel`, { token: userToken, method: "POST" });
      assert.equal(c3.response.status, 429);
    }
  }

  // product deletion 409
  {
    const farmerSignup = await request("/auth/signup", { method: "POST", body: { name: "Farmer", email: "f@example.test", password: "password-1234567890" } });
    const farmerToken = farmerSignup.data.accessToken;
    const farmerId = farmerSignup.data.user.id;
    await run(db, "UPDATE users SET role='farmer', status='active', email_verified=1 WHERE id=?", [farmerId]);
    await run(db, "INSERT INTO farmer_applications(user_id,status,directory_consent) VALUES(?, 'approved', 1)", [farmerId]);
    const cat = await get(db, "SELECT id FROM product_categories WHERE active=1 ORDER BY id LIMIT 1");
    const prod = await run(db, "INSERT INTO products(owner_user_id,name,normalized_name,description,price,price_minor,category_id,unit,normalized_unit,quantity,reserved_quantity,available,approval_status,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,CURRENT_TIMESTAMP)", [farmerId, "DelProd", "delprod", "", 10, 1000, cat.id, "kg", "kg", 5, 0, 1, "approved"]);
    const productId = prod.lastID;
    const itemJson = JSON.stringify([{ productId, qty: 1, name: "DelProd", price: 10 }]);
    await run(db, "INSERT INTO orders(user_id,items,total,status,payment_status,currency,address,inventory_reserved,legacy) VALUES(?,?,?,'pending_payment','pending','INR','{}',0,0)", [userId, itemJson, 10]);
    const del = await request(`/products/mine/${productId}`, { token: farmerToken, method: "DELETE" });
    assert.equal(del.response.status, 409);
  }

  // analytics paid/refund totals
  {
    const stats = await request("/admin/stats", { token: adminToken });
    assert.equal(stats.response.status, 200);
    assert.ok(typeof stats.data.netRealizedRevenue === "number");
    assert.ok(typeof stats.data.grossCapturedRevenue === "number");
    assert.ok(typeof stats.data.totalRefunded === "number");
    assert.ok(stats.data.currencies && typeof stats.data.currencies === "object");
  }

  // worker maxAttempts=1 prevents retry
  {
    const { startPaymentApplicationRetryWorker } = require("../orderLifecycle");
    const o = await (async () => {
      const user = await run(db, "INSERT INTO users(name,email,password,role,status) VALUES('B3','b3@example.test','x','customer','active')");
      const cat = await get(db, "SELECT id FROM product_categories WHERE active=1 ORDER BY id LIMIT 1");
      const prod = await run(db, "INSERT INTO products(owner_user_id,name,normalized_name,description,price,price_minor,category_id,unit,normalized_unit,quantity,reserved_quantity,available,approval_status,updated_at) VALUES(NULL,'R3','r3','',10,1000,?,'kg','kg',2,1,1,'approved',CURRENT_TIMESTAMP)", [cat.id]);
      const itemJson = JSON.stringify([{ productId: prod.lastID, qty: 1, name: "R3", price: 10 }]);
      const placed = await run(db, "INSERT INTO orders(user_id,items,total,status,payment_status,currency,address,inventory_reserved,legacy,reservation_expires_at) VALUES(?,?,?,'pending_payment','pending','INR','{}',1,0,'2099-01-01 00:00:00')", [user.lastID, itemJson, 10]);
      return { orderId: placed.lastID };
    })();
    await run(db, "INSERT OR IGNORE INTO payment_providers(provider,display_name,active) VALUES('testpay','Test Provider',1)");
    const ins = await run(db, "INSERT INTO payment_event_ingestions(provider,provider_event_id,event_type,amount_minor,currency,provider_payment_intent_id,provider_payment_reference,order_id,verified_at,received_at,legacy_evidence,source,created_at) VALUES('testpay','evt-max1','payment.succeeded',1000,'INR','intent-x','ref-x',?,'2026-12-05T10:11:12','2026-12-05T10:11:12',0,'verified_capture',CURRENT_TIMESTAMP)", [o.orderId]);
    await run(db, "INSERT INTO payment_event_processing_outcomes(ingestion_id,order_id,outcome,reason,ledger,created_at) VALUES(? ,?,'failed','boom','none',CURRENT_TIMESTAMP)", [ins.lastID, o.orderId]);
    const w = startPaymentApplicationRetryWorker(db, { intervalMs: 100000, batchSize: 10, maxAttempts: 1, isShuttingDown: () => false });
    await w.ready;
    const orderRow = await get(db, "SELECT payment_status FROM orders WHERE id=?", [o.orderId]);
    assert.equal(orderRow.payment_status, "pending");
    w.stop();
  }

  // worker stop drains
  {
    const { startPaymentApplicationRetryWorker } = require("../orderLifecycle");
    const w = startPaymentApplicationRetryWorker(db, { intervalMs: 100000, batchSize: 1, maxAttempts: 5, isShuttingDown: () => false });
    await w.ready;
    const p = w.stop();
    if (p && typeof p.then === "function") await p;
  }
}

test("m1.2.2 remediation", async (t) => { await main(t); });
