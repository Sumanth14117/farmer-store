const transactionQueues = new WeakMap();
const testObserverEnabled = process.env.NODE_ENV === "test";
let transactionQueueObserver = null;

function observeTransactionEnqueues(db, observer) {
  if (typeof observer !== "function") throw new TypeError("observer must be a function");
  const previous = transactionQueueObserver;
  const subscription = { db, observer };
  transactionQueueObserver = subscription;
  return () => {
    if (transactionQueueObserver === subscription) transactionQueueObserver = previous;
  };
}
function run(db, sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function (error) {
      if (error) reject(error);
      else resolve({ lastID: this.lastID, changes: this.changes });
    });
  });
}
function get(db, sql, params = []) {
  return new Promise((resolve, reject) => db.get(sql, params, (error, row) => error ? reject(error) : resolve(row)));
}
function all(db, sql, params = []) {
  return new Promise((resolve, reject) => db.all(sql, params, (error, rows) => error ? reject(error) : resolve(rows)));
}
function transaction(db, callback) {
  const previous = transactionQueues.get(db) || Promise.resolve();
  const current = previous.catch(() => {}).then(async () => {
    await run(db, "BEGIN IMMEDIATE");
    try {
      const value = await callback();
      await run(db, "COMMIT");
      return value;
    } catch (error) {
      await run(db, "ROLLBACK").catch(() => {});
      throw error;
    }
  });
  transactionQueues.set(db, current.catch(() => {}));
  if (testObserverEnabled && transactionQueueObserver?.db === db) {
    try { transactionQueueObserver.observer(); } catch { /* Test instrumentation must not change transaction outcomes. */ }
  }
  return current;
}
const transactionTools = { run, get, all, transaction };
if (testObserverEnabled) transactionTools.observeTransactionEnqueues = observeTransactionEnqueues;
module.exports = transactionTools;
