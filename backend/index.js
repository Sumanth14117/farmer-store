const crypto = require("node:crypto");
const express = require("express");
const cors = require("cors");
let config;
try {
  config = require("./config");
} catch (error) {
  if (require.main === module) {
    console.error("Configuration error:", error?.stack || error?.message || error);
    process.exit(1);
  }
  throw error;
}
const { createDatabaseHandle, adaptDatabaseOption } = require("./databaseHandle");
const database = createDatabaseHandle(process.env);
const { closePostgresPool } = require("./postgres");
const { get } = require("./sqlite");
const {
  createAuthMiddleware,
  createRateLimiter,
  safeErrorHandler,
  requireVerifiedEmailStrict
} = require("./middleware");
const {
  createAuthRouter
} = require("./authRoutes");
const {
  createProductRouter
} = require("./productRoutes");
const {
  createOrderRouter
} = require("./orderRoutes");
const {
  createReviewRouter
} = require("./reviewRoutes");
const {
  createAdminRouter
} = require("./adminRoutes");
const {
  createProfileRouter
} = require("./profileRoutes");
const { createApplicantRouter, createAdminApplicationsRouter } = require("./farmerApplicationRoutes");
const { createAdminProductRouter } = require("./adminProductRoutes");
const { createAdminCategoryRouter } = require("./adminCategoryRoutes");
const { createAdminImageSourceRouter } = require("./adminImageSourceRoutes");
const { createAdminCouponRouter } = require("./couponRoutes");
const { createMarketplaceRouter } = require("./marketplaceRoutes");
const { createCatalogueRouter, createCatalogueImageRouter } = require("./catalogueRoutes");
const { createCombinedCatalogueRepository, getDefaultCatalogueRepository } = require("./catalogueRepository");
const { createWriteLimiter } = require("./writeLimits");
const { createCustomerExperienceRouter } = require("./customerExperienceRoutes");
const {
  createCustomerAddressRouter,
  createDeliveryOptionsRouter,
  createFarmerDeliverySettingsRouter,
} = require("./deliveryRoutes");
const { createFarmerAnalyticsRouter } = require("./farmerAnalytics");
const {
  createAdminOrderWorkflowRouter,
  createCustomerOrderTrackingRouter,
  createFarmerOrderRouter,
  createNotificationRouter,
} = require("./orderTrackingRoutes");
const { createPushRouter } = require("./pushRoutes");
const pushService = require("./pushService");
const { registerAdminOrderOversightRouter } = require("./adminOrderOversightRoutes");
const notificationQueue = require("./notificationQueue");
const { createWebPushTransport } = require("./pushTransport");
const { startReservationExpiryWorker, startPaymentApplicationRetryWorker } = require("./orderLifecycle");
const { startWorker: startEmailOutboxWorker } = require("./emailOutbox");
const { publicProductImagePredicate } = require("./imageRights");
const SRL = require("./securityRateLimit");
const HASH_LIMITER = require("./passwordResetHashLimiter");
const AS = require("./authSessions");
const securityMode = require("./securityMode");
const EO = require("./emailOutbox");
const OTP = require("./otpService");
const reauthCleanupModule = require("./reauthCleanup");
const startReauthCleanupWorker = (...args) => reauthCleanupModule.startReauthCleanupWorker(...args);
const { acquireInstanceLock } = require("./instanceLock");
const productImages = require("./productImageStorage");
const logger = require("./logger");
const { createPexelsProvider } = require("./pexelsProvider");
const { PUBLIC_PRODUCT_PREDICATE } = require("./productVisibility");
function parseCookies(req, _res, next) {
  const header = req.headers.cookie || "";
  req.cookies = {};
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    try {
      req.cookies[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
    } catch {}
  }
  next();
}
function createApp(options = {}) {
  const db = adaptDatabaseOption(options.database, database),
    secret = options.secret || config.jwtSecret,
    // The selected handle is the only database used by routes and services.
    sharedDatabase = options.sharedDatabase || db
  if (typeof secret !== "string" || secret.length < 32) throw new Error("A strong JWT_SECRET is required");
  const origins = options.allowedOrigins || config.allowedOrigins,
    auth = createAuthMiddleware(db, secret),
    pexelsProvider = options.pexelsProvider || createPexelsProvider({
      apiKey: options.pexelsApiKey === undefined ? config.pexelsApiKey : options.pexelsApiKey,
      fetchImpl: options.fetchImpl
    }),
    rateLimit = options.rateLimit || createRateLimiter({
      windowMs: config.authRateLimitWindowMs,
      max: config.authRateLimitMax,
      maxBuckets: config.rateLimitMaxBuckets
    }),
    marketplaceReadLimit = options.marketplaceRateLimit || createRateLimiter({
      windowMs: config.marketplaceReadRateLimitWindowMs,
      max: config.marketplaceReadRateLimitMax,
      globalMax: config.marketplaceReadGlobalRateLimitMax,
      maxBuckets: config.rateLimitMaxBuckets,
      message: "Too many marketplace requests. Try again later."
    }),
    productReadLimit = options.productReadRateLimit || createRateLimiter({
      windowMs: config.productReadRateLimitWindowMs,
      max: config.productReadRateLimitMax,
      globalMax: config.productReadGlobalRateLimitMax,
      maxBuckets: config.rateLimitMaxBuckets,
      message: "Too many product requests. Try again later."
    }),
    farmerApplicationWriteLimit = options.farmerApplicationWriteLimit || createWriteLimiter({
      name: "farmer application writes",
      max: config.farmerApplicationWriteRateLimitMax,
      windowMs: config.farmerApplicationWriteRateLimitWindowMs,
      maxBuckets: config.rateLimitMaxBuckets
    }),
    wishlistWriteLimit = options.wishlistWriteLimit || createWriteLimiter({
      name: "wishlist and history writes",
      max: config.productWriteRateLimitMax,
      windowMs: config.productWriteRateLimitWindowMs,
      maxBuckets: config.rateLimitMaxBuckets
    }),
    viewTokenLimit = options.viewTokenLimit || createWriteLimiter({
      name: "product view token issuance",
      max: config.viewTokenRateLimitMax,
      windowMs: config.viewTokenRateLimitWindowMs,
      maxBuckets: config.rateLimitMaxBuckets
    }),
    viewActivityLimit = options.viewActivityLimit || createWriteLimiter({
      name: "product view recording",
      max: config.viewActivityRateLimitMax,
      windowMs: config.viewActivityRateLimitWindowMs,
      maxBuckets: config.rateLimitMaxBuckets
    }),
    farmerAnalyticsLimit = options.farmerAnalyticsLimit || createWriteLimiter({
      name: "farmer analytics",
      max: config.farmerAnalyticsRateLimitMax,
      windowMs: config.farmerAnalyticsRateLimitWindowMs,
      maxBuckets: config.rateLimitMaxBuckets
    }),
    app = express();
  // Admin access requires both account-level MFA enrollment and a session that actually
  // completed the second factor. The session marker comes only from the server-side MFA
  // verification transaction, never from a request header, body or access token.
  function enforceAdminMfa(req, res, next) {
    if (securityMode.testSecurityBypass || req.user?.role !== "admin") return next();
    if (!req.user.mfa_enabled) return res.status(403).json({ error: "MFA enrollment required" });
    if (!req.user.mfa_completed_at) return res.status(403).json({ error: "MFA verification required" });
    return next();
  }
  app.disable("x-powered-by");
  // Disable ETag/conditional responses globally so sensitive API responses cannot be
  // served as 304 Not Modified and accidentally retained by caches.
  app.set("etag", false);
  // Only the explicitly configured number of proxy hops is trusted; the default 0 ignores
  // X-Forwarded-For so clients cannot spoof their address for rate limiting.
  app.set("trust proxy", options.trustProxy === undefined ? config.trustProxy : options.trustProxy);
  // Server-generated correlation ID for audit and operational tracing. Client-supplied
  // values are never trusted: every request gets a fresh cryptographically random ID so an
  // actor cannot choose or forge the ID recorded against an admin activity event.
  app.use((req, res, next) => {
    req.id = crypto.randomUUID();
    res.set("X-Request-Id", req.id);
    next();
  });
  // Global security headers and conservative cache policy. Installed before CORS, body
  // parsing, cookie parsing and routing so every response (including CORS rejections,
  // authentication failures, rate-limit responses, 404s and centralized errors) carries
  // the headers. Security headers are baseline only; HSTS is added only when Express
  // considers the request secure under the trusted proxy configuration.
  app.use((req, res, next) => {
    // Ensure error/redirect responses are never cached even on otherwise public paths.
    const originalStatus = res.status.bind(res);
    res.status = function (code) {
      if (typeof code === "number" && code >= 400) {
        res.set("Cache-Control", "no-store");
        res.set("Pragma", "no-cache");
      }
      return originalStatus(code);
    };
    res.set("X-Content-Type-Options", "nosniff");
    res.set("X-Frame-Options", "DENY");
    res.set("Referrer-Policy", "strict-origin-when-cross-origin");
    res.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    res.set("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
    if (req.secure) res.set("Strict-Transport-Security", "max-age=31536000");
    const path = req.path || "";
    const isApi = path.startsWith("/api/") || path === "/health";
    // Public cacheability is an explicit, narrow allowlist. Only genuinely public product
    // reads and the public marketplace may omit no-store; authenticated owner paths such as
    // /api/products/mine are intentionally excluded.
    const isPublicProductPath =
      path === "/api/products" || path === "/api/products/" ||
      path === "/api/products/categories" || path === "/api/products/categories/" ||
      /^\/api\/products\/([1-9][0-9]*)\/?$/.test(path);
    const publicCacheable = req.method === "GET" && (isPublicProductPath || /^\/api\/marketplace(\/|$)/.test(path));
    // Valid CORS preflight responses keep the configured Access-Control-Max-Age lifetime.
    // Rejected or erroneous preflights still receive no-store through the status hook below.
    const origin = req.get("origin");
    const originAllowed = !origin || origins.includes(origin);
    const isPreflight = req.method === "OPTIONS" && Boolean(origin) && Boolean(req.get("access-control-request-method"));
    if (isApi && !publicCacheable && !(isPreflight && originAllowed)) {
      res.set("Cache-Control", "no-store");
      res.set("Pragma", "no-cache");
    }
    next();
  });
  app.use(cors({
    origin(origin, callback) {
      if (!origin || origins.includes(origin)) return callback(null, true);
      return callback(new Error("CORS origin denied"));
    },
    credentials: true,
    methods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "Idempotency-Key", "X-CSRF-Token"],
    maxAge: 600
  }));
  app.use(express.json({
    limit: "32kb",
    strict: true
  }));
  app.use(parseCookies);
  app.use((req, res, next) => {
    if (["POST", "PATCH", "PUT", "DELETE"].includes(req.method) && req.headers.origin && !origins.includes(req.headers.origin)) return res.status(403).json({
      error: "Origin not allowed"
    });
    next();
  });
  // Liveness: process is alive. Lightweight, no dependencies.
  app.get("/healthz", (_req, res) => res.status(200).json({ ok: true, status: "live" }));
  app.get("/health", async (_req, res) => {
    let timer;
    try {
      const result = await Promise.race([
        sharedDatabase.query("SELECT 1 AS ok"),
        new Promise((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error("health_timeout")), config.healthTimeoutMs);
          timer.unref?.();
        })
      ]);
      if (!result || !Array.isArray(result.rows) || Number(result.rows[0]?.ok) !== 1) {
        throw new Error("health_probe_failed");
      }
      return res.json({ ok: true, client: sharedDatabase.client });
    } catch {
      return res.status(503).json({ ok: false, error: "Service unavailable" });
    } finally {
      clearTimeout(timer);
    }
  });
  app.get("/ready", async (_req, res) => {
    let timer;
    try {
      const storageProbe = Promise.resolve()
        .then(() => productImages.getStorageProvider().healthCheck())
        .then((result) => result || { ok: false });
      const [result, storage] = await Promise.race([
        Promise.all([sharedDatabase.query("SELECT 1 AS ok"), storageProbe]),
        new Promise((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error("readiness_timeout")), config.healthTimeoutMs);
          timer.unref?.();
        })
      ]);
      if (!result || !Array.isArray(result.rows) || Number(result.rows[0]?.ok) !== 1) {
        throw new Error("readiness_probe_failed");
      }
      if (!storage || storage.ok !== true) {
        return res.status(503).json({ ok: false, status: "not_ready", error: "Service unavailable" });
      }
      return res.json({ ok: true, status: "ready", client: sharedDatabase.client, storage: storage.provider || "unknown" });
    } catch {
      return res.status(503).json({ ok: false, status: "not_ready", error: "Service unavailable" });
    } finally {
      clearTimeout(timer);
    }
  });
  app.use("/api/auth", createAuthRouter({
    db,
    secret,
    auth,
    rateLimit,
    googleClient: options.googleClient,
    enumerationTimer: options.enumerationTimer,
    emailChangeAdmit: options.emailChangeAdmit,
    resetPasswordFn: options.resetPasswordFn,
    passwordResetAdmit: options.passwordResetAdmit,
  }));
  app.use("/api/profile", createProfileRouter({
    db,
    auth
  }));
  app.use("/api/farmer-applications", (req,res,next)=>{ auth(req,res,(e)=>{ if(e) return; if(!req.user?.email_verified) return res.status(403).json({error:"Email verification required"}); next(); }); }, createApplicantRouter({ db, auth, applicationWriteLimit: farmerApplicationWriteLimit, sharedDb: sharedDatabase }));
  app.use("/api/admin/farmer-applications", (req, res, next) => { auth(req, res, (e) => { if (e) return; if (!req.user?.email_verified) return res.status(403).json({ error: "Email verification required" }); return enforceAdminMfa(req, res, next); }); }, createAdminApplicationsRouter({ db, auth, applicationWriteLimit: farmerApplicationWriteLimit }));
  app.use("/api/admin/products/categories", (req, res, next) => { auth(req, res, (e) => { if (e) return; if (!req.user?.email_verified) return res.status(403).json({ error: "Email verification required" }); return enforceAdminMfa(req, res, next); }); }, createAdminCategoryRouter({ db, auth, sharedDb: sharedDatabase }));
  app.use("/api/admin/image-sources", (req, res, next) => { auth(req, res, (e) => { if (e) return; if (!req.user?.email_verified) return res.status(403).json({ error: "Email verification required" }); return enforceAdminMfa(req, res, next); }); }, createAdminImageSourceRouter({ db, auth, pexelsProvider, rateLimitMaxBuckets: config.rateLimitMaxBuckets }));
  app.use("/api/admin/coupons", (req, res, next) => { auth(req, res, (e) => { if (e) return; if (!req.user?.email_verified) return res.status(403).json({ error: "Email verification required" }); return enforceAdminMfa(req, res, next); }); }, createAdminCouponRouter({ db, auth, sharedDb: sharedDatabase }));
  app.use("/api/admin/products", (req, res, next) => { auth(req, res, (e) => { if (e) return; if (!req.user?.email_verified) return res.status(403).json({ error: "Email verification required" }); return enforceAdminMfa(req, res, next); }); }, createAdminProductRouter({ db, auth, sharedDb: sharedDatabase }));
  app.use("/api/farmer/analytics", createFarmerAnalyticsRouter({
    db,
    auth,
    analyticsLimit: farmerAnalyticsLimit
  }));
  app.use("/api/customer/addresses", createCustomerAddressRouter({ db, auth }));
  app.use("/api/farmer/delivery-settings", createFarmerDeliverySettingsRouter({ db, auth }));
  app.use("/api/orders/delivery-options", createDeliveryOptionsRouter({ db, auth }));
  app.use("/api/order-tracking", createCustomerOrderTrackingRouter({ db, auth }));
  app.use("/api/farmer/orders", createFarmerOrderRouter({ db, auth }));
  app.use("/api/admin/order-requests", (req, res, next) => {
    auth(req, res, (e) => {
      if (e) return;
      if (!req.user?.email_verified) return res.status(403).json({ error: "Email verification required" });
      return enforceAdminMfa(req, res, next);
    });
  }, createAdminOrderWorkflowRouter({ db, auth }));
  app.use("/api/admin/order-oversight", (req, res, next) => {
    auth(req, res, (e) => {
      if (e) return;
      if (!req.user?.email_verified) return res.status(403).json({ error: "Email verification required" });
      return enforceAdminMfa(req, res, next);
    });
  }, registerAdminOrderOversightRouter({ db, auth, sharedDb: sharedDatabase }));
  app.use("/api/notifications/push", createPushRouter({ db, auth, sharedDb: sharedDatabase }));
  app.use("/api/notifications", createNotificationRouter({ db, auth }));
  app.use("/api/customer-experience", createCustomerExperienceRouter({
    db,
    auth,
    wishlistWriteLimit,
    viewTokenLimit,
    viewActivityLimit,
    tokenCleanupIntervalMs: options.tokenCleanupIntervalMs
  }));
  app.get("/api/product-images/:key", (req, res, next) => req.get("authorization") ? auth(req, res, next) : next(), async (req, res) => {
    res.set("Cache-Control", "no-store");
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.(jpg|png|webp)$/i.test(req.params.key)) {
      return res.status(404).json({ error: "Image not found" });
    }
    try {
      const image = await get(db, `SELECT pi.rights_status,p.owner_user_id,
        u.status AS owner_status,u.role AS owner_role,a.status AS application_status,
        ((${PUBLIC_PRODUCT_PREDICATE}) AND ${publicProductImagePredicate("pi")}) AS is_public
        FROM product_images pi JOIN products p ON p.id=pi.product_id
        LEFT JOIN users u ON u.id=p.owner_user_id
        LEFT JOIN farmer_applications a ON a.user_id=u.id
        WHERE pi.storage_key=?`, [req.params.key]);
      if (!image) return res.status(404).json({ error: "Image not found" });
      const publicAccess = Boolean(image.is_public);
      const ownerAccess = req.user?.id === image.owner_user_id &&
        image.owner_status === "active" && image.owner_role === "farmer" &&
        image.application_status === "approved";
      if (!publicAccess && req.user?.role !== "admin" && !ownerAccess) return res.status(404).json({ error: "Image not found" });
      const stored = await productImages.readImage(req.params.key);
      if (!stored) return res.status(404).json({ error: "Image not found" });
      // Do not let a client retain a public image after its listing is archived or deleted.
      res.set({ "Content-Type": stored.mimeType, "Content-Length": String(stored.buffer.length), "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'; sandbox", "Cross-Origin-Resource-Policy": "cross-origin" });
      return res.send(stored.buffer);
    } catch { return res.status(404).json({ error: "Image not found" }); }
  });
  app.use("/api/marketplace", marketplaceReadLimit, createMarketplaceRouter({ db }));
  // Read-only M14 agricultural product catalogue. This route serves the catalogue master
  // and verified licensed images only; it never exposes catalogue placeholders as offers.
  const demoMarketplaceEnabled = process.env.DEMO_MARKETPLACE_ENABLED === "true" || process.env.DEMO_MARKETPLACE === "true";
  // The production catalogue always contains all 200 products (80 M13 + 120 M14).
  // Demo marketplace flags control demo offer visibility only.
  const catalogueRepository = createCombinedCatalogueRepository();
  app.use("/api/catalogue", marketplaceReadLimit, createCatalogueRouter({ db: sharedDatabase, catalogue: catalogueRepository }));
  app.use("/api/catalogue-images", createCatalogueImageRouter({ catalogue: catalogueRepository }));
  app.use("/api/products/:productId/reviews", createReviewRouter({
    db,
    auth
  }));
  // Public product discovery reads get their own bounded limiter. Authenticated farmer
  // management paths (/api/products/mine...) and all writes bypass this public read budget.
  function publicProductReadLimit(req, res, next) {
    if (req.method !== "GET" && req.method !== "HEAD") return next();
    const pathname = (req.originalUrl || req.url || "").split("?")[0];
    if (pathname === "/api/products/mine" || pathname.startsWith("/api/products/mine/")) return next();
    return productReadLimit(req, res, next);
  }
  app.use("/api/products", publicProductReadLimit, createProductRouter({
    db,
    auth
  }));
  app.use("/api/orders", (req,res,next)=>{ if(req.method==="GET"||req.method==="OPTIONS") return next(); auth(req,res,(e)=>{ if(e) return; if(!req.user?.email_verified) return res.status(403).json({error:"Email verification required"}); next(); }); }, createOrderRouter({
    db,
    auth,
    reservationTtlMs: options.orderReservationTtlMs,
    now: options.now
  }));
  app.use("/api/admin", (req, res, next) => {
    auth(req, res, (e) => {
      if (e) return;
      if (!req.user?.email_verified) return res.status(403).json({ error: "Email verification required" });
      return enforceAdminMfa(req, res, next);
    });
  }, createAdminRouter({ db, auth, now: options.now, sharedDb: sharedDatabase }));
  app.use((_req, res) => res.status(404).json({
    error: "Route not found"
  }));
  app.use(safeErrorHandler);
  return app;
}
const app = createApp();
let shuttingDown = false;
let shutdownPromise = null;
const SHUTDOWN_TIMEOUT_MS = Math.max(1000, Number(process.env.SHUTDOWN_TIMEOUT_MS || 10000));
let serverHandle = null;

