"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "d1-sqlite-"));
Object.assign(process.env, {
  NODE_ENV: "test",
  DEPLOYMENT_ENV: "test",
  M3_TEST_SECURITY_BYPASS: "false",
  JWT_SECRET: "d1-sqlite-test-secret-not-real-1234567890",
  MFA_ENCRYPTION_KEY: "ab".repeat(32),
  OAUTH_FLOW_ENCRYPTION_KEY: "cd".repeat(32),
  DB_FILE: path.join(root, "durable.sqlite"),
  ENV_FILE: path.join(root, "absent.env"),
});

const database = require("../db");
const { get, run } = require("../sqlite");

test("d1-sqlite: new database enables WAL mode", async (t) => {
  const db = database.createDatabase(process.env.DB_FILE);
  await db.ready;
  t.after(async () => { await db.closeAsync().catch(() => {}); });
  const row = await get(db, "PRAGMA journal_mode");
  assert.equal(String(row.journal_mode).toLowerCase(), "wal");
});

test("d1-sqlite: foreign keys are enforced", async (t) => {
  const db = database.createDatabase(process.env.DB_FILE);
  await db.ready;
  t.after(async () => { await db.closeAsync().catch(() => {}); });
  await assert.rejects(run(db, "INSERT INTO product_images(product_id,storage_key,mime_type,file_size) VALUES(999999,'x.jpg','image/jpeg',1)"), /FOREIGN KEY/);
});

test("d1-sqlite: data persists across reopen", async (t) => {
  const db = database.createDatabase(process.env.DB_FILE);
  await db.ready;
  await run(db, "CREATE TABLE IF NOT EXISTS d1_probe (v TEXT)");
  await run(db, "INSERT INTO d1_probe (v) VALUES (?)", ["persisted"]);
  await db.closeAsync();
  const db2 = database.createDatabase(process.env.DB_FILE);
  await db2.ready;
  t.after(async () => { await db2.closeAsync().catch(() => {}); });
  const row = await get(db2, "SELECT v FROM d1_probe");
  assert.equal(row.v, "persisted");
});

test.after(async () => {
  await database.closeAsync().catch(() => {});
  fs.rmSync(root, { recursive: true, force: true });
});