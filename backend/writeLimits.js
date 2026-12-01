// Targeted write throttling for expensive endpoints (checkout, reviews, farmer product writes).
// Buckets are keyed by the authenticated user id, falling back to the resolved client IP for
// unauthenticated traffic. Counters live in process memory only: with more than one backend
// process each process enforces its own window (documented in README known limitations).
// Storage is bounded and fails closed when full so high-cardinality traffic cannot grow memory
// without limit or reset an active writer's counter.
function createWriteLimiter({ name = "write", max, windowMs, now = Date.now, maxBuckets = 10000 } = {}) {
  if (!Number.isSafeInteger(max) || max < 1) throw new Error(`The ${name} rate limit needs a positive maximum.`);
  if (!Number.isSafeInteger(windowMs) || windowMs < 1000) throw new Error(`The ${name} rate limit needs a window of at least one second.`);
  const capacity = Number.isSafeInteger(maxBuckets) && maxBuckets > 0 ? maxBuckets : 10000;
  const buckets = new Map();
  let nextPruneAt = 0;
  const cleanupInterval = Math.max(1000, Math.min(windowMs, 60000));
  function pruneExpired(current) {
    for (const [key, bucket] of buckets) if (current >= bucket.resetAt) buckets.delete(key);
  }
  function pruneIfDue(current) {
    if (current < nextPruneAt) return;
    nextPruneAt = current + cleanupInterval;
    pruneExpired(current);
  }
  function retryAfter(current) {
    let earliestReset = Infinity;
    for (const bucket of buckets.values()) earliestReset = Math.min(earliestReset, bucket.resetAt);
    return String(Math.max(1, Math.ceil(((Number.isFinite(earliestReset) ? earliestReset : current + windowMs) - current) / 1000)));
  }
  const cleanup = setInterval(() => { nextPruneAt = now() + cleanupInterval; pruneExpired(now()); }, cleanupInterval);
  cleanup.unref?.();
  function writeLimit(req, res, next) {
    const key = req.user?.id ? `user:${req.user.id}` : `ip:${req.ip || req.socket?.remoteAddress || "unknown"}`;
    const current = now();
    let bucket = buckets.get(key);
    if (!bucket || current >= bucket.resetAt) {
      if (!bucket && buckets.size >= capacity) {
        pruneIfDue(current);
        if (buckets.size >= capacity) {
          res.set("RateLimit-Limit", String(max));
          res.set("RateLimit-Remaining", "0");
          res.set("Retry-After", retryAfter(current));
          return res.status(429).json({ error: `Too many ${name} requests. Retry after the current window resets.` });
        }
      }
      bucket = { count: 0, resetAt: current + windowMs };
      buckets.set(key, bucket);
    }
    bucket.count += 1;
    res.set("RateLimit-Limit", String(max));
    res.set("RateLimit-Remaining", String(Math.max(0, max - bucket.count)));
    if (bucket.count > max) {
      res.set("Retry-After", String(Math.max(1, Math.ceil((bucket.resetAt - current) / 1000))));
      return res.status(429).json({ error: `Too many ${name} requests. Retry after the current window resets.` });
    }
    return next();
  }
  writeLimit.bucketCount = () => buckets.size;
  writeLimit.maxBuckets = capacity;
  return writeLimit;
}
module.exports = { createWriteLimiter };
