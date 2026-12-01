// Targeted write throttling for expensive endpoints (checkout, reviews, farmer product writes).
// Buckets are keyed by the authenticated user id, falling back to the resolved client IP for
// unauthenticated traffic. Counters live in process memory only: with more than one backend
// process each process enforces its own window (documented in README known limitations).
function createWriteLimiter({ name = "write", max, windowMs, now = Date.now } = {}) {
  if (!Number.isSafeInteger(max) || max < 1) throw new Error(`The ${name} rate limit needs a positive maximum.`);
  if (!Number.isSafeInteger(windowMs) || windowMs < 1000) throw new Error(`The ${name} rate limit needs a window of at least one second.`);
  const buckets = new Map();
  function prune(current) {
    if (buckets.size < 5000) return;
    for (const [key, bucket] of buckets) if (current >= bucket.resetAt) buckets.delete(key);
  }
  return function writeLimit(req, res, next) {
    const key = req.user?.id ? `user:${req.user.id}` : `ip:${req.ip || req.socket?.remoteAddress || "unknown"}`;
    const current = now();
    let bucket = buckets.get(key);
    if (!bucket || current >= bucket.resetAt) {
      bucket = { count: 0, resetAt: current + windowMs };
      buckets.set(key, bucket);
    }
    bucket.count += 1;
    prune(current);
    res.set("RateLimit-Limit", String(max));
    res.set("RateLimit-Remaining", String(Math.max(0, max - bucket.count)));
    if (bucket.count > max) {
      res.set("Retry-After", String(Math.max(1, Math.ceil((bucket.resetAt - current) / 1000))));
      return res.status(429).json({ error: `Too many ${name} requests. Retry after the current window resets.` });
    }
    return next();
  };
}
module.exports = { createWriteLimiter };
