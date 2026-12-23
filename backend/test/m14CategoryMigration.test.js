"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");

const migrationPath = path.resolve(
  __dirname,
  "..",
  "postgres",
  "migrations",
  "0013_seed_oilseed_and_plantation_categories.sql"
);

const migrationSql = fs.readFileSync(migrationPath, "utf8");

test("migration 0013 file checks both normalized names and slugs", () => {
  assert.match(migrationSql, /normalized_name = v_normalized_name/);
  assert.match(migrationSql, /slug = v_slug/);
  assert.doesNotMatch(migrationSql, /ON CONFLICT \("normalized_name"\) DO NOTHING/);
});

const realTestUrl =
  process.env.POSTGRES_TEST_DATABASE_URL ||
  (process.env.POSTGRES_INTEGRATION_TESTS === "1" ? process.env.DATABASE_URL : "");

async function withTransaction(callback) {
  const { Pool } = require("pg");
  const pool = new Pool({
    connectionString: String(realTestUrl).trim(),
    ssl: false,
  });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const value = await callback(client);
    await client.query("ROLLBACK");
    return value;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch (_) {
      // Preserve the original error.
    }
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

async function runFullMigrations() {
  const env = { ...process.env };
  env.DATABASE_CLIENT = "postgres";
  env.DATABASE_URL = String(realTestUrl).trim();
  env.DATABASE_SSL = env.DATABASE_SSL || "disable";
  const { runPostgresMigrations } = require("../postgres/migrationRunner");
  await runPostgresMigrations({ env, logger: console });
}

test("migration 0013 clean insertion", { skip: !realTestUrl }, async () => {
  await runFullMigrations();
  await withTransaction(async (client) => {
    await client.query(
      "DELETE FROM product_categories WHERE normalized_name IN ($1, $2) OR slug IN ($3, $4)",
      [
        "oilseeds",
        "plantation & commercial crops",
        "oilseeds",
        "plantation-commercial-crops",
      ]
    );

    await client.query(migrationSql);
    const inserted = await client.query(
      "SELECT normalized_name, slug, name FROM product_categories WHERE normalized_name IN ($1, $2)",
      ["oilseeds", "plantation & commercial crops"]
    );
    assert.equal(inserted.rows.length, 2);

    // Idempotent retry in the same transaction.
    await client.query(migrationSql);
    const retried = await client.query(
      "SELECT normalized_name FROM product_categories WHERE normalized_name IN ($1, $2)",
      ["oilseeds", "plantation & commercial crops"]
    );
    assert.equal(retried.rows.length, 2);
  });
});

test("migration 0013 already-existing correct categories", { skip: !realTestUrl }, async () => {
  await runFullMigrations();
  await withTransaction(async (client) => {
    await client.query(migrationSql);
    const rows = await client.query(
      "SELECT name, normalized_name, slug FROM product_categories WHERE normalized_name IN ($1, $2)",
      ["oilseeds", "plantation & commercial crops"]
    );
    assert.equal(rows.rows.length, 2);
    assert.ok(rows.rows.some((row) => row.slug === "oilseeds"));
    assert.ok(
      rows.rows.some((row) => row.slug === "plantation-commercial-crops")
    );
  });
});

test("migration 0013 conflicting normalized name", { skip: !realTestUrl }, async () => {
  await runFullMigrations();
  await assert.rejects(
    () =>
      withTransaction(async (client) => {
        await client.query(
          "DELETE FROM product_categories WHERE normalized_name IN ($1, $2) OR slug IN ($3, $4)",
          [
            "oilseeds",
            "plantation & commercial crops",
            "oilseeds",
            "plantation-commercial-crops",
          ]
        );
        await client.query(
          "INSERT INTO product_categories (name, normalized_name, slug) VALUES ($1, $2, $3)",
          ["Wrong Oilseeds", "oilseeds", "wrong-oilseeds"]
        );
        await client.query(migrationSql);
      }),
    /Migration 0013 conflict/
  );
});

test("migration 0013 conflicting slug", { skip: !realTestUrl }, async () => {
  await runFullMigrations();
  await assert.rejects(
    () =>
      withTransaction(async (client) => {
        await client.query(
          "DELETE FROM product_categories WHERE normalized_name IN ($1, $2) OR slug IN ($3, $4)",
          [
            "oilseeds",
            "plantation & commercial crops",
            "oilseeds",
            "plantation-commercial-crops",
          ]
        );
        await client.query(
          "INSERT INTO product_categories (name, normalized_name, slug) VALUES ($1, $2, $3)",
          ["Wrong Slug", "wrong-normalized-name", "oilseeds"]
        );
        await client.query(migrationSql);
      }),
    /Migration 0013 conflict/
  );
});

test("migration 0013 mismatched name or slug", { skip: !realTestUrl }, async () => {
  await runFullMigrations();
  await assert.rejects(
    () =>
      withTransaction(async (client) => {
        await client.query(
          "DELETE FROM product_categories WHERE normalized_name IN ($1, $2) OR slug IN ($3, $4)",
          [
            "oilseeds",
            "plantation & commercial crops",
            "oilseeds",
            "plantation-commercial-crops",
          ]
        );
        await client.query(
          "INSERT INTO product_categories (name, normalized_name, slug) VALUES ($1, $2, $3)",
          ["Wrong Name", "oilseeds", "oilseeds"]
        );
        await client.query(migrationSql);
      }),
    /Migration 0013 conflict/
  );
});

test("migration 0013 idempotent retry", { skip: !realTestUrl }, async () => {
  await runFullMigrations();
  await withTransaction(async (client) => {
    await client.query(migrationSql);
    await client.query(migrationSql);
    const rows = await client.query(
      "SELECT COUNT(*)::int AS count FROM product_categories WHERE normalized_name IN ($1, $2)",
      ["oilseeds", "plantation & commercial crops"]
    );
    assert.equal(rows.rows[0].count, 2);
  });
});
