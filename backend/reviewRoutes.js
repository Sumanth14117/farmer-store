const express = require("express");
const { get, all, run, transaction } = require("./sqlite");
const config = require("./config");
const { createWriteLimiter } = require("./writeLimits");

// Order-backed review eligibility. Orders record that a customer placed an order; the schema
// has no payment, delivery or completion state, so this only proves an order exists, not that
// it was fulfilled. Both the current array shape and the legacy { items: [...] } shape are
// accepted, and only the reviewing customer's own orders can authorize a review.
const CUSTOMER_ORDERED_PRODUCT = `SELECT 1 AS found
  FROM orders o
 WHERE o.user_id = ?
   AND json_valid(o.items)
   AND EXISTS (
     SELECT 1 FROM json_each(CASE WHEN json_type(o.items) = 'object'
                                  THEN COALESCE(json_extract(o.items, '$.items'), '[]')
                                  ELSE o.items END) AS item
      WHERE CAST(COALESCE(json_extract(item.value, '$.productId'), json_extract(item.value, '$.id')) AS INTEGER) = ?
   )
 LIMIT 1`;

function createReviewRouter({ db, auth }) {
  const router = express.Router({ mergeParams: true });
  const reviewWriteLimit = createWriteLimiter({
    name: "review",
    max: config.reviewRateLimitMax,
    windowMs: config.reviewRateLimitWindowMs,
    maxBuckets: config.rateLimitMaxBuckets,
  });
  router.get("/", async (req, res) => {
    const productId = Number(req.params.productId);
    if (!Number.isSafeInteger(productId) || productId <= 0) return res.status(400).json({ error: "Invalid product ID" });
    try {
      // Reviews are public content about public listings: pending, rejected and archived
      // products are indistinguishable from missing ones so their review threads cannot be
      // read through this endpoint (audit finding F-03).
      const exists = await get(db, "SELECT id FROM products WHERE id = ? AND approval_status = 'approved' AND archived_at IS NULL", [productId]);
      if (!exists) return res.status(404).json({ error: "Product not found" });
      const reviews = await all(db, "SELECT id, rating, review, created_at AS createdAt FROM reviews WHERE product_id = ? ORDER BY created_at DESC, id DESC", [productId]);
      return res.json({ reviews });
    } catch {
      return res.status(500).json({ error: "Unable to load reviews" });
    }
  });
  router.post("/", auth, reviewWriteLimit, async (req, res) => {
    const productId = Number(req.params.productId);
    const rating = Number(req.body?.rating);
    const review = typeof req.body?.review === "string" ? req.body.review.trim() : "";
    if (!Number.isSafeInteger(productId) || productId <= 0) return res.status(400).json({ error: "Invalid product ID" });
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) return res.status(400).json({ error: "Rating must be between 1 and 5" });
    if (review.length < 3 || review.length > 2000) return res.status(400).json({ error: "Review must be between 3 and 2000 characters" });
    if (req.user.role !== "customer") return res.status(403).json({ error: "Only customers may submit reviews" });
    try {
      const outcome = await transaction(db, async () => {
        const product = await get(db, "SELECT id, name FROM products WHERE id = ? AND approval_status = 'approved' AND archived_at IS NULL", [productId]);
        if (!product) return { notFound: true };
        const purchased = await get(db, CUSTOMER_ORDERED_PRODUCT, [req.user.id, productId]);
        if (!purchased) return { notPurchased: true };
        const existing = await get(db, "SELECT id FROM reviews WHERE product_id = ? AND user_id = ? LIMIT 1", [productId, req.user.id]);
        if (existing) return { duplicate: true };
        let inserted;
        try {
          inserted = await run(db, "INSERT INTO reviews(user_id, product_id, product_name, rating, review) VALUES(?, ?, ?, ?, ?)", [req.user.id, productId, product.name, rating, review]);
        } catch (error) {
          // Migration 8's UNIQUE(product_id, user_id) index is the final protection: a
          // concurrent duplicate that slips past the read above is reported as a conflict.
          if (error && String(error.code).startsWith("SQLITE_CONSTRAINT")) return { duplicate: true };
          throw error;
        }
        const created = await get(db, "SELECT id, rating, review, created_at AS createdAt FROM reviews WHERE id = ?", [inserted.lastID]);
        return { review: created };
      });
      if (outcome.notFound) return res.status(404).json({ error: "Product not found" });
      if (outcome.notPurchased) return res.status(403).json({ error: "Only customers who have placed an order for this product may review it" });
      if (outcome.duplicate) return res.status(409).json({ error: "You have already reviewed this product" });
      return res.status(201).json({ review: outcome.review });
    } catch {
      return res.status(500).json({ error: "Unable to submit review" });
    }
  });
  return router;
}
module.exports = { createReviewRouter };
