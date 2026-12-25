const crypto = require("node:crypto");
const jwt = require("jsonwebtoken");
const config = require("./config");
const { run, get, transaction } = require("./sqlite");
const { normalizeTimestamp, timestampMs } = require("./databaseSerialization");
const { recordSecurityEvent } = require("./securityEvents");
const ipPrivacy = require("./ipPrivacy");

const cookieName = "fs_refresh";
const csrfCookie = "fs_csrf";
const random = (bytes = 32) => crypto.randomBytes(bytes).toString("base64url");
const hash = value => crypto.createHash("sha256").update(value).digest("hex");

function cookieOptions(maxAge) {
  return {
    httpOnly: true,
    secure: config.cookieSecure,
    sameSite: config.cookieSameSite,
    path: "/api",
    ...(config.cookieDomain ? { domain: config.cookieDomain } : {}),
    ...(maxAge ? { maxAge } : {}),
  };
}
function setRefreshCookie(res, token) { res.cookie(cookieName, token, cookieOptions(config.refreshTokenLifetimeMs)); }
function clearRefreshCookie(res) { res.clearCookie(cookieName, cookieOptions()); }
function setCsrfCookie(res, value) { res.cookie(csrfCookie, value, { ...cookieOptions(), httpOnly: false }); }
function clearCsrfCookie(res) { res.clearCookie(csrfCookie, { ...cookieOptions(), httpOnly: false }); }

function issueAccess(user, sessionId, secret) {
  return jwt.sign({ sub: String(user.id), sid: sessionId }, secret, {
    algorithm: "HS256", expiresIn: config.accessTokenTtl, issuer: "farmer-store", audience: "farmer-store-api",
  });
}

// Session policy durations
function idleMsForRole(role) {
  if (role === "admin") return 15 * 60 * 1000;
  return 30 * 60 * 1000;
}
function absoluteMsForRole(role) {
  if (role === "admin") return 8 * 60 * 60 * 1000;
  return 7 * 24 * 60 * 60 * 1000;
}
const DEFAULT_MAX_CONCURRENT_SESSIONS = 5;
const MAX_CONCURRENT_SESSIONS_LIMIT = 100;

