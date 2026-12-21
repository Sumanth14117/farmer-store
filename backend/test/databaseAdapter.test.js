"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createDatabaseAdapter } = require("../databaseAdapter");
const { closePostgresPool } = require("../postgres");

const TEST_SECRET = "fixture-adapter-password-not-a-real-secret";
const DATABASE_URL = `postgresql://app_user:${TEST_SECRET}@db.example.invalid:5432/farmer_store?sslmode=require`;

function makeFakePoolClass(queryImpl) {
  class FakePool {
    static instances = [];
    constructor(config) {
      this.config = config;
      this.listeners = new Map();
      this.endCalls = 0;
      FakePool.instances.push(this);
    }
    on(event, handler) {
      this.listeners.set(event, handler);
      return this;
    }
    async query(sql) {
      if (queryImpl) return queryImpl(sql, this);
      return { rows: [{ ok: 1 }] };
    }
    async end() {
      this.endCalls += 1;
    }
  }
  return FakePool;
}

test.beforeEach(async () => {
  await closePostgresPool().catch(() => {});
});

test.afterEach(async () => {
  await closePostgresPool().catch(() => {});
});

test("adapter boundary defaults to SQLite and lazily exposes the driver-native connection", () => {
  let opens = 0;
  let receivedConfig = null;
  const fakeConnection = { marker: "sqlite-fixture-connection" };
  const adapter = createDatabaseAdapter({
    env: { DB_FILE: "fixture.sqlite" },
    sqliteConnectionProvider(config) {
      opens += 1;
      receivedConfig = config;
      return fakeConnection;
    },
  });

  assert.equal(adapter.client, "sqlite");
  assert.deepEqual(adapter.description, { client: "sqlite", file: "fixture.sqlite" });
  assert.equal(adapter.postgres, undefined);
  assert.equal(adapter.query, undefined);
  assert.equal(opens, 0);

  assert.equal(adapter.getSqliteConnection(), fakeConnection);
  assert.equal(adapter.getSqliteConnection(), fakeConnection);
  assert.equal(opens, 1);
  assert.deepEqual(receivedConfig, { file: "fixture.sqlite" });
});

test("adapter boundary selects PostgreSQL from configuration without exposing credentials", async () => {
  const FakePool = makeFakePoolClass();
  const logger = { errors: [], error(message) { this.errors.push(message); } };
  const env = { DATABASE_CLIENT: "postgres", DATABASE_URL, DATABASE_POOL_MAX: "3" };
  const adapter = createDatabaseAdapter({
    env,
    postgresOptions: { Pool: FakePool, logger },
  });

  assert.equal(adapter.client, "postgres");
  assert.equal(adapter.getSqliteConnection, undefined);
  assert.equal(adapter.query, undefined);
  assert.deepEqual(adapter.description, {
    client: "postgres",
    poolMax: 3,
    connectionTimeoutMs: 10000,
    idleTimeoutMs: 30000,
    ssl: "verify-full",
  });
  const serialized = JSON.stringify(adapter.description);
  assert.equal(serialized.includes(TEST_SECRET), false);
  assert.equal(serialized.includes("postgresql://"), false);
  assert.equal(serialized.includes("db.example.invalid"), false);

  const firstPool = adapter.postgres.getPool();
  assert.equal(firstPool, adapter.postgres.getPool());
  assert.equal(FakePool.instances.length, 1);
  assert.deepEqual(await adapter.postgres.testConnection(), { ok: true });
  assert.deepEqual(await adapter.postgres.checkHealth(), { ok: true });

  await adapter.postgres.close();
  assert.equal(firstPool.endCalls, 1);
  assert.deepEqual(logger.errors, []);
});

test("separate adapters share the same configured PostgreSQL pool", () => {
  const FakePool = makeFakePoolClass();
  const env = { DATABASE_CLIENT: "postgres", DATABASE_URL };
  const options = { postgresOptions: { Pool: FakePool } };
  const first = createDatabaseAdapter({ env, ...options });
  const second = createDatabaseAdapter({ env, ...options });

  assert.equal(first.postgres.getPool(), second.postgres.getPool());
  assert.equal(FakePool.instances.length, 1);
});

test("adapter health checks hide driver failures and adapter configuration errors are safe", async () => {
  const FakePool = makeFakePoolClass(async () => {
    const error = new Error(`query failed for ${DATABASE_URL} password=${TEST_SECRET}`);
    error.code = "08006";
    throw error;
  });
  const adapter = createDatabaseAdapter({
    env: { DATABASE_CLIENT: "postgres", DATABASE_URL },
    postgresOptions: { Pool: FakePool },
  });

  assert.deepEqual(await adapter.postgres.checkHealth(), {
    ok: false,
    error: "PostgreSQL unavailable",
  });
  assert.equal(JSON.stringify(adapter.description).includes(TEST_SECRET), false);

  assert.throws(
    () => createDatabaseAdapter({ env: { DATABASE_CLIENT: "postgres" } }),
    (error) => {
      assert.equal(error.code, "DATABASE_URL_REQUIRED");
      assert.equal(String(error.message).includes(TEST_SECRET), false);
      return true;
    }
  );
});
