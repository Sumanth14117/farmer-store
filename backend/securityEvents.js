"use strict";
const { run, get } = require("./sqlite");

const VALID_EVENTS = new Set([
  "login_success", "login_failure", "password_changed", "password_reset_requested", "google_linked", "google_unlinked",
  "email_change_rate_limited",
  "password_reset_completed", "email_verification_sent", "email_verified",
  "email_change_requested", "email_change_completed", "session_revoked",
  "session_revoked_others", "mfa_enrolled", "mfa_disabled", "mfa_recovery_used", "mfa_recovery_regenerated",
  "role_changed", "account_suspended", "account_unsuspended", "admin_bootstrapped",
]);

async function recordSecurityEvent(db, { userId = null, eventType, metadata = {}, ipHash = null, userAgent = null }) {
  if (!VALID_EVENTS.has(eventType)) throw new Error(`Unknown security event type: ${eventType}`);
  // Minimize personal info: only safe metadata keys.
  const safeMeta = {};
  const allowedKeys = ["method", "scope", "reason", "count", "sessionId", "role", "targetUserId"];
  for (const k of allowedKeys) {
    if (metadata && Object.prototype.hasOwnProperty.call(metadata, k)) {
      safeMeta[k] = metadata[k];
    }
  }
  // never store passwords/tokens/secrets
  const json = JSON.stringify(safeMeta);
  await run(db, "INSERT INTO security_events(user_id,event_type,metadata_json,ip_hash,user_agent) VALUES(?,?,?,?,?)", [
    userId, eventType, json, ipHash, userAgent ? String(userAgent).slice(0, 500) : null,
  ]);
}

async function listSecurityEvents(db, { userId, limit = 50, offset = 0 }) {
  const rows = await (require("./sqlite").all)(db, "SELECT id,event_type,metadata_json,created_at FROM security_events WHERE user_id=? ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?", [userId, limit, offset]);
  return rows.map((r) => ({
    id: r.id,
    eventType: r.event_type,
    metadata: safeParse(r.metadata_json),
    createdAt: r.created_at,
  }));
}

function safeParse(s) {
  try { return JSON.parse(s); } catch { return {}; }
}

module.exports = { recordSecurityEvent, listSecurityEvents, VALID_EVENTS };
