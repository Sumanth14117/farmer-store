#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const sqlite3 = require("sqlite3");
const { backfillCatalogueLinks } = require("../catalogueAssociation");

function databasePath() {
  const configured = process.env.DB_FILE || path.join(__dirname, "..", "db.sqlite");
  return configured === ":memory:"
    ? configured
    : path.isAbsolute(configured)
      ? configured
      : path.resolve(__dirname, "..", configured);
}

function openReadOnly(filePath) {
  if (filePath === ":memory:") return Promise.reject(new Error("Dry-run needs an existing SQLite database file"));
  if (!fs.existsSync(filePath)) return Promise.reject(new Error(`Database file not found: ${filePath}`));
  const walPath = `${filePath}-wal`;
  if (fs.existsSync(walPath) && fs.statSync(walPath).size > 0) {
    return Promise.reject(new Error("The database has an uncheckpointed WAL file. Stop the app and checkpoint the database before dry-run."));
  }
  // immutable=1 opens the existing main database without creating or writing
  // journal, WAL or shared-memory sidecar files. It cannot run migrations or writes.
  const uri = `${pathToFileURL(filePath).href}?mode=ro&immutable=1`;
  return new Promise((resolve, reject) => {
    const connection = new sqlite3.Database(uri, sqlite3.OPEN_READONLY | sqlite3.OPEN_URI, (error) => {
      if (error) reject(error);
      else resolve(connection);
    });
  });
}

function closeDatabase(connection) {
  return new Promise((resolve, reject) => {
    connection.close((error) => error ? reject(error) : resolve());
  });
}

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  if (dryRun) {
    const connection = await openReadOnly(databasePath());
    try {
      const result = await backfillCatalogueLinks(connection, { dryRun: true });
      console.log(JSON.stringify(result, null, 2));
    } finally {
      await closeDatabase(connection);
    }
    return;
  }

  // Imports the normal application database only for a real backfill, where
  // migrations and the normal checkpointed connection are required.
  const database = require("../db");
  await database.ready;
  try {
    const result = await backfillCatalogueLinks(database, { dryRun: false });
    console.log(JSON.stringify(result, null, 2));
  } finally {
    await database.closeAsync().catch(() => {});
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error?.message || error);
    process.exitCode = 1;
  });
}
