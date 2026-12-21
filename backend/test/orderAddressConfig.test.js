"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const backendRoot = path.join(__dirname, "..");
const keyV1 = "ab".repeat(32);
const keyV2 = "cd".repeat(32);

function loadConfig(overrides = {}) {
  const env = {
    ...process.env,
    ENV_FILE: path.join(backendRoot, "absent.env"),
    NODE_ENV: "test",
    DEPLOYMENT_ENV: "test",
    M3_TEST_SECURITY_BYPASS: "false",
    JWT_SECRET: "m23-config-test-only-secret-never-use-in-production",
    AUTH_RATE_LIMIT_HMAC_SECRET: "m23-config-test-only-auth-secret-never-use-in-production",
    ORDER_ADDRESS_ENCRYPTION_ACTIVE_KEY_VERSION: "1",
    ORDER_ADDRESS_ENCRYPTION_KEY_V1: keyV1,
    ORDER_ADDRESS_ENCRYPTION_KEY_V2: "",
    ...overrides,
  };
  const result = spawnSync(process.execPath, ["-e", "require('./config')"], {
    cwd: backendRoot, env, encoding: "utf8", timeout: 10000,
  });
  return result;
}

test("configuration accepts active V1 and V2 and rejects unsupported active key versions", () => {
  assert.equal(loadConfig().status, 0);
  assert.equal(loadConfig({ ORDER_ADDRESS_ENCRYPTION_ACTIVE_KEY_VERSION: "2", ORDER_ADDRESS_ENCRYPTION_KEY_V2: keyV2 }).status, 0);
  const unsupported = loadConfig({ ORDER_ADDRESS_ENCRYPTION_ACTIVE_KEY_VERSION: "3" });
  assert.notEqual(unsupported.status, 0);
  assert.match(unsupported.stderr, /must be 1 or 2/);
});

test("production configuration requires V1 history key and the selected active key", () => {
  const base = {
    NODE_ENV: "production", DEPLOYMENT_ENV: "production", JWT_SECRET: "m23-config-test-only-secret-never-use-in-production",
    AUTH_RATE_LIMIT_HMAC_SECRET: "m23-config-test-only-auth-secret-never-use-in-production",
    MFA_ENCRYPTION_KEY: keyV1, OAUTH_FLOW_ENCRYPTION_KEY: keyV2,
    DB_FILE: path.join(backendRoot, "default.sqlite"),
    UPLOAD_DIR: path.join(backendRoot, "uploads"),
    TRUST_PROXY: "1",
    FRONTEND_BASE_URL: "https://store.example.test",
    CORS_ALLOWED_ORIGINS: "https://store.example.test",
    ORDER_ADDRESS_ENCRYPTION_ACTIVE_KEY_VERSION: "2",
    ORDER_ADDRESS_ENCRYPTION_KEY_V1: keyV1, ORDER_ADDRESS_ENCRYPTION_KEY_V2: keyV2,
  };
  assert.equal(loadConfig(base).status, 0);
  const missingV2 = loadConfig({ ...base, ORDER_ADDRESS_ENCRYPTION_KEY_V2: "" });
  assert.notEqual(missingV2.status, 0);
  assert.match(missingV2.stderr, /KEY_V2 is required/);
  const missingV1 = loadConfig({ ...base, ORDER_ADDRESS_ENCRYPTION_KEY_V1: "" });
  assert.notEqual(missingV1.status, 0);
  assert.match(missingV1.stderr, /KEY_V1 is required/);
});

test("Compose and safe environment examples expose exactly the supported key versions", () => {
  const compose = fs.readFileSync(path.join(backendRoot, "..", "docker-compose.production.yml"), "utf8");
  const example = fs.readFileSync(path.join(backendRoot, "..", "production.env.example"), "utf8");
  const localExample = fs.readFileSync(path.join(backendRoot, ".env.example"), "utf8");
  for (const name of ["ORDER_ADDRESS_ENCRYPTION_KEY_V1", "ORDER_ADDRESS_ENCRYPTION_KEY_V2"]) {
    assert.ok(compose.split(/\r?\n/).some((line) => line.trimStart().startsWith(`${name}:`)), `${name} must be forwarded by Compose`);
    assert.match(example, new RegExp(`^${name}=`, "m"));
    assert.match(localExample, new RegExp(`^${name}=`, "m"));
  }
  assert.match(example, /^ORDER_ADDRESS_ENCRYPTION_KEY_V1=replace_with_64_hex_characters_from_32_random_bytes$/m);
  assert.match(example, /^ORDER_ADDRESS_ENCRYPTION_KEY_V2=$/m);
});
