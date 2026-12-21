"use strict";

const crypto = require("node:crypto");
const { inspectPushEndpoint } = require("../pushEndpoint");

// Focused repository for the push-subscription read and removal paths.
// Uses the shared database interface so the same code works against
// SQLite and PostgreSQL. SQL is portable; no dialect-specific branches.
function ph(db, n) {
  return db.client === "postgres" ? `$${n}` : "?";
}

function normalizeTimestamp(value) {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

function endpointHash(endpoint) {
  return crypto.createHash("sha256").update(String(endpoint)).digest("hex");
}

async function listPushSubscriptions(db, userId) {
  const result = await db.query(
    `SELECT id, created_at, last_seen_at FROM push_subscriptions WHERE user_id=${ph(db, 1)} ORDER BY id DESC`,
    [userId]
  );
  return (result.rows || []).map((row) => ({
    id: row.id,
    created_at: normalizeTimestamp(row.created_at),
    last_seen_at: normalizeTimestamp(row.last_seen_at),
  }));
}

// Removes one subscription owned by the given user. The endpoint is
// canonicalised with the same rules used at registration, so casing and an
// explicit default port identify the same stored row. Structural validation
// only: no DNS lookup. A single-row DELETE scoped by user_id and endpoint_hash.
async function removePushSubscription(db, { userId, endpoint } = {}) {
  if (!Number.isSafeInteger(Number(userId)) || Number(userId) < 1) {
    throw new Error("A user is required");
  }
  if (typeof endpoint !== "string" || endpoint.length < 20 || endpoint.length > 2048) {
    return { removed: 0, invalid: true };
  }
  let canonical;
  try {
    canonical = inspectPushEndpoint(endpoint).endpoint;
  } catch {
    return { removed: 0, invalid: true };
  }
  const result = await db.run(
    `DELETE FROM push_subscriptions WHERE user_id=${ph(db, 1)} AND endpoint_hash=${ph(db, 2)}`,
    [userId, endpointHash(canonical)]
  );
  return { removed: result.rowCount };
}

module.exports = { listPushSubscriptions, removePushSubscription };
