"use strict";

const { readDatabaseConfig } = require("./databaseConfig");
const { getPostgresPool, testPostgresConnection, checkPostgresHealth, closePostgresPool } = require("./postgres");
const sqliteTools = require("./sqlite");

function sharedDatabaseError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

// Build a shared database handle. SQLite remains the default.
function createSharedDatabase(options = {}) {
  const config = readDatabaseConfig(options.env || process.env);
  if (config.client === "sqlite") {
    const db = options.sqliteDb || require("./db");
    return createSqliteSharedDatabase(db, config);
  }
  return createPostgresSharedDatabase(config, options);
}

function createSqliteSharedDatabase(db, config) {
  async function query(text, params = []) {
    if (db.ready) await db.ready;
    const rows = await sqliteTools.all(db, text, params);
    return { rows: rows || [], rowCount: Array.isArray(rows) ? rows.length : 0 };
  }
  async function queryOne(text, params = []) {
    if (db.ready) await db.ready;
    const row = await sqliteTools.get(db, text, params);
    return row || null;
  }
  async function run(text, params = []) {
    if (db.ready) await db.ready;
    const result = await sqliteTools.run(db, text, params);
    return { rowCount: result.changes || 0, lastId: result.lastID, lastID: result.lastID };
  }
  async function transaction(callback) {
    if (db.ready) await db.ready;
    return sqliteTools.transaction(db, async () => {
      const tx = {
        client: "sqlite",
        query: (t, p) => query(t, p),
        queryOne: (t, p) => queryOne(t, p),
        run: (t, p) => run(t, p),
      };
      return callback(tx);
    });
  }
  return Object.freeze({
    client: "sqlite",
    config,
    query,
    queryOne,
    run,
    transaction,
    async health() { return { ok: true, client: "sqlite" }; },
    async close() { /* SQLite lifecycle managed by db.js */ },
  });
}

function createPostgresSharedDatabase(config, options = {}) {
  const pool = getPostgresPool(config, options.postgresOptions || {});
  async function query(text, params = []) {
    const result = await pool.query(text, params);
    return { rows: result.rows || [], rowCount: result.rowCount || 0 };
  }
  async function queryOne(text, params = []) {
    const result = await pool.query(text, params);
    return (result.rows && result.rows[0]) || null;
  }
  // Compatibility helpers for modules that use the SQLite-style get/all API.
  async function get(text, params = []) {
    const result = await pool.query(text, params);
    return (result.rows && result.rows[0]) || null;
  }
  async function all(text, params = []) {
    const result = await pool.query(text, params);
    return result.rows || [];
  }
  async function run(text, params = []) {
    const result = await pool.query(text, params);
    const lastId = result.rows && result.rows[0] ? result.rows[0].id : undefined;
    return { rowCount: result.rowCount || 0, changes: result.rowCount || 0, lastId, lastID: lastId };
  }
  async function transaction(callback) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const tx = {
        client: "postgres",
        query: async (t, p = []) => {
          const r = await client.query(t, p);
          return { rows: r.rows || [], rowCount: r.rowCount || 0 };
        },
        queryOne: async (t, p = []) => {
          const r = await client.query(t, p);
          return (r.rows && r.rows[0]) || null;
        },
        get: async (t, p = []) => {
          const r = await client.query(t, p);
          return (r.rows && r.rows[0]) || null;
        },
        all: async (t, p = []) => {
          const r = await client.query(t, p);
          return r.rows || [];
        },
        run: async (t, p = []) => {
          const r = await client.query(t, p);
          const lastId = r.rows && r.rows[0] ? r.rows[0].id : undefined;
          return { rowCount: r.rowCount || 0, changes: r.rowCount || 0, lastId, lastID: lastId };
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
    query,
    queryOne,
    get,
    all,
    run,
    transaction,
    async health() { return checkPostgresHealth(pool); },
    async close() { await closePostgresPool(); },
    async testConnection() { return testPostgresConnection(pool); },
  });
}

module.exports = { createSharedDatabase };
