const path = require("node:path");
require("dotenv").config({ path: process.env.ENV_FILE || path.join(__dirname, ".env") });
const securityMode = require("./securityMode");
const isProduction = securityMode.deploymentEnv === "production";
const orderAddressCrypto = require("./orderAddressCrypto");
const { readDatabaseConfig } = require("./databaseConfig");
const orderAddressEncryption = orderAddressCrypto.validateOrderAddressEncryptionConfig(process.env, { production: isProduction });
const configuredProcessCounts = ["INSTANCE_COUNT", "WEB_CONCURRENCY", "CLUSTER_WORKERS"].filter((key) => process.env[key] !== undefined && process.env[key] !== "").map((key) => {
  if (!/^\d+$/.test(process.env[key]) || Number(process.env[key]) !== 1) throw new Error(`${key} must be 1; this SQLite deployment supports one application process`);
  return [key, 1];
});
const jwtSecret = process.env.JWT_SECRET || "";
if (jwtSecret.length < 32 || /^(replace_with|your_jwt|change_me)/i.test(jwtSecret)) {
  throw new Error("Startup blocked: configure JWT_SECRET with a random value of at least 32 characters in backend/.env or the deployment environment.");
}
const allowedOrigins = (process.env.CORS_ALLOWED_ORIGINS || (isProduction ? "" : "http://127.0.0.1:5173"))
  .split(",").map((value) => value.trim()).filter(Boolean);
