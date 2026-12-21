#!/usr/bin/env node
"use strict";

// Production-safe first-administrator bootstrap for Farmer Store 2.0.
//
// Controlled operational script. NOT mounted on HTTP. Creates exactly one
// verified administrator in the configured primary database and becomes unusable
// once any administrator exists.
//
// Required environment variables (remove BOOTSTRAP_ADMIN_TOKEN after success):
//   BOOTSTRAP_ADMIN_TOKEN            - high-entropy one-time secret (>= 32 chars)
//   BOOTSTRAP_ADMIN_NAME            - administrator display name
//   BOOTSTRAP_ADMIN_EMAIL           - administrator email
//   BOOTSTRAP_ADMIN_ALLOWED_DB_ROOT - trusted approved directory for the DB file
//                                     (required in production; e.g. /data or /data/db)
//
// Password is NEVER read from an environment variable or command argument. It is
// entered through a hidden interactive prompt, or via BOOTSTRAP_ADMIN_PASSWORD_STDIN=1
// with the password supplied on stdin (for controlled automation).
//
// The database must already have been migrated by starting the application once.

const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const sqlite3 = require("sqlite3");

const bootstrap = require("./bootstrap-first-admin");
const config = require("../config");
const { get, run, all } = require("../sqlite");

const TOKEN_MIN_LENGTH = 32;

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  throw error;
}

function readRequiredEnv(name) {
  const value = process.env[name];
  if (typeof value !== "string" || value.trim() === "") {
    fail("MISSING_CONFIG", `${name} is required for production bootstrap.`);
  }
  return value.trim();
}

function validateToken(token) {
  if (token.length < TOKEN_MIN_LENGTH) {
    fail("WEAK_TOKEN", `BOOTSTRAP_ADMIN_TOKEN must be at least ${TOKEN_MIN_LENGTH} characters.`);
  }
}

function canonicalizePath(value) {
  const resolved = path.resolve(value);
  if (!fs.existsSync(resolved)) return resolved;
  try { return fs.realpathSync(resolved); } catch { return resolved; }
}

function canonicalParentPath(value) {
  const resolved = path.resolve(value);
  const parent = path.dirname(resolved);
  const base = path.basename(resolved);
  if (!fs.existsSync(parent)) return resolved;
  try { return path.join(fs.realpathSync(parent), base); } catch { return resolved; }
}

function isWithinRoot(candidate, root) {
  const c = path.resolve(candidate).toLowerCase();
  const r = path.resolve(root).toLowerCase();
  const rel = path.relative(r, c);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function resolveApprovedRoot() {
  const envRoot = process.env.BOOTSTRAP_ADMIN_ALLOWED_DB_ROOT;
  if (typeof envRoot === "string" && envRoot.trim() !== "") {
    const resolved = path.resolve(envRoot.trim());
    if (!fs.existsSync(resolved)) fail("APPROVED_ROOT_NOT_FOUND", `Approved database root does not exist: ${resolved}`);
    try { return fs.realpathSync(resolved); } catch { return resolved; }
  }
  if (config.isProduction) {
    fail("APPROVED_ROOT_REQUIRED", "BOOTSTRAP_ADMIN_ALLOWED_DB_ROOT must be set to the trusted persistent database directory in production.");
  }
  // Development/test fallback only.
  return path.resolve(__dirname, "..", "data");
}

function validateDatabaseTarget(databaseFile, approvedRoot) {
  if (typeof databaseFile !== "string" || !databaseFile.trim()) {
    fail("DATABASE_REQUIRED", "No configured database path was found.");
  }
  if (!path.isAbsolute(databaseFile)) {
    fail("DATABASE_PATH", "DB_FILE must be an absolute path in production.");
  }
  const canonical = fs.existsSync(databaseFile) ? canonicalizePath(databaseFile) : canonicalParentPath(databaseFile);
  if (!fs.existsSync(databaseFile)) {
    fail("DATABASE_NOT_FOUND", `The production database does not exist: ${databaseFile}. Start the application once so migrations complete.`);
  }
  if (!isWithinRoot(canonical, approvedRoot)) {
    fail("DATABASE_NOT_APPROVED", `The database path is outside the approved root. Database: ${canonical}. Approved root: ${approvedRoot}.`);
  }
  // Reject symlinks that escape: canonical must still be within root (already checked via realpath).
  return canonical;
}

async function promptLine(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try { return await rl.question(question); } finally { rl.close(); }
}

function promptHidden(question) {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    const stdout = process.stdout;
    if (!stdin.isTTY) {
      reject(fail("INTERACTIVE_REQUIRED", "This utility requires an interactive terminal for hidden password input, or BOOTSTRAP_ADMIN_PASSWORD_STDIN=1 for controlled automation."));
      return;
    }
    let value = "";
    let finished = false;
    const cleanup = () => {
      stdin.removeListener("data", onData);
      try { stdin.setRawMode(false); } catch {}
      stdin.pause();
    };
    const finish = (callback, result) => {
      if (finished) return;
      finished = true;
      cleanup();
      stdout.write("\n");
      callback(result);
    };
    const onData = (chunk) => {
      for (const character of String(chunk)) {
        if (character === "\u0003") { finish(reject, fail("CANCELLED", "Cancelled by the operator.")); return; }
        if (character === "\r" || character === "\n") { finish(resolve, value); return; }
        if (character === "\u007f" || character === "\b") { if (value.length) value = value.slice(0, -1); continue; }
        if (character >= " ") value += character;
      }
    };
    stdout.write(question);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    stdin.on("data", onData);
  });
}