const singleton = {
  lockHandle: null,
  acquisitionPromise: null,
  retryTimer: null,
  retryAttempt: 0,
  workersStarted: false,
  workersStarting: false,
  workersStartingPromise: null,
  stopRequested: false,
  lockLost: false,
  reacquisitionPending: false,
  currentOptions: {},
  currentAcquireLock: null,
  handles: {
    cleanupTimer: null,
    cleanupInFlight: null,
    reauth: null,
    expiry: null,
    retry: null,
    email: null,
    push: null,
  },
};

let workerCleanupPromise = null;
let expiryWorkerHandle = null;
let retryWorkerHandle = null;
let reauthCleanupWorkerHandle = null;
let pushWorkerHandle = null;

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

function clearLockRetryTimer() {
  if (singleton.retryTimer) {
    clearTimeout(singleton.retryTimer);
    singleton.retryTimer = null;
  }
}

function lockRetryDelay(options = {}) {
  const base = Math.max(100, Number(options.lockRetryMs ?? process.env.INSTANCE_LOCK_RETRY_MS ?? 500));
  const max = Math.max(base, Number(options.lockRetryMaxMs ?? process.env.INSTANCE_LOCK_RETRY_MAX_MS ?? 5000));
  const jitterMax = Math.max(0, Number(options.lockRetryJitterMs ?? process.env.INSTANCE_LOCK_RETRY_JITTER_MS ?? 250));
  const attempt = singleton.retryAttempt;
  singleton.retryAttempt += 1;
  const exponential = Math.min(max, base * Math.pow(2, attempt));
  const jitter = Math.floor(Math.random() * (jitterMax + 1));
  return Math.min(max, exponential + jitter);
}

