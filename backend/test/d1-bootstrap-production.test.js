"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const backendRoot = path.join(__dirname, "..");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "d1-bootstrap-prod-"));
const dbFile = path.join(root, "prod.sqlite");

// Migrate a temp DB so verifySchema passes.
const { execFileSync } = require("node:child_process");
// Use node to run migrations via db.js
const migrateScript = path.join(root, "migrate.js");
fs.writeFileSync(migrateScript, `
const db = require(${JSON.stringify(path.join(backendRoot, "db.js"))});
(async () => {
  const d = db.createDatabase(${JSON.stringify(dbFile)});
  await d.ready;
  await d.closeAsync();
  process.exit(0);
})();
`);
execFileSync(process.execPath, [migrateScript], {
  cwd: backendRoot,
  env: {
    ...process.env,
    NODE_ENV: "test",
    DEPLOYMENT_ENV: "test",
    M3_TEST_SECURITY_BYPASS: "false",
    JWT_SECRET: "d1-bootstrap-production-test-secret-not-real-1234567890",
    MFA_ENCRYPTION_KEY: "ab".repeat(32),
    OAUTH_FLOW_ENCRYPTION_KEY: "cd".repeat(32),
    DB_FILE: dbFile,
    ENV_FILE: path.join(root, "absent.env"),
  },
  stdio: "ignore",
});

function baseEnv(overrides = {}) {
  return {
    ...process.env,
    ENV_FILE: path.join(root, "absent.env"),
    NODE_ENV: "production",
    DEPLOYMENT_ENV: "production",
    M3_TEST_SECURITY_BYPASS: "false",
    JWT_SECRET: "d1-bootstrap-production-test-secret-not-real-1234567890",
    MFA_ENCRYPTION_KEY: "ab".repeat(32),
    OAUTH_FLOW_ENCRYPTION_KEY: "cd".repeat(32),
    AUTH_RATE_LIMIT_HMAC_SECRET: "ef".repeat(32),
    EMAIL_OUTBOX_ENCRYPTION_KEY: "12".repeat(32),
    ORDER_ADDRESS_ENCRYPTION_KEY_V1: "55".repeat(32),
    ORDER_ADDRESS_ENCRYPTION_ACTIVE_KEY_VERSION: "1",
    DB_FILE: dbFile,
    BOOTSTRAP_ADMIN_ALLOWED_DB_ROOT: root,
    UPLOAD_DIR: path.join(root, "uploads"),
    TRUST_PROXY: "1",
    FRONTEND_BASE_URL: "https://store.example.test",
    CORS_ALLOWED_ORIGINS: "https://store.example.test",
    ...overrides,
  };
}

function spawnBootstrap(envOverrides = {}, stdin = "") {
  return spawnSync(process.execPath, ["scripts/bootstrap-admin-production.cjs"], {
    cwd: backendRoot,
    env: baseEnv(envOverrides),
    input: stdin,
    encoding: "utf8",
    timeout: 20000,
  });
}

test("d1-bootstrap: refuses when BOOTSTRAP_ADMIN_TOKEN is missing", () => {
  const r = spawnBootstrap({ BOOTSTRAP_ADMIN_TOKEN: "" });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /BOOTSTRAP_ADMIN_TOKEN is required/);
});

test("d1-bootstrap: refuses when token is too short", () => {
  const r = spawnBootstrap({ BOOTSTRAP_ADMIN_TOKEN: "short" });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /at least 32 characters/);
});

test("d1-bootstrap: refuses when name is missing", () => {
  const r = spawnBootstrap({
    BOOTSTRAP_ADMIN_TOKEN: "a".repeat(32),
    BOOTSTRAP_ADMIN_EMAIL: "admin@example.test",
  });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /BOOTSTRAP_ADMIN_NAME is required/);
});

test("d1-bootstrap: refuses in non-production", () => {
  const r = spawnBootstrap({
    NODE_ENV: "development",
    DEPLOYMENT_ENV: "development",
    BOOTSTRAP_ADMIN_TOKEN: "a".repeat(32),
    BOOTSTRAP_ADMIN_NAME: "Admin",
    BOOTSTRAP_ADMIN_EMAIL: "admin@example.test",
  });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /intended for production deployments only/);
});

test("d1-bootstrap: refuses when BOOTSTRAP_ADMIN_PASSWORD env is set", () => {
  const r = spawnBootstrap({
    BOOTSTRAP_ADMIN_TOKEN: "a".repeat(32),
    BOOTSTRAP_ADMIN_NAME: "Admin",
    BOOTSTRAP_ADMIN_EMAIL: "admin@example.test",
    BOOTSTRAP_ADMIN_PASSWORD: "insecure env password value",
  });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /BOOTSTRAP_ADMIN_PASSWORD is disabled/);
});

