"use strict";

// M23.6.1: the exception routes must keep every M23.5 authorization control with
// the test bypass switched off. Rejections must not write audit rows, order
// events, or notifications.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-m2361-no-bypass-"));
Object.assign(process.env, {
  NODE_ENV: "test", DEPLOYMENT_ENV: "test", M3_TEST_SECURITY_BYPASS: "false",
  JWT_SECRET: "m2361-no-bypass-test-secret-never-use-in-production-123456",
  AUTH_RATE_LIMIT_HMAC_SECRET: "m2361-no-bypass-hmac-test-secret-never-use-in-production-123456",
  DB_FILE: path.join(root, "default.sqlite"), ENV_FILE: path.join(root, "absent.env"),
  EMAIL_PROVIDER: "test", EMAIL_OUTBOX_ENCRYPTION_KEY: "33".repeat(32),
  ORDER_ADDRESS_ENCRYPTION_ACTIVE_KEY_VERSION: "1", ORDER_ADDRESS_ENCRYPTION_KEY_V1: "44".repeat(32),
});

const database = require("../db");
const { createApp } = require("../index");
const config = require("../config");
const { createSessionInTransaction } = require("../authSessions");
const { all, get, run, transaction } = require("../sqlite");

async function userSession(db, { name, role, email, mfaEnabled = false, mfaCompleted = false, emailVerified = true }) {
  const inserted = await run(db, `INSERT INTO users(name,email,password,password_hash,role,status,email_verified,mfa_enabled,is_admin)
    VALUES(?,?, 'test-only-password','test-only-password',?,'active',?,?,?)`,
  [name, email, role, emailVerified ? 1 : 0, mfaEnabled ? 1 : 0, role === "admin" ? 1 : 0]);
  if (role === "farmer") await run(db,
    "INSERT INTO farmer_applications(user_id,status,farm_name,full_name) VALUES(?,'approved',?,?)", [inserted.lastID, `${name} Farm`, name]);
  const user = await get(db, "SELECT * FROM users WHERE id=?", [inserted.lastID]);
  const req = { get: () => "M23.6.1 no-bypass integration test", ip: "127.0.0.1", socket: { remoteAddress: "127.0.0.1" } };
  let session;
  await transaction(db, async tx => {
    session = await createSessionInTransaction(tx || db, user, req, config.jwtSecret, { mfaCompleted: mfaEnabled || mfaCompleted });
    // Model a legacy incomplete session only for the negative authorization case.
    if (mfaEnabled && !mfaCompleted) await run(tx || db, "UPDATE sessions SET mfa_completed_at=NULL WHERE id=?", [
      require("jsonwebtoken").decode(session.response.accessToken).sid
    ]);
  });
  return { id: inserted.lastID, token: session.response.accessToken, refresh: session.refresh, csrf: session.csrf };
}

async function exceptionFixture(db, { customerId, farmerId, adminId }) {
  const orderId = (await run(db, `INSERT INTO orders(user_id,items,total,status,payment_status,address,created_at)
    VALUES(?,'[]',10,'confirmed','paid','{}','2026-02-01 00:00:00')`, [customerId])).lastID;
  const fulfillmentId = (await run(db, `INSERT INTO order_fulfillments(order_id,status,items_snapshot_json,
    farmer_user_id,responsible_farmer_user_id,created_at,updated_at)
    VALUES(?,'confirmed','{"items":[]}',?,?,'2026-02-01 00:00:00','2026-02-01 00:00:00')`,
  [orderId, farmerId, farmerId])).lastID;
  const exceptionId = (await run(db, `INSERT INTO order_delivery_exceptions
    (order_id,fulfillment_id,status,reason,opened_by_user_id,created_at,updated_at)
    VALUES(?,?,'open','Customer could not be reached at the delivery PIN',?,'2026-02-02 00:00:00','2026-02-02 00:00:00')`,
  [orderId, fulfillmentId, adminId])).lastID;
  return { orderId, fulfillmentId, exceptionId };
}

