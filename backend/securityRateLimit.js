"use strict";
const crypto = require("node:crypto");
const net = require("node:net");
const { get, run, transaction } = require("./sqlite");
const securityMode = require("./securityMode");

const RATE_LIMIT_SECRET =
  process.env.AUTH_RATE_LIMIT_HMAC_SECRET ||
  (securityMode.testSecurityBypass ? "farmer-store-test-rate-limit-hmac-secret" : "");

const MAX_ROWS_PER_SCOPE_DEFAULT = 20000;
const CLEANUP_BATCH_SIZE_DEFAULT = 500;

function hmacKey(value) {
  return crypto.createHmac("sha256", RATE_LIMIT_SECRET).update(String(value)).digest("hex");
}

function clientIp(req) {
  // trust proxy already configured on express; req.ip reflects trusted proxy.
  return req.ip || req.socket?.remoteAddress || "unknown";
}

function canonicalIpv4(ip) {
  if (net.isIP(ip) !== 4) return null;
  return ip.split(".").map(part => String(Number(part))).join(".");
}

function ipv6Groups(ip) {
  const clean = String(ip).split("%")[0].toLowerCase();
  if (net.isIP(clean) !== 6) return null;
  const sections = clean.split("::");
  if (sections.length > 2) return null;

  function parseSection(section) {
    if (!section) return [];
    const chunks = section.split(":");
    if (chunks[chunks.length - 1].includes(".")) {
      const v4 = canonicalIpv4(chunks.pop());
      if (!v4) return null;
      const [a, b, c, d] = v4.split(".").map(Number);
      chunks.push(((a << 8) | b).toString(16), ((c << 8) | d).toString(16));
    }
    const groups = chunks.map(chunk => /^[0-9a-f]{1,4}$/.test(chunk) ? parseInt(chunk, 16) : NaN);
    return groups.every(group => Number.isInteger(group) && group >= 0 && group <= 0xffff) ? groups : null;
  }

  const head = parseSection(sections[0]);
  const tail = sections.length === 2 ? parseSection(sections[1]) : [];
  if (!head || !tail) return null;
  if (sections.length === 2) {
    const missing = 8 - head.length - tail.length;
    if (missing < 0) return null;
    return [...head, ...Array(missing).fill(0), ...tail];
  }
  return head.length === 8 ? head : null;
}

function normalizeIpForRateLimit(ip) {
  if (typeof ip !== "string" || !ip) return "unknown";
  if (net.isIP(ip) === 4) {
    const address = canonicalIpv4(ip);
    return address ? `v4:${address}` : "unknown";
  }
  if (net.isIP(ip) === 6) {
    const groups = ipv6Groups(ip);
    if (!groups) return "unknown";
    // IPv4-mapped IPv6 addresses use the same bucket as the mapped IPv4 address.
    if (groups.slice(0, 5).every(group => group === 0) && groups[5] === 0xffff) {
      const a = groups[6] >> 8;
      const b = groups[6] & 0xff;
      const c = groups[7] >> 8;
      const d = groups[7] & 0xff;
      return `v4:${a}.${b}.${c}.${d}`;
    }
    // Reset-specific IP limits group IPv6 clients by /64. IPv4 remains exact.
    return `v6:${groups.slice(0, 4).map(group => group.toString(16)).join(":")}::/64`;
  }
  return "unknown";
}

function resetIpKey(req) {
  return `password-reset-ip:${normalizeIpForRateLimit(clientIp(req))}`;
}

function subnetOf(ip) {
  // Best-effort /24 (IPv4) or /64 (IPv6). Returns null if unreliable.
  if (typeof ip !== "string" || !ip) return null;
  if (ip.includes(":")) {
    const parts = ip.split(":");
    if (parts.length < 4) return null;
    return parts.slice(0, 4).join(":") + "::/64";
  }
  const m = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.\d{1,3}$/);
  if (!m) return null;
  return `${m[1]}.${m[2]}.${m[3]}.0/24`;
}

