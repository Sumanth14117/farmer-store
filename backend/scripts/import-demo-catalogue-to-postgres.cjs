"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const sqlite3 = require("sqlite3");

const imageStorage = require("../productImageStorage");
const { createSharedDatabase } = require("../sharedDatabase");
const { describeDatabaseConfig } = require("../databaseConfig");
const { normalizeCategoryName } = require("../catalogueSchema");

const SOURCE_ROW_COUNT = 120;

function parseArgs(argv) {
  const args = { apply: false, dryRun: false };
  for (let index = 0; index < argv.length; index += 1) {
    const option = argv[index];
    if (option === "--apply") args.apply = true;
    else if (option === "--dry-run") args.dryRun = true;
    else if (["--source-database", "--source-uploads", "--target-database"].includes(option)) {
      const value = argv[++index];
      if (!value) throw new Error(`${option} requires a value`);
      args[option.slice(2).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())] = path.resolve(value);
    } else {
      throw new Error(`Unsupported argument: ${option}`);
    }
  }
  if (args.apply && args.dryRun) throw new Error("Choose either --apply or --dry-run, not both");
  if (!args.sourceDatabase) throw new Error("--source-database is required");
  if (!args.sourceUploads) throw new Error("--source-uploads is required");
  return args;
}

function sqliteAll(database, sql, params = []) {
  return new Promise((resolve, reject) => {
    database.all(sql, params, (error, rows) => {
      if (error) reject(error);
      else resolve(rows || []);
    });
  });
}

function placeholderSql(db, sql) {
  if (db.client === "postgres") {
    let index = 0;
    return sql.replace(/\?/g, () => `$${++index}`);
  }
  return sql;
}

async function query(db, sql, params = []) {
  const result = await db.query(placeholderSql(db, sql), params);
  return result;
}

async function queryOne(db, sql, params = []) {
  const result = await db.queryOne(placeholderSql(db, sql), params);
  return result;
}

async function run(db, sql, params = []) {
  const result = await db.run(placeholderSql(db, sql), params);
  return result;
}

