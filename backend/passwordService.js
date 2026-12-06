"use strict";
const crypto = require("node:crypto");
const bcrypt = require("bcrypt");

// Unicode normalization policy: NFKC. Applied consistently at enrollment and verification.
function normalizePassword(password) {
  if (typeof password !== "string") return "";
  // NFKC normalization for consistent code-point counting and comparison.
  return password.normalize("NFKC");
}

function codePointLength(str) {
  // Count Unicode code points, not UTF-16 code units.
  return Array.from(str).length;
}

const MIN_PASSWORD_LENGTH_PASSWORD_ONLY = 15;
const MIN_PASSWORD_LENGTH_WITH_MFA = 8;
const MAX_PASSWORD_LENGTH = 256; // documented higher practical limit
const SCRYPT_PARAMS = Object.freeze({
  N: 16384,
  r: 8,
  p: 1,
  keyLen: 64,
  maxmem: 64 * 1024 * 1024,
});

function validatePasswordPolicy(password, { mfaEnabled = false } = {}) {
  const normalized = normalizePassword(password);
  const errors = [];
  if (typeof password !== "string") {
    return { ok: false, errors: ["Password must be a string"], normalized: "" };
  }
  const min = mfaEnabled ? MIN_PASSWORD_LENGTH_WITH_MFA : MIN_PASSWORD_LENGTH_PASSWORD_ONLY;
  if (codePointLength(normalized) < min) {
    errors.push(`Password must be at least ${min} characters`);
  }
  if (codePointLength(normalized) > MAX_PASSWORD_LENGTH) {
    errors.push(`Password must be at most ${MAX_PASSWORD_LENGTH} characters`);
  }
  // Reject control characters except tab/newline? Allow printable + spaces + Unicode.
  // Disallow NUL and other C0 control chars.
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(normalized)) {
    errors.push("Password contains disallowed control characters");
  }
  return { ok: errors.length === 0, errors, normalized };
}

// Locally available blocklist of common passwords. Kept small and updateable.
// Full blocklist can be replaced by loading a file; this is a baseline.
const COMMON_PASSWORDS = new Set([
  "password", "123456", "123456789", "qwerty", "abc123", "password1", "111111",
  "12345678", "iloveyou", "admin", "welcome", "monkey", "login", "letmein",
  "dragon", "passw0rd", "master", "hello", "freedom", "whatever", "qazwsx",
  "trustno1", "654321", "jordan23", "harley", "robert", "matthew", "jordan",
  "michelle", "charlie", "andrew", "joshua", "pepper", "1234", "password123",
  "000000", "access", "shadow", "superman", "qwertyuiop", "1234567890",
]);

function isCommonPassword(password) {
  const normalized = normalizePassword(password);
  if (COMMON_PASSWORDS.has(normalized.toLowerCase())) return true;
  // Also check lowercased code-point string
  if (COMMON_PASSWORDS.has(normalized)) return true;
  return false;
}

function checkBlocklist(password) {
  // Check entire candidate password. Do not log/persist.
  if (isCommonPassword(password)) {
    return { blocked: true, reason: "This password is too common. Choose a less common password." };
  }
  return { blocked: false };
}

// Versioned hash format:
// scrypt:v1:N:r:p:keyLen:salt:hash (all base64url)
async function scryptHash(password) {
  const normalized = normalizePassword(password);
  // Bound input size before expensive processing.
  if (codePointLength(normalized) > MAX_PASSWORD_LENGTH) throw new Error("Password too long");
  const salt = crypto.randomBytes(16);
  const { N, r, p, keyLen, maxmem } = SCRYPT_PARAMS;
  const derived = await new Promise((resolve, reject) => {
    crypto.scrypt(normalized, salt, keyLen, { N, r, p, maxmem }, (err, buf) => err ? reject(err) : resolve(buf));
  });
  const parts = [
    "scrypt", "v1",
    String(N), String(r), String(p), String(keyLen),
    salt.toString("base64url"),
    derived.toString("base64url"),
  ];
  return parts.join(":");
}

