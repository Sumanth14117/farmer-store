const express = require("express");
const { createWriteLimiter } = require("./writeLimits");
const fs = require("node:fs/promises");
const crypto = require("node:crypto");
const { get, all, run, transaction } = require("./sqlite");
const { requireRoles, requireAdmin } = require("./middleware");
const images = require("./productImageStorage");
const config = require("./config");
const { createUploadRateLimiter } = require("./uploadLimits");
const { normalizeProductSearchText } = require("./productSearch");

const productFields = new Set(["name", "description", "category_id", "price", "unit", "quantity", "harvest_date", "available", "location"]);
function makeProduct(row) {
  const safeLegacy = typeof row.image === "string" && /^[A-Za-z0-9._-]+$/.test(row.image) ? row.image : null;
  const image = row.primary_storage_key ? `/api/product-images/${encodeURIComponent(row.primary_storage_key)}` : safeLegacy;
  return { id: row.id, name: row.name, description: row.description || "", price: Number(row.price_minor ?? Math.round(Number(row.price) * 100)) / 100,
    location: row.location || "", image, unit: row.unit || "kg", quantity: Number(row.quantity || 0), available: Boolean(row.available),
    category: row.category_name || null, category_id: row.category_id || null, farmer_name: row.farmer_name || null };
}
const SNAPSHOT_FIELDS = ["id", "name", "description", "price", "price_minor", "location", "category_id", "unit", "quantity", "harvest_date", "available", "approval_status", "archived_at", "primary_image_id"];
function productContentVersion(product, images) {
  const snapshot = Object.fromEntries(SNAPSHOT_FIELDS.map((key) => [key, product[key] ?? null]));
  snapshot.images = images.map(({ id, storage_key, mime_type, file_size, sort_order }) => ({ id, storage_key, mime_type, file_size, sort_order }));
  return crypto.createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
}
async function recordProductContentSubmission(db, productId, actorUserId, changeType, previousStatus) {
  const product = await get(db, `SELECT id,name,description,price,price_minor,location,category_id,unit,quantity,harvest_date,available,approval_status,archived_at,primary_image_id FROM products WHERE id=?`, [productId]);
  const images = await all(db, "SELECT id,storage_key,mime_type,file_size,sort_order FROM product_images WHERE product_id=? ORDER BY sort_order,id", [productId]);
  const snapshot = Object.fromEntries(SNAPSHOT_FIELDS.map((key) => [key, product[key] ?? null]));
  snapshot.images = images;
  await run(db, "INSERT INTO product_content_submissions(product_id,actor_user_id,change_type,previous_status,new_status,content_snapshot_json) VALUES(?,?,?,?,?,?)", [productId, actorUserId, changeType, previousStatus || null, product.approval_status, JSON.stringify(snapshot)]);
}
function parseProduct(body, partial = false) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { error: "Provide product fields" };
  if (Object.keys(body).some(key => !productFields.has(key))) return { error: "Unsupported product field" };
  const result = {};
  if (!partial || Object.hasOwn(body, "name")) {
    result.name = typeof body.name === "string" ? body.name.trim() : "";
    if (result.name.length < 2 || result.name.length > 120) return { error: "Product name must be between 2 and 120 characters" };
  }
  for (const key of ["description", "location", "unit"]) if (!partial || Object.hasOwn(body, key)) {
    const limit = key === "description" ? 4000 : key === "location" ? 160 : 24;
    const value = body[key] == null && key !== "unit" ? "" : body[key];
    if (typeof value !== "string" || value.trim().length > limit || (key === "unit" && !value.trim())) return { error: `Invalid ${key}` };
    result[key] = value.trim();
  }
  if (!partial || Object.hasOwn(body, "price")) {
    const value = Number(body.price); const minor = Math.round(value * 100);
    if (!Number.isFinite(value) || value <= 0 || value > 10000000 || !Number.isSafeInteger(minor)) return { error: "Price must be a positive amount with at most two decimal places" };
    if (Math.abs(value * 100 - minor) > 1e-7) return { error: "Price must have at most two decimal places" };
    result.price_minor = minor; result.price = minor / 100;
  }
  if (!partial || Object.hasOwn(body, "quantity")) {
    const quantity = Number(body.quantity);
    if (!Number.isSafeInteger(quantity) || quantity < 0 || quantity > 100000000) return { error: "Quantity must be a whole number between 0 and 100000000" };
    result.quantity = quantity;
  }
  if (Object.hasOwn(body, "available")) {
    if (typeof body.available !== "boolean") return { error: "Availability must be true or false" };
    result.available = body.available ? 1 : 0;
  } else if (!partial) result.available = 1;
  // New listings and stock-only edits keep the safe default (zero stock is never purchasable).
  // An explicit availability request with zero stock is rejected by the route instead of being
  // silently ignored, so the farmer gets clear feedback.
  if (result.quantity === 0 && (!partial || !Object.hasOwn(body, "available"))) result.available = 0;
  if (!partial || Object.hasOwn(body, "category_id")) {
    const category = body.category_id == null || body.category_id === "" ? null : Number(body.category_id);
    if (category !== null && (!Number.isSafeInteger(category) || category < 1)) return { error: "Invalid category" };
    result.category_id = category;
  }
  if (Object.hasOwn(body, "harvest_date")) {
    const date = body.harvest_date;
    if (date !== null && date !== "" && (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`)) || new Date(`${date}T00:00:00Z`).toISOString().slice(0,10)!==date)) return { error: "Harvest date must use YYYY-MM-DD" };
    result.harvest_date = date || null;
  }
  return { value: result };
}
async function farmerEligible(db, userId) {
  return Boolean(await get(db, "SELECT u.id FROM users u JOIN farmer_applications a ON a.user_id=u.id WHERE u.id=? AND u.role='farmer' AND u.status='active' AND a.status='approved'", [userId]));
}
async function productRow(db, id) {
  return get(db, `SELECT p.*,c.name AS category_name,im.storage_key AS primary_storage_key,
    CASE WHEN p.owner_user_id IS NULL THEN NULL ELSE COALESCE(NULLIF(a.farm_name,''),u.name) END AS farmer_name
    FROM products p LEFT JOIN product_categories c ON c.id=p.category_id
    LEFT JOIN product_images im ON im.id=p.primary_image_id AND im.product_id=p.id
    LEFT JOIN users u ON u.id=p.owner_user_id LEFT JOIN farmer_applications a ON a.user_id=u.id WHERE p.id=?`, [id]);
}
function createProductRouter({ db, auth }) {
  const router = express.Router();
  const uploadLimits = createUploadRateLimiter({ max: config.uploadMaxUploadsPerHour, windowMs: 60 * 60 * 1000 });
  const uploadQuotaBytes = config.uploadMaxBytesPerFarmer;
  const uploadMinFreeBytes = config.uploadMinFreeBytes;
  router.get("/categories", async (_req, res) => {
    try { return res.json({ categories: await all(db, "SELECT id,name,description FROM product_categories WHERE active=1 ORDER BY name COLLATE NOCASE") }); }
    catch { return res.status(500).json({ error: "Unable to load categories" }); }
  });
  router.get("/", async (req, res) => {
    const limitRaw = req.query.limit === undefined ? 24 : Number(req.query.limit), offset = req.query.offset === undefined ? 0 : Number(req.query.offset);
    if (!Number.isInteger(limitRaw) || limitRaw < 1 || !Number.isInteger(offset) || offset < 0 || offset > 100000) return res.status(400).json({ error: "Invalid pagination" });
    const limit = Math.min(100, limitRaw), where = ["p.approval_status='approved'", "p.available=1", "p.quantity > 0", "p.archived_at IS NULL", "(p.owner_user_id IS NULL OR (u.status='active' AND u.role='farmer' AND a.status='approved'))"], params = [];
    const q = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 100).toLocaleLowerCase() : "";
    if (q) { where.push("(instr(lower(p.name),?)>0 OR instr(lower(p.description),?)>0 OR instr(lower(COALESCE(c.name,'')),?)>0)"); params.push(q,q,q); }
    if (req.query.category !== undefined && req.query.category !== "") { const category = Number(req.query.category); if (!Number.isSafeInteger(category) || category < 1) return res.status(400).json({ error: "Invalid category filter" }); where.push("p.category_id=?"); params.push(category); }
    for (const [key, op] of [["minPrice", ">="], ["maxPrice", "<="]]) if (req.query[key] !== undefined) { const v=Number(req.query[key]); if (!Number.isFinite(v)||v<0||v>10000000) return res.status(400).json({error:"Invalid price filter"}); where.push(`p.price_minor ${op} ?`); params.push(Math.round(v*100)); }
    if(req.query.minPrice!==undefined&&req.query.maxPrice!==undefined&&Number(req.query.minPrice)>Number(req.query.maxPrice))return res.status(400).json({error:"Minimum price cannot exceed maximum price"});
    if (req.query.availability !== undefined && req.query.availability !== "available") return res.status(400).json({error:"Only available products are listed in the marketplace"});
    if(req.query.sort!==undefined&&! ["price_asc","price_desc","name","newest"].includes(req.query.sort))return res.status(400).json({error:"Invalid sort option"});
    const order = ({price_asc:"p.price_minor ASC,p.id DESC",price_desc:"p.price_minor DESC,p.id DESC",name:"p.name COLLATE NOCASE ASC,p.id DESC",newest:"p.id DESC"})[req.query.sort] || "p.id DESC";
    const joins = `FROM products p LEFT JOIN product_categories c ON c.id=p.category_id LEFT JOIN users u ON u.id=p.owner_user_id LEFT JOIN farmer_applications a ON a.user_id=u.id LEFT JOIN product_images im ON im.id=p.primary_image_id AND im.product_id=p.id`;
    const base = `${joins} WHERE ${where.join(" AND ")}`;
    try { const total=(await get(db,`SELECT COUNT(*) AS total ${base}`,params)).total; const rows=await all(db,`SELECT p.*,c.name AS category_name,im.storage_key AS primary_storage_key,CASE WHEN p.owner_user_id IS NULL THEN NULL ELSE COALESCE(NULLIF(a.farm_name,''),u.name) END AS farmer_name ${base} ORDER BY ${order} LIMIT ? OFFSET ?`, [...params,limit,offset]); const products=rows.map(makeProduct); if(Object.keys(req.query).length===0)return res.json(products); return res.json({products,total,limit,offset}); }
    catch { return res.status(500).json({ error: "Unable to load products" }); }
  });
  router.get("/:id", async (req,res,next)=>{if(req.params.id==="mine")return next();const id=Number(req.params.id);if(!Number.isSafeInteger(id)||id<1)return res.status(400).json({error:"Invalid product ID"});try{const row=await get(db,`SELECT p.*,c.name AS category_name,im.storage_key AS primary_storage_key,CASE WHEN p.owner_user_id IS NULL THEN NULL ELSE COALESCE(NULLIF(a.farm_name,''),u.name) END AS farmer_name FROM products p LEFT JOIN product_categories c ON c.id=p.category_id LEFT JOIN product_images im ON im.id=p.primary_image_id AND im.product_id=p.id LEFT JOIN users u ON u.id=p.owner_user_id LEFT JOIN farmer_applications a ON a.user_id=u.id WHERE p.id=? AND p.archived_at IS NULL AND p.approval_status='approved' AND p.available=1 AND p.quantity > 0 AND (p.owner_user_id IS NULL OR (u.status='active' AND u.role='farmer' AND a.status='approved'))`,[id]);if(!row)return res.status(404).json({error:"Product not found"});return res.json({product:makeProduct(row)});}catch{return res.status(500).json({error:"Unable to load product"});}});

  // Retired in M4: this legacy path created ownerless listings that bypassed moderation
  // and inventory. Creation now goes through the farmer workflow so every listing is
  // owned, moderated and stock-tracked. The route is kept only to return a clear error.
  router.post("/", auth, requireAdmin, (_req, res) => res.status(410).json({ error: "Direct product creation is retired. Farmers create products through the product management workflow so listings enter moderation." }));

  router.use(auth, requireRoles("farmer"));
  // Farmer product writes (create, edit, resubmit, archive, image changes) share one
  // per-farmer budget; image uploads keep their separate byte and count quotas.
  const productWriteLimit = createWriteLimiter({ name: "product write", max: config.productWriteRateLimitMax, windowMs: config.productWriteRateLimitWindowMs, maxBuckets: config.rateLimitMaxBuckets });
  router.use(async (req,res,next) => { try { if (!await farmerEligible(db,req.user.id)) return res.status(403).json({error:"An active approved farmer account is required"}); return next(); } catch { return res.status(500).json({error:"Unable to verify farmer access"}); } });
  router.get("/mine", async (req,res) => {
    const rawLimit=req.query.limit===undefined?25:Number(req.query.limit),offset=req.query.offset===undefined?0:Number(req.query.offset);
    if(!Number.isInteger(rawLimit)||rawLimit<1||!Number.isInteger(offset)||offset<0||offset>100000)return res.status(400).json({error:"Invalid pagination"});
    const limit=Math.min(100,rawLimit);
    try { const total=(await get(db,"SELECT COUNT(*) AS total FROM products WHERE owner_user_id=? AND archived_at IS NULL",[req.user.id])).total;const rows=await all(db,`SELECT p.*,c.name AS category_name,im.storage_key AS primary_storage_key,COALESCE(NULLIF(a.farm_name,''),u.name) AS farmer_name FROM products p LEFT JOIN product_categories c ON c.id=p.category_id LEFT JOIN product_images im ON im.id=p.primary_image_id AND im.product_id=p.id LEFT JOIN users u ON u.id=p.owner_user_id LEFT JOIN farmer_applications a ON a.user_id=u.id WHERE p.owner_user_id=? AND p.archived_at IS NULL ORDER BY p.updated_at DESC,p.id DESC LIMIT ? OFFSET ?`,[req.user.id,limit,offset]);const summary=await get(db,`SELECT COUNT(*) AS total,SUM(CASE WHEN approval_status='approved' THEN 1 ELSE 0 END) AS approved,SUM(CASE WHEN approval_status='pending' THEN 1 ELSE 0 END) AS pending,SUM(CASE WHEN approval_status='rejected' THEN 1 ELSE 0 END) AS rejected,SUM(CASE WHEN available=0 THEN 1 ELSE 0 END) AS unavailable FROM products WHERE owner_user_id=? AND archived_at IS NULL`,[req.user.id]);return res.json({products:rows.map(row=>({...makeProduct(row),approval_status:row.approval_status,moderation_reason:row.moderation_reason,harvest_date:row.harvest_date,updated_at:row.updated_at})),total,limit,offset,summary:Object.fromEntries(Object.entries(summary).map(([key,value])=>[key,Number(value||0)]))}); }
    catch { return res.status(500).json({error:"Unable to load your products"}); }
  });
  router.post("/farmer", productWriteLimit, async (req,res) => {
    const parsed=parseProduct(req.body); if(parsed.error) return res.status(400).json({error:parsed.error}); const p=parsed.value;
    try { if(p.category_id && !await get(db,"SELECT id FROM product_categories WHERE id=? AND active=1",[p.category_id])) return res.status(400).json({error:"Choose an active category"});
      const inserted=await run(db,"INSERT INTO products(owner_user_id,name,normalized_name,description,price,price_minor,location,category_id,unit,normalized_unit,quantity,harvest_date,available,approval_status,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'pending',CURRENT_TIMESTAMP)",[req.user.id,p.name,normalizeProductSearchText(p.name),p.description,p.price,p.price_minor,p.location,p.category_id,p.unit,normalizeProductSearchText(p.unit||"kg"),p.quantity,p.harvest_date||null,p.available]);
      return res.status(201).json({product:{...makeProduct(await productRow(db,inserted.lastID)),approval_status:"pending",moderation_reason:null}});
    } catch { return res.status(500).json({error:"Unable to create product"}); }
  });
  router.post("/mine/:id/resubmit", productWriteLimit, async (req,res) => {
    const id=Number(req.params.id); if(!Number.isSafeInteger(id)||id<1)return res.status(400).json({error:"Invalid product ID"});
    if(req.body&&Object.keys(req.body).length)return res.status(400).json({error:"Unsupported resubmission field"});
    try {
      const result=await transaction(db,async()=>{
        const product=await get(db,"SELECT id,approval_status FROM products WHERE id=? AND owner_user_id=? AND archived_at IS NULL",[id,req.user.id]);
        if(!product)return {missing:true};
        if(product.approval_status==="pending")return {already:true};
        if(product.approval_status!=="rejected")return {notRejected:true};
        const now=new Date().toISOString();
        await run(db,"UPDATE products SET approval_status='pending',moderation_reason=NULL,reviewed_by=NULL,reviewed_at=NULL,updated_at=? WHERE id=? AND owner_user_id=?",[now,id,req.user.id]);
        await run(db,"INSERT INTO product_submission_events(product_id,actor_user_id,event_type,previous_status,new_status,created_at) VALUES(?,?,'resubmitted',?,'pending',?)",[id,req.user.id,product.approval_status,now]);
        await recordProductContentSubmission(db,id,req.user.id,"resubmitted",product.approval_status);
        return {ok:true};
      });
      if(result.missing)return res.status(404).json({error:"Product not found"});
      if(result.already)return res.status(409).json({error:"This product is already awaiting review"});
      if(result.notRejected)return res.status(409).json({error:"Only rejected products can be resubmitted"});
      const row=await productRow(db,id);
      return res.json({product:{...makeProduct(row),approval_status:row.approval_status,moderation_reason:row.moderation_reason}});
    } catch { return res.status(500).json({error:"Unable to resubmit product"}); }
  });
  router.get("/mine/:id", async (req,res) => { const id=Number(req.params.id); if(!Number.isSafeInteger(id)||id<1)return res.status(400).json({error:"Invalid product ID"}); try { const row=await get(db,"SELECT * FROM products WHERE id=? AND owner_user_id=? AND archived_at IS NULL",[id,req.user.id]); if(!row)return res.status(404).json({error:"Product not found"}); const hydrated=await productRow(db,id); const product={...makeProduct(hydrated),primary_image_id:row.primary_image_id,approval_status:row.approval_status,moderation_reason:row.moderation_reason,harvest_date:row.harvest_date,images:await all(db,"SELECT id,storage_key,mime_type,file_size,sort_order,CASE WHEN id=? THEN 1 ELSE 0 END AS is_primary FROM product_images WHERE product_id=? ORDER BY sort_order,id",[row.primary_image_id,id])}; return res.json({product}); } catch{return res.status(500).json({error:"Unable to load product"});} });
  // The product read, the moderation-status decision and the write all happen inside one
  // serialized transaction. If the status were read outside it, an administrator approval
  // landing between the read and the update would be silently overwritten, leaving approved
  // listings carrying farmer edits that were never reviewed (audit finding F-01).
  router.patch("/mine/:id", productWriteLimit, async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: "Invalid product ID" });
    const parsed = parseProduct(req.body, true);
    if (parsed.error) return res.status(400).json({ error: parsed.error });
    const p = parsed.value;
    if (!Object.keys(p).length) return res.status(400).json({ error: "Provide fields to update" });
    try {
      const outcome = await transaction(db, async () => {
        const existing = await get(db, "SELECT id,approval_status,quantity,updated_at FROM products WHERE id=? AND owner_user_id=? AND archived_at IS NULL", [id, req.user.id]);
        if (!existing) return { status: 404, error: "Product not found" };
        if (p.available === 1 && (p.quantity === undefined ? Number(existing.quantity) <= 0 : Number(p.quantity) <= 0)) return { status: 400, error: "Set a positive quantity before marking the product available" };
        if (p.category_id && !await get(db, "SELECT id FROM product_categories WHERE id=? AND active=1", [p.category_id])) return { status: 400, error: "Choose an active category" };
        const keys = Object.keys(p);
        const assigns = keys.map((key) => `${key}=?`);
        const params = keys.map((key) => p[key]);
        if (Object.hasOwn(p, "name")) {
          assigns.push("normalized_name=?");
          params.push(normalizeProductSearchText(p.name));
        }
        if (Object.hasOwn(p, "unit")) {
          assigns.push("normalized_unit=?");
          params.push(normalizeProductSearchText(p.unit || "kg"));
        }
        const important = ["name", "description", "category_id", "price_minor", "unit", "harvest_date", "location"].some((key) => Object.hasOwn(p, key));
        // Approved listings keep returning to review on content edits; rejected and pending
        // listings keep their current status and reason until an explicit resubmission.
        if (important && existing.approval_status === "approved") {
          assigns.push("approval_status='pending'", "moderation_reason=NULL", "reviewed_by=NULL", "reviewed_at=NULL");
        }
        assigns.push("updated_at=CURRENT_TIMESTAMP");
        // Guarded update: the row must still be in the state read above. A concurrent
        // moderation decision makes this match nothing, and the farmer gets a conflict
        // instead of silently overwriting newer review state.
        const updated = await run(db, `UPDATE products SET ${assigns.join(",")} WHERE id=? AND owner_user_id=? AND archived_at IS NULL AND approval_status=? AND COALESCE(updated_at,'')=?`, [...params, id, req.user.id, existing.approval_status, existing.updated_at || ""]);
        if (updated.changes !== 1) return { status: 409, error: "This product changed while you were editing it. Reload and try again." };
        if (important) await recordProductContentSubmission(db,id,req.user.id,"content_edit",existing.approval_status);
        return null;
      });
      if (outcome) return res.status(outcome.status).json({ error: outcome.error });
      const row = await productRow(db, id);
      return res.json({ product: { ...makeProduct(row), approval_status: row.approval_status, moderation_reason: row.moderation_reason } });
    } catch { return res.status(500).json({ error: "Unable to update product" }); }
  });
  router.delete("/mine/:id", productWriteLimit, async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: "Invalid product ID" });
    try {
      const outcome = await transaction(db, async () => {
        const row = await get(db, "SELECT id FROM products WHERE id=? AND owner_user_id=? AND archived_at IS NULL", [id, req.user.id]);
        if (!row) return { notFound: true };
        const hasHistory = (await get(db, `SELECT (
          (SELECT COUNT(*) FROM product_moderation_history WHERE product_id=?) +
          (SELECT COUNT(*) FROM product_submission_events WHERE product_id=?) +
          (SELECT COUNT(*) FROM product_content_submissions WHERE product_id=?)
        ) AS n`, [id,id,id])).n > 0;
        const files = await all(db, "SELECT storage_key FROM product_images WHERE product_id=? ORDER BY id", [id]);
        if (hasHistory) {
          const archived = await run(db, "UPDATE products SET archived_at=CURRENT_TIMESTAMP,available=0,updated_at=CURRENT_TIMESTAMP WHERE id=? AND owner_user_id=? AND archived_at IS NULL", [id, req.user.id]);
          if (archived.changes !== 1) return { notFound: true };
          await run(db, "DELETE FROM product_images WHERE product_id=?", [id]);
          return { archived: true, files };
        }
        const deleted = await run(db, "DELETE FROM products WHERE id=? AND owner_user_id=? AND archived_at IS NULL", [id, req.user.id]);
        if (deleted.changes !== 1) return { notFound: true };
        return { archived: false, files };
      });
      if (outcome.notFound) return res.status(404).json({ error: "Product not found" });
      for (const file of outcome.files) {
        try {
          await images.removeImage(file.storage_key);
        } catch {
          console.error("Product image cleanup failed after database commit; startup orphan cleanup will retry.");
        }
      }
      if (outcome.archived) return res.json({ archived: true, message: "Product archived. Its moderation history and audit trail are preserved." });
      return res.status(204).end();
    } catch {
      return res.status(500).json({ error: "Unable to delete product" });
    }
  });
  router.post("/mine/:id/images", async (req,res) => {
    const id=Number(req.params.id); if(!Number.isSafeInteger(id)||id<1)return res.status(400).json({error:"Invalid product ID"});
    let file;
    try {
      if(!await get(db,"SELECT id FROM products WHERE id=? AND owner_user_id=? AND archived_at IS NULL",[id,req.user.id]))return res.status(404).json({error:"Product not found"});
      if((await get(db,"SELECT COUNT(*) AS n FROM product_images WHERE product_id=?",[id])).n>=8)return res.status(409).json({error:"A product can have at most 8 images"});
      const limited=uploadLimits.check(req.user.id);
      if(!limited.allowed){res.set("Retry-After",String(Math.max(1,Math.ceil(limited.retryAfterMs/1000))));return res.status(429).json({error:"Too many image uploads. Try again later."});}
      const existingBytes=await images.aggregateBytes(db,req.user.id);
      if(existingBytes>=uploadQuotaBytes)return res.status(409).json({error:"Storage quota exceeded. Remove unused images before uploading more."});
      const raw=await images.readRequest(req);
      const parsed=images.parseMultipartFile(raw,req.headers["content-type"]);
      if(parsed.error)return res.status(400).json({error:parsed.error});
      if(existingBytes+parsed.file.buffer.length>uploadQuotaBytes)return res.status(409).json({error:"Storage quota exceeded. Remove unused images before uploading more."});
      file=await images.writeImage(parsed.file,{minFreeBytes:uploadMinFreeBytes});
      const result=await transaction(db,async()=>{
        const product=await get(db,"SELECT id,primary_image_id,approval_status FROM products WHERE id=? AND owner_user_id=? AND archived_at IS NULL",[id,req.user.id]);
        if(!product)throw Object.assign(new Error("product_unavailable"),{code:"PRODUCT_UNAVAILABLE"});
        const count=await get(db,"SELECT COUNT(*) AS n FROM product_images WHERE product_id=?",[id]);
        if(count.n>=8)throw Object.assign(new Error("image_limit"),{code:"IMAGE_LIMIT"});
        const used=await images.aggregateBytes(db,req.user.id);
        if(used+file.size>uploadQuotaBytes)throw Object.assign(new Error("quota"),{code:"QUOTA"});
        const inserted=await run(db,"INSERT INTO product_images(product_id,storage_key,original_name,mime_type,file_size,sort_order) VALUES(?,?,?,?,?,?)",[id,file.key,parsed.file.originalName,file.mimeType,file.size,count.n]);
        if(!product.primary_image_id)await run(db,"UPDATE products SET primary_image_id=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND owner_user_id=? AND archived_at IS NULL",[inserted.lastID,id,req.user.id]);
        if(product.approval_status==="approved")await run(db,"UPDATE products SET approval_status='pending',moderation_reason=NULL,reviewed_by=NULL,reviewed_at=NULL,updated_at=CURRENT_TIMESTAMP WHERE id=? AND owner_user_id=? AND archived_at IS NULL AND approval_status='approved'",[id,req.user.id]);
        await recordProductContentSubmission(db,id,req.user.id,"image_added",product.approval_status);
        return {id:inserted.lastID};
      });
      return res.status(201).json({image:{id:result.id,url:`/api/product-images/${file.key}`,mime_type:file.mimeType,file_size:file.size}});
    } catch(e) {
      if(file)await fs.unlink(file.path).catch(()=>{});
      if(e.code==="TOO_LARGE")return res.status(413).json({error:"Image must be 5 MB or smaller"});
      if(e.code==="INVALID_IMAGE")return res.status(400).json({error:"Image could not be processed"});
      if(e.code==="PRODUCT_UNAVAILABLE")return res.status(404).json({error:"Product not found"});
      if(e.code==="IMAGE_LIMIT")return res.status(409).json({error:"A product can have at most 8 images"});
      if(e.code==="QUOTA")return res.status(409).json({error:"Storage quota exceeded. Remove unused images before uploading more."});
      if(e.code==="DISK_FULL")return res.status(507).json({error:"Image storage is temporarily unavailable"});
      return res.status(500).json({error:"Unable to save image"});
    }
  });
  router.delete("/mine/:id/images/:imageId",productWriteLimit,async(req,res)=>{const id=Number(req.params.id),imageId=Number(req.params.imageId); if(!Number.isSafeInteger(id)||id<1||!Number.isSafeInteger(imageId)||imageId<1)return res.status(400).json({error:"Invalid image"});try{const result=await transaction(db,async()=>{const product=await get(db,"SELECT id,approval_status FROM products WHERE id=? AND owner_user_id=? AND archived_at IS NULL",[id,req.user.id]);if(!product)return null;const image=await get(db,"SELECT id,storage_key FROM product_images WHERE id=? AND product_id=?",[imageId,id]);if(!image)return false;await run(db,"UPDATE products SET primary_image_id=(SELECT id FROM product_images WHERE product_id=? AND id<>? ORDER BY sort_order,id LIMIT 1) WHERE id=? AND primary_image_id=?",[id,imageId,id,imageId]);await run(db,"DELETE FROM product_images WHERE id=? AND product_id=?",[imageId,id]);if(product.approval_status==="approved")await run(db,"UPDATE products SET approval_status='pending',moderation_reason=NULL,reviewed_by=NULL,reviewed_at=NULL,updated_at=CURRENT_TIMESTAMP WHERE id=? AND owner_user_id=? AND archived_at IS NULL AND approval_status='approved'",[id,req.user.id]);else await run(db,"UPDATE products SET updated_at=CURRENT_TIMESTAMP WHERE id=? AND owner_user_id=? AND archived_at IS NULL",[id,req.user.id]);await recordProductContentSubmission(db,id,req.user.id,"image_removed",product.approval_status);return image;});if(result===null)return res.status(404).json({error:"Product not found"});if(result===false)return res.status(404).json({error:"Image not found"});await images.removeImage(result.storage_key);return res.status(204).end();}catch{return res.status(500).json({error:"Unable to remove image"});}});
  router.patch("/mine/:id/images/:imageId/primary",productWriteLimit,async(req,res)=>{const id=Number(req.params.id),imageId=Number(req.params.imageId);if(!Number.isSafeInteger(id)||id<1||!Number.isSafeInteger(imageId)||imageId<1)return res.status(400).json({error:"Invalid image"});try{const result=await transaction(db,async()=>{const product=await get(db,"SELECT id,approval_status,primary_image_id FROM products WHERE id=? AND owner_user_id=? AND archived_at IS NULL",[id,req.user.id]);if(!product)return null;if(!await get(db,"SELECT id FROM product_images WHERE id=? AND product_id=?",[imageId,id]))return false;if(Number(product.primary_image_id)===imageId)return {unchanged:true};await run(db,"UPDATE products SET primary_image_id=?,approval_status=CASE WHEN approval_status='approved' THEN 'pending' ELSE approval_status END,moderation_reason=CASE WHEN approval_status='approved' THEN NULL ELSE moderation_reason END,reviewed_by=CASE WHEN approval_status='approved' THEN NULL ELSE reviewed_by END,reviewed_at=CASE WHEN approval_status='approved' THEN NULL ELSE reviewed_at END,updated_at=CURRENT_TIMESTAMP WHERE id=? AND owner_user_id=? AND archived_at IS NULL",[imageId,id,req.user.id]);await recordProductContentSubmission(db,id,req.user.id,"primary_image_changed",product.approval_status);return {ok:true};});if(!result)return res.status(404).json({error:"Product not found"});if(result===false)return res.status(404).json({error:"Product or image not found"});return res.json({ok:true});}catch{return res.status(500).json({error:"Unable to select primary image"});}});
  return router;
}
module.exports={createProductRouter,makeProduct,parseProduct,farmerEligible,productRow,productContentVersion};