test("d1-bootstrap: refuses unapproved database path", () => {
  const otherRoot = fs.mkdtempSync(path.join(os.tmpdir(), "other-"));
  const otherDb = path.join(otherRoot, "other.sqlite");
  fs.writeFileSync(otherDb, "");
  const r = spawnBootstrap({
    BOOTSTRAP_ADMIN_TOKEN: "a".repeat(32),
    BOOTSTRAP_ADMIN_NAME: "Admin",
    BOOTSTRAP_ADMIN_EMAIL: "admin@example.test",
    BOOTSTRAP_ADMIN_ALLOWED_DB_ROOT: root,
    DB_FILE: otherDb,
  });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /outside the approved root|DATABASE_NOT_FOUND|DATABASE_NOT_APPROVED/);
  fs.rmSync(otherRoot, { recursive: true, force: true });
});

test("d1-bootstrap: refuses traversal path", () => {
  const r = spawnBootstrap({
    BOOTSTRAP_ADMIN_TOKEN: "a".repeat(32),
    BOOTSTRAP_ADMIN_NAME: "Admin",
    BOOTSTRAP_ADMIN_EMAIL: "admin@example.test",
    DB_FILE: path.join(root, "..", "escape.sqlite"),
  });
  assert.notEqual(r.status, 0);
});

test("d1-bootstrap: successful bootstrap via stdin", () => {
  const stdin = [
    dbFile,
    "correct horse battery staple 15",
    "correct horse battery staple 15",
  ].join("\n") + "\n";
  const r = spawnBootstrap(
    {
      BOOTSTRAP_ADMIN_TOKEN: "a".repeat(32),
      BOOTSTRAP_ADMIN_NAME: "Admin User",
      BOOTSTRAP_ADMIN_EMAIL: "admin@example.test",
      BOOTSTRAP_ADMIN_PASSWORD_STDIN: "1",
    },
    stdin
  );
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /Administrator created/);
  assert.match(r.stdout, /Environment: production/);
  assert.match(r.stdout, new RegExp(dbFile.replace(/\\/g, "\\\\")));
});

test("d1-bootstrap: duplicate invocation refused", () => {
  const stdin = [
    dbFile,
    "correct horse battery staple 15",
    "correct horse battery staple 15",
  ].join("\n") + "\n";
  const r = spawnBootstrap(
    {
      BOOTSTRAP_ADMIN_TOKEN: "a".repeat(32),
      BOOTSTRAP_ADMIN_NAME: "Admin User",
      BOOTSTRAP_ADMIN_EMAIL: "admin@example.test",
      BOOTSTRAP_ADMIN_PASSWORD_STDIN: "1",
    },
    stdin
  );
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /An administrator already exists/);
});

test("d1-bootstrap: wrong confirmation aborts without write", () => {
  // Use a fresh migrated db
  const db2 = path.join(root, "prod2.sqlite");
  const ms = path.join(root, "migrate2.js");
  fs.writeFileSync(ms, `
const db = require(${JSON.stringify(path.join(backendRoot, "db.js"))});
(async () => {
  const d = db.createDatabase(${JSON.stringify(db2)});
  await d.ready;
  await d.closeAsync();
  process.exit(0);
})();
`);
  execFileSync(process.execPath, [ms], {
    cwd: backendRoot,
    env: {
      ...process.env,
      NODE_ENV: "test",
      DEPLOYMENT_ENV: "test",
      M3_TEST_SECURITY_BYPASS: "false",
      JWT_SECRET: "d1-bootstrap-production-test-secret-not-real-1234567890",
      MFA_ENCRYPTION_KEY: "ab".repeat(32),
      OAUTH_FLOW_ENCRYPTION_KEY: "cd".repeat(32),
      DB_FILE: db2,
      ENV_FILE: path.join(root, "absent.env"),
    },
    stdio: "ignore",
  });
  const stdin = [
    "/wrong/path/db.sqlite",
    "correct horse battery staple 15",
    "correct horse battery staple 15",
  ].join("\n") + "\n";
  const r = spawnSync(process.execPath, ["scripts/bootstrap-admin-production.cjs"], {
    cwd: backendRoot,
    env: baseEnv({
      BOOTSTRAP_ADMIN_TOKEN: "a".repeat(32),
      BOOTSTRAP_ADMIN_NAME: "Admin User",
      BOOTSTRAP_ADMIN_EMAIL: "admin2@example.test",
      BOOTSTRAP_ADMIN_PASSWORD_STDIN: "1",
      DB_FILE: db2,
      BOOTSTRAP_ADMIN_ALLOWED_DB_ROOT: root,
    }),
    input: stdin,
    encoding: "utf8",
    timeout: 20000,
  });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /confirmation did not match/);
});

test.after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});