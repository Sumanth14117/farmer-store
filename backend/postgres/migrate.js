"use strict";

const { runPostgresMigrations } = require("./migrationRunner");

async function main() {
  try {
    const result = await runPostgresMigrations({ env: process.env, logger: console });
    // Avoid printing connection details or SQL; only migration names and counts.
    process.stdout.write(`${JSON.stringify({
      trackingTable: result.trackingTable,
      applied: result.applied.map((item) => item.name),
      alreadyApplied: result.alreadyApplied.map((item) => item.name),
      total: result.total,
    })}\n`);
  } catch (error) {
    process.stderr.write(`PostgreSQL migration failed: ${error.code || "UNKNOWN"}\n`);
    process.exitCode = 1;
  }
}

if (require.main === module) {
  main();
}

module.exports = { main };
