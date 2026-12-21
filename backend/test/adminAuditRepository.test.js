"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-4g-"));
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "4g-isolated-test-secret-never-use-in-production-123";
process.env.DB_FILE = path.join(root, "t.sqlite");
process.env.UPLOAD_DIR = path.join(root, "uploads");
process.env.ENV_FILE = path.join(root, "absent.env");
const db = require("../db");
const { createSharedDatabase } = require("../sharedDatabase");
const { insertAdminAuditEvent } = require("../repositories/adminAuditRepository");
const { safeMetadata } = require("../adminAudit");
const { run, get } = require("../sqlite");

const ADMIN_ID = 720;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function countEvents() {
  return (await get(db, "SELECT COUNT(*) AS n FROM admin_activity_events")).n;
}

let shared;
test.before(async () => {
  await db.ready;
  shared = createSharedDatabase({ env: { ...process.env, DATABASE_CLIENT: "sqlite" }, sqliteDb: db });
  await run(db, `INSERT OR IGNORE INTO users(id,name,email,password,password_hash,role,status,email_verified)
    VALUES(?,?,?,?,?,'admin','active',1)`, [ADMIN_ID, "Audit Admin 4G", "audit4g-admin@example.test", "x", "x"]);
});
test.after(async () => {
  await shared.close();
});

test("4G sqlite repo: valid insert stores actor, action, target, metadata, request id and timestamp", async () => {
  const before = await countEvents();
  const id = await insertAdminAuditEvent(shared, {
    actorUserId: ADMIN_ID,
    action: "notification.job_retry_rejected",
    entityType: "notification_job",
    entityId: 4242,
    metadata: { event_type: "delivered", previous_status: "failed", previous_attempts: 4, reason: "expired" },
    requestId: "req-4g-valid-0001",
  });
  assert.match(id, UUID_RE);
  assert.equal(await countEvents(), before + 1, "exactly one audit event is written");

  const row = await get(db, "SELECT * FROM admin_activity_events WHERE event_id=?", [id]);
  assert.equal(row.actor_user_id, ADMIN_ID);
  assert.equal(row.actor_role, "admin");
  assert.equal(row.action, "notification.job_retry_rejected");
  assert.equal(row.entity_type, "notification_job");
  assert.equal(row.entity_id, "4242");
  assert.equal(row.request_id, "req-4g-valid-0001");
  assert.deepEqual(JSON.parse(row.metadata_json), {
    event_type: "delivered", previous_status: "failed", previous_attempts: 4, reason: "expired",
  });
  assert.ok(typeof row.created_at === "string" && row.created_at.length >= 19, "created_at default is set");

  // A second event must not modify the first one.
  const secondId = await insertAdminAuditEvent(shared, {
    actorUserId: ADMIN_ID, action: "notification.job_retry_rejected", entityType: "notification_job",
    entityId: 4243, metadata: { reason: "expired" },
  });
  assert.notEqual(secondId, id);
  assert.deepEqual(await get(db, "SELECT event_id,entity_id,metadata_json FROM admin_activity_events WHERE event_id=?", [id]),
    { event_id: id, entity_id: "4242", metadata_json: row.metadata_json });
});

test("4G sqlite repo: metadata is filtered and invalid request id becomes null", async () => {
  const metadata = {
    reason: "expired",
    password: "must-not-be-stored",
    access_token: "must-not-be-stored",
    email: "must-not-be-stored",
    nested: { a: 1 },
    list: ["a", 1, true, { x: 1 }],
    long: "x".repeat(400),
    flag: false,
    count: 3,
  };
  const id = await insertAdminAuditEvent(shared, {
    actorUserId: ADMIN_ID, action: "notification.job_retry_rejected", entityType: "notification_job",
    entityId: "4244", metadata, requestId: "bad id!",
  });
  const row = await get(db, "SELECT request_id,metadata_json FROM admin_activity_events WHERE event_id=?", [id]);
  assert.equal(row.request_id, null);
  assert.deepEqual(JSON.parse(row.metadata_json), safeMetadata(metadata));
  const stored = JSON.parse(row.metadata_json);
  assert.equal(stored.reason, "expired");
  assert.equal(stored.password, undefined);
  assert.equal(stored.access_token, undefined);
  assert.equal(stored.email, undefined);
  assert.equal(stored.nested, undefined);
  assert.deepEqual(stored.list, ["a", 1, true]);
  assert.equal(stored.long.length, 300);
  assert.equal(stored.flag, false);
  assert.equal(stored.count, 3);
});

test("4G sqlite repo: invalid actor, event type and target fail validation with no writes", async () => {
  const before = await countEvents();
  for (const actorUserId of [0, -1, "abc", null, undefined, 1.5]) {
    await assert.rejects(() => insertAdminAuditEvent(shared, {
      actorUserId, action: "notification.job_retry_rejected", entityType: "notification_job", entityId: 1,
    }), /A valid audit actor is required/);
  }
  for (const [action, entityType] of [["A bad", "notification_job"], ["x", "notification_job"], ["valid.action", "X bad"], ["valid.action", "a"]]) {
    await assert.rejects(() => insertAdminAuditEvent(shared, {
      actorUserId: ADMIN_ID, action, entityType, entityId: 1,
    }), /Invalid audit event type/);
  }
  // The original helper lets a missing entity type reach the NOT NULL constraint.
  await assert.rejects(() => insertAdminAuditEvent(shared, {
    actorUserId: ADMIN_ID, action: "valid.action", entityType: undefined, entityId: 1,
  }), /NOT NULL constraint failed/);
  for (const entityId of ["", "x".repeat(101), "a\u0000b", "a\nb"]) {
    await assert.rejects(() => insertAdminAuditEvent(shared, {
      actorUserId: ADMIN_ID, action: "notification.job_retry_rejected", entityType: "notification_job", entityId,
    }), /Invalid audit target/);
  }
  assert.equal(await countEvents(), before, "invalid input writes no audit event");
});

test("4G sqlite repo: role check, actor foreign key and immutability triggers are enforced", async () => {
  const before = await countEvents();
  await assert.rejects(() => insertAdminAuditEvent(shared, {
    actorUserId: ADMIN_ID, actorRole: "customer", action: "notification.job_retry_rejected", entityType: "notification_job", entityId: 4250,
  }), /CHECK constraint failed/);
  await assert.rejects(() => insertAdminAuditEvent(shared, {
    actorUserId: 999999, action: "notification.job_retry_rejected", entityType: "notification_job", entityId: 4251,
  }), /FOREIGN KEY constraint failed/);
  assert.equal(await countEvents(), before, "rejected rows are not stored");

  const id = await insertAdminAuditEvent(shared, {
    actorUserId: ADMIN_ID, action: "notification.job_retry_rejected", entityType: "notification_job", entityId: 4252,
  });
  await assert.rejects(() => run(db, "UPDATE admin_activity_events SET action='changed' WHERE event_id=?", [id]), /immutable/);
  await assert.rejects(() => run(db, "DELETE FROM admin_activity_events WHERE event_id=?", [id]), /immutable/);
  const row = await get(db, "SELECT action FROM admin_activity_events WHERE event_id=?", [id]);
  assert.equal(row.action, "notification.job_retry_rejected");
});
