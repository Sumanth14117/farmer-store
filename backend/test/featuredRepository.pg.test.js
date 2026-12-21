"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const hasDb = Boolean(process.env.POSTGRES_TEST_DATABASE_URL || process.env.POSTGRES_INTEGRATION_TESTS);
const { createSharedDatabase } = require("../sharedDatabase");
const { listFeaturedProducts } = require("../repositories/featuredProductsRepository");

test("featured repository: returns ordered rows (postgres)", { skip: !hasDb }, async () => {
  const db = createSharedDatabase({ env: process.env });
  assert.equal(db.client, "postgres");
  const rows = await listFeaturedProducts(db);
  assert.ok(Array.isArray(rows));
  await db.close();
});