// Production frontend and backend are separate sites, so the session cookies must be
// SameSite=None there. Keep the configured value for local/test deployments.
const sameSite = (isProduction ? "none" : (process.env.SESSION_COOKIE_SAME_SITE || "lax")).toLowerCase();
if (!["lax", "strict", "none"].includes(sameSite)) throw new Error("SESSION_COOKIE_SAME_SITE must be Lax, Strict, or None.");
const cookieSecure = process.env.COOKIE_SECURE === "true" || isProduction;
const refreshTokenLifetimeMs = Number(process.env.REFRESH_TOKEN_LIFETIME_MS || 30 * 24 * 60 * 60 * 1000);
if (!Number.isSafeInteger(refreshTokenLifetimeMs) || refreshTokenLifetimeMs < 60 * 60 * 1000 || refreshTokenLifetimeMs > 90 * 24 * 60 * 60 * 1000) throw new Error("REFRESH_TOKEN_LIFETIME_MS must be between 1 hour and 90 days.");
if (sameSite === "none" && !cookieSecure) throw new Error("SameSite=None cookies require COOKIE_SECURE=true.");
function boundedInteger(name, fallback, min, max) {
  const raw = process.env[name];
  const value = raw === undefined || raw === "" ? fallback : Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`${name} must be an integer between ${min} and ${max}.`);
  return value;
}
function strictBoundedInteger(name, fallback, min, max) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  if (!/^\d+$/.test(raw)) throw new Error(`${name} must be a decimal integer between ${min} and ${max}.`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`${name} must be an integer between ${min} and ${max}.`);
  return value;
}
// Upload controls. Quotas are enforced per authenticated farmer id on the server;
// the hourly window is process-local (see README known limitations).
const uploadMaxBytesPerFarmer = boundedInteger("UPLOAD_MAX_BYTES_PER_FARMER", 100 * 1024 * 1024, 1024, 10 * 1024 * 1024 * 1024);
const uploadMaxUploadsPerHour = boundedInteger("UPLOAD_MAX_UPLOADS_PER_HOUR", 30, 1, 10000);
const uploadMinFreeBytes = boundedInteger("UPLOAD_MIN_FREE_BYTES", 50 * 1024 * 1024, 0, 10 * 1024 * 1024 * 1024);
const healthTimeoutMs = boundedInteger("HEALTH_TIMEOUT_MS", 1500, 100, 30000);
// Explicit reverse-proxy trust: the number of proxy hops trusted for req.ip. Empty/0 (the
// default) ignores X-Forwarded-For entirely, which is correct for direct connections.
const trustProxy = (() => {
  const raw = (process.env.TRUST_PROXY || "").trim();
  if (raw === "") return 0;
  if (!/^\d+$/.test(raw)) throw new Error("TRUST_PROXY must be the number of trusted reverse-proxy hops (0-10), or empty for direct connections.");
  const hops = Number(raw);
  if (!Number.isSafeInteger(hops) || hops > 10) throw new Error("TRUST_PROXY must be an integer between 0 and 10.");
  return hops;
})();
// Targeted write limits (process-local; see README known limitations).
// Unpaid checkout reservations hold stock for a bounded window. The default (30
// minutes) is long enough for a normal payment redirect and short enough that an
// abandoned cart returns its units quickly. The expiry worker sweeps every
// ORDER_RESERVATION_EXPIRY_INTERVAL_MS and claims up to
// ORDER_RESERVATION_EXPIRY_BATCH_SIZE overdue orders per sweep.
const orderReservationTtlMs = boundedInteger("ORDER_RESERVATION_TTL_MINUTES", 30, 1, 1440) * 60 * 1000;
const orderReservationExpiryIntervalMs = boundedInteger("ORDER_RESERVATION_EXPIRY_INTERVAL_MS", 60 * 1000, 1000, 24 * 60 * 60 * 1000);
const orderReservationExpiryBatchSize = boundedInteger("ORDER_RESERVATION_EXPIRY_BATCH_SIZE", 50, 1, 1000);
const paymentRetryWorkerEnabled = process.env.PAYMENT_RETRY_WORKER_ENABLED === undefined || process.env.PAYMENT_RETRY_WORKER_ENABLED === "" ? true : process.env.PAYMENT_RETRY_WORKER_ENABLED === "true";
const paymentRetryWorkerIntervalMs = boundedInteger("PAYMENT_RETRY_WORKER_INTERVAL_MS", 60 * 1000, 1000, 24 * 60 * 60 * 1000);
const paymentRetryWorkerBatchSize = boundedInteger("PAYMENT_RETRY_WORKER_BATCH_SIZE", 25, 1, 1000);
// PAYMENT_RETRY_WORKER_MAX_ATTEMPTS: maximum TOTAL application attempts per ingested
// event, including the initial failed application (which counts as attempt 1).
// Subsequent worker retries consume the remaining allowance. A successful
// application stops further retries. Permanent rejections and
// reconciliation-required outcomes are never automatically retried.
const paymentRetryWorkerMaxAttempts = boundedInteger("PAYMENT_RETRY_WORKER_MAX_ATTEMPTS", 10, 1, 1000);
const orderRateLimitMax = boundedInteger("ORDER_RATE_LIMIT_MAX", 30, 1, 10000);
const orderCancelRateLimitMax = boundedInteger("ORDER_CANCEL_RATE_LIMIT_MAX", 20, 1, 10000);
const orderRateLimitWindowMs = boundedInteger("ORDER_RATE_LIMIT_WINDOW_MS", 5 * 60 * 1000, 1000, 24 * 60 * 60 * 1000);
const reviewRateLimitMax = boundedInteger("REVIEW_RATE_LIMIT_MAX", 10, 1, 10000);
const reviewRateLimitWindowMs = boundedInteger("REVIEW_RATE_LIMIT_WINDOW_MS", 60 * 60 * 1000, 1000, 24 * 60 * 60 * 1000);
const productWriteRateLimitMax = boundedInteger("PRODUCT_WRITE_RATE_LIMIT_MAX", 60, 1, 10000);
const productWriteRateLimitWindowMs = boundedInteger("PRODUCT_WRITE_RATE_LIMIT_WINDOW_MS", 60 * 60 * 1000, 1000, 24 * 60 * 60 * 1000);
// Product browsing is a different activity from changing customer data. Each recorded
// view costs two writes (token issuance then consumption), so sharing the wishlist bucket
// let ordinary browsing exhaust unrelated customer operations. These two limits cover
// only the view-token endpoints; wishlist and history mutations keep PRODUCT_WRITE_*.
const viewTokenRateLimitMax = boundedInteger("VIEW_TOKEN_RATE_LIMIT_MAX", 120, 1, 10000);
const viewTokenRateLimitWindowMs = boundedInteger("VIEW_TOKEN_RATE_LIMIT_WINDOW_MS", 10 * 60 * 1000, 1000, 24 * 60 * 60 * 1000);
const viewActivityRateLimitMax = boundedInteger("VIEW_ACTIVITY_RATE_LIMIT_MAX", 120, 1, 10000);
const viewActivityRateLimitWindowMs = boundedInteger("VIEW_ACTIVITY_RATE_LIMIT_WINDOW_MS", 10 * 60 * 1000, 1000, 24 * 60 * 60 * 1000);
// All authenticated farmer-application changes share one per-user bucket so callers
// cannot avoid throttling by switching between create, submit and consent routes.
const farmerApplicationWriteRateLimitMax = boundedInteger("FARMER_APPLICATION_WRITE_RATE_LIMIT_MAX", 20, 1, 10000);
const farmerApplicationWriteRateLimitWindowMs = boundedInteger("FARMER_APPLICATION_WRITE_RATE_LIMIT_WINDOW_MS", 15 * 60 * 1000, 1000, 24 * 60 * 60 * 1000);
// Farmer analytics reads are authenticated, farmer-scoped aggregations over the orders
// table. The bucket is deliberately separate from marketplace and write limits so an
// analytics refresh can never block product management or checkout.
const farmerAnalyticsRateLimitMax = boundedInteger("FARMER_ANALYTICS_RATE_LIMIT_MAX", 120, 1, 10000);
const farmerAnalyticsRateLimitWindowMs = boundedInteger("FARMER_ANALYTICS_RATE_LIMIT_WINDOW_MS", 60 * 1000, 1000, 24 * 60 * 60 * 1000);
// Public marketplace reads are cheap individually but can become catalogue scans. Keep the
// default generous enough for normal browsing and configurable for deployment tuning.
const marketplaceReadRateLimitMax = boundedInteger("MARKETPLACE_READ_RATE_LIMIT_MAX", 120, 1, 100000);
const marketplaceReadRateLimitWindowMs = boundedInteger("MARKETPLACE_READ_RATE_LIMIT_WINDOW_MS", 60 * 1000, 1000, 24 * 60 * 60 * 1000);
const marketplaceReadGlobalRateLimitMax = boundedInteger("MARKETPLACE_READ_RATE_LIMIT_GLOBAL_MAX", 12000, 1, 1000000);
// Public product discovery reads share a separate budget from authenticated farmer
// management routes. Provide X-Forwarded-For trust through the existing TRUST_PROXY setting.
const productReadRateLimitMax = boundedInteger("PRODUCT_READ_RATE_LIMIT_MAX", 240, 1, 100000);
const productReadRateLimitWindowMs = boundedInteger("PRODUCT_READ_RATE_LIMIT_WINDOW_MS", 60 * 1000, 1000, 24 * 60 * 60 * 1000);
const productReadGlobalRateLimitMax = boundedInteger("PRODUCT_READ_RATE_LIMIT_GLOBAL_MAX", 24000, 1, 1000000);
// Process-local bucket storage is bounded to avoid unbounded memory under high-cardinality
// client-IP traffic. When full, new clients are rejected until expired buckets are pruned.
const rateLimitMaxBuckets = boundedInteger("RATE_LIMIT_MAX_BUCKETS", 10000, 100, 1000000);
const emailProviderTimeoutMs = boundedInteger("EMAIL_PROVIDER_TIMEOUT_MS", 10000, 100, 120000);
// M22 durable push delivery worker. The queue is always written when VAPID is
// configured; the worker is what actually delivers. The lease must outlive the
// network timeout so a live sender is never reclaimed by a second worker.
const pushNotificationWorkerEnabled = process.env.PUSH_NOTIFICATION_WORKER_ENABLED === undefined || process.env.PUSH_NOTIFICATION_WORKER_ENABLED === ""
  ? true
  : process.env.PUSH_NOTIFICATION_WORKER_ENABLED === "true";
