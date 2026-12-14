"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-first-admin-"));
Object.assign(process.env, {
  NODE_ENV: "test",
  DEPLOYMENT_ENV: "test",
  M3_TEST_SECURITY_BYPASS: "false",
  JWT_SECRET: "first-admin-bootstrap-test-secret-never-use-in-production",
  MFA_ENCRYPTION_KEY: "5a".repeat(32),
  OAUTH_FLOW_ENCRYPTION_KEY: "7b".repeat(32),
  DB_FILE: path.join(root, "application.sqlite"),
  ENV_FILE: path.join(root, "absent.env"),
  AUTH_RATE_LIMIT_MAX: "1000",
});

const database = require("../db");
const { all, get, run } = require("../sqlite");
const PS = require("../passwordService");
const { createApp } = require("../index");
const {
  BootstrapError,
  EXPECTED_PRIMARY_DATABASE,
  validateTarget,
  verifySchema,
  countAdmins,
  assertNoAdmin,
  probeMfaReadiness,
  createFirstAdmin,
  publicResult,
} = require("../scripts/bootstrap-first-admin");

let databaseSequence = 0;

async function makeDatabase(t) {
  const directory = fs.mkdtempSync(path.join(root, "case-"));
  const db = database.createDatabase(path.join(directory, `bootstrap-${++databaseSequence}.sqlite`));
  await db.ready;
  t.after(async () => { await db.closeAsync().catch(() => {}); });
  return db;
}

test.after(async () => {
  await database.closeAsync().catch(() => {});
  fs.rmSync(root, { recursive: true, force: true });
});

test("creates exactly one active, email-verified administrator with a hashed password and audit event", async (t) => {
  const db = await makeDatabase(t);
  assert.equal(await countAdmins(db), 0);
  await assert.doesNotReject(verifySchema(db));
  await assert.doesNotReject(assertNoAdmin(db));

  const password = "correct horse battery staple 15";
  const result = await createFirstAdmin({
    db,
    name: "Bootstrap Administrator",
    email: "Admin@Example.Test",
    password,
  });

  assert.equal(result.email, "admin@example.test");
  const row = await get(db, "SELECT * FROM users WHERE id=?", [result.userId]);
  assert.equal(row.role, "admin");
  assert.equal(row.is_admin, 1);
  assert.equal(row.status, "active");
  assert.equal(row.email_verified, 1);
  assert.ok(row.email_verified_at);
  assert.ok(row.password_changed_at);
  assert.ok(String(row.password_hash).startsWith("scrypt:v1:"));
  assert.equal(row.password, row.password_hash);
  assert.equal(row.mfa_enabled, 0);
  assert.equal(row.mfa_secret_ciphertext, null);
  assert.equal((await PS.verifyPassword(password, row.password_hash)).ok, true);
  assert.equal(await countAdmins(db), 1);
  assert.equal((await get(db, "SELECT COUNT(*) AS count FROM users WHERE role='admin' AND status='active'")).count, 1);

  const events = await all(db, "SELECT event_type,metadata_json FROM security_events WHERE user_id=?", [result.userId]);
  assert.equal(events.length, 1);
  assert.equal(events[0].event_type, "admin_bootstrapped");
  assert.deepEqual(JSON.parse(events[0].metadata_json), {
    method: "local_bootstrap", scope: "first_admin", role: "admin",
  });

  const summary = JSON.stringify(publicResult(result));
  assert.equal(summary.includes(password), false);
  assert.equal(summary.includes("scrypt:"), false);
  assert.equal(summary.includes("secret"), false);
  assert.equal(events[0].metadata_json.includes(password), false);
  assert.equal(events[0].metadata_json.includes(row.password_hash), false);
});

test("never writes the password, hash, or MFA material to console output", async (t) => {
  const db = await makeDatabase(t);
  const password = "console silence administrator 123";
  const captured = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (...args) => captured.push(args.join(" "));
  console.error = (...args) => captured.push(args.join(" "));
  let result;
  try {
    result = await createFirstAdmin({
      db, name: "Quiet Administrator", email: "quiet-admin@example.test", password,
    });
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }

  const output = captured.join("\n");
  assert.equal(output.includes(password), false);
  assert.equal(output.includes("scrypt:"), false);
  const row = await get(db, "SELECT password_hash FROM users WHERE id=?", [result.userId]);
  assert.equal(output.includes(row.password_hash), false);
  assert.equal(JSON.stringify(publicResult(result)).includes(password), false);
});

