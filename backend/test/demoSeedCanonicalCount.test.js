const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-demo-seed-count-"));
process.env.NODE_ENV = "test";
process.env.DB_FILE = path.join(root, "seed-count.sqlite");
process.env.UPLOAD_DIR = path.join(root, "uploads");
process.env.ENV_FILE = path.join(root, "absent.env");
process.env.JWT_SECRET = "demo-seed-count-test-secret-never-use-in-production-123";
process.env.AUTH_RATE_LIMIT_MAX = "1000";
process.env.DELIVERY_LOCATION_ENCRYPTION_KEY = "0".repeat(64);

const db = require("../db");
const { all, run } = require("../sqlite");
const { seedDemoMarketplace } = require("../demo/seedDemoMarketplace");

async function insertCanonical(count) {
  for (let i = 0; i < count; i += 1) {
    await run(db, "INSERT INTO products (name, normalized_name, owner_user_id, catalogue_seed_key, price, quantity, available, approval_status) VALUES (?,?,?,?,?,?,?,?)",
      [`Canonical ${i}`, `canonical-${i}`, null, `m14:canonical-${i}`, 10, 1, 1, "approved"]);
  }
}

test("seedDemoMarketplace rejects 79 canonical products", async () => {
  await db.ready;
  await insertCanonical(79);
  await assert.rejects(
    seedDemoMarketplace({ database: process.env.DB_FILE, uploads: process.env.UPLOAD_DIR, apply: false, env: process.env }),
    /Expected exactly 80 imported canonical catalogue products/
  );
});

