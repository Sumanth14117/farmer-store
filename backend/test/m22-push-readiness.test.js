"use strict";

// M22.3 F-02 regression tests: the public push configuration endpoint and the
// admin status view must report the same, truthful readiness. `enabled` means the
// server can accept and process push jobs, not merely that the VAPID keys parse.
// Every key is generated locally; no test contacts a push service.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const express = require("express");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-m22ready-"));
process.env.NODE_ENV = "test";
process.env.DEPLOYMENT_ENV = "test";
process.env.M3_TEST_SECURITY_BYPASS = "true";
process.env.JWT_SECRET = "m22-readiness-test-secret-never-use-in-production";
process.env.EMAIL_OUTBOX_ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef";
process.env.DB_FILE = path.join(root, "readiness.sqlite");
process.env.ENV_FILE = path.join(root, "absent.env");
delete process.env.PUSH_VAPID_PUBLIC_KEY;
delete process.env.PUSH_VAPID_PRIVATE_KEY;
delete process.env.PUSH_VAPID_SUBJECT;

const webpush = require("web-push");
const database = require("../db");
const { run } = require("../sqlite");
const pushService = require("../pushService");
const { createPushRouter } = require("../pushRoutes");
const { registerAdminOrderOversightRouter } = require("../adminOrderOversightRoutes");

let db;
let server;
let base;

function setVapid(keys) {
  process.env.PUSH_VAPID_PUBLIC_KEY = keys.publicKey;
  process.env.PUSH_VAPID_PRIVATE_KEY = keys.privateKey;
  process.env.PUSH_VAPID_SUBJECT = "mailto:operations@example.test";
}

function clearVapid() {
  delete process.env.PUSH_VAPID_PUBLIC_KEY;
  delete process.env.PUSH_VAPID_PRIVATE_KEY;
  delete process.env.PUSH_VAPID_SUBJECT;
}

