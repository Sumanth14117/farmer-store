#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const sqlite3 = require("sqlite3");

const config = require("../config");

function fail(code, message) {
  const e = new Error(message); e.code = code; throw e;
}

async function run(db, sql, params = []) {
  return new Promise((resolve, reject) => db.run(sql, params, function (err) { err ? reject(err) : resolve({ changes: this.changes, lastID: this.lastID }); }));
}
async function get(db, sql, params = []) {
  return new Promise((resolve, reject) => db.get(sql, params, (err, row) => err ? reject(err) : resolve(row)));
}
async function all(db, sql, params = []) {
  return new Promise((resolve, reject) => db.all(sql, params, (err, rows) => err ? reject(err) : resolve(rows)));
}

async function main() {
  const dbFile = config.databaseFile;
  if (!fs.existsSync(dbFile)) fail("DB_NOT_FOUND", `Database file not found: ${dbFile}`);

  const backupDir = process.env.BACKUP_DIR ? path.resolve(process.env.BACKUP_DIR) : path.resolve(path.dirname(dbFile), "backups");
  fs.mkdirSync(backupDir, { recursive: true });

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupFile = path.join(backupDir, `farmer-store-${stamp}.sqlite`);
  if (fs.existsSync(backupFile)) fail("EXISTS", `Backup already exists: ${backupFile}`);

  const db = new sqlite3.Database(dbFile, sqlite3.OPEN_READONLY);
  db.configure("busyTimeout", 5000);
  try {
    // VACUUM INTO produces a consistent snapshot (WAL-safe).
    await run(db, `VACUUM INTO ?`, [backupFile]);
  } finally {
    await new Promise((resolve) => db.close(() => resolve()));
  }

  // Verify integrity.
  const vdb = new sqlite3.Database(backupFile, sqlite3.OPEN_READONLY);
  try {
    const row = await get(vdb, "PRAGMA integrity_check");
    const result = row ? Object.values(row)[0] : null;
    if (String(result).toLowerCase() !== "ok") {
      throw new Error(`Backup integrity check failed: ${result}`);
    }
  } finally {
    await new Promise((resolve) => vdb.close(() => resolve()));
  }

  console.log(`Backup created: ${backupFile}`);
  console.log("Integrity check: ok");

  // Retention.
  const retentionDays = Number(process.env.BACKUP_RETENTION_DAYS || 0);
  if (retentionDays > 0) {
    const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
    for (const entry of fs.readdirSync(backupDir)) {
      if (!/^farmer-store-.*\.sqlite$/.test(entry)) continue;
      const full = path.join(backupDir, entry);
      const stat = fs.statSync(full);
      if (stat.mtimeMs < cutoff) {
        fs.unlinkSync(full);
        console.log(`Removed old backup: ${full}`);
      }
    }
  }
}

if (require.main === module) {
  main().then(() => { process.exitCode = 0; }).catch((e) => {
    console.error(e && e.code ? `${e.code}: ${e.message}` : e?.message || e);
    process.exitCode = 1;
  });
}
module.exports = { main };
