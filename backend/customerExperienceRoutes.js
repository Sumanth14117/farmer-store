const express = require("express");
const crypto = require("node:crypto");
const { all, get, run, transaction } = require("./sqlite");
const { requireRoles } = require("./middleware");
const { PUBLIC_PRODUCT_PREDICATE } = require("./productVisibility");
const { PUBLIC_CARD_COLUMNS, PUBLIC_CARD_FROM, mapPublicProductCard } = require("./publicProductCard");
const PUBLIC_FROM = PUBLIC_CARD_FROM;
const PUBLIC_COLUMNS = PUBLIC_CARD_COLUMNS;
const PUBLIC_WHERE = PUBLIC_PRODUCT_PREDICATE;

// A view token proves only that the server issued one short-lived, account-bound
// capability for a currently public product. It does not prove that a human saw the
// page; the account-age and abuse controls below are deliberately documented as
// mitigations, not as a Sybil-proof identity system.
const VIEW_TOKEN_TTL_MS = 5 * 60 * 1000;
const MIN_TREND_ACCOUNT_AGE_MS = 24 * 60 * 60 * 1000;
// Expired token housekeeping. A customer's own expired tokens are deleted when that
// customer requests another token (indexed by customer_id, expires_at). Tokens left
// behind by inactive customers are reclaimed by a bounded opportunistic sweep that runs
// at most once per interval, so no request performs an unbounded full-table delete.
const TOKEN_CLEANUP_INTERVAL_MS = 5 * 60 * 1000;
const TOKEN_CLEANUP_BATCH = 200;

