"use strict";

const crypto = require("node:crypto");
const config = require("./config");
const { get, run, transaction } = require("./sqlite");
const { enqueue } = require("./emailOutbox");
const { registrationOtpEmail } = require("./otpEmail");

const OTP_PATTERN = /^\d{6}$/;
const INVALID_MESSAGE = "The verification code is invalid or has expired.";
const EXPIRED_MESSAGE = "This verification code has expired. Request a new code.";
const ATTEMPTS_MESSAGE = "Too many incorrect codes. Request a new code.";

function generateOtp() {
  // randomInt uses the operating system CSPRNG and is unbiased over the range.
  return String(crypto.randomInt(0, 1000000)).padStart(6, "0");
}

function hashOtp(userId, otp) {
  return crypto.createHmac("sha256", config.otpHashSecret).update(`${Number(userId)}:${String(otp)}`).digest("hex");
}

function safeEqual(left, right) {
  const a = Buffer.from(String(left));
  const b = Buffer.from(String(right));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function expiryIso(now = new Date()) {
  return new Date(now.getTime() + config.otpExpiryMinutes * 60 * 1000).toISOString();
}

function resendAfterSeconds(now = Date.now()) {
  return config.otpResendCooldownSeconds;
}

async function issueRegistrationOtp(db, {
  userId,
  email,
  name = "",
  ipHash = null,
  inTransaction = false,
  now = new Date(),
} = {}) {
  if (!Number.isSafeInteger(Number(userId)) || Number(userId) < 1) throw new Error("A registration account is required");
  if (typeof email !== "string" || !email) throw new Error("A registration email is required");
  const otp = generateOtp();
  const otpHash = hashOtp(userId, otp);
  const expiresAt = expiryIso(now);
  const sentAt = now.toISOString();
  const work = async () => {
    // A newly issued code always invalidates every older unused code for this
    // account, so a previous email cannot be replayed.
    await run(db, "UPDATE registration_otp_challenges SET invalidated_at=? WHERE user_id=? AND used_at IS NULL AND invalidated_at IS NULL", [sentAt, userId]);
    const inserted = await run(db, `INSERT INTO registration_otp_challenges
      (user_id,otp_hash,expires_at,attempts_remaining,max_attempts,last_sent_at,request_ip_hash,created_at)
      VALUES(?,?,?,?,?,?,?,?)`,
    [userId, otpHash, expiresAt, config.otpMaxAttempts, config.otpMaxAttempts, sentAt, ipHash, sentAt]);
    const content = registrationOtpEmail({ name, otp, expiresInMinutes: config.otpExpiryMinutes });
    const outboxId = await enqueue(db, {
      to: email,
      category: "verification",
      subject: "Your Farmer Store verification code",
      body: content.text,
      html: content.html,
    });
    return { id: inserted.lastID, outboxId, expiresAt, sentAt };
  };
  let result;
  if (inTransaction) result = await work();
  else result = await transaction(db, work);
  return {
    challengeId: result.id,
    outboxId: result.outboxId,
    expiresAt: result.expiresAt,
    expiresInSeconds: config.otpExpiryMinutes * 60,
    resendAfterSeconds: resendAfterSeconds(now.getTime()),
  };
}

async function latestActiveChallenge(db, userId, nowIso) {
  return get(db, `SELECT * FROM registration_otp_challenges
    WHERE user_id=? AND used_at IS NULL AND invalidated_at IS NULL AND expires_at>?
    ORDER BY id DESC LIMIT 1`, [userId, nowIso]);
}

async function verifyRegistrationOtp(db, { email, otp, now = new Date() } = {}) {
  if (typeof email !== "string" || typeof otp !== "string" || !OTP_PATTERN.test(otp)) {
    return { ok: false, reason: "invalid", message: INVALID_MESSAGE };
  }
  const normalizedEmail = email.trim().toLowerCase();
  if (!normalizedEmail || normalizedEmail.length > 254) return { ok: false, reason: "invalid", message: INVALID_MESSAGE };
  const nowIso = now.toISOString();
  let result;
  try {
    result = await transaction(db, async tx => {
      const ops = tx || db;
      const user = await get(ops, "SELECT * FROM users WHERE email=? COLLATE NOCASE" + (ops.client === "postgres" ? " FOR UPDATE" : ""), [normalizedEmail]);
      if (!user) return { ok: false, reason: "invalid", message: INVALID_MESSAGE };
      // Verification success always requires an active challenge and a matching
      // code. The response depends only on challenge state, never on whether the
      // account is already verified, so an arbitrary code cannot reveal account
      // status. A verified account still receives no session from this endpoint.
      const challenge = await latestActiveChallenge(ops, user.id, nowIso);
      if (!challenge) {
        const expired = await get(ops, `SELECT id FROM registration_otp_challenges
          WHERE user_id=? AND used_at IS NULL AND invalidated_at IS NULL AND expires_at<=?
          ORDER BY id DESC LIMIT 1`, [user.id, nowIso]);
        return expired
          ? { ok: false, reason: "expired", message: EXPIRED_MESSAGE }
          : { ok: false, reason: "invalid", message: INVALID_MESSAGE };
      }
      if (Number(challenge.attempts_remaining) <= 0) {
        await run(ops, "UPDATE registration_otp_challenges SET invalidated_at=? WHERE id=? AND used_at IS NULL", [nowIso, challenge.id]);
        return { ok: false, reason: "attempts", message: ATTEMPTS_MESSAGE };
      }
      if (!safeEqual(hashOtp(user.id, otp), challenge.otp_hash)) {
        const remaining = Math.max(0, Number(challenge.attempts_remaining) - 1);
        await run(ops, "UPDATE registration_otp_challenges SET attempts_remaining=? WHERE id=? AND used_at IS NULL AND invalidated_at IS NULL", [remaining, challenge.id]);
        if (remaining === 0) {
          await run(ops, "UPDATE registration_otp_challenges SET invalidated_at=? WHERE id=? AND used_at IS NULL", [nowIso, challenge.id]);
          return { ok: false, reason: "attempts", message: ATTEMPTS_MESSAGE, attemptsRemaining: 0 };
        }
        return { ok: false, reason: "invalid", message: INVALID_MESSAGE, attemptsRemaining: remaining };
      }
      // Mark the challenge used and activate the account in one transaction.
      // The guarded update makes simultaneous submissions single-use.
      const consumed = await run(ops, `UPDATE registration_otp_challenges
        SET used_at=?, attempts_remaining=0
        WHERE id=? AND used_at IS NULL AND invalidated_at IS NULL AND expires_at>?`, [nowIso, challenge.id, nowIso]);
      if (consumed.changes !== 1) return { ok: false, reason: "invalid", message: INVALID_MESSAGE };
      const activated = await run(ops, `UPDATE users SET email_verified=TRUE, email_verified_at=?
        WHERE id=? AND email_verified=FALSE`, [nowIso, user.id]);
      if (activated.changes !== 1) {
        const current = await get(ops, "SELECT * FROM users WHERE id=?", [user.id]);
        if (current && Number(current.email_verified) === 1) return { ok: true, alreadyVerified: true, user: current };
        throw new Error("registration activation failed");
      }
      const activatedUser = await get(ops, "SELECT * FROM users WHERE id=?", [user.id]);
      return { ok: true, user: activatedUser };
    });
  } catch {
    return { ok: false, reason: "invalid", message: "Unable to verify this code. Try again." };
  }
  return result;
}

async function resendRegistrationOtp(db, { email, name = "", ipHash = null, now = new Date() } = {}) {
  // This endpoint intentionally has one generic result for unknown, verified,
  // unverified, throttled and delivered addresses. The caller applies account and
  // IP rate limits; the account cooldown is enforced here.
  if (typeof email !== "string" || !email || email.length > 254) return { ok: true, resendAfterSeconds: config.otpResendCooldownSeconds };
  const normalized = email.trim().toLowerCase();
  const user = await get(db, "SELECT id,name,email,email_verified,google_sub,status FROM users WHERE email=? COLLATE NOCASE", [normalized]);
  if (!user || Number(user.email_verified) === 1 || user.google_sub || user.status !== "active") {
    return { ok: true, resendAfterSeconds: config.otpResendCooldownSeconds };
  }
  const last = await get(db, "SELECT last_sent_at FROM registration_otp_challenges WHERE user_id=? ORDER BY id DESC LIMIT 1", [user.id]);
  if (last?.last_sent_at) {
    const elapsed = Math.floor((now.getTime() - new Date(last.last_sent_at).getTime()) / 1000);
    if (Number.isFinite(elapsed) && elapsed >= 0 && elapsed < config.otpResendCooldownSeconds) {
      return { ok: true, resendAfterSeconds: config.otpResendCooldownSeconds - elapsed };
    }
  }
  try {
    const issued = await issueRegistrationOtp(db, {
      userId: user.id,
      email: user.email,
      name: user.name || name,
      ipHash,
      now,
    });
    return { ok: true, resendAfterSeconds: issued.resendAfterSeconds, expiresAt: issued.expiresAt, expiresInSeconds: issued.expiresInSeconds };
  } catch {
    return { ok: true, resendAfterSeconds: config.otpResendCooldownSeconds, deliveryUnavailable: true };
  }
}

async function cleanupExpiredRegistrations(db, { now = new Date(), batchSize = 100 } = {}) {
  const cutoff = new Date(now.getTime() - config.pendingRegistrationTtlHours * 60 * 60 * 1000).toISOString();
  const limit = Math.max(1, Math.min(1000, Number(batchSize) || 100));
  let deleted = 0;
  let invalidated = 0;
  await transaction(db, async () => {
    invalidated = (await run(db, `UPDATE registration_otp_challenges
      SET invalidated_at=COALESCE(invalidated_at,?)
      WHERE used_at IS NULL AND expires_at<datetime(?)`, [now.toISOString(), cutoff])).changes;
    const candidates = await allSafe(db, `SELECT u.id FROM users u
      WHERE u.email_verified=FALSE AND u.google_sub IS NULL AND u.role='customer' AND u.is_demo=FALSE
        AND datetime(u.created_at)<datetime(?)
        AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.user_id=u.id)
        AND NOT EXISTS (SELECT 1 FROM farmer_applications a WHERE a.user_id=u.id)
        AND NOT EXISTS (SELECT 1 FROM reviews r WHERE r.user_id=u.id)
        AND NOT EXISTS (SELECT 1 FROM admin_audit_logs l WHERE l.target_user_id=u.id)
        AND NOT EXISTS (SELECT 1 FROM security_events e WHERE e.user_id=u.id
          AND NOT (
            e.event_type IN ('email_verification_sent','email_verified')
            OR (e.event_type='login_failure' AND json_extract(e.metadata_json,'$.scope')='registration')
          ))
      LIMIT ?`, [cutoff, limit]);
    for (const candidate of candidates) {
      await run(db, "DELETE FROM session_refresh_tokens WHERE session_id IN (SELECT id FROM sessions WHERE user_id=?)", [candidate.id]);
      await run(db, "DELETE FROM sessions WHERE user_id=?", [candidate.id]);
      await run(db, "DELETE FROM registration_otp_challenges WHERE user_id=?", [candidate.id]);
      // Security events are append-only and their user_id is normally
      // nullified by ON DELETE SET NULL. That nullification is an UPDATE and
      // is blocked by the append-only trigger, so perform it explicitly inside
      // this trusted cleanup transaction by temporarily lifting the triggers.
      await run(db, "DROP TRIGGER IF EXISTS security_events_no_update");
      await run(db, "DROP TRIGGER IF EXISTS security_events_no_delete");
      try {
        await run(db, "UPDATE security_events SET user_id=NULL WHERE user_id=?", [candidate.id]);
        const removed = await run(db, `DELETE FROM users WHERE id=? AND email_verified=FALSE AND google_sub IS NULL
          AND NOT EXISTS (SELECT 1 FROM orders WHERE user_id=?)`, [candidate.id, candidate.id]);
        deleted += removed.changes;
      } finally {
        await run(db, `CREATE TRIGGER IF NOT EXISTS security_events_no_update BEFORE UPDATE ON security_events BEGIN SELECT RAISE(ABORT,'security events are append-only'); END`);
        await run(db, `CREATE TRIGGER IF NOT EXISTS security_events_no_delete BEFORE DELETE ON security_events BEGIN SELECT RAISE(ABORT,'security events are append-only'); END`);
      }
    }
  });
  return { deleted, invalidated };
}

async function allSafe(db, sql, params) {
  const { all } = require("./sqlite");
  return all(db, sql, params);
}

module.exports = {
  ATTEMPTS_MESSAGE,
  EXPIRED_MESSAGE,
  INVALID_MESSAGE,
  OTP_PATTERN,
  cleanupExpiredRegistrations,
  generateOtp,
  hashOtp,
  issueRegistrationOtp,
  resendRegistrationOtp,
  verifyRegistrationOtp,
};