function scheduleLockAcquisition(delay, options, acquireLock) {
  if (shuttingDown) return;
  if (singleton.retryTimer) return;
  if (singleton.acquisitionPromise) {
    singleton.reacquisitionPending = true;
    return;
  }
  if (singleton.lockHandle) return;
  singleton.reacquisitionPending = false;
  singleton.retryTimer = setTimeout(() => {
    singleton.retryTimer = null;
    void tryAcquireLock(options, acquireLock);
  }, delay);
  singleton.retryTimer.unref?.();
}

async function performStopSingletonWorkers() {
  if (workerCleanupPromise) return workerCleanupPromise;
  workerCleanupPromise = (async () => {
    try { if (expiryWorkerHandle) { const p = expiryWorkerHandle.stop(); if (p && typeof p.then === "function") await p; } } catch {}
    try { if (retryWorkerHandle) { const p = retryWorkerHandle.stop(); if (p && typeof p.then === "function") await p; } } catch {}
    try { if (reauthCleanupWorkerHandle) await reauthCleanupWorkerHandle.stop(); } catch {}
    try { if (pushWorkerHandle) { await pushWorkerHandle.stop(); pushWorkerHandle = null; } } catch {}
    pushService.setWorkerState({ available: false, reason: "shutting_down" });
    expiryWorkerHandle = null;
    retryWorkerHandle = null;
    reauthCleanupWorkerHandle = null;
    try { if (global.__emailOutboxWorker) { await Promise.resolve(global.__emailOutboxWorker.stop()); global.__emailOutboxWorker = null; } } catch {}
    try { if (singleton.handles.cleanupTimer) { clearInterval(singleton.handles.cleanupTimer); singleton.handles.cleanupTimer = null; } } catch {}
    try { if (singleton.handles.cleanupInFlight) await singleton.handles.cleanupInFlight; } catch {}
    global.__m3CleanupHandle = null;
    singleton.handles.reauth = null;
    singleton.handles.expiry = null;
    singleton.handles.retry = null;
    singleton.handles.email = null;
    singleton.handles.push = null;
    singleton.workersStarted = false;
    singleton.stopRequested = false;
  })().finally(() => { workerCleanupPromise = null; });
  return workerCleanupPromise;
}

