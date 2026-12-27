"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const { slugifyCategory } = require("./catalogueSchema");

const DEFAULT_PRODUCTS_PATH = path.join(__dirname, "catalogue", "m14-products.json");
const DEFAULT_MANIFEST_PATH = path.join(__dirname, "catalogue", "m14-image-manifest.json");
const DEFAULT_IMAGES_DIR = path.join(__dirname, "catalogue", "m14", "images");
const REQUIRED_COUNT = 120;
const ALLOWED_LICENSES = new Set(["by", "by-sa", "cc0", "pdm"]);
const ALLOWED_UNITS = new Set(["kg", "piece", "dozen", "bunch", "gram"]);

const M13_CATEGORY_SLUGS = {
  "Tropical Fruits": "tropical-fruits",
  "Seasonal Fruits": "seasonal-fruits",
  "Citrus Fruits": "citrus-fruits",
  "Root Vegetables": "root-vegetables",
  "Leafy Vegetables": "leafy-vegetables",
  "Gourds": "gourds",
  "Rice": "rice",
  "Millets": "millets",
  "Wheat": "wheat",
  "Dairy Products": "dairy-products",
  "Eggs & Poultry": "eggs-poultry",
  "Nuts & Dry Fruits": "nuts-dry-fruits",
  "Honey & Natural Products": "honey-natural-products",
  "Seeds & Seedlings": "seeds-seedlings",
};
const CATEGORY_SLUGS = Object.freeze({
  ...M13_CATEGORY_SLUGS,
  "Fruits": "fruits",
  "Vegetables": "vegetables",
  "Grains & Cereals": "grains-cereals",
  "Pulses & Legumes": "pulses-legumes",
  "Spices & Herbs": "spices-herbs",
  "Oilseeds": "oilseeds",
  "Plantation & Commercial Crops": "plantation-commercial-crops",
  "Other Farm Products": "other-farm-products",
});
const CATEGORY_ORDER = Object.freeze(Object.keys(CATEGORY_SLUGS));

const REQUIRED_PRODUCT_KEYS = Object.freeze([
  "slug", "catalogue_id", "name", "category", "subcategory", "description",
  "varieties", "quality_grading", "storage_handling", "uses", "keywords",
  "unit", "attributes", "image_search_terms", "preferred_visual_description",
]);
const ALLOWED_PRODUCT_KEYS = new Set(REQUIRED_PRODUCT_KEYS);
const FORBIDDEN_PRODUCT_KEYS = new Set([
  "price", "price_minor", "quantity", "stock", "seller", "farmer", "farmer_name",
  "farmer_id", "owner_user_id", "rating", "ratings", "reviews", "review_count",
  "is_demo", "demo", "available", "offer", "offers", "delivery",
]);

function normalizeText(value) {
  return String(value ?? "").normalize("NFKC").trim().replace(/\s+/g, " ").toLocaleLowerCase("en");
}

function categorySlug(name) {
  return CATEGORY_SLUGS[name] || slugifyCategory(name);
}

function normalizeSearch(value) {
  return normalizeText(value);
}

function searchableText(product) {
  return normalizeText([
    product.name,
    product.slug,
    product.category,
    product.subcategory,
    product.description,
    product.unit,
    ...(product.varieties || []),
    ...(product.keywords || []),
    ...Object.values(product.attributes || {}),
  ].join(" "));
}

function licenseLabel(license, version) {
  if (license === "by") return `CC BY ${version}`;
  if (license === "by-sa") return `CC BY-SA ${version}`;
  if (license === "cc0") return `CC0 ${version}`;
  if (license === "pdm") return `Public Domain Mark ${version}`;
  return String(license || "");
}

function makeImage(item) {
  if (!item || item.downloadStatus !== "downloaded-and-verified") return null;
  const fileName = String(item.localFileName || "");
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*\.webp$/.test(fileName)) return null;
  return {
    key: fileName,
    url: `/api/catalogue-images/${encodeURIComponent(fileName)}`,
    source_type: "catalogue_licensed",
    provider: item.provider,
    creator: item.creator,
    creator_url: item.creatorUrl || null,
    source_url: item.sourceUrl,
    license_name: licenseLabel(item.license, item.licenseVersion),
    license_url: item.licenseUrl,
    attribution_text: item.attributionText,
    attribution_url: item.sourceUrl,
    width: item.width,
    height: item.height,
  };
}