async function loadSourceRecords(sourceDatabase, sourceUploads) {
  const database = new sqlite3.Database(sourceDatabase);
  try {
    const products = await sqliteAll(database, `
      SELECT p.id, p.name, p.description, p.price, p.price_minor, p.unit, p.quantity,
        p.available, p.approval_status, p.location, p.attributes_json, p.normalized_name,
        p.normalized_unit, p.catalogue_product_id, p.offer_seed_key, p.created_at, p.updated_at,
        p.category_id, pc.name AS category_name
      FROM products p
      LEFT JOIN product_categories pc ON pc.id = p.category_id
      WHERE p.offer_seed_key IS NOT NULL
      ORDER BY p.offer_seed_key
    `);
    if (products.length !== SOURCE_ROW_COUNT) {
      throw new Error(`Expected ${SOURCE_ROW_COUNT} offer rows, found ${products.length}`);
    }

    const images = await sqliteAll(database, `
      SELECT id, product_id, storage_key, original_name, mime_type, file_size, sort_order, source_type, rights_status
      FROM product_images
      WHERE product_id IN (SELECT id FROM products WHERE offer_seed_key IS NOT NULL)
      ORDER BY product_id, id
    `);
    const attributions = await sqliteAll(database, `
      SELECT product_id, product_image_id, provider, provider_asset_id, original_image_url, source_url,
        title, creator, creator_url, license, license_version, license_url, attribution_text,
        verified_source_license_url, original_metadata_json, imported_at
      FROM demo_image_attributions
      WHERE product_id IN (SELECT id FROM products WHERE offer_seed_key IS NOT NULL)
      ORDER BY product_id, id
    `);

    const imageByProduct = new Map();
    for (const image of images) {
      if (imageByProduct.has(image.product_id)) {
        throw new Error(`Multiple images found for source product ${image.product_id}`);
      }
      imageByProduct.set(image.product_id, image);
    }
    const attributionByImage = new Map();
    for (const attribution of attributions) {
      if (attributionByImage.has(attribution.product_image_id)) {
        throw new Error(`Multiple attributions found for source image ${attribution.product_image_id}`);
      }
      attributionByImage.set(attribution.product_image_id, attribution);
    }

    const seenOfferKeys = new Set();
    const records = [];
    for (const product of products) {
      if (product.approval_status !== "approved") {
        throw new Error(`Source product ${product.id} is not approved`);
      }
      if (Number(product.available) !== 1) {
        throw new Error(`Source product ${product.id} is not available`);
      }
      if (!Number.isSafeInteger(Number(product.quantity)) || Number(product.quantity) <= 0) {
        throw new Error(`Source product ${product.id} has no positive quantity`);
      }
      if (typeof product.offer_seed_key !== "string" || !product.offer_seed_key.trim()) {
        throw new Error(`Source product ${product.id} has no offer_seed_key`);
      }
      if (seenOfferKeys.has(product.offer_seed_key)) {
        throw new Error(`Duplicate offer_seed_key: ${product.offer_seed_key}`);
      }
      seenOfferKeys.add(product.offer_seed_key);

      const image = imageByProduct.get(product.id);
      if (!image) throw new Error(`Source product ${product.id} has no image`);
      const attribution = attributionByImage.get(image.product_id === product.id ? image.storage_key && image.id : image.id);
      const matchingAttribution = attributions.find((item) =>
        item.product_id === product.id && item.product_image_id === image.id
      );
      if (!matchingAttribution) {
        throw new Error(`Source product ${product.id} has no image attribution`);
      }

      if (typeof image.mime_type !== "string" || !image.mime_type) {
        throw new Error(`Source image for product ${product.id} has no mime type`);
      }
      const sourcePath = path.join(sourceUploads, image.storage_key);
      let fileBuffer;
      try {
        fileBuffer = await fs.readFile(sourcePath);
      } catch (error) {
        throw new Error(`Source image file is missing: ${sourcePath}`);
      }
      if (fileBuffer.length !== Number(image.file_size)) {
        throw new Error(`Source image size mismatch for product ${product.id}: ${fileBuffer.length} !== ${image.file_size}`);
      }
      const detectedType = imageStorage.detectImage(fileBuffer);
      if (detectedType !== image.mime_type) {
        throw new Error(`Source image type mismatch for product ${product.id}`);
      }

      if (typeof product.category_name !== "string" || !product.category_name.trim()) {
        throw new Error(`Source product ${product.id} has no category`);
      }

      records.push({
        sourceProductId: product.id,
        name: product.name,
        description: product.description || "",
        price: Number(product.price_minor) / 100,
        priceMinor: Number(product.price_minor),
        unit: product.unit || "kg",
        quantity: Number(product.quantity),
        available: true,
        approvalStatus: "approved",
        location: product.location || "",
        attributesJson: product.attributes_json || "{}",
        normalizedName: product.normalized_name || normalizeText(product.name),
        normalizedUnit: product.normalized_unit || normalizeText(product.unit || "kg"),
        catalogueProductId: product.catalogue_product_id == null ? null : Number(product.catalogue_product_id),
        offerSeedKey: product.offer_seed_key,
        isDemo: true,
        createdAt: product.created_at || null,
        updatedAt: product.updated_at || null,
        categoryName: product.category_name,
        normalizedCategoryName: normalizeCategoryName(product.category_name),
        image: {
          storageKey: null,
          sourceStorageKey: image.storage_key,
          originalName: image.original_name || "",
          mimeType: image.mime_type,
          fileSize: Number(image.file_size),
          sortOrder: Number(image.sort_order || 0),
          sourceType: image.source_type || "legacy",
          rightsStatus: image.rights_status || "legacy_unverified",
          buffer: fileBuffer,
        },
        attribution: {
          provider: matchingAttribution.provider,
          providerAssetId: matchingAttribution.provider_asset_id,
          originalImageUrl: matchingAttribution.original_image_url,
          sourceUrl: matchingAttribution.source_url,
          title: matchingAttribution.title,
          creator: matchingAttribution.creator,
          creatorUrl: matchingAttribution.creator_url,
          license: matchingAttribution.license,
          licenseVersion: matchingAttribution.license_version,
          licenseUrl: matchingAttribution.license_url,
          attributionText: matchingAttribution.attribution_text,
          verifiedSourceLicenseUrl: matchingAttribution.verified_source_license_url,
          originalMetadataJson: matchingAttribution.original_metadata_json,
          importedAt: matchingAttribution.imported_at,
        },
      });
    }

    return records;
  } finally {
    database.close();
  }
}