async function stopSingletonWorkers() {
  if (workerCleanupPromise) return workerCleanupPromise;
  if (singleton.workersStarting && singleton.workersStartingPromise) {
    singleton.stopRequested = true;
    try { await singleton.workersStartingPromise; } catch {}
  }
  return performStopSingletonWorkers();
}

async function startSingletonWorkers(options = {}) {
  if (workerCleanupPromise) await workerCleanupPromise;
  if (shuttingDown || singleton.stopRequested || !singleton.lockHandle) return;
  if (singleton.workersStarting && singleton.workersStartingPromise) return singleton.workersStartingPromise;
  if (singleton.workersStarted || singleton.workersStarting) return;
  singleton.workersStarting = true;
  singleton.workersStartingPromise = (async () => {
    const ensureLock = () => {
      if (shuttingDown || singleton.stopRequested || !singleton.lockHandle) throw new Error("singleton_start_aborted");
    };
    if (!singleton.handles.cleanupTimer) {
      const runCleanup = () => {
        if (shuttingDown || singleton.stopRequested || global.__m3CleanupInFlight) return global.__m3CleanupInFlight;
        global.__m3CleanupInFlight = (async () => {
          try { await AS.cleanupExpiredSessions(database); } catch {}
          try { await SRL.cleanup(database); } catch {}
          try { await OTP.cleanupExpiredRegistrations(database); } catch {}
        })().finally(() => { global.__m3CleanupInFlight = null; });
        return global.__m3CleanupInFlight;
      };
      void runCleanup();
      const timer = setInterval(() => { void runCleanup(); }, 60 * 60 * 1000);
      timer.unref?.();
      singleton.handles.cleanupTimer = timer;
      global.__m3CleanupHandle = timer;
    }
    ensureLock();
    if (!reauthCleanupWorkerHandle) {
      reauthCleanupWorkerHandle = startReauthCleanupWorker(database, {
        intervalMs: config.reauthTokenCleanupIntervalMs,
        batchSize: config.reauthTokenCleanupBatchSize,
        onError: () => console.error("Reauthentication-token cleanup failed; retrying on the next interval."),
      });
      await reauthCleanupWorkerHandle.ready;
      singleton.handles.reauth = reauthCleanupWorkerHandle;
    }
    ensureLock();
    await productImages.cleanupOrphanedImages(database);
    ensureLock();
    if (!expiryWorkerHandle) {
      expiryWorkerHandle = startReservationExpiryWorker(database, {
        intervalMs: config.orderReservationExpiryIntervalMs,
        batchSize: config.orderReservationExpiryBatchSize,
        isShuttingDown: () => shuttingDown,
        onError: () => console.error("Order reservation expiry sweep failed; retrying on the next interval.")
      });
      singleton.handles.expiry = expiryWorkerHandle;
    }
    if (config.paymentRetryWorkerEnabled && !retryWorkerHandle) {
      retryWorkerHandle = startPaymentApplicationRetryWorker(database, {
        intervalMs: config.paymentRetryWorkerIntervalMs,
        batchSize: config.paymentRetryWorkerBatchSize,
        maxAttempts: config.paymentRetryWorkerMaxAttempts,
        isShuttingDown: () => shuttingDown,
        onError: () => console.error("Payment application retry sweep failed; retrying on the next interval.")
      });
      singleton.handles.retry = retryWorkerHandle;
    }
    ensureLock();
    if (!global.__emailOutboxWorker) {
      try { global.__emailOutboxWorker = startEmailOutboxWorker(database, { intervalMs: 5000, timeoutMs: config.emailProviderTimeoutMs }); singleton.handles.email = global.__emailOutboxWorker; } catch (e) { console.error("Email outbox worker not started:", e.message); }
    }
    ensureLock();
    if (config.pushNotificationWorkerEnabled && !pushWorkerHandle) {
      try {
        const transport = createWebPushTransport({ timeoutMs: config.pushNotificationTimeoutMs });
        if (!transport.configured) {
          console.error(`Push delivery is unavailable (${transport.reason || "not_configured"}); the queue will expire old jobs truthfully.`);
        }
        pushWorkerHandle = notificationQueue.startWorker(database, {
          transport,
          intervalMs: config.pushNotificationWorkerIntervalMs,
          batchSize: config.pushNotificationWorkerBatchSize,
          concurrency: config.pushNotificationWorkerConcurrency,
          leaseMs: config.pushNotificationLeaseMs,
          timeoutMs: config.pushNotificationTimeoutMs,
          onError: (error) => console.error(`Push notification worker failed; retrying on the next interval. code=${error?.code || "unknown"} message=${error?.message || "unknown"}`),
        });
        await pushWorkerHandle.ready;
        singleton.handles.push = pushWorkerHandle;
        pushService.reportWorkerStarted({ transport });
      } catch {
        console.error("Push notification worker did not start; push delivery is reported as unavailable.");
        pushService.setWorkerState({ available: false, reason: "worker_start_failed" });
        pushService.setTransportState({ configured: false, reason: "worker_start_failed" });
        pushWorkerHandle = null;
        singleton.handles.push = null;
      }
    } else if (!config.pushNotificationWorkerEnabled) {
      pushService.setWorkerState({ available: false, reason: "worker_disabled" });
    }
    ensureLock();
    singleton.workersStarted = true;
    if (typeof options.onSingletonWorkersStarted === "function") options.onSingletonWorkersStarted();
    console.log("Singleton workers started");
  })();
  try {
    await singleton.workersStartingPromise;
  } catch (error) {
    console.error("Singleton worker startup failed:", error?.message || error);
    if (workerCleanupPromise) await workerCleanupPromise.catch(() => {});
    else await performStopSingletonWorkers();
    throw error;
  } finally {
    singleton.workersStarting = false;
    singleton.workersStartingPromise = null;
  }
}

