"use strict";

// Demo seed preservation regression. The demo seeder must never downgrade a
// farmer-approved pickup configuration during an upsert. Everything runs in a
// throwaway directory under backend/data; the real demo database is untouched.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");

const repoRoot = path.resolve(__dirname, "..", "..");
const backendRoot = path.join(repoRoot, "backend");
const dataRoot = path.join(backendRoot, "data");
const root = path.join(dataRoot, `m23-pickup-seed-${crypto.randomUUID()}`);
fs.mkdirSync(root, { recursive: true });
const seedPath = path.join(root, "farmer-store-demo.sqlite");
const uploadPath = path.join(root, "uploads");
fs.mkdirSync(uploadPath, { recursive: true });

const DELIVERY_KEY = "b".repeat(64);
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "m23-pickup-seed-test-secret-never-use-in-production-123";
process.env.DB_FILE = seedPath;
process.env.UPLOAD_DIR = uploadPath;
process.env.ENV_FILE = path.join(root, "absent.env");
process.env.DELIVERY_LOCATION_ENCRYPTION_KEY = DELIVERY_KEY;

const database = require("../db");
const { run, get, transaction } = require("../sqlite");
const { encryptDeliveryPayload, decryptDeliveryPayload } = require("../deliveryLocationCrypto");
const { DEMO_EMAIL_DOMAIN } = require("../demo/seedDemoMarketplace");

function runSeeder() {
  const result = spawnSync(process.execPath, [
    path.join(backendRoot, "demo", "seedDemoMarketplace.js"),
    "--database", seedPath,
    "--uploads", uploadPath,
    "--apply",
  ], {
    cwd: backendRoot,
    encoding: "utf8",
    timeout: 120000,
    env: { ...process.env, DELIVERY_LOCATION_ENCRYPTION_KEY: DELIVERY_KEY },
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const start = result.stdout.lastIndexOf("{");
  const end = result.stdout.lastIndexOf("}");
  assert.ok(start !== -1 && end > start, result.stdout);
  return JSON.parse(result.stdout.slice(start, end + 1));
}

async function demoFarmerProfile(email) {
  const appDb = database.createDatabase(seedPath);
  await appDb.ready;
  return { appDb, userId: (await get(appDb, "SELECT id FROM users WHERE email=? COLLATE NOCASE", [email]))?.id };
}

test("a demo re-seed preserves an existing farmer-approved pickup configuration", async (t) => {
  let openDb = null;
  t.after(async () => {
    if (openDb) await openDb.closeAsync().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  });

  await database.ready;
  const categoryId = (await get(database, "SELECT id FROM product_categories WHERE active=1 AND parent_id IS NULL ORDER BY id LIMIT 1")).id;
  await transaction(database, async () => {
    for (let index = 0; index < 80; index += 1) {
      const name = index < 10 ? `Popular Product ${index}` : `Catalogue Product ${index}`;
      await run(database, `INSERT INTO products(
        name,description,price,price_minor,unit,quantity,available,approval_status,category_id,
        normalized_name,normalized_unit,attributes_json,catalogue_seed_key,updated_at
      ) VALUES(?,?,?,?,?,100,1,'approved',?,?,?,?,?,CURRENT_TIMESTAMP)`, [
        name, `M23 pickup seed catalogue product ${index}`, 10 + index, (10 + index) * 100, "kg",
        categoryId, name.toLowerCase(), "kg", "{}", `m23-pickup-seed:${index}`,
      ]);
    }
  });
  await database.closeAsync();

  const first = runSeeder();
  assert.equal(first.applied, true);

  const farmerEmail = `farmer1@${DEMO_EMAIL_DOMAIN}`;
  const { appDb, userId } = await demoFarmerProfile(farmerEmail);
  openDb = appDb;
  assert.ok(userId);
  const approvedPayload = {
    latitude: 17.0005, longitude: 81.804,
    address: "Existing demo profile address",
    pickupAddress: "Farmer approved collection shed",
    pickupInstructions: "Ring the bell at the gate",
  };
  const encrypted = encryptDeliveryPayload(approvedPayload, { env: process.env, purpose: "farmer-profile" });
  await run(appDb, `UPDATE farmer_delivery_profiles SET pickup_enabled=1,location_payload_ciphertext=?,
    location_payload_nonce=?,location_payload_tag=?,key_version=? WHERE farmer_user_id=?`,
  [encrypted.ciphertext, encrypted.nonce, encrypted.authenticationTag, encrypted.keyVersion, userId]);
  await appDb.closeAsync();
  openDb = null;

  const second = runSeeder();
  assert.equal(second.applied, true);

  const reopened = await demoFarmerProfile(farmerEmail);
  openDb = reopened.appDb;
  const row = await get(reopened.appDb, "SELECT * FROM farmer_delivery_profiles WHERE farmer_user_id=?", [reopened.userId]);
  assert.ok(row);
  assert.equal(row.pickup_enabled, 1);
  const stored = decryptDeliveryPayload({
    keyVersion: row.key_version, nonce: row.location_payload_nonce,
    ciphertext: row.location_payload_ciphertext, authenticationTag: row.location_payload_tag,
  }, { env: process.env, purpose: "farmer-profile" });
  assert.equal(stored.pickupAddress, "Farmer approved collection shed");
  assert.equal(stored.pickupInstructions, "Ring the bell at the gate");
  assert.equal(stored.latitude, 17.0005);
  assert.equal(stored.longitude, 81.804);

  const untouchedUserId = (await get(reopened.appDb, "SELECT id FROM users WHERE email=? COLLATE NOCASE",
    [`farmer2@${DEMO_EMAIL_DOMAIN}`])).id;
  const untouched = await get(reopened.appDb, "SELECT * FROM farmer_delivery_profiles WHERE farmer_user_id=?", [untouchedUserId]);
  assert.equal(untouched.pickup_enabled, 0);
  const untouchedPayload = decryptDeliveryPayload({
    keyVersion: untouched.key_version, nonce: untouched.location_payload_nonce,
    ciphertext: untouched.location_payload_ciphertext, authenticationTag: untouched.location_payload_tag,
  }, { env: process.env, purpose: "farmer-profile" });
  assert.equal(untouchedPayload.pickupAddress, undefined);
  assert.equal(untouchedPayload.pickupInstructions, undefined);
  await reopened.appDb.closeAsync();
  openDb = null;
});
