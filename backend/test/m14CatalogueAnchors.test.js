"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { normalizeCategoryName } = require("../catalogueSchema");
const anchors = require("../scripts/create-m14-catalogue-anchors.cjs");

const REQUIRED_PRODUCT_COLUMNS = [
  "id", "name", "description", "price", "image", "location", "created_at",
  "owner_user_id", "category_id", "price_minor", "unit", "quantity", "available",
  "approval_status", "primary_image_id", "moderation_reason", "reviewed_by",
  "reviewed_at", "updated_at", "archived_at", "normalized_name",
  "normalized_unit", "attributes_json", "primary_external_image_id",
  "reserved_quantity", "auto_sold_out", "catalogue_seed_key",
  "catalogue_product_id", "offer_seed_key", "is_demo",
];
const REQUIRED_CATEGORY_COLUMNS = [
  "id", "name", "normalized_name", "active", "slug",
];

function clone(value) {
  return structuredClone(value);
}

function createFakePostgresDb(categories) {
  const state = {
    categories: clone(categories),
    products: [],
  };

  function runQuery(sql, params = []) {
    const normalized = String(sql).replace(/\s+/g, " ").trim();

    if (/^SELECT column_name/i.test(normalized)) {
      const table = params[0];
      const columns = table === "products"
        ? REQUIRED_PRODUCT_COLUMNS
        : REQUIRED_CATEGORY_COLUMNS;
      return columns.map((column) => ({ column_name: column }));
    }

    if (/^SELECT id, normalized_name, active FROM product_categories$/i.test(normalized)) {
      return clone(state.categories.map((row) => ({
        id: row.id,
        normalized_name: row.normalized_name,
        active: row.active,
      })));
    }

    const existingMatch = normalized.match(
      /^SELECT .* FROM products WHERE catalogue_seed_key = \$1$/i
    );
    if (existingMatch) {
      const row = state.products.find(
        (item) => item.catalogue_seed_key === params[0]
      );
      return row ? [clone(row)] : [];
    }

    if (/^SELECT catalogue_seed_key FROM products WHERE catalogue_seed_key = ANY/i.test(normalized)) {
      const keys = Array.isArray(params[0]) ? params[0] : [];
      return state.products
        .filter((item) => keys.includes(item.catalogue_seed_key))
        .map((item) => ({ catalogue_seed_key: item.catalogue_seed_key }));
    }

    return [];
  }

  function runMutation(sql, params = []) {
    const normalized = String(sql).replace(/\s+/g, " ").trim();

    const insertMatch = normalized.match(/^INSERT INTO products \(/i);
    if (insertMatch) {
      const id = state.products.length + 1;
      state.products.push({
        id,
        name: params[0],
        description: params[1],
        price: params[2],
        image: null,
        location: "",
        owner_user_id: null,
        category_id: params[3],
        price_minor: params[4],
        unit: params[5],
        quantity: params[6],
        available: params[7],
        approval_status: params[8],
        attributes_json: params[9],
        normalized_name: params[10],
        normalized_unit: params[11],
        catalogue_seed_key: params[12],
        is_demo: params[13],
        archived_at: null,
        reserved_quantity: 0,
        auto_sold_out: false,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
      return { rowCount: 1, lastId: id, lastID: id };
    }

    return { rowCount: 0, lastId: undefined, lastID: undefined };
  }

  const db = {
    client: "postgres",
    config: {
      client: "postgres",
      postgres: {
        poolMax: 1,
        connectionTimeoutMs: 1,
        idleTimeoutMs: 1,
        ssl: false,
      },
    },
    async query(sql, params = []) {
      return { rows: runQuery(sql, params), rowCount: 0 };
    },
    async queryOne(sql, params = []) {
      const rows = runQuery(sql, params);
      return rows[0] || null;
    },
    async run(sql, params = []) {
      return runMutation(sql, params);
    },
    async transaction(callback) {
      const snapshot = clone(state);
      const tx = {
        client: "postgres",
        query: async (sql, params = []) => ({
          rows: runQuery(sql, params),
          rowCount: 0,
        }),
        queryOne: async (sql, params = []) => runQuery(sql, params)[0] || null,
        run: async (sql, params = []) => runMutation(sql, params),
      };
      try {
        return await callback(tx);
      } catch (error) {
        state.categories = snapshot.categories;
        state.products = snapshot.products;
        throw error;
      }
    },
  };

  return { db, state };
}

function makeCategories() {
  return [
    "Vegetables",
    "Fruits",
    "Grains & Cereals",
    "Pulses & Legumes",
    "Spices & Herbs",
    "Oilseeds",
    "Plantation & Commercial Crops",
    "Other Farm Products",
  ].map((name, index) => ({
    id: index + 1,
    name,
    normalized_name: normalizeCategoryName(name),
    active: true,
    slug: name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""),
  }));
}

test("SQLite target is rejected before dry-run", async () => {
  await assert.rejects(
    () => anchors.main({ db: { client: "sqlite" }, dryRun: true }),
    (error) => error.message.includes("POSTGRES_TARGET_REQUIRED")
  );
});

test("PostgreSQL dry-run is accepted and does not write", async () => {
  const { db, state } = createFakePostgresDb(makeCategories());
  const result = await anchors.main({
    db,
    dryRun: true,
    cataloguePath: anchors.DEFAULT_CATALOGUE_PATH,
  });

  assert.equal(result.dryRun, true);
  assert.equal(result.apply, false);
  assert.equal(result.targetClient, "postgres");
  assert.equal(result.catalogueProducts, 120);
  assert.equal(result.inserted, 0);
  assert.equal(result.alreadyExisting, 0);
  assert.equal(result.wouldInsert, 120);
  assert.equal(state.products.length, 0);
});

test("PostgreSQL apply inserts 120 anchors and is idempotent", async () => {
  const { db, state } = createFakePostgresDb(makeCategories());

  const applied = await anchors.main({
    db,
    apply: true,
    cataloguePath: anchors.DEFAULT_CATALOGUE_PATH,
  });

  assert.equal(applied.apply, true);
  assert.equal(applied.inserted, 120);
  assert.equal(applied.alreadyExisting, 0);
  assert.equal(applied.wouldInsert, 0);
  assert.equal(state.products.length, 120);
  assert.ok(state.products.every((row) => row.owner_user_id === null));
  assert.ok(state.products.every((row) => row.approval_status === "pending"));
  assert.ok(state.products.every((row) => row.available === false));
  assert.ok(state.products.every((row) => row.quantity === 0));
  assert.ok(state.products.every((row) => row.is_demo === false));
  assert.ok(state.products.every((row) => row.catalogue_seed_key.startsWith("m14:")));
  assert.ok(state.products.every((row) => row.price_minor === 1));

  const rerun = await anchors.main({
    db,
    apply: true,
    cataloguePath: anchors.DEFAULT_CATALOGUE_PATH,
  });
  assert.equal(rerun.inserted, 0);
  assert.equal(rerun.alreadyExisting, 120);
  assert.equal(state.products.length, 120);
});

test("conflicting anchor causes a safe failure without partial writes", async () => {
  const { db, state } = createFakePostgresDb(makeCategories());

  state.products.push({
    id: 999,
    name: "Wrong Tomato",
    description: "wrong",
    price: 0.01,
    image: null,
    location: "",
    owner_user_id: 42,
    category_id: 1,
    price_minor: 1,
    unit: "kg",
    quantity: 0,
    available: false,
    approval_status: "pending",
    attributes_json: "{}",
    normalized_name: "tomato",
    normalized_unit: "kg",
    catalogue_seed_key: "m14:tomato",
    is_demo: false,
    archived_at: null,
    reserved_quantity: 0,
    auto_sold_out: false,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  });

  await assert.rejects(
    () => anchors.main({
      db,
      apply: true,
      cataloguePath: anchors.DEFAULT_CATALOGUE_PATH,
    }),
    (error) => error.code === "M14_ANCHOR_CONFLICT"
  );

  assert.equal(state.products.length, 1);
});

const realTestUrl =
  process.env.POSTGRES_TEST_DATABASE_URL ||
  (process.env.POSTGRES_INTEGRATION_TESTS === "1" ? process.env.DATABASE_URL : "");

test(
  "disposable PostgreSQL anchor integration",
  { skip: !realTestUrl },
  async () => {
    const env = { ...process.env };
    env.DATABASE_CLIENT = "postgres";
    env.DATABASE_URL = String(realTestUrl).trim();
    env.DATABASE_SSL = env.DATABASE_SSL || "disable";

    const { runPostgresMigrations } = require("../postgres/migrationRunner");
    await runPostgresMigrations({ env, logger: console });

    const db = anchors.createSharedDatabaseIfNeeded
      ? null
      : null;
    const { createSharedDatabase } = require("../sharedDatabase");
    const sharedDb = createSharedDatabase({ env });

    try {
      const dryRun = await anchors.main({
        db: sharedDb,
        dryRun: true,
        cataloguePath: anchors.DEFAULT_CATALOGUE_PATH,
      });
      assert.equal(dryRun.dryRun, true);
      assert.equal(dryRun.wouldInsert >= 0, true);

      const applied = await anchors.main({
        db: sharedDb,
        apply: true,
        cataloguePath: anchors.DEFAULT_CATALOGUE_PATH,
      });
      assert.equal(applied.inserted + applied.alreadyExisting, 120);

      const rerun = await anchors.main({
        db: sharedDb,
        apply: true,
        cataloguePath: anchors.DEFAULT_CATALOGUE_PATH,
      });
      assert.equal(rerun.inserted, 0);
      assert.equal(rerun.alreadyExisting, 120);
    } finally {
      await sharedDb.close();
    }
  }
);
