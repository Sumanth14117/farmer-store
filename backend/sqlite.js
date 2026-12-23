const { AsyncLocalStorage } = require("node:async_hooks");
const transactionQueues = new WeakMap();
// SQLite transactions belong to an async caller, not merely to a connection.
// AsyncLocalStorage lets nested helpers join their actual caller while an
// unrelated operation on the same connection waits for the active transaction.
const transactionContext = new AsyncLocalStorage();
const openTransactions = new WeakMap();
const testObserverEnabled = process.env.NODE_ENV === "test";
let transactionQueueObserver = null;
let nextSavepointId = 0;

function observeTransactionEnqueues(db, observer) {
  if (typeof observer !== "function") throw new TypeError("observer must be a function");
  const previous = transactionQueueObserver;
  const subscription = { db, observer };
  transactionQueueObserver = subscription;
  return () => {
    if (transactionQueueObserver === subscription) transactionQueueObserver = previous;
  };
}
function toPostgresPlaceholders(sql) {
  if (typeof sql !== "string" || !sql.includes("?")) return sql;
  let index = 0;
  let inSingleQuote = false;
  let result = "";
  for (let i = 0; i < sql.length; i += 1) {
    const char = sql[i];
    if (char === "'") {
      if (inSingleQuote && sql[i + 1] === "'") {
        result += "''";
        i += 1;
      } else {
        inSingleQuote = !inSingleQuote;
        result += char;
      }
    } else if (char === "?" && !inSingleQuote) {
      index += 1;
      result += `$${index}`;
    } else {
      result += char;
    }
  }
  return result;
}

function sqlForClient(db, sql) {
  if (db?.client !== "postgres" || typeof sql !== "string") return sql;
  return toPostgresPlaceholders(sql);
}

function normalizeMutationResult(result) {
  if (!result || typeof result !== "object") return result;
  if (typeof result.changes !== "number" && typeof result.rowCount === "number") {
    result.changes = result.rowCount;
  }
  if (typeof result.changes !== "number") result.changes = 0;
  return result;
}

function run(db, sql, params = []) {
  const translated = sqlForClient(db, sql);
  if (db && (db.client === "sqlite" || db.client === "postgres") && typeof db.run === "function") {
    const result = db.run(translated, params);
    if (result && typeof result.then === "function") {
      return result.then(normalizeMutationResult);
    }
    return normalizeMutationResult(result);
  }
  return new Promise((resolve, reject) => {
    db.run(translated, params, function (error) {
      if (error) reject(error);
      else resolve({ lastID: this.lastID, changes: this.changes });
    });
  });
}
function get(db, sql, params = []) {
  const translated = sqlForClient(db, sql);
  if (db && (db.client === "sqlite" || db.client === "postgres") && typeof db.get === "function") return db.get(translated, params);
  return new Promise((resolve, reject) => db.get(translated, params, (error, row) => error ? reject(error) : resolve(row)));
}
function all(db, sql, params = []) {
  const translated = sqlForClient(db, sql);
  if (db && (db.client === "sqlite" || db.client === "postgres") && typeof db.all === "function") return db.all(translated, params);
  return new Promise((resolve, reject) => db.all(translated, params, (error, rows) => error ? reject(error) : resolve(rows)));
}
function transaction(db, callback) {
  if (db && (db.client === "sqlite" || db.client === "postgres") && typeof db.transaction === "function") return db.transaction(callback);
  const parent = transactionContext.getStore();
  if (parent?.db === db && parent.active && openTransactions.get(db) === parent) {
    // Reuse the caller's transaction. A nested helper never owns its commit or
    // rollback; errors propagate to the outer transaction owner.
    return Promise.resolve().then(callback);
  }
  const previous = transactionQueues.get(db) || Promise.resolve();
  const current = previous.catch(() => {}).then(async () => {
    await run(db, "BEGIN IMMEDIATE");
    const context = { db, active: true };
    openTransactions.set(db, context);
    try {
      const value = await transactionContext.run(context, callback);
      context.active = false;
      await run(db, "COMMIT");
      return value;
    } catch (error) {
      context.active = false;
      await run(db, "ROLLBACK").catch(() => {});
      throw error;
    } finally {
      if (openTransactions.get(db) === context) openTransactions.delete(db);
    }
  });
  transactionQueues.set(db, current.catch(() => {}));
  if (testObserverEnabled && transactionQueueObserver?.db === db) {
    try { transactionQueueObserver.observer(); } catch { /* Test instrumentation must not change transaction outcomes. */ }
  }
  return current;
}
function savepoint(db, callback) {
  const context = transactionContext.getStore();
  if (!context || context.db !== db || !context.active || openTransactions.get(db) !== context) {
    throw new Error("A savepoint requires the current caller's active transaction");
  }
  const previous = context.savepointQueue || Promise.resolve();
  const current = previous.catch(() => {}).then(async () => {
    const name = `farmer_store_sp_${++nextSavepointId}`;
    await run(db, `SAVEPOINT ${name}`);
    try {
      const value = await callback();
      await run(db, `RELEASE SAVEPOINT ${name}`);
      return value;
    } catch (error) {
      await run(db, `ROLLBACK TO SAVEPOINT ${name}`).catch(() => {});
      await run(db, `RELEASE SAVEPOINT ${name}`).catch(() => {});
      throw error;
    }
  });
  context.savepointQueue = current.catch(() => {});
  return current;
}
function inTransaction(db) {
  const context = transactionContext.getStore();
  return Boolean(context?.db === db && context.active && openTransactions.get(db) === context);
}
const transactionTools = { run, get, all, transaction, savepoint, inTransaction };
if (testObserverEnabled) transactionTools.observeTransactionEnqueues = observeTransactionEnqueues;
module.exports = transactionTools;
