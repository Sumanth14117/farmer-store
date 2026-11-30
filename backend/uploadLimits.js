// Process-local upload rate limiting. Each backend instance keeps its own window,
// so limits are per-instance and are documented as such; they are not a defence
// against a horizontally scaled attacker.
function createUploadRateLimiter({ max, windowMs = 60 * 60 * 1000, now = Date.now } = {}) {
  if (!Number.isSafeInteger(max) || max < 1) throw new Error("Upload rate limit requires a positive maximum");
  if (!Number.isSafeInteger(windowMs) || windowMs < 1000) throw new Error("Upload rate limit requires a positive window");
  const buckets = new Map();
  function prune(current) {
    if (buckets.size < 5000) return;
    for (const [key, bucket] of buckets) if (current >= bucket.resetAt) buckets.delete(key);
  }
  return {
    check(userId) {
      const key = String(userId);
      const current = now();
      let bucket = buckets.get(key);
      if (!bucket || current >= bucket.resetAt) {
        bucket = { count: 0, resetAt: current + windowMs };
        buckets.set(key, bucket);
      }
      if (bucket.count >= max) return { allowed: false, retryAfterMs: Math.max(0, bucket.resetAt - current), remaining: 0 };
      bucket.count += 1;
      prune(current);
      return { allowed: true, retryAfterMs: 0, remaining: Math.max(0, max - bucket.count) };
    },
    reset() {
      buckets.clear();
    }
  };
}
module.exports = { createUploadRateLimiter };
