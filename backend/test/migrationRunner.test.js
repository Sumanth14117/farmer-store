"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const crypto = require("node:crypto");
const { loadMigrations, runPostgresMigrations } = require("../postgres/migrationRunner");

function makeTempMigrationDir(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fs-mig-"));
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), content, "utf8");
  }
  return dir;
}

test("loadMigrations discovers and sorts SQL files by version", () => {
  const dir = makeTempMigrationDir({
    "0002_second.sql": "SELECT 2;",
    "0001_first.sql": "SELECT 1;",
    "0010_tenth.sql": "SELECT 10;",
  });
  const migrations = loadMigrations(dir);
  assert.equal(migrations.length, 3);
  assert.deepEqual(migrations.map((m) => m.version), [1, 2, 10]);
  assert.equal(migrations[0].name, "0001_first");
  assert.equal(migrations[0].file, "0001_first.sql");
  // cleanup
  fs.rmSync(dir, { recursive: true, force: true });
});

test("loadMigrations computes sha256 checksums", () => {
  const sql = "SELECT 42;";
  const dir = makeTempMigrationDir({ "0001_a.sql": sql });
  const migrations = loadMigrations(dir);
  const expected = crypto.createHash("sha256").update(sql, "utf8").digest("hex");
  assert.equal(migrations[0].checksum, expected);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("loadMigrations rejects duplicate versions", () => {
  const dir = makeTempMigrationDir({
    "0001_a.sql": "SELECT 1;",
    "0001_b.sql": "SELECT 2;",
  });
  assert.throws(
    () => loadMigrations(dir),
    (err) => err.code === "MIGRATION_VERSION_DUPLICATE"
  );
  fs.rmSync(dir, { recursive: true, force: true });
});

test("loadMigrations rejects non-numeric filenames", () => {
  const dir = makeTempMigrationDir({ "abc.sql": "SELECT 1;" });
  assert.throws(
    () => loadMigrations(dir),
    (err) => err.code === "MIGRATION_NAME_INVALID"
  );
  fs.rmSync(dir, { recursive: true, force: true });
});

test("loadMigrations throws on unreadable directory", () => {
  assert.throws(
    () => loadMigrations("/no/such/dir/xyz"),
    (err) => err.code === "MIGRATION_DIRECTORY_UNREADABLE"
  );
});

function createFakeMigrationInfra() {
  const applied = new Map();
  const client = {
    queries: [],
    async query(sql, params) {
      this.queries.push({ sql: String(sql), params });
      const s = String(sql).trim().toLowerCase();
      if (s.startsWith("select pg_try_advisory_lock")) {
        return { rows: [{ acquired: true }] };
      }
      if (s === "begin" || s === "commit" || s.startsWith("rollback")) {
        return { rows: [] };
      }
      if (s.startsWith("create table if not exists")) {
        return { rows: [] };
      }
      if (s.startsWith('select "version"') || s.startsWith("select \"version\"")) {
        const rows = [...applied.values()].map((v) => ({
          version: v.version,
          name: v.name,
          checksum: v.checksum,
        }));
        rows.sort((a, b) => a.version - b.version);
        return { rows };
      }
      if (s.startsWith("insert into")) {
        applied.set(params[0], { version: params[0], name: params[1], checksum: params[2] });
        return { rows: [] };
      }
      // migration SQL or unlock
      return { rows: [] };
    },
    release() {},
  };
  const pool = {
    async connect() {
      return client;
    },
    async end() {},
  };
  return { pool, client, applied };
}

test("runPostgresMigrations applies new migrations and tracks them", async () => {
  const dir = makeTempMigrationDir({
    "0001_first.sql": "CREATE TABLE t (id int);",
    "0002_second.sql": "CREATE INDEX i ON t(id);",
  });
  const infra = createFakeMigrationInfra();
  const result = await runPostgresMigrations({ migrationsDir: dir, pool: infra.pool });
  assert.equal(result.total, 2);
  assert.equal(result.applied.length, 2);
  assert.equal(result.alreadyApplied.length, 0);
  assert.equal(infra.applied.size, 2);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("runPostgresMigrations skips already-applied migrations (idempotent)", async () => {
  const dir = makeTempMigrationDir({ "0001_first.sql": "CREATE TABLE t (id int);" });
  const infra = createFakeMigrationInfra();
  await runPostgresMigrations({ migrationsDir: dir, pool: infra.pool });
  const result2 = await runPostgresMigrations({ migrationsDir: dir, pool: infra.pool });
  assert.equal(result2.applied.length, 0);
  assert.equal(result2.alreadyApplied.length, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("runPostgresMigrations detects checksum mismatch", async () => {
  const dir = makeTempMigrationDir({ "0001_first.sql": "CREATE TABLE t (id int);" });
  const infra = createFakeMigrationInfra();
  await runPostgresMigrations({ migrationsDir: dir, pool: infra.pool });
  // tamper the file
  fs.writeFileSync(path.join(dir, "0001_first.sql"), "CREATE TABLE t2 (id int);", "utf8");
  await assert.rejects(
    runPostgresMigrations({ migrationsDir: dir, pool: infra.pool }),
    (err) => err.code === "MIGRATION_CHECKSUM_MISMATCH"
  );
  fs.rmSync(dir, { recursive: true, force: true });
});

test("runPostgresMigrations reports lock not acquired", async () => {
  const dir = makeTempMigrationDir({ "0001_first.sql": "SELECT 1;" });
  const client = {
    async query(sql) {
      const s = String(sql).trim().toLowerCase();
      if (s.startsWith("select pg_try_advisory_lock")) {
        return { rows: [{ acquired: false }] };
      }
      return { rows: [] };
    },
    release() {},
  };
  const pool = { async connect() { return client; }, async end() {} };
  await assert.rejects(
    runPostgresMigrations({ migrationsDir: dir, pool }),
    (err) => err.code === "MIGRATION_LOCK_NOT_ACQUIRED"
  );
  fs.rmSync(dir, { recursive: true, force: true });
});
