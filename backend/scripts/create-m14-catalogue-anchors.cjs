"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");

const { createSharedDatabase } = require("../sharedDatabase");
const { describeDatabaseConfig } = require("../databaseConfig");
const { normalizeCategoryName } = require("../catalogueSchema");
const { normalizeProductSearchText } = require("../productSearch");

const DEFAULT_CATALOGUE_PATH = path.resolve(
  __dirname,
  "..",
  "catalogue",
  "m14-products.json"
);
const EXPECTED_PRODUCT_COUNT = 120;
const ANCHOR_SEED_PREFIX = "m14:";

const REQUIRED_PRODUCT_COLUMNS = [
  "id",
  "name",
  "description",
  "price",
  "image",
  "location",
  "created_at",
  "owner_user_id",
  "category_id",
  "price_minor",
  "unit",
  "quantity",
  "available",
  "approval_status",
  "primary_image_id",
  "moderation_reason",
  "reviewed_by",
  "reviewed_at",
  "updated_at",
  "archived_at",
  "normalized_name",
  "normalized_unit",
  "attributes_json",
  "primary_external_image_id",
  "reserved_quantity",
  "auto_sold_out",
  "catalogue_seed_key",
  "catalogue_product_id",
  "offer_seed_key",
  "is_demo",
];

const REQUIRED_CATEGORY_COLUMNS = [
  "id",
  "name",
  "normalized_name",
  "active",
  "slug",
];

function parseArgs(argv) {
  const args = { apply: false, dryRun: false, cataloguePath: DEFAULT_CATALOGUE_PATH };
  for (let index = 0; index < argv.length; index += 1) {
    const option = argv[index];
    if (option === "--apply") {
      args.apply = true;
    } else if (option === "--dry-run") {
      args.dryRun = true;
    } else if (option === "--catalogue") {
      const value = argv[++index];
      if (!value) throw new Error("--catalogue requires a value");
      args.cataloguePath = path.resolve(value);
    } else {
      throw new Error(`Unsupported argument: ${option}`);
    }
  }
  if (args.apply && args.dryRun) {
    throw new Error("Choose either --apply or --dry-run, not both");
  }
  return args;
}

async function loadCatalogue(cataloguePath) {
  const raw = await fs.readFile(cataloguePath, "utf8");
  const products = JSON.parse(raw);
  if (!Array.isArray(products)) {
    throw new Error("Catalogue file must contain an array of products");
  }
  if (products.length !== EXPECTED_PRODUCT_COUNT) {
    throw new Error(
      `Expected ${EXPECTED_PRODUCT_COUNT} catalogue products, found ${products.length}`
    );
  }

  const seenSlugs = new Set();
  const seenKeys = new Set();
  for (const product of products) {
    if (!product || typeof product !== "object" || Array.isArray(product)) {
      throw new Error("Catalogue product entries must be objects");
    }
    if (typeof product.slug !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(product.slug)) {
      throw new Error(`Invalid catalogue slug: ${String(product.slug)}`);
    }
    if (seenSlugs.has(product.slug)) {
      throw new Error(`Duplicate catalogue slug: ${product.slug}`);
    }
    seenSlugs.add(product.slug);

    const seedKey = `${ANCHOR_SEED_PREFIX}${product.slug}`;
    if (seenKeys.has(seedKey)) {
      throw new Error(`Duplicate catalogue seed key: ${seedKey}`);
    }
    seenKeys.add(seedKey);

    if (typeof product.name !== "string" || !product.name.trim()) {
      throw new Error(`Catalogue product ${product.slug} has no name`);
    }
    if (typeof product.description !== "string" || !product.description.trim()) {
      throw new Error(`Catalogue product ${product.slug} has no description`);
    }
    if (typeof product.category !== "string" || !product.category.trim()) {
      throw new Error(`Catalogue product ${product.slug} has no category`);
    }
    if (typeof product.unit !== "string" || !product.unit.trim()) {
      throw new Error(`Catalogue product ${product.slug} has no unit`);
    }
  }
  return products;
}

async function tableColumns(db, tableName) {
  const result = await db.query(
    `SELECT column_name
     FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name = $1`,
    [tableName]
  );
  return new Set((result.rows || []).map((row) => row.column_name));
}

async function validateSchema(db) {
  const productColumns = await tableColumns(db, "products");
  const missingProductColumns = REQUIRED_PRODUCT_COLUMNS.filter(
    (column) => !productColumns.has(column)
  );
  if (missingProductColumns.length > 0) {
    throw new Error(
      `PRODUCTS_SCHEMA_MISSING_COLUMNS: ${missingProductColumns.join(", ")}`
    );
  }

  const categoryColumns = await tableColumns(db, "product_categories");
  const missingCategoryColumns = REQUIRED_CATEGORY_COLUMNS.filter(
    (column) => !categoryColumns.has(column)
  );
  if (missingCategoryColumns.length > 0) {
    throw new Error(
      `PRODUCT_CATEGORIES_SCHEMA_MISSING_COLUMNS: ${missingCategoryColumns.join(", ")}`
    );
  }
}

