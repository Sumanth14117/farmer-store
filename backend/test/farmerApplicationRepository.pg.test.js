"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const hasDb = Boolean(process.env.POSTGRES_TEST_DATABASE_URL || process.env.POSTGRES_INTEGRATION_TESTS);
const { createSharedDatabase } = require("../sharedDatabase");
const { loadApplication } = require("../repositories/farmerApplicationRepository");

test("farmer application repository: empty returns null (postgres)", { skip: !hasDb }, async () => {
  const db = createSharedDatabase({ env: process.env });
  assert.equal(db.client, "postgres");
  const res = await loadApplication(db, 999999);
  assert.equal(res, null);
  await db.close();
});
