#!/usr/bin/env node
"use strict";

// Local-only first-administrator bootstrap for Farmer Store 2.0.
//
// This utility is intentionally not mounted on the HTTP application. It uses the
// configured primary database, refuses to run against any other database, refuses
// once an administrator exists, and creates exactly one verified administrator.
// It never promotes or changes an existing customer or farmer.

const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline/promises");
const sqlite3 = require("sqlite3");

const PS = require("../passwordService");
const MFA = require("../mfaService");
const SE = require("../securityEvents");
const { all, get, run, transaction } = require("../sqlite");

const EXPECTED_PRIMARY_DATABASE = path.resolve(__dirname, "..", "data", "m13-demo", "farmer-store-demo.sqlite");
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const REQUIRED_USER_COLUMNS = [
  "id", "name", "email", "password", "password_hash", "role", "status", "is_admin",
  "email_verified", "email_verified_at", "password_changed_at",
  "mfa_enabled", "mfa_secret_ciphertext", "mfa_recovery_codes_json", "mfa_last_used_step",
];

class BootstrapError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "BootstrapError";
    this.code = code;
  }
}

function isSamePath(left, right) {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function resolveConfiguredDatabase(databaseFile) {
  // Mirror backend/db.js: relative configured paths are relative to backend/.
  return path.isAbsolute(databaseFile) ? path.resolve(databaseFile) : path.resolve(__dirname, "..", databaseFile);
}

function validateTarget({
  databaseFile,
  expectedDatabaseFile = EXPECTED_PRIMARY_DATABASE,
  isProduction = false,
  deploymentEnv = "development",
  nodeEnv = "development",
  testSecurityBypass = false,
} = {}) {
  if (isProduction || deploymentEnv === "production" || nodeEnv === "production") {
    throw new BootstrapError("PRODUCTION_REFUSED", "This utility is local-only and refuses production deployments.");
  }
  if (testSecurityBypass) {
    throw new BootstrapError("TEST_BYPASS_REFUSED", "Refusing while M3_TEST_SECURITY_BYPASS is enabled.");
  }
  if (typeof databaseFile !== "string" || !databaseFile.trim()) {
    throw new BootstrapError("DATABASE_REQUIRED", "No configured database path was found.");
  }
  if (!expectedDatabaseFile) {
    throw new BootstrapError("EXPECTED_DATABASE_REQUIRED", "An expected primary database path is required.");
  }
  const resolved = resolveConfiguredDatabase(databaseFile);
  const expected = path.resolve(expectedDatabaseFile);
  if (!isSamePath(resolved, expected)) {
    throw new BootstrapError("UNEXPECTED_DATABASE",
      `The configured database is not the expected primary database. Configured: ${resolved}. Expected: ${expected}.`);
  }
  if (!fs.existsSync(resolved)) {
    throw new BootstrapError("DATABASE_NOT_FOUND", `The expected primary database does not exist: ${resolved}`);
  }
  return resolved;
}

function openDatabase(databaseFile) {
  const db = new sqlite3.Database(databaseFile, sqlite3.OPEN_READWRITE);
  db.configure("busyTimeout", 5000);
  db.closeAsync = () => new Promise((resolve, reject) => db.close((error) => error ? reject(error) : resolve()));
  return db;
}

async function verifySchema(db) {
  const columns = new Set((await all(db, "PRAGMA table_info(users)")).map((row) => row.name));
  const missing = REQUIRED_USER_COLUMNS.filter((column) => !columns.has(column));
  if (missing.length) {
    throw new BootstrapError("SCHEMA_NOT_READY",
      `The users table is missing required columns: ${missing.join(", ")}. Start the application once so migrations complete; this utility never migrates.`);
  }
  const securityEvents = await get(db, "SELECT name FROM sqlite_master WHERE type='table' AND name='security_events'");
  if (!securityEvents) {
    throw new BootstrapError("SCHEMA_NOT_READY",
      "The security_events audit table is missing. Start the application once so migrations complete; this utility never migrates.");
  }
}

async function countAdmins(db) {
  const row = await get(db, "SELECT COUNT(*) AS count FROM users WHERE role='admin' OR is_admin=1");
  return Number(row?.count || 0);
}

async function assertNoAdmin(db) {
  if (await countAdmins(db) > 0) {
    throw new BootstrapError("ADMIN_EXISTS", "An administrator already exists. This utility creates the first administrator only and never a second one.");
  }
}

function probeMfaReadiness(mfa = MFA) {
  try {
    const probe = mfa.generateSecret();
    const encrypted = mfa.encryptSecret(probe);
    if (mfa.decryptSecret(encrypted) !== probe) throw new Error("MFA probe mismatch");
  } catch {
    throw new BootstrapError("MFA_UNAVAILABLE",
      "MFA enrollment cannot be completed with the current configuration. Set a valid MFA_ENCRYPTION_KEY and try again.");
  }
}

function normalizeName(value) {
  const name = String(value ?? "").trim();
  if (name.length < 2 || name.length > 100) {
    throw new BootstrapError("INVALID_NAME", "Administrator display name must be between 2 and 100 characters.");
  }
  return name;
}

function normalizeEmail(value) {
  const email = String(value ?? "").trim().toLowerCase();
  if (!EMAIL_PATTERN.test(email) || email.length > 254) {
    throw new BootstrapError("INVALID_EMAIL", "Enter a valid email address (maximum 254 characters).");
  }
  return email;
}

async function createFirstAdmin({
  db,
  name,
  email,
  password,
  hashPasswordFn = PS.hashPassword,
  recordAudit = SE.recordSecurityEvent,
  mfaProbe = probeMfaReadiness,
  now = () => new Date().toISOString(),
} = {}) {
  if (!db) throw new TypeError("A database connection is required");
  await assertNoAdmin(db);

  const normalizedName = normalizeName(name);
  const normalizedEmail = normalizeEmail(email);
  mfaProbe();

  // The account starts without MFA, so apply the stricter password-only policy.
  const policy = PS.validatePasswordPolicy(password, { mfaEnabled: false });
  if (!policy.ok) throw new BootstrapError("WEAK_PASSWORD", policy.errors.join("; "));
  const blocklist = PS.checkBlocklist(password);
  if (blocklist.blocked) throw new BootstrapError("WEAK_PASSWORD", blocklist.reason);

  const hashed = await hashPasswordFn(policy.normalized);
  const timestamp = now();
  let userId = null;

  await transaction(db, async () => {
    // Re-check inside the write transaction so a concurrent run cannot create a second admin.
    await assertNoAdmin(db);
    const existing = await get(db, "SELECT id FROM users WHERE email=? COLLATE NOCASE", [normalizedEmail]);
    if (existing) {
      throw new BootstrapError("EMAIL_EXISTS",
        "A user with that email already exists. This utility never promotes or changes an existing account.");
    }
    const inserted = await run(db, `INSERT INTO users(
      name,email,password,password_hash,is_admin,role,status,email_verified,email_verified_at,password_changed_at
    ) VALUES(?,?,?,?,1,'admin','active',1,?,?)`, [
      normalizedName, normalizedEmail, hashed, hashed, timestamp, timestamp,
    ]);
    if (inserted.changes !== 1) {
      throw new BootstrapError("CREATE_FAILED", "The administrator account was not created.");
    }
    userId = inserted.lastID;
    await recordAudit(db, {
      userId,
      eventType: "admin_bootstrapped",
      metadata: { method: "local_bootstrap", scope: "first_admin", role: "admin" },
    });
  });

  return { userId, name: normalizedName, email: normalizedEmail };
}

function publicResult(result) {
  return {
    userId: result.userId,
    email: result.email,
    role: "admin",
    emailVerified: true,
    mfaEnrolled: false,
  };
}

async function promptLine(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

function promptHidden(question) {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    const stdout = process.stdout;
    if (!stdin.isTTY) {
      reject(new BootstrapError("INTERACTIVE_REQUIRED", "This utility requires an interactive terminal."));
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
        if (character === "\u0003") {
          finish(reject, new BootstrapError("CANCELLED", "Cancelled by the operator."));
          return;
        }
        if (character === "\r" || character === "\n") {
          finish(resolve, value);
          return;
        }
        if (character === "\u007f" || character === "\b") {
          if (value.length) value = value.slice(0, -1);
          continue;
        }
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

async function main() {
  if (!process.stdin.isTTY) {
    throw new BootstrapError("INTERACTIVE_REQUIRED", "This utility requires an interactive terminal.");
  }
  if (process.argv.length > 2) {
    throw new BootstrapError("ARGUMENTS_NOT_ALLOWED",
      "This utility accepts no command-line arguments. Passwords are accepted only through hidden interactive prompts.");
  }

  const config = require("../config");
  const databaseFile = validateTarget({
    databaseFile: config.databaseFile,
    isProduction: config.isProduction,
    deploymentEnv: config.deploymentEnv,
    nodeEnv: config.nodeEnv,
    testSecurityBypass: config.testSecurityBypass,
  });

  const db = openDatabase(databaseFile);
  try {
    await run(db, "PRAGMA foreign_keys = ON");
    await run(db, "PRAGMA recursive_triggers = ON");
    await verifySchema(db);
    await assertNoAdmin(db);
    probeMfaReadiness();

    console.log("Farmer Store first-administrator bootstrap");
    console.log(`Target database: ${databaseFile}`);
    console.log(`Expected primary database: ${path.resolve(EXPECTED_PRIMARY_DATABASE)}`);
    console.log("No administrator exists. This run will create exactly one local administrator.");

    const confirmation = await promptLine("Type the full target database path to confirm: ");
    if (!isSamePath(confirmation.trim(), databaseFile)) {
      throw new BootstrapError("CANCELLED", "The database confirmation did not match. Nothing was changed.");
    }

    const name = normalizeName(await promptLine("Administrator display name: "));
    const email = normalizeEmail(await promptLine("Administrator email: "));
    const password = await promptHidden("Administrator password (minimum 15 characters, input hidden): ");
    const repeated = await promptHidden("Repeat administrator password: ");
    if (password !== repeated) {
      throw new BootstrapError("CANCELLED", "The passwords did not match. Nothing was changed.");
    }

    console.log("This local bootstrap will mark the account email-verified because no out-of-band OTP");
    console.log("delivery is available inside the utility. The account still requires MFA enrollment");
    console.log("before any administrator API can be used.");
    const verifiedAcknowledgement = await promptLine(
      `Type VERIFIED to confirm you control ${email} and accept email-verified creation: `);
    if (verifiedAcknowledgement.trim() !== "VERIFIED") {
      throw new BootstrapError("CANCELLED", "The email-verification acknowledgement was not provided. Nothing was changed.");
    }
    const mfaAcknowledgement = await promptLine(
      "Type MFA to confirm you will sign in and enroll MFA immediately: ");
    if (mfaAcknowledgement.trim() !== "MFA") {
      throw new BootstrapError("CANCELLED", "The MFA acknowledgement was not provided. Nothing was changed.");
    }

    const result = await createFirstAdmin({ db, name, email, password });
    const safe = publicResult(result);
    console.log(`Administrator created: id=${safe.userId} email=${safe.email} role=${safe.role}`);
    console.log("No password, password hash, MFA secret, recovery code, or session token was printed or stored in plaintext.");
    console.log("Next steps:");
    console.log("  1. Sign in at the local frontend with the new email and password.");
    console.log("  2. Open /account-security and enroll MFA before using any /admin route.");
    console.log("  3. Store the one-time recovery codes offline.");
    console.log("  4. Verify access at /dashboard or /admin/users.");
  } finally {
    await db.closeAsync().catch(() => {});
  }
}

if (require.main === module) {
  main().then(() => {
    process.exitCode = 0;
  }).catch((error) => {
    if (error instanceof BootstrapError) {
      console.error(`Bootstrap refused: ${error.message}`);
    } else {
      console.error("Bootstrap did not complete. Check the database state before retrying; this utility will not create a second administrator.");
    }
    process.exitCode = 1;
  });
}

module.exports = {
  EXPECTED_PRIMARY_DATABASE,
  BootstrapError,
  validateTarget,
  openDatabase,
  verifySchema,
  countAdmins,
  assertNoAdmin,
  probeMfaReadiness,
  normalizeName,
  normalizeEmail,
  createFirstAdmin,
  publicResult,
};