function validId(value) {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function hashViewToken(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function eligibleForTrendActivity(user, now = Date.now()) {
  const raw = String(user?.created_at || "");
  // SQLite CURRENT_TIMESTAMP is UTC but has no timezone suffix. Parse that form as
  // UTC rather than as the server's local time so the 24-hour gate cannot be
  // shortened or extended by the host timezone.
  const timestamp = /[zZ]|[+-]\d{2}:?\d{2}$/.test(raw) ? raw : (raw.includes(" ") ? `${raw.replace(" ", "T")}Z` : raw);
  const createdAt = Date.parse(timestamp);
  return Number.isFinite(createdAt) && now - createdAt >= MIN_TREND_ACCOUNT_AGE_MS;
}

function viewActivityCleanupCutoffExpression(db) {
  return db && db.client === "postgres"
    ? "to_char((CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date - 30, 'YYYY-MM-DD')"
    : "date('now','-30 days')";
}

function createCustomerExperienceRouter({ db, auth, wishlistWriteLimit, viewTokenLimit, viewActivityLimit, tokenCleanupIntervalMs = TOKEN_CLEANUP_INTERVAL_MS }) {
  let lastTokenCleanupAt = 0;
  async function sweepExpiredTokens(nowMs) {
    if (nowMs - lastTokenCleanupAt < tokenCleanupIntervalMs) return 0;
    lastTokenCleanupAt = nowMs;
    // Bounded batch: at most TOKEN_CLEANUP_BATCH rows per sweep, and only rows whose
    // expires_at already passed, so a consumable token can never be removed here.
    const result = await run(db, `DELETE FROM product_view_tokens WHERE token_hash IN
      (SELECT token_hash FROM product_view_tokens WHERE expires_at<=? ORDER BY expires_at LIMIT ?)`,
      [new Date(nowMs).toISOString(), TOKEN_CLEANUP_BATCH]);
    return result.changes;
  }
  const router = express.Router();
  router.use(auth, requireRoles("customer"));

  router.get("/wishlist", async (req, res) => {
    try {
      const entries = await all(db, `SELECT ${PUBLIC_COLUMNS},w.created_at AS saved_at FROM ${PUBLIC_FROM}
        JOIN customer_wishlist w ON w.product_id=p.id AND w.customer_id=?
        WHERE ${PUBLIC_WHERE} ORDER BY w.created_at DESC,p.id DESC LIMIT 500`, [req.user.id]);
      const savedRows = await all(db, "SELECT product_id FROM customer_wishlist WHERE customer_id=? ORDER BY created_at DESC,product_id DESC LIMIT 500", [req.user.id]);
      const visibleIds = new Set(entries.map(row => Number(row.id)));
      const unavailableProductIds = savedRows.map(row => Number(row.product_id)).filter(id => !visibleIds.has(id));
      return res.json({ products: entries.map(row => ({ ...mapPublicProductCard(row), saved_at: row.saved_at })), unavailable_count: unavailableProductIds.length, unavailable_product_ids: unavailableProductIds });
    } catch { return res.status(500).json({ error: "Unable to load wishlist" }); }
  });

  router.post("/wishlist/:productId", wishlistWriteLimit, async (req, res) => {
    const id = validId(req.params.productId);
    if (!id) return res.status(400).json({ error: "Invalid product ID" });
    if (Object.keys(req.body || {}).length) return res.status(400).json({ error: "Wishlist ownership comes from the authenticated account" });
    try {
      const outcome = await transaction(db, async () => {
        const product = await get(db, `SELECT p.id FROM ${PUBLIC_FROM} WHERE p.id=? AND ${PUBLIC_WHERE}`, [id]);
        if (!product) return null;
        const existing = await get(db, "SELECT 1 AS saved FROM customer_wishlist WHERE customer_id=? AND product_id=?", [req.user.id, id]);
        if (existing) return { added: false };
        const count = await get(db, "SELECT COUNT(*) AS n FROM customer_wishlist WHERE customer_id=?", [req.user.id]);
        if (Number(count.n) >= 500) return { full: true };
        const saved = await run(db, "INSERT OR IGNORE INTO customer_wishlist(customer_id,product_id) VALUES(?,?)", [req.user.id, id]);
        return { added: saved.changes === 1 };
      });
      if (!outcome) return res.status(404).json({ error: "Product is unavailable" });
      if (outcome.full) return res.status(409).json({ error: "Wishlist limit of 500 saved products reached" });
      return res.status(outcome.added ? 201 : 200).json({ saved: true, added: outcome.added });
    } catch { return res.status(500).json({ error: "Unable to save product" }); }
  });

  router.delete("/wishlist/:productId", wishlistWriteLimit, async (req, res) => {
    const id = validId(req.params.productId);
    if (!id) return res.status(400).json({ error: "Invalid product ID" });
    try {
      await run(db, "DELETE FROM customer_wishlist WHERE customer_id=? AND product_id=?", [req.user.id, id]);
      return res.json({ saved: false });
    } catch { return res.status(500).json({ error: "Unable to remove saved product" }); }
  });

  router.get("/recently-viewed", async (req, res) => {
    try {
      const products = await all(db, `SELECT ${PUBLIC_COLUMNS},v.viewed_at FROM ${PUBLIC_FROM}
        JOIN customer_recent_views v ON v.product_id=p.id AND v.customer_id=?
        WHERE ${PUBLIC_WHERE} ORDER BY v.viewed_at DESC,p.id DESC LIMIT 50`, [req.user.id]);
      const count = await get(db, "SELECT COUNT(*) AS n FROM customer_recent_views WHERE customer_id=?", [req.user.id]);
      return res.json({ products: products.map(row => ({ ...mapPublicProductCard(row), viewed_at: row.viewed_at })), unavailable_count: Math.max(0, Number(count?.n || 0) - products.length) });
    } catch { return res.status(500).json({ error: "Unable to load recently viewed products" }); }
  });

  // Issue a short-lived, single-use capability for one authenticated customer and
  // one currently public product. The raw token is returned once; only its SHA-256
  // digest is persisted. The product-detail UI obtains this before recording a view.
  router.post("/recently-viewed/:productId/view-token", viewTokenLimit, async (req, res) => {
    const id = validId(req.params.productId);
    if (!id) return res.status(400).json({ error: "Invalid product ID" });
    if (Object.keys(req.body || {}).length) return res.status(400).json({ error: "View tokens are issued for the authenticated account only" });
    try {
      const eligible = await get(db, `SELECT p.id FROM ${PUBLIC_FROM} WHERE p.id=? AND ${PUBLIC_WHERE}`, [id]);
      if (!eligible) return res.status(404).json({ error: "Product is unavailable" });
      const issuedAt = new Date();
      const expiresAt = new Date(issuedAt.getTime() + VIEW_TOKEN_TTL_MS);
      const rawToken = crypto.randomBytes(32).toString("base64url");
      await transaction(db, async () => {
        await run(db, "DELETE FROM product_view_tokens WHERE customer_id=? AND expires_at<=?", [req.user.id, issuedAt.toISOString()]);
        await run(db, "INSERT INTO product_view_tokens(token_hash,customer_id,product_id,issued_at,expires_at) VALUES(?,?,?,?,?)",
          [hashViewToken(rawToken), req.user.id, id, issuedAt.toISOString(), expiresAt.toISOString()]);
      });
      // Reclaim tokens abandoned by inactive customers. Bounded and rate-limited by
      // time, and only expired rows, so it cannot affect a valid token.
      await sweepExpiredTokens(issuedAt.getTime()).catch(() => {});
      res.set("Cache-Control", "no-store");
      return res.status(201).json({ view_token: rawToken, expires_at: expiresAt.toISOString() });
    } catch { return res.status(500).json({ error: "Unable to issue a product view token" }); }
  });

  router.post("/recently-viewed/:productId", viewActivityLimit, async (req, res) => {
    const id = validId(req.params.productId);
    if (!id) return res.status(400).json({ error: "Invalid product ID" });
    const bodyKeys = Object.keys(req.body || {});
    const viewToken = req.body?.view_token;
    if (bodyKeys.length !== 1 || bodyKeys[0] !== "view_token" || typeof viewToken !== "string" || !/^[A-Za-z0-9_-]{20,200}$/.test(viewToken)) {
      return res.status(400).json({ error: "A valid one-time view token is required" });
    }
    const viewedAt = new Date();
    const day = viewedAt.toISOString().slice(0, 10);
    try {
      const outcome = await transaction(db, async () => {
        const eligible = await get(db, `SELECT p.id FROM ${PUBLIC_FROM} WHERE p.id=? AND ${PUBLIC_WHERE}`, [id]);
        if (!eligible) return { unavailable: true };
        // The UPDATE is the single-use gate: only one concurrent request can consume
        // the token, and the account/product predicates make it non-transferable.
        const consumed = await run(db, `UPDATE product_view_tokens SET used_at=?
          WHERE token_hash=? AND customer_id=? AND product_id=? AND used_at IS NULL AND expires_at>?`,
          [viewedAt.toISOString(), hashViewToken(viewToken), req.user.id, id, viewedAt.toISOString()]);
        if (consumed.changes !== 1) return { invalidToken: true };
        await run(db, `INSERT INTO customer_recent_views(customer_id,product_id,viewed_at) VALUES(?,?,?)
          ON CONFLICT(customer_id,product_id) DO UPDATE SET viewed_at=excluded.viewed_at`, [req.user.id, id, viewedAt.toISOString()]);
        await run(db, `DELETE FROM customer_recent_views WHERE customer_id=? AND product_id NOT IN
          (SELECT product_id FROM customer_recent_views WHERE customer_id=? ORDER BY viewed_at DESC,product_id DESC LIMIT 50)`, [req.user.id, req.user.id]);
        // New accounts may maintain browsing history, but they do not contribute to
        // public trend ranking until the account has had time to establish itself.
        // One signal per account/product/UTC day still applies to eligible accounts.
        if (eligibleForTrendActivity(req.user, viewedAt.getTime())) {
          await run(db, "INSERT OR IGNORE INTO product_view_activity(product_id,customer_id,viewed_day) VALUES(?,?,?)", [id, req.user.id, day]);
          await run(db, `DELETE FROM product_view_activity WHERE viewed_day < ${viewActivityCleanupCutoffExpression(db)}`);
        }
        return { ok: true };
      });
      if (outcome.unavailable) return res.status(404).json({ error: "Product is unavailable" });
      if (outcome.invalidToken) return res.status(400).json({ error: "Invalid, expired, used or non-transferable view token" });
      return res.status(204).end();
    } catch { return res.status(500).json({ error: "Unable to record product view" }); }
  });

  router.delete("/recently-viewed", wishlistWriteLimit, async (req, res) => {
    try {
      await transaction(db, async () => {
        await run(db, "DELETE FROM product_view_activity WHERE customer_id=?", [req.user.id]);
        await run(db, "DELETE FROM customer_recent_views WHERE customer_id=?", [req.user.id]);
      });
      return res.json({ cleared: true });
    } catch { return res.status(500).json({ error: "Unable to clear browsing history" }); }
  });

  router.delete("/recently-viewed/:productId", wishlistWriteLimit, async (req, res) => {
    const id = validId(req.params.productId);
    if (!id) return res.status(400).json({ error: "Invalid product ID" });
    try {
      await transaction(db, async () => {
        await run(db, "DELETE FROM product_view_activity WHERE customer_id=? AND product_id=?", [req.user.id, id]);
        await run(db, "DELETE FROM customer_recent_views WHERE customer_id=? AND product_id=?", [req.user.id, id]);
      });
      return res.json({ removed: true });
    } catch { return res.status(500).json({ error: "Unable to remove browsing history item" }); }
  });

  return router;
}

module.exports = { createCustomerExperienceRouter, eligibleForTrendActivity, hashViewToken, MIN_TREND_ACCOUNT_AGE_MS, VIEW_TOKEN_TTL_MS, TOKEN_CLEANUP_BATCH, TOKEN_CLEANUP_INTERVAL_MS };