async function handleLockLost(error, options, acquireLock) {
  if (shuttingDown) return;
  console.error("Instance lock lost; keeping HTTP API online and reacquiring.", error?.message || error);
  singleton.lockHandle = null;
  global.__instanceLock = null;
  singleton.lockLost = true;
  singleton.reacquisitionPending = true;
  clearLockRetryTimer();
  const opts = options || singleton.currentOptions || {};
  const lockFn = acquireLock || singleton.currentAcquireLock || acquireInstanceLock;
  if (singleton.workersStarting && singleton.workersStartingPromise) {
    singleton.stopRequested = true;
    singleton.workersStartingPromise
      .then(() => performStopSingletonWorkers())
      .catch(() => performStopSingletonWorkers())
      .finally(() => {
        if (!shuttingDown) scheduleLockAcquisition(0, opts, lockFn);
      });
    return;
  }
  await performStopSingletonWorkers();
  if (!shuttingDown) scheduleLockAcquisition(0, opts, lockFn);
}

async function tryAcquireLock(options = {}, acquireLock = acquireInstanceLock) {
  if (shuttingDown) return;
  if (singleton.lockHandle) return;
  if (singleton.acquisitionPromise) return singleton.acquisitionPromise;
  singleton.currentOptions = options;
  singleton.currentAcquireLock = acquireLock;
  let retryDelay = null;
  let workerStartupFailed = false;
  let lockLostDuringAcquisition = false;
  singleton.acquisitionPromise = (async () => {
    try {
      clearLockRetryTimer();
      const lock = await acquireLock(database, {
        ttlMs: options.instanceLockTtlMs,
        heartbeatMs: options.instanceLockHeartbeatMs,
        ownerId: options.instanceLockOwnerId,
        hostname: options.instanceLockHostname,
        pid: options.instanceLockPid,
        onLockLost: (lockError) => {
          lockLostDuringAcquisition = true;
          console.error("Instance lock lost; keeping HTTP API online and reacquiring.", lockError?.message || lockError);
          void handleLockLost(lockError, options, acquireLock);
        },
      });
      if (shuttingDown) {
        await lock.release().catch(() => {});
        return;
      }
      if (lockLostDuringAcquisition) {
        await lock.release().catch(() => {});
        singleton.lockHandle = null;
        global.__instanceLock = null;
      } else {
        singleton.reacquisitionPending = false;
        singleton.lockHandle = lock;
        global.__instanceLock = lock;
        singleton.lockLost = false;
        singleton.retryAttempt = 0;
        if (shuttingDown) {
          await lock.release().catch(() => {});
          singleton.lockHandle = null;
          global.__instanceLock = null;
          return;
        }
        try {
          await startSingletonWorkers(options);
        } catch (error) {
          console.error("Singleton worker startup failed:", error?.message || error);
          if (lockLostDuringAcquisition) {
            // handleLockLost already scheduled cleanup and reacquisition.
          } else {
            await lock.release().catch(() => {});
            singleton.lockHandle = null;
            global.__instanceLock = null;
            workerStartupFailed = true;
            retryDelay = lockRetryDelay(options);
          }
        }
      }
    } catch (error) {
      if (error?.code === "INSTANCE_LOCKED") {
        console.log("Instance lock is held by another process; keeping API online and retrying.");
      } else {
        console.error("Instance lock acquisition failed:", error?.code || "LOCK_ACQUISITION_FAILED", String(error?.message || error || "Unknown lock error"));
      }
      retryDelay = lockRetryDelay(options);
    } finally {
      singleton.acquisitionPromise = null;
      if (shuttingDown) return;
      if (singleton.reacquisitionPending && !singleton.lockHandle && !singleton.retryTimer) {
        singleton.reacquisitionPending = false;
        scheduleLockAcquisition(0, singleton.currentOptions || options, singleton.currentAcquireLock || acquireLock);
      } else if (retryDelay !== null && !singleton.lockHandle) {
        scheduleLockAcquisition(retryDelay, singleton.currentOptions || options, singleton.currentAcquireLock || acquireLock);
      }
    }
  })();
  return singleton.acquisitionPromise;
}