function publicProduct(product, imageByKey) {
  const item = imageByKey.get(product.slug);
  const image = makeImage(item);
  return {
    catalogue_id: product.catalogue_id,
    slug: product.slug,
    name: product.name,
    category: product.category,
    category_slug: categorySlug(product.category),
    subcategory: product.subcategory,
    subcategory_slug: slugifyCategory(product.subcategory),
    description: product.description,
    varieties: [...product.varieties],
    quality_grading: product.quality_grading,
    storage_handling: product.storage_handling,
    uses: product.uses,
    keywords: [...product.keywords],
    unit: product.unit,
    attributes: { ...product.attributes },
    image,
  };
}

function readJsonFile(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (error) {
    if (fallback !== undefined && error.code === "ENOENT") return fallback;
    throw error;
  }
}

function createCatalogueRepository(options = {}) {
  const productsPath = options.productsPath || DEFAULT_PRODUCTS_PATH;
  const manifestPath = options.manifestPath || DEFAULT_MANIFEST_PATH;
  const imagesDir = path.resolve(options.imagesDir || DEFAULT_IMAGES_DIR);
  const products = Array.isArray(options.products) ? options.products : readJsonFile(productsPath);
  const manifest = Array.isArray(options.items) ? { items: options.items } : readJsonFile(manifestPath, { items: [] });
  if (!Array.isArray(products)) throw new Error("Catalogue master must be a JSON array");
  const items = Array.isArray(manifest.items) ? manifest.items : [];
  const imageByKey = new Map(items.map((item) => [item.productKey, item]));
  const productBySlug = new Map(products.map((product) => [product.slug, product]));
  const fileNameToItem = new Map(items.map((item) => [item.localFileName, item]));
  const categoryBySlug = new Map(CATEGORY_ORDER.map((name) => [categorySlug(name), name]));

  function list({ q = "", category = "", limit = 24, offset = 0 } = {}) {
    const normalizedQuery = normalizeSearch(q);
    const tokens = normalizedQuery.split(" ").filter(Boolean);
    let categoryName = null;
    if (category) {
      categoryName = categoryBySlug.get(String(category)) || null;
      if (!categoryName) return { error: "Unknown catalogue category" };
    }
    const filtered = products.filter((product) => {
      if (categoryName && product.category !== categoryName) return false;
      if (!tokens.length) return true;
      const text = searchableText(product);
      return tokens.every((token) => text.includes(token));
    }).sort((left, right) => left.name.localeCompare(right.name, "en") || left.slug.localeCompare(right.slug, "en"));
    const page = filtered.slice(offset, offset + limit).map((product) => publicProduct(product, imageByKey));
    return {
      products: page,
      total: filtered.length,
      limit,
      offset,
      query: normalizedQuery,
      category: categoryName ? categorySlug(categoryName) : null,
    };
  }

  function categories() {
    const counts = new Map();
    for (const product of products) {
      if (!counts.has(product.category)) counts.set(product.category, new Map());
      const sub = counts.get(product.category);
      sub.set(product.subcategory, (sub.get(product.subcategory) || 0) + 1);
    }
    return {
      total_products: products.length,
      categories: CATEGORY_ORDER.filter((name) => counts.has(name)).map((name) => ({
        name,
        slug: categorySlug(name),
        count: [...counts.get(name).values()].reduce((total, count) => total + count, 0),
        subcategories: [...counts.get(name).entries()]
          .map(([subName, count]) => ({ name: subName, slug: slugifyCategory(subName), count }))
          .sort((left, right) => right.count - left.count || left.name.localeCompare(right.name, "en")),
      })),
    };
  }

  function getProduct(slug) {
    const product = productBySlug.get(String(slug || ""));
    if (!product) return null;
    return publicProduct(product, imageByKey);
  }

  async function getImage(key) {
    const item = fileNameToItem.get(String(key || ""));
    if (!item) return null;
    const resolved = path.resolve(imagesDir, item.localFileName);
    if (path.dirname(resolved) !== imagesDir) return null;
    try {
      const buffer = await fsp.readFile(resolved);
      if (crypto.createHash("sha256").update(buffer).digest("hex") !== item.sha256) return null;
      return { buffer, mimeType: "image/webp", fileName: item.localFileName };
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
  }

  return { list, categories, getProduct, getImage, productsPath, manifestPath, imagesDir };
}

let defaultRepository = null;
function getDefaultCatalogueRepository() {
  if (!defaultRepository) defaultRepository = createCatalogueRepository();
  return defaultRepository;
}

async function validateCatalogueDataset(options = {}) {
  const productsPath = options.productsPath || DEFAULT_PRODUCTS_PATH;
  const manifestPath = options.manifestPath || DEFAULT_MANIFEST_PATH;
  const imagesDir = path.resolve(options.imagesDir || DEFAULT_IMAGES_DIR);
  const products = JSON.parse(await fsp.readFile(productsPath, "utf8"));
  const manifest = JSON.parse(await fsp.readFile(manifestPath, "utf8"));
  const errors = [];
  if (!Array.isArray(products)) errors.push("Catalogue master is not an array");
  if (!Array.isArray(manifest?.items)) errors.push("Image manifest is missing items");
  const productList = Array.isArray(products) ? products : [];
  const items = Array.isArray(manifest?.items) ? manifest.items : [];
  const missingRecords = Array.isArray(manifest?.missingImages) ? manifest.missingImages : [];
  const missingKeys = new Set();
  if (productList.length !== REQUIRED_COUNT) errors.push(`Expected ${REQUIRED_COUNT} catalogue entries, found ${productList.length}`);
  if (manifest?.generator !== "Farmer Store M14 catalogue image acquisition" || manifest?.schemaVersion !== 1) {
    errors.push("Image manifest generator or schema version is not valid for M14");
  }
  for (const record of missingRecords) {
    const key = record?.productKey;
    if (typeof key !== "string" || !key) { errors.push("Missing-image record has no product key"); continue; }
    if (missingKeys.has(key)) errors.push(`${key}: duplicate missing-image record`);
    missingKeys.add(key);
    if (typeof record.reason !== "string" || record.reason.trim().length < 20) errors.push(`${key}: missing-image reason is incomplete`);
  }
  if (items.length + missingKeys.size !== REQUIRED_COUNT) {
    errors.push(`Expected ${REQUIRED_COUNT} catalogue images or documented missing images, found ${items.length} images and ${missingKeys.size} missing records`);
  }
  const seenSlugs = new Set();
  const seenIds = new Set();
  const seenNames = new Set();
  const descriptions = new Set();
  const counts = {};
  for (const product of productList) {
    const label = product?.slug || "unknown";
    if (!product || typeof product !== "object" || Array.isArray(product)) { errors.push("Catalogue entry is not an object"); continue; }
    for (const key of FORBIDDEN_PRODUCT_KEYS) if (Object.hasOwn(product, key)) errors.push(`${label}: forbidden offer field ${key}`);
    for (const key of REQUIRED_PRODUCT_KEYS) if (!Object.hasOwn(product, key)) errors.push(`${label}: missing ${key}`);
    for (const key of Object.keys(product)) if (!ALLOWED_PRODUCT_KEYS.has(key)) errors.push(`${label}: unexpected field ${key}`);
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(product.slug || "")) errors.push(`${label}: invalid slug`);
    if (seenSlugs.has(product.slug)) errors.push(`${label}: duplicate slug`);
    seenSlugs.add(product.slug);
    if (product.catalogue_id !== `m14:${product.slug}`) errors.push(`${label}: invalid catalogue_id`);
    if (seenIds.has(product.catalogue_id)) errors.push(`${label}: duplicate catalogue_id`);
    seenIds.add(product.catalogue_id);
    const nameKey = normalizeText(product.name);
    if (!nameKey) errors.push(`${label}: missing name`);
    if (seenNames.has(nameKey)) errors.push(`${label}: duplicate name`);
    seenNames.add(nameKey);
    if (!CATEGORY_ORDER.includes(product.category)) errors.push(`${label}: unknown category ${product.category}`);
    if (typeof product.subcategory !== "string" || product.subcategory.trim().length < 2) errors.push(`${label}: missing subcategory`);
    if (typeof product.description !== "string" || product.description.trim().length < 100) errors.push(`${label}: description is incomplete`);
    if (descriptions.has(product.description)) errors.push(`${label}: duplicate description`);
    descriptions.add(product.description);
    if (/demo catalogue|placeholder|tbd|lorem ipsum/i.test(product.description)) errors.push(`${label}: description contains placeholder text`);
    for (const [key, minimum] of [["quality_grading", 40], ["storage_handling", 40], ["uses", 40]]) {
      if (typeof product[key] !== "string" || product[key].trim().length < minimum) errors.push(`${label}: ${key} is incomplete`);
    }
    if (!Array.isArray(product.varieties) || product.varieties.length < 2 || product.varieties.some((value) => typeof value !== "string" || value.trim().length < 2)) {
      errors.push(`${label}: varieties are incomplete`);
    }
    if (!Array.isArray(product.keywords) || product.keywords.length < 4 || product.keywords.some((value) => typeof value !== "string" || value.trim().length < 2)) {
      errors.push(`${label}: keywords are incomplete`);
    }
    if (!ALLOWED_UNITS.has(product.unit)) errors.push(`${label}: unsupported unit ${product.unit}`);
    if (!product.attributes || Array.isArray(product.attributes) || typeof product.attributes !== "object") {
      errors.push(`${label}: structured attributes are missing`);
    } else {
      const attributeValues = Object.entries(product.attributes);
      if (attributeValues.length < 3 || attributeValues.some(([key, value]) => !/^[a-z][a-z0-9_]*$/.test(key) || typeof value !== "string" || value.trim().length < 3)) {
        errors.push(`${label}: structured attributes are incomplete`);
      }
    }
    if (typeof product.image_search_terms !== "string" || product.image_search_terms.trim().length < 3) errors.push(`${label}: image search terms missing`);
    if (typeof product.preferred_visual_description !== "string" || product.preferred_visual_description.trim().length < 10) errors.push(`${label}: visual description missing`);
    counts[product.category] = (counts[product.category] || 0) + 1;
  }
  const seenKeys = new Set();
  const seenAssets = new Set();
  const hashes = new Set();
  for (const item of items) {
    const label = item?.productKey || "unknown";
    if (!seenSlugs.has(item?.productKey)) errors.push(`${label}: image has no matching catalogue entry`);
    if (missingKeys.has(item?.productKey)) errors.push(`${label}: image is also listed as missing`);
    if (seenKeys.has(item?.productKey)) errors.push(`${label}: duplicate image record`);
    seenKeys.add(item?.productKey);
    const assetId = `${item.provider}:${item.providerAssetId}`;
    if (!item.providerAssetId || seenAssets.has(assetId)) errors.push(`${label}: duplicate image source asset`);
    seenAssets.add(assetId);
    if (!/^https:\/\/commons\.wikimedia\.org\/wiki\/File:/.test(item.sourceUrl || "")) errors.push(`${label}: missing Commons source URL`);
    if (!/^https:\/\/creativecommons\.org\//.test(item.licenseUrl || "")) errors.push(`${label}: missing licence URL`);
    if (!ALLOWED_LICENSES.has(item.license) || !item.licenseVersion) errors.push(`${label}: unsupported licence`);
    if (!item.creator || !item.attributionText || !item.title) errors.push(`${label}: incomplete attribution`);
    if (item.downloadStatus !== "downloaded-and-verified") errors.push(`${label}: image was not verified`);
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*\.webp$/.test(item.localFileName || "")) errors.push(`${label}: invalid local image filename`);
    const filePath = path.resolve(imagesDir, item.localFileName || "");
    if (path.dirname(filePath) !== imagesDir) { errors.push(`${label}: unsafe image path`); continue; }
    try {
      const bytes = await fsp.readFile(filePath);
      const actualHash = crypto.createHash("sha256").update(bytes).digest("hex");
      if (actualHash !== item.sha256 || bytes.length !== item.fileSize) errors.push(`${label}: image file does not match manifest`);
      if (hashes.has(actualHash)) errors.push(`${label}: duplicate image bytes`);
      hashes.add(actualHash);
      const sharp = require("sharp");
      const metadata = await sharp(bytes).metadata();
      if (metadata.format !== "webp" || metadata.width !== item.width || metadata.height !== item.height) errors.push(`${label}: image metadata does not match manifest`);
      if (!(metadata.width >= 300 && metadata.height >= 200)) errors.push(`${label}: image dimensions are below minimum`);
    } catch (error) {
      errors.push(`${label}: image file missing or unreadable (${error.code || error.message})`);
    }
  }
  for (const slug of missingKeys) {
    if (!seenSlugs.has(slug)) errors.push(`${slug}: missing-image record has no matching catalogue entry`);
    if (seenKeys.has(slug)) errors.push(`${slug}: missing-image record also has an image`);
  }
  for (const slug of seenSlugs) {
    if (!seenKeys.has(slug) && !missingKeys.has(slug)) errors.push(`${slug}: catalogue entry has no verified image or missing-image record`);
  }
  return {
    ok: errors.length === 0,
    errors,
    count: productList.length,
    imageCount: items.length,
    missingImages: [...missingKeys],
    categories: counts,
  };
}

