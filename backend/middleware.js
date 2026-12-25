const jwt = require("jsonwebtoken");
const { get, run } = require("./sqlite");
// Session deadlines may be PostgreSQL UTC text or ISO timestamps. Validate
// components before conversion because Date.parse normalizes invalid dates.
function timestampMs(value) {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number") return Number.isFinite(new Date(value).getTime()) ? value : NaN;
  if (typeof value !== "string") return NaN;
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(?:Z|([+-])(\d{2})(?::?(\d{2}))?)?$/.exec(value.trim());
  if (!match) return NaN;
  const [, y, mo, d, h, mi, s, fraction = "", sign, oh = "00", om = "00"] = match;
  const [year, month, day, hour, minute, second, offsetHour, offsetMinute] =
    [y, mo, d, h, mi, s, oh, om].map(Number);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > days[month - 1] ||
      hour > 23 || minute > 59 || second > 59 || offsetHour > 23 || offsetMinute > 59) return NaN;
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, Number(fraction.padEnd(3, "0").slice(0, 3)));
  const offset = (offsetHour * 60 + offsetMinute) * 60000;
  return date.getTime() - (sign === "+" ? offset : sign === "-" ? -offset : 0);
}
function createAuthMiddleware(db, secret) {
  return async function authenticate(req,res,next) {
    const parts=(req.get("authorization")||"").trim().split(/\s+/);
    if(parts.length!==2 || parts[0].toLowerCase()!=="bearer") return res.status(401).json({error:"Authentication required"});
    try {
      const claims=jwt.verify(parts[1],secret,{algorithms:["HS256"],issuer:"farmer-store",audience:"farmer-store-api"});
      const id=Number(claims.sub); if(!Number.isSafeInteger(id)||id<=0||typeof claims.sid!=="string") throw new Error("bad claims");
      const now=new Date().toISOString();
      const user=await get(db,"SELECT u.id,u.name,u.email,u.is_admin,u.role,u.status,u.created_at,u.phone,u.profile_image_url,u.google_sub,u.password_hash,u.email_verified,u.mfa_enabled,s.id AS session_id,s.mfa_completed_at,s.idle_expires_at,s.absolute_expires_at FROM users u JOIN sessions s ON s.user_id=u.id WHERE u.id=? AND s.id=? AND s.revoked_at IS NULL AND s.expires_at>?",[id,claims.sid,now]);
      // PostgreSQL returns UTC text with a space where SQLite may store ISO
      // text with a T. Compare instants, never their different representations.
      const deadlines = user ? [user.idle_expires_at, user.absolute_expires_at]
        .filter(value => value !== null && value !== undefined).map(timestampMs) : [];
      // Reject corrupt metadata without permanently revoking the session.
      if (deadlines.some(value => !Number.isFinite(value))) return res.status(401).json({error:"Invalid or expired session"});
      if(user && deadlines.some(value => value <= Date.now())) { await run(db,"UPDATE sessions SET revoked_at=COALESCE(revoked_at,?) WHERE id=?",[now,claims.sid]); return res.status(401).json({error:"Session expired"}); }
      if(!user||user.status!=="active"||(user.mfa_enabled && !user.mfa_completed_at)) return res.status(401).json({error:"Invalid or expired session"});
      req.user={...user,is_admin:user.role==="admin"};return next();
    } catch { return res.status(401).json({error:"Invalid or expired session"}); }
  };
}
function requireRoles(...roles) { return (req,res,next)=>req.user&&roles.includes(req.user.role)?next():res.status(403).json({error:"Insufficient permissions"}); }
const requireAdmin=requireRoles("admin");
function requireVerifiedEmail(req,res,next){ if(!req.user) return res.status(401).json({error:"Authentication required"}); if(req.user.role==="admin" && !req.user.email_verified) return res.status(403).json({error:"Verified email required"}); if(["customer","farmer"].includes(req.user.role) && req.user.email_verified!==true && req.user.email_verified!==1) { /* allow browsing; only enforce on sensitive routes applied per-route */ } return next(); }
function requireVerifiedEmailStrict(req,res,next){ if(!req.user) return res.status(401).json({error:"Authentication required"}); if(!req.user.email_verified) return res.status(403).json({error:"Email verification required"}); return next(); }
function createRateLimiter({ windowMs, max, globalMax, message = "Too many requests. Try again later.", now = Date.now, maxBuckets = 10000 }) {
  if (!Number.isSafeInteger(max) || max < 1) throw new Error("The rate limit needs a positive maximum.");
  if (!Number.isSafeInteger(windowMs) || windowMs < 1000) throw new Error("The rate limit needs a window of at least one second.");
  if (globalMax !== undefined && (!Number.isSafeInteger(globalMax) || globalMax < 1)) throw new Error("The global rate limit needs a positive maximum.");
  // The limiter is process-local. maxBuckets bounds memory under high-cardinality client
  // traffic. Expired buckets are pruned first. If the table is still full, new clients are
  // rejected (fail closed) instead of evicting active buckets, which would reset their
  // counters and accidentally grant unlimited requests. An optional aggregate cap also
  // limits public workloads that arrive from many distinct client IPs.
  const capacity = Number.isSafeInteger(maxBuckets) && maxBuckets > 0 ? maxBuckets : 10000;
  const buckets = new Map();
  const cleanupInterval = Math.max(1000, Math.min(windowMs, 60000));
  let globalBucket = null;
  function pruneExpired(current) {
    for (const [key, value] of buckets) if (value.resetAt <= current) buckets.delete(key);
  }
  function retryAfter(current) {
    let earliestReset = Infinity;
    for (const bucket of buckets.values()) earliestReset = Math.min(earliestReset, bucket.resetAt);
    return String(Math.max(1, Math.ceil(((Number.isFinite(earliestReset) ? earliestReset : current + windowMs) - current) / 1000)));
  }
  const cleanup = setInterval(() => pruneExpired(now()), cleanupInterval);
  cleanup.unref?.();
  function limiter(req, res, next) {
    const current = now();
    const key = req.ip || req.socket.remoteAddress || "unknown";
    let bucket = buckets.get(key);
    if (bucket && bucket.resetAt <= current) {
      buckets.delete(key);
      bucket = null;
    }
    if (bucket && bucket.count >= max) {
      res.set("RateLimit-Limit", String(max));
      res.set("RateLimit-Remaining", "0");
      res.set("Retry-After", String(Math.max(1, Math.ceil((bucket.resetAt - current) / 1000))));
      return res.status(429).json({ error: message });
    }
    if (!bucket) {
      if (!bucket && buckets.size >= capacity) {
        pruneExpired(current);
        if (buckets.size >= capacity) {
          res.set("RateLimit-Limit", String(max));
          res.set("RateLimit-Remaining", "0");
          res.set("Retry-After", retryAfter(current));
          return res.status(429).json({ error: message });
        }
      }
    }
    if (globalMax !== undefined) {
      if (!globalBucket || globalBucket.resetAt <= current) globalBucket = { count: 0, resetAt: current + windowMs };
      if (globalBucket.count >= globalMax) {
        res.set("RateLimit-Limit", String(globalMax));
        res.set("RateLimit-Remaining", "0");
        res.set("Retry-After", String(Math.max(1, Math.ceil((globalBucket.resetAt - current) / 1000))));
        return res.status(429).json({ error: message });
      }
    }
    if (!bucket) {
      bucket = { count: 0, resetAt: current + windowMs };
      buckets.set(key, bucket);
    }
    if (globalMax !== undefined) globalBucket.count += 1;
    bucket.count += 1;
    res.set("RateLimit-Limit", String(max));
    res.set("RateLimit-Remaining", String(Math.max(0, max - bucket.count)));
    return next();
  }
  limiter.bucketCount = () => buckets.size;
  limiter.maxBuckets = capacity;
  return limiter;
}
function safeErrorHandler(error,req,res,_next) { if(res.headersSent)return;if(error?.type==="entity.parse.failed"||error?.type==="entity.too.large")return res.status(error.type==="entity.too.large"?413:400).json({error:error.type==="entity.too.large"?"Request body is too large":"Malformed JSON request"});if(error?.message==="CORS origin denied")return res.status(403).json({error:"Origin not allowed"});return res.status(500).json({error:"Internal server error"}); }
module.exports={createAuthMiddleware,timestampMs,requireAdmin,requireRoles,requireVerifiedEmail,requireVerifiedEmailStrict,createRateLimiter,safeErrorHandler};
