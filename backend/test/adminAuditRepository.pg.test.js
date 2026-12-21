"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const hasDb = Boolean(process.env.POSTGRES_TEST_DATABASE_URL || process.env.POSTGRES_INTEGRATION_TESTS);
const { createSharedDatabase } = require("../sharedDatabase");
const { insertAdminAuditEvent } = require("../repositories/adminAuditRepository");
const { safeMetadata } = require("../adminAudit");

const ADMIN_ID = 920001;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

test("4G postgres repo: valid insert stores actor, fields, jsonb metadata, timestamp and does not touch other events", { skip: !hasDb }, async () => {
  const db = createSharedDatabase({ env: process.env });
  assert.equal(db.client, "postgres");
  // Run-unique entity ids keep count assertions isolated from other test files.
  const base = 950000000 + Math.floor(Math.random() * 40000000);
  const scoped = [String(base), String(base + 1), String(base + 2), String(base + 3)];
  const countScoped = async () => (await db.queryOne("SELECT COUNT(*)::int AS n FROM admin_activity_events WHERE entity_id = ANY($1::text[])", [scoped])).n;
  try {
    await db.run("INSERT INTO users (id, name, email, password, password_hash, role, status, email_verified) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (id) DO NOTHING",
      [ADMIN_ID, "Audit Admin 4G", "audit4g-pg@example.test", "x", "x", "admin", "active", true]);
    assert.equal(await countScoped(), 0);

    const id = await insertAdminAuditEvent(db, {
      actorUserId: ADMIN_ID,
      action: "notification.job_retry_rejected",
      entityType: "notification_job",
      entityId: base,
      metadata: { event_type: "delivered", previous_status: "failed", previous_attempts: 4, reason: "expired", password: "drop-me" },
      requestId: "req-4g-pg-valid-0001",
    });
    assert.match(id, UUID_RE);
    assert.equal(await countScoped(), 1, "exactly one scoped audit event is added");

    const row = await db.queryOne("SELECT * FROM admin_activity_events WHERE event_id=$1", [id]);
    assert.equal(row.actor_user_id, ADMIN_ID);
    assert.equal(row.actor_role, "admin");
    assert.equal(row.action, "notification.job_retry_rejected");
    assert.equal(row.entity_type, "notification_job");
    assert.equal(row.entity_id, String(base));
    assert.equal(row.request_id, "req-4g-pg-valid-0001");
    assert.deepEqual(row.metadata_json, {
      event_type: "delivered", previous_status: "failed", previous_attempts: 4, reason: "expired",
    });
    assert.equal(row.metadata_json.password, undefined);
    assert.ok(row.created_at instanceof Date || typeof row.created_at === "string", "created_at is set");

    const secondId = await insertAdminAuditEvent(db, {
      actorUserId: ADMIN_ID, action: "notification.job_retry_rejected", entityType: "notification_job",
      entityId: base + 1, metadata: { reason: "expired" }, requestId: "bad id!",
    });
    assert.match(secondId, UUID_RE);
    assert.equal(await countScoped(), 2);
    const second = await db.queryOne("SELECT request_id, metadata_json FROM admin_activity_events WHERE event_id=$1", [secondId]);
    assert.equal(second.request_id, null);
    assert.deepEqual(second.metadata_json, { reason: "expired" });
    const firstAgain = await db.queryOne("SELECT entity_id, metadata_json FROM admin_activity_events WHERE event_id=$1", [id]);
    assert.equal(firstAgain.entity_id, String(base));
    assert.deepEqual(firstAgain.metadata_json, row.metadata_json);

    // Concurrent standalone inserts both persist with distinct ids.
    const [c1, c2] = await Promise.all([
      insertAdminAuditEvent(db, { actorUserId: ADMIN_ID, action: "notification.job_retry_rejected", entityType: "notification_job", entityId: base + 2, metadata: {} }),
      insertAdminAuditEvent(db, { actorUserId: ADMIN_ID, action: "notification.job_retry_rejected", entityType: "notification_job", entityId: base + 3, metadata: {} }),
    ]);
    assert.notEqual(c1, c2);
    assert.equal((await db.queryOne("SELECT COUNT(*)::int AS n FROM admin_activity_events WHERE event_id IN ($1,$2)", [c1, c2])).n, 2);
    assert.equal(await countScoped(), 4);
  } finally {
    await db.close();
  }
});

test("4G postgres repo: validation, foreign key, check constraint and immutability triggers", { skip: !hasDb }, async () => {
  const db = createSharedDatabase({ env: process.env });
  const base = 950000000 + Math.floor(Math.random() * 40000000);
  const rejectedMarker = `${base}-rej`;
  const fkMarker = `${base}-fk`;
  const checkMarker = `${base}-chk`;
  const okMarker = `${base}-ok`;
  try {
    await db.run("INSERT INTO users (id, name, email, password, password_hash, role, status, email_verified) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (id) DO NOTHING",
      [ADMIN_ID, "Audit Admin 4G", "audit4g-pg@example.test", "x", "x", "admin", "active", true]);

    for (const actorUserId of [0, -1, "abc", null, undefined, 1.5]) {
      await assert.rejects(() => insertAdminAuditEvent(db, {
        actorUserId, action: "notification.job_retry_rejected", entityType: "notification_job", entityId: rejectedMarker,
      }), /A valid audit actor is required/);
    }
    await assert.rejects(() => insertAdminAuditEvent(db, {
      actorUserId: ADMIN_ID, action: "A bad", entityType: "notification_job", entityId: rejectedMarker,
    }), /Invalid audit event type/);
    await assert.rejects(() => insertAdminAuditEvent(db, {
      actorUserId: ADMIN_ID, action: "notification.job_retry_rejected", entityType: "notification_job", entityId: "x".repeat(101),
    }), /Invalid audit target/);

    // Foreign key: actor must exist.
    await assert.rejects(() => insertAdminAuditEvent(db, {
      actorUserId: 999999, action: "notification.job_retry_rejected", entityType: "notification_job", entityId: fkMarker,
    }), (error) => error.code === "23503");
    // Check constraint: actor_role must be admin.
    await assert.rejects(() => insertAdminAuditEvent(db, {
      actorUserId: ADMIN_ID, actorRole: "customer", action: "notification.job_retry_rejected", entityType: "notification_job", entityId: checkMarker,
    }), (error) => error.code === "23514");
    const rejectedCount = (await db.queryOne("SELECT COUNT(*)::int AS n FROM admin_activity_events WHERE entity_id = ANY($1::text[])", [[rejectedMarker, fkMarker, checkMarker]])).n;
    assert.equal(rejectedCount, 0, "rejected rows are not stored");

    const id = await insertAdminAuditEvent(db, {
      actorUserId: ADMIN_ID, action: "notification.job_retry_rejected", entityType: "notification_job", entityId: okMarker,
    });
    await assert.rejects(() => db.run("UPDATE admin_activity_events SET action='changed' WHERE event_id=$1", [id]));
    await assert.rejects(() => db.run("DELETE FROM admin_activity_events WHERE event_id=$1", [id]));
    const row = await db.queryOne("SELECT action, entity_id FROM admin_activity_events WHERE event_id=$1", [id]);
    assert.equal(row.action, "notification.job_retry_rejected");
    assert.equal(row.entity_id, okMarker);
  } finally {
    await db.close();
  }
});
