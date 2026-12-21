"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const hasDb = Boolean(process.env.POSTGRES_TEST_DATABASE_URL || process.env.POSTGRES_INTEGRATION_TESTS);
const { createSharedDatabase } = require("../sharedDatabase");
const { updateDirectoryVisibility } = require("../repositories/farmerApplicationRepository");

test("directory visibility: missing application (postgres)", { skip: !hasDb }, async () => {
  const db = createSharedDatabase({ env: process.env });
  assert.equal(db.client, "postgres");
  const r = await updateDirectoryVisibility(db, { userId: 999999, userRole: "farmer", consent: true });
  assert.equal(r.missing, true);
  await db.close();
});
