#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

function isBackupFile(entry) {
  return /^farmer-store-postgres-[A-Za-z0-9-]+\.sql$/.test(entry);
}

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

async function main() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw fail("DATABASE_URL_REQUIRED", "DATABASE_URL is required for PostgreSQL backup.");

  const backupDir = process.env.BACKUP_DIR ? path.resolve(process.env.BACKUP_DIR) : path.resolve(process.cwd(), "backups");
  fs.mkdirSync(backupDir, { recursive: true });

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupFile = path.join(backupDir, `farmer-store-postgres-${stamp}.sql`);
  if (fs.existsSync(backupFile)) throw fail("EXISTS", `Backup already exists: ${backupFile}`);

  const pgDumpArgs = [
    "--dbname", databaseUrl,
    "--no-owner",
    "--no-privileges",
    "--clean",
    "--if-exists",
  ];
  const dockerContainer = process.env.DOCKER_POSTGRES_CONTAINER;
  const command = dockerContainer ? "docker" : (process.env.PG_DUMP_BIN || "pg_dump");
  const args = dockerContainer ? ["exec", "-i", dockerContainer, "pg_dump", ...pgDumpArgs] : pgDumpArgs;
  const result = spawnSync(command, args, { encoding: null, timeout: 300000, maxBuffer: 1024 * 1024 * 512 });

  if (result.error) throw fail("PG_DUMP_UNAVAILABLE", "pg_dump is unavailable; install PostgreSQL client tools or set PG_DUMP_BIN.");
  if (result.status !== 0) {
    try { fs.unlinkSync(backupFile); } catch (_) {}
    throw fail("PG_DUMP_FAILED", (result.stderr ? result.stderr.toString("utf8") : result.stdout ? result.stdout.toString("utf8") : "pg_dump failed").trim());
  }
  if (!result.stdout || result.stdout.length === 0) {
    try { fs.unlinkSync(backupFile); } catch (_) {}
    throw fail("EMPTY_BACKUP", "PostgreSQL backup is empty.");
  }
  fs.writeFileSync(backupFile, result.stdout, { mode: 0o600 });
  const stat = fs.statSync(backupFile);

  console.log(`Backup created: ${backupFile}`);
  console.log(`Backup size: ${stat.size} bytes`);

  const retentionDays = Number(process.env.BACKUP_RETENTION_DAYS || 0);
  if (retentionDays > 0) {
    const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
    for (const entry of fs.readdirSync(backupDir)) {
      if (!isBackupFile(entry)) continue;
      const full = path.join(backupDir, entry);
      if (fs.statSync(full).mtimeMs < cutoff) {
        fs.unlinkSync(full);
        console.log(`Removed old backup: ${full}`);
      }
    }
  }
}

if (require.main === module) {
  main().then(() => { process.exitCode = 0; }).catch((error) => {
    console.error(error && error.code ? `${error.code}: ${error.message}` : error?.message || error);
    process.exitCode = 1;
  });
}

module.exports = { main, isBackupFile };