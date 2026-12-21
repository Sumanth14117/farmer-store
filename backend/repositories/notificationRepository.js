"use strict";

function ph(db, n) {
  return db.client === "postgres" ? `$${n}` : "?";
}

function utcText(value) {
  if (value === null || value === undefined) return value;
  if (value instanceof Date) return value.toISOString().slice(0, 19).replace("T", " ");
  return value;
}

// Read-only repository for the admin notification delivery list. Returns the
// same columns and ordering as the previous route query, with timestamps in
// the SQLite UTC text form for parity across databases.
async function listNotificationJobs(db, { status = "all", orderId = null, limit = 50, offset = 0 } = {}) {
  const params = [status, "all", status];
  let orderFilter = "";
  if (orderId !== null && orderId !== undefined) {
    params.push(orderId);
    orderFilter = ` AND order_id=${ph(db, params.length)}`;
  }
  params.push(limit, offset);
  const rowsResult = await db.query(
    `SELECT id,user_id,order_id,event_key,event_type,audience,status,attempts,max_attempts,
        next_attempt_at,last_attempt_at,delivered_at,expires_at,error_class,last_error,created_at
      FROM notification_delivery_jobs
      WHERE (${ph(db, 1)}=${ph(db, 2)} OR status=${ph(db, 3)})${orderFilter}
      ORDER BY created_at DESC,id DESC LIMIT ${ph(db, params.length - 1)} OFFSET ${ph(db, params.length)}`,
    params
  );
  const countsResult = await db.query("SELECT status,COUNT(*) AS n FROM notification_delivery_jobs GROUP BY status");
  const rows = (rowsResult.rows || []).map((row) => ({
    ...row,
    next_attempt_at: utcText(row.next_attempt_at),
    last_attempt_at: utcText(row.last_attempt_at),
    delivered_at: utcText(row.delivered_at),
    expires_at: utcText(row.expires_at),
    created_at: utcText(row.created_at),
  }));
  return { rows, counts: countsResult.rows || [] };
}

module.exports = { listNotificationJobs };