const pushNotificationWorkerIntervalMs = boundedInteger("PUSH_NOTIFICATION_WORKER_INTERVAL_MS", 5000, 1000, 24 * 60 * 60 * 1000);
const pushNotificationWorkerBatchSize = boundedInteger("PUSH_NOTIFICATION_WORKER_BATCH_SIZE", 20, 1, 500);
// Bounded push resource policy (subscription cap, queue quotas, attempts, TTL,
// inactivity cleanup and worker concurrency). Invalid values fail startup here;
// the same reader falls back to documented defaults at runtime.
const pushPolicy = require("./pushPolicy").readPushPolicy();
if (pushPolicy.invalid.length) {
  throw new Error(`Invalid push notification settings: ${pushPolicy.invalid.join(", ")}. Check the documented bounds in docs/M22_ORDER_TRACKING_REAL_NOTIFICATIONS.md.`);
}
const pushNotificationMaxAttempts = pushPolicy.maxAttempts;
const pushNotificationJobTtlHours = pushPolicy.jobTtlHours;
const pushNotificationWorkerConcurrency = pushPolicy.workerConcurrency;
const pushMaxSubscriptionsPerUser = pushPolicy.maxSubscriptionsPerUser;
const pushMaxOutstandingJobsPerUser = pushPolicy.maxOutstandingJobsPerUser;
const pushMaxQueueSize = pushPolicy.maxQueueSize;
const pushSubscriptionInactiveDays = pushPolicy.inactiveDays;
const pushNotificationLeaseMs = boundedInteger("PUSH_NOTIFICATION_LEASE_MS", 60000, 1000, 10 * 60 * 1000);
const pushNotificationTimeoutMs = boundedInteger("PUSH_NOTIFICATION_TIMEOUT_MS", 10000, 100, 120000);
if (pushNotificationLeaseMs < pushNotificationTimeoutMs) throw new Error("PUSH_NOTIFICATION_LEASE_MS must be at least PUSH_NOTIFICATION_TIMEOUT_MS.");
// M15 registration OTP controls. Defaults are deliberately short-lived and
// conservative; every value is environment-configurable and validated at startup.
const otpExpiryMinutes = boundedInteger("OTP_EXPIRY_MINUTES", 10, 1, 30);
const otpMaxAttempts = boundedInteger("OTP_MAX_ATTEMPTS", 5, 1, 10);
const otpResendCooldownSeconds = boundedInteger("OTP_RESEND_COOLDOWN_SECONDS", 60, 15, 900);
const pendingRegistrationTtlHours = boundedInteger("PENDING_REGISTRATION_TTL_HOURS", 24, 1, 168);
const otpHashSecret = process.env.OTP_HASH_SECRET || jwtSecret;
if (otpHashSecret.length < 32) throw new Error("OTP_HASH_SECRET must contain at least 32 characters");
const reauthTokenCleanupIntervalMs = boundedInteger("REAUTH_TOKEN_CLEANUP_INTERVAL_MS", 60 * 60 * 1000, 60 * 1000, 24 * 60 * 60 * 1000);
const reauthTokenCleanupBatchSize = boundedInteger("REAUTH_TOKEN_CLEANUP_BATCH_SIZE", 100, 1, 1000);
const authRateLimitMax = strictBoundedInteger("AUTH_RATE_LIMIT_MAX", 10, 1, 1000000);
const authRateLimitWindowMs = strictBoundedInteger("AUTH_RATE_LIMIT_WINDOW_MS", 15 * 60 * 1000, 1000, 24 * 60 * 60 * 1000);
function requireProductionKey(name) {
  const value = process.env[name] || "";
  if (isProduction && !/^[0-9a-fA-F]{64}$/.test(value)) {
    throw new Error(`${name} must be a 32-byte hexadecimal key in production`);
  }
}
requireProductionKey("MFA_ENCRYPTION_KEY");
requireProductionKey("OAUTH_FLOW_ENCRYPTION_KEY");
const databaseConfiguration = readDatabaseConfig(process.env);