function normalizeText(value) {
  return String(value || "").trim().toLowerCase().replace(/\s+/g, " ");
}

async function columnExists(db, tableName, columnName) {
  if (db.client === "postgres") {
    const row = await queryOne(db, `
      SELECT 1 AS ok
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = ?
        AND column_name = ?
    `, [tableName, columnName]);
    return Boolean(row);
  }
  const result = await query(db, `PRAGMA table_info(${tableName})`);
  return (result.rows || []).some((row) => row.name === columnName);
}

async function precheck(db, records) {
  const hasIsDemo = await columnExists(db, "products", "is_demo");
  if (!hasIsDemo) {
    throw new Error("PRODUCTS_IS_DEMO_COLUMN_MISSING: apply migration 0012 before importing");
  }

  const categoryRows = await query(db, "SELECT id, normalized_name, active, name FROM product_categories");
  const categories = new Map((categoryRows.rows || []).map((row) => [row.normalized_name, row]));
  const missingCategories = [];
  for (const record of records) {
    const category = categories.get(record.normalizedCategoryName);
    if (!category) missingCategories.push(record.categoryName);
    else if (db.client === "postgres" ? category.active !== true : Number(category.active) !== 1) {
      missingCategories.push(record.categoryName);
    }
  }
  if (missingCategories.length > 0) {
    throw new Error(`PRODUCTION_CATEGORY_MISSING: ${[...new Set(missingCategories)].join(", ")}`);
  }

  const existingRows = await query(db, "SELECT offer_seed_key FROM products WHERE offer_seed_key IS NOT NULL");
  const existingKeys = new Set((existingRows.rows || []).map((row) => row.offer_seed_key));
  const existingRecords = records.filter((record) => existingKeys.has(record.offerSeedKey));

  return {
    categories: categoryRows.rows.length,
    existingOfferKeys: existingRecords.length,
    existingOfferKeyValues: existingRecords.map((record) => record.offerSeedKey),
  };
}

function summaryBase(records, db, precheckResult, dryRun, apply) {
  return {
    dryRun: Boolean(dryRun && !apply),
    apply: Boolean(apply),
    targetClient: db.client,
    targetIdentity: db.config ? describeDatabaseConfig(db.config) : { client: db.client },
    sourceProducts: records.length,
    sourceImages: records.length,
    sourceAttributions: records.length,
    productionCategories: precheckResult.categories,
    existingOfferKeys: precheckResult.existingOfferKeys,
    wouldImport: records.length - precheckResult.existingOfferKeys,
    wouldSkip: precheckResult.existingOfferKeys,
  };
}