test("exception routes enforce authentication, admin MFA, CSRF and side-effect isolation without the bypass", async (t) => {
  assert.equal(config.testSecurityBypass, false);
  const db = database.createDatabase(path.join(root, "fixture.sqlite"));
  await db.ready;
  const app = createApp({ database: db, secret: config.jwtSecret });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await db.closeAsync().catch(() => {});
    await database.closeAsync().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const request = async (url, { token, method = "GET", body, csrfSession } = {}) => {
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (csrfSession) {
      headers.Cookie = `fs_refresh=${csrfSession.refresh}; fs_csrf=${csrfSession.csrf}`;
      headers["X-CSRF-Token"] = csrfSession.csrf;
    }
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api${url}`, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, headers: response.headers, data: await response.json().catch(() => null) };
  };

  const customer = await userSession(db, { name: "M2361 No Bypass Buyer", role: "customer", email: "m2361-nb-buyer@example.test" });
  const farmer = await userSession(db, { name: "M2361 No Bypass Farmer", role: "farmer", email: "m2361-nb-farmer@example.test" });
  const admin = await userSession(db, { name: "M2361 No Bypass Admin", role: "admin", email: "m2361-nb-admin@example.test", mfaEnabled: true, mfaCompleted: true });
  const adminNoMfa = await userSession(db, { name: "M2361 No MFA Admin", role: "admin", email: "m2361-nb-admin-nomfa@example.test", mfaEnabled: true });
  const adminUnverified = await userSession(db, { name: "M2361 Unverified Admin", role: "admin", email: "m2361-nb-admin-unverified@example.test", mfaEnabled: true, mfaCompleted: true, emailVerified: false });
  const { fulfillmentId, exceptionId } = await exceptionFixture(db, { customerId: customer.id, farmerId: farmer.id, adminId: admin.id });
  const positiveFixture = await exceptionFixture(db, { customerId: customer.id, farmerId: farmer.id, adminId: admin.id });
  await run(db, "DELETE FROM order_delivery_exceptions WHERE id=?", [positiveFixture.exceptionId]);
  const queueUrl = "/admin/order-requests/delivery-exceptions?state=all";
  const detailUrl = `/admin/order-requests/delivery-exceptions/${exceptionId}`;

  const countsBefore = async () => ({
    audit: (await get(db, "SELECT COUNT(*) AS n FROM order_delivery_exception_events")).n,
    events: (await get(db, "SELECT COUNT(*) AS n FROM order_status_events")).n,
    notifications: (await get(db, "SELECT COUNT(*) AS n FROM user_notifications")).n,
    jobs: (await get(db, "SELECT COUNT(*) AS n FROM notification_delivery_jobs")).n,
  });
  const before = await countsBefore();

  assert.equal((await request(queueUrl)).status, 401, "unauthenticated queue read is rejected");
  assert.equal((await request(detailUrl)).status, 401, "unauthenticated detail read is rejected");
  assert.equal((await request(queueUrl, { token: customer.token })).status, 403, "customers cannot read the admin queue");
  assert.equal((await request(queueUrl, { token: farmer.token })).status, 403, "farmers cannot read the admin queue");
  assert.equal((await request(detailUrl, { token: customer.token })).status, 403, "customers cannot read admin detail");
  assert.equal((await request(queueUrl, { token: adminUnverified.token })).status, 403, "an unverified admin email is rejected");
  assert.equal((await request(queueUrl, { token: adminNoMfa.token })).status, 401, "an admin without completed MFA is rejected");
  assert.equal((await request(queueUrl, { token: admin.token })).status, 200, "a verified, MFA-completed admin can read the queue");
  assert.equal((await request(detailUrl, { token: admin.token })).status, 200);

  const openUrl = `/admin/order-requests/fulfillments/${fulfillmentId}/delivery-exceptions`;
  const acknowledgeUrl = `/admin/order-requests/delivery-exceptions/${exceptionId}/acknowledge`;
  const notesUrl = `/admin/order-requests/delivery-exceptions/${exceptionId}/notes`;
  const resolveUrl = `/admin/order-requests/delivery-exceptions/${exceptionId}/resolve`;
  const reopenUrl = `/admin/order-requests/delivery-exceptions/${exceptionId}/reopen`;

  assert.equal((await request(openUrl, { method: "POST", body: { reason: "No CSRF proof attached to this open request" } })).status, 401);
  assert.equal((await request(openUrl, { token: customer.token, method: "POST", body: { reason: "Customer cannot open an exception" } })).status, 403);
  assert.equal((await request(openUrl, { token: farmer.token, method: "POST", body: { reason: "Farmer cannot open an exception" } })).status, 403);
  assert.equal((await request(openUrl, { token: admin.token, method: "POST", body: { reason: "Missing CSRF on the open route" } })).status, 403);
  for (const [url, method, body] of [
    [acknowledgeUrl, "POST", { note: "Missing CSRF on acknowledge" }],
    [notesUrl, "POST", { note: "Missing CSRF on notes", requestId: "m2361-nb-note-01" }],
    [resolveUrl, "PATCH", { resolution: "Missing CSRF on resolve" }],
    [reopenUrl, "POST", { reason: "Missing CSRF on reopen" }],
  ]) {
    assert.equal((await request(url, { method, body })).status, 401, `${url} rejects anonymous callers`);
    assert.equal((await request(url, { token: customer.token, method, body })).status, 403, `${url} rejects customers`);
    assert.equal((await request(url, { token: admin.token, method, body })).status, 403, `${url} rejects a missing CSRF token`);
  }

  const afterRejections = await countsBefore();
  assert.deepEqual(afterRejections, before, "rejected requests never write audit rows, events, notifications or push jobs");

  // Positive controls: the same payloads succeed once the CSRF proof is supplied.
  const opened = await request(`/admin/order-requests/fulfillments/${positiveFixture.fulfillmentId}/delivery-exceptions`,
    { token: admin.token, csrfSession: admin, method: "POST", body: { reason: "Positive control open request" } });
  assert.equal([200, 201].includes(opened.status), true, JSON.stringify(opened.data));
  const targetId = opened.data?.exception?.id;
  assert.ok(targetId);
  const positiveAck = await request(`/admin/order-requests/delivery-exceptions/${targetId}/acknowledge`,
    { token: admin.token, csrfSession: admin, method: "POST", body: { note: "Positive control acknowledgement" } });
  assert.equal(positiveAck.status, 200, JSON.stringify(positiveAck.data));
  const positiveNote = await request(`/admin/order-requests/delivery-exceptions/${targetId}/notes`,
    { token: admin.token, csrfSession: admin, method: "POST", body: { note: "Positive control note", requestId: "m2361-nb-note-02" } });
  assert.equal(positiveNote.status, 201, JSON.stringify(positiveNote.data));
  const positiveResolve = await request(`/admin/order-requests/delivery-exceptions/${targetId}/resolve`,
    { token: admin.token, csrfSession: admin, method: "PATCH", body: { resolution: "Positive control resolution", expectedState: "acknowledged" } });
  assert.equal(positiveResolve.status, 200, JSON.stringify(positiveResolve.data));
  const positiveReopen = await request(`/admin/order-requests/delivery-exceptions/${targetId}/reopen`,
    { token: admin.token, csrfSession: admin, method: "POST", body: { reason: "Positive control reopen after resolution" } });
  assert.equal(positiveReopen.status, 200, JSON.stringify(positiveReopen.data));
  assert.equal(positiveReopen.data.exception.lifecycle_cycle, 2);

  const detail = await request(detailUrl, { token: admin.token });
  assert.equal(detail.status, 200);
  const actions = await all(db, "SELECT action,lifecycle_cycle FROM order_delivery_exception_events WHERE exception_id=? ORDER BY id", [targetId]);
  assert.deepEqual(actions.map((row) => [row.action, row.lifecycle_cycle]),
    [["opened", 1], ["acknowledged", 1], ["note", 1], ["resolved", 1], ["reopened", 2]]);
  assert.deepEqual(await all(db, "PRAGMA foreign_key_check"), []);
});
