"use strict";

const { insertAdminAuditEvent } = require("./adminAuditRepository");

// Repository for the admin notification retry and its audit event. The job
// lookup, eligibility checks, retry-state update and audit INSERT run in one
// transaction on the same database connection.
function ph(db, n) {
  return db.client === "postgres" ? `$${n}` : "?";
}

// Convert the stored expiry to epoch milliseconds. SQLite stores UTC text
// without a zone ("YYYY-MM-DD HH:MM:SS"); PostgreSQL returns a Date.
function expiryMs(value) {
  if (value instanceof Date) return value.getTime();
  const text = String(value ?? "").trim();
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(text)) {
    return Date.parse(`${text.replace(" ", "T")}Z`);
  }
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : null;
}

function isExpired(value, now) {
  const expiry = expiryMs(value);
  if (expiry !== null) return expiry <= now.getTime();
  // Fallback preserves the original text comparison for unrecognised values.
  return String(value) <= now.toISOString().slice(0, 19).replace("T", " ");
}

// Loads the job from the selected database, applies the existing retry and
// expiry rules, resets the retry state and writes the audit event. Returns one
// of: missing, not_retryable, expired, revoked, push_unavailable, changed, or
// retried (with the job id and maxAttempts).
async function retryNotificationJob(db, { jobId, actorUserId, requestId = null, deliveryOperational, now = new Date() } = {}) {
  return db.transaction(async (tx) => {
    const job = await tx.queryOne(`SELECT * FROM notification_delivery_jobs WHERE id=${ph(tx, 1)}`, [jobId]);
    if (!job) return { outcome: "missing" };
    if (!["failed", "expired"].includes(job.status)) return { outcome: "not_retryable" };
    if (isExpired(job.expires_at, now)) {
      // A retry cannot extend the original delivery window. Record the
      // rejected administrative action instead of silently ignoring it. The
      // audit INSERT uses this transaction so the expired job lookup and its
      // audit event stay in the selected application database.
      await insertAdminAuditEvent(tx, {
        actorUserId,
        action: "notification.job_retry_rejected",
        entityType: "notification_job",
        entityId: job.id,
        metadata: {
          event_type: job.event_type,
          previous_status: job.status,
          previous_attempts: Number(job.attempts),
          reason: "expired",
        },
        requestId,
      });
      return { outcome: "expired" };
    }
    if (!job.subscription_id) return { outcome: "revoked" };
    const subscription = await tx.queryOne(`SELECT id FROM push_subscriptions WHERE id=${ph(tx, 1)}`, [job.subscription_id]);
    if (!subscription) return { outcome: "revoked" };
    if (deliveryOperational !== true) return { outcome: "push_unavailable" };
    // The documented retry policy resets the attempt counter but never changes
    // max_attempts or the original expiry. The status predicate keeps
    // concurrent retries from producing two retries or two audit events.
    const updated = await tx.run(
      `UPDATE notification_delivery_jobs
        SET status='pending',attempts=0,next_attempt_at=CURRENT_TIMESTAMP,last_error=NULL,error_class=NULL,
            processing_worker=NULL,processing_lease_until=NULL,updated_at=CURRENT_TIMESTAMP
        WHERE id=${ph(tx, 1)} AND status=${ph(tx, 2)}`,
      [jobId, job.status]
    );
    if (updated.rowCount !== 1) return { outcome: "changed" };
    await insertAdminAuditEvent(tx, {
      actorUserId,
      action: "notification.job_retried",
      entityType: "notification_job",
      entityId: job.id,
      metadata: {
        event_type: job.event_type,
        previous_status: job.status,
        previous_attempts: Number(job.attempts),
      },
      requestId,
    });
    return { outcome: "retried", id: job.id, maxAttempts: Number(job.max_attempts) };
  });
}

module.exports = { retryNotificationJob };