async function importRecords(db, records, storage) {
  const uploadedKeys = [];
  let imported = 0;
  let skipped = 0;
  let imagesUploaded = 0;
  let attributionsInserted = 0;

  try {
    await db.transaction(async (tx) => {
      const categoryRows = await tx.query(placeholderSql(db, "SELECT id, normalized_name, active FROM product_categories"));
      const categories = new Map((categoryRows.rows || []).map((row) => [row.normalized_name, row]));

      for (const record of records) {
        const existing = await tx.queryOne(
          placeholderSql(db, "SELECT id, primary_image_id FROM products WHERE offer_seed_key = ?"),
          [record.offerSeedKey]
        );
        if (existing) {
          skipped += 1;
          continue;
        }

        const category = categories.get(record.normalizedCategoryName);
        if (!category) throw new Error(`PRODUCTION_CATEGORY_MISSING: ${record.categoryName}`);
        const categoryActive = db.client === "postgres" ? category.active === true : Number(category.active) === 1;
        if (!categoryActive) throw new Error(`PRODUCTION_CATEGORY_INACTIVE: ${record.categoryName}`);

        const productResult = await tx.run(placeholderSql(db, `
          INSERT INTO products (
            name, description, price, image, location, owner_user_id, category_id, price_minor, unit,
            quantity, available, approval_status, attributes_json, normalized_name, normalized_unit,
            catalogue_product_id, offer_seed_key, is_demo, archived_at, reserved_quantity, auto_sold_out,
            created_at, updated_at
          ) VALUES (
            ?, ?, ?, NULL, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, ?, ?, ?
          )
          RETURNING id
        `), [
          record.name,
          record.description,
          record.price,
          record.location,
          category.id,
          record.priceMinor,
          record.unit,
          record.quantity,
          record.available,
          record.approvalStatus,
          record.attributesJson,
          record.normalizedName,
          record.normalizedUnit,
          null,
          record.offerSeedKey,
          record.isDemo,
          false,
          record.createdAt,
          record.updatedAt,
        ]);
        const productId = productResult.lastId || productResult.lastID;
        if (!productId) throw new Error(`PRODUCT_INSERT_FAILED: ${record.offerSeedKey}`);

        const imageKey = `${crypto.randomUUID()}.webp`;
        const detectedType = imageStorage.detectImage(record.image.buffer);
        if (detectedType !== record.image.mimeType) {
          throw new Error(`IMAGE_TYPE_CHANGED: ${record.offerSeedKey}`);
        }
        const putResult = await storage.put(imageKey, record.image.buffer, { mimeType: record.image.mimeType });
        if (!putResult || putResult.ok === false) {
          throw new Error(`IMAGE_UPLOAD_FAILED: ${record.offerSeedKey}`);
        }
        uploadedKeys.push(imageKey);
        imagesUploaded += 1;

        const imageResult = await tx.run(placeholderSql(db, `
          INSERT INTO product_images (
            product_id, storage_key, original_name, mime_type, file_size, sort_order,
            source_type, rights_status
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          RETURNING id
        `), [
          productId,
          imageKey,
          record.image.originalName,
          record.image.mimeType,
          record.image.fileSize,
          record.image.sortOrder,
          record.image.sourceType,
          record.image.rightsStatus,
        ]);
        const imageId = imageResult.lastId || imageResult.lastID;
        if (!imageId) throw new Error(`IMAGE_INSERT_FAILED: ${record.offerSeedKey}`);

        await tx.run(placeholderSql(db, `
          UPDATE products
          SET primary_image_id = ?
          WHERE id = ? AND primary_image_id IS NULL
        `), [imageId, productId]);

        await tx.run(placeholderSql(db, `
          INSERT INTO demo_image_attributions (
            product_id, product_image_id, provider, provider_asset_id, original_image_url, source_url,
            title, creator, creator_url, license, license_version, license_url, attribution_text,
            verified_source_license_url, original_metadata_json, imported_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (product_image_id) DO NOTHING
        `), [
          productId,
          imageId,
          record.attribution.provider,
          record.attribution.providerAssetId,
          record.attribution.originalImageUrl,
          record.attribution.sourceUrl,
          record.attribution.title,
          record.attribution.creator,
          record.attribution.creatorUrl,
          record.attribution.license,
          record.attribution.licenseVersion,
          record.attribution.licenseUrl,
          record.attribution.attributionText,
          record.attribution.verifiedSourceLicenseUrl,
          record.attribution.originalMetadataJson,
          record.attribution.importedAt,
        ]);
        attributionsInserted += 1;
        imported += 1;
      }

      return { imported, skipped, imagesUploaded, attributionsInserted };
    });

    return { imported, skipped, imagesUploaded, attributionsInserted };
  } catch (error) {
    const cleanupFailedKeys = [];
    for (const key of uploadedKeys) {
      try {
        const result = await storage.delete(key);
        if (!result || result.deleted === false) cleanupFailedKeys.push(key);
      } catch (cleanupError) {
        cleanupFailedKeys.push(key);
      }
    }
    const failure = new Error(error && error.message ? error.message : String(error));
    failure.code = error && error.code ? error.code : "IMPORT_FAILED";
    failure.uploadedKeys = uploadedKeys.slice();
    failure.cleanupFailedKeys = cleanupFailedKeys;
    if (cleanupFailedKeys.length > 0) {
      failure.message = `${failure.message} CLEANUP_FAILED: ${cleanupFailedKeys.join(",")}`;
    }
    throw failure;
  }
}

