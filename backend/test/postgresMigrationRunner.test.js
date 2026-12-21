"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const { test } = require("node:test");

const {
  runPostgresMigrations,
  loadMigrations,
  DEFAULT_MIGRATIONS_DIR,
} = require("../postgres/migrationRunner");

const MIGRATIONS_DIR = path.join(__dirname, "..", "postgres", "migrations");

function createFakePool(options = {}) {
  const applied = (options.applied || []).map((row) => ({ ...row }));
  const queries = [];
  let released = false;
  let connectCalls = 0;
  const lockAcquired = options.lockAcquired !== false;

  const client = {
    async query(sql, params) {
      queries.push({ sql: String(sql), params });
      const normalized = String(sql).trim().toUpperCase();

      if (normalized.includes("PG_TRY_ADVISORY_LOCK")) {
        return { rows: [{ acquired: lockAcquired }] };
      }
      if (normalized === "BEGIN" || normalized === "COMMIT" || normalized === "ROLLBACK") {
        return { rows: [] };
      }
      if (normalized.startsWith('CREATE TABLE IF NOT EXISTS "POSTGRES_SCHEMA_MIGRATIONS"')) {
        return { rows: [] };
      }
      if (normalized.startsWith('SELECT "VERSION", "NAME", "CHECKSUM"')) {
        return { rows: applied };
      }
      if (normalized.startsWith('INSERT INTO "POSTGRES_SCHEMA_MIGRATIONS"')) {
        applied.push({
          version: params[0],
          name: params[1],
          checksum: params[2],
        });
        return { rows: [] };
      }
      if (options.failMigration && String(sql).includes(options.failMigration)) {
        throw new Error("simulated migration failure");
      }
      return { rows: [] };
    },
    release() {
      released = true;
    },
  };

  const pool = {
    async connect() {
      connectCalls += 1;
      return client;
    },
  };

  return {
    pool,
    client,
    queries,
    applied,
    get released() {
      return released;
    },
    get connectCalls() {
      return connectCalls;
    },
  };
}

test("PostgreSQL migration runner applies pending migrations in order", async () => {
  const fake = createFakePool();
  const result = await runPostgresMigrations({
    pool: fake.pool,
    migrationsDir: MIGRATIONS_DIR,
  });

  assert.equal(result.total, 6);
  assert.equal(result.applied.length, 6);
  assert.equal(result.alreadyApplied.length, 0);
  assert.deepEqual(result.applied.map((item) => item.version), [1, 2, 3, 4, 5, 6]);
  assert.equal(fake.connectCalls, 1);
});

test("PostgreSQL migration runner reports already applied migrations", async () => {
  const migrations = loadMigrations(MIGRATIONS_DIR);
  const fake = createFakePool({
    applied: migrations.map((migration) => ({
      version: migration.version,
      name: migration.name,
      checksum: migration.checksum,
    })),
  });

  const result = await runPostgresMigrations({
    pool: fake.pool,
    migrationsDir: MIGRATIONS_DIR,
  });

  assert.equal(result.applied.length, 0);
  assert.equal(result.alreadyApplied.length, 6);
});

test("PostgreSQL migration runner rejects checksum mismatches", async () => {
  const migrations = loadMigrations(MIGRATIONS_DIR);
  const fake = createFakePool({
    applied: [
      {
        version: migrations[0].version,
        name: migrations[0].name,
        checksum: "not-the-original-checksum",
      },
      {
        version: migrations[1].version,
        name: migrations[1].name,
        checksum: migrations[1].checksum,
      },
    ],
  });

  await assert.rejects(
    () =>
      runPostgresMigrations({
        pool: fake.pool,
        migrationsDir: MIGRATIONS_DIR,
      }),
    (error) => error.code === "MIGRATION_CHECKSUM_MISMATCH"
  );
});

test("PostgreSQL migration runner rolls back and releases on failure", async () => {
  const fake = createFakePool({
    failMigration: 'CREATE TABLE "admin_activity_events"',
  });

  await assert.rejects(
    () =>
      runPostgresMigrations({
        pool: fake.pool,
        migrationsDir: MIGRATIONS_DIR,
      }),
    (error) => error.code === "MIGRATION_FAILED"
  );

  assert.equal(fake.released, true);
  assert.ok(fake.queries.some((entry) => entry.sql.trim().toUpperCase() === "ROLLBACK"));
  assert.ok(!fake.queries.some((entry) => entry.sql.toUpperCase().startsWith('INSERT INTO "POSTGRES_SCHEMA_MIGRATIONS"')));
});

test("PostgreSQL migration runner reports lock acquisition failure", async () => {
  const fake = createFakePool({ lockAcquired: false });

  await assert.rejects(
    () =>
      runPostgresMigrations({
        pool: fake.pool,
        migrationsDir: MIGRATIONS_DIR,
      }),
    (error) => error.code === "MIGRATION_LOCK_NOT_ACQUIRED"
  );

  assert.equal(fake.released, true);
});
