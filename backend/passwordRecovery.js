"use strict";
const crypto = require("node:crypto");
const { get, run, transaction } = require("./sqlite");
const { timestampMs } = require("./databaseSerialization");
const { enqueue } = require("./emailOutbox");
const { hashPassword } = require("./passwordService");
const HASH_LIMITER = require("./passwordResetHashLimiter");

function generateToken() { return crypto.randomBytes(32).toString("base64url"); }
function hashToken(t) { return crypto.createHash("sha256").update(t).digest("hex"); }

async function issueResetToken(db, { userId, ipHash, expiresInMs = 45 * 60 * 1000, inTransaction = false }) {
  const token = generateToken();
  const hash = hashToken(token);
  const expires = new Date(Date.now() + expiresInMs).toISOString();
  const work = async tx => {
    const ops = tx || db;
    if (ops.client === "postgres") await get(ops, "SELECT id FROM users WHERE id=? FOR UPDATE", [userId]);
    await run(ops, "UPDATE password_reset_tokens SET used_at=CURRENT_TIMESTAMP WHERE user_id=? AND used_at IS NULL", [userId]);
    await run(ops, "INSERT INTO password_reset_tokens(user_id,token_hash,expires_at,request_ip_hash) VALUES(?,?,?,?)", [userId, hash, expires, ipHash]);
  };
  if (inTransaction) await work();
  else await transaction(db, work);
  return { token, expires };
}

async function consumeResetToken(db, { token }) {
  const hash = hashToken(token);
  let result = { ok: false, reason: "invalid" };
  await transaction(db, async tx => {
    const ops = tx || db;
    const row = await get(ops, "SELECT * FROM password_reset_tokens WHERE token_hash=?", [hash]);
    if (!row) { result = { ok: false, reason: "invalid" }; return; }
    if (row.used_at) { result = { ok: false, reason: "used" }; return; }
    if (!(timestampMs(row.expires_at) > Date.now())) { result = { ok: false, reason: "expired" }; return; }
    const upd = await run(ops, "UPDATE password_reset_tokens SET used_at=CURRENT_TIMESTAMP WHERE id=? AND used_at IS NULL", [row.id]);
    if (upd.changes !== 1) { result = { ok: false, reason: "concurrent" }; return; }
    result = { ok: true, row };
  });
  return result;
}

async function resetPassword(db, { token, newPassword, secret, hashPasswordFn = hashPassword }) {
  if (typeof token !== "string" || !token) return { ok: false, reason: "invalid" };
  const hash = hashToken(token);
  // Validate the token before doing CPU-bound password hashing. The transaction below
  // re-checks and consumes it atomically, so this preflight cannot turn a single-use
  // token into a reusable one. Invalid, expired and already-used tokens are cheap.
  const preflight = await get(db, "SELECT id,user_id,used_at,expires_at FROM password_reset_tokens WHERE token_hash=?", [hash]);
  if (!preflight) return { ok: false, reason: "invalid" };
  if (preflight.used_at) return { ok: false, reason: "used" };
  if (!(timestampMs(preflight.expires_at) > Date.now())) return { ok: false, reason: "expired" };
  // Bound simultaneous scrypt work globally. The permit is acquired only after
  // the cheap token preflight and before any database transaction; no transaction
  // is held while waiting or hashing. Reject immediately when the process is at
  // its configured hashing concurrency; there is no unbounded queue.
  const releaseHash = HASH_LIMITER.tryAcquire();
  if (!releaseHash) return { ok: false, reason: "overloaded", overloaded: true };
  let hashed;
  try {
    hashed = await hashPasswordFn(newPassword);
  } finally {
    releaseHash();
  }
  let userId = null;
  const cons = await transaction(db, async tx => {
    const ops = tx || db;
    // Match credential-linking lock order: account first, then its tokens.
    if (ops.client === "postgres") await get(ops, "SELECT id FROM users WHERE id=? FOR UPDATE", [preflight.user_id]);
    const row = await get(ops, "SELECT * FROM password_reset_tokens WHERE token_hash=?", [hash]);
    if (!row) return { ok: false, reason: "invalid" };
    if (row.used_at) return { ok: false, reason: "used" };
    if (!(timestampMs(row.expires_at) > Date.now())) return { ok: false, reason: "expired" };
    const upd = await run(ops, "UPDATE password_reset_tokens SET used_at=CURRENT_TIMESTAMP WHERE id=? AND used_at IS NULL", [row.id]);
    if (upd.changes !== 1) return { ok: false, reason: "concurrent" };
    await run(ops, "UPDATE users SET password=?, password_hash=?, password_changed_at=CURRENT_TIMESTAMP WHERE id=?", [hashed, hashed, row.user_id]);
    await run(ops, "UPDATE sessions SET revoked_at=COALESCE(revoked_at,CURRENT_TIMESTAMP) WHERE user_id=?", [row.user_id]);
    userId = row.user_id;
    return { ok: true, row };
  });
  if (!cons.ok) return cons;
  const user = await get(db, "SELECT email FROM users WHERE id=?", [userId]);
  if (user) {
    await enqueue(db, {
      to: user.email,
      category: "password_reset",
      subject: "Your password was reset",
      body: "Your password was successfully reset. If you did not do this, contact support immediately.",
    }).catch(() => {});
  }
  return { ok: true, userId };
}

module.exports = { generateToken, hashToken, issueResetToken, consumeResetToken, resetPassword };