function createCombinedCatalogueRepository(options = {}) {
  const m13ProductsRaw = JSON.parse(require("node:fs").readFileSync(path.join(__dirname, "catalogue", "m13-products.json"), "utf8"));
  const m13ManifestRaw = JSON.parse(require("node:fs").readFileSync(path.join(__dirname, "catalogue", "m13-image-manifest.json"), "utf8"));
  const m14ProductsRaw = JSON.parse(require("node:fs").readFileSync(path.join(__dirname, "catalogue", "m14-products.json"), "utf8"));
  const m14ManifestRaw = JSON.parse(require("node:fs").readFileSync(path.join(__dirname, "catalogue", "m14-image-manifest.json"), "utf8"));

  const m13ImagesDir = path.join(__dirname, "catalogue", "m13", "images");
  const m14ImagesDir = path.join(__dirname, "catalogue", "m14", "images");

  const m13Products = m13ProductsRaw.map((product) => ({
    catalogue_id: `m13-${product.productKey}`,
    slug: `m13-${product.productKey}`,
    name: product.name,
    category: product.categoryName,
    subcategory: product.categoryName,
    description: product.description,
    varieties: Array.isArray(product.varieties) ? product.varieties : [],
    quality_grading: product.quality_grading || "",
    storage_handling: product.storage_handling || "",
    uses: product.uses || "",
    keywords: Array.isArray(product.imageSearchTerms) ? product.imageSearchTerms : [],
    unit: product.unit,
    attributes: product.attributes || {},
    image_search_terms: Array.isArray(product.imageSearchTerms) ? product.imageSearchTerms.join(", ") : "",
    preferred_visual_description: product.preferredVisualDescription || "",
  }));
  const m14Products = m14ProductsRaw.map((product) => ({ ...product }));
  const products = [...m13Products, ...m14Products];

  // Prefix M13 image filenames so their storage keys cannot collide with M14.
  const m13Items = (m13ManifestRaw.items || []).map((item) => ({
    ...item,
    productKey: `m13-${item.productKey}`,
    localFileName: `m13-${item.localFileName}`,
  }));
  const m14Items = m14ManifestRaw.items || [];
  const items = [...m13Items, ...m14Items];

  // Map each image storage key to its owning directory and verified manifest item.
  const imageFileMap = new Map();
  for (const item of m13ManifestRaw.items || []) {
    imageFileMap.set(`m13-${item.localFileName}`, { dir: m13ImagesDir, file: item.localFileName, item: { ...item, localFileName: `m13-${item.localFileName}` } });
  }
  for (const item of m14ManifestRaw.items || []) {
    imageFileMap.set(item.localFileName, { dir: m14ImagesDir, file: item.localFileName, item });
  }

  const repo = createCatalogueRepository({
    products,
    items,
    imagesDir: m14ImagesDir,
    ...options,
  });

  // Override image loading so M13 and M14 assets are read from their own directories.
  const originalGetImage = repo.getImage;
  repo.getImage = async function getImage(key) {
    const entry = imageFileMap.get(String(key || ""));
    if (!entry) return null;
    const item = entry.item;
    if (!item || item.downloadStatus !== "downloaded-and-verified") return null;
    const resolvedDir = path.resolve(entry.dir);
    const resolved = path.resolve(resolvedDir, entry.file);
    if (path.dirname(resolved) !== resolvedDir) return null;
    try {
      const buffer = await fsp.readFile(resolved);
      if (crypto.createHash("sha256").update(buffer).digest("hex") !== item.sha256) return null;
      return { buffer, mimeType: "image/webp", fileName: String(key) };
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
  };
  // Keep original available for tests that may call it.
  repo.getOriginalImage = originalGetImage;
  repo.imageFileMap = imageFileMap;
  return repo;
}

module.exports = {
  ALLOWED_LICENSES,
  ALLOWED_UNITS,
  CATEGORY_ORDER,
  CATEGORY_SLUGS,
  REQUIRED_COUNT,
  categorySlug,
  createCatalogueRepository,
  createCombinedCatalogueRepository,
  getDefaultCatalogueRepository,
  normalizeSearch,
  validateCatalogueDataset,
};
