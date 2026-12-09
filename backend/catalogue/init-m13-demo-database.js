"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");

const DATA_ROOT = path.resolve(__dirname, "..", "data", "m13-demo");

function parseArgs(argv) {
  const parsed = { apply: false };
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--apply") parsed.apply = true;
    else if (argv[index] === "--database") {
      if (!argv[index + 1] || argv[index + 1].startsWith("--")) throw new Error("--database requires an absolute path");
      const suppliedPath = argv[++index];
      if (!path.isAbsolute(suppliedPath)) throw new Error("--database requires an absolute path");
      parsed.database = path.resolve(suppliedPath);
    } else throw new Error(`Unsupported argument: ${argv[index]}`);
  }
  if (!parsed.database || !path.isAbsolute(parsed.database)) throw new Error("Provide --database with an absolute M13 workspace path");
  const relative = path.relative(DATA_ROOT, parsed.database);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)
    || path.basename(parsed.database).toLowerCase() === "db.sqlite") {
    throw new Error(`Database must be a dedicated file beneath ${DATA_ROOT}`);
  }
  return parsed;
}

async function initializeDatabase({ database, apply = false }) {
  if (!apply) throw new Error("Database creation requires the explicit --apply flag");
  await fs.mkdir(path.dirname(database), { recursive: true });
  const realRoot = await fs.realpath(DATA_ROOT);
  const realParent = await fs.realpath(path.dirname(database));
  const relative = path.relative(realRoot, realParent);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error("Database parent resolves outside the isolated M13 data directory");
  }
  try {
    await fs.lstat(database);
    throw new Error("Refusing to overwrite an existing M13 database");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  process.env.DB_FILE = database;
  const db = require("../db");
  try {
    await db.ready;
    const [migration] = await require("../sqlite").all(db, "SELECT MAX(version) AS version FROM schema_migrations");
    if (Number(migration.version) < 38) throw new Error("M13 database initialization must reach migration 38 or newer");
    console.log(JSON.stringify({ database, migrationVersion: Number(migration.version) }, null, 2));
  } finally {
    await db.closeAsync();
  }
}

if (require.main === module) {
  try {
    const args = parseArgs(process.argv.slice(2));
    initializeDatabase(args).catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { initializeDatabase, parseArgs };