function canonicalJson(value) {
  if (typeof value === "string") {
    try {
      return canonicalJson(JSON.parse(value));
    } catch {
      return value;
    }
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(canonicalJson);
  }
  const result = {};
  for (const key of Object.keys(value).sort()) {
    result[key] = canonicalJson(value[key]);
  }
  return result;
}

function anchorMatches(existing, expected) {
  const reasons = [];
  if (existing.owner_user_id !== null) reasons.push("owner_user_id is not null");
  if (existing.catalogue_seed_key !== expected.catalogue_seed_key) {
    reasons.push("catalogue_seed_key mismatch");
  }
  if (existing.name !== expected.name) reasons.push("name mismatch");
  if (existing.description !== expected.description) {
    reasons.push("description mismatch");
  }
  if (Number(existing.category_id) !== Number(expected.category_id)) {
    reasons.push("category_id mismatch");
  }
  if (existing.unit !== expected.unit) reasons.push("unit mismatch");
  if (Number(existing.price_minor) !== Number(expected.price_minor)) {
    reasons.push("price_minor mismatch");
  }
  if (Number(existing.price) !== Number(expected.price)) {
    reasons.push("price mismatch");
  }
  if (Number(existing.quantity) !== 0) reasons.push("quantity is not zero");
  if (existing.available !== false) reasons.push("available is not false");
  if (existing.approval_status !== "pending") {
    reasons.push("approval_status is not pending");
  }
  if (existing.is_demo !== false) reasons.push("is_demo is not false");
  if (existing.archived_at !== null) reasons.push("archived_at is not null");
  if (existing.normalized_name !== expected.normalized_name) {
    reasons.push("normalized_name mismatch");
  }
  if (existing.normalized_unit !== expected.normalized_unit) {
    reasons.push("normalized_unit mismatch");
  }
  if (
    JSON.stringify(canonicalJson(existing.attributes_json)) !==
    JSON.stringify(canonicalJson(expected.attributes_json))
  ) {
    reasons.push("attributes_json mismatch");
  }
  return reasons;
}

function summarizeExisting(row) {
  return {
    id: row.id,
    owner_user_id: row.owner_user_id,
    name: row.name,
    category_id: row.category_id,
    unit: row.unit,
    quantity: row.quantity,
    available: row.available,
    approval_status: row.approval_status,
    is_demo: row.is_demo,
    catalogue_seed_key: row.catalogue_seed_key,
  };
}

