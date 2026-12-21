const express = require("express");
const { requireAdmin } = require("./middleware");
const { makeProduct, productContentVersion } = require("./productRoutes");
const {
  listModerationProducts,
  getModerationHistory,
  moderateProduct,
  setLegacyInventory,
  getAdminProductDetail,
} = require("./repositories/adminProductRepository");
const { listFeaturedProducts, featureProduct, unfeatureProduct } = require("./repositories/featuredProductsRepository");
const { updateProductAvailability } = require("./repositories/productAvailabilityRepository");

function createAdminProductRouter({ db, auth, sharedDb }) {
  const router = express.Router();
  router.use(auth, requireAdmin);
  const handle = () => sharedDb || require("./sharedDatabase").createSharedDatabase({ env: process.env, sqliteDb: db });

  router.get("/", async (req, res) => {
    const status = req.query.status || "";
    if (status && !["pending", "approved", "rejected"].includes(status)) return res.status(400).json({ error: "Invalid moderation status" });
    const q = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 100).toLowerCase() : "";
    const limitRaw = req.query.limit === undefined ? 25 : Number(req.query.limit);
    const offset = req.query.offset === undefined ? 0 : Number(req.query.offset);
    if (!Number.isInteger(limitRaw) || limitRaw < 1 || !Number.isInteger(offset) || offset < 0 || offset > 100000) {
      return res.status(400).json({ error: "Invalid pagination" });
    }
    const limit = Math.min(100, limitRaw);
    try {
      const { rows, total, summary } = await listModerationProducts(handle(), { status, q, limit, offset });
      return res.json({
        products: rows.map((r) => ({
          ...makeProduct(r),
          approval_status: r.approval_status,
          moderation_reason: r.moderation_reason,
          farmer: { id: r.owner_user_id, name: r.farm_name || r.farmer_account_name || null, email: r.owner_user_id ? r.farmer_email : null },
        })),
        total,
        limit,
        offset,
        summary: Object.fromEntries(summary.map((r) => [r.approval_status, r.count])),
      });
    } catch {
      return res.status(500).json({ error: "Unable to list products" });
    }
  });

  router.get("/:id/history", async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: "Invalid product ID" });
    try {
      const history = await getModerationHistory(handle(), id);
      if (history === null) return res.status(404).json({ error: "Product not found" });
      return res.json({ history });
    } catch {
      return res.status(500).json({ error: "Unable to load moderation history" });
    }
  });

  async function decide(req, res, nextStatus) {
    const id = Number(req.params.id);
    const reason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
    const expectedVersion = req.body?.content_version;
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: "Invalid product ID" });
    if (nextStatus === "rejected" && (reason.length < 10 || reason.length > 1000)) {
      return res.status(400).json({ error: "Provide a rejection reason of 10 to 1000 characters" });
    }
    if (typeof expectedVersion !== "string" || !/^[0-9a-f]{64}$/.test(expectedVersion)) {
      return res.status(400).json({ error: "Reload the product before recording a moderation decision" });
    }
    if (req.body && Object.keys(req.body).some((k) => !["reason", "content_version"].includes(k))) {
      return res.status(400).json({ error: "Unsupported moderation field" });
    }
    try {
      const result = await moderateProduct(handle(), {
        productId: id,
        nextStatus,
        reason,
        expectedVersion,
        actorUserId: req.user.id,
      });
      if (result.outcome === "missing") return res.status(404).json({ error: "Product not found" });
      if (result.outcome === "archived") return res.status(409).json({ error: "Archived products cannot be moderated" });
      if (result.outcome === "self") return res.status(403).json({ error: "Administrators cannot moderate their own product" });
      if (result.outcome === "owner_unavailable") return res.status(409).json({ error: "Products from inactive farmer accounts cannot be moderated" });
      if (result.outcome === "stale") return res.status(409).json({ error: "Product content changed after it was loaded. Reload before deciding." });
      return res.json({
        product: { ...makeProduct(result.product), approval_status: result.product.approval_status, moderation_reason: result.product.moderation_reason },
      });
    } catch {
      return res.status(500).json({ error: "Unable to update product moderation" });
    }
  }
  router.post("/:id/approve", (req, res) => decide(req, res, "approved"));
  router.post("/:id/reject", (req, res) => decide(req, res, "rejected"));

  // Archived listings must never become purchasable again, so availability changes are
  // refused for them and the update itself is guarded on archived_at (audit finding F-02).
  router.patch("/:id/availability", async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1 || typeof req.body?.available !== "boolean" || Object.keys(req.body).length !== 1) {
      return res.status(400).json({ error: "Provide a valid availability value" });
    }
    try {
      const result = await updateProductAvailability(handle(), { productId: id, available: req.body.available, actorUserId: req.user.id });
      if (!result) return res.status(404).json({ error: "Product not found" });
      if (result.archived) return res.status(409).json({ error: "Archived products cannot be made available" });
      if (result.blocked) return res.status(409).json({ error: "Set a positive quantity before marking the product available" });
      return res.json({ ok: true });
    } catch {
      return res.status(500).json({ error: "Unable to update availability" });
    }
  });

  router.patch("/:id/legacy-inventory", async (req, res) => {
    const id = Number(req.params.id);
    const quantity = req.body?.quantity;
    if (!Number.isSafeInteger(id) || id < 1 || !Number.isSafeInteger(quantity) || quantity < 0 || quantity > 100000000
      || Object.keys(req.body || {}).some((k) => k !== "quantity")) {
      return res.status(400).json({ error: "Provide an explicit whole-number inventory quantity" });
    }
    try {
      const result = await setLegacyInventory(handle(), { productId: id, quantity, actorUserId: req.user.id });
      if (result.outcome === "missing") return res.status(404).json({ error: "Product not found" });
      if (result.outcome === "archived") return res.status(409).json({ error: "Archived products cannot receive inventory" });
      if (result.outcome === "not_legacy") return res.status(409).json({ error: "Explicit inventory adjustment is only for legacy ownerless products" });
      if (result.outcome === "blocked") return res.status(409).json({ error: "Quantity cannot be less than the stock already reserved by unpaid orders" });
      return res.json({ inventory: result.inventory });
    } catch {
      return res.status(500).json({ error: "Unable to set legacy inventory" });
    }
  });

  router.get("/featured", async (_req, res) => {
    try {
      return res.json({ products: await listFeaturedProducts(handle()) });
    } catch {
      return res.status(500).json({ error: "Unable to load featured ordering" });
    }
  });

  router.post("/:id/featured", async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1 || Object.keys(req.body || {}).length) {
      return res.status(400).json({ error: "Invalid product ID or request body" });
    }
    try {
      const result = await featureProduct(handle(), { productId: id, actorUserId: req.user.id });
      if (result.outcome === "unavailable") return res.status(409).json({ error: "Only currently public products can be featured" });
      if (result.outcome === "full") return res.status(409).json({ error: "The featured product limit of 12 has been reached" });
      return res.status(result.added ? 201 : 200).json({ featured: true, added: result.added, sort_order: result.sort_order });
    } catch {
      return res.status(500).json({ error: "Unable to feature product" });
    }
  });

  router.delete("/:id/featured", async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: "Invalid product ID" });
    try {
      await unfeatureProduct(handle(), { productId: id, actorUserId: req.user.id });
      return res.json({ featured: false });
    } catch {
      return res.status(500).json({ error: "Unable to unfeature product" });
    }
  });

  router.get("/:id", async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: "Invalid product ID" });
    try {
      const detail = await getAdminProductDetail(handle(), id);
      if (!detail) return res.status(404).json({ error: "Product not found" });
      const { row, uploads, providers, schema } = detail;
      const images = [...uploads, ...providers].sort((a, b) => a.sort_order - b.sort_order || a.id - b.id);
      const versionImages = [...uploads.map((x) => ({ ...x, source: "upload" })), ...providers.map((x) => ({ ...x, source: "provider" }))];
      return res.json({
        product: {
          ...makeProduct(row),
          approval_status: row.approval_status,
          moderation_reason: row.moderation_reason,
          harvest_date: row.harvest_date,
          archived_at: row.archived_at,
          created_at: row.created_at,
          updated_at: row.updated_at,
          content_version: productContentVersion(row, versionImages),
          category_attribute_schema: schema,
          farmer: { id: row.owner_user_id, name: row.farm_name || row.farmer_account_name || null, email: row.owner_user_id ? row.farmer_email : null },
          images,
        },
      });
    } catch {
      return res.status(500).json({ error: "Unable to load product" });
    }
  });

  return router;
}
module.exports = { createAdminProductRouter };
