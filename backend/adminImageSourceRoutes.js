const express = require("express");
const { all, get, run, transaction } = require("./sqlite");
const { requireAdmin } = require("./middleware");
const { createWriteLimiter } = require("./writeLimits");
const { recordProductContentSubmission } = require("./productRoutes");

function isHttpsUrl(value) {
  if (typeof value !== "string" || value.length > 1000) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password;
  } catch {
    return false;
  }
}

function providerFailure(res, error) {
  if (error.code === "PROVIDER_NOT_CONFIGURED") return res.status(503).json({ error: "Licensed image search is not configured. Farmer uploads remain available." });
  return res.status(502).json({ error: "The image provider is temporarily unavailable" });
}

function createAdminImageSourceRouter({ db, auth, pexelsProvider, rateLimitMaxBuckets = 10000 }) {
  const router = express.Router();
  router.use(auth, requireAdmin);
  const searchLimit = createWriteLimiter({ name: "licensed image search", max: 20, windowMs: 60 * 60 * 1000, maxBuckets: rateLimitMaxBuckets });
  const selectLimit = createWriteLimiter({ name: "licensed image selection", max: 60, windowMs: 60 * 60 * 1000, maxBuckets: rateLimitMaxBuckets });

  router.get("/pexels/search", searchLimit, async (req, res) => {
    const query = typeof req.query.q === "string" ? req.query.q.trim() : "";
    if (query.length < 2 || query.length > 100 || /[\u0000-\u001f]/.test(query)) return res.status(400).json({ error: "Search terms must be 2 to 100 characters" });
    try {
      return res.json({ provider: "pexels", photos: await pexelsProvider.search(query) });
    } catch (error) {
      return providerFailure(res, error);
    }
  });

  router.get("/images", async (req, res) => {
    const limitRaw = req.query.limit === undefined ? 50 : Number(req.query.limit);
    const offset = req.query.offset === undefined ? 0 : Number(req.query.offset);
    if (!Number.isInteger(limitRaw) || limitRaw < 1 || !Number.isInteger(offset) || offset < 0 || offset > 100000) return res.status(400).json({ error: "Invalid pagination" });
    const limit = Math.min(100, limitRaw);
    const status = typeof req.query.status === "string" ? req.query.status : "";
    const validStatuses = ["", "legacy_unverified", "farmer_attested", "admin_verified", "rejected"];
    if (!validStatuses.includes(status)) return res.status(400).json({ error: "Invalid image rights status" });
    try {
      const uploadFilter = status
        ? "WHERE im.rights_status=? AND NOT EXISTS (SELECT 1 FROM demo_image_attributions dia WHERE dia.product_image_id=im.id)"
        : "WHERE NOT EXISTS (SELECT 1 FROM demo_image_attributions dia WHERE dia.product_image_id=im.id)";
      const params = status ? [status, limit, offset] : [limit, offset];
      const uploads = await all(db, `SELECT im.id,im.product_id,p.name AS product_name,im.storage_key,im.source_type,
        im.rights_status,im.rights_asserted_by,im.rights_asserted_at,im.rights_reviewed_by,im.rights_reviewed_at,
        im.rights_source_url,im.rights_license_name,im.rights_license_url,im.rights_attribution_text,im.rights_attribution_url,
        im.created_at,u.name AS uploader_name
        FROM product_images im JOIN products p ON p.id=im.product_id
        LEFT JOIN users u ON u.id=im.rights_asserted_by ${uploadFilter}
        ORDER BY im.created_at DESC,im.id DESC LIMIT ? OFFSET ?`, params);
      const providerImages = await all(db, `SELECT pi.id,pi.product_id,p.name AS product_name,pi.category_id,c.name AS category_name,
        pi.provider,pi.provider_asset_id,pi.image_url,pi.source_url,pi.creator,pi.attribution_text,pi.attribution_url,
        pi.license_name,pi.license_url,pi.retrieved_at,pi.imported_by,pi.created_at
        FROM provider_images pi LEFT JOIN products p ON p.id=pi.product_id
        LEFT JOIN product_categories c ON c.id=pi.category_id
        ORDER BY pi.created_at DESC,pi.id DESC LIMIT ? OFFSET ?`, [limit, offset]);
      return res.json({ uploads, provider_images: providerImages, limit, offset });
    } catch {
      return res.status(500).json({ error: "Unable to load image source inventory" });
    }
  });

  router.patch("/uploads/:imageId/rights", async (req, res) => {
    const imageId = Number(req.params.imageId);
    const body = req.body || {};
    const allowed = new Set(["status", "source_url", "license_name", "license_url", "attribution_text", "attribution_url"]);
    if (!Number.isSafeInteger(imageId) || imageId < 1 || Object.keys(body).some((key) => !allowed.has(key)) ||
        !["admin_verified", "rejected"].includes(body.status)) return res.status(400).json({ error: "Provide a valid image rights decision" });
    const sourceUrl = body.source_url ?? "";
    const licenseName = body.license_name ?? "";
    const licenseUrl = body.license_url ?? "";
    const attributionText = body.attribution_text ?? "";
    const attributionUrl = body.attribution_url ?? "";
    if (typeof sourceUrl !== "string" || typeof licenseName !== "string" || typeof licenseUrl !== "string" ||
        typeof attributionText !== "string" || typeof attributionUrl !== "string" ||
        (body.status === "admin_verified" && (!isHttpsUrl(sourceUrl) || !isHttpsUrl(licenseUrl) || !licenseName.trim())) ||
        (sourceUrl && !isHttpsUrl(sourceUrl)) || (licenseUrl && !isHttpsUrl(licenseUrl)) ||
        (attributionUrl && !isHttpsUrl(attributionUrl)) || licenseName.length > 120 ||
        attributionText.length > 300 || /[<>]/.test(`${licenseName}${attributionText}`)) {
      return res.status(400).json({ error: "Verified images require an HTTPS source, a licence name and HTTPS licence information" });
    }
    try {
      if (await get(db, "SELECT 1 FROM demo_image_attributions WHERE product_image_id=?", [imageId])) {
        return res.status(409).json({ error: "Imported demo image attribution is managed separately from farmer/admin image-rights review" });
      }
      const result = await transaction(db, async () => {
        const image = await get(db, "SELECT * FROM product_images WHERE id=?", [imageId]);
        if (!image) return null;
        if (await get(db, "SELECT 1 FROM demo_image_attributions WHERE product_image_id=?", [imageId])) {
          throw Object.assign(new Error("demo_attribution_managed_separately"), { code: "DEMO_ATTRIBUTION_MANAGED" });
        }
        const next = {
          rights_status: body.status,
          rights_source_url: body.source_url === undefined ? image.rights_source_url : sourceUrl || null,
          rights_license_name: body.license_name === undefined ? image.rights_license_name : licenseName.trim() || null,
          rights_license_url: body.license_url === undefined ? image.rights_license_url : licenseUrl || null,
          rights_attribution_text: body.attribution_text === undefined ? image.rights_attribution_text : attributionText.trim() || null,
          rights_attribution_url: body.attribution_url === undefined ? image.rights_attribution_url : attributionUrl || null,
          rights_reviewed_by: req.user.id,
          rights_reviewed_at: new Date().toISOString()
        };
        await run(db, `UPDATE product_images SET rights_status=?,rights_source_url=?,rights_license_name=?,
          rights_license_url=?,rights_attribution_text=?,rights_attribution_url=?,rights_reviewed_by=?,rights_reviewed_at=?
          WHERE id=?`, [next.rights_status,next.rights_source_url,next.rights_license_name,next.rights_license_url,
          next.rights_attribution_text,next.rights_attribution_url,next.rights_reviewed_by,next.rights_reviewed_at,imageId]);
        await run(db, `INSERT INTO image_rights_events(product_image_id,actor_user_id,action,before_json,after_json)
          VALUES(?,?,'admin_reviewed',?,?)`, [imageId, req.user.id, JSON.stringify(image), JSON.stringify(next)]);
        return next;
      });
      if (!result) return res.status(404).json({ error: "Image not found" });
      return res.json({ image: { id: imageId, ...result } });
    } catch (error) {
      if (error.code === "DEMO_ATTRIBUTION_MANAGED") {
        return res.status(409).json({ error: "Imported demo image attribution is managed separately from farmer/admin image-rights review" });
      }
      return res.status(500).json({ error: "Unable to save image rights decision" });
    }
  });

  async function getSelectedPhoto(assetId) {
    const photos = await pexelsProvider.getPhoto(assetId);
    const photo = photos.find((entry) => entry.id === String(assetId));
    if (!photo) throw Object.assign(new Error("provider_photo_missing"), { code: "PROVIDER_UNAVAILABLE" });
    return photo;
  }

  router.post("/products/:productId/select", selectLimit, async (req, res) => {
    const productId = Number(req.params.productId);
    const assetId = req.body?.asset_id;
    if (!Number.isSafeInteger(productId) || productId < 1 || typeof assetId !== "string" || !/^[1-9]\d{0,14}$/.test(assetId) ||
        Object.keys(req.body || {}).some((key) => key !== "asset_id")) return res.status(400).json({ error: "Choose a valid provider image" });
    let photo;
    try {
      photo = await getSelectedPhoto(assetId);
    } catch (error) {
      return providerFailure(res, error);
    }
    try {
      const result = await transaction(db, async () => {
        const product = await get(db, "SELECT id,owner_user_id,approval_status,primary_image_id,primary_external_image_id FROM products WHERE id=? AND archived_at IS NULL", [productId]);
        if (!product) return { missing: true };
        if (product.owner_user_id === req.user.id) return { self: true };
        const existing = await get(db, "SELECT id FROM provider_images WHERE product_id=? AND provider='pexels' AND provider_asset_id=?", [productId, assetId]);
        let imageId = existing?.id;
        if (!imageId) {
          const count = await get(db, "SELECT (SELECT COUNT(*) FROM product_images WHERE product_id=?)+(SELECT COUNT(*) FROM provider_images WHERE product_id=?) AS count", [productId, productId]);
          if (count.count >= 8) return { imageLimit: true };
          const order = await get(db, "SELECT COALESCE(MAX(sort_order)+1,0) AS next_order FROM provider_images WHERE product_id=?", [productId]);
          const inserted = await run(db, `INSERT INTO provider_images
            (product_id,provider,provider_asset_id,image_url,source_url,creator,attribution_text,attribution_url,
            license_name,license_url,retrieved_at,imported_by,sort_order)
            VALUES(?,'pexels',?,?,?,?,?,?,?,?,?,?,?)`,
          [productId,photo.id,photo.imageUrl,photo.sourceUrl,photo.creator,photo.attributionText,photo.attributionUrl,
            photo.licenseName,photo.licenseUrl,new Date().toISOString(),req.user.id,order.next_order]);
          imageId = inserted.lastID;
        }
        if (!product.primary_image_id && !product.primary_external_image_id) {
          await run(db, "UPDATE products SET primary_external_image_id=? WHERE id=?", [imageId, productId]);
        }
        if (product.approval_status === "approved") {
          await run(db, `UPDATE products SET approval_status='pending',moderation_reason=NULL,reviewed_by=NULL,
            reviewed_at=NULL,updated_at=CURRENT_TIMESTAMP WHERE id=? AND approval_status='approved'`, [productId]);
        }
        await recordProductContentSubmission(db, productId, req.user.id, "image_added", product.approval_status);
        const image = await get(db, "SELECT * FROM provider_images WHERE id=?", [imageId]);
        return { image };
      });
      if (result.missing) return res.status(404).json({ error: "Product not found" });
      if (result.self) return res.status(403).json({ error: "Administrators cannot update their own product" });
      if (result.imageLimit) return res.status(409).json({ error: "A product can have at most 8 images" });
      return res.status(201).json({ image: result.image });
    } catch {
      return res.status(500).json({ error: "Unable to add provider image" });
    }
  });

  router.post("/categories/:categoryId/select", selectLimit, async (req, res) => {
    const categoryId = Number(req.params.categoryId);
    const assetId = req.body?.asset_id;
    if (!Number.isSafeInteger(categoryId) || categoryId < 1 || typeof assetId !== "string" || !/^[1-9]\d{0,14}$/.test(assetId) ||
        Object.keys(req.body || {}).some((key) => key !== "asset_id")) return res.status(400).json({ error: "Choose a valid provider image" });
    let photo;
    try {
      photo = await getSelectedPhoto(assetId);
    } catch (error) {
      return providerFailure(res, error);
    }
    try {
      const result = await transaction(db, async () => {
        const category = await get(db, "SELECT id,image_external_id FROM product_categories WHERE id=?", [categoryId]);
        if (!category) return null;
        const existing = await get(db, "SELECT id FROM provider_images WHERE category_id=? AND provider='pexels' AND provider_asset_id=?", [categoryId, assetId]);
        let imageId = existing?.id;
        if (!imageId) {
          const inserted = await run(db, `INSERT INTO provider_images
            (category_id,provider,provider_asset_id,image_url,source_url,creator,attribution_text,attribution_url,
            license_name,license_url,retrieved_at,imported_by,sort_order)
            VALUES(?,'pexels',?,?,?,?,?,?,?,?,?,?,0)`,
          [categoryId,photo.id,photo.imageUrl,photo.sourceUrl,photo.creator,photo.attributionText,photo.attributionUrl,
            photo.licenseName,photo.licenseUrl,new Date().toISOString(),req.user.id]);
          imageId = inserted.lastID;
        }
        await run(db, "UPDATE product_categories SET image_external_id=?,updated_at=CURRENT_TIMESTAMP WHERE id=?", [imageId, categoryId]);
        await run(db, "INSERT INTO category_admin_events(category_id,admin_id,action,before_json,after_json) VALUES(?,?,'image_selected',?,?)",
          [categoryId,req.user.id,JSON.stringify({ image_external_id: category.image_external_id }),JSON.stringify({ image_external_id: imageId, source_url: photo.sourceUrl })]);
        return { imageId, previousId: category.image_external_id };
      });
      if (!result) return res.status(404).json({ error: "Category not found" });
      if (result.previousId && result.previousId !== result.imageId) {
        await run(db, "DELETE FROM provider_images WHERE id=? AND category_id=?", [result.previousId, categoryId]);
      }
      return res.status(201).json({ image: { id: result.imageId, provider: "pexels" } });
    } catch {
      return res.status(500).json({ error: "Unable to set category image" });
    }
  });

  router.delete("/categories/:categoryId/image", async (req, res) => {
    const categoryId = Number(req.params.categoryId);
    if (!Number.isSafeInteger(categoryId) || categoryId < 1) return res.status(400).json({ error: "Invalid category ID" });
    try {
      const result = await transaction(db, async () => {
        const category = await get(db, "SELECT id,image_external_id FROM product_categories WHERE id=?", [categoryId]);
        if (!category) return null;
        await run(db, "UPDATE product_categories SET image_external_id=NULL,updated_at=CURRENT_TIMESTAMP WHERE id=?", [categoryId]);
        await run(db, "INSERT INTO category_admin_events(category_id,admin_id,action,before_json,after_json) VALUES(?,?,'image_removed',?,?)",
          [categoryId,req.user.id,JSON.stringify({ image_external_id: category.image_external_id }),JSON.stringify({ image_external_id: null })]);
        return category.image_external_id;
      });
      if (result === null) return res.status(404).json({ error: "Category not found" });
      if (result) await run(db, "DELETE FROM provider_images WHERE id=? AND category_id=?", [result, categoryId]);
      return res.status(204).end();
    } catch {
      return res.status(500).json({ error: "Unable to remove category image" });
    }
  });

  return router;
}

module.exports = { createAdminImageSourceRouter, isHttpsUrl };
