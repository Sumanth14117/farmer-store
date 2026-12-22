"use strict";

const path = require("node:path");
const {
  URL_SSL_PARAMETERS,
  parsePostgresSslMode,
  validatePostgresConnectionUrl,
} = require("./postgresSsl");

const DEFAULT_DATABASE_CLIENT = "sqlite";
const SUPPORTED_DATABASE_CLIENTS = Object.freeze(["sqlite", "postgres"]);
const DEFAULT_SQLITE_FILE = path.join(__dirname, "db.sqlite");

// Conservative PostgreSQL pool defaults. Hosted poolers may require lower limits.
const POSTGRES_DEFAULTS = Object.freeze({
  poolMax: 10,
  connectionTimeoutMs: 10000,
  idleTimeoutMs: 30000,
  ssl: true,
});
const POSTGRES_LIMITS = Object.freeze({
  poolMax: Object.freeze({ min: 1, max: 50 }),
  connectionTimeoutMs: Object.freeze({ min: 100, max: 120000 }),
  idleTimeoutMs: Object.freeze({ min: 1000, max: 600000 }),
});

function databaseConfigError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function parseBoundedInteger(env, name, fallback, min, max) {
  const raw = env[name];
  if (raw === undefined || raw === null || raw === "") return fallback;
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) {
    throw databaseConfigError(
      `${name}_INVALID`,
      `${name} must be an integer between ${min} and ${max}.`
    );
  }
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw databaseConfigError(
      `${name}_INVALID`,
      `${name} must be an integer between ${min} and ${max}.`
    );
  }
  return value;
}

function parseSslEnabled(raw) {
  return parsePostgresSslMode(raw, {
    envName: "DATABASE_SSL",
    invalidCode: "DATABASE_SSL_INVALID",
    insecureCode: "DATABASE_SSL_INVALID",
  }).enabled;
}

function parsePostgresUrl(raw) {
  return validatePostgresConnectionUrl(raw, {
    envName: "DATABASE_URL",
    sslEnvName: "DATABASE_SSL",
    requiredCode: "DATABASE_URL_REQUIRED",
    requiredMessage: "DATABASE_URL is required when DATABASE_CLIENT=postgres.",
    invalidCode: "DATABASE_URL_INVALID",
    sslParamCode: "DATABASE_SSL_CONFIG_INVALID",
  });
}

function readDatabaseConfig(env = process.env) {
  if (!env || typeof env !== "object") {
    throw databaseConfigError(
      "DATABASE_ENV_INVALID",
      "Database configuration requires an environment object."
    );
  }

  const rawClient = env.DATABASE_CLIENT;
  const client = rawClient === undefined || rawClient === null || String(rawClient).trim() === ""
    ? DEFAULT_DATABASE_CLIENT
    : String(rawClient).trim().toLowerCase();
  if (!SUPPORTED_DATABASE_CLIENTS.includes(client)) {
    throw databaseConfigError(
      "DATABASE_CLIENT_INVALID",
      "DATABASE_CLIENT must be sqlite or postgres."
    );
  }

  if (client === "sqlite") {
    const file = env.DB_FILE === undefined || env.DB_FILE === null || env.DB_FILE === ""
      ? DEFAULT_SQLITE_FILE
      : String(env.DB_FILE);
    return Object.freeze({
      client: "sqlite",
      sqlite: Object.freeze({ file }),
      postgres: null,
    });
  }

  const sslEnabled = parseSslEnabled(env.DATABASE_SSL);
  const connectionString = parsePostgresUrl(env.DATABASE_URL, sslEnabled);
  const poolMax = parseBoundedInteger(
    env,
    "DATABASE_POOL_MAX",
    POSTGRES_DEFAULTS.poolMax,
    POSTGRES_LIMITS.poolMax.min,
    POSTGRES_LIMITS.poolMax.max
  );
  const connectionTimeoutMs = parseBoundedInteger(
    env,
    "DATABASE_CONNECTION_TIMEOUT_MS",
    POSTGRES_DEFAULTS.connectionTimeoutMs,
    POSTGRES_LIMITS.connectionTimeoutMs.min,
    POSTGRES_LIMITS.connectionTimeoutMs.max
  );
  const idleTimeoutMs = parseBoundedInteger(
    env,
    "DATABASE_IDLE_TIMEOUT_MS",
    POSTGRES_DEFAULTS.idleTimeoutMs,
    POSTGRES_LIMITS.idleTimeoutMs.min,
    POSTGRES_LIMITS.idleTimeoutMs.max
  );

  return Object.freeze({
    client: "postgres",
    sqlite: null,
    postgres: Object.freeze({
      connectionString,
      poolMax,
      connectionTimeoutMs,
      idleTimeoutMs,
      ssl: sslEnabled ? Object.freeze({ rejectUnauthorized: true }) : false,
    }),
  });
}

function describeDatabaseConfig(config) {
  if (!config || !SUPPORTED_DATABASE_CLIENTS.includes(config.client)) {
    throw databaseConfigError(
      "DATABASE_CONFIG_INVALID",
      "Cannot describe an invalid database configuration."
    );
  }
  if (config.client === "sqlite") {
    return Object.freeze({
      client: "sqlite",
      file: config.sqlite.file,
    });
  }
  return Object.freeze({
    client: "postgres",
    poolMax: config.postgres.poolMax,
    connectionTimeoutMs: config.postgres.connectionTimeoutMs,
    idleTimeoutMs: config.postgres.idleTimeoutMs,
    ssl: config.postgres.ssl === false ? "disabled" : "verify-full",
  });
}

module.exports = {
  DEFAULT_DATABASE_CLIENT,
  SUPPORTED_DATABASE_CLIENTS,
  POSTGRES_DEFAULTS,
  POSTGRES_LIMITS,
  readDatabaseConfig,
  describeDatabaseConfig,
};
