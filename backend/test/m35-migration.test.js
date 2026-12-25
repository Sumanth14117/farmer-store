const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "m35-migration-"));
process.env.NODE_ENV = "test";
process.env.DEPLOYMENT_ENV = "test";
process.env.DB_FILE = path.join(root, "default.sqlite");
process.env.ENV_FILE = path.join(root, "absent.env");

const database = require("../db");
const { all, run } = require("../sqlite");

test.after(async () => {
  await database.closeAsync().catch(() => {});
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test("migration 30 upgrades an existing database without the Google MFA columns and is repeatable", async () => {
  const file = path.join(root, "upgrade.sqlite");
  let db = database.createDatabase(file);
  await db.ready;
  await run(db, "DROP INDEX IF EXISTS idx_sessions_mfa_completion");
  await run(db, "ALTER TABLE sessions DROP COLUMN mfa_completed_at");
  await run(db, "ALTER TABLE mfa_challenges DROP COLUMN purpose");
  await run(db, "ALTER TABLE mfa_challenges DROP COLUMN context_hash");
  await run(db, "ALTER TABLE mfa_challenges DROP COLUMN binding_hash");
  await run(db, "DELETE FROM schema_migrations WHERE version=30");
  await db.closeAsync();

  db = database.createDatabase(file);
  await db.ready;
  // Later migrations may be added independently of this migration's contract.
  assert.equal((await all(db, "SELECT COUNT(*) AS count FROM schema_migrations WHERE version=30"))[0].count, 1);
  assert.equal((await all(db, "SELECT COUNT(*) AS count FROM schema_migrations WHERE version=35"))[0].count, 1);
  const sessions = (await all(db, "PRAGMA table_info(sessions)")).map(c => c.name);
  const challenges = (await all(db, "PRAGMA table_info(mfa_challenges)")).map(c => c.name);
  assert.ok(sessions.includes("mfa_completed_at"));
  for (const column of ["purpose", "context_hash", "binding_hash"]) assert.ok(challenges.includes(column));
  await db.closeAsync();

  // Reopening a migrated database must not attempt the additive migration again.
  db = database.createDatabase(file);
  await db.ready;
  assert.equal((await all(db, "SELECT COUNT(*) AS count FROM schema_migrations WHERE version=30"))[0].count, 1);
  await db.closeAsync();
});
