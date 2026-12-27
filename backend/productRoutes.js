const express = require("express");
const { createWriteLimiter } = require("./writeLimits");
const crypto = require("node:crypto");
const { get, all, run, transaction } = require("./sqlite");
const { requireRoles, requireAdmin } = require("./middleware");
const images = require("./productImageStorage");
const config = require("./config");
const { createUploadRateLimiter } = require("./uploadLimits");
const { normalizeProductSearchText } = require("./productSearch");
const { parsePublicListingQuery, parseMineListingQuery, parsePositiveId, listingEnvelope } = require("./productDiscoveryQuery");
const { effectiveAttributeSchema, getPublicCategories } = require("./adminCategoryRoutes");
const { validateAttributeValues, parseJson } = require("./catalogueSchema");
const { PUBLIC_PRODUCT_PREDICATE, ACTIVE_CATEGORY_ANCESTRY_PREDICATE } = require("./productVisibility");
const { publicProductImagePredicate } = require("./imageRights");
const { catalogueLinkConflict, resolveCatalogueProductForWrite } = require("./catalogueAssociation");

const productFields = new Set(["name", "description", "category_id", "price", "unit", "quantity", "harvest_date", "available", "location", "attributes", "catalogue_product_id"]);
function makeProduct(row) {
  const safeLegacy = typeof row.image === "string" && /^[A-Za-z0-9._-]+$/.test(row.image) ? row.image : null;
  const localImage = row.primary_storage_key ? `/api/product-images/${encodeURIComponent(row.primary_storage_key)}` : null;
  const image = row.primary_external_image_url || localImage || safeLegacy;
  const primaryImage = row.primary_external_image_url ? {
    url: row.primary_external_image_url,
    provider: row.primary_external_provider,
    creator: row.primary_external_creator,
    source_url: row.primary_external_source_url,
    attribution_text: row.primary_external_attribution_text,
    attribution_url: row.primary_external_attribution_url,
    license_name: row.primary_external_license_name,
    license_url: row.primary_external_license_url
  } : localImage ? {
    url: localImage,
    source_type: row.primary_demo_provider ? "demo_import" : row.primary_image_source_type || "legacy",
    rights_status: row.primary_image_rights_status || "legacy_unverified",
    attribution_text: row.primary_demo_attribution_text || row.primary_image_attribution_text || null,
    attribution_url: row.primary_image_attribution_url || null,
    creator: row.primary_demo_creator || null,
    source_url: row.primary_demo_source_url || null,
    license_name: row.primary_demo_license === "by" ? `CC BY ${row.primary_demo_license_version}`
      : row.primary_demo_license === "by-sa" ? `CC BY-SA ${row.primary_demo_license_version}`
        : row.primary_demo_license === "cc0" ? `CC0 ${row.primary_demo_license_version}`
          : row.primary_demo_license === "pdm" ? `Public Domain Mark ${row.primary_demo_license_version}`
            : row.primary_image_license_name || null,
    license_url: row.primary_demo_license_url || row.primary_image_license_url || null,
    demo_attribution_verified: Boolean(row.primary_demo_provider),
    provider: row.primary_demo_provider || null
  } : safeLegacy ? { url: safeLegacy, source_type: "legacy" } : null;
  const availableQuantity = Number(row.quantity || 0);
  const reservedQuantity = Number(row.reserved_quantity || 0);
  return { id: row.id, name: row.name, description: row.description || "", price: Number(row.price_minor ?? Math.round(Number(row.price) * 100)) / 100,
    location: row.location || "", image, unit: row.unit || "kg", quantity: availableQuantity,
    reserved_quantity: reservedQuantity, on_hand_quantity: availableQuantity + reservedQuantity,
    auto_sold_out: Boolean(row.auto_sold_out), available: Boolean(row.available),
    category: row.category_name || null, category_id: row.category_id || null, farmer_name: row.farmer_name || null,
    catalogue_product_id: row.catalogue_product_id ?? null, offer_id: row.id,
    farmer_public_id: row.farmer_public_id || null,
    farmer_location: [row.farmer_city, row.farmer_district, row.farmer_state].filter(Boolean).join(", "),
    farmer_is_demo: Boolean(row.farmer_is_demo),
    is_demo: Boolean(row.is_demo),
    attributes: parseJson(row.attributes_json || "{}", {}), primary_image: primaryImage };
}
function makePublicProduct(row) {
  const product = makeProduct(row);
  delete product.reserved_quantity;
  delete product.on_hand_quantity;
  delete product.auto_sold_out;
  return product;
}
const { SNAPSHOT_FIELDS, canonicalJson, canonicalizeStoredJson, productContentVersion, legacyProductContentVersion, contentVersionMatches } = require("./productContentVersion");
async function recordProductContentSubmission(db, productId, actorUserId, changeType, previousStatus) {
  const product = await get(db, `SELECT id,name,description,price,price_minor,location,category_id,attributes_json,unit,quantity,harvest_date,available,approval_status,archived_at,primary_image_id,primary_external_image_id FROM products WHERE id=?`, [productId]);
  const uploads = await all(db, "SELECT id,'upload' AS source,storage_key,mime_type,file_size,sort_order,rights_status FROM product_images WHERE product_id=? ORDER BY sort_order,id", [productId]);
  const providers = await all(db, "SELECT id,'provider' AS source,sort_order,provider,provider_asset_id,image_url,source_url,creator,attribution_text,attribution_url,license_name,license_url FROM provider_images WHERE product_id=? ORDER BY sort_order,id", [productId]);
  const images = [...uploads, ...providers];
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
  if (Object.hasOwn(body, "attributes")) {
    if (!body.attributes || typeof body.attributes !== "object" || Array.isArray(body.attributes)) return { error: "Product attributes must be an object" };
    result.attributes = body.attributes;
  }
  if (Object.hasOwn(body, "catalogue_product_id")) {
    const raw = body.catalogue_product_id;
    if (raw === null || raw === "") result.catalogue_product_id = null;
    else {
      const value = Number(raw);
      if (!Number.isSafeInteger(value) || value < 1) return { error: "Choose a valid catalogue product" };
      result.catalogue_product_id = value;
    }
  }
  return { value: result };
}
async function farmerEligible(db, userId) {
  return Boolean(await get(db, "SELECT u.id FROM users u JOIN farmer_applications a ON a.user_id=u.id WHERE u.id=? AND u.role='farmer' AND u.status='active' AND a.status='approved'", [userId]));
}
async function productRow(db, id) {
  return get(db, `SELECT p.*,c.name AS category_name,
    CASE WHEN im.rights_status='rejected' THEN NULL ELSE im.storage_key END AS primary_storage_key,
    im.source_type AS primary_image_source_type,im.rights_status AS primary_image_rights_status,
    im.rights_attribution_text AS primary_image_attribution_text,im.rights_attribution_url AS primary_image_attribution_url,
    im.rights_license_name AS primary_image_license_name,im.rights_license_url AS primary_image_license_url,
    pi.image_url AS primary_external_image_url,pi.provider AS primary_external_provider,pi.source_url AS primary_external_source_url,
    pi.creator AS primary_external_creator,
    pi.attribution_text AS primary_external_attribution_text,pi.attribution_url AS primary_external_attribution_url,
    pi.license_name AS primary_external_license_name,pi.license_url AS primary_external_license_url,
    CASE WHEN p.owner_user_id IS NULL THEN NULL ELSE COALESCE(NULLIF(a.farm_name,''),u.name) END AS farmer_name,
    a.public_id AS farmer_public_id,a.city_village AS farmer_city,a.district AS farmer_district,a.state AS farmer_state,u.is_demo AS farmer_is_demo
    FROM products p LEFT JOIN product_categories c ON c.id=p.category_id
    LEFT JOIN product_images im ON im.id=p.primary_image_id AND im.product_id=p.id
    LEFT JOIN provider_images pi ON pi.id=p.primary_external_image_id AND pi.product_id=p.id
    LEFT JOIN users u ON u.id=p.owner_user_id LEFT JOIN farmer_applications a ON a.user_id=u.id WHERE p.id=?`, [id]);
}
async function validateCategoryAttributes(db, categoryId, attributes, { requireActive = true } = {}) {
  if (categoryId === null || categoryId === undefined) {
    if (!attributes || typeof attributes !== "object" || Array.isArray(attributes) || Object.keys(attributes).length) return { error: "Choose a category before adding category-specific attributes" };
    return { value: {} };
  }
  const category = await get(db, "SELECT id,active FROM product_categories WHERE id=?", [categoryId]);
  if (!category || (requireActive && !category.active)) return { error: "Choose an active category" };
  const schema = await effectiveAttributeSchema(db, categoryId);
  return validateAttributeValues(attributes || {}, schema);
}
function createProductRouter({ db, auth }) {
  const router = express.Router();
  const uploadLimits = createUploadRateLimiter({ max: config.uploadMaxUploadsPerHour, windowMs: 60 * 60 * 1000 });
  const uploadQuotaBytes = config.uploadMaxBytesPerFarmer;
  const uploadMinFreeBytes = config.uploadMinFreeBytes;
  router.get("/categories", async (_req, res) => {
    try { return res.json({ categories: await getPublicCategories(db) }); }
    catch { return res.status(500).json({ error: "Unable to load categories" }); }
  });
  router.get("/", async (req, res) => {
    const parsed = parsePublicListingQuery(req.query);
    if (parsed.error) return res.status(400).json({ error: parsed.error });
    const { categoryId, minPrice, maxPrice, sort, order, farmer, attributeFilters, limit, offset } = parsed;
    const q = parsed.q;
    const where = [PUBLIC_PRODUCT_PREDICATE], params = [];
    const appliedFilters = {};

    if (q) { appliedFilters.q = q; where.push("(instr(COALESCE(p.normalized_name,''),?)>0 OR instr(lower(COALESCE(p.description,'')),?)>0 OR instr(COALESCE(c.normalized_name,''),?)>0)"); params.push(q,q,q); }
    if (categoryId !== null) {
      appliedFilters.category = categoryId;
      where.push(`p.category_id IN (
        WITH RECURSIVE descendants(id) AS (
          SELECT id FROM product_categories WHERE id=? AND active=TRUE
            UNION SELECT child.id FROM product_categories child JOIN descendants d ON child.parent_id=d.id WHERE child.active=TRUE
        ) SELECT id FROM descendants
      )`);
      params.push(categoryId);
    }
    if (minPrice) { appliedFilters.minPrice = minPrice.value; where.push("p.price_minor >= ?"); params.push(minPrice.minor); }
    if (maxPrice) { appliedFilters.maxPrice = maxPrice.value; where.push("p.price_minor <= ?"); params.push(maxPrice.minor); }
    if (req.query.availability === "available") appliedFilters.availability = "available";
    if (farmer) {
      appliedFilters.farmer = farmer;
      where.push("instr(lower(COALESCE(NULLIF(a.farm_name,''),u.name,'')),?)>0");
      params.push(farmer);
    }
    const appliedAttributes = {};
    if (attributeFilters.length) {
      const schema = await effectiveAttributeSchema(db, categoryId);
      for (const parameter of attributeFilters) {
        const key = parameter.slice(5);
        const definition = schema.find((field) => field.key === key);
        const value = req.query[parameter];
        if (!definition || typeof value !== "string" || value.length > 200) return res.status(400).json({ error: "Invalid category attribute filter" });
        const checked = validateAttributeValues({ [key]: definition.type === "multiselect" ? [...new Set(value.split(",").filter(Boolean))] : definition.type === "number" ? Number(value) : definition.type === "boolean" ? value === "true" ? true : value === "false" ? false : value : value }, [definition], { requireAll: false });
        if (checked.error) return res.status(400).json({ error: checked.error });
        const normalized = checked.value[key];
        appliedAttributes[key] = normalized;
        if (definition.type === "multiselect") {
          if (!normalized.length) return res.status(400).json({ error: "Select at least one valid category attribute value" });
          where.push(`EXISTS (SELECT 1 FROM json_each(p.attributes_json, ?) AS attribute_value WHERE attribute_value.value IN (${normalized.map(() => "?").join(",")}))`);
          params.push(`$.${key}`, ...normalized);
        } else {
          where.push("json_extract(p.attributes_json,?)=?");
          params.push(`$.${key}`, definition.type === "boolean" ? normalized ? 1 : 0 : normalized);
        }
      }
    }
    const joins = `FROM products p LEFT JOIN product_categories c ON c.id=p.category_id LEFT JOIN users u ON u.id=p.owner_user_id LEFT JOIN farmer_applications a ON a.user_id=u.id LEFT JOIN product_images im ON im.id=p.primary_image_id AND im.product_id=p.id AND ${publicProductImagePredicate("im")} LEFT JOIN demo_image_attributions dia ON dia.product_image_id=im.id AND dia.product_id=im.product_id LEFT JOIN provider_images pi ON pi.id=p.primary_external_image_id AND pi.product_id=p.id`;
    const countJoins = `FROM products p LEFT JOIN product_categories c ON c.id=p.category_id LEFT JOIN users u ON u.id=p.owner_user_id LEFT JOIN farmer_applications a ON a.user_id=u.id`;
    const whereSql = where.join(" AND ");
    const base = `${joins} WHERE ${whereSql}`;
    const countBase = `${countJoins} WHERE ${whereSql}`;
    try { const total=(await get(db,`SELECT COUNT(*) AS total ${countBase}`,params)).total; const rows=await all(db,`SELECT p.*,c.name AS category_name,im.storage_key AS primary_storage_key,
      im.source_type AS primary_image_source_type,im.rights_status AS primary_image_rights_status,
      im.rights_attribution_text AS primary_image_attribution_text,im.rights_attribution_url AS primary_image_attribution_url,
      im.rights_license_name AS primary_image_license_name,im.rights_license_url AS primary_image_license_url,
      dia.provider AS primary_demo_provider,dia.creator AS primary_demo_creator,dia.attribution_text AS primary_demo_attribution_text,
      dia.source_url AS primary_demo_source_url,dia.license AS primary_demo_license,dia.license_version AS primary_demo_license_version,
      dia.license_url AS primary_demo_license_url,
      pi.image_url AS primary_external_image_url,pi.provider AS primary_external_provider,pi.source_url AS primary_external_source_url,pi.creator AS primary_external_creator,
      pi.attribution_text AS primary_external_attribution_text,pi.attribution_url AS primary_external_attribution_url,
      pi.license_name AS primary_external_license_name,pi.license_url AS primary_external_license_url,
      CASE WHEN p.owner_user_id IS NULL THEN NULL ELSE COALESCE(NULLIF(a.farm_name,''),u.name) END AS farmer_name,a.public_id AS farmer_public_id,a.city_village AS farmer_city,a.district AS farmer_district,a.state AS farmer_state,u.is_demo AS farmer_is_demo,p.catalogue_product_id,p.is_demo ${base} ORDER BY ${order} LIMIT ? OFFSET ?`, [...params,limit,offset]); const products=rows.map(makePublicProduct); return res.json(listingEnvelope({ products, total, limit, offset, filters: { ...appliedFilters, ...(Object.keys(appliedAttributes).length ? { attributes: appliedAttributes } : {}) }, sort })); }
    catch (error) { return res.status(500).json({ error: "Unable to load products" }); }
  });
  router.get("/:id/related", async (req,res)=>{
    const parsedId=parsePositiveId(req.params.id,"product ID");
    if(parsedId.error)return res.status(400).json({error:"Invalid product ID"});
    if(Object.keys(req.query).some(key=>key!=="limit"))return res.status(400).json({error:"Unsupported related product parameter"});
    let limit=4;
    if(req.query.limit!==undefined){if(typeof req.query.limit!=="string"||!/^\d+$/.test(req.query.limit))return res.status(400).json({error:"Invalid pagination"});limit=Number(req.query.limit);if(!Number.isSafeInteger(limit)||limit<1||limit>12)return res.status(400).json({error:"Invalid pagination"});}
    try{
      const current=await get(db,`SELECT p.id,p.category_id,p.owner_user_id FROM products p LEFT JOIN users u ON u.id=p.owner_user_id LEFT JOIN farmer_applications a ON a.user_id=u.id WHERE p.id=? AND ${PUBLIC_PRODUCT_PREDICATE}`,[parsedId.value]);
      if(!current)return res.status(404).json({error:"Product not found"});
      const rows=await all(db,`SELECT p.*,c.name AS category_name,im.storage_key AS primary_storage_key,
        im.source_type AS primary_image_source_type,im.rights_status AS primary_image_rights_status,
        im.rights_attribution_text AS primary_image_attribution_text,im.rights_attribution_url AS primary_image_attribution_url,
        im.rights_license_name AS primary_image_license_name,im.rights_license_url AS primary_image_license_url,
        dia.provider AS primary_demo_provider,dia.creator AS primary_demo_creator,dia.attribution_text AS primary_demo_attribution_text,
        dia.source_url AS primary_demo_source_url,dia.license AS primary_demo_license,dia.license_version AS primary_demo_license_version,
        dia.license_url AS primary_demo_license_url,
        pi.image_url AS primary_external_image_url,pi.provider AS primary_external_provider,pi.source_url AS primary_external_source_url,pi.creator AS primary_external_creator,
        pi.attribution_text AS primary_external_attribution_text,pi.attribution_url AS primary_external_attribution_url,
        pi.license_name AS primary_external_license_name,pi.license_url AS primary_external_license_url,
        CASE WHEN p.owner_user_id IS NULL THEN NULL ELSE COALESCE(NULLIF(a.farm_name,''),u.name) END AS farmer_name,a.public_id AS farmer_public_id,a.city_village AS farmer_city,a.district AS farmer_district,a.state AS farmer_state,u.is_demo AS farmer_is_demo,p.catalogue_product_id,p.is_demo
        FROM products p LEFT JOIN product_categories c ON c.id=p.category_id LEFT JOIN users u ON u.id=p.owner_user_id LEFT JOIN farmer_applications a ON a.user_id=u.id LEFT JOIN product_images im ON im.id=p.primary_image_id AND im.product_id=p.id AND ${publicProductImagePredicate("im")} LEFT JOIN demo_image_attributions dia ON dia.product_image_id=im.id AND dia.product_id=im.product_id LEFT JOIN provider_images pi ON pi.id=p.primary_external_image_id AND pi.product_id=p.id
        WHERE ${PUBLIC_PRODUCT_PREDICATE} AND p.id<>? AND p.category_id IN (
          WITH RECURSIVE related_categories(id) AS (
            SELECT id FROM product_categories WHERE id=? AND active=TRUE
            UNION SELECT child.id FROM product_categories child JOIN related_categories rc ON child.parent_id=rc.id WHERE child.active=TRUE
          ) SELECT id FROM related_categories
        )
        ORDER BY CASE WHEN p.owner_user_id IS NOT NULL AND p.owner_user_id=? THEN 0 ELSE 1 END, CASE WHEN p.category_id=? THEN 0 ELSE 1 END, p.id DESC LIMIT ?`,[parsedId.value,current.category_id,current.owner_user_id,current.category_id,limit]);
      return res.json({products:rows.map(makePublicProduct),limit});
    }catch{return res.status(500).json({error:"Unable to load related products"});}
  });
  router.get("/:id", async (req,res,next)=>{if(req.params.id==="mine")return next();const id=Number(req.params.id);if(!Number.isSafeInteger(id)||id<1)return res.status(400).json({error:"Invalid product ID"});try{const row=await get(db,`SELECT p.*,c.name AS category_name,im.storage_key AS primary_storage_key,im.source_type AS primary_image_source_type,im.rights_status AS primary_image_rights_status,im.rights_attribution_text AS primary_image_attribution_text,im.rights_attribution_url AS primary_image_attribution_url,im.rights_license_name AS primary_image_license_name,im.rights_license_url AS primary_image_license_url,dia.provider AS primary_demo_provider,dia.creator AS primary_demo_creator,dia.attribution_text AS primary_demo_attribution_text,dia.source_url AS primary_demo_source_url,dia.license AS primary_demo_license,dia.license_version AS primary_demo_license_version,dia.license_url AS primary_demo_license_url,pi.image_url AS primary_external_image_url,pi.provider AS primary_external_provider,pi.source_url AS primary_external_source_url,pi.creator AS primary_external_creator,pi.attribution_text AS primary_external_attribution_text,pi.attribution_url AS primary_external_attribution_url,pi.license_name AS primary_external_license_name,pi.license_url AS primary_external_license_url,CASE WHEN p.owner_user_id IS NULL THEN NULL ELSE COALESCE(NULLIF(a.farm_name,''),u.name) END AS farmer_name,a.public_id AS farmer_public_id,a.city_village AS farmer_city,a.district AS farmer_district,a.state AS farmer_state,u.is_demo AS farmer_is_demo,p.catalogue_product_id FROM products p LEFT JOIN product_categories c ON c.id=p.category_id LEFT JOIN product_images im ON im.id=p.primary_image_id AND im.product_id=p.id AND ${publicProductImagePredicate("im")} LEFT JOIN demo_image_attributions dia ON dia.product_image_id=im.id AND dia.product_id=im.product_id LEFT JOIN provider_images pi ON pi.id=p.primary_external_image_id AND pi.product_id=p.id LEFT JOIN users u ON u.id=p.owner_user_id LEFT JOIN farmer_applications a ON a.user_id=u.id WHERE p.id=? AND p.approval_status='approved' AND p.available=TRUE AND p.quantity>0 AND p.archived_at IS NULL AND (p.owner_user_id IS NULL OR (u.status='active' AND u.role='farmer' AND a.status='approved')) AND ${ACTIVE_CATEGORY_ANCESTRY_PREDICATE}`,[id]);if(!row)return res.status(404).json({error:"Product not found"});const uploads = row.primary_image_id ? await all(db,`SELECT product_images.id,'upload' AS source_type,product_images.storage_key,product_images.mime_type,product_images.file_size,product_images.sort_order,product_images.rights_status,product_images.rights_attribution_text,product_images.rights_attribution_url,product_images.rights_license_name,product_images.rights_license_url,dia.provider AS provider,dia.provider_asset_id AS provider_asset_id,dia.creator AS creator,COALESCE(dia.attribution_text,product_images.rights_attribution_text) AS attribution_text,COALESCE(dia.source_url,product_images.rights_attribution_url) AS source_url,CASE WHEN dia.license='by' THEN 'CC BY '||dia.license_version WHEN dia.license='by-sa' THEN 'CC BY-SA '||dia.license_version WHEN dia.license='cc0' THEN 'CC0 '||dia.license_version WHEN dia.license='pdm' THEN 'Public Domain Mark '||dia.license_version ELSE product_images.rights_license_name END AS license_name,COALESCE(dia.license_url,product_images.rights_license_url) AS license_url,CASE WHEN dia.id IS NOT NULL THEN 1 ELSE 0 END AS demo_attribution_verified,CASE WHEN product_images.id=? THEN 1 ELSE 0 END AS is_primary FROM product_images LEFT JOIN demo_image_attributions dia ON dia.product_image_id=product_images.id AND dia.product_id=product_images.product_id WHERE product_images.product_id=? AND ${publicProductImagePredicate("product_images")} AND (product_images.id=? OR NOT EXISTS (SELECT 1 FROM image_rights_events e WHERE e.product_image_id=product_images.id AND COALESCE(json_extract(e.after_json,'$.superseded'),0)=1)) ORDER BY product_images.sort_order,product_images.id`,[row.primary_image_id,id,row.primary_image_id]) : [];
const providerImages = row.primary_external_image_id ? await all(db,"SELECT id,'provider' AS source_type,image_url,provider,provider_asset_id,source_url,creator,attribution_text,attribution_url,license_name,license_url,sort_order,CASE WHEN id=? THEN 1 ELSE 0 END AS is_primary FROM provider_images WHERE product_id=? ORDER BY sort_order,id",[row.primary_external_image_id,id]) : [];
return res.json({product:{...makePublicProduct(row),category_attribute_schema:await effectiveAttributeSchema(db,row.category_id),images:[...uploads,...providerImages].sort((a,b)=>a.sort_order-b.sort_order||a.id-b.id)}});}catch{return res.status(500).json({error:"Unable to load product"});}});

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
    const parsed=parseMineListingQuery(req.query);
    if(parsed.error)return res.status(400).json({error:parsed.error});
    const {q,categoryId,status,availability,limit,offset}=parsed;
    const where=["p.owner_user_id=?","p.archived_at IS NULL"],params=[req.user.id];
    if(q){where.push("(instr(COALESCE(p.normalized_name,''),?)>0 OR instr(lower(COALESCE(p.description,'')),?)>0)");params.push(q,q);}
    if(categoryId!==null){where.push(`p.category_id IN (
      WITH RECURSIVE mine_descendants(id) AS (
        SELECT id FROM product_categories WHERE id=? AND active=TRUE
          UNION SELECT child.id FROM product_categories child JOIN mine_descendants d ON child.parent_id=d.id WHERE child.active=TRUE
      ) SELECT id FROM mine_descendants
    )`);params.push(categoryId);}
    if(status){where.push("p.approval_status=?");params.push(status);}
    if(availability==="available")where.push("p.available=TRUE");
    else if(availability==="unavailable")where.push("p.available=FALSE");
    const whereSql=where.join(" AND ");
    try { const total=(await get(db,`SELECT COUNT(*) AS total FROM products p WHERE ${whereSql}`,params)).total;const rows=await all(db,`SELECT p.*,c.name AS category_name,im.storage_key AS primary_storage_key,im.source_type AS primary_image_source_type,im.rights_status AS primary_image_rights_status,im.rights_attribution_text AS primary_image_attribution_text,im.rights_attribution_url AS primary_image_attribution_url,im.rights_license_name AS primary_image_license_name,im.rights_license_url AS primary_image_license_url,pi.image_url AS primary_external_image_url,pi.provider AS primary_external_provider,pi.source_url AS primary_external_source_url,pi.creator AS primary_external_creator,pi.attribution_text AS primary_external_attribution_text,pi.attribution_url AS primary_external_attribution_url,pi.license_name AS primary_external_license_name,pi.license_url AS primary_external_license_url,COALESCE(NULLIF(a.farm_name,''),u.name) AS farmer_name FROM products p LEFT JOIN product_categories c ON c.id=p.category_id LEFT JOIN product_images im ON im.id=p.primary_image_id AND im.product_id=p.id AND im.rights_status<>'rejected' LEFT JOIN provider_images pi ON pi.id=p.primary_external_image_id AND pi.product_id=p.id LEFT JOIN users u ON u.id=p.owner_user_id LEFT JOIN farmer_applications a ON a.user_id=u.id WHERE ${whereSql} ORDER BY p.updated_at DESC,p.id DESC LIMIT ? OFFSET ?`,[...params,limit,offset]);const summary=await get(db,`SELECT COUNT(*) AS total,SUM(CASE WHEN approval_status='approved' THEN 1 ELSE 0 END) AS approved,SUM(CASE WHEN approval_status='pending' THEN 1 ELSE 0 END) AS pending,SUM(CASE WHEN approval_status='rejected' THEN 1 ELSE 0 END) AS rejected,SUM(CASE WHEN available=FALSE THEN 1 ELSE 0 END) AS unavailable FROM products WHERE owner_user_id=? AND archived_at IS NULL`,[req.user.id]);const products=rows.map(row=>({...makeProduct(row),approval_status:row.approval_status,moderation_reason:row.moderation_reason,harvest_date:row.harvest_date,updated_at:row.updated_at}));return res.json({...listingEnvelope({products,total,limit,offset,filters:{...(q?{q}:{}),...(categoryId!==null?{category:categoryId}:{}),...(status?{status}:{}),...(availability?{availability}:{})}}),summary:Object.fromEntries(Object.entries(summary).map(([key,value])=>[key,Number(value||0)]))}); }
    catch { return res.status(500).json({error:"Unable to load your products"}); }
  });
  router.post("/farmer", productWriteLimit, async (req,res) => {
    const parsed=parseProduct(req.body); if(parsed.error) return res.status(400).json({error:parsed.error}); const p=parsed.value;
    try {
      const attributes=await validateCategoryAttributes(db,p.category_id,p.attributes||{});if(attributes.error)return res.status(400).json({error:attributes.error});
      const link=await resolveCatalogueProductForWrite(db,{
        catalogueProductId:Object.hasOwn(req.body||{},"catalogue_product_id")?p.catalogue_product_id:undefined,
        name:p.name,unit:p.unit,categoryId:p.category_id
      });
      if(link.error)return res.status(400).json({error:link.error});
      if(link.value!==null){
        const conflict=await catalogueLinkConflict(db,req.user.id,link.value);
        if(conflict)return res.status(409).json({error:`You already have a product linked to this catalogue product: ${conflict.name}`});
      }
      const inserted=await run(db,"INSERT INTO products(owner_user_id,name,normalized_name,description,price,price_minor,location,category_id,attributes_json,unit,normalized_unit,quantity,harvest_date,available,approval_status,updated_at,catalogue_product_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,'pending',CURRENT_TIMESTAMP,?)",[req.user.id,p.name,normalizeProductSearchText(p.name),p.description,p.price,p.price_minor,p.location,p.category_id,JSON.stringify(attributes.value),p.unit,normalizeProductSearchText(p.unit||"kg"),p.quantity,p.harvest_date||null,p.available,link.value]);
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
  router.get("/mine/:id", async (req,res) => { const id=Number(req.params.id); if(!Number.isSafeInteger(id)||id<1)return res.status(400).json({error:"Invalid product ID"}); try { const row=await get(db,"SELECT * FROM products WHERE id=? AND owner_user_id=? AND archived_at IS NULL",[id,req.user.id]); if(!row)return res.status(404).json({error:"Product not found"}); const hydrated=await productRow(db,id); const uploads=await all(db,"SELECT id,'upload' AS source_type,storage_key,mime_type,file_size,sort_order,rights_status,rights_attribution_text,rights_attribution_url,rights_license_name,rights_license_url,CASE WHEN id=? THEN 1 ELSE 0 END AS is_primary FROM product_images WHERE product_id=? ORDER BY sort_order,id",[row.primary_image_id,id]);const providerImages=await all(db,"SELECT id,'provider' AS source_type,image_url,provider,provider_asset_id,source_url,creator,attribution_text,attribution_url,license_name,license_url,sort_order,CASE WHEN id=? THEN 1 ELSE 0 END AS is_primary FROM provider_images WHERE product_id=? ORDER BY sort_order,id",[row.primary_external_image_id,id]);const product={...makeProduct(hydrated),primary_image_id:row.primary_image_id,primary_external_image_id:row.primary_external_image_id,approval_status:row.approval_status,moderation_reason:row.moderation_reason,harvest_date:row.harvest_date,category_attribute_schema:await effectiveAttributeSchema(db,row.category_id),images:[...uploads,...providerImages].sort((a,b)=>a.sort_order-b.sort_order||a.id-b.id)}; return res.json({product}); } catch{return res.status(500).json({error:"Unable to load product"});} });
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
        const existing = await get(db, "SELECT id,name,unit,approval_status,quantity,reserved_quantity,available,auto_sold_out,category_id,attributes_json,catalogue_product_id,updated_at FROM products WHERE id=? AND owner_user_id=? AND archived_at IS NULL", [id, req.user.id]);
        if (!existing) return { status: 404, error: "Product not found" };
        // The farmer supplies physical/on-hand stock. Available stock is what
        // remains after the units already committed to live unpaid reservations
        // are deducted. An edit that would erase reserved stock is rejected
        // rather than producing negative availability or over-restoring later.
        const hasQuantity = Object.hasOwn(p, "quantity");
        const availabilityExplicit = Object.hasOwn(req.body || {}, "available");
        const requestedOnHand = hasQuantity ? Number(p.quantity) : null;
        const alreadyReserved = Number(existing.reserved_quantity) || 0;
        let availableQuantity = Number(existing.quantity) || 0;
        let autoSoldOut;
        if (hasQuantity) {
          if (requestedOnHand < alreadyReserved) return { status: 400, error: "Quantity cannot be less than the stock already reserved by unpaid orders" };
          availableQuantity = requestedOnHand - alreadyReserved;
          p.quantity = availableQuantity;
          if (requestedOnHand === 0 && !availabilityExplicit) {
            // A farmer explicitly declaring zero physical stock is an
            // intentional unavailability, not an automatic sold-out state.
            p.available = 0;
            autoSoldOut = 0;
          } else if (availableQuantity > 0 && Number(existing.auto_sold_out) === 1 && Number(existing.available) === 0 && !availabilityExplicit) {
            // Restocking a listing that checkout had automatically sold out may
            // safely clear the automatic marker. A manually disabled listing is
            // left disabled (its auto marker is already 0).
            p.available = 1;
            autoSoldOut = 0;
          } else if (availableQuantity > 0 && Number(existing.auto_sold_out) === 1) {
            autoSoldOut = 0;
          }
        }
        if (availabilityExplicit) autoSoldOut = 0;
        if (availabilityExplicit && p.available === 1 && availableQuantity <= 0) return { status: 400, error: "Set a positive quantity before marking the product available" };
        const categoryId = Object.hasOwn(p, "category_id") ? p.category_id : existing.category_id;
        const attributeValues = Object.hasOwn(p, "attributes") ? p.attributes : parseJson(existing.attributes_json || "{}", {});
        const attributes = await validateCategoryAttributes(db, categoryId, attributeValues, {
          requireActive: Object.hasOwn(p, "category_id") && p.category_id !== existing.category_id
        });
        if (attributes.error) return { status: 400, error: attributes.error };
        const mappingChanged = ["name", "unit", "category_id"].some((key) => Object.hasOwn(p, key));
        let link;
        if (Object.hasOwn(p, "catalogue_product_id")) {
          link = await resolveCatalogueProductForWrite(db, { catalogueProductId: p.catalogue_product_id });
        } else if (mappingChanged) {
          link = await resolveCatalogueProductForWrite(db, {
            name: Object.hasOwn(p, "name") ? p.name : existing.name,
            unit: Object.hasOwn(p, "unit") ? p.unit : existing.unit,
            categoryId: Object.hasOwn(p, "category_id") ? p.category_id : existing.category_id,
          });
        }
        if (link?.error) return { status: 400, error: link.error };
        if (link) {
          if (link.value !== null && Number(link.value) !== Number(existing.catalogue_product_id)) {
            const conflict = await catalogueLinkConflict(db, req.user.id, link.value, id);
            if (conflict) return { status: 409, error: `You already have a product linked to this catalogue product: ${conflict.name}` };
          }
          p.catalogue_product_id = link.value;
        }
        const keys = Object.keys(p).filter((key) => key !== "attributes");
        const assigns = keys.map((key) => `${key}=?`);
        const params = keys.map((key) => p[key]);
        if (Object.hasOwn(p, "attributes") || (Object.hasOwn(p, "category_id") && p.category_id !== existing.category_id)) {
          assigns.push("attributes_json=?");
          params.push(JSON.stringify(attributes.value));
        }
        if (Object.hasOwn(p, "name")) {
          assigns.push("normalized_name=?");
          params.push(normalizeProductSearchText(p.name));
        }
        if (Object.hasOwn(p, "unit")) {
          assigns.push("normalized_unit=?");
          params.push(normalizeProductSearchText(p.unit || "kg"));
        }
        const currentCatalogueId = existing.catalogue_product_id === null || existing.catalogue_product_id === undefined ? null : Number(existing.catalogue_product_id);
        const catalogueLinkChanged = Object.hasOwn(p, "catalogue_product_id")
          && (p.catalogue_product_id === null ? null : Number(p.catalogue_product_id)) !== currentCatalogueId;
        const important = ["name", "description", "category_id", "attributes", "price_minor", "unit", "harvest_date", "location"].some((key) => Object.hasOwn(p, key)) || catalogueLinkChanged;
        // Approved listings keep returning to review on content edits; rejected and pending
        // listings keep their current status and reason until an explicit resubmission.
        if (important && existing.approval_status === "approved") {
          assigns.push("approval_status='pending'", "moderation_reason=NULL", "reviewed_by=NULL", "reviewed_at=NULL");
        }
        if (autoSoldOut !== undefined) {
          assigns.push("auto_sold_out=?");
          params.push(autoSoldOut);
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
          const archived = await run(db, "UPDATE products SET archived_at=CURRENT_TIMESTAMP,available=FALSE,updated_at=CURRENT_TIMESTAMP WHERE id=? AND owner_user_id=? AND archived_at IS NULL", [id, req.user.id]);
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
          await images.removeImageIfUnreferenced(db, file.storage_key);
        } catch (error) {
          await images.recordStorageCleanupFailure(file.storage_key, error?.code || "cleanup_failed", "product_image_cleanup").catch(() => {});
          console.error(JSON.stringify({
            level: "error",
            message: "Product image cleanup failed after database commit; reconciliation required",
            storageKey: file.storage_key,
            code: error?.code || "STORAGE_CLEANUP_FAILED",
          }));
        }
      }
      if (outcome.archived) return res.json({ archived: true, message: "Product archived. Its moderation history and audit trail are preserved." });
      return res.status(204).end();
    } catch (error) {
      const message = String(error?.message || "");
      const code = String(error?.code || "");
      // Known product-deletion trigger conflicts raised by SQLite. Classify only
      // these specific, intentional conflicts as HTTP 409; all other database
      // errors (FK violations, unexpected failures, programming errors) keep
      // their normal server-error handling instead of being misclassified.
      const isKnownDeletionConflict =
        (code === "SQLITE_CONSTRAINT" || code === "SQLITE_CONSTRAINT_TRIGGER" || code === "SQLITE_ERROR")
        && (message === "product has an active reservation and cannot be deleted"
            || message === "product is referenced by order history and cannot be deleted"
            || message.includes("product has an active reservation and cannot be deleted")
            || message.includes("product is referenced by order history and cannot be deleted"));
      if (isKnownDeletionConflict) {
        return res.status(409).json({ error: "Product cannot be permanently deleted because it is associated with an active reservation or historical order." });
      }
      return res.status(500).json({ error: "Unable to delete product" });
    }
  });
  router.post("/mine/:id/images", async (req,res) => {
    const id=Number(req.params.id); if(!Number.isSafeInteger(id)||id<1)return res.status(400).json({error:"Invalid product ID"});
    let file;
    try {
      if(!await get(db,"SELECT id FROM products WHERE id=? AND owner_user_id=? AND archived_at IS NULL",[id,req.user.id]))return res.status(404).json({error:"Product not found"});
      if((await get(db,"SELECT (SELECT COUNT(*) FROM product_images WHERE product_id=?)+(SELECT COUNT(*) FROM provider_images WHERE product_id=?) AS n",[id,id])).n>=8)return res.status(409).json({error:"A product can have at most 8 images"});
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
        const product=await get(db,"SELECT id,primary_image_id,primary_external_image_id,approval_status FROM products WHERE id=? AND owner_user_id=? AND archived_at IS NULL",[id,req.user.id]);
        if(!product)throw Object.assign(new Error("product_unavailable"),{code:"PRODUCT_UNAVAILABLE"});
        const count=await get(db,"SELECT (SELECT COUNT(*) FROM product_images WHERE product_id=?)+(SELECT COUNT(*) FROM provider_images WHERE product_id=?) AS n",[id,id]);
        if(count.n>=8)throw Object.assign(new Error("image_limit"),{code:"IMAGE_LIMIT"});
        const used=await images.aggregateBytes(db,req.user.id);
        if(used+file.size>uploadQuotaBytes)throw Object.assign(new Error("quota"),{code:"QUOTA"});
        const assertedAt=new Date().toISOString();
        const inserted=await run(db,"INSERT INTO product_images(product_id,storage_key,original_name,mime_type,file_size,sort_order,source_type,rights_status,rights_asserted_by,rights_asserted_at) VALUES(?,?,?,?,?,?,'farmer_upload','farmer_attested',?,?)",[id,file.key,parsed.file.originalName,file.mimeType,file.size,count.n,req.user.id,assertedAt]);
        if(!product.primary_image_id&&!product.primary_external_image_id)await run(db,"UPDATE products SET primary_image_id=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND owner_user_id=? AND archived_at IS NULL",[inserted.lastID,id,req.user.id]);
        await run(db,"INSERT INTO image_rights_events(product_image_id,actor_user_id,action,after_json) VALUES(?,?,'farmer_attested',?)",[inserted.lastID,req.user.id,JSON.stringify({rights_status:"farmer_attested",rights_asserted_by:req.user.id,rights_asserted_at:assertedAt})]);
        if(product.approval_status==="approved")await run(db,"UPDATE products SET approval_status='pending',moderation_reason=NULL,reviewed_by=NULL,reviewed_at=NULL,updated_at=CURRENT_TIMESTAMP WHERE id=? AND owner_user_id=? AND archived_at IS NULL AND approval_status='approved'",[id,req.user.id]);
        await recordProductContentSubmission(db,id,req.user.id,"image_added",product.approval_status);
        return {id:inserted.lastID};
      });
      return res.status(201).json({image:{id:result.id,url:`/api/product-images/${file.key}`,mime_type:file.mimeType,file_size:file.size}});
    } catch(e) {
      if(file){
        try { await images.removeImage(file.key); }
        catch(error){
          await images.recordStorageCleanupFailure(file.key, error?.code || "cleanup_failed", "rejected_upload_cleanup").catch(() => {});
          console.error(JSON.stringify({
            level: "error",
            message: "Rejected image upload cleanup failed; reconciliation required",
            storageKey: file.key,
            code: error?.code || "STORAGE_CLEANUP_FAILED",
          }));
        }
      }
      if(e.code==="TOO_LARGE")return res.status(413).json({error:"Image must be 5 MB or smaller"});
      if(e.code==="INVALID_IMAGE")return res.status(400).json({error:"Image could not be processed"});
      if(e.code==="PRODUCT_UNAVAILABLE")return res.status(404).json({error:"Product not found"});
      if(e.code==="IMAGE_LIMIT")return res.status(409).json({error:"A product can have at most 8 images"});
      if(e.code==="QUOTA")return res.status(409).json({error:"Storage quota exceeded. Remove unused images before uploading more."});
      if(e.code==="DISK_FULL")return res.status(507).json({error:"Image storage is temporarily unavailable"});
      return res.status(500).json({error:"Unable to save image"});
    }
  });
  router.delete("/mine/:id/images/:imageId",productWriteLimit,async(req,res)=>{
    const id=Number(req.params.id),imageId=Number(req.params.imageId);
    if(!Number.isSafeInteger(id)||id<1||!Number.isSafeInteger(imageId)||imageId<1)return res.status(400).json({error:"Invalid image"});
    try {
      const result=await transaction(db,async()=>{
        const product=await get(db,"SELECT id,approval_status,primary_image_id FROM products WHERE id=? AND owner_user_id=? AND archived_at IS NULL",[id,req.user.id]);
        if(!product)return null;
        const image=await get(db,"SELECT id,storage_key FROM product_images WHERE id=? AND product_id=?",[imageId,id]);
        if(!image)return false;
        if(Number(product.primary_image_id)===imageId){
          const nextUpload=await get(db,"SELECT id FROM product_images WHERE product_id=? AND id<>? AND rights_status<>'rejected' ORDER BY sort_order,id LIMIT 1",[id,imageId]);
          const nextProvider=nextUpload?null:await get(db,"SELECT id FROM provider_images WHERE product_id=? ORDER BY sort_order,id LIMIT 1",[id]);
          await run(db,"UPDATE products SET primary_image_id=?,primary_external_image_id=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND owner_user_id=?",
            [nextUpload?.id||null,nextProvider?.id||null,id,req.user.id]);
        }
        await run(db,"DELETE FROM product_images WHERE id=? AND product_id=?",[imageId,id]);
        if(product.approval_status==="approved")await run(db,"UPDATE products SET approval_status='pending',moderation_reason=NULL,reviewed_by=NULL,reviewed_at=NULL,updated_at=CURRENT_TIMESTAMP WHERE id=? AND owner_user_id=? AND archived_at IS NULL AND approval_status='approved'",[id,req.user.id]);
        else await run(db,"UPDATE products SET updated_at=CURRENT_TIMESTAMP WHERE id=? AND owner_user_id=? AND archived_at IS NULL",[id,req.user.id]);
        await recordProductContentSubmission(db,id,req.user.id,"image_removed",product.approval_status);
        return image;
      });
      if(result===null)return res.status(404).json({error:"Product not found"});
      if(result===false)return res.status(404).json({error:"Image not found"});
      try {
        await images.removeImageIfUnreferenced(db, result.storage_key);
      } catch (error) {
        await images.recordStorageCleanupFailure(result.storage_key, error?.code || "cleanup_failed", "image_delete_cleanup").catch(() => {});
        console.error(JSON.stringify({
          level: "error",
          message: "Image cleanup failed after database commit; reconciliation required",
          storageKey: result.storage_key,
          code: error?.code || "STORAGE_CLEANUP_FAILED",
        }));
      }
      return res.status(204).end();
    }catch{return res.status(500).json({error:"Unable to remove image"});}
  });
  router.delete("/mine/:id/external-images/:imageId",productWriteLimit,async(req,res)=>{
    const id=Number(req.params.id),imageId=Number(req.params.imageId);
    if(!Number.isSafeInteger(id)||id<1||!Number.isSafeInteger(imageId)||imageId<1)return res.status(400).json({error:"Invalid image"});
    try{
      const result=await transaction(db,async()=>{
        const product=await get(db,"SELECT id,approval_status,primary_external_image_id FROM products WHERE id=? AND owner_user_id=? AND archived_at IS NULL",[id,req.user.id]);
        if(!product)return null;
        const image=await get(db,"SELECT id FROM provider_images WHERE id=? AND product_id=?",[imageId,id]);
        if(!image)return false;
        if(Number(product.primary_external_image_id)===imageId){
          const nextProvider=await get(db,"SELECT id FROM provider_images WHERE product_id=? AND id<>? ORDER BY sort_order,id LIMIT 1",[id,imageId]);
          const nextUpload=nextProvider?null:await get(db,"SELECT id FROM product_images WHERE product_id=? AND rights_status<>'rejected' ORDER BY sort_order,id LIMIT 1",[id]);
          await run(db,"UPDATE products SET primary_external_image_id=?,primary_image_id=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND owner_user_id=?",
            [nextProvider?.id||null,nextUpload?.id||null,id,req.user.id]);
        }
        await run(db,"DELETE FROM provider_images WHERE id=? AND product_id=?",[imageId,id]);
        if(product.approval_status==="approved")await run(db,"UPDATE products SET approval_status='pending',moderation_reason=NULL,reviewed_by=NULL,reviewed_at=NULL,updated_at=CURRENT_TIMESTAMP WHERE id=? AND owner_user_id=? AND archived_at IS NULL AND approval_status='approved'",[id,req.user.id]);
        else await run(db,"UPDATE products SET updated_at=CURRENT_TIMESTAMP WHERE id=? AND owner_user_id=? AND archived_at IS NULL",[id,req.user.id]);
        await recordProductContentSubmission(db,id,req.user.id,"image_removed",product.approval_status);
        return true;
      });
      if(result===null)return res.status(404).json({error:"Product not found"});
      if(result===false)return res.status(404).json({error:"Image not found"});
      return res.status(204).end();
    }catch{return res.status(500).json({error:"Unable to remove provider image"});}
  });
  router.patch("/mine/:id/images/order",productWriteLimit,async(req,res)=>{
    const id=Number(req.params.id),order=req.body?.images;
    if(!Number.isSafeInteger(id)||id<1||!Array.isArray(order)||order.length>16||Object.keys(req.body||{}).some(key=>key!=="images"))return res.status(400).json({error:"Provide the complete ordered image list"});
    const normalized=[];
    for(const entry of order){
      if(!entry||typeof entry!=="object"||!["upload","provider"].includes(entry.source_type)||!Number.isSafeInteger(entry.id)||entry.id<1)return res.status(400).json({error:"Invalid image ordering"});
      normalized.push({source_type:entry.source_type,id:entry.id});
    }
    if(new Set(normalized.map(entry=>`${entry.source_type}:${entry.id}`)).size!==normalized.length)return res.status(400).json({error:"Image order contains duplicates"});
    try{
      const result=await transaction(db,async()=>{
        const product=await get(db,"SELECT id,approval_status FROM products WHERE id=? AND owner_user_id=? AND archived_at IS NULL",[id,req.user.id]);
        if(!product)return null;
        const uploads=await all(db,"SELECT id FROM product_images WHERE product_id=?",[id]);
        const providers=await all(db,"SELECT id FROM provider_images WHERE product_id=?",[id]);
        const expected=[...uploads.map(row=>`upload:${row.id}`),...providers.map(row=>`provider:${row.id}`)].sort();
        const actual=normalized.map(entry=>`${entry.source_type}:${entry.id}`).sort();
        if(expected.length!==actual.length||expected.some((value,index)=>value!==actual[index]))return false;
        const previous=[];
        for(let index=0;index<normalized.length;index++){
          const entry=normalized[index];
          const table=entry.source_type==="upload"?"product_images":"provider_images";
          const image=await get(db,`SELECT id,sort_order FROM ${table} WHERE id=? AND product_id=?`,[entry.id,id]);
          previous.push({source_type:entry.source_type,id:entry.id,sort_order:image.sort_order});
          await run(db,`UPDATE ${table} SET sort_order=? WHERE id=? AND product_id=?`,[index,entry.id,id]);
        }
        await run(db,"INSERT INTO product_image_order_events(product_id,actor_user_id,before_json,after_json) VALUES(?,?,?,?)",[id,req.user.id,JSON.stringify(previous),JSON.stringify(normalized)]);
        if(product.approval_status==="approved")await run(db,"UPDATE products SET approval_status='pending',moderation_reason=NULL,reviewed_by=NULL,reviewed_at=NULL,updated_at=CURRENT_TIMESTAMP WHERE id=? AND owner_user_id=? AND archived_at IS NULL AND approval_status='approved'",[id,req.user.id]);
        else await run(db,"UPDATE products SET updated_at=CURRENT_TIMESTAMP WHERE id=? AND owner_user_id=? AND archived_at IS NULL",[id,req.user.id]);
        await recordProductContentSubmission(db,id,req.user.id,"content_edit",product.approval_status);
        return true;
      });
      if(result===null)return res.status(404).json({error:"Product not found"});
      if(result===false)return res.status(409).json({error:"Image list changed. Reload before reordering."});
      return res.json({ok:true});
    }catch{return res.status(500).json({error:"Unable to reorder images"});}
  });
  router.patch("/mine/:id/images/:imageId/primary",productWriteLimit,async(req,res)=>{
    const id=Number(req.params.id),imageId=Number(req.params.imageId);
    if(!Number.isSafeInteger(id)||id<1||!Number.isSafeInteger(imageId)||imageId<1)return res.status(400).json({error:"Invalid image"});
    try{
      const result=await transaction(db,async()=>{
        const product=await get(db,"SELECT id,approval_status,primary_image_id FROM products WHERE id=? AND owner_user_id=? AND archived_at IS NULL",[id,req.user.id]);
        if(!product)return null;
        if(!await get(db,"SELECT id FROM product_images WHERE id=? AND product_id=? AND rights_status<>'rejected'",[imageId,id]))return false;
        if(Number(product.primary_image_id)===imageId)return {unchanged:true};
        await run(db,"UPDATE products SET primary_image_id=?,primary_external_image_id=NULL,approval_status=CASE WHEN approval_status='approved' THEN 'pending' ELSE approval_status END,moderation_reason=CASE WHEN approval_status='approved' THEN NULL ELSE moderation_reason END,reviewed_by=CASE WHEN approval_status='approved' THEN NULL ELSE reviewed_by END,reviewed_at=CASE WHEN approval_status='approved' THEN NULL ELSE reviewed_at END,updated_at=CURRENT_TIMESTAMP WHERE id=? AND owner_user_id=? AND archived_at IS NULL",[imageId,id,req.user.id]);
        await recordProductContentSubmission(db,id,req.user.id,"primary_image_changed",product.approval_status);
        return {ok:true};
      });
      if(!result)return res.status(404).json({error:"Product not found"});
      if(result===false)return res.status(404).json({error:"Product or image not found"});
      return res.json({ok:true});
    }catch{return res.status(500).json({error:"Unable to select primary image"});}
  });
  router.patch("/mine/:id/external-images/:imageId/primary",productWriteLimit,async(req,res)=>{
    const id=Number(req.params.id),imageId=Number(req.params.imageId);
    if(!Number.isSafeInteger(id)||id<1||!Number.isSafeInteger(imageId)||imageId<1)return res.status(400).json({error:"Invalid image"});
    try{
      const result=await transaction(db,async()=>{
        const product=await get(db,"SELECT id,approval_status,primary_external_image_id FROM products WHERE id=? AND owner_user_id=? AND archived_at IS NULL",[id,req.user.id]);
        if(!product)return null;
        if(!await get(db,"SELECT id FROM provider_images WHERE id=? AND product_id=?",[imageId,id]))return false;
        if(Number(product.primary_external_image_id)===imageId)return {unchanged:true};
        await run(db,"UPDATE products SET primary_external_image_id=?,primary_image_id=NULL,approval_status=CASE WHEN approval_status='approved' THEN 'pending' ELSE approval_status END,moderation_reason=CASE WHEN approval_status='approved' THEN NULL ELSE moderation_reason END,reviewed_by=CASE WHEN approval_status='approved' THEN NULL ELSE reviewed_by END,reviewed_at=CASE WHEN approval_status='approved' THEN NULL ELSE reviewed_at END,updated_at=CURRENT_TIMESTAMP WHERE id=? AND owner_user_id=? AND archived_at IS NULL",[imageId,id,req.user.id]);
        await recordProductContentSubmission(db,id,req.user.id,"primary_image_changed",product.approval_status);
        return {ok:true};
      });
      if(!result)return res.status(404).json({error:"Product not found"});
      if(result===false)return res.status(404).json({error:"Product or image not found"});
      return res.json({ok:true});
    }catch{return res.status(500).json({error:"Unable to select primary image"});}
  });
  return router;
}
module.exports={createProductRouter,makeProduct,parseProduct,farmerEligible,productRow,productContentVersion,legacyProductContentVersion,canonicalJson,canonicalizeStoredJson,contentVersionMatches,recordProductContentSubmission,validateCategoryAttributes};
