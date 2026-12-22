"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const sqlite3 = require("sqlite3");

const backendRoot = path.join(__dirname, "..");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "d1-backup-"));
const backupDir = path.join(root, "backups");

function openDatabase(file, mode) {
  return new Promise((resolve, reject) => {
    const db = new sqlite3.Database(file, mode, (error) => (error ? reject(error) : resolve(db)));
  });
}

function runSql(db, sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, (error) => (error ? reject(error) : resolve()));
  });
}

function getRow(db, sql) {
  return new Promise((resolve, reject) => {
    db.get(sql, (error, row) => (error ? reject(error) : resolve(row)));
  });
}

function closeDatabase(db) {
  return new Promise((resolve, reject) => {
    db.close((error) => (error ? reject(error) : resolve()));
  });
}

test("d1-backup: creates and verifies a backup", async () => {
  const sourceDb = path.join(root, "source.sqlite");
  const source = await openDatabase(sourceDb, sqlite3.OPEN_READWRITE | sqlite3.OPEN_CREATE);
  try {
    await runSql(source, "CREATE TABLE backup_probe (id INTEGER PRIMARY KEY, label TEXT NOT NULL)");
    await runSql(source, "INSERT INTO backup_probe (id, label) VALUES (1, 'backup-integrity-marker')");
  } finally {
    await closeDatabase(source);
  }

  const env = {
    ...process.env,
    NODE_ENV: "test",
    // Never read a developer's backend/.env; keep this child process self-contained.
    ENV_FILE: path.join(root, "ci-absent.env"),
    // Clearly test-only value meeting the production length check. Not a real secret.
    JWT_SECRET: "d1-backup-test-only-jwt-secret-not-for-production-00000000000000000000",
    DB_FILE: sourceDb,
    BACKUP_DIR: backupDir,
    BACKUP_RETENTION_DAYS: "0",
  };
  const r = spawnSync(process.execPath, ["scripts/backup-sqlite.cjs"], {
    cwd: backendRoot,
    env,
    encoding: "utf8",
    timeout: 30000,
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Backup created:/);
  assert.match(r.stdout, /Integrity check: ok/);
  const files = fs.readdirSync(backupDir).filter((f) => f.endsWith(".sqlite"));
  assert.equal(files.length, 1, "one backup file was created");
  const backupFile = path.join(backupDir, files[0]);
  assert.ok(fs.statSync(backupFile).size > 0, "backup file is not empty");

  const backup = await openDatabase(backupFile, sqlite3.OPEN_READONLY);
  try {
    const integrity = await getRow(backup, "PRAGMA integrity_check");
    assert.equal(Object.values(integrity)[0], "ok", "backup passes SQLite integrity_check");
    const marker = await getRow(backup, "SELECT label FROM backup_probe WHERE id = 1");
    assert.equal(marker?.label, "backup-integrity-marker", "backup contains the source data");
  } finally {
    await closeDatabase(backup);
  }
});

test.after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});