async function startServer(options = {}) {
  const acquireLock = options.acquireLock || acquireInstanceLock;
  SRL.validateConfig();
  AS.validateConfig();
  HASH_LIMITER.validateConfig();
  EO.validateConfig();
  const instanceCount = Number(process.env.INSTANCE_COUNT || process.env.WEB_CONCURRENCY || process.env.CLUSTER_WORKERS || 1);
  if (!Number.isSafeInteger(instanceCount) || instanceCount < 1 || instanceCount > 1) {
    throw new Error("SQLite-backed rate limiting supports a single application instance only (INSTANCE_COUNT/WEB_CONCURRENCY must be 1)");
  }
  await database.ready;
  if (config.database.client === "postgres") {
    const { getPostgresPool, testPostgresConnection } = require("./postgres");
    await testPostgresConnection(getPostgresPool(config.database));
  }
  if (shuttingDown) return null;
  if (!serverHandle) {
    serverHandle = app.listen(config.port, "0.0.0.0", () => console.log(`API listening on port ${config.port}`));
  }
  singleton.currentOptions = options;
  singleton.currentAcquireLock = acquireLock;
  void tryAcquireLock(options, acquireLock);
  return serverHandle;
}

async function closeHttpServer(timeoutMs) {
  if (!serverHandle) return;
  const server = serverHandle;
  serverHandle = null;
  await new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(idleTimer);
      clearTimeout(forceTimer);
      resolve();
    };
    server.close(finish);
    server.closeIdleConnections?.();
    const idleTimer = setTimeout(() => server.closeIdleConnections?.(), Math.min(1000, timeoutMs));
    const forceTimer = setTimeout(() => { server.closeAllConnections?.(); finish(); }, timeoutMs);
  });
}

