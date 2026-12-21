"use strict";

const { createHash } = require("node:crypto");
const { readDatabaseConfig } = require("./databaseConfig");
const { registerPostgresTypeParsers } = require("./databaseSerialization");

const URL_SSL_PARAMETERS = Object.freeze([
  "sslmode",
  "ssl",
  "sslcert",
  "sslkey",
  "sslrootcert",
  "uselibpqcompat",
  "sslnegotiation",
]);

let sharedPool = null;
let sharedPoolFingerprint = null;
let sharedPoolClosing = null;

function postgresError(code, message, driverCode) {
  const suffix = driverCode ? ` (${driverCode})` : "";
  const error = new Error(`${message}${suffix}`);
  error.code = code;
  if (driverCode) error.driverCode = driverCode;
  return error;
}

function safeDriverCode(error) {
  const code = error && typeof error.code === "string" ? error.code : "";
  return /^[A-Za-z0-9_.-]{1,32}$/.test(code) ? code : undefined;
}

function logPoolError(logger, label, error) {
  const driverCode = safeDriverCode(error);
  const message = driverCode ? `${label} (${driverCode})` : label;
  const target = logger && typeof logger.error === "function" ? logger : console;
  try {
    target.error(message);
  } catch {
    // Logging must never crash the process or expose connection details.
  }
}

function isNormalizedDatabaseConfig(value) {
  return Boolean(
    value &&
    typeof value === "object" &&
    (value.client === "sqlite" || value.client === "postgres") &&
    Object.prototype.hasOwnProperty.call(value, "postgres")
  );
}

function buildPostgresPoolConfig(postgresConfig) {
  if (!postgresConfig || typeof postgresConfig.connectionString !== "string" || !postgresConfig.connectionString) {
    throw postgresError(
      "POSTGRES_CONFIG_INVALID",
      "A validated PostgreSQL configuration is required."
    );
  }
  let parsedUrl;
  try {
    parsedUrl = new URL(postgresConfig.connectionString);
  } catch {
    throw postgresError(
      "POSTGRES_CONFIG_INVALID",
      "A validated PostgreSQL configuration is required."
    );
  }
  if (URL_SSL_PARAMETERS.some((name) => parsedUrl.searchParams.has(name))) {
    // pg's connection-string parser lets these override the explicit ssl option.
    throw postgresError(
      "POSTGRES_CONFIG_INVALID",
      "PostgreSQL connection URL must come from the validated database configuration."
    );
  }
  return {
    connectionString: postgresConfig.connectionString,
    max: postgresConfig.poolMax,
    connectionTimeoutMillis: postgresConfig.connectionTimeoutMs,
    idleTimeoutMillis: postgresConfig.idleTimeoutMs,
    // Force strict certificate and hostname verification unless TLS was
    // explicitly disabled in the validated configuration.
    ssl: postgresConfig.ssl === false ? false : { rejectUnauthorized: true },
    application_name: "farmer-store",
  };
}

function createPostgresPool(databaseConfig, options = {}) {
  try {
    registerPostgresTypeParsers();
  } catch {
    // Type parser registration must never block pool creation.
  }
  if (!databaseConfig || databaseConfig.client !== "postgres" || !databaseConfig.postgres) {
    throw postgresError(
      "DATABASE_CLIENT_NOT_POSTGRES",
      "PostgreSQL pool creation requires DATABASE_CLIENT=postgres."
    );
  }

  const poolConfig = buildPostgresPoolConfig(databaseConfig.postgres);
  let PoolConstructor = options.Pool;
  if (!PoolConstructor) {
    try {
      ({ Pool: PoolConstructor } = require("pg"));
    } catch {
      throw postgresError(
        "POSTGRES_DRIVER_UNAVAILABLE",
        "The PostgreSQL driver pg is unavailable."
      );
    }
  }
  if (typeof PoolConstructor !== "function") {
    throw postgresError(
      "POSTGRES_DRIVER_INVALID",
      "The PostgreSQL pool constructor is invalid."
    );
  }

  let pool;
  try {
    pool = new PoolConstructor(poolConfig);
  } catch (error) {
    // Do not attach the driver error: connection errors can echo connection data.
    throw postgresError(
      "POSTGRES_POOL_CREATION_FAILED",
      "Unable to create the PostgreSQL connection pool.",
      safeDriverCode(error)
    );
  }

  if (typeof pool.on === "function") {
    pool.on("error", (error) => {
      logPoolError(options.logger, "PostgreSQL pool background error", error);
    });
  }
  return pool;
}

