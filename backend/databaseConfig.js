"use strict";

const path = require("node:path");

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
const URL_SSL_PARAMETERS = Object.freeze([
  "sslmode",
  "ssl",
  "sslcert",
  "sslkey",
  "sslrootcert",
  "uselibpqcompat",
  "sslnegotiation",
]);
const UNSUPPORTED_URL_SSL_PARAMETERS = Object.freeze([
  "sslcert",
  "sslkey",
  "sslrootcert",
  "uselibpqcompat",
  "sslnegotiation",
]);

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
  if (raw === undefined || raw === null || String(raw).trim() === "") return true;
  const value = String(raw).trim().toLowerCase();
  if (value === "verify-full" || value === "true") return true;
  if (value === "disable" || value === "false") return false;
  throw databaseConfigError(
    "DATABASE_SSL_INVALID",
    "DATABASE_SSL must be verify-full, true, disable, or false."
  );
}

function assertNoUnsupportedUrlSslParameters(parsed) {
  if (UNSUPPORTED_URL_SSL_PARAMETERS.some((name) => parsed.searchParams.has(name))) {
    throw databaseConfigError(
      "DATABASE_SSL_CONFIG_INVALID",
      "DATABASE_URL contains unsupported SSL parameters; configure verified TLS with DATABASE_SSL."
    );
  }
}

function parsePostgresUrl(raw, sslEnabled) {
  if (typeof raw !== "string" || raw.trim() === "") {
    throw databaseConfigError(
      "DATABASE_URL_REQUIRED",
      "DATABASE_URL is required when DATABASE_CLIENT=postgres."
    );
  }

  let parsed;
  try {
    parsed = new URL(raw.trim());
  } catch {
    // Never include the rejected value: it can contain credentials.
    throw databaseConfigError(
      "DATABASE_URL_INVALID",
      "DATABASE_URL must be a valid postgres:// or postgresql:// URL."
    );
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw databaseConfigError(
      "DATABASE_URL_INVALID",
      "DATABASE_URL must be a valid postgres:// or postgresql:// URL."
    );
  }
  if (!parsed.hostname) {
    throw databaseConfigError(
      "DATABASE_URL_INVALID",
      "DATABASE_URL must include a PostgreSQL host."
    );
  }

  assertNoUnsupportedUrlSslParameters(parsed);

  let urlSslEnabled = null;
  for (const rawMode of parsed.searchParams.getAll("sslmode")) {
    const mode = rawMode.trim().toLowerCase();
    let modeSsl;
    if (mode === "require" || mode === "verify-full") modeSsl = true;
    else if (mode === "disable") modeSsl = false;
    else {
      throw databaseConfigError(
        "DATABASE_SSL_CONFIG_INVALID",
        "DATABASE_URL sslmode must be require, verify-full, or disable."
      );
    }
    if (urlSslEnabled !== null && urlSslEnabled !== modeSsl) {
      throw databaseConfigError(
        "DATABASE_SSL_CONFIG_CONFLICT",
        "DATABASE_URL contains conflicting SSL settings."
      );
    }
    urlSslEnabled = modeSsl;
  }

  for (const rawFlag of parsed.searchParams.getAll("ssl")) {
    const flag = rawFlag.trim().toLowerCase();
    let flagSsl;
    if (flag === "true" || flag === "1") flagSsl = true;
    else if (flag === "false" || flag === "0") flagSsl = false;
    else {
      throw databaseConfigError(
        "DATABASE_SSL_CONFIG_INVALID",
        "DATABASE_URL ssl must be true, false, 1, or 0."
      );
    }
    if (urlSslEnabled !== null && urlSslEnabled !== flagSsl) {
      throw databaseConfigError(
        "DATABASE_SSL_CONFIG_CONFLICT",
        "DATABASE_URL contains conflicting SSL settings."
      );
    }
    urlSslEnabled = flagSsl;
  }

  if (urlSslEnabled !== null && urlSslEnabled !== sslEnabled) {
    throw databaseConfigError(
      "DATABASE_SSL_CONFIG_CONFLICT",
      "DATABASE_URL SSL settings conflict with DATABASE_SSL."
    );
  }

  // pg's connection-string parser lets URL SSL parameters override an explicit
  // ssl option. Remove them only after validation so callers cannot disable
  // certificate verification through the URL.
  for (const name of URL_SSL_PARAMETERS) parsed.searchParams.delete(name);
  return parsed.toString();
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