async function shutdown(signal) {
  if (shutdownPromise) return shutdownPromise;
  shuttingDown = true;
  console.log(`Received ${signal}; shutting down gracefully.`);
  const forceExit = setTimeout(() => {
    console.error(`Shutdown did not complete within ${SHUTDOWN_TIMEOUT_MS} ms; forcing termination.`);
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  shutdownPromise = (async () => {
    clearLockRetryTimer();
    singleton.reacquisitionPending = false;
    if (singleton.acquisitionPromise) {
      await singleton.acquisitionPromise.catch(() => {});
    }
    try { await closeHttpServer(Math.min(5000, Math.floor(SHUTDOWN_TIMEOUT_MS / 2))); } catch {}
    try { await stopSingletonWorkers(); } catch {}
    try {
      const lock = singleton.lockHandle || global.__instanceLock;
      if (lock) {
        await lock.release();
        singleton.lockHandle = null;
        global.__instanceLock = null;
      }
    } catch {}
    try {
      if (database && typeof database.closeAsync === "function") await database.closeAsync().catch(() => {});
      else if (database && typeof database.close === "function") await database.close().catch(() => {});
    } catch {}
    await closePostgresPool().catch(() => {});
  })();
  try { await shutdownPromise; } catch {}
  clearTimeout(forceExit);
  if (require.main === module) process.exit(0);
  return shutdownPromise;
}

if (!process.listeners("SIGINT").some((l) => l.__farmerShutdown)) {
  const handler = (signal) => { void shutdown(signal); };
  handler.__farmerShutdown = true;
  process.on("SIGINT", handler);
  process.on("SIGTERM", handler);
}
if (require.main === module) startServer().catch(async (error) => {
  logger.error("Startup failed", {
    code: error?.code || "STARTUP_FAILED",
    message: String(error?.message || error || "Unknown startup error"),
  });
  clearLockRetryTimer();
  try { await stopSingletonWorkers(); } catch {}
  try {
    const lock = singleton.lockHandle || global.__instanceLock;
    if (lock) { await lock.release(); singleton.lockHandle = null; global.__instanceLock = null; }
  } catch {}
  try {
    if (database && typeof database.closeAsync === "function") await database.closeAsync().catch(() => {});
    else if (database && typeof database.close === "function") await database.close().catch(() => {});
  } catch {}
  await closePostgresPool().catch(() => {});
  process.exitCode = 1;
});
module.exports = {
  app,
  createApp,
  startServer,
  shutdown,
  __lifecycle: {
    performStopSingletonWorkers,
    stopSingletonWorkers,
    handleLockLost,
    tryAcquireLock,
    scheduleLockAcquisition,
    lockRetryDelay,
    resetForTests: async () => {
      clearLockRetryTimer();
      if (singleton.acquisitionPromise) {
        await singleton.acquisitionPromise.catch(() => {});
      }
      await stopSingletonWorkers().catch(() => {});
      const lock = singleton.lockHandle || global.__instanceLock;
      if (lock) await lock.release().catch(() => {});
      shuttingDown = false;
      shutdownPromise = null;
      serverHandle = null;
      singleton.lockHandle = null;
      singleton.acquisitionPromise = null;
      singleton.retryTimer = null;
      singleton.retryAttempt = 0;
      singleton.workersStarted = false;
      singleton.workersStarting = false;
      singleton.workersStartingPromise = null;
      singleton.stopRequested = false;
      singleton.lockLost = false;
      singleton.reacquisitionPending = false;
      singleton.currentOptions = {};
      singleton.currentAcquireLock = null;
      singleton.handles = {
        cleanupTimer: null,
        cleanupInFlight: null,
        reauth: null,
        expiry: null,
        retry: null,
        email: null,
        push: null,
      };
      global.__instanceLock = null;
      global.__m3CleanupHandle = null;
      global.__emailOutboxWorker = null;
      global.__m3CleanupInFlight = null;
      workerCleanupPromise = null;
      expiryWorkerHandle = null;
      retryWorkerHandle = null;
      reauthCleanupWorkerHandle = null;
      pushWorkerHandle = null;
    },
  },
};
;
