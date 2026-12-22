"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "p616-operations-"));
Object.assign(process.env, {
  NODE_ENV: "test",
  DEPLOYMENT_ENV: "test",
  M3_TEST_SECURITY_BYPASS: "false",
  JWT_SECRET: "p616-operations-test-secret-not-real-1234567890",
  MFA_ENCRYPTION_KEY: "ab".repeat(32),
  OAUTH_FLOW_ENCRYPTION_KEY: "cd".repeat(32),
  AUTH_RATE_LIMIT_HMAC_SECRET: "ef".repeat(32),
  DB_FILE: path.join(root, "operations.sqlite"),
  UPLOAD_DIR: path.join(root, "uploads"),
  STORAGE_PROVIDER: "local",
  STORAGE_LOCAL_ROOT: path.join(root, "uploads"),
  ENV_FILE: path.join(root, "absent.env"),
});

const logger = require("../logger");
const { validateAdminUrl, resolveAdminSsl, provisionPostgresRoles, verifyPostgresRoles } = require("../scripts/postgres-roles.cjs");
const { isBackupFile } = require("../scripts/backup-postgres.cjs");
const database = require("../db");
const imageStorage = require("../productImageStorage");
const { createApp } = require("../index");

test("logger redacts sensitive field names without dropping harmless fields", () => {
  const input = {
    password: "pw",
    nested: {
      token: "tok",
      access_token: "tok2",
      secret: "sec",
      authorization: "Bearer abc",
      cookie: "sid=1",
      databaseUrl: "postgresql://user:pw@host/db",
      connectionString: "postgresql://user:pw@host/db",
      jwt: "jwt-value",
      key: "raw-key",
      credential: "cred",
      apiKey: "api-key",
      normal: "visible",
    },
  };
  const redacted = logger.redact(input);
  assert.equal(redacted.password, "[redacted]");
  for (const [key, value] of Object.entries(redacted.nested)) {
    if (key === "normal") assert.equal(value, "visible");
    else assert.equal(value, "[redacted]", `${key} must be redacted`);
  }
  assert.equal(input.password, "pw", "redaction must not mutate the caller's object");
  assert.equal(JSON.stringify(redacted).includes("postgresql://"), false);
});

test("PostgreSQL role administration validates URLs, schemes and TLS modes", () => {
  assert.doesNotThrow(() => validateAdminUrl("postgresql://admin:secret@db.example.test:5432/farmer_store"));
  assert.doesNotThrow(() => validateAdminUrl("postgres://admin:secret@db.example.test/farmer_store"));
  for (const [url, code] of [
    ["", "ADMIN_URL_REQUIRED"],
    ["http://admin:secret@db.example.test/farmer_store", "ADMIN_URL_INVALID"],
    ["not a url", "ADMIN_URL_INVALID"],
    ["postgresql://admin:secret@db.example.test/farmer_store?sslmode=disable", "ADMIN_URL_SSL_PARAMETER"],
    ["postgresql://admin:secret@db.example.test/farmer_store?sslcert=client.crt", "ADMIN_URL_SSL_PARAMETER"],
  ]) {
    assert.throws(() => validateAdminUrl(url), (error) => error.code === code, `${url || "(empty)"} should fail with ${code}`);
  }

  assert.deepEqual(resolveAdminSsl({ ssl: "verify-full", deploymentEnv: "production" }), { rejectUnauthorized: true });
  assert.deepEqual(resolveAdminSsl({ ssl: undefined, deploymentEnv: "production" }), { rejectUnauthorized: true });
  assert.deepEqual(resolveAdminSsl({ ssl: undefined, deploymentEnv: "test" }), { rejectUnauthorized: true });
  assert.deepEqual(resolveAdminSsl({ ssl: "true", deploymentEnv: "production" }), { rejectUnauthorized: true });
  assert.throws(() => resolveAdminSsl({ ssl: "require", deploymentEnv: "production" }), (error) => error.code === "ADMIN_SSL_INVALID");
  assert.throws(() => resolveAdminSsl({ ssl: "no-verify", deploymentEnv: "production" }), (error) => error.code === "ADMIN_SSL_INSECURE");
  assert.throws(() => resolveAdminSsl({ ssl: "no-verify", deploymentEnv: "test" }), (error) => error.code === "ADMIN_SSL_INSECURE");
  assert.throws(() => resolveAdminSsl({ ssl: "bogus", deploymentEnv: "production" }), (error) => error.code === "ADMIN_SSL_INVALID");
  assert.equal(resolveAdminSsl({ ssl: "disable", deploymentEnv: "production" }), false);
  assert.equal(resolveAdminSsl({ ssl: "false", deploymentEnv: "test" }), false);
});