test.before(async () => {
  db = database.createDatabase(path.join(root, "readiness.sqlite"));
  await db.ready;
  const app = express();
  app.use(express.json());
  app.use("/push", createPushRouter({ db, auth: (req, _res, next) => { req.user = { id: 1 }; next(); } }));
  app.use("/admin", registerAdminOrderOversightRouter({
    db,
    auth: (req, _res, next) => { req.user = { id: 1, role: "admin" }; next(); },
  }));
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  clearVapid();
  pushService.setWorkerState({ available: null });
  pushService.setTransportState({ configured: null });
  await db.closeAsync().catch(() => {});
  // Requiring ../db opens a module-level handle on the same file and starts its
  // migrations at import time. Closing that handle while the migration is still
  // running rejects the unawaited `database.ready` promise with SQLITE_MISUSE
  // after the test has ended. The test-owned handle is closed first so it releases
  // its transaction locks, then the module-level migration is awaited before close.
  await database.ready;
  await database.closeAsync?.().catch(() => {});
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

async function publicConfig() {
  const response = await fetch(`${base}/push/config`);
  return { status: response.status, data: await response.json() };
}

async function adminStatus() {
  const response = await fetch(`${base}/admin/notifications`);
  return { status: response.status, data: await response.json() };
}

test("M22.3 F-02 public readiness never advertises delivery the worker cannot make", async () => {
  const keys = webpush.generateVAPIDKeys();
  setVapid(keys);
  await run(db, `INSERT INTO users(id,name,email,password,password_hash,role,status,email_verified)
    VALUES(1,'Readiness User','readiness@example.test','x','x','customer','active',1)`);
  await run(db, `INSERT INTO push_subscriptions(user_id,endpoint,endpoint_hash,p256dh,auth,created_at,last_seen_at)
    VALUES(1,'https://fcm.googleapis.com/fcm/send/readiness','readiness-hash','${"B".repeat(87)}','${"A".repeat(22)}',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`);
  pushService.setTransportState({ configured: null });
  pushService.setWorkerState({ available: null });
  try {
    // Unknown worker readiness is distinct from a disabled worker. Neither
    // public state nor enqueue may treat the transport alone as operational.
    pushService.setTransportState({ configured: true });
    let pub = await publicConfig();
    let admin = await adminStatus();
    assert.equal(pub.data.enabled, false);
    assert.equal(pub.data.status, "unavailable");
    assert.equal(pub.data.reason, "worker_unavailable");
    assert.equal(admin.data.pushStatus.workerAvailable, null);
    assert.equal(admin.data.pushStatus.deliveryOperational, false);
    assert.deepEqual(await pushService.notifyPush(db, {
      userId: 1, eventKey: "order:1:worker-unknown", eventType: "order_confirmed", title: "T", body: "B",
    }), { queued: 0, reason: "worker_unavailable" });
    assert.equal((await require("../sqlite").get(db,
      "SELECT COUNT(*) AS n FROM notification_delivery_jobs")).n, 0);

    // Fully operational: valid keys, a ready transport and a started worker.
    pushService.reportWorkerStarted({ transport: { configured: true } });
    pub = await publicConfig();
    admin = await adminStatus();
    assert.equal(pub.status, 200);
    assert.equal(admin.status, 200);
    assert.equal(pub.data.enabled, true);
    assert.equal(pub.data.publicKey, keys.publicKey);
    assert.equal(pub.data.status, "ready");
    assert.equal(pub.data.reason, null);
    assert.equal(admin.data.pushConfigured, true);
    assert.equal(admin.data.pushStatus.deliveryOperational, true);
    assert.equal(admin.data.pushStatus.status, "ready");
    assert.equal(admin.data.pushStatus.workerAvailable, true);
    assert.equal(JSON.stringify(pub.data).includes(keys.privateKey), false);
    assert.equal(JSON.stringify(admin.data).includes(keys.privateKey), false);
    const admitted = await pushService.notifyPush(db, {
      userId: 1, eventKey: "order:1:worker-ready", eventType: "order_confirmed", title: "T", body: "B",
    });
    assert.equal(admitted.queued, 1, "only confirmed operational readiness admits new push work");

    // Valid keys and transport, but the worker is disabled. The key stays
    // available for later delivery; delivery readiness does not.
    pushService.setWorkerState({ available: false, reason: "worker_disabled" });
    pub = await publicConfig();
    admin = await adminStatus();
    assert.equal(pub.data.enabled, false, "a disabled worker is not enabled delivery");
    assert.equal(pub.data.status, "unavailable");
    assert.equal(pub.data.reason, "worker_disabled");
    assert.equal(pub.data.publicKey, keys.publicKey, "the public key stays available when appropriate");
    assert.equal(admin.data.pushStatus.deliveryOperational, false);
    assert.equal(admin.data.pushStatus.status, pub.data.status, "admin and public status agree");
    assert.equal(admin.data.pushStatus.deliveryReason, pub.data.reason, "admin and public reason agree");
    assert.equal(admin.data.pushStatus.workerAvailable, false);
    assert.equal(admin.data.pushStatus.configured, true, "a configured transport is still reported as configured");

    // No push job is created while delivery is unavailable.
    const refused = await pushService.notifyPush(db, {
      userId: 1, eventKey: "order:1:worker-disabled", eventType: "order_confirmed", title: "T", body: "B",
    });
    assert.deepEqual(refused, { queued: 0, reason: "worker_disabled" });
    assert.equal((await require("../sqlite").get(db, "SELECT COUNT(*) AS n FROM notification_delivery_jobs")).n, 1);

    // Worker startup failure: the transport itself is unavailable, so no key.
    pushService.setTransportState({ configured: false, reason: "worker_start_failed" });
    pushService.setWorkerState({ available: false, reason: "worker_start_failed" });
    pub = await publicConfig();
    admin = await adminStatus();
    assert.equal(pub.data.enabled, false);
    assert.equal(pub.data.status, "unavailable");
    assert.equal(pub.data.reason, "worker_start_failed");
    assert.equal(pub.data.publicKey, "", "no key is advertised when the transport failed");
    assert.equal(admin.data.pushStatus.deliveryOperational, false);
    assert.equal(admin.data.pushStatus.transportStatus, "unavailable");
    assert.deepEqual(await pushService.notifyPush(db, {
      userId: 1, eventKey: "order:1:transport-down", eventType: "order_confirmed", title: "T", body: "B",
    }), { queued: 0, reason: "worker_start_failed" });

    // Invalid VAPID material is distinct from an absent configuration.
    process.env.PUSH_VAPID_PUBLIC_KEY = "not-a-key";
    pushService.setTransportState({ configured: null });
    pushService.setWorkerState({ available: null });
    pub = await publicConfig();
    admin = await adminStatus();
    assert.equal(pub.data.enabled, false);
    assert.equal(pub.data.status, "invalid");
    assert.equal(pub.data.publicKey, "");
    assert.equal(typeof pub.data.reason, "string");
    assert.notEqual(pub.data.reason, "not_configured");
    assert.equal(admin.data.pushStatus.vapidStatus, "invalid");
    assert.equal(admin.data.pushStatus.deliveryOperational, false);
    assert.deepEqual(await pushService.notifyPush(db, {
      userId: 1, eventKey: "order:1:vapid-invalid", eventType: "order_confirmed", title: "T", body: "B",
    }), { queued: 0, reason: "invalid_configuration" });

    // Missing VAPID configuration keeps the documented absent state.
    clearVapid();
    pub = await publicConfig();
    admin = await adminStatus();
    assert.equal(pub.data.enabled, false);
    assert.equal(pub.data.status, "absent");
    assert.equal(pub.data.reason, "not_configured");
    assert.equal(pub.data.publicKey, "");
    assert.equal(admin.data.pushStatus.vapidStatus, "absent");
    assert.equal(admin.data.pushStatus.deliveryOperational, false);
    assert.deepEqual(await pushService.notifyPush(db, {
      userId: 1, eventKey: "order:1:vapid-absent", eventType: "order_confirmed", title: "T", body: "B",
    }), { queued: 0, reason: "not_configured" });
    assert.equal((await require("../sqlite").get(db, "SELECT COUNT(*) AS n FROM notification_delivery_jobs")).n, 1,
      "unavailable states never add queue rows");
  } finally {
    clearVapid();
    pushService.setWorkerState({ available: null });
    pushService.setTransportState({ configured: null });
  }
});
