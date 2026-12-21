"use strict";

const { readDatabaseConfig, describeDatabaseConfig } = require("./databaseConfig");
const {
  getPostgresPool,
  testPostgresConnection,
  checkPostgresHealth,
  closePostgresPool,
} = require("./postgres");

// Explicit infrastructure boundary for future milestones. It selects a client
// and exposes driver-native handles only: SQLite callbacks/transaction helpers
// are not interchangeable with pg promises. No application query uses this
// boundary yet, and no SQL is translated here.
function createDatabaseAdapter(options = {}) {
  const settings = options && typeof options === "object" ? options : {};
  const config = readDatabaseConfig(settings.env || process.env);
  const description = describeDatabaseConfig(config);

  if (config.client === "sqlite") {
    const opener = typeof settings.sqliteConnectionProvider === "function"
      ? settings.sqliteConnectionProvider
      : () => require("./db");
    let connection = null;
    return Object.freeze({
      client: "sqlite",
      description,
      getSqliteConnection() {
        if (!connection) {
          connection = opener(config.sqlite);
          if (!connection) {
            const error = new Error("SQLite connection provider did not return a connection.");
            error.code = "SQLITE_CONNECTION_UNAVAILABLE";
            throw error;
          }
        }
        return connection;
      },
    });
  }

  const postgresOptions = settings.postgresOptions && typeof settings.postgresOptions === "object"
    ? settings.postgresOptions
    : {};
  const getPool = () => getPostgresPool(config, postgresOptions);
  return Object.freeze({
    client: "postgres",
    description,
    postgres: Object.freeze({
      getPool,
      async testConnection(pool) {
        return testPostgresConnection(pool || getPool());
      },
      async checkHealth(pool) {
        try {
          return await checkPostgresHealth(pool || getPool());
        } catch {
          return { ok: false, error: "PostgreSQL unavailable" };
        }
      },
      close() {
        return closePostgresPool();
      },
    }),
  });
}

module.exports = { createDatabaseAdapter };