test("PostgreSQL role provisioning and verification fail closed on unsafe or incomplete configuration before connecting", async () => {
  await assert.rejects(
    () => provisionPostgresRoles({ adminUrl: "postgresql://admin:secret@db.example.test/db", migratorPassword: "a" }),
    (error) => error.code === "PASSWORD_REQUIRED"
  );
  await assert.rejects(
    () => provisionPostgresRoles({ adminUrl: "postgresql://admin:secret@db.example.test/db", migratorPassword: "a", runtimePassword: "b", migratorRole: "same_role", runtimeRole: "same_role" }),
    (error) => error.code === "ROLE_CONFLICT"
  );
  await assert.rejects(
    () => provisionPostgresRoles({ adminUrl: "postgresql://admin:secret@db.example.test/db", migratorPassword: "a", runtimePassword: "b", migratorRole: "bad role; DROP ROLE x" }),
    (error) => error.code === "INVALID_IDENTIFIER"
  );
  await assert.rejects(
    () => verifyPostgresRoles({ adminUrl: "postgresql://admin:secret@db.example.test/db?ssl=true", ssl: "disable" }),
    (error) => error.code === "ADMIN_URL_SSL_PARAMETER"
  );
});

test("PostgreSQL database handle wrapper exposes closeAsync for graceful shutdown", async () => {
  const { createDatabaseHandle } = require("../databaseHandle");
  let closeCalls = 0;
  const sqliteHandle = {
    ready: Promise.resolve(),
    run() {}, get() {}, all() {},
    async closeAsync() { closeCalls += 1; },
  };
  const handle = createDatabaseHandle({
    env: { DATABASE_CLIENT: "sqlite" },
    sqliteDb: sqliteHandle,
  });
  assert.equal(typeof handle.closeAsync, "function");
  await handle.closeAsync();
  assert.equal(closeCalls, 1);
});

test("backup retention filename matcher accepts only PostgreSQL SQL dumps", () => {
  assert.equal(isBackupFile("farmer-store-postgres-2026-12-21T00-00-00-000Z.sql"), true);
  assert.equal(isBackupFile("farmer-store-postgres-old.sql"), true);
  assert.equal(isBackupFile("farmer-store-postgres-old.sql.bak"), false);
  assert.equal(isBackupFile("farmer-store-postgres-old.txt"), false);
  assert.equal(isBackupFile("farmer-store-postgres-old.tmp.sql"), false);
  assert.equal(isBackupFile("other.sql"), false);
});

test("/ready checks both the selected database and configured storage provider", async (t) => {
  const db = database.createDatabase(process.env.DB_FILE);
  await db.ready;
  t.after(async () => { await db.closeAsync().catch(() => {}); });
  const app = createApp({ database: db, secret: process.env.JWT_SECRET, allowedOrigins: ["http://localhost:5173"] });
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;

  const ready = await fetch(`${base}/ready`);
  assert.equal(ready.status, 200);
  const readyBody = await ready.json();
  assert.equal(readyBody.ok, true);
  assert.equal(readyBody.status, "ready");
  assert.equal(readyBody.client, "sqlite");
  assert.equal(readyBody.storage, "local");

  const health = await fetch(`${base}/health`);
  assert.equal(health.status, 200);
  const healthBody = await health.json();
  assert.equal(healthBody.ok, true);
  assert.equal(healthBody.client, "sqlite");

  imageStorage.setStorageProvider({
    kind: "fake",
    async healthCheck() {
      return { ok: false, provider: "fake", error: "sensitive-driver-detail", code: "STORAGE_UNAVAILABLE" };
    },
  });
  t.after(() => imageStorage.setStorageProvider(null));
  const failed = await fetch(`${base}/ready`);
  assert.equal(failed.status, 503);
  const failedText = await failed.text();
  assert.equal(failedText.includes("sensitive-driver-detail"), false);
  assert.deepEqual(JSON.parse(failedText), { ok: false, status: "not_ready", error: "Service unavailable" });
});

test.after(async () => {
  imageStorage.setStorageProvider(null);
  await database.closeAsync().catch(() => {});
  fs.rmSync(root, { recursive: true, force: true });
});
