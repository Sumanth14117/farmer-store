"use strict";

// CI runs the backend suite with M3_TEST_SECURITY_BYPASS=true so legacy fixtures can pass
// the security gates. That bypass makes enforceAdminMfa() in backend/index.js return early,
// so a test inside that environment cannot prove the MFA gate. node --test runs every test
// file in its own process, so disabling the bypass here affects only this file and the CI
// bypass stays available for the other suites.
//
// This suite asserts the real gate: an admin without enrolment is rejected, an enrolled
// admin session without a completed second factor is rejected, and a session that completed
// MFA reaches the admin route. Sessions are created through the supported session seam, so
// the normal authentication middleware runs on every request.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-admin-mfa-no-bypass-"));
Object.assign(process.env, {
  NODE_ENV: "test",
  DEPLOYMENT_ENV: "test",
  M3_TEST_SECURITY_BYPASS: "false",
  JWT_SECRET: "admin-mfa-no-bypass-test-secret-never-use-in-production-123456",
  AUTH_RATE_LIMIT_HMAC_SECRET: "admin-mfa-no-bypass-hmac-test-secret-never-use-in-production-123456",
  DB_FILE: path.join(root, "default.sqlite"),
  ENV_FILE: path.join(root, "absent.env"),
  EMAIL_PROVIDER: "test",
  EMAIL_OUTBOX_ENCRYPTION_KEY: "33".repeat(32),
  ORDER_ADDRESS_ENCRYPTION_ACTIVE_KEY_VERSION: "1",
  ORDER_ADDRESS_ENCRYPTION_KEY_V1: "44".repeat(32),
});

const securityMode = require("../securityMode");
const database = require("../db");
const { createApp } = require("../index");
const config = require("../config");
const { createSessionInTransaction } = require("../authSessions");
const { get, run, transaction } = require("../sqlite");

async function adminSession(db, { name, email, mfaEnabled, mfaCompleted = false }) {
  const inserted = await run(db, `INSERT INTO users(name,email,password,password_hash,is_admin,role,status,email_verified,mfa_enabled)
    VALUES(?,?,'test-only-password','test-only-password',1,'admin','active',1,?)`, [name, email, mfaEnabled ? 1 : 0]);
  const user = await get(db, "SELECT * FROM users WHERE id=?", [inserted.lastID]);
  const req = { get: () => "admin MFA enforcement no-bypass test", ip: "127.0.0.1", socket: { remoteAddress: "127.0.0.1" } };
  let session;
  await transaction(db, async () => {
    session = await createSessionInTransaction(db, user, req, config.jwtSecret, { mfaCompleted });
  });
  return { id: inserted.lastID, token: session.response.accessToken };
}

test("admin MFA gate enforces enrolment and verification when the security bypass is disabled", async (t) => {
  assert.equal(securityMode.testSecurityBypass, false, "this process must not run with the test security bypass");
  const db = database.createDatabase(path.join(root, "fixture.sqlite"));
  await db.ready;
  const app = createApp({ database: db, secret: config.jwtSecret });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await db.closeAsync().catch(() => {});
    await database.closeAsync().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const request = async (url, token) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api${url}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    return { status: response.status, data: await response.json().catch(() => null) };
  };

  const notEnrolled = await adminSession(db, {
    name: "MFA Admin Not Enrolled", email: "mfa-not-enrolled@example.test", mfaEnabled: false,
  });
  const notEnrolledResponse = await request("/admin/stats", notEnrolled.token);
  assert.equal(notEnrolledResponse.status, 403, "an admin without MFA enrolment is rejected");
  assert.equal(notEnrolledResponse.data.error, "MFA enrollment required");

  const incomplete = await adminSession(db, {
    name: "MFA Admin Incomplete", email: "mfa-incomplete@example.test", mfaEnabled: true, mfaCompleted: false,
  });
  const incompleteResponse = await request("/admin/stats", incomplete.token);
  assert.equal(incompleteResponse.status, 403, "an enrolled admin session without completed MFA is rejected");
  assert.equal(incompleteResponse.data.error, "MFA verification required");

  const completed = await adminSession(db, {
    name: "MFA Admin Completed", email: "mfa-completed@example.test", mfaEnabled: true, mfaCompleted: true,
  });
  const completedResponse = await request("/admin/stats", completed.token);
  assert.equal(completedResponse.status, 200, "a session that completed MFA reaches the admin route");
});