function poolFingerprint(postgresConfig) {
  return createHash("sha256")
    .update(JSON.stringify([
      postgresConfig.connectionString,
      postgresConfig.poolMax,
      postgresConfig.connectionTimeoutMs,
      postgresConfig.idleTimeoutMs,
      postgresConfig.ssl === false ? "disabled" : "verify-full",
    ]))
    .digest("hex");
}

function getPostgresPool(envOrConfig = process.env, options = {}) {
  const config = isNormalizedDatabaseConfig(envOrConfig)
    ? envOrConfig
    : readDatabaseConfig(envOrConfig || process.env);
  if (config.client !== "postgres") {
    throw postgresError(
      "DATABASE_CLIENT_NOT_POSTGRES",
      "PostgreSQL is not enabled; set DATABASE_CLIENT=postgres."
    );
  }
  if (sharedPoolClosing) {
    throw postgresError(
      "POSTGRES_POOL_CLOSING",
      "The PostgreSQL connection pool is shutting down."
    );
  }

  const fingerprint = poolFingerprint(config.postgres);
  if (sharedPool) {
    if (sharedPoolFingerprint !== fingerprint) {
      throw postgresError(
        "POSTGRES_POOL_CONFIG_CHANGED",
        "A PostgreSQL pool is already open with different configuration; close it before reinitializing."
      );
    }
    return sharedPool;
  }

  const pool = createPostgresPool(config, options);
  sharedPool = pool;
  sharedPoolFingerprint = fingerprint;
  return pool;
}

async function testPostgresConnection(pool) {
  const target = pool || getPostgresPool();
  try {
    const result = await target.query("SELECT 1 AS ok");
    const row = result && Array.isArray(result.rows) ? result.rows[0] : null;
    if (!row || Number(row.ok) !== 1) {
      throw postgresError(
        "POSTGRES_HEALTH_RESPONSE_INVALID",
        "PostgreSQL connection test returned an unexpected response."
      );
    }
    return { ok: true };
  } catch (error) {
    if (error && error.code === "POSTGRES_HEALTH_RESPONSE_INVALID") throw error;
    // Never include the driver message, SQL parameters, or connection string.
    throw postgresError(
      "POSTGRES_CONNECTION_FAILED",
      "PostgreSQL connection test failed",
      safeDriverCode(error)
    );
  }
}

async function checkPostgresHealth(pool) {
  try {
    await testPostgresConnection(pool);
    return { ok: true };
  } catch {
    return { ok: false, error: "PostgreSQL unavailable" };
  }
}

async function closePostgresPool() {
  if (sharedPoolClosing) return sharedPoolClosing;
  if (!sharedPool) return;

  const pool = sharedPool;
  const closing = (async () => {
    try {
      await pool.end();
    } catch (error) {
      throw postgresError(
        "POSTGRES_POOL_CLOSE_FAILED",
        "PostgreSQL pool shutdown failed",
        safeDriverCode(error)
      );
    } finally {
      if (sharedPool === pool) {
        sharedPool = null;
        sharedPoolFingerprint = null;
      }
    }
  })();
  sharedPoolClosing = closing;
  try {
    await closing;
  } finally {
    if (sharedPoolClosing === closing) sharedPoolClosing = null;
  }
}

module.exports = {
  buildPostgresPoolConfig,
  createPostgresPool,
  getPostgresPool,
  testPostgresConnection,
  checkPostgresHealth,
  closePostgresPool,
};