async function scryptVerify(password, stored) {
  const parts = String(stored).split(":");
  if (parts.length !== 8 || parts[0] !== "scrypt" || parts[1] !== "v1") return false;
  const N = Number(parts[2]), r = Number(parts[3]), p = Number(parts[4]), keyLen = Number(parts[5]);
  if (!Number.isSafeInteger(N) || !Number.isSafeInteger(r) || !Number.isSafeInteger(p) || !Number.isSafeInteger(keyLen)) return false;
  if (N < 1024 || N > 1 << 20) return false;
  if (r < 1 || r > 32) return false;
  if (p < 1 || p > 16) return false;
  if (keyLen < 16 || keyLen > 256) return false;
  let salt, hash;
  try {
    salt = Buffer.from(parts[6], "base64url");
    hash = Buffer.from(parts[7], "base64url");
  } catch { return false; }
  if (salt.length < 8 || hash.length !== keyLen) return false;
  const normalized = normalizePassword(password);
  if (codePointLength(normalized) > MAX_PASSWORD_LENGTH) return false;
  let derived;
  try {
    derived = await new Promise((resolve, reject) => {
      crypto.scrypt(normalized, salt, keyLen, { N, r, p, maxmem: 64 * 1024 * 1024 }, (err, buf) => err ? reject(err) : resolve(buf));
    });
  } catch { return false; }
  if (derived.length !== hash.length) return false;
  return crypto.timingSafeEqual(derived, hash);
}

function isScryptHash(stored) {
  return typeof stored === "string" && stored.startsWith("scrypt:v1:");
}

function isBcryptHash(stored) {
  return typeof stored === "string" && /^\$2[abxy]\$/.test(stored);
}

async function verifyPassword(password, storedHash) {
  if (typeof storedHash !== "string" || !storedHash) return { ok: false, needsRehash: false, legacy: false };
  if (isScryptHash(storedHash)) {
    return { ok: await scryptVerify(password, storedHash), needsRehash: false, legacy: false };
  }
  if (isBcryptHash(storedHash)) {
    // bcrypt 72-byte limitation: bcrypt truncates at 72 bytes. For verification we use bcrypt.
    // Note: passwords longer than 72 bytes are effectively truncated by bcrypt; transparent
    // migration to scrypt occurs on successful auth.
    let ok = false;
    try { ok = await bcrypt.compare(password, storedHash); } catch { ok = false; }
    return { ok, needsRehash: ok, legacy: true };
  }
  return { ok: false, needsRehash: false, legacy: false };
}

async function hashPassword(password) {
  // Validate policy first (caller should validate), but hash regardless.
  return scryptHash(password);
}

function shouldUpgradeLegacyPassword(storedHash, passwordLengthCodePoints) {
  // Existing passwords shorter than 15 code points: allow login but prompt upgrade.
  // Privileged accounts handled by caller.
  return isBcryptHash(storedHash) && passwordLengthCodePoints < MIN_PASSWORD_LENGTH_PASSWORD_ONLY;
}

module.exports = {
  normalizePassword,
  codePointLength,
  validatePasswordPolicy,
  checkBlocklist,
  scryptHash,
  scryptVerify,
  isScryptHash,
  isBcryptHash,
  verifyPassword,
  hashPassword,
  shouldUpgradeLegacyPassword,
  MIN_PASSWORD_LENGTH_PASSWORD_ONLY,
  MIN_PASSWORD_LENGTH_WITH_MFA,
  MAX_PASSWORD_LENGTH,
  COMMON_PASSWORDS,
};
module.exports.SCRIPT_PARAMS = SCRYPT_PARAMS;
// compatibility alias
module.exports.SCRYPT_PARAMS = SCRYPT_PARAMS;
