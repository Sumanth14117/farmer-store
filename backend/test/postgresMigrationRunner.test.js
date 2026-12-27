"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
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

  assert.equal(result.total, 15);
  assert.equal(result.applied.length, 15);
  assert.equal(result.alreadyApplied.length, 0);
  assert.deepEqual(result.applied.map((item) => item.version), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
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
  assert.equal(result.alreadyApplied.length, 15);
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

test("PostgreSQL migration runner discovers migrations 0001-0015 in version order with valid SHA-256 checksums", () => {
  const migrations = loadMigrations(DEFAULT_MIGRATIONS_DIR);
  assert.equal(migrations.length, 15);
  assert.deepEqual(
    migrations.map((m) => m.version),
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]
  );
  for (const migration of migrations) {
    assert.match(migration.checksum, /^[a-f0-9]{64}$/);
  }
  assert.equal(migrations[8].name, "0009_sqlite_compatibility");
  assert.equal(migrations[9].name, "0010_compat_function_security");
});

test("PostgreSQL migration runner detects modified migration file content via checksum", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fs-pg-mig-tamper-"));
  try {
    const firstFile = path.join(tmpDir, "0001_init.sql");
    fs.writeFileSync(firstFile, "CREATE TABLE t (id integer PRIMARY KEY);\n", "utf8");
    const fake = createFakePool();

    const firstRun = await runPostgresMigrations({ pool: fake.pool, migrationsDir: tmpDir });
    assert.equal(firstRun.applied.length, 1);

    // Repeat execution is safe and idempotent.
    const secondRun = await runPostgresMigrations({ pool: fake.pool, migrationsDir: tmpDir });
    assert.equal(secondRun.applied.length, 0);
    assert.equal(secondRun.alreadyApplied.length, 1);

    // Modify file content after recording checksum -> must fail.
    fs.writeFileSync(firstFile, "CREATE TABLE t (id bigint PRIMARY KEY);\n", "utf8");
    await assert.rejects(
      () => runPostgresMigrations({ pool: fake.pool, migrationsDir: tmpDir }),
      (error) => error.code === "MIGRATION_CHECKSUM_MISMATCH"
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("PostgreSQL migration runner upgrades existing 0013 database by applying only migration 0014", async () => {
  const migrations = loadMigrations(MIGRATIONS_DIR);
  const existing = migrations.slice(0, 13).map((m) => ({
    version: m.version,
    name: m.name,
    checksum: m.checksum,
  }));
  const fake = createFakePool({ applied: existing });

  const result = await runPostgresMigrations({
    pool: fake.pool,
    migrationsDir: MIGRATIONS_DIR,
  });

  assert.equal(result.total, 15);
  assert.equal(result.alreadyApplied.length, 13);
  assert.equal(result.applied.length, 2);
  assert.deepEqual(result.applied.map((item) => item.version), [14, 15]);
  assert.equal(result.applied[0].name, "0014_google_mfa_step_up_purposes");
  assert.equal(result.applied[1].name, "0015_order_coupon_snapshot_no_update_condition");
});

test("PostgreSQL migration runner rejects name mismatch and duplicate versions", async () => {
  const migrations = loadMigrations(MIGRATIONS_DIR);
  const fake = createFakePool({
    applied: [
      {
        version: migrations[0].version,
        name: "0001_renamed_migration",
        checksum: migrations[0].checksum,
      },
    ],
  });
  await assert.rejects(
    () => runPostgresMigrations({ pool: fake.pool, migrationsDir: MIGRATIONS_DIR }),
    (error) => error.code === "MIGRATION_NAME_MISMATCH"
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fs-pg-mig-dup-"));
  try {
    fs.writeFileSync(path.join(tmpDir, "0001_a.sql"), "SELECT 1;\n", "utf8");
    fs.writeFileSync(path.join(tmpDir, "0001_b.sql"), "SELECT 2;\n", "utf8");
    assert.throws(
      () => loadMigrations(tmpDir),
      (error) => error.code === "MIGRATION_VERSION_DUPLICATE"
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