async function readPasswordFromStdin() {
  return new Promise((resolve, reject) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => { data += chunk; });
    process.stdin.on("end", () => {
      const lines = data.split(/\r?\n/);
      resolve(lines);
    });
    process.stdin.on("error", reject);
    process.stdin.resume();
  });
}

async function main() {
  if (process.env.BOOTSTRAP_ADMIN_PASSWORD) {
    fail("INSECURE_ENV_PASSWORD", "BOOTSTRAP_ADMIN_PASSWORD is disabled. Unset it and enter the password through the hidden prompt or BOOTSTRAP_ADMIN_PASSWORD_STDIN=1.");
  }

  // Fail closed if not production.
  if (!config.isProduction) {
    fail("PRODUCTION_ONLY", "This script is intended for production deployments only.");
  }
  if (config.testSecurityBypass) {
    fail("BYPASS_REFUSED", "Refusing while M3_TEST_SECURITY_BYPASS is enabled.");
  }

  const token = readRequiredEnv("BOOTSTRAP_ADMIN_TOKEN");
  validateToken(token);
  const name = readRequiredEnv("BOOTSTRAP_ADMIN_NAME");
  const email = readRequiredEnv("BOOTSTRAP_ADMIN_EMAIL");

  const approvedRoot = resolveApprovedRoot();
  const databaseFile = config.databaseFile;
  const canonicalDb = validateDatabaseTarget(databaseFile, approvedRoot);

  const db = new sqlite3.Database(canonicalDb, sqlite3.OPEN_READWRITE);
  db.configure("busyTimeout", 5000);
  db.closeAsync = () => new Promise((resolve, reject) => db.close((err) => (err ? reject(err) : resolve())));
  try {
    await run(db, "PRAGMA foreign_keys = ON");
    await run(db, "PRAGMA recursive_triggers = ON");
    await bootstrap.verifySchema(db);
    await bootstrap.assertNoAdmin(db);

    // Identify environment and target before any write.
    console.log("Farmer Store production administrator bootstrap");
    console.log(`Environment: ${config.deploymentEnv} (NODE_ENV=${config.nodeEnv})`);
    console.log(`Approved database root: ${approvedRoot}`);
    console.log(`Target database: ${canonicalDb}`);
    console.log("No administrator exists. This run will create exactly one production administrator.");

    const stdinMode = process.env.BOOTSTRAP_ADMIN_PASSWORD_STDIN === "1";
    let confirmation;
    let password;
    let repeated;
    if (stdinMode) {
      const lines = await readPasswordFromStdin();
      // Protocol: line1 confirmation path, line2 password, line3 repeat (optional)
      const nonEmpty = lines; // keep raw lines including empties for password (password could be empty? no, validated)
      // Find first non-empty for confirmation? We require exact first line.
      confirmation = (lines[0] || "").trim();
      password = lines[1] || "";
      repeated = lines.length > 2 ? (lines[2] || "") : password;
    } else {
      if (!process.stdin.isTTY) {
        fail("INTERACTIVE_REQUIRED", "This utility requires an interactive terminal, or BOOTSTRAP_ADMIN_PASSWORD_STDIN=1 for controlled automation.");
      }
      confirmation = await promptLine("Type the full target database path to confirm: ");
      password = await promptHidden("Administrator password (minimum 15 characters, input hidden): ");
      repeated = await promptHidden("Repeat administrator password: ");
    }

    if (path.resolve(confirmation.trim()).toLowerCase() !== canonicalDb.toLowerCase()) {
      fail("CONFIRMATION_MISMATCH", "The database confirmation did not match the target. Nothing was changed.");
    }
    if (password !== repeated) {
      fail("PASSWORD_MISMATCH", "The passwords did not match. Nothing was changed.");
    }

    const result = await bootstrap.createFirstAdmin({
      db,
      name,
      email,
      password,
      recordAudit: async (d, payload) => {
        const SE = require("../securityEvents");
        return SE.recordSecurityEvent(d, { ...payload, metadata: { ...(payload.metadata || {}), method: "production_bootstrap" } });
      },
    });

    const safe = bootstrap.publicResult(result);
    console.log(`Administrator created: id=${safe.userId} email=${safe.email} role=${safe.role}`);
    console.log("Remove BOOTSTRAP_ADMIN_TOKEN and BOOTSTRAP_ADMIN_ALLOWED_DB_ROOT awareness: unset BOOTSTRAP_ADMIN_TOKEN now.");
    console.log("No password, hash, MFA secret, recovery code or session token was printed.");
  } finally {
    await db.closeAsync().catch(() => {});
  }
}

if (require.main === module) {
  main().then(() => { process.exitCode = 0; })
    .catch((error) => {
      if (error && error.code) console.error(`Bootstrap refused (${error.code}): ${error.message}`);
      else console.error("Bootstrap did not complete:", error?.message || error);
      process.exitCode = 1;
    });
}

module.exports = {
  main,
  validateDatabaseTarget,
  resolveApprovedRoot,
  canonicalizePath,
  canonicalParentPath,
  isWithinRoot,
};