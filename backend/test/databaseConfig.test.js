"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const os = require("node:os");
const { spawnSync } = require("node:child_process");
const {
  readDatabaseConfig,
  describeDatabaseConfig,
  POSTGRES_DEFAULTS,
  POSTGRES_LIMITS,
} = require("../databaseConfig");

const backendRoot = path.join(__dirname, "..");
const TEST_SECRET = "fixture-database-password-not-a-real-secret";
const VALID_URL = `postgresql://app_user:${TEST_SECRET}@db.example.invalid:5432/farmer_store?sslmode=require&options=-c%20search_path%3Dpublic`;
const VALID_URL_WITHOUT_SSL_QUERY = `postgresql://app_user:${TEST_SECRET}@db.example.invalid:5432/farmer_store?options=-c%20search_path%3Dpublic`;

function postgresEnv(overrides = {}) {
  return {
    DATABASE_CLIENT: "postgres",
    DATABASE_URL: VALID_URL,
    ...overrides,
  };
}

function assertNoFixtureSecret(error) {
  assert.ok(error instanceof Error);
  assert.equal(String(error.message).includes(TEST_SECRET), false);
  assert.equal(String(error.stack || "").includes(TEST_SECRET), false);
  assert.equal(String(error.message).includes("db.example.invalid"), false);
  assert.equal(String(error.message).includes("app_user:"), false);
}

test("database client defaults to SQLite when omitted or blank", () => {
  const defaultConfig = readDatabaseConfig({});
  assert.equal(defaultConfig.client, "sqlite");
  assert.equal(defaultConfig.postgres, null);
  assert.equal(path.isAbsolute(defaultConfig.sqlite.file), true);
  assert.equal(path.basename(defaultConfig.sqlite.file), "db.sqlite");

  const blankConfig = readDatabaseConfig({ DATABASE_CLIENT: "  ", DB_FILE: "" });
  assert.equal(blankConfig.client, "sqlite");
  assert.equal(blankConfig.sqlite.file, path.join(backendRoot, "db.sqlite"));
});

test("SQLite selection is explicit and preserves DB_FILE", () => {
  const config = readDatabaseConfig({
    DATABASE_CLIENT: "sqlite",
    DB_FILE: "relative/demo.sqlite",
    DATABASE_URL: "not-used-when-sqlite-is-selected",
    DATABASE_POOL_MAX: "not-validated-when-sqlite-is-selected",
  });
  assert.equal(config.client, "sqlite");
  assert.equal(config.sqlite.file, "relative/demo.sqlite");
  assert.equal(config.postgres, null);
  assert.deepEqual(describeDatabaseConfig(config), {
    client: "sqlite",
    file: "relative/demo.sqlite",
  });
});