// Production safety validation (fail closed).
if (isProduction) {
  if (databaseConfiguration.client === "sqlite") {
    // DB_FILE must be an absolute path to a persistent location.
    const dbFile = String(process.env.DB_FILE || "").trim();
    if (!dbFile || dbFile === "undefined" || !path.isAbsolute(dbFile)) {
      throw new Error("Startup blocked: DB_FILE must be an absolute path to a persistent database file in production.");
    }
  }
  // Local storage requires an absolute path to persistent storage. Remote
  // providers must be explicitly configured with validated credentials; never
  // fall back to local disk in production.
  const storageProvider = String(process.env.STORAGE_PROVIDER || "local").trim().toLowerCase();
  if (storageProvider === "local") {
    const uploadDir = String(process.env.STORAGE_LOCAL_ROOT || process.env.UPLOAD_DIR || "").trim();
    if (!uploadDir || uploadDir === "undefined" || !path.isAbsolute(uploadDir)) {
      throw new Error("Startup blocked: UPLOAD_DIR must be an absolute path to persistent storage in production.");
    }
  } else if (storageProvider === "s3" || storageProvider === "supabase") {
    const { readS3Configuration } = require("./storageAdapter");
    const s3 = readS3Configuration(process.env, storageProvider);
    if (!s3.endpoint || !s3.accessKeyId || !s3.secretAccessKey) {
      throw new Error("Startup blocked: S3-compatible storage requires STORAGE_BUCKET, STORAGE_S3_ENDPOINT, STORAGE_S3_ACCESS_KEY_ID and STORAGE_S3_SECRET_ACCESS_KEY in production.");
    }
    let endpointUrl;
    try { endpointUrl = new URL(s3.endpoint); } catch {
      throw new Error("Startup blocked: STORAGE_S3_ENDPOINT must be a valid HTTPS URL in production.");
    }
    if (endpointUrl.protocol !== "https:") {
      throw new Error("Startup blocked: STORAGE_S3_ENDPOINT must use HTTPS in production.");
    }
  } else {
    throw new Error("Startup blocked: STORAGE_PROVIDER must be local, s3 or supabase.");
  }
  // TRUST_PROXY must be explicitly configured (even 0) so the operator decides.
  const _trustProxyRaw = String(process.env.TRUST_PROXY || "").trim();
  if (!_trustProxyRaw || _trustProxyRaw === "undefined") {
    throw new Error("Startup blocked: TRUST_PROXY must be explicitly set in production (0 for direct connections, or the proxy hop count).");
  }
  // Frontend URL must not be localhost.
  const frontendBase = String(process.env.FRONTEND_BASE_URL || "").trim();
  if (!frontendBase || frontendBase === "undefined" || /localhost|127\.0\.0\.1/i.test(frontendBase)) {
    throw new Error("Startup blocked: FRONTEND_BASE_URL must be a production HTTPS origin, not localhost.");
  }
  // CORS origins must be explicit and not localhost/wildcard.
  if (!allowedOrigins.length) {
    throw new Error("Startup blocked: CORS_ALLOWED_ORIGINS must list the production frontend origin.");
  }
  for (const origin of allowedOrigins) {
    if (origin === "*" || /localhost|127\.0\.0\.1/i.test(origin)) {
      throw new Error("Startup blocked: CORS_ALLOWED_ORIGINS must not contain wildcards or localhost origins in production.");
    }
  }
  // Google callback must not be localhost if OAuth is enabled.
  const _googleClientId = String(process.env.GOOGLE_CLIENT_ID || "").trim();
  if (_googleClientId && _googleClientId !== "undefined" && /localhost|127\.0\.0\.1/i.test(String(process.env.GOOGLE_CALLBACK_URL || "").trim())) {
    throw new Error("Startup blocked: GOOGLE_CALLBACK_URL must be a production URL when OAuth is enabled.");
  }
}

