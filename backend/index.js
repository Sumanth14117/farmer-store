const express = require("express");
const cors = require("cors");
let config;
try {
  config = require("./config");
} catch (error) {
  if (require.main === module) {
    console.error(error.message);
    process.exit(1);
  }
  throw error;
}
const database = require("./db");
const { get } = require("./sqlite");
const {
  createAuthMiddleware,
  createRateLimiter,
  safeErrorHandler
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
const { createMarketplaceRouter } = require("./marketplaceRoutes");
const { createWriteLimiter } = require("./writeLimits");
const { createCustomerExperienceRouter } = require("./customerExperienceRoutes");
const { createFarmerAnalyticsRouter } = require("./farmerAnalytics");
const { startReservationExpiryWorker, startPaymentApplicationRetryWorker } = require("./orderLifecycle");
const productImages = require("./productImageStorage");
const { createPexelsProvider } = require("./pexelsProvider");
const { PUBLIC_PRODUCT_PREDICATE } = require("./productVisibility");
const { isPublicImageRightsStatus } = require("./imageRights");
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
  const db = options.database || database,
    secret = options.secret || config.jwtSecret;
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
  app.disable("x-powered-by");
  // Disable ETag/conditional responses globally so sensitive API responses cannot be
  // served as 304 Not Modified and accidentally retained by caches.
  app.set("etag", false);
  // Only the explicitly configured number of proxy hops is trusted; the default 0 ignores
  // X-Forwarded-For so clients cannot spoof their address for rate limiting.
  app.set("trust proxy", options.trustProxy === undefined ? config.trustProxy : options.trustProxy);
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
  app.get("/health", async (_req, res) => {
    let timer;
    try {
      await Promise.race([
        get(db, "SELECT 1 AS ok"),
        new Promise((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error("health_timeout")), config.healthTimeoutMs);
          timer.unref?.();
        })
      ]);
      return res.json({ ok: true });
    } catch {
      return res.status(503).json({ ok: false, error: "Service unavailable" });
    } finally {
      clearTimeout(timer);
    }
  });
  app.use("/api/auth", createAuthRouter({
    db,
    secret,
    auth,
    rateLimit,
    googleClient: options.googleClient
  }));
  app.use("/api/profile", createProfileRouter({
    db,
    auth
  }));
  app.use("/api/farmer-applications", createApplicantRouter({ db, auth, applicationWriteLimit: farmerApplicationWriteLimit }));
  app.use("/api/admin/farmer-applications", createAdminApplicationsRouter({ db, auth, applicationWriteLimit: farmerApplicationWriteLimit }));
  app.use("/api/admin/products/categories", createAdminCategoryRouter({ db, auth }));
  app.use("/api/admin/image-sources", createAdminImageSourceRouter({ db, auth, pexelsProvider, rateLimitMaxBuckets: config.rateLimitMaxBuckets }));
  app.use("/api/admin/products", createAdminProductRouter({ db, auth }));
  app.use("/api/farmer/analytics", createFarmerAnalyticsRouter({
    db,
    auth,
    analyticsLimit: farmerAnalyticsLimit
  }));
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
      const image = await new Promise((resolve, reject) => db.get(`SELECT pi.rights_status,p.owner_user_id,
        u.status AS owner_status,u.role AS owner_role,a.status AS application_status,
        (${PUBLIC_PRODUCT_PREDICATE}) AS is_public
        FROM product_images pi JOIN products p ON p.id=pi.product_id
        LEFT JOIN users u ON u.id=p.owner_user_id
        LEFT JOIN farmer_applications a ON a.user_id=u.id
        WHERE pi.storage_key=?`, [req.params.key], (error, row) => error ? reject(error) : resolve(row)));
      if (!image) return res.status(404).json({ error: "Image not found" });
      const publicAccess = Boolean(image.is_public) && isPublicImageRightsStatus(image.rights_status);
      const ownerAccess = req.user?.id === image.owner_user_id &&
        image.owner_status === "active" && image.owner_role === "farmer" &&
        image.application_status === "approved";
      if (!publicAccess && req.user?.role !== "admin" && !ownerAccess) return res.status(404).json({ error: "Image not found" });
      const file = await productImages.imagePath(req.params.key);
      if (!file) return res.status(404).json({ error: "Image not found" });
      const type = req.params.key.endsWith(".jpg") ? "image/jpeg" : req.params.key.endsWith(".png") ? "image/png" : "image/webp";
      // Do not let a client retain a public image after its listing is archived or deleted.
      res.set({ "Content-Type": type, "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'; sandbox", "Cross-Origin-Resource-Policy": "cross-origin" });
      return res.sendFile(file, { dotfiles: "deny", acceptRanges: false });
    } catch { return res.status(404).json({ error: "Image not found" }); }
  });
  app.use("/api/marketplace", marketplaceReadLimit, createMarketplaceRouter({ db }));
  app.use("/api/products/:productId/reviews", createReviewRouter({
    db,
    auth
  }));
  app.use("/api/products", createProductRouter({
    db,
    auth
  }));
  app.use("/api/orders", createOrderRouter({
    db,
    auth,
    reservationTtlMs: options.orderReservationTtlMs,
    now: options.now
  }));
  app.use("/api/admin", createAdminRouter({
    db,
    auth
  }));
  app.use((_req, res) => res.status(404).json({
    error: "Route not found"
  }));
  app.use(safeErrorHandler);
  return app;
}
const app = createApp();
let shuttingDown = false;
let expiryWorkerHandle = null;
let retryWorkerHandle = null;
let serverHandle = null;
async function startServer() {
  await database.ready;
  await productImages.cleanupOrphanedImages(database);
  // Database-backed reservation expiry: one sweep immediately (recovering every
  // reservation that came due while this process was down) and then every
  // interval. Safe to run in several processes at once; each overdue order is
  // claimed and restocked by exactly one of them.
  if (!expiryWorkerHandle) {
    expiryWorkerHandle = startReservationExpiryWorker(database, {
      intervalMs: config.orderReservationExpiryIntervalMs,
      batchSize: config.orderReservationExpiryBatchSize,
      isShuttingDown: () => shuttingDown,
      onError: () => console.error("Order reservation expiry sweep failed; retrying on the next interval.")
    });
  }
  if (config.paymentRetryWorkerEnabled && !retryWorkerHandle) {
    retryWorkerHandle = startPaymentApplicationRetryWorker(database, {
      intervalMs: config.paymentRetryWorkerIntervalMs,
      batchSize: config.paymentRetryWorkerBatchSize,
      maxAttempts: config.paymentRetryWorkerMaxAttempts,
      isShuttingDown: () => shuttingDown,
      onError: () => console.error("Payment application retry sweep failed; retrying on the next interval.")
    });
  }
  serverHandle = app.listen(config.port, "0.0.0.0", () => console.log(`API listening on port ${config.port}`));
  return serverHandle;
}
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${signal}; shutting down gracefully.`);
  if (serverHandle) { await new Promise((resolve) => serverHandle.close(() => resolve())); }
  try { if (expiryWorkerHandle) { const p = expiryWorkerHandle.stop(); if (p && typeof p.then === "function") await p; } } catch {}
  try { if (retryWorkerHandle) { const p = retryWorkerHandle.stop(); if (p && typeof p.then === "function") await p; } } catch {}
  expiryWorkerHandle = null;
  retryWorkerHandle = null;
  await database.closeAsync().catch(() => {});
  process.exit(0);
}
if (!process.listeners("SIGINT").some((l) => l.__farmerShutdown)) {
  const handler = (signal) => shutdown(signal);
  handler.__farmerShutdown = true;
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}
if (require.main === module) startServer().catch(async () => {
  console.error("Startup failed: database initialization could not be completed.");
  await database.closeAsync().catch(() => {});
  process.exitCode = 1;
});
module.exports = {
  app,
  createApp,
  startServer
};
