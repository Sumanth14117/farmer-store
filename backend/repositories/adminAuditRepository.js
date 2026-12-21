"use strict";

const crypto = require("node:crypto");
const { safeMetadata } = require("../adminAudit");

// Repository for one admin audit-event insertion operation.
// Uses the shared database interface so the same code works against
// SQLite and PostgreSQL. SQL is portable; no dialect-specific branches.
function ph(db, n) {
  return db.client === "postgres" ? `$${n}` : "?";
}

// Appends one immutable admin_activity_events row. Validation, metadata
// filtering and the generated event id match adminAudit.appendAdminAuditEvent.
// Standalone single INSERT: no transaction and no related writes.
async function insertAdminAuditEvent(db, { actorUserId, actorRole = "admin", action, entityType, entityId, metadata = {}, requestId = null }) {
  if (!Number.isSafeInteger(Number(actorUserId)) || Number(actorUserId) < 1) throw new TypeError("A valid audit actor is required");
  if (!/^[a-z][a-z0-9_.-]{1,79}$/.test(action) || !/^[a-z][a-z0-9_.-]{1,39}$/.test(entityType)) throw new TypeError("Invalid audit event type");
  const target = String(entityId);
  if (!target || target.length > 100 || /[\u0000-\u001f]/.test(target)) throw new TypeError("Invalid audit target");
  const id = crypto.randomUUID();
  const safeRequestId = typeof requestId === "string" && /^[A-Za-z0-9_-]{8,100}$/.test(requestId) ? requestId : null;
  await db.run(
    `INSERT INTO admin_activity_events(event_id,actor_user_id,actor_role,action,entity_type,entity_id,request_id,metadata_json)
    VALUES(${ph(db, 1)},${ph(db, 2)},${ph(db, 3)},${ph(db, 4)},${ph(db, 5)},${ph(db, 6)},${ph(db, 7)},${ph(db, 8)})`,
    [id, Number(actorUserId), actorRole, action, entityType, target, safeRequestId, JSON.stringify(safeMetadata(metadata))]
  );
  return id;
}

// Convert a stored SQL UTC timestamp string or PostgreSQL Date to the SQLite
// UTC text form used by the audit API and CSV export.
function utcText(value) {
  if (value === null || value === undefined) return value;
  if (value instanceof Date) return value.toISOString().slice(0, 19).replace("T", " ");
  return value;
}

// SQLite stores UTC text; PostgreSQL compares timestamptz. Convert the range
// bounds to UTC Date values for PostgreSQL so session timezone cannot shift the
// window.
function rangeParam(db, value) {
  return db.client === "postgres" ? new Date(`${String(value).replace(" ", "T")}Z`) : value;
}

function parseMetadata(value) {
  if (value && typeof value === "object") return value;
  try { return JSON.parse(value || "{}"); } catch (_) { return {}; }
}

// Immutable audit read: date range plus optional action and entityType filters,
// newest first, bounded by limit/offset. No update or delete is exposed.
async function listAdminAuditEvents(db, { start, end, action = "", entityType = "", limit, offset } = {}) {
  const filters = [`created_at>=${ph(db, 1)}`, `created_at<${ph(db, 2)}`];
  const params = [rangeParam(db, start), rangeParam(db, end)];
  if (action) { params.push(action); filters.push(`action=${ph(db, params.length)}`); }
  if (entityType) { params.push(entityType); filters.push(`entity_type=${ph(db, params.length)}`); }
  const where = filters.join(" AND ");
  const base = params.length;
  const rows = await db.query(
    `SELECT event_id,actor_user_id,actor_role,action,entity_type,entity_id,request_id,metadata_json,created_at
     FROM admin_activity_events WHERE ${where} ORDER BY created_at DESC,id DESC LIMIT ${ph(db, base + 1)} OFFSET ${ph(db, base + 2)}`,
    [...params, limit, offset]
  );
  const count = await db.queryOne(`SELECT COUNT(*) AS total FROM admin_activity_events WHERE ${where}`, params);
  const events = (rows.rows || []).map((event) => ({
    event_id: event.event_id,
    actor_user_id: event.actor_user_id,
    actor_role: event.actor_role,
    action: event.action,
    entity_type: event.entity_type,
    entity_id: event.entity_id,
    request_id: event.request_id,
    metadata: safeMetadata(parseMetadata(event.metadata_json)),
    created_at: utcText(event.created_at),
  }));
  return { events, total: Number(count.total) };
}

// Audit CSV export read: same filters and ordering, metadata normalized to the
// same filtered JSON text as before.
async function exportAdminAuditEvents(db, { start, end, limit } = {}) {
  const result = await db.query(
    `SELECT event_id,actor_user_id,actor_role,action,entity_type,entity_id,request_id,metadata_json,created_at
     FROM admin_activity_events WHERE created_at>=${ph(db, 1)} AND created_at<${ph(db, 2)}
     ORDER BY created_at DESC,id DESC LIMIT ${ph(db, 3)}`,
    [rangeParam(db, start), rangeParam(db, end), limit]
  );
  return (result.rows || []).map((row) => ({
    event_id: row.event_id,
    actor_user_id: row.actor_user_id,
    actor_role: row.actor_role,
    action: row.action,
    entity_type: row.entity_type,
    entity_id: row.entity_id,
    request_id: row.request_id,
    metadata_json: JSON.stringify(safeMetadata(parseMetadata(row.metadata_json))),
    created_at: utcText(row.created_at),
  }));
}

module.exports = { insertAdminAuditEvent, listAdminAuditEvents, exportAdminAuditEvents };
