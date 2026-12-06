"use strict";
const crypto = require("node:crypto");
const { get, run, transaction } = require("./sqlite");
const { enqueue } = require("./emailOutbox");

function generateToken() { return crypto.randomBytes(32).toString("base64url"); }
function hashToken(t) { return crypto.createHash("sha256").update(t).digest("hex"); }

async function issueVerificationToken(db, { userId, purpose, newEmail = null, expiresInMs, inTransaction = false }) {
  const token = generateToken();
  const hash = hashToken(token);
  const expires = new Date(Date.now() + expiresInMs).toISOString();
  const work = async () => {
    // invalidate older unused tokens for same user/purpose
    await run(db, "UPDATE email_verification_tokens SET used_at=CURRENT_TIMESTAMP WHERE user_id=? AND purpose=? AND used_at IS NULL", [userId, purpose]);
    await run(db, "INSERT INTO email_verification_tokens(user_id,token_hash,purpose,new_email,expires_at) VALUES(?,?,?,?,?)", [userId, hash, purpose, newEmail, expires]);
  };
  if (inTransaction) await work();
  else await transaction(db, work);
  return { token, expires };
}

async function consumeVerificationToken(db, { token, purpose, inTransaction = false }) {
  const hash = hashToken(token);
  const work = async () => {
    let result = { ok: false, reason: "invalid" };
    const row = await get(db, "SELECT * FROM email_verification_tokens WHERE token_hash=? AND purpose=?", [hash, purpose]);
    if (!row) return { ok: false, reason: "invalid" };
    if (row.used_at) return { ok: false, reason: "used" };
    if (new Date(row.expires_at) <= new Date()) return { ok: false, reason: "expired" };
    // mark used
    const upd = await run(db, "UPDATE email_verification_tokens SET used_at=CURRENT_TIMESTAMP WHERE id=? AND used_at IS NULL", [row.id]);
    if (upd.changes !== 1) return { ok: false, reason: "concurrent" };
    return { ok: true, row };
  };
  if (inTransaction) return work();
  return transaction(db, work);
}

async function sendVerificationEmail(db, { userId, email, purpose, newEmail, frontendBaseUrl, inTransaction = false }) {
  const expiresInMs = purpose === "email_change" ? 60 * 60 * 1000 : 24 * 60 * 60 * 1000;
  const work = async () => {
    const issued = await issueVerificationToken(db, { userId, purpose, newEmail: purpose === "email_change" ? newEmail : null, expiresInMs, inTransaction: true });
    const token = issued.token;
    // Put credentials in the fragment so they are never sent to the frontend server,
    // proxy logs, or a third-party Referer header. The SPA strips the fragment after
    // reading it.
    const verifyUrl = `${frontendBaseUrl}/verify-email#token=${encodeURIComponent(token)}&purpose=${purpose}`;
    try {
      // Do not store raw token in DB; only in email body (encrypted in outbox).
      await enqueue(db, {
        to: email,
        category: "verification",
        subject: "Verify your email",
        body: `Verify your email by visiting: ${verifyUrl}\nThis link expires in ${Math.round(expiresInMs/3600000)} hours.`,
      });
    } catch (error) {
      // Keep token issuance and outbox insertion consistent: if the required
      // outbox row cannot be written, remove the token issued for this attempt.
      await run(db, "DELETE FROM email_verification_tokens WHERE token_hash=?", [hashToken(token)]);
      throw error;
    }
    return { token };
  };
  if (inTransaction) await work();
  else await transaction(db, work);
  return { ok: true };
}

module.exports = { generateToken, hashToken, issueVerificationToken, consumeVerificationToken, sendVerificationEmail };