// scope thresholds configurable
const DEFAULTS = {
  ip: { max: 10, windowMs: 15 * 60 * 1000 },
  account: { max: 5, windowMs: 15 * 60 * 1000 },
  ip_account: { max: 5, windowMs: 15 * 60 * 1000 },
  subnet: { max: 30, windowMs: 15 * 60 * 1000 },
  signup: { max: 5, windowMs: 60 * 60 * 1000 },
  password_reset: { max: 3, windowMs: 60 * 60 * 1000 },
  password_reset_ip: { max: 10, windowMs: 15 * 60 * 1000 },
  password_reset_token: { max: 3, windowMs: 60 * 60 * 1000 },
  email_verification_resend: { max: 3, windowMs: 60 * 60 * 1000 },
  email_change_account: { max: 5, windowMs: 15 * 60 * 1000 },
  email_change_ip: { max: 20, windowMs: 15 * 60 * 1000 },
  login_failure: { max: 10, windowMs: 15 * 60 * 1000 },
  otp_request_account: { max: 5, windowMs: 15 * 60 * 1000 },
  otp_request_ip: { max: 15, windowMs: 15 * 60 * 1000 },
  otp_verify_account: { max: 10, windowMs: 15 * 60 * 1000 },
  otp_verify_ip: { max: 30, windowMs: 15 * 60 * 1000 },
};

// Reuse the established reset environment variables while keeping reset counters
// in their own scopes so capacity pressure cannot consume login or forgot-password rows.
const SCOPE_ENV_ALIASES = {
  password_reset_ip: "IP",
  password_reset_token: "PASSWORD_RESET",
};

function scopeEnvPrefix(scope) {
  return SCOPE_ENV_ALIASES[scope] || scope.toUpperCase();
}

function persistentEnabled() {
  if (securityMode.deploymentEnv === "production") {
    // Production cannot disable persistent protection.
    return true;
  }
  if (securityMode.testSecurityBypass && process.env.ENABLE_PERSISTENT_RATE_LIMITS !== "true") return false;
  if (process.env.ENABLE_PERSISTENT_RATE_LIMITS === "true") return true;
  if (process.env.ENABLE_PERSISTENT_RATE_LIMITS === "false") return false;
  return true;
}

