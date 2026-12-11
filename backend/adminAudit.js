const crypto = require("node:crypto");
const { run } = require("./sqlite");

const SENSITIVE_KEY = /(password|token|secret|cookie|authorization|credential|api.?key|email|phone|address|body|payload)/i;
function safeMetadata(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return {};
  const output = {};
  for (const [key, value] of Object.entries(input).slice(0, 24)) {
    if (!/^[a-z][a-z0-9_]{0,39}$/i.test(key) || SENSITIVE_KEY.test(key)) continue;
    if (typeof value === "string") output[key] = value.slice(0, 300);
    else if (typeof value === "number" && Number.isFinite(value)) output[key] = value;
    else if (typeof value === "boolean" || value === null) output[key] = value;
    else if (Array.isArray(value)) output[key] = value.slice(0, 20).filter((item) => typeof item === "string" || typeof item === "number" || typeof item === "boolean");
  }
  return output;
}

async function appendAdminAuditEvent(db, { actorUserId, actorRole = "admin", action, entityType, entityId, metadata = {}, requestId = null }) {
  if (!Number.isSafeInteger(Number(actorUserId)) || Number(actorUserId) < 1) throw new TypeError("A valid audit actor is required");
  if (!/^[a-z][a-z0-9_.-]{1,79}$/.test(action) || !/^[a-z][a-z0-9_.-]{1,39}$/.test(entityType)) throw new TypeError("Invalid audit event type");
  const target = String(entityId);
  if (!target || target.length > 100 || /[\u0000-\u001f]/.test(target)) throw new TypeError("Invalid audit target");
  const id = crypto.randomUUID();
  const safeRequestId = typeof requestId === "string" && /^[A-Za-z0-9_-]{8,100}$/.test(requestId) ? requestId : null;
  await run(db, `INSERT INTO admin_activity_events(event_id,actor_user_id,actor_role,action,entity_type,entity_id,request_id,metadata_json)
    VALUES(?,?,?,?,?,?,?,?)`, [id, Number(actorUserId), actorRole, action, entityType, target, safeRequestId, JSON.stringify(safeMetadata(metadata))]);
  return id;
}

module.exports = { appendAdminAuditEvent, safeMetadata };
