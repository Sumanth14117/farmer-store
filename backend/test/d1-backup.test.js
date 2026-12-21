"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const backendRoot = path.join(__dirname, "..");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "d1-backup-"));
const backupDir = path.join(root, "backups");

test("d1-backup: creates and verifies a backup", () => {
  const env = {
    ...process.env,
    ENV_FILE: path.join(backendRoot, ".env"),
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
  assert.ok(files.length >= 1);
  // cleanup
  for (const f of files) fs.unlinkSync(path.join(backupDir, f));
});

test.after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});