function parseMaxConcurrentSessions(raw) {
  if (raw === undefined) return DEFAULT_MAX_CONCURRENT_SESSIONS;
  if (typeof raw !== "string" || raw === "" || !/^\d+$/.test(raw)) {
    throw new Error(`MAX_CONCURRENT_SESSIONS must be a decimal integer between 1 and ${MAX_CONCURRENT_SESSIONS_LIMIT}`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_CONCURRENT_SESSIONS_LIMIT) {
    throw new Error(`MAX_CONCURRENT_SESSIONS must be an integer between 1 and ${MAX_CONCURRENT_SESSIONS_LIMIT}`);
  }
  return value;
}

function configuredMaxConcurrentSessions() {
  return parseMaxConcurrentSessions(process.env.MAX_CONCURRENT_SESSIONS);
}

// Called during startup so a malformed limit fails configuration instead of
// silently becoming NaN and disabling the concurrent-session policy.
function validateConfig() {
  configuredMaxConcurrentSessions();
}

function deviceDescription(req) {
  const ua = String(req.get("user-agent") || "").slice(0, 500);
  // coarse description
  let browser = "Unknown browser";
  if (/Chrome/i.test(ua)) browser = "Chrome";
  else if (/Safari/i.test(ua)) browser = "Safari";
  else if (/Firefox/i.test(ua)) browser = "Firefox";
  else if (/Edge/i.test(ua)) browser = "Edge";
  let os = "Unknown OS";
  if (/Windows/i.test(ua)) os = "Windows";
  else if (/Mac/i.test(ua)) os = "macOS";
  else if (/Linux/i.test(ua)) os = "Linux";
  else if (/Android/i.test(ua)) os = "Android";
  else if (/iPhone|iPad/i.test(ua)) os = "iOS";
  return `${browser} on ${os}`;
}

function ipHash(req) {
  return ipPrivacy.hashIp(ipPrivacy.requestIp(req));
}

async function enforceConcurrentLimit(db, userId) {
  // Resolve and validate the limit before touching sessions. A malformed value
  // must fail closed rather than disabling enforcement with NaN arithmetic.
  const maxConcurrentSessions = configuredMaxConcurrentSessions();
  // revoke oldest sessions beyond limit
  const rows = await (require("./sqlite").all)(db, "SELECT id FROM sessions WHERE user_id=? AND revoked_at IS NULL ORDER BY created_at ASC", [userId]);
  if (rows.length >= maxConcurrentSessions) {
    const toRevoke = rows.slice(0, rows.length - maxConcurrentSessions + 1);
    const now = new Date().toISOString();
    for (const r of toRevoke) {
      await run(db, "UPDATE sessions SET revoked_at=? WHERE id=?", [now, r.id]);
    }
  }
}

async function createSessionInTransaction(db, user, req, secret, options = {}) {
  // Serialize session creation with MFA enrollment on PostgreSQL. SQLite
  // callers already own a BEGIN IMMEDIATE transaction.
  const current = await get(db, "SELECT id,mfa_enabled,status,password_hash,google_sub FROM users WHERE id=?" + (db.client === "postgres" ? " FOR UPDATE" : ""), [user.id]);
  if (!current || current.status !== "active" || (current.mfa_enabled && !options.mfaCompleted) ||
      (options.mfaCompleted && !current.mfa_enabled) ||
      (Object.hasOwn(options, "expectedPasswordHash") && current.password_hash !== options.expectedPasswordHash) ||
      (Object.hasOwn(options, "expectedGoogleSub") && current.google_sub !== options.expectedGoogleSub)) throw new Error("Session authentication state changed");
  const now = new Date();
  // This marker is written only by the server after a successful second factor. It is
  // never accepted from a request body or access token, and refresh rotation never
  // changes it, so an incomplete session cannot be upgraded by refreshing.
  const mfaCompletedAt = options.mfaCompleted ? now.toISOString() : null;
  const role = user.role || "customer";
  const idleMs = idleMsForRole(role);
  const absMs = absoluteMsForRole(role);
  const idleExpires = new Date(now.getTime() + idleMs).toISOString();
  const absExpires = new Date(now.getTime() + absMs).toISOString();
  // use refresh token lifetime min of absolute
  const refreshExpires = new Date(now.getTime() + Math.min(config.refreshTokenLifetimeMs, absMs)).toISOString();
  const sid = random(24), refresh = random(), csrf = random();
  await enforceConcurrentLimit(db, user.id);
  await run(db, "INSERT INTO sessions(id,user_id,refresh_token_hash,csrf_token,created_at,last_used_at,expires_at,idle_expires_at,absolute_expires_at,user_agent,ip_hash,device_description,mfa_completed_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
    [sid, user.id, hash(refresh), csrf, now.toISOString(), now.toISOString(), refreshExpires, idleExpires, absExpires, String(req.get("user-agent") || "").slice(0,500), ipHash(req), deviceDescription(req), mfaCompletedAt]);
  await run(db, "INSERT INTO session_refresh_tokens(session_id,token_hash,created_at,expires_at) VALUES(?,?,?,?)", [sid, hash(refresh), now.toISOString(), refreshExpires]);
  return { refresh, csrf, response: { accessToken: issueAccess(user, sid, secret), user: safeUser(user), csrfToken: csrf } };
}

function setSessionCookies(res, session) {
  setRefreshCookie(res, session.refresh);
  setCsrfCookie(res, session.csrf);
}

async function makeSession(db, user, req, res, secret, options = {}) {
  let session;
  await transaction(db, async tx => { session = await createSessionInTransaction(tx || db, user, req, secret, options); });
  setSessionCookies(res, session);
  return session.response;
}

function safeUser(u) {
  return {
    id: u.id, name: u.name, email: u.email, role: u.role,
    is_admin: u.role === "admin", status: u.status || "active",
    created_at: u.created_at || null, phone: u.phone || null,
    profile_image_url: u.profile_image_url || null,
    google_linked: Boolean(u.google_sub), has_password: Boolean(u.password_hash),
    email_verified: Boolean(u.email_verified),
    mfa_enabled: Boolean(u.mfa_enabled),
  };
}

async function ensureCsrf(req, _res, db) {
  const origin = req.get("origin");
  if (origin && !config.allowedOrigins.includes(origin)) return false;
  const c = req.cookies?.[csrfCookie], h = req.get("x-csrf-token"), refresh = req.cookies?.[cookieName];
  if (!c || !h || !refresh || Buffer.byteLength(c) !== Buffer.byteLength(h) || !crypto.timingSafeEqual(Buffer.from(c), Buffer.from(h))) return false;
  const nowMs = Date.now();
  const row = await get(db, "SELECT s.csrf_token, r.used_at, r.expires_at AS refresh_expires_at, s.expires_at AS session_expires_at, s.idle_expires_at, s.absolute_expires_at, s.revoked_at FROM sessions s JOIN session_refresh_tokens r ON r.session_id=s.id WHERE r.token_hash=?", [hash(refresh)]);
  if (!row || row.revoked_at || row.used_at) return false;
  if (row.csrf_token !== c) return false;
  const refreshMs = timestampMs(row.refresh_expires_at);
  const sessionMs = timestampMs(row.session_expires_at);
  if (!Number.isFinite(refreshMs) || refreshMs <= nowMs) return false;
  if (!Number.isFinite(sessionMs) || sessionMs <= nowMs) return false;
  if (row.idle_expires_at) {
    const idleMs = timestampMs(row.idle_expires_at);
    if (!Number.isFinite(idleMs) || idleMs <= nowMs) return false;
  }
  if (row.absolute_expires_at) {
    const absoluteMs = timestampMs(row.absolute_expires_at);
    if (!Number.isFinite(absoluteMs) || absoluteMs <= nowMs) return false;
  }
  return true;
}

// Returns the CSRF token only for a live, unused refresh session. Expired,
// revoked, consumed, or inactive sessions get no token.
async function csrfForRefresh(db, refreshToken) {
  if (typeof refreshToken !== "string" || !refreshToken) return null;
  const row = await get(db, "SELECT s.csrf_token, s.revoked_at, r.used_at, r.expires_at AS refresh_expires_at, s.expires_at AS session_expires_at, s.idle_expires_at, s.absolute_expires_at, u.status AS user_status FROM sessions s JOIN session_refresh_tokens r ON r.session_id=s.id JOIN users u ON u.id=s.user_id WHERE r.token_hash=?", [hash(refreshToken)]);
  if (!row || row.revoked_at || row.used_at || row.user_status !== "active" || !row.csrf_token) return null;
  const nowMs = Date.now();
  const refreshMs = timestampMs(row.refresh_expires_at);
  const sessionMs = timestampMs(row.session_expires_at);
  if (!Number.isFinite(refreshMs) || refreshMs <= nowMs) return null;
  if (!Number.isFinite(sessionMs) || sessionMs <= nowMs) return null;
  if (row.idle_expires_at) {
    const idleMs = timestampMs(row.idle_expires_at);
    if (!Number.isFinite(idleMs) || idleMs <= nowMs) return null;
  }
  if (row.absolute_expires_at) {
    const absoluteMs = timestampMs(row.absolute_expires_at);
    if (!Number.isFinite(absoluteMs) || absoluteMs <= nowMs) return null;
  }
  return row.csrf_token;
}

// Validates the CSRF proof independently of refresh-token consumption. A consumed token
// can pass this proof check, but it cannot authorize rotation because rotate() re-checks
// used_at atomically and returns a reuse result.
async function ensureCsrfProof(req, _res, db) {
  const origin = req.get("origin");
  if (origin && !config.allowedOrigins.includes(origin)) return false;
  const c = req.cookies?.[csrfCookie], h = req.get("x-csrf-token"), refresh = req.cookies?.[cookieName];
  if (!c || !h || !refresh || Buffer.byteLength(c) !== Buffer.byteLength(h) || !crypto.timingSafeEqual(Buffer.from(c), Buffer.from(h))) return false;
  const nowMs = Date.now();
  const row = await get(db, "SELECT s.csrf_token, r.expires_at AS refresh_expires_at, s.expires_at AS session_expires_at, s.idle_expires_at, s.absolute_expires_at, s.revoked_at FROM sessions s JOIN session_refresh_tokens r ON r.session_id=s.id WHERE r.token_hash=?", [hash(refresh)]);
  if (!row || row.revoked_at) return false;
  if (row.csrf_token !== c) return false;
  const refreshMs = timestampMs(row.refresh_expires_at);
  const sessionMs = timestampMs(row.session_expires_at);
  if (!Number.isFinite(refreshMs) || refreshMs <= nowMs) return false;
  if (!Number.isFinite(sessionMs) || sessionMs <= nowMs) return false;
  if (row.idle_expires_at) {
    const idleMs = timestampMs(row.idle_expires_at);
    if (!Number.isFinite(idleMs) || idleMs <= nowMs) return false;
  }
  if (row.absolute_expires_at) {
    const absoluteMs = timestampMs(row.absolute_expires_at);
    if (!Number.isFinite(absoluteMs) || absoluteMs <= nowMs) return false;
  }
  return true;
}

async function rotate(db, req, res, secret) {
  const token = req.cookies?.[cookieName];
  if (!token) return null;
  const digest = hash(token), now = new Date(), nowIso = now.toISOString();
  return transaction(db, async tx => {
    // Use the transaction handle when the database provides one so token
    // consumption and session rotation commit atomically on PostgreSQL too.
    const ops = tx || db;
    const old = await get(ops, "SELECT rt.session_id,rt.used_at,s.user_id,s.csrf_token,s.created_at,s.expires_at,s.revoked_at,s.idle_expires_at,s.absolute_expires_at,u.id,u.name,u.email,u.role,u.status,u.phone,u.profile_image_url,u.google_sub,u.password_hash,u.email_verified,u.mfa_enabled,s.mfa_completed_at FROM session_refresh_tokens rt JOIN sessions s ON s.id=rt.session_id JOIN users u ON u.id=s.user_id WHERE rt.token_hash=?", [digest]);
    if (!old) return null;
    if (old.used_at || old.revoked_at || old.status !== "active" || (old.mfa_enabled && !old.mfa_completed_at)) {
      await run(ops, "UPDATE sessions SET revoked_at=COALESCE(revoked_at,?) WHERE id=?", [nowIso, old.session_id]);
      return { reuse: true };
    }
    // idle/absolute expiry enforcement
    if (old.idle_expires_at) {
      const idleMs = timestampMs(old.idle_expires_at);
      if (!Number.isFinite(idleMs) || idleMs <= now.getTime()) {
        await run(ops, "UPDATE sessions SET revoked_at=COALESCE(revoked_at,?) WHERE id=?", [nowIso, old.session_id]);
        return null;
      }
    }
    if (old.absolute_expires_at) {
      const absoluteMs = timestampMs(old.absolute_expires_at);
      if (!Number.isFinite(absoluteMs) || absoluteMs <= now.getTime()) {
        await run(ops, "UPDATE sessions SET revoked_at=COALESCE(revoked_at,?) WHERE id=?", [nowIso, old.session_id]);
        return null;
      }
    }
    const expiresMs = timestampMs(old.expires_at);
    if (!Number.isFinite(expiresMs) || expiresMs <= now.getTime()) {
      await run(ops, "UPDATE sessions SET revoked_at=COALESCE(revoked_at,?) WHERE id=?", [nowIso, old.session_id]);
      return null;
    }
    const consumed = await run(ops, "UPDATE session_refresh_tokens SET used_at=? WHERE token_hash=? AND used_at IS NULL", [nowIso, digest]);
    // Another concurrent request consumed the token after our read. Treat it
    // as reuse so the old session is revoked and cannot be rotated twice.
    if (consumed.changes !== 1) {
      await run(ops, "UPDATE sessions SET revoked_at=COALESCE(revoked_at,?) WHERE id=?", [nowIso, old.session_id]);
      return { reuse: true };
    }
    const role = old.role || "customer";
    const idleMs = idleMsForRole(role);
    const idleExpires = new Date(now.getTime() + idleMs).toISOString();
    const next = random();
    const absExpires = old.absolute_expires_at;
    const absExpiresMs = timestampMs(absExpires);
    const refreshLimitMs = now.getTime() + config.refreshTokenLifetimeMs;
    const refreshExpiresMs = Number.isFinite(absExpiresMs) ? Math.min(absExpiresMs, refreshLimitMs) : refreshLimitMs;
    const refreshExpires = new Date(refreshExpiresMs).toISOString();
    const rotated = await run(ops, "UPDATE sessions SET refresh_token_hash=?,last_used_at=?,expires_at=?,idle_expires_at=? WHERE id=? AND revoked_at IS NULL", [hash(next), nowIso, refreshExpires, idleExpires, old.session_id]);
    if (rotated.changes !== 1) return null;
    await run(ops, "INSERT INTO session_refresh_tokens(session_id,token_hash,created_at,expires_at) VALUES(?,?,?,?)", [old.session_id, hash(next), nowIso, refreshExpires]);
    return { response: { accessToken: issueAccess(old, old.session_id, secret), user: safeUser(old), csrfToken: old.csrf_token }, refresh: next, csrf: old.csrf_token };
  }).then(result => {
    if (!result || result.reuse) return result;
    setRefreshCookie(res, result.refresh);
    setCsrfCookie(res, result.csrf);
    return result.response;
  });
}

// Session management helpers
async function listSessions(db, userId, currentSessionId) {
  const rows = await (require("./sqlite").all)(db, "SELECT id, created_at, last_used_at, expires_at, idle_expires_at, absolute_expires_at, device_description, ip_hash, revoked_at FROM sessions WHERE user_id=? ORDER BY created_at DESC", [userId]);
  return rows.map((r) => ({
    id: r.id,
    isCurrent: r.id === currentSessionId,
    createdAt: r.created_at,
    lastUsedAt: r.last_used_at,
    expiresAt: r.expires_at,
    device: r.device_description || "Unknown device",
    revoked: Boolean(r.revoked_at),
  }));
}

async function revokeSession(db, userId, sessionId) {
  const row = await get(db, "SELECT id FROM sessions WHERE id=? AND user_id=?", [sessionId, userId]);
  if (!row) return false;
  await run(db, "UPDATE sessions SET revoked_at=COALESCE(revoked_at,?) WHERE id=? AND user_id=?", [new Date().toISOString(), sessionId, userId]);
  return true;
}

async function revokeOtherSessions(db, userId, currentSessionId) {
  await run(db, "UPDATE sessions SET revoked_at=COALESCE(revoked_at,?) WHERE user_id=? AND id<>?", [new Date().toISOString(), userId, currentSessionId]);
}

async function revokeAllSessions(db, userId) {
  await run(db, "UPDATE sessions SET revoked_at=COALESCE(revoked_at,?) WHERE user_id=?", [new Date().toISOString(), userId]);
}

async function cleanupExpiredSessions(db, { now = new Date(), batchSize = 100 } = {}) {
  const instant = now instanceof Date ? now : new Date(now);
  const nowIso = instant.toISOString();
  const cutoff = new Date(instant.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString();
  // Remove expired sessions and their refresh tokens in bounded batches. Recent expired
  // sessions are retained for audit for 30 days; revoked sessions follow the same retention.
  await run(db, "DELETE FROM session_refresh_tokens WHERE session_id IN (SELECT id FROM sessions WHERE expires_at <= ? LIMIT ?)", [nowIso, batchSize]);
  await run(db, "DELETE FROM sessions WHERE expires_at <= ? AND id IN (SELECT id FROM sessions WHERE expires_at <= ? LIMIT ?)", [nowIso, nowIso, batchSize]);
  await run(db, "DELETE FROM session_refresh_tokens WHERE session_id IN (SELECT id FROM sessions WHERE revoked_at IS NOT NULL AND revoked_at < ? LIMIT ?)", [cutoff, batchSize]);
  await run(db, "DELETE FROM sessions WHERE revoked_at IS NOT NULL AND revoked_at < ? AND id IN (SELECT id FROM sessions WHERE revoked_at IS NOT NULL AND revoked_at < ? LIMIT ?)", [cutoff, cutoff, batchSize]);
}

module.exports = {
  cookieName, csrfCookie, hash, random, setRefreshCookie, clearRefreshCookie, setCsrfCookie, clearCsrfCookie,
  issueAccess, makeSession, createSessionInTransaction, setSessionCookies, safeUser, ensureCsrf, ensureCsrfProof, csrfForRefresh, rotate, listSessions, revokeSession,
  revokeOtherSessions, revokeAllSessions, cleanupExpiredSessions, deviceDescription, ipHash,
  idleMsForRole, absoluteMsForRole,
  DEFAULT_MAX_CONCURRENT_SESSIONS, MAX_CONCURRENT_SESSIONS_LIMIT,
  parseMaxConcurrentSessions, configuredMaxConcurrentSessions, validateConfig,
  normalizeTimestamp, timestampMs,
  toTimestampMs: timestampMs,
  timestampToMs: timestampMs,
  toMs: timestampMs,
  asTimestampMs: timestampMs,
  parseTimestampMs: timestampMs,
  timestampToMilliseconds: timestampMs,
  toTimestampMilliseconds: timestampMs,
};