async function createAnchors(db, products, apply, cataloguePath = DEFAULT_CATALOGUE_PATH) {
  await validateSchema(db);

  const result = await db.transaction(async (tx) => {
    const categoryRows = await tx.query(
      "SELECT id, normalized_name, active FROM product_categories"
    );
    const categories = new Map(
      (categoryRows.rows || []).map((row) => [row.normalized_name, row])
    );

    const expectedRecords = [];
    const conflicts = [];
    const existingKeys = [];

    for (const product of products) {
      const seedKey = `${ANCHOR_SEED_PREFIX}${product.slug}`;
      const normalizedCategoryName = normalizeCategoryName(product.category);
      const category = categories.get(normalizedCategoryName);
      if (!category) {
        throw new Error(`PRODUCTION_CATEGORY_MISSING: ${product.category}`);
      }
      const categoryActive =
        db.client === "postgres" ? category.active === true : Number(category.active) === 1;
      if (!categoryActive) {
        throw new Error(`PRODUCTION_CATEGORY_INACTIVE: ${product.category}`);
      }

      const expected = {
        catalogue_seed_key: seedKey,
        name: product.name,
        description: product.description,
        price: 0.01,
        price_minor: 1,
        unit: product.unit,
        quantity: 0,
        available: false,
        approval_status: "pending",
        attributes_json: JSON.stringify(product.attributes || {}),
        normalized_name: normalizeProductSearchText(product.name),
        normalized_unit: normalizeProductSearchText(product.unit),
        category_id: category.id,
        owner_user_id: null,
        is_demo: false,
        archived_at: null,
      };

      const existing = await tx.queryOne(
        "SELECT id, owner_user_id, catalogue_seed_key, name, description, category_id, " +
          "unit, price, price_minor, quantity, available, approval_status, is_demo, " +
          "archived_at, normalized_name, normalized_unit, attributes_json " +
          "FROM products WHERE catalogue_seed_key = $1",
        [seedKey]
      );

      if (existing) {
        const reasons = anchorMatches(existing, expected);
        if (reasons.length > 0) {
          conflicts.push({
            seedKey,
            reasons,
            existing: summarizeExisting(existing),
          });
        } else {
          existingKeys.push(seedKey);
        }
      } else {
        expectedRecords.push({ seedKey, expected });
      }
    }

    if (conflicts.length > 0) {
      const error = new Error(
        `M14_ANCHOR_CONFLICT: ${conflicts.length} conflicting catalogue anchor(s): ` +
          conflicts.map((item) => item.seedKey).join(", ")
      );
      error.code = "M14_ANCHOR_CONFLICT";
      error.conflicts = conflicts;
      throw error;
    }

    const insertedKeys = [];
    if (apply) {
      for (const record of expectedRecords) {
        const inserted = await tx.run(
          "INSERT INTO products (" +
            "name, description, price, image, location, owner_user_id, category_id, " +
            "price_minor, unit, quantity, available, approval_status, attributes_json, " +
            "normalized_name, normalized_unit, catalogue_seed_key, is_demo, archived_at, " +
            "reserved_quantity, auto_sold_out, updated_at" +
            ") VALUES (" +
            "$1, $2, $3, NULL, '', NULL, $4, $5, $6, $7, $8, $9, $10::jsonb, " +
            "$11, $12, $13, $14, NULL, 0, FALSE, CURRENT_TIMESTAMP" +
            ") RETURNING id",
          [
            record.expected.name,
            record.expected.description,
            record.expected.price,
            record.expected.category_id,
            record.expected.price_minor,
            record.expected.unit,
            record.expected.quantity,
            record.expected.available,
            record.expected.approval_status,
            record.expected.attributes_json,
            record.expected.normalized_name,
            record.expected.normalized_unit,
            record.expected.catalogue_seed_key,
            record.expected.is_demo,
          ]
        );
        const insertedId = inserted.lastId || inserted.lastID;
        if (!insertedId) {
          throw new Error(`ANCHOR_INSERT_FAILED: ${record.seedKey}`);
        }
        insertedKeys.push(record.seedKey);
      }
    }

    return {
      apply,
      insertedKeys: apply ? insertedKeys : [],
      wouldInsertKeys: apply ? [] : expectedRecords.map((record) => record.seedKey),
      existingKeys,
      conflicts: [],
      wouldInsert: expectedRecords.length,
    };
  });

  if (apply) {
    const allKeys = products.map((product) => `${ANCHOR_SEED_PREFIX}${product.slug}`);
    const rows = await db.query(
      "SELECT catalogue_seed_key FROM products WHERE catalogue_seed_key = ANY($1::text[])",
      [allKeys]
    );
    const found = new Set(
      (rows.rows || []).map((row) => row.catalogue_seed_key)
    );
    const missing = allKeys.filter((key) => !found.has(key));
    if (missing.length > 0) {
      throw new Error(
        `ANCHOR_VERIFICATION_FAILED: missing ${missing.length} catalogue anchor(s): ${missing.join(", ")}`
      );
    }
  }

  return {
    dryRun: !apply,
    apply,
    targetClient: db.client,
    targetIdentity: db.config
      ? describeDatabaseConfig(db.config)
      : { client: db.client },
    cataloguePath,
    catalogueProducts: products.length,
    inserted: result.insertedKeys.length,
    insertedKeys: result.insertedKeys,
    alreadyExisting: result.existingKeys.length,
    existingKeys: result.existingKeys,
    conflicting: 0,
    conflictingKeys: [],
    wouldInsert: apply ? 0 : result.wouldInsert,
    wouldInsertKeys: result.wouldInsertKeys,
  };
}

async function main(options = {}) {
  const opts =
    options && (options.cataloguePath || options.db || options.apply || options.dryRun)
      ? options
      : parseArgs(process.argv.slice(2));

  const apply = Boolean(opts.apply);
  const dryRun = Boolean(opts.dryRun);
  const cataloguePath = opts.cataloguePath || DEFAULT_CATALOGUE_PATH;

  const db = opts.db || createSharedDatabase({ env: process.env });
  if (!db || db.client !== "postgres") {
    throw new Error(
      "POSTGRES_TARGET_REQUIRED: M14 catalogue anchor creation requires DATABASE_CLIENT=postgres"
    );
  }

  const ownsDb = !opts.db;
  const products = await loadCatalogue(cataloguePath);

  try {
    return await createAnchors(db, products, apply, cataloguePath);
  } finally {
    if (ownsDb && typeof db.close === "function") {
      await db.close().catch(() => {});
    }
  }
}

module.exports = {
  ANCHOR_SEED_PREFIX,
  DEFAULT_CATALOGUE_PATH,
  EXPECTED_PRODUCT_COUNT,
  loadCatalogue,
  parseArgs,
  createAnchors,
  main,
  validateSchema: (db) => validateSchema(db),
};

if (require.main === module) {
  main()
    .then((result) => {
      console.log(JSON.stringify(result, null, 2));
    })
    .catch((error) => {
      const output = {
        error: error && error.message ? error.message : String(error),
        code: error && error.code ? error.code : "M14_ANCHOR_FAILED",
      };
      if (Array.isArray(error && error.conflicts)) {
        output.conflicts = error.conflicts;
      }
      console.error(JSON.stringify(output, null, 2));
      process.exitCode = 1;
    });
}
