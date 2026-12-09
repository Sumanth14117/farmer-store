"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const sharp = require("sharp");
const { validateAttributeValues, normalizeCategoryName } = require("../catalogueSchema");
const { normalizeProductSearchText } = require("../productSearch");
const { effectiveAttributeSchema } = require("../adminCategoryRoutes");
const imageStorage = require("../productImageStorage");

const CATALOGUE_PATH = path.join(__dirname, "m13-products.json");
const MANIFEST_PATH = path.join(__dirname, "m13-image-manifest.json");
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const DATA_ROOT = path.join(REPO_ROOT, "backend", "data", "m13-demo");
const REQUIRED_COUNT = 80;
const SEED_KEY_PREFIX = "m13:";
const CATEGORY_GROUPS = Object.freeze({
  fruits: new Set(["fruits", "tropical fruits", "citrus fruits", "seasonal fruits"]),
  vegetables: new Set(["vegetables", "root vegetables", "leafy vegetables", "gourds"]),
  grains: new Set(["grains & cereals", "rice", "millets", "wheat"]),
  pulses: new Set(["pulses & legumes"]),
  spices: new Set(["spices & herbs"]),
  dairy: new Set(["dairy products", "eggs & poultry"]),
  other: new Set(["nuts & dry fruits", "honey & natural products", "seeds & seedlings", "other farm products"]),
});
const EXPECTED_DISTRIBUTION = Object.freeze({ fruits: 15, vegetables: 20, grains: 10, pulses: 8, spices: 8, dairy: 7, other: 12 });
const ACCEPTED_LICENSES = Object.freeze({
  by: (version) => `https://creativecommons.org/licenses/by/${version}/`,
  "by-sa": (version) => `https://creativecommons.org/licenses/by-sa/${version}/`,
  cc0: (version) => version === "1.0" ? "https://creativecommons.org/publicdomain/zero/1.0/" : null,
  pdm: (version) => version === "1.0" ? "https://creativecommons.org/publicdomain/mark/1.0/" : null,
});

function parseArgs(argv) {
  const parsed = { apply: false };
  for (let index = 0; index < argv.length; index += 1) {
    const option = argv[index];
    if (option === "--apply") {
      parsed.apply = true;
    } else if (option === "--dry-run") {
      parsed.dryRun = true;
    } else if (["--database", "--images", "--uploads"].includes(option)) {
      if (!argv[index + 1] || argv[index + 1].startsWith("--")) throw new Error(`${option} requires an absolute path`);
      parsed[option.slice(2)] = argv[++index];
    } else {
      throw new Error(`Unsupported argument: ${option}`);
    }
  }
  for (const key of ["database", "images", "uploads"]) {
    if (!parsed[key] || !path.isAbsolute(parsed[key])) throw new Error(`Provide --${key} with an absolute M13 workspace path`);
    parsed[key] = path.resolve(parsed[key]);
  }
  if (parsed.apply && parsed.dryRun) throw new Error("Choose either --apply or --dry-run, not both");
  return parsed;
}