test("PostgreSQL selection validates the URL and applies conservative defaults", () => {
  const config = readDatabaseConfig(postgresEnv());
  assert.equal(config.client, "postgres");
  assert.equal(config.sqlite, null);
  assert.equal(config.postgres.poolMax, POSTGRES_DEFAULTS.poolMax);
  assert.equal(config.postgres.connectionTimeoutMs, POSTGRES_DEFAULTS.connectionTimeoutMs);
  assert.equal(config.postgres.idleTimeoutMs, POSTGRES_DEFAULTS.idleTimeoutMs);
  assert.deepEqual(config.postgres.ssl, { rejectUnauthorized: true });
  assert.equal(config.postgres.connectionString.includes("sslmode"), false);
  assert.match(config.postgres.connectionString, /^postgresql:\/\//);
  assert.match(config.postgres.connectionString, /search_path%3Dpublic|search_path=public/);
});

test("PostgreSQL selection accepts explicit pool values and postgres:// URLs", () => {
  const config = readDatabaseConfig({
    DATABASE_CLIENT: "postgres",
    DATABASE_URL: `postgres://app_user:${TEST_SECRET}@localhost:5432/app?sslmode=verify-full`,
    DATABASE_POOL_MAX: String(POSTGRES_LIMITS.poolMax.min),
    DATABASE_CONNECTION_TIMEOUT_MS: "4500",
    DATABASE_IDLE_TIMEOUT_MS: "12000",
    DATABASE_SSL: "verify-full",
  });
  assert.equal(config.postgres.poolMax, 1);
  assert.equal(config.postgres.connectionTimeoutMs, 4500);
  assert.equal(config.postgres.idleTimeoutMs, 12000);
  assert.deepEqual(config.postgres.ssl, { rejectUnauthorized: true });
});

test("SSL can be disabled only through an explicit, consistent configuration", () => {
  const disabled = readDatabaseConfig(postgresEnv({
    DATABASE_URL: VALID_URL_WITHOUT_SSL_QUERY,
    DATABASE_SSL: "disable",
  }));
  assert.equal(disabled.postgres.ssl, false);

  const disabledFromUrl = readDatabaseConfig(postgresEnv({
    DATABASE_URL: `${VALID_URL_WITHOUT_SSL_QUERY}&sslmode=disable&ssl=0`,
    DATABASE_SSL: "false",
  }));
  assert.equal(disabledFromUrl.postgres.ssl, false);
  assert.equal(disabledFromUrl.postgres.connectionString.includes("sslmode"), false);
  assert.equal(disabledFromUrl.postgres.connectionString.includes("ssl="), false);

  const enabledFromUrl = readDatabaseConfig(postgresEnv({ DATABASE_SSL: "true" }));
  assert.deepEqual(enabledFromUrl.postgres.ssl, { rejectUnauthorized: true });
});

test("PostgreSQL selection rejects invalid database clients", () => {
  for (const value of ["mysql", "postgresql", "oracle", "sqlite3"]) {
    assert.throws(
      () => readDatabaseConfig({ DATABASE_CLIENT: value }),
      (error) => error.code === "DATABASE_CLIENT_INVALID"
        && error.message === "DATABASE_CLIENT must be sqlite or postgres."
    );
  }
});

test("PostgreSQL selection requires DATABASE_URL", () => {
  for (const value of [undefined, "", "   "]) {
    assert.throws(
      () => readDatabaseConfig({ DATABASE_CLIENT: "postgres", DATABASE_URL: value }),
      (error) => error.code === "DATABASE_URL_REQUIRED"
        && error.message === "DATABASE_URL is required when DATABASE_CLIENT=postgres."
    );
  }
});

test("malformed or non-PostgreSQL URLs fail without exposing credentials", () => {
  const cases = [
    "not a url",
    `https://app_user:${TEST_SECRET}@db.example.invalid:5432/farmer_store`,
    `postgresql://app_user:${TEST_SECRET}@[::1/farmer_store`,
    `postgresql://app_user:${TEST_SECRET}@/farmer_store`,
  ];
  for (const value of cases) {
    assert.throws(
      () => readDatabaseConfig({ DATABASE_CLIENT: "postgres", DATABASE_URL: value }),
      (error) => {
        assert.equal(error.code, "DATABASE_URL_INVALID");
        assertNoFixtureSecret(error);
        return true;
      }
    );
  }
});

test("invalid pool settings fail with bounded integer errors and no URL leak", () => {
  const cases = [
    ["DATABASE_POOL_MAX", ["0", "-1", "1.5", "abc", "51"]],
    ["DATABASE_CONNECTION_TIMEOUT_MS", ["99", "120001", "1.5", "abc"]],
    ["DATABASE_IDLE_TIMEOUT_MS", ["999", "600001", "1.5", "abc"]],
  ];
  for (const [name, values] of cases) {
    for (const value of values) {
      assert.throws(
        () => readDatabaseConfig(postgresEnv({ [name]: value })),
        (error) => {
          assert.equal(error.code, `${name}_INVALID`);
          assert.match(error.message, new RegExp(`^${name} must be an integer between`));
          assertNoFixtureSecret(error);
          return true;
        }
      );
    }
  }
});

test("SSL configuration rejects insecure or ambiguous values", () => {
  for (const value of ["no-verify", "require", "prefer", "allow", "verify-ca", "maybe"]) {
    assert.throws(
      () => readDatabaseConfig(postgresEnv({ DATABASE_SSL: value })),
      (error) => error.code === "DATABASE_SSL_INVALID"
        && error.message === "DATABASE_SSL must be verify-full, true, disable, or false."
        && !error.message.includes(TEST_SECRET)
    );
  }
});

test("DATABASE_URL SSL parameters cannot weaken or conflict with DATABASE_SSL", () => {
  const invalidSslModes = ["no-verify", "prefer", "allow", "verify-ca", "unknown"];
  for (const mode of invalidSslModes) {
    assert.throws(
      () => readDatabaseConfig(postgresEnv({
        DATABASE_URL: `${VALID_URL_WITHOUT_SSL_QUERY}&sslmode=${mode}`,
      })),
      (error) => error.code === "DATABASE_SSL_CONFIG_INVALID" && !error.message.includes(TEST_SECRET)
    );
  }

  const conflicts = [
    postgresEnv({ DATABASE_URL: `${VALID_URL_WITHOUT_SSL_QUERY}&sslmode=disable` }),
    postgresEnv({ DATABASE_SSL: "disable" }),
    postgresEnv({ DATABASE_URL: `${VALID_URL_WITHOUT_SSL_QUERY}&sslmode=disable&ssl=true`, DATABASE_SSL: "disable" }),
    postgresEnv({ DATABASE_URL: `${VALID_URL_WITHOUT_SSL_QUERY}&ssl=no-verify` }),
    postgresEnv({ DATABASE_URL: `${VALID_URL_WITHOUT_SSL_QUERY}&sslcert=%2Ftmp%2Fclient.crt`, DATABASE_SSL: "disable" }),
    postgresEnv({ DATABASE_URL: `${VALID_URL_WITHOUT_SSL_QUERY}&uselibpqcompat=true`, DATABASE_SSL: "disable" }),
  ];
  for (const env of conflicts) {
    assert.throws(
      () => readDatabaseConfig(env),
      (error) => {
        assert.ok(["DATABASE_SSL_CONFIG_CONFLICT", "DATABASE_SSL_CONFIG_INVALID"].includes(error.code));
        assertNoFixtureSecret(error);
        return true;
      }
    );
  }
});

test("safe descriptions never include connection strings or credentials", () => {
  const config = readDatabaseConfig(postgresEnv({
    DATABASE_POOL_MAX: "5",
    DATABASE_CONNECTION_TIMEOUT_MS: "2500",
    DATABASE_IDLE_TIMEOUT_MS: "15000",
  }));
  const description = describeDatabaseConfig(config);
  assert.deepEqual(description, {
    client: "postgres",
    poolMax: 5,
    connectionTimeoutMs: 2500,
    idleTimeoutMs: 15000,
    ssl: "verify-full",
  });
  const serialized = JSON.stringify(description);
  assert.equal(serialized.includes(TEST_SECRET), false);
  assert.equal(serialized.includes("postgresql://"), false);
  assert.equal(serialized.includes("db.example.invalid"), false);

  const disabled = describeDatabaseConfig(readDatabaseConfig(postgresEnv({
    DATABASE_URL: VALID_URL_WITHOUT_SSL_QUERY,
    DATABASE_SSL: "disable",
  })));
  assert.equal(disabled.ssl, "disabled");
});

test("config.js validates and exposes the centralized database configuration", () => {
  const baseEnv = {
    ...process.env,
    ENV_FILE: path.join(os.tmpdir(), "farmer-store-no-such-database-config.env"),
    NODE_ENV: "test",
    DEPLOYMENT_ENV: "test",
    M3_TEST_SECURITY_BYPASS: "false",
    JWT_SECRET: "database-config-test-only-jwt-secret-never-use-in-production",
    ORDER_ADDRESS_ENCRYPTION_ACTIVE_KEY_VERSION: "1",
    ORDER_ADDRESS_ENCRYPTION_KEY_V1: "",
    ORDER_ADDRESS_ENCRYPTION_KEY_V2: "",
    DATABASE_CLIENT: "sqlite",
    DATABASE_URL: "",
    DATABASE_SSL: "",
    DATABASE_POOL_MAX: "",
    DATABASE_CONNECTION_TIMEOUT_MS: "",
    DATABASE_IDLE_TIMEOUT_MS: "",
  };
  const script = "const config = require('./config'); process.stdout.write('RESULT:' + JSON.stringify({client: config.database.client, ssl: config.database.postgres ? config.database.postgres.ssl : null}) + '\\n');";
  const ok = spawnSync(process.execPath, ["-e", script], {
    cwd: backendRoot,
    env: baseEnv,
    encoding: "utf8",
    timeout: 10000,
  });
  assert.equal(ok.status, 0, ok.stderr);
  const resultLine = ok.stdout.split(/\r?\n/).find((line) => line.startsWith("RESULT:"));
  assert.ok(resultLine, ok.stdout);
  assert.deepEqual(JSON.parse(resultLine.slice("RESULT:".length)), { client: "sqlite", ssl: null });

  const missing = spawnSync(process.execPath, ["-e", "require('./config')"], {
    cwd: backendRoot,
    env: { ...baseEnv, DATABASE_CLIENT: "postgres", DATABASE_URL: "" },
    encoding: "utf8",
    timeout: 10000,
  });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /DATABASE_URL is required when DATABASE_CLIENT=postgres/);
  assert.equal(missing.stderr.includes(TEST_SECRET), false);
});