async function verifyImport(db, records) {
  const total = await queryOne(db, "SELECT COUNT(*) AS count FROM products WHERE offer_seed_key IS NOT NULL");
  const demo = await queryOne(db, "SELECT COUNT(*) AS count FROM products WHERE offer_seed_key IS NOT NULL AND is_demo = ?", [true]);
  const publicRows = await query(db, `
    SELECT COUNT(*) AS count
    FROM products p
    LEFT JOIN users u ON u.id = p.owner_user_id
    LEFT JOIN farmer_applications a ON a.user_id = u.id
    LEFT JOIN product_categories c ON c.id = p.category_id
    WHERE p.offer_seed_key IS NOT NULL
      AND p.approval_status = 'approved'
      AND p.available = ?
      AND p.quantity > 0
      AND p.archived_at IS NULL
      AND p.owner_user_id IS NULL
  `, [true]);
  const images = await queryOne(db, `
    SELECT COUNT(*) AS count
    FROM product_images im
    JOIN products p ON p.id = im.product_id
    WHERE p.offer_seed_key IS NOT NULL
  `);
  const attributions = await queryOne(db, `
    SELECT COUNT(*) AS count
    FROM demo_image_attributions dia
    JOIN products p ON p.id = dia.product_id
    WHERE p.offer_seed_key IS NOT NULL
  `);
  return {
    importedOfferRows: Number(total ? total.count : 0),
    demoRows: Number(demo ? demo.count : 0),
    publicRows: Number(publicRows.rows && publicRows.rows[0] ? publicRows.rows[0].count : 0),
    imageRows: Number(images ? images.count : 0),
    attributionRows: Number(attributions ? attributions.count : 0),
    expected: records.length,
  };
}

async function main(options = {}) {
  const opts = options && options.sourceDatabase ? options : parseArgs(process.argv.slice(2));
  const sourceDatabase = opts.sourceDatabase;
  const sourceUploads = opts.sourceUploads;
  const apply = Boolean(opts.apply);
  const dryRun = Boolean(opts.dryRun);

  const db = opts.db || createSharedDatabase({ env: process.env });
  if (!db || db.client !== "postgres") {
    throw new Error("POSTGRES_TARGET_REQUIRED: importer requires a PostgreSQL target; SQLite and other clients are not allowed");
  }
  imageStorage.setStorageProvider(opts.storageProvider || null);

  const records = await loadSourceRecords(sourceDatabase, sourceUploads);
  const ownsDb = !opts.db;

  try {
    const precheckResult = await precheck(db, records);

    if (dryRun || !apply) {
      return {
        ...summaryBase(records, db, precheckResult, dryRun, apply),
        mode: dryRun ? "dry-run" : "plan",
      };
    }

    const result = await importRecords(db, records, imageStorage.getStorageProvider());
    const verification = await verifyImport(db, records);
    return {
      mode: "apply",
      targetClient: db.client,
      targetIdentity: db.config ? describeDatabaseConfig(db.config) : { client: db.client },
      sourceProducts: records.length,
      imported: result.imported,
      skipped: result.skipped,
      imagesUploaded: result.imagesUploaded,
      attributionsInserted: result.attributionsInserted,
      verification,
    };
  } catch (error) {
    if (Array.isArray(error.cleanupFailedKeys) && error.cleanupFailedKeys.length > 0) {
      console.error(JSON.stringify({
        error: error.message,
        code: error.code || "IMPORT_FAILED",
        cleanupFailedKeys: error.cleanupFailedKeys,
      }));
    }
    throw error;
  } finally {
    if (ownsDb && typeof db.close === "function") {
      await db.close().catch(() => {});
    }
  }
}

module.exports = {
  SOURCE_ROW_COUNT,
  loadSourceRecords,
  main,
  parseArgs,
  precheck,
  verifyImport,
};

if (require.main === module) {
  main()
    .then((result) => {
      console.log(JSON.stringify(result, null, 2));
    })
    .catch((error) => {
      console.error(error && error.stack ? error.stack : String(error));
      process.exitCode = 1;
    });
}