function parseStrictInteger(name, fallback, min, max) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  if (!/^\d+$/.test(raw)) throw new Error(`${name} must be a decimal integer between ${min} and ${max}`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function maxRowsPerScope() {
  return parseStrictInteger("AUTH_RL_MAX_ROWS_PER_SCOPE", MAX_ROWS_PER_SCOPE_DEFAULT, 1, 1000000);
}

function cleanupBatchSize() {
  return parseStrictInteger("AUTH_RL_CLEANUP_BATCH_SIZE", CLEANUP_BATCH_SIZE_DEFAULT, 1, 10000);
}

function validateConfig() {
  for (const scope of Object.keys(DEFAULTS)) {
    const prefix = scopeEnvPrefix(scope);
    const maxName = `AUTH_RL_${prefix}_MAX`;
    const windowName = `AUTH_RL_${prefix}_WINDOW_MS`;
    parseStrictInteger(maxName, DEFAULTS[scope].max, 1, 1000000);
    parseStrictInteger(windowName, DEFAULTS[scope].windowMs, 1000, 24 * 60 * 60 * 1000);
  }
  maxRowsPerScope();
  cleanupBatchSize();
  if (process.env.ENABLE_PERSISTENT_RATE_LIMITS !== undefined && process.env.ENABLE_PERSISTENT_RATE_LIMITS !== "" && !["true", "false"].includes(process.env.ENABLE_PERSISTENT_RATE_LIMITS)) {
    throw new Error("ENABLE_PERSISTENT_RATE_LIMITS must be true or false");
  }
  if (securityMode.deploymentEnv === "production") {
    const s = process.env.AUTH_RATE_LIMIT_HMAC_SECRET || "";
    if (!/^[0-9a-fA-F]{64}$/.test(s)) throw new Error("AUTH_RATE_LIMIT_HMAC_SECRET must be a 32-byte hexadecimal key in production");
  }
}

function threshold(scope) {
  if (!Object.prototype.hasOwnProperty.call(DEFAULTS, scope)) throw new Error(`Unknown rate-limit scope: ${scope}`);
  const prefix = scopeEnvPrefix(scope);
  const max = parseStrictInteger(`AUTH_RL_${prefix}_MAX`, DEFAULTS[scope].max, 1, 1000000);
  const windowMs = parseStrictInteger(`AUTH_RL_${prefix}_WINDOW_MS`, DEFAULTS[scope].windowMs, 1000, 24 * 60 * 60 * 1000);
  return { max, windowMs };
}

async function deleteExpiredBatch(db, { scope = null, now = Date.now(), limit = cleanupBatchSize() } = {}) {
  const cappedLimit = Math.max(1, Math.min(10000, Number(limit) || cleanupBatchSize()));
  const result = scope
    ? await run(db, "DELETE FROM auth_rate_limits WHERE id IN (SELECT id FROM auth_rate_limits WHERE scope=? AND expires_at<=? ORDER BY expires_at,id LIMIT ?)", [scope, now, cappedLimit])
    : await run(db, "DELETE FROM auth_rate_limits WHERE id IN (SELECT id FROM auth_rate_limits WHERE expires_at<=? ORDER BY expires_at,id LIMIT ?)", [now, cappedLimit]);
  return result.changes;
}

async function ensureScopeCapacity(db, scope, needed, now) {
  const max = maxRowsPerScope();
  const countRows = async () => (await get(db, "SELECT COUNT(*) AS n FROM auth_rate_limits WHERE scope=?", [scope])).n;
  let count = await countRows();
  if (count + needed <= max) return { ok: true, count, max };
  // Only expired rows may be reclaimed. Active counters are never evicted. This
  // delete participates in the caller's admission transaction, so a later failure
  // rolls the reclamation back and cannot permanently discard still-needed state.
  await deleteExpiredBatch(db, { scope, now, limit: cleanupBatchSize() });
  count = await countRows();
  return { ok: count + needed <= max, count, max };
}

// Legacy single-scope API. It delegates to the atomic admission path so a new
// row can never bypass the per-scope capacity check, while an existing active
// counter can still be incremented at capacity. New code should use admit().
async function increment(db, { scope, key, now = Date.now() }) {
  if (!persistentEnabled()) return { allowed: true, count: 0, max: 999999, retryAfter: 0 };
  const result = await admit(db, { scope, key, now });
  if (result.allowed) return { allowed: true, count: result.count, max: result.max, retryAfter: 0 };
  return {
    allowed: false,
    count: result.count ?? 0,
    max: result.max ?? threshold(scope).max,
    retryAfter: result.retryAfter ?? 0,
    ...(result.reason ? { reason: result.reason } : {}),
  };
}

async function check(db, { scope, key, now = Date.now() }) {
  if (!persistentEnabled()) return { allowed: true, count: 0, max: 999999, retryAfter: 0 };
  const { max, windowMs } = threshold(scope);
  const windowStart = Math.floor(now / windowMs) * windowMs;
  const keyHash = hmacKey(`${scope}:${key}`);
  const row = await get(db, "SELECT count,expires_at FROM auth_rate_limits WHERE scope=? AND key_hash=? AND window_start=?", [scope, keyHash, windowStart]);
  const count = row ? row.count : 0;
  return { allowed: count < max, count, max, retryAfter: row ? Math.max(1, Math.ceil((row.expires_at - now) / 1000)) : 0 };
}

// Admit and account for an attempt in one SQLite write transaction. A separate
// read/check followed by increment lets concurrent requests all pass the check.
async function admitComposite(db, scopes, now = Date.now()) {
  if (!Array.isArray(scopes) || !scopes.length) throw new Error("At least one rate-limit scope is required");
  if (!persistentEnabled()) return { allowed: true, scopes: [] };
  const prepared = scopes.map(({ scope, key }) => {
    if (!Object.prototype.hasOwnProperty.call(DEFAULTS, scope)) throw new Error(`Unknown rate-limit scope: ${scope}`);
    if (typeof key !== "string" || !key) throw new Error("Rate-limit keys must be non-empty strings");
    const { max, windowMs } = threshold(scope);
    const windowStart = Math.floor(now / windowMs) * windowMs;
    return { scope, max, windowMs, windowStart, expiresAt: windowStart + windowMs, keyHash: hmacKey(`${scope}:${key}`) };
  });
  const identities = new Set(prepared.map(p => `${p.scope}:${p.keyHash}:${p.windowStart}`));
  if (identities.size !== prepared.length) throw new Error("Duplicate rate-limit scope in admission request");
  let decision;
  await transaction(db, async tx => {
    const ops = tx || db;
    // Serialize admissions per scope across PostgreSQL workers, including
    // capacity checks and first inserts. Sort locks to prevent deadlocks.
    if (ops.client === "postgres") {
      for (const scope of [...new Set(prepared.map(item => item.scope))].sort()) {
        await get(ops, "SELECT pg_advisory_xact_lock(hashtext(?))", [`farmer-store-auth-rate-limit:${scope}`]);
      }
    }
    const current = [];
    for (const item of prepared) {
      const row = await get(ops, "SELECT id,count,expires_at FROM auth_rate_limits WHERE scope=? AND key_hash=? AND window_start=?", [item.scope, item.keyHash, item.windowStart]);
      const count = row?.count || 0;
      const retryAfter = Math.max(1, Math.ceil((item.expiresAt - now) / 1000));
      current.push({ ...item, row, count, retryAfter });
    }
    const blocked = current.find(item => item.count >= item.max);
    if (blocked) {
      decision = { allowed: false, reason: "rate_limit", scope: blocked.scope, count: blocked.count, max: blocked.max, retryAfter: blocked.retryAfter };
      return;
    }
    const newRowsByScope = new Map();
    for (const item of current) {
      if (!item.row) newRowsByScope.set(item.scope, (newRowsByScope.get(item.scope) || 0) + 1);
    }
    for (const [scope, needed] of newRowsByScope) {
      const capacity = await ensureScopeCapacity(ops, scope, needed, now);
      if (!capacity.ok) {
        decision = { allowed: false, reason: "capacity", scope, count: capacity.count, max: capacity.max, retryAfter: 60 };
        return;
      }
    }
    for (const item of current) {
      if (item.row) {
        const updated = await run(ops, "UPDATE auth_rate_limits SET count=count+1 WHERE id=? AND count=?", [item.row.id, item.count]);
        if (updated.changes !== 1) throw new Error("Rate-limit admission lost its serialized counter update");
      } else {
        await run(ops, "INSERT INTO auth_rate_limits(scope,key_hash,window_start,window_ms,count,expires_at) VALUES(?,?,?,?,1,?)", [item.scope, item.keyHash, item.windowStart, item.windowMs, item.expiresAt]);
      }
    }
    decision = { allowed: true, scopes: current.map(item => ({ scope: item.scope, count: item.count + 1, max: item.max })) };
  });
  return decision;
}

async function admit(db, options) {
  const result = await admitComposite(db, [options], options.now ?? Date.now());
  return result.allowed ? { ...result.scopes[0], allowed: true, retryAfter: 0 } : result;
}

async function cleanup(db, now = Date.now(), options = {}) {
  return deleteExpiredBatch(db, { now, limit: options.batchSize === undefined ? cleanupBatchSize() : options.batchSize });
}

// Composite check: returns allowed only if all scopes pass.
async function checkComposite(db, scopes, now = Date.now()) {
  for (const s of scopes) {
    const r = await check(db, { scope: s.scope, key: s.key, now });
    if (!r.allowed) return { allowed: false, scope: s.scope, retryAfter: r.retryAfter, count: r.count, max: r.max };
  }
  return { allowed: true };
}

// Legacy composite API. It now uses the same single-transaction admission path
// as admitComposite(), so either every requested counter is updated or none is.
// The decision is returned for callers that need to observe a capacity failure.
async function incrementComposite(db, scopes, now = Date.now()) {
  return admitComposite(db, scopes, now);
}

// Express middleware factory for auth rate limiting with multiple scopes.
function createAuthRateLimitMiddleware(db, { scopesFn, message = "Too many requests. Try again later." }) {
  return async function (req, res, next) {
    try {
      const scopes = scopesFn(req);
      const now = Date.now();
      const result = await admitComposite(db, scopes, now);
      if (!result.allowed) {
        if (result.reason === "capacity") return res.status(503).json({ error: "Service temporarily unavailable" });
        res.set("Retry-After", String(result.retryAfter));
        return res.status(429).json({ error: message });
      }
      next();
    } catch (e) {
      return res.status(500).json({ error: "Rate limit error" });
    }
  };
}

module.exports = {
  hmacKey,
  clientIp,
  normalizeIpForRateLimit,
  resetIpKey,
  subnetOf,
  increment,
  check,
  admit,
  admitComposite,
  cleanup,
  checkComposite,
  incrementComposite,
  createAuthRateLimitMiddleware,
  threshold,
  validateConfig,
  maxRowsPerScope,
  cleanupBatchSize,
};
