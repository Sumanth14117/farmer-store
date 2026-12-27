"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { acquireInstanceLock, ensureTable, LEASE_KEY } = require("../instanceLock");

const DDL = /\b(CREATE|ALTER|DROP|TRUNCATE|GRANT|REVOKE)\b/i;

function createFakePostgres({ tableExists = true } = {}) {
  const queries = [];
  const leases = new Map();
  const handle = {
    client: "postgres",
    queries,
    leases,
    async run(sql, params = []) {
      queries.push(sql);
      if (DDL.test(sql)) {
        const error = new Error("permission denied for schema public");
        error.code = "42501";
        throw error;
      }
      if (/^\s*INSERT\s+INTO\s+application_instance_leases/i.test(sql)) {
        const [leaseKey, ownerId, pid, hostname, acquiredAt, heartbeatAt, expiresAt] = params;
        leases.set(leaseKey, { lease_key: leaseKey, owner_id: ownerId, pid, hostname, acquired_at: acquiredAt, heartbeat_at: heartbeatAt, expires_at: expiresAt });
        return { changes: 1 };
      }
      if (/^\s*UPDATE\s+application_instance_leases/i.test(sql)) {
        const [heartbeatAt, expiresAt, leaseKey, ownerId] = params;
        const existing = leases.get(leaseKey);
        if (!existing || existing.owner_id !== ownerId) return { changes: 0 };
        existing.heartbeat_at = heartbeatAt;
        existing.expires_at = expiresAt;
        return { changes: 1 };
      }
      if (/^\s*DELETE\s+FROM\s+application_instance_leases/i.test(sql)) {
        if (/expires_at\s*<=/i.test(sql)) {
          const [leaseKey, nowText] = params;
          const existing = leases.get(leaseKey);
          if (existing && existing.expires_at <= nowText) {
            leases.delete(leaseKey);
            return { changes: 1 };
          }
          return { changes: 0 };
        }
        const [leaseKey, ownerId] = params;
        const existing = leases.get(leaseKey);
        if (existing && existing.owner_id === ownerId) {
          leases.delete(leaseKey);
          return { changes: 1 };
        }
        return { changes: 0 };
      }
      throw new Error(`Unexpected write query: ${sql}`);
    },
    async get(sql, params = []) {
      queries.push(sql);
      if (/\bSELECT\s+1\s+FROM\s+application_instance_leases\s+LIMIT\s+0/i.test(sql)) {
        if (!tableExists) {
          const error = new Error('relation "application_instance_leases" does not exist');
          error.code = "42P01";
          throw error;
        }
        return { "?column?": 1 };
      }
      if (/^\s*SELECT\s+owner_id\s*,\s*expires_at\s+FROM\s+application_instance_leases/i.test(sql)) {
        if (!tableExists) {
          const error = new Error('relation "application_instance_leases" does not exist');
          error.code = "42P01";
          throw error;
        }
        const [leaseKey] = params;
        const existing = leases.get(leaseKey);
        return existing ? { owner_id: existing.owner_id, expires_at: existing.expires_at } : null;
      }
      throw new Error(`Unexpected read query: ${sql}`);
    },
    async transaction(callback) {
      return callback();
    },
  };
  return handle;
}

test("PostgreSQL lock acquisition does not execute CREATE TABLE", async () => {
  const db = createFakePostgres();
  const lock = await acquireInstanceLock(db, { ownerId: "owner-1", ttlMs: 5000, heartbeatMs: 60000 });
  assert.ok(db.queries.length > 0, "expected lease queries");
  assert.equal(db.queries.some((sql) => DDL.test(sql)), false, `unexpected DDL: ${db.queries.join(" | ")}`);
  assert.equal(db.queries.some((sql) => /^\s*CREATE\s+TABLE/i.test(sql)), false);
  assert.equal(db.leases.get(LEASE_KEY).owner_id, "owner-1");
  await lock.release();
});

test("PostgreSQL can acquire, renew and release using a pre-existing lease table", async () => {
  const db = createFakePostgres();
  const lock = await acquireInstanceLock(db, { ownerId: "owner-2", ttlMs: 5000, heartbeatMs: 60000 });
  assert.equal(db.leases.get(LEASE_KEY).owner_id, "owner-2");
  const before = db.leases.get(LEASE_KEY).expires_at;
  await new Promise((resolve) => setTimeout(resolve, 5));
  await lock.renew();
  const renewed = db.leases.get(LEASE_KEY);
  assert.equal(renewed.owner_id, "owner-2");
  assert.ok(renewed.expires_at >= before, "renew should extend the lease expiry");
  assert.match(renewed.heartbeat_at, /^\d{4}-\d{2}-\d{2}T/);

  await lock.release();
  assert.equal(db.leases.has(LEASE_KEY), false, "release must delete this owner's lease");
  assert.equal(db.queries.some((sql) => DDL.test(sql)), false, `unexpected DDL: ${db.queries.join(" | ")}`);
});

test("a missing PostgreSQL lease table produces INSTANCE_LOCK_TABLE_MISSING and never attempts DDL", async () => {
  const db = createFakePostgres({ tableExists: false });
  await assert.rejects(
    () => acquireInstanceLock(db, { ownerId: "owner-3", ttlMs: 5000, heartbeatMs: 60000 }),
    (error) => {
      assert.equal(error.code, "INSTANCE_LOCK_TABLE_MISSING");
      assert.match(error.message, /application_instance_leases/);
      assert.match(error.message, /migrations/i);
      return true;
    }
  );
  assert.equal(db.queries.some((sql) => DDL.test(sql)), false, `unexpected DDL: ${db.queries.join(" | ")}`);
  assert.equal(db.queries.length, 1, "only the read-only existence check should run");
  assert.match(db.queries[0], /^SELECT 1 FROM application_instance_leases LIMIT 0$/);
});

test("SQLite ensureTable initialization continues to work", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "m37-instance-lock-sqlite-"));
  process.env.NODE_ENV = "test";
  process.env.DEPLOYMENT_ENV = "test";
  process.env.DB_FILE = path.join(root, "default.sqlite");
  process.env.ENV_FILE = path.join(root, "absent.env");
  const database = require("../db");
  const raw = database.createDatabase(path.join(root, "lock.sqlite"));
  try {
    await raw.ready;
    await ensureTable(raw);
    const row = await database.allAsync(raw, "SELECT name FROM sqlite_master WHERE type='table' AND name='application_instance_leases'");
    assert.equal(row.length, 1, "SQLite ensureTable must create the lease table");
    await ensureTable(raw);
    const lock = await acquireInstanceLock(raw, { ownerId: "sqlite-owner", ttlMs: 5000, heartbeatMs: 60000 });
    assert.equal(lock.ownerId, "sqlite-owner");
    await lock.release();
  } finally {
    await raw.closeAsync().catch(() => {});
    await database.closeAsync().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