module.exports = Object.freeze({
  jwtSecret,
  port: Number(process.env.PORT || 4000),
  allowedOrigins,
  database: databaseConfiguration,
  databaseFile: process.env.DB_FILE || path.join(__dirname, "db.sqlite"),
  nodeEnv: process.env.NODE_ENV || "development",
  deploymentEnv: securityMode.deploymentEnv,
  isProduction,
  orderAddressActiveKeyVersion: orderAddressEncryption.activeKeyVersion,
  orderAddressSupportedKeyVersions: orderAddressEncryption.supportedKeyVersions,
  testSecurityBypass: securityMode.testSecurityBypass,
  configuredProcessCounts: Object.freeze(Object.fromEntries(configuredProcessCounts)),
  authRateLimitMax,
  authRateLimitWindowMs,
  accessTokenTtl: "10m",
  refreshTokenLifetimeMs,
  cookieSecure,
  cookieSameSite: sameSite,
  cookieDomain: process.env.COOKIE_DOMAIN || undefined,
  frontendBaseUrl: (process.env.FRONTEND_BASE_URL || "http://127.0.0.1:5173").replace(/\/$/, ""),
  googleClientId: process.env.GOOGLE_CLIENT_ID || "",
  googleClientSecret: process.env.GOOGLE_CLIENT_SECRET || "",
  googleCallbackUrl: process.env.GOOGLE_CALLBACK_URL || `http://127.0.0.1:${Number(process.env.PORT) > 0 ? Number(process.env.PORT) : 4000}/api/auth/google/callback`,
  pexelsApiKey: process.env.PEXELS_API_KEY || "",
  uploadMaxBytesPerFarmer,
  uploadMaxUploadsPerHour,
  uploadMinFreeBytes,
  healthTimeoutMs,
  trustProxy,
  orderReservationTtlMs,
  orderReservationExpiryIntervalMs,
  orderReservationExpiryBatchSize,
  paymentRetryWorkerEnabled,
  paymentRetryWorkerIntervalMs,
  paymentRetryWorkerBatchSize,
  paymentRetryWorkerMaxAttempts,
  orderRateLimitMax,
  orderRateLimitWindowMs,
  orderCancelRateLimitMax,
  reviewRateLimitMax,
  reviewRateLimitWindowMs,
  productWriteRateLimitMax,
  productWriteRateLimitWindowMs,
  viewTokenRateLimitMax,
  viewTokenRateLimitWindowMs,
  viewActivityRateLimitMax,
  viewActivityRateLimitWindowMs,
  farmerApplicationWriteRateLimitMax,
  farmerApplicationWriteRateLimitWindowMs,
  farmerAnalyticsRateLimitMax,
  farmerAnalyticsRateLimitWindowMs,
  marketplaceReadRateLimitMax,
  marketplaceReadRateLimitWindowMs,
  marketplaceReadGlobalRateLimitMax,
  productReadRateLimitMax,
  productReadRateLimitWindowMs,
  productReadGlobalRateLimitMax,
  rateLimitMaxBuckets,
  emailProviderTimeoutMs,
  pushNotificationWorkerEnabled,
  pushNotificationWorkerIntervalMs,
  pushNotificationWorkerBatchSize,
  pushNotificationWorkerConcurrency,
  pushNotificationMaxAttempts,
  pushNotificationLeaseMs,
  pushNotificationTimeoutMs,
  pushNotificationJobTtlHours,
  pushMaxSubscriptionsPerUser,
  pushMaxOutstandingJobsPerUser,
  pushMaxQueueSize,
  pushSubscriptionInactiveDays,
  otpExpiryMinutes,
  otpMaxAttempts,
  otpResendCooldownSeconds,
  pendingRegistrationTtlHours,
  otpHashSecret,
  reauthTokenCleanupIntervalMs,
  reauthTokenCleanupBatchSize,
});
