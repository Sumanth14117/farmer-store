"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const backendRoot = path.join(__dirname, "..");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "d1-production-config-"));

function spawnConfig(envOverrides = {}) {
  const env = {
    ...process.env,
    ENV_FILE: path.join(root, "absent.env"),
    NODE_ENV: "production",
    DEPLOYMENT_ENV: "production",
    M3_TEST_SECURITY_BYPASS: "false",
    JWT_SECRET: "d1-production-config-test-secret-not-real-1234567890",
    MFA_ENCRYPTION_KEY: "ab".repeat(32),
    OAUTH_FLOW_ENCRYPTION_KEY: "cd".repeat(32),
    AUTH_RATE_LIMIT_HMAC_SECRET: "ef".repeat(32),
    EMAIL_OUTBOX_ENCRYPTION_KEY: "12".repeat(32),
    ORDER_ADDRESS_ENCRYPTION_KEY_V1: "55".repeat(32),
    ORDER_ADDRESS_ENCRYPTION_ACTIVE_KEY_VERSION: "1",
    DB_FILE: path.join(root, "default.sqlite"),
    UPLOAD_DIR: path.join(root, "uploads"),
    TRUST_PROXY: "1",
    FRONTEND_BASE_URL: "https://store.example.test",
    CORS_ALLOWED_ORIGINS: "https://store.example.test",
    ...envOverrides,
  };
  const result = spawnSync(process.execPath, ["-e", "require('./config')"], {
    cwd: backendRoot,
    env,
    encoding: "utf8",
    timeout: 15000,
  });
  return result;
}

test("d1: production config succeeds with complete valid configuration", () => {
  const r = spawnConfig();
  assert.equal(r.status, 0, r.stderr);
});

test("d1: production config fails when DB_FILE is missing", () => {
  const r = spawnConfig({ DB_FILE: "" });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /DB_FILE must be an absolute path/);
});

test("d1: production config fails when DB_FILE is relative", () => {
  const r = spawnConfig({ DB_FILE: "relative.sqlite" });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /DB_FILE must be an absolute path/);
});

test("d1: production config fails when UPLOAD_DIR is missing", () => {
  const r = spawnConfig({ UPLOAD_DIR: "" });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /UPLOAD_DIR must be an absolute path/);
});

test("d1: production config fails when TRUST_PROXY is missing", () => {
  const r = spawnConfig({ TRUST_PROXY: "" });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /TRUST_PROXY must be explicitly set/);
});

test("d1: production config fails when FRONTEND_BASE_URL is localhost", () => {
  const r = spawnConfig({ FRONTEND_BASE_URL: "http://localhost:5173" });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /FRONTEND_BASE_URL must be a production HTTPS origin/);
});

test("d1: production config fails when CORS origins are empty", () => {
  const r = spawnConfig({ CORS_ALLOWED_ORIGINS: "" });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /CORS_ALLOWED_ORIGINS must list/);
});

test("d1: production config fails when CORS contains localhost", () => {
  const r = spawnConfig({ CORS_ALLOWED_ORIGINS: "http://localhost:5173" });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /CORS_ALLOWED_ORIGINS must not contain/);
});

test("d1: production config fails when CORS contains wildcard", () => {
  const r = spawnConfig({ CORS_ALLOWED_ORIGINS: "*" });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /CORS_ALLOWED_ORIGINS must not contain|must list/);
});

test("d1: test-security bypass cannot be enabled in production", () => {
  const r = spawnConfig({ M3_TEST_SECURITY_BYPASS: "true" });
  assert.notEqual(r.status, 0);
});

test.after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});