test("refuses an email that belongs to an existing customer instead of promoting it", async (t) => {
  const db = await makeDatabase(t);
  const existingHash = await PS.hashPassword("existing customer password 12345");
  await run(db, `INSERT INTO users(name,email,password,password_hash,role,status,email_verified)
    VALUES(?,?,?,?,'customer','active',1)`,
  ["Existing Customer", "shared-address@example.test", existingHash, existingHash]);
  const before = await get(db, "SELECT * FROM users WHERE email=?", ["shared-address@example.test"]);

  await assert.rejects(createFirstAdmin({
    db, name: "Would Be Admin", email: "Shared-Address@Example.Test",
    password: "would be admin password 12345",
  }), (error) => error instanceof BootstrapError && error.code === "EMAIL_EXISTS");

  assert.deepEqual(await get(db, "SELECT * FROM users WHERE email=?", ["shared-address@example.test"]), before);
  assert.equal((await get(db, "SELECT COUNT(*) AS count FROM users WHERE role='admin'")).count, 0);
});

test("refuses to create a second administrator and leaves the first administrator unchanged", async (t) => {
  const db = await makeDatabase(t);
  const first = await createFirstAdmin({
    db, name: "First Administrator", email: "first-admin@example.test",
    password: "first administrator password 123",
  });
  const before = await get(db, "SELECT * FROM users WHERE id=?", [first.userId]);

  await assert.rejects(createFirstAdmin({
    db, name: "Second Administrator", email: "second-admin@example.test",
    password: "second administrator password 123",
  }), (error) => error instanceof BootstrapError && error.code === "ADMIN_EXISTS");

  assert.equal((await get(db, "SELECT COUNT(*) AS count FROM users")).count, 1);
  assert.deepEqual(await get(db, "SELECT * FROM users WHERE id=?", [first.userId]), before);
});

test("refuses a configured database that is not the expected primary target", () => {
  const actual = path.join(root, "actual.sqlite");
  const expected = path.join(root, "expected.sqlite");
  fs.writeFileSync(actual, "");
  fs.writeFileSync(expected, "");

  const resolved = validateTarget({
    databaseFile: actual,
    expectedDatabaseFile: actual,
    isProduction: false,
    deploymentEnv: "development",
    nodeEnv: "development",
    testSecurityBypass: false,
  });
  assert.equal(resolved, path.resolve(actual));

  assert.throws(() => validateTarget({
    databaseFile: actual,
    expectedDatabaseFile: expected,
    isProduction: false,
    deploymentEnv: "development",
    nodeEnv: "development",
    testSecurityBypass: false,
  }), (error) => error instanceof BootstrapError && error.code === "UNEXPECTED_DATABASE");

  assert.throws(() => validateTarget({
    databaseFile: actual,
    expectedDatabaseFile: actual,
    isProduction: true,
    deploymentEnv: "production",
    nodeEnv: "production",
    testSecurityBypass: false,
  }), (error) => error instanceof BootstrapError && error.code === "PRODUCTION_REFUSED");

  assert.throws(() => validateTarget({
    databaseFile: actual,
    expectedDatabaseFile: actual,
    isProduction: false,
    deploymentEnv: "development",
    nodeEnv: "test",
    testSecurityBypass: true,
  }), (error) => error instanceof BootstrapError && error.code === "TEST_BYPASS_REFUSED");

  assert.equal(EXPECTED_PRIMARY_DATABASE, path.resolve(__dirname, "..", "data", "m13-demo", "farmer-store-demo.sqlite"));
});

test("rejects an invalid email without creating a user", async (t) => {
  const db = await makeDatabase(t);
  await assert.rejects(createFirstAdmin({
    db, name: "Invalid Email", email: "not-an-email", password: "valid password for bootstrap 123",
  }), (error) => error instanceof BootstrapError && error.code === "INVALID_EMAIL");
  assert.equal((await get(db, "SELECT COUNT(*) AS count FROM users")).count, 0);
});

test("rejects a weak password without creating a user", async (t) => {
  const db = await makeDatabase(t);
  await assert.rejects(createFirstAdmin({
    db, name: "Weak Password", email: "weak-password@example.test", password: "short",
  }), (error) => error instanceof BootstrapError && error.code === "WEAK_PASSWORD"
    && /at least 15 characters/.test(error.message));
  assert.equal((await get(db, "SELECT COUNT(*) AS count FROM users")).count, 0);
});

