"use strict";

const { readDatabaseConfig } = require("./databaseConfig");
const { getPostgresPool, testPostgresConnection, checkPostgresHealth, closePostgresPool } = require("./postgres");
const sqliteTools = require("./sqlite");
const { translateSqliteSqlToPostgres } = require("./sqliteToPostgres");

function isRawSqliteConnection(value) {
  return Boolean(value && typeof value.run === "function" && typeof value.all === "function" && typeof value.get === "function" && !value.client);
}

function wrapSqliteConnection(db, config) {
  const ready = (db && db.ready) ? db.ready : Promise.resolve();
  async function all(sql, params = []) {
    if (ready) await ready;
    return sqliteTools.all(db, sql, params);
  }
  async function get(sql, params = []) {
    if (ready) await ready;
    return sqliteTools.get(db, sql, params);
  }
  async function run(sql, params = []) {
    if (ready) await ready;
    const result = await sqliteTools.run(db, sql, params);
    return { rowCount: result.changes || 0, changes: result.changes || 0, lastId: result.lastID, lastID: result.lastID };
  }
  async function query(sql, params = []) {
    const rows = await all(sql, params);
    return { rows: rows || [], rowCount: Array.isArray(rows) ? rows.length : 0 };
  }
  async function queryOne(sql, params = []) {
    const row = await get(sql, params);
    return row || null;
  }
  async function transaction(callback) {
    if (ready) await ready;
    return sqliteTools.transaction(db, async () => {
      const tx = { client: "sqlite", query, queryOne, run, all, get };
      return callback(tx);
    });
  }
  return Object.freeze({
    client: "sqlite",
    config,
    ready,
    all,
    get,
    run,
    query,
    queryOne,
    transaction,
    async health() { return { ok: true, client: "sqlite" }; },
    async close() {
      if (typeof db?.closeAsync === "function") return db.closeAsync();
      if (typeof db?.close === "function") {
        return new Promise((resolve, reject) => db.close((error) => error ? reject(error) : resolve()));
      }
    },
    async closeAsync() {
      if (typeof db?.closeAsync === "function") return db.closeAsync();
      if (typeof db?.close === "function") {
        return new Promise((resolve, reject) => db.close((error) => error ? reject(error) : resolve()));
      }
    },
    async testConnection() { return { ok: true, client: "sqlite" }; },
  });
}

function createPostgresHandle(config, options = {}) {
  const pool = getPostgresPool(config, options.postgresOptions || {});
  const ready = (typeof options.testConnection === "function")
    ? options.testConnection(pool).then(() => undefined).catch((error) => { throw error; })
    : Promise.resolve();
  async function all(sql, params = []) {
    const result = await pool.query(translateSqliteSqlToPostgres(sql), params);
    return result.rows || [];
  }
  async function get(sql, params = []) {
    const result = await pool.query(translateSqliteSqlToPostgres(sql), params);
    return (result.rows && result.rows[0]) || null;
  }
  async function run(sql, params = []) {
    const result = await pool.query(translateSqliteSqlToPostgres(sql), params);
    const lastId = result.rows && result.rows[0] ? result.rows[0].id : undefined;
    return { rowCount: result.rowCount || 0, changes: result.rowCount || 0, lastId, lastID: lastId };
  }
  async function query(sql, params = []) {
    const result = await pool.query(translateSqliteSqlToPostgres(sql), params);
    return { rows: result.rows || [], rowCount: result.rowCount || 0 };
  }
  async function queryOne(sql, params = []) {
    const result = await pool.query(translateSqliteSqlToPostgres(sql), params);
    return (result.rows && result.rows[0]) || null;
  }
  async function transaction(callback) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const tx = {
        client: "postgres",
        all: async (sql, params = []) => {
          const result = await client.query(translateSqliteSqlToPostgres(sql), params);
          return result.rows || [];
        },
        get: async (sql, params = []) => {
          const result = await client.query(translateSqliteSqlToPostgres(sql), params);
          return (result.rows && result.rows[0]) || null;
        },
        run: async (sql, params = []) => {
          const result = await client.query(translateSqliteSqlToPostgres(sql), params);
          const lastId = result.rows && result.rows[0] ? result.rows[0].id : undefined;
          return { rowCount: result.rowCount || 0, changes: result.rowCount || 0, lastId, lastID: lastId };
        },
        query: async (sql, params = []) => {
          const result = await client.query(translateSqliteSqlToPostgres(sql), params);
          return { rows: result.rows || [], rowCount: result.rowCount || 0 };
        },
        queryOne: async (sql, params = []) => {
          const result = await client.query(translateSqliteSqlToPostgres(sql), params);
          return (result.rows && result.rows[0]) || null;
        },
      };
      const value = await callback(tx);
      await client.query("COMMIT");
      return value;
    } catch (error) {
      try { await client.query("ROLLBACK"); } catch (_) {}
      throw error;
    } finally {
      client.release();
    }
  }
  return Object.freeze({
    client: "postgres",
    config,
    ready,
    all,
    get,
    run,
    query,
    queryOne,
    transaction,
    async health() { return checkPostgresHealth(pool); },
    async close() { await closePostgresPool(); },
    async closeAsync() { await closePostgresPool(); },
    async testConnection() { return testPostgresConnection(pool); },
  });
}

function createDatabaseHandle(options = {}) {
  const config = readDatabaseConfig(options.env || process.env);
  if (config.client === "sqlite") {
    const db = options.sqliteDb || require("./db");
    return wrapSqliteConnection(db, config);
  }
  return createPostgresHandle(config, options);
}

function adaptDatabaseOption(option, fallbackHandle) {
  if (!option) return fallbackHandle;
  if (option.client === "sqlite" || option.client === "postgres") return option;
  if (isRawSqliteConnection(option)) return wrapSqliteConnection(option, readDatabaseConfig(process.env));
  return option;
}

module.exports = { createDatabaseHandle, adaptDatabaseOption, wrapSqliteConnection };