function isWithin(parent, target) {
  const relative = path.relative(parent, target);
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function validatePaths({ database, images, uploads }) {
  if (!isWithin(DATA_ROOT, database) || path.basename(database).toLowerCase() === "db.sqlite") {
    throw new Error(`Database must be a dedicated file under ${DATA_ROOT}; the default and protected databases are not allowed`);
  }
  if (!isWithin(DATA_ROOT, images) || !isWithin(DATA_ROOT, uploads) || images === uploads
    || isWithin(images, uploads) || isWithin(uploads, images)) {
    throw new Error("Image source and upload directories must be distinct paths under the isolated M13 data directory");
  }
  if (path.resolve(database).toLowerCase() === path.join(REPO_ROOT, "backend", "db.sqlite").toLowerCase()) {
    throw new Error("The default backend database is protected");
  }
}

function sha256(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function validateImageAttribution(item, expectedProductKey) {
  if (!item || item.productKey !== expectedProductKey || !["openverse", "wikimedia-commons"].includes(item.provider)
    || typeof item.providerAssetId !== "string" || !item.providerAssetId.trim()
    || typeof item.title !== "string" || !item.title.trim()
    || typeof item.creator !== "string" || !item.creator.trim()
    || typeof item.attributionText !== "string" || !item.attributionText.trim()
    || typeof item.license !== "string" || !Object.hasOwn(ACCEPTED_LICENSES, item.license)
    || typeof item.licenseVersion !== "string" || !/^\d+(?:\.\d+)?$/.test(item.licenseVersion)
    || ACCEPTED_LICENSES[item.license](item.licenseVersion) !== item.licenseUrl
    || item.verifiedSourceLicenseUrl !== item.licenseUrl
    || !isHttps(item.sourceUrl) || !isHttps(item.originalImageUrl)
    || (item.creatorUrl !== null && item.creatorUrl !== undefined && !isHttps(item.creatorUrl))
    || !item.originalMetadata || typeof item.originalMetadata !== "object"
    || item.downloadStatus !== "downloaded-and-verified"
    || (item.localFileName !== `${expectedProductKey}.webp`
      && item.localFileName !== `${expectedProductKey}-${String(item.sha256 || "").slice(0, 16)}.webp`)
    || !/^[a-f0-9]{64}$/.test(item.sha256 || "")
    || !/^[a-f0-9]{16}$/.test(item.perceptualHash || "")
    || !Number.isInteger(item.width) || item.width < 300
    || !Number.isInteger(item.height) || item.height < 200
    || !Number.isInteger(item.fileSize) || item.fileSize < 1 || item.fileSize > imageStorage.MAX_IMAGE_BYTES) {
    throw new Error(`Incomplete or unverifiable source attribution for ${expectedProductKey}`);
  }
}

function isHttps(value) {
  try { return new URL(value).protocol === "https:"; } catch { return false; }
}

function getCategoryGroup(name) {
  const normalized = normalizeCategoryName(name);
  return Object.entries(CATEGORY_GROUPS).find(([, categories]) => categories.has(normalized))?.[0] || null;
}

function validateCatalogue(products) {
  if (!Array.isArray(products) || products.length !== REQUIRED_COUNT) {
    throw new Error(`Catalogue must contain exactly ${REQUIRED_COUNT} products`);
  }
  const productKeys = new Set();
  const names = new Set();
  const distribution = Object.fromEntries(Object.keys(EXPECTED_DISTRIBUTION).map((group) => [group, 0]));
  for (const product of products) {
    if (!product || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(product.productKey || "")
      || typeof product.name !== "string" || product.name.trim().length < 2 || product.name.length > 120
      || typeof product.categoryName !== "string" || !getCategoryGroup(product.categoryName)
      || typeof product.description !== "string" || !product.description.trim()
      || !Number.isFinite(product.price) || product.price <= 0 || product.price > 10000000
      || typeof product.unit !== "string" || !product.unit.trim() || product.unit.length > 24
      || !product.attributes || typeof product.attributes !== "object" || Array.isArray(product.attributes)
      || typeof product.imageSearchTerms !== "string" || !product.imageSearchTerms.trim()
      || typeof product.preferredVisualDescription !== "string" || !product.preferredVisualDescription.trim()) {
      throw new Error("Catalogue contains an invalid product entry");
    }
    const key = product.productKey;
    const name = product.name.normalize("NFKC").trim().toLocaleLowerCase("en");
    if (productKeys.has(key) || names.has(name)) throw new Error("Catalogue product keys and names must be distinct");
    productKeys.add(key);
    names.add(name);
    distribution[getCategoryGroup(product.categoryName)] += 1;
  }
  for (const [group, expected] of Object.entries(EXPECTED_DISTRIBUTION)) {
    if (distribution[group] !== expected) throw new Error(`Category group ${group} has ${distribution[group]} products; expected ${expected}`);
  }
  return distribution;
}

async function validateImageManifest(products, imagesDirectory, manifestPath = MANIFEST_PATH) {
  const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
  if (manifest.generator !== "Farmer Store M13 image acquisition" || manifest.schemaVersion !== 1
    || !Array.isArray(manifest.items) || manifest.items.length !== REQUIRED_COUNT) {
    throw new Error(`Image manifest must contain exactly ${REQUIRED_COUNT} completed image records`);
  }
  const byKey = new Map();
  const assets = new Set();
  const hashes = new Set();
  const perceptualHashes = [];
  for (const item of manifest.items) {
    validateImageAttribution(item, item?.productKey);
    if (byKey.has(item.productKey)) throw new Error(`Duplicate image manifest entry for ${item.productKey}`);
    const asset = `${item.provider}:${item.providerAssetId}`;
    if (assets.has(asset)) throw new Error(`Duplicate provider asset ID ${asset}`);
    if (hashes.has(item.sha256)) throw new Error(`Duplicate image SHA-256 ${item.sha256}`);
    byKey.set(item.productKey, item);
    assets.add(asset);
    hashes.add(item.sha256);
    perceptualHashes.push(item.perceptualHash);
    const sourcePath = path.resolve(imagesDirectory, item.localFileName);
    if (path.dirname(sourcePath) !== imagesDirectory) throw new Error(`Unsafe image path in manifest for ${item.productKey}`);
    const sourceStat = await fs.lstat(sourcePath);
    if (!sourceStat.isFile() || sourceStat.isSymbolicLink()) throw new Error(`Image is not a regular local file for ${item.productKey}`);
    const bytes = await fs.readFile(sourcePath);
    if (bytes.length !== item.fileSize || sha256(bytes) !== item.sha256 || imageStorage.detectImage(bytes) !== "image/webp") {
      throw new Error(`Missing, altered or unsupported local image for ${item.productKey}`);
    }
    const metadata = await sharp(bytes, { failOn: "error", limitInputPixels: imageStorage.MAX_INPUT_PIXELS }).metadata();
    if (metadata.format !== "webp" || metadata.width !== item.width || metadata.height !== item.height
      || metadata.width < 300 || metadata.height < 200 || metadata.exif || metadata.iptc || metadata.xmp) {
      throw new Error(`Invalid dimensions, format or metadata in image ${item.productKey}`);
    }
  }
  if (byKey.size !== REQUIRED_COUNT || products.some((product) => !byKey.has(product.productKey))) {
    throw new Error("Image manifest does not map exactly one photograph to each product");
  }
  for (let left = 0; left < perceptualHashes.length; left += 1) {
    for (let right = left + 1; right < perceptualHashes.length; right += 1) {
      const difference = BigInt(`0x${perceptualHashes[left]}`) ^ BigInt(`0x${perceptualHashes[right]}`);
      let bits = difference, distance = 0;
      while (bits) { distance += Number(bits & 1n); bits >>= 1n; }
      if (distance <= 4) throw new Error(`Near-duplicate photographs detected in manifest entries ${left + 1} and ${right + 1}`);
    }
  }
  return { manifest, byKey };
}

async function readOnlyDatabase(filename) {
  const sqlite3 = require("sqlite3").verbose();
  const db = new sqlite3.Database(filename, sqlite3.OPEN_READONLY);
  db.configure("busyTimeout", 5000);
  await new Promise((resolve, reject) => db.get("SELECT 1", (error) => error ? reject(error) : resolve()));
  return db;
}

async function readOnlyRun(db, method, sql, params = []) {
  return new Promise((resolve, reject) => {
    db[method](sql, params, (error, value) => error ? reject(error) : resolve(value));
  });
}

async function ensureBackup(filename) {
  const sqlite3 = require("sqlite3").verbose();
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupPath = `${filename}.m13-backup-${stamp}-${crypto.randomBytes(4).toString("hex")}.sqlite`;
  const reservation = await fs.open(backupPath, "wx", 0o600);
  await reservation.close();
  const source = new sqlite3.Database(filename, sqlite3.OPEN_READONLY);
  try {
    await new Promise((resolve, reject) => {
      const backup = source.backup(backupPath);
      const finish = (error) => backup.finish((finishError) => error || finishError ? reject(error || finishError) : resolve());
      backup.step(-1, (error, completed) => {
        if (error) return finish(error);
        if (!completed) return finish(new Error("SQLite backup did not complete"));
        return finish(null);
      });
    });
  } finally {
    await new Promise((resolve, reject) => source.close((error) => error ? reject(error) : resolve()));
  }
  return backupPath;
}

async function snapshotProtectedData(db, get, all, managedKeys = []) {
  const data = {};
  for (const table of ["users", "orders", "reviews", "legacy_inventory_events"]) {
    const exists = await get(db, "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", [table]);
    if (exists) data[table] = await all(db, `SELECT * FROM ${table} ORDER BY rowid`);
  }
  const keyClause = managedKeys.length ? ` OR catalogue_seed_key NOT IN (${managedKeys.map(() => "?").join(",")})` : "";
  const keyParams = managedKeys;
  data.nonM13Products = await all(db, `SELECT * FROM products WHERE catalogue_seed_key IS NULL${keyClause} ORDER BY id`, keyParams);
  data.nonM13Images = await all(db, `SELECT im.* FROM product_images im
    JOIN products p ON p.id=im.product_id WHERE p.catalogue_seed_key IS NULL${keyClause.replaceAll("catalogue_seed_key", "p.catalogue_seed_key")} ORDER BY im.id`, keyParams);
  return sha256(Buffer.from(JSON.stringify(data)));
}

async function resolveCategories(db, all, products, validateAttributeValues) {
  const rows = await all(db, "SELECT id,name,normalized_name,active,attribute_schema_json FROM product_categories");
  const categories = new Map(rows.map((row) => [normalizeCategoryName(row.name), row]));
  const mapping = new Map();
  for (const product of products) {
    const normalized = normalizeCategoryName(product.categoryName);
    const category = categories.get(normalized);
    if (!category || Number(category.active) !== 1) throw new Error(`Missing or inactive category: ${product.categoryName}`);
    const schema = await effectiveAttributeSchema(db, category.id);
    const validAttributes = validateAttributeValues(product.attributes, schema, { requireAll: true });
    if (validAttributes.error) throw new Error(`${product.productKey}: ${validAttributes.error}`);
    const ancestry = await all(db, `WITH RECURSIVE ancestors(id,parent_id,active,path,has_cycle) AS (
      SELECT id,parent_id,active,printf('/%d/',id),0 FROM product_categories WHERE id=?
      UNION ALL SELECT parent.id,parent.parent_id,parent.active,child.path||parent.id||'/',
        CASE WHEN instr(child.path,printf('/%d/',parent.id))>0 THEN 1 ELSE 0 END
      FROM product_categories parent JOIN ancestors child ON parent.id=child.parent_id WHERE child.has_cycle=0
    ) SELECT id FROM ancestors WHERE active<>1 OR has_cycle=1 LIMIT 1`, [category.id]);
    if (ancestry.length) throw new Error(`Inactive or cyclic category ancestry for ${product.categoryName}`);
    mapping.set(product.productKey, { id: category.id, attributes: validAttributes.value });
  }
  return mapping;
}

async function importCatalogue({ args, apply = false, cataloguePath = CATALOGUE_PATH, manifestPath = MANIFEST_PATH }) {
  validatePaths(args);
  const products = JSON.parse(await fs.readFile(cataloguePath, "utf8"));
  const distribution = validateCatalogue(products);
  const { manifest, byKey } = await validateImageManifest(products, args.images, manifestPath);

  if (!apply) {
    const db = await readOnlyDatabase(args.database);
    try {
      const { get, all } = require("../sqlite");
      const migration = await readOnlyRun(db, "get", "SELECT MAX(version) AS version FROM schema_migrations");
      if (Number(migration?.version) < 38) throw new Error("M13 database must be migrated through version 38 or newer before dry-run");
      const categories = await resolveCategories(db, all, products, validateAttributeValues);
      const seedKeys = await all(db, "SELECT catalogue_seed_key FROM products WHERE catalogue_seed_key IS NOT NULL");
      const existing = new Set(seedKeys.map((row) => row.catalogue_seed_key));
      const planned = products.filter((product) => !existing.has(`${SEED_KEY_PREFIX}${product.productKey}`)).length;
      return { applied: false, productCount: products.length, imageCount: manifest.items.length, plannedProductInserts: planned, categoryDistribution: distribution, categoryMappings: categories.size };
    } finally {
      await new Promise((resolve, reject) => db.close((error) => error ? reject(error) : resolve()));
    }
  }

  await fs.mkdir(args.uploads, { recursive: true });
  const realDataRoot = await fs.realpath(DATA_ROOT);
  if (!isWithin(path.join(REPO_ROOT, "backend", "data"), realDataRoot)) {
    throw new Error("The isolated M13 data directory resolves outside this workspace");
  }
  const realDatabaseDirectory = await fs.realpath(path.dirname(args.database));
  if (realDatabaseDirectory !== realDataRoot && !isWithin(realDataRoot, realDatabaseDirectory)) {
    throw new Error("Database directory resolves outside the isolated M13 data directory");
  }
  for (const directory of [args.images, args.uploads]) {
    if (!isWithin(realDataRoot, await fs.realpath(directory))) throw new Error(`Resolved image directory escapes the M13 data root: ${directory}`);
  }
  const existingDb = await fs.lstat(args.database).then((stat) => {
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("Refusing a symbolic-link or non-file database path");
    return true;
  }).catch((error) => error.code === "ENOENT" ? false : Promise.reject(error));
  const backupPath = existingDb ? await ensureBackup(args.database) : null;
  if (!existingDb) {
    const handle = await fs.open(args.database, "wx", 0o600);
    await handle.close();
  }
  process.env.DB_FILE = args.database;
  process.env.UPLOAD_DIR = args.uploads;
  const db = require("../db");
  const { all, get, run, transaction } = require("../sqlite");
  let categories;
  let protectedBefore;
  const managedKeys = products.map((product) => `${SEED_KEY_PREFIX}${product.productKey}`);
  try {
    await db.ready;
    categories = await resolveCategories(db, all, products, validateAttributeValues);
    protectedBefore = await snapshotProtectedData(db, get, all, managedKeys);
  } catch (error) {
    await db.closeAsync().catch(() => {});
    throw error;
  }
  const createdStorageKeys = [];
  const newProductKeys = new Set();
  let importedImages = 0;
  try {
    await transaction(db, async () => {
      for (const product of products) {
        const seedKey = `${SEED_KEY_PREFIX}${product.productKey}`;
        let row = await get(db, "SELECT * FROM products WHERE catalogue_seed_key=?", [seedKey]);
        const category = categories.get(product.productKey);
        const attributes = JSON.stringify(category.attributes);
        if (!row) {
          const inserted = await run(db, `INSERT INTO products
            (name,description,price,image,location,owner_user_id,category_id,price_minor,unit,quantity,available,
             approval_status,attributes_json,normalized_name,normalized_unit,catalogue_seed_key,updated_at)
            VALUES(?,?,?,?,'',?,?,?,?,0,0,'pending',?,?,?,?,CURRENT_TIMESTAMP)`, [
            product.name, product.description, product.price, null, null, category.id,
            Math.round(product.price * 100), product.unit, attributes,
            normalizeProductSearchText(product.name),
            normalizeProductSearchText(product.unit),
            seedKey,
          ]);
          row = await get(db, "SELECT * FROM products WHERE id=?", [inserted.lastID]);
          newProductKeys.add(product.productKey);
        } else if (row.owner_user_id !== null || row.name !== product.name
          || Number(row.category_id) !== Number(category.id) || row.attributes_json !== attributes) {
          throw new Error(`Existing M13 product ${product.productKey} conflicts with the catalogue; no product was overwritten`);
        }

        const attribution = byKey.get(product.productKey);
        let imageRow = await get(db, `SELECT im.id,im.storage_key FROM product_images im
          JOIN demo_image_attributions dia ON dia.product_image_id=im.id AND dia.product_id=im.product_id
          WHERE im.product_id=? AND dia.provider=? AND dia.provider_asset_id=?`,
        [row.id, attribution.provider, attribution.providerAssetId]);
        if (!imageRow) {
          const existingImage = await get(db, "SELECT id,storage_key FROM product_images WHERE product_id=? AND original_name=?", [
            row.id, `M13 catalogue import ${product.productKey}`,
          ]);
          if (existingImage) throw new Error(`Image exists without matching verified attribution for ${product.productKey}`);
          const imageBytes = await fs.readFile(path.join(args.images, attribution.localFileName));
          const stored = await imageStorage.writeImage({ buffer: imageBytes, mimeType: "image/webp", originalName: attribution.localFileName });
          createdStorageKeys.push(stored.key);
          const insertedImage = await run(db, `INSERT INTO product_images
            (product_id,storage_key,original_name,mime_type,file_size,sort_order,source_type,rights_status)
            VALUES(?,?,?,?,?,0,'legacy','legacy_unverified')`,
          [row.id, stored.key, `M13 catalogue import ${product.productKey}`, stored.mimeType, stored.size]);
          imageRow = { id: insertedImage.lastID, storage_key: stored.key };
          const importedAt = new Date(attribution.importedAt);
          if (Number.isNaN(importedAt.valueOf())) throw new Error(`Invalid imported timestamp for ${product.productKey}`);
          await run(db, `INSERT INTO demo_image_attributions
            (product_id,product_image_id,provider,provider_asset_id,original_image_url,source_url,title,creator,creator_url,
             license,license_version,license_url,attribution_text,verified_source_license_url,original_metadata_json,imported_at)
            VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [
            row.id, imageRow.id, attribution.provider, attribution.providerAssetId, attribution.originalImageUrl,
            attribution.sourceUrl, attribution.title, attribution.creator, attribution.creatorUrl || null,
            attribution.license, attribution.licenseVersion, attribution.licenseUrl, attribution.attributionText,
            attribution.verifiedSourceLicenseUrl, JSON.stringify(attribution.originalMetadata), importedAt.toISOString(),
          ]);
          importedImages += 1;
        }
        if (row.primary_image_id == null) await run(db, "UPDATE products SET primary_image_id=? WHERE id=? AND primary_image_id IS NULL", [imageRow.id, row.id]);
      }
    });

  } catch (error) {
    for (const key of createdStorageKeys) await imageStorage.removeImage(key).catch(() => {});
    throw error;
  }

  try {
    const protectedAfter = await snapshotProtectedData(db, get, all, managedKeys);
    if (protectedBefore !== protectedAfter) throw new Error("Protected customer, order, review or existing inventory data changed during import");
    for (const product of products) {
      const rows = await all(db, `SELECT p.id,im.storage_key,dia.id AS attribution_id
        FROM products p JOIN product_images im ON im.product_id=p.id
        JOIN demo_image_attributions dia ON dia.product_image_id=im.id AND dia.product_id=im.product_id
        WHERE p.catalogue_seed_key=? AND dia.provider=? AND dia.provider_asset_id=?`,
      [`${SEED_KEY_PREFIX}${product.productKey}`, byKey.get(product.productKey).provider, byKey.get(product.productKey).providerAssetId]);
      if (!rows.length) throw new Error(`Post-import image verification failed for ${product.productKey}`);
      const current = await get(db, "SELECT owner_user_id,approval_status,available,quantity FROM products WHERE catalogue_seed_key=?", [`${SEED_KEY_PREFIX}${product.productKey}`]);
      if (current.owner_user_id !== null) throw new Error(`Imported product ${product.productKey} is not ownerless`);
      if (newProductKeys.has(product.productKey)
        && (current.approval_status !== "pending" || current.available !== 0 || current.quantity !== 0)) {
        throw new Error(`New product ${product.productKey} did not remain pending with zero availability and inventory`);
      }
    }
    for (const item of manifest.items) {
      const row = await get(db, `SELECT im.storage_key FROM products p JOIN product_images im ON im.product_id=p.id
      JOIN demo_image_attributions dia ON dia.product_image_id=im.id WHERE p.catalogue_seed_key=? AND dia.provider=? AND dia.provider_asset_id=?`,
      [`${SEED_KEY_PREFIX}${item.productKey}`, item.provider, item.providerAssetId]);
      if (!row) throw new Error(`No stored local image key found for ${item.productKey}`);
      item.localStorageKey = row.storage_key;
    }
    const integrity = await get(db, "PRAGMA integrity_check");
    if (integrity.integrity_check !== "ok") throw new Error(`Database integrity check failed: ${integrity.integrity_check}`);
    const foreignKeys = await all(db, "PRAGMA foreign_key_check");
    if (foreignKeys.length) throw new Error("Database foreign-key check failed after import");
    const tempPath = `${manifestPath}.${crypto.randomUUID()}.tmp`;
    await fs.writeFile(tempPath, `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx" });
    await fs.rename(tempPath, manifestPath);
  } finally {
    await db.closeAsync();
  }
  return { applied: true, productCount: products.length, imageCount: manifest.items.length, newlyImportedImageCount: importedImages, categoryDistribution: distribution, backupPath };
}

async function main(argv) {
  const args = parseArgs(argv);
  validatePaths(args);
  const result = await importCatalogue({ args, apply: args.apply });
  console.log(JSON.stringify(result, null, 2));
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = {
  CATEGORY_GROUPS,
  EXPECTED_DISTRIBUTION,
  importCatalogue,
  isWithin,
  parseArgs,
  validateCatalogue,
  validateImageAttribution,
  validatePaths,
  validateImageManifest,
};
