#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

async function main() {
  const source = process.env.RESTORE_FROM || process.argv[2];
  if (!source) throw fail("SOURCE_REQUIRED", "Provide backup path via RESTORE_FROM or first argument.");
  const sourcePath = path.resolve(source);
  if (!fs.existsSync(sourcePath)) throw fail("SOURCE_NOT_FOUND", `Backup file not found: ${sourcePath}`);

  const targetUrl = process.env.RESTORE_TARGET_DATABASE_URL;
  if (!targetUrl) throw fail("TARGET_REQUIRED", "Set RESTORE_TARGET_DATABASE_URL to a disposable/restore target database.");
  if (!/restore/i.test(targetUrl) && process.env.RESTORE_TARGET_CONFIRM !== "yes") {
    throw fail("TARGET_NOT_CONFIRMED", "Refusing to restore into a database whose name does not contain 'restore'; set RESTORE_TARGET_CONFIRM=yes to override.");
  }

  const input = fs.readFileSync(sourcePath);
  const dockerContainer = process.env.DOCKER_POSTGRES_CONTAINER;
  const command = dockerContainer ? "docker" : (process.env.PSQL_BIN || "psql");
  const args = dockerContainer
    ? ["exec", "-i", dockerContainer, "psql", "--dbname", targetUrl, "--set", "ON_ERROR_STOP=1"]
    : ["--dbname", targetUrl, "--set", "ON_ERROR_STOP=1"];
  const result = spawnSync(command, args, {
    input,
    encoding: "utf8",
    timeout: 600000,
    maxBuffer: 1024 * 1024 * 512,
  });

  if (result.error) throw fail("PSQL_UNAVAILABLE", "psql is unavailable; install PostgreSQL client tools or set PSQL_BIN.");
  if (result.status !== 0) throw fail("RESTORE_FAILED", (result.stderr || result.stdout || "restore failed").trim());

  console.log(`Restored ${sourcePath} into target database.`);
  if (result.stdout) process.stdout.write(result.stdout);
}

if (require.main === module) {
  main().then(() => { process.exitCode = 0; }).catch((error) => {
    console.error(error && error.code ? `${error.code}: ${error.message}` : error?.message || error);
    process.exitCode = 1;
  });
}

module.exports = { main };