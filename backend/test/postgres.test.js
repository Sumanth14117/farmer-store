"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { readDatabaseConfig } = require("../databaseConfig");
const {
  buildPostgresPoolConfig,
  createPostgresPool,
  getPostgresPool,
  testPostgresConnection,
  checkPostgresHealth,
  closePostgresPool,
} = require("../postgres");

const TEST_SECRET = "fixture-postgres-password-not-a-real-secret";
const DATABASE_URL = `postgresql://app_user:${TEST_SECRET}@db.example.invalid:5432/farmer_store?sslmode=require`;

function makeEnv(overrides = {}) {
  return {
    DATABASE_CLIENT: "postgres",
    DATABASE_URL,
    ...overrides,
  };
}

function makeConfig(overrides = {}) {
  return readDatabaseConfig(makeEnv(overrides));
}

function createFakePoolClass(options = {}) {
  class FakePool {
    static instances = [];
    constructor(config) {
      this.config = config;
      this.listeners = new Map();
      this.queries = [];
      this.endCalls = 0;
      if (options.throwOnConstruct) {
        const error = new Error(`construction failed for ${DATABASE_URL} password=${TEST_SECRET}`);
        error.code = "ENOTFOUND";
        throw error;
      }
      FakePool.instances.push(this);
    }
    on(event, handler) {
      this.listeners.set(event, handler);
      return this;
    }
    async query(sql, params) {
      this.queries.push({ sql, params });
      if (options.query) return options.query(sql, params);
      return { rows: [{ ok: 1 }] };
    }
    async end() {
      this.endCalls += 1;
      if (options.end) return options.end(this);
      return undefined;
    }
    emit(event, error) {
      const handler = this.listeners.get(event);
      if (handler) handler(error);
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

test("buildPostgresPoolConfig carries validated limits and rejects unvalidated input", () => {
  const config = makeConfig({
    DATABASE_POOL_MAX: "6",
    DATABASE_CONNECTION_TIMEOUT_MS: "7500",
    DATABASE_IDLE_TIMEOUT_MS: "20000",
  });
  assert.deepEqual(buildPostgresPoolConfig(config.postgres), {
    connectionString: config.postgres.connectionString,
    max: 6,
    connectionTimeoutMillis: 7500,
    idleTimeoutMillis: 20000,
    ssl: { rejectUnauthorized: true },
    application_name: "farmer-store",
  });
  assert.equal(buildPostgresPoolConfig(config.postgres).connectionString.includes("sslmode"), false);

  const disabled = makeConfig({
    DATABASE_URL: DATABASE_URL.replace("?sslmode=require", ""),
    DATABASE_SSL: "disable",
  });
  assert.equal(buildPostgresPoolConfig(disabled.postgres).ssl, false);

  assert.throws(
    () => buildPostgresPoolConfig(null),
    (error) => error.code === "POSTGRES_CONFIG_INVALID"
  );
  assert.throws(
    () => buildPostgresPoolConfig({}),
    (error) => error.code === "POSTGRES_CONFIG_INVALID"
  );
  const separator = config.postgres.connectionString.includes("?") ? "&" : "?";
  assert.throws(
    () => buildPostgresPoolConfig({
      ...config.postgres,
      connectionString: `${config.postgres.connectionString}${separator}sslmode=disable`,
    }),
    (error) => error.code === "POSTGRES_CONFIG_INVALID"
  );
  assert.throws(
    () => buildPostgresPoolConfig({ ...config.postgres, connectionString: "not a url" }),
    (error) => error.code === "POSTGRES_CONFIG_INVALID"
  );
});

test("createPostgresPool constructs one pool with strict SSL and background error handling", () => {
  const FakePool = createFakePoolClass();
  const logger = { errors: [], error(message) { this.errors.push(message); } };
  const config = makeConfig({ DATABASE_POOL_MAX: "4" });
  const pool = createPostgresPool(config, { Pool: FakePool, logger });

  assert.equal(FakePool.instances.length, 1);
  assert.equal(FakePool.instances[0], pool);
  assert.equal(pool.config.max, 4);
  assert.equal(pool.config.connectionTimeoutMillis, 10000);
  assert.equal(pool.config.idleTimeoutMillis, 30000);
  assert.deepEqual(pool.config.ssl, { rejectUnauthorized: true });
  assert.equal(pool.config.application_name, "farmer-store");
  assert.equal(typeof pool.listeners.get("error"), "function");

  const backgroundError = new Error(`idle client failed for ${DATABASE_URL} password=${TEST_SECRET}`);
  backgroundError.code = "ECONNRESET";
  assert.doesNotThrow(() => pool.emit("error", backgroundError));
  assert.deepEqual(logger.errors, ["PostgreSQL pool background error (ECONNRESET)"]);
  assert.equal(logger.errors[0].includes(TEST_SECRET), false);
  assert.equal(logger.errors[0].includes("postgresql://"), false);
});

test("createPostgresPool refuses non-PostgreSQL configuration and sanitizes construction failures", () => {
  const FakePool = createFakePoolClass();
  assert.throws(
    () => createPostgresPool(readDatabaseConfig({}), { Pool: FakePool }),
    (error) => error.code === "DATABASE_CLIENT_NOT_POSTGRES"
  );
  assert.equal(FakePool.instances.length, 0);

  const ThrowingPool = createFakePoolClass({ throwOnConstruct: true });
  assert.throws(
    () => getPostgresPool(makeEnv(), { Pool: ThrowingPool }),
    (error) => {
      assert.equal(error.code, "POSTGRES_POOL_CREATION_FAILED");
      assert.equal(error.driverCode, "ENOTFOUND");
      assert.equal(String(error.message).includes(TEST_SECRET), false);
      assert.equal(String(error.stack).includes(TEST_SECRET), false);
      assert.equal(String(error.message).includes("postgresql://"), false);
      return true;
    }
  );
});

test("PostgreSQL is not selected by default and no pool is constructed", () => {
  const FakePool = createFakePoolClass();
  for (const env of [{}, { DATABASE_CLIENT: "sqlite" }]) {
    assert.throws(
      () => getPostgresPool(env, { Pool: FakePool }),
      (error) => error.code === "DATABASE_CLIENT_NOT_POSTGRES"
    );
  }
  assert.equal(FakePool.instances.length, 0);
});

test("getPostgresPool reuses one shared pool and rejects accidental reconfiguration", () => {
  const FakePool = createFakePoolClass();
  const env = makeEnv();
  const first = getPostgresPool(env, { Pool: FakePool });
  const second = getPostgresPool(readDatabaseConfig(env), { Pool: FakePool });

  assert.equal(first, second);
  assert.equal(FakePool.instances.length, 1);
  assert.throws(
    () => getPostgresPool(makeEnv({ DATABASE_POOL_MAX: "2" }), { Pool: FakePool }),
    (error) => error.code === "POSTGRES_POOL_CONFIG_CHANGED"
  );
  assert.equal(FakePool.instances.length, 1);
});

test("connection test executes a parameter-free SELECT 1 and validates the response", async () => {
  const FakePool = createFakePoolClass();
  const pool = createPostgresPool(makeConfig(), { Pool: FakePool });

  assert.deepEqual(await testPostgresConnection(pool), { ok: true });
  assert.equal(pool.queries.length, 1);
  assert.equal(pool.queries[0].sql, "SELECT 1 AS ok");
  assert.equal(pool.queries[0].params, undefined);

  const invalidPool = createPostgresPool(makeConfig(), {
    Pool: createFakePoolClass({ query: async () => ({ rows: [{ ok: 2 }] }) }),
  });
  await assert.rejects(
    testPostgresConnection(invalidPool),
    (error) => error.code === "POSTGRES_HEALTH_RESPONSE_INVALID"
  );
});

test("connection failures are sanitized and health checks fail closed", async () => {
  const queryError = new Error(`connect failed for ${DATABASE_URL} password=${TEST_SECRET}`);
  queryError.code = "ECONNREFUSED";
  const FakePool = createFakePoolClass({ query: async () => { throw queryError; } });
  const pool = createPostgresPool(makeConfig(), { Pool: FakePool });

  await assert.rejects(
    testPostgresConnection(pool),
    (error) => {
      assert.equal(error.code, "POSTGRES_CONNECTION_FAILED");
      assert.equal(error.driverCode, "ECONNREFUSED");
      assert.match(error.message, /PostgreSQL connection test failed \(ECONNREFUSED\)/);
      assert.equal(String(error.message).includes(TEST_SECRET), false);
      assert.equal(String(error.message).includes("postgresql://"), false);
      assert.equal(String(error.stack).includes(TEST_SECRET), false);
      return true;
    }
  );

  assert.deepEqual(await checkPostgresHealth(pool), {
    ok: false,
    error: "PostgreSQL unavailable",
  });

  const healthyPool = createPostgresPool(makeConfig(), { Pool: createFakePoolClass() });
  assert.deepEqual(await checkPostgresHealth(healthyPool), { ok: true });
});

test("closePostgresPool shuts down once, blocks re-creation while closing, and resets", async () => {
  const FakePool = createFakePoolClass();
  const env = makeEnv();
  const pool = getPostgresPool(env, { Pool: FakePool });

  assert.equal(await closePostgresPool(), undefined);
  assert.equal(pool.endCalls, 1);
  assert.equal(await closePostgresPool(), undefined);
  assert.equal(pool.endCalls, 1);

  const next = getPostgresPool(env, { Pool: FakePool });
  assert.notEqual(next, pool);
  assert.equal(FakePool.instances.length, 2);

  let releaseEnd;
  next.end = () => new Promise((resolve) => { releaseEnd = resolve; });
  const closing = closePostgresPool();
  assert.throws(
    () => getPostgresPool(env, { Pool: FakePool }),
    (error) => error.code === "POSTGRES_POOL_CLOSING"
  );
  releaseEnd();
  await closing;
  assert.equal(FakePool.instances.length, 2);
});

test("pool shutdown failures are sanitized and do not leave the singleton open", async () => {
  const FakePool = createFakePoolClass({
    end: async () => {
      const error = new Error(`end failed for ${DATABASE_URL} password=${TEST_SECRET}`);
      error.code = "ETIMEDOUT";
      throw error;
    },
  });
  const env = makeEnv();
  const pool = getPostgresPool(env, { Pool: FakePool });

  await assert.rejects(
    closePostgresPool(),
    (error) => {
      assert.equal(error.code, "POSTGRES_POOL_CLOSE_FAILED");
      assert.equal(error.driverCode, "ETIMEDOUT");
      assert.equal(String(error.message).includes(TEST_SECRET), false);
      assert.equal(String(error.message).includes("postgresql://"), false);
      return true;
    }
  );
  assert.equal(getPostgresPool(env, { Pool: FakePool }) === pool, false);
});