test("rolls back the administrator insert when the audit write fails", async (t) => {
  const db = await makeDatabase(t);
  let auditCalls = 0;
  await assert.rejects(createFirstAdmin({
    db,
    name: "Rollback Administrator",
    email: "rollback-admin@example.test",
    password: "rollback administrator password 123",
    recordAudit: async () => { auditCalls += 1; throw new Error("audit storage unavailable"); },
  }), /audit storage unavailable/);

  assert.equal(auditCalls, 1);
  assert.equal((await get(db, "SELECT COUNT(*) AS count FROM users")).count, 0);
  assert.equal((await get(db, "SELECT COUNT(*) AS count FROM security_events")).count, 0);
});

test("leaves existing customers and farmers unchanged", async (t) => {
  const db = await makeDatabase(t);
  const existingHash = await PS.hashPassword("existing account password 12345");
  await run(db, `INSERT INTO users(name,email,password,password_hash,role,status,email_verified)
    VALUES(?,?,?,?,'customer','active',1)`,
  ["Existing Customer", "existing-customer@example.test", existingHash, existingHash]);
  await run(db, `INSERT INTO users(name,email,password,password_hash,role,status,email_verified)
    VALUES(?,?,?,?,'farmer','active',1)`,
  ["Existing Farmer", "existing-farmer@example.test", existingHash, existingHash]);

  const columns = "id,name,email,password,password_hash,role,status,is_admin,email_verified,email_verified_at,mfa_enabled";
  const before = await all(db, `SELECT ${columns} FROM users WHERE role IN ('customer','farmer') ORDER BY id`);
  await createFirstAdmin({
    db, name: "New Administrator", email: "new-admin@example.test",
    password: "new administrator password 123",
  });
  const after = await all(db, `SELECT ${columns} FROM users WHERE role IN ('customer','farmer') ORDER BY id`);

  assert.deepEqual(after, before);
  assert.equal((await get(db, "SELECT COUNT(*) AS count FROM users WHERE role='customer'")).count, 1);
  assert.equal((await get(db, "SELECT COUNT(*) AS count FROM users WHERE role='farmer'")).count, 1);
  assert.equal((await get(db, "SELECT COUNT(*) AS count FROM users WHERE role='admin'")).count, 1);
});

test("refuses when MFA enrollment cannot be completed", async (t) => {
  const db = await makeDatabase(t);
  await assert.rejects(createFirstAdmin({
    db,
    name: "MFA Blocked Administrator",
    email: "mfa-blocked@example.test",
    password: "mfa blocked administrator password 123",
    mfaProbe: () => { throw new BootstrapError("MFA_UNAVAILABLE", "MFA unavailable"); },
  }), (error) => error instanceof BootstrapError && error.code === "MFA_UNAVAILABLE");
  assert.equal((await get(db, "SELECT COUNT(*) AS count FROM users")).count, 0);

  assert.throws(() => probeMfaReadiness({
    generateSecret: () => "TEST-SECRET",
    encryptSecret: () => { throw new Error("no encryption key"); },
    decryptSecret: () => "TEST-SECRET",
  }), (error) => error instanceof BootstrapError && error.code === "MFA_UNAVAILABLE");
});

test("has no public HTTP bootstrap route", async (t) => {
  const db = await makeDatabase(t);
  const app = createApp({
    database: db,
    secret: process.env.JWT_SECRET,
    allowedOrigins: ["http://localhost:5173"],
  });
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const port = server.address().port;
  // Unmounted paths must 404. Unknown paths under /api/admin are rejected by the
  // existing admin authentication gate (401) before routing, and must never
  // create an account.
  const expectations = [
    ["/bootstrap-first-admin", 404],
    ["/api/bootstrap-first-admin", 404],
    ["/api/admin/bootstrap", 401],
    ["/api/admin/bootstrap-first-admin", 401],
  ];
  for (const [route, expectedStatus] of expectations) {
    const response = await fetch(`http://127.0.0.1:${port}${route}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(response.status, expectedStatus, `${route} must not expose a bootstrap endpoint`);
    await response.arrayBuffer();
  }
  assert.equal((await get(db, "SELECT COUNT(*) AS count FROM users")).count, 0);
  assert.equal((await get(db, "SELECT COUNT(*) AS count FROM security_events")).count, 0);
});
