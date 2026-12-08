const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

process.env.NODE_ENV = "test";
process.env.DEPLOYMENT_ENV = "test";
process.env.M3_TEST_SECURITY_BYPASS = "true";
process.env.OAUTH_FLOW_ENCRYPTION_KEY = "78".repeat(32);
process.env.JWT_SECRET = "m2-test-secret-not-a-real-credential-123456";
process.env.EMAIL_OUTBOX_ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef";
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "fs-otp-cleanup-"));
process.env.DB_FILE = path.join(temp, "test.sqlite");
process.env.ENV_FILE = path.join(temp, "missing-env");

const db = require("../db");
const { run, get, all } = require("../sqlite");
const OTP = require("../otpService");
const SE = require("../securityEvents");
const bcrypt = require("bcrypt");

function oldIso(hours) {
  return new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
}

async function makeUser({ email, verified = 0, role = "customer", isDemo = 0, googleSub = null }) {
  const hashed = await bcrypt.hash("Password123!", 4);
  const r = await run(db, `INSERT INTO users(name,email,password,password_hash,role,status,email_verified,email_verified_at,is_demo,google_sub,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
    ["Test", email, hashed, hashed, role, "active", verified, verified ? new Date().toISOString() : null, isDemo, googleSub, oldIso(48)]);
  return r.lastID;
}

test("M15 cleanup removes expired pending registrations", async () => {
  await db.ready;
  const uid = await makeUser({ email: "pending-cleanup@example.test", verified: 0 });
  await run(db, `INSERT INTO registration_otp_challenges(user_id,otp_hash,expires_at,attempts_remaining,max_attempts,last_sent_at,created_at)
    VALUES(?,?,?,?,?,?,?)`, [uid, "hash", oldIso(2), 5, 5, oldIso(2), oldIso(2)]);
  await SE.recordSecurityEvent(db, { userId: uid, eventType: "email_verification_sent", metadata: { purpose: "signup" } });
  const before = await get(db, "SELECT id FROM users WHERE id=?", [uid]);
  assert.ok(before);
  const res = await OTP.cleanupExpiredRegistrations(db, { now: new Date(), batchSize: 100 });
  assert.ok(res.deleted >= 1);
  const after = await get(db, "SELECT id FROM users WHERE id=?", [uid]);
  assert.equal(after, undefined);
  const ch = await all(db, "SELECT id FROM registration_otp_challenges WHERE user_id=?", [uid]);
  assert.equal(ch.length, 0);
});

test("M15 cleanup protects verified accounts", async () => {
  await db.ready;
  const uid = await makeUser({ email: "verified-cleanup@example.test", verified: 1 });
  await OTP.cleanupExpiredRegistrations(db, { now: new Date(), batchSize: 100 });
  const after = await get(db, "SELECT id,email_verified FROM users WHERE id=?", [uid]);
  assert.ok(after);
  assert.equal(Number(after.email_verified), 1);
});

test("M15 cleanup protects existing active customers", async () => {
  await db.ready;
  const uid = await makeUser({ email: "active-customer-cleanup@example.test", verified: 1 });
  await OTP.cleanupExpiredRegistrations(db, { now: new Date(), batchSize: 100 });
  const after = await get(db, "SELECT id FROM users WHERE id=?", [uid]);
  assert.ok(after);
});

test("M15 cleanup protects approved farmers", async () => {
  await db.ready;
  const uid = await makeUser({ email: "farmer-cleanup@example.test", verified: 1, role: "farmer" });
  await run(db, `INSERT INTO farmer_applications(user_id,status) VALUES(?,?)`, [uid, "approved"]);
  await OTP.cleanupExpiredRegistrations(db, { now: new Date(), batchSize: 100 });
  const after = await get(db, "SELECT id FROM users WHERE id=?", [uid]);
  assert.ok(after);
  const app = await get(db, "SELECT id FROM farmer_applications WHERE user_id=?", [uid]);
  assert.ok(app);
});

test("M15 cleanup retains unrelated security events and skips user", async () => {
  await db.ready;
  const uid = await makeUser({ email: "unrelated-se-cleanup@example.test", verified: 0 });
  await SE.recordSecurityEvent(db, { userId: uid, eventType: "login_success" });
  await OTP.cleanupExpiredRegistrations(db, { now: new Date(), batchSize: 100 });
  const after = await get(db, "SELECT id FROM users WHERE id=?", [uid]);
  assert.ok(after, "user with unrelated security event must remain");
  const se = await all(db, "SELECT id FROM security_events WHERE user_id=?", [uid]);
  assert.ok(se.length >= 1, "unrelated security event retained");
});

test("M15 cleanup retains registration security events with null user", async () => {
  await db.ready;
  const uid = await makeUser({ email: "reg-se-cleanup@example.test", verified: 0 });
  await SE.recordSecurityEvent(db, { userId: uid, eventType: "email_verification_sent", metadata: { purpose: "signup" } });
  await SE.recordSecurityEvent(db, { userId: uid, eventType: "login_failure", metadata: { scope: "registration", reason: "otp_failed" } });
  const beforeCount = (await all(db, "SELECT id FROM security_events WHERE user_id=?", [uid])).length;
  await OTP.cleanupExpiredRegistrations(db, { now: new Date(), batchSize: 100 });
  const after = await get(db, "SELECT id FROM users WHERE id=?", [uid]);
  assert.equal(after, undefined);
  const orphaned = await all(db, "SELECT id FROM security_events WHERE user_id IS NULL");
  assert.ok(orphaned.length >= beforeCount, "registration security events retained (anonymized)");
});

test("M15 cleanup idempotent and concurrent", async () => {
  await db.ready;
  await Promise.all([
    OTP.cleanupExpiredRegistrations(db, { now: new Date(), batchSize: 100 }),
    OTP.cleanupExpiredRegistrations(db, { now: new Date(), batchSize: 100 }),
  ]);
  // no throw
  await OTP.cleanupExpiredRegistrations(db, { now: new Date(), batchSize: 100 });
});
