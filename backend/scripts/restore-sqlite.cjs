#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const sqlite3 = require("sqlite3");

function fail(code, message) { const e = new Error(message); e.code = code; throw e; }
async function get(db, sql, params = []) {
  return new Promise((resolve, reject) => db.get(sql, params, (err, row) => err ? reject(err) : resolve(row)));
}

async function main() {
  const source = process.env.RESTORE_FROM || process.argv[2];
  if (!source) fail("SOURCE_REQUIRED", "Provide backup path via RESTORE_FROM env or first argument.");
  const srcPath = path.resolve(source);
  if (!fs.existsSync(srcPath)) fail("SOURCE_NOT_FOUND", `Backup file not found: ${srcPath}`);

  // Verify integrity first.
  const vdb = new sqlite3.Database(srcPath, sqlite3.OPEN_READONLY);
  try {
    const row = await get(vdb, "PRAGMA integrity_check");
    const result = row ? Object.values(row)[0] : null;
    if (String(result).toLowerCase() !== "ok") fail("INTEGRITY_FAILED", `Backup integrity check failed: ${result}`);
  } finally {
    await new Promise((resolve) => vdb.close(() => resolve()));
  }
  console.log("Backup integrity check: ok");

  // Restore into a separate target directory first (never overwrite the live DB directly).
  const targetDir = process.env.RESTORE_TARGET_DIR
    ? path.resolve(process.env.RESTORE_TARGET_DIR)
    : path.join(process.cwd(), "restore-verify");
  fs.mkdirSync(targetDir, { recursive: true });
  const targetFile = path.join(targetDir, `restored-${Date.now()}.sqlite`);
  fs.copyFileSync(srcPath, targetFile);
  // Also copy WAL/SHM if present.
  for (const suffix of ["-wal", "-shm"]) {
    const sidecar = srcPath + suffix;
    if (fs.existsSync(sidecar)) fs.copyFileSync(sidecar, targetFile + suffix);
  }

  // Verify restored DB opens and has expected tables.
  const rdb = new sqlite3.Database(targetFile, sqlite3.OPEN_READONLY);
  try {
    const row = await get(rdb, "PRAGMA integrity_check");
    const result = row ? Object.values(row)[0] : null;
    if (String(result).toLowerCase() !== "ok") fail("RESTORED_INTEGRITY_FAILED", `Restored DB integrity check failed: ${result}`);
    const tables = await new Promise((resolve, reject) => rdb.all("SELECT name FROM sqlite_master WHERE type='table'", [], (err, rows) => err ? reject(err) : resolve(rows)));
    console.log(`Restored DB opened successfully. Tables: ${tables.length}`);
  } finally {
    await new Promise((resolve) => rdb.close(() => resolve()));
  }

  console.log(`Restored copy written to: ${targetFile}`);
  console.log("To complete a real restore: stop the application, replace DB_FILE with this file (and its -wal/-shm sidecars), then restart and run /health.");
}

if (require.main === module) {
  main().then(() => { process.exitCode = 0; }).catch((e) => {
    console.error(e && e.code ? `${e.code}: ${e.message}` : e?.message || e);
    process.exitCode = 1;
  });
}
module.exports = { main };
