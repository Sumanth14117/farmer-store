const crypto = require("node:crypto");
const os = require("node:os");
const { run, get, transaction } = require("./sqlite");

const LEASE_KEY = "application_instance";
const DEFAULT_TTL_MS = Number(process.env.INSTANCE_LOCK_TTL_MS || 15000);
const DEFAULT_HEARTBEAT_MS = Number(process.env.INSTANCE_LOCK_HEARTBEAT_MS || 5000);

function nowIso() { return new Date().toISOString(); }
function addMs(date, ms) { return new Date(date.getTime() + ms).toISOString(); }

function createOwnerId() { return crypto.randomUUID(); }

async function ensureTable(db) {
  if (db && db.client === "postgres") {
    // PostgreSQL migrations pre-create application_instance_leases. The runtime
    // role intentionally has no CREATE privilege on schema public, so startup must
    // verify the table with a read-only query and never issue DDL.
    try {
      await get(db, "SELECT 1 FROM application_instance_leases LIMIT 0");
    } catch (error) {
      const missingTable = error?.code === "42P01";
      if (missingTable) {
        const missing = new Error(
          "application_instance_leases table is missing. Apply the PostgreSQL migrations before starting the server; the runtime role must not create tables."
        );
        missing.code = "INSTANCE_LOCK_TABLE_MISSING";
        missing.cause = error;
        throw missing;
      }
      throw error;
    }
    return;
  }
  await run(db, `CREATE TABLE IF NOT EXISTS application_instance_leases (
    lease_key TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    pid INTEGER NOT NULL,
    hostname TEXT NOT NULL,
    acquired_at TEXT NOT NULL,
    heartbeat_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  )`);
}

async function acquireInstanceLock(db, options = {}) {
  const ttlMs = options.ttlMs || DEFAULT_TTL_MS;
  const heartbeatMs = options.heartbeatMs || DEFAULT_HEARTBEAT_MS;
  const ownerId = options.ownerId || createOwnerId();
  const hostname = options.hostname || os.hostname();
  const pid = Number.isSafeInteger(options.pid) ? options.pid : process.pid;
  await ensureTable(db);

  const acquired = await transaction(db, async () => {
    const now = new Date();
    const nowText = now.toISOString();
    await run(db, "DELETE FROM application_instance_leases WHERE lease_key=? AND expires_at <= ?", [LEASE_KEY, nowText]);
    const existing = await get(db, "SELECT owner_id, expires_at FROM application_instance_leases WHERE lease_key=?", [LEASE_KEY]);
    if (existing) return { ok: false, existing };
    await run(
      db,
      "INSERT INTO application_instance_leases(lease_key,owner_id,pid,hostname,acquired_at,heartbeat_at,expires_at) VALUES(?,?,?,?,?,?,?)",
      [LEASE_KEY, ownerId, pid, hostname, nowText, nowText, addMs(now, ttlMs)]
    );
    return { ok: true };
  });

  if (!acquired.ok) {
    const error = new Error(`Another application instance already owns this database (owner ${acquired.existing.owner_id}, expires ${acquired.existing.expires_at})`);
    error.code = "INSTANCE_LOCKED";
    throw error;
  }

  let released = false;
  let lost = false;
  let timer = null;
  const renew = async () => {
    const now = new Date();
    const result = await run(
      db,
      "UPDATE application_instance_leases SET heartbeat_at=?, expires_at=? WHERE lease_key=? AND owner_id=?",
      [now.toISOString(), addMs(now, ttlMs), LEASE_KEY, ownerId]
    );
    if (result.changes !== 1) {
      const error = new Error("Instance lock renewal failed");
      error.code = "INSTANCE_LOCK_LOST";
      throw error;
    }
  };
  const release = async () => {
    if (released) return;
    released = true;
    if (timer) clearInterval(timer);
    timer = null;
    // Owner-scoped delete: never remove a lease that another process now owns.
    await run(db, "DELETE FROM application_instance_leases WHERE lease_key=? AND owner_id=?", [LEASE_KEY, ownerId]).catch(() => {});
  };

  timer = setInterval(() => {
    renew().catch((error) => {
      // Fail closed: stop renewing immediately and notify the lifecycle owner exactly once.
      // The timer is cleared here so a lost lease cannot produce a stream of shutdown calls.
      if (timer) clearInterval(timer);
      timer = null;
      if (lost) return;
      lost = true;
      console.error("Instance lock renewal failed:", error?.message || error);
      if (typeof options.onLockLost === "function") options.onLockLost(error);
    });
  }, heartbeatMs);
  if (typeof timer.unref === "function") timer.unref();

  return { ownerId, renew, release, ttlMs, heartbeatMs };
}

module.exports = { acquireInstanceLock, ensureTable, LEASE_KEY };