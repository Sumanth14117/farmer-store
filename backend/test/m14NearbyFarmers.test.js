"use strict";

// M14 Nearby Farmers regression. Everything runs against a throwaway database under
// backend/data (the demo seeder only accepts paths there) and the directory is removed
// afterwards. The real demo database and the original repository are never touched.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");

const repoRoot = path.resolve(__dirname, "..", "..");
const backendRoot = path.join(repoRoot, "backend");
const dataRoot = path.join(backendRoot, "data");
const root = path.join(dataRoot, `m14-test-${crypto.randomUUID()}`);
fs.mkdirSync(root, { recursive: true });
const seedPath = path.join(root, "farmer-store-demo.sqlite");
const uploadPath = path.join(root, "uploads");
fs.mkdirSync(uploadPath, { recursive: true });

const DELIVERY_KEY = "a".repeat(64);
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "m14-nearby-isolated-test-secret-never-use-in-production-123";
process.env.DB_FILE = seedPath;
process.env.UPLOAD_DIR = uploadPath;
process.env.ENV_FILE = path.join(root, "absent.env");
process.env.DELIVERY_LOCATION_ENCRYPTION_KEY = DELIVERY_KEY;

const db = require("../db");
const { createApp } = require("../index");
const { run, get, all, transaction } = require("../sqlite");
const { FARMERS, DEMO_EMAIL_DOMAIN, offerAssignments } = require("../demo/seedDemoMarketplace");

let appDb;
let server;
let base;
let firstSeed;
let secondSeed;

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
  // dotenv writes informational lines (which may contain braces) to stdout; the seeder
  // prints one JSON object at the end.
  const start = result.stdout.lastIndexOf("{");
  const end = result.stdout.lastIndexOf("}");
  assert.ok(start !== -1 && end > start, result.stdout);
  return JSON.parse(result.stdout.slice(start, end + 1));
}

async function request(url) {
  const response = await fetch(`${base}${url}`);
  const data = await response.json();
  return { response, data };
}

async function insertVisibleProduct(ownerUserId, categoryId, name) {
  await run(appDb, `INSERT INTO products(
    owner_user_id,name,normalized_name,description,price,price_minor,unit,normalized_unit,
    quantity,available,approval_status,archived_at,category_id,updated_at
  ) VALUES(?,?,?,?,?,?,?,?,?,1,'approved',NULL,?,CURRENT_TIMESTAMP)`, [
    ownerUserId, name, name.toLowerCase(), "M14 enforcement fixture listing",
    25, 2500, "kg", "kg", 10, categoryId,
  ]);
}

async function makeFixtureFarmer({ email, farmName, city = "Bengaluru", district = "Bengaluru Urban", pincode = "560001", status = "approved", consent = 1, userStatus = "active" }) {
  const categoryId = (await get(appDb, "SELECT id FROM product_categories WHERE active=1 AND parent_id IS NULL ORDER BY id LIMIT 1")).id;
  const user = await run(appDb, "INSERT INTO users(name,email,password,role,status) VALUES(?,?,?,'farmer',?)", [
    `${farmName} Owner`, email, "fixture-password-hash", userStatus,
  ]);
  await run(appDb, `INSERT INTO farmer_applications(
    user_id,public_id,status,farm_name,full_name,state,district,city_village,pincode,directory_consent
  ) VALUES(?,?,?,?,?,?,?,?,?,?)`, [
    user.lastID, crypto.randomUUID(), status, farmName, `${farmName} Owner`,
    "Karnataka", district, city, pincode, consent,
  ]);
  await insertVisibleProduct(user.lastID, categoryId, `${farmName} Produce`);
  return user.lastID;
}

test.before(async () => {
  await db.ready;
  const categoryId = (await get(db, "SELECT id FROM product_categories WHERE active=1 AND parent_id IS NULL ORDER BY id LIMIT 1")).id;

  // A canonical M13 catalogue is the only prerequisite for the demo seeder. No image is
  // attached, so the seeder skips image copying and leaves the fixture self-contained.
  await transaction(db, async () => {
    for (let index = 0; index < 80; index += 1) {
      const name = index < 10 ? `Popular Product ${index}` : `Catalogue Product ${index}`;
      await run(db, `INSERT INTO products(
        name,description,price,price_minor,unit,quantity,available,approval_status,category_id,
        normalized_name,normalized_unit,attributes_json,catalogue_seed_key,updated_at
      ) VALUES(?,?,?,?,?,100,1,'approved',?,?,?,?,?,CURRENT_TIMESTAMP)`, [
        name, `M14 test catalogue product ${index}`, 10 + index, (10 + index) * 100, "kg",
        categoryId, name.toLowerCase(), "kg", "{}", `m14-test:${index}`,
      ]);
    }
  });
  await db.closeAsync();

  firstSeed = runSeeder();
  secondSeed = runSeeder();

  appDb = db.createDatabase(seedPath);
  await appDb.ready;
  const app = createApp({ database: appDb, secret: process.env.JWT_SECRET, allowedOrigins: ["http://localhost:5173"] });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}/api`;
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (appDb) await appDb.closeAsync().catch(() => {});
  fs.rmSync(root, { recursive: true, force: true });
});

test("M14 seeder preserves the ten farms, adds Bengaluru, and is idempotent", async () => {
  assert.equal(FARMERS.length, 11);
  assert.deepEqual(FARMERS.slice(0, 10).map((farmer) => farmer.name), [
    "Anjali Reddy", "Ravi Kumar", "Meera Patil", "Arjun Singh", "Lakshmi Nair",
    "Suresh Yadav", "Priya Das", "Vikram Patel", "Kavya Menon", "Imran Khan",
  ]);
  assert.deepEqual(FARMERS[10], {
    name: "Nandini Rao",
    farm: "Lalbagh Terrace Farm",
    city: "Bengaluru",
    district: "Bengaluru Urban",
    state: "Karnataka",
    pincode: "560001",
    latitude: 12.9716,
    longitude: 77.5946,
    crops: "Millets, greens, tomatoes",
  });

  const assignments = offerAssignments(Array.from({ length: 80 }, (_, index) => ({ id: index + 1 })));
  assert.equal(assignments.length, 120);
  assert.equal(assignments.filter((assignment) => assignment.farmerIndex === 10).length, 10);
  for (const product of Array.from({ length: 10 }, (_, index) => ({ id: index + 1 }))) {
    assert.equal(assignments.filter((assignment) => assignment.product.id === product.id).length, 5);
  }

  assert.equal(firstSeed.applied, true);
  assert.equal(firstSeed.usersCreated, 11);
  assert.equal(firstSeed.offersCreated, 120);
  assert.equal(firstSeed.farmers, 11);
  assert.equal(firstSeed.offers, 120);
  assert.equal(firstSeed.availableOffers, 120);

  assert.equal(secondSeed.applied, true);
  assert.equal(secondSeed.usersCreated, 0);
  assert.equal(secondSeed.offersCreated, 0);
  assert.equal(secondSeed.offersUpdated, 120);
  assert.equal(secondSeed.farmers, 11);
  assert.equal(secondSeed.offers, 120);

  const demoUsers = await all(appDb, "SELECT id,email,name,role,status,email_verified,is_demo FROM users WHERE is_demo=1 ORDER BY id");
  assert.equal(demoUsers.length, 11);
  assert.equal(new Set(demoUsers.map((user) => user.email)).size, 11);
  for (const user of demoUsers) {
    assert.equal(user.role, "farmer");
    assert.equal(user.status, "active");
    assert.equal(user.email_verified, 1);
    assert.equal(user.is_demo, 1);
    assert.match(user.email, new RegExp(`@${DEMO_EMAIL_DOMAIN.replace(/\./g, "\\.")}$`));
  }
  assert.equal(demoUsers[10].email, `farmer11@${DEMO_EMAIL_DOMAIN}`);
  assert.equal(demoUsers[10].name, "Nandini Rao");

  const applications = await all(appDb, "SELECT user_id,farm_name,state,district,city_village,pincode,status,directory_consent FROM farmer_applications ORDER BY user_id");
  assert.equal(applications.length, 11);
  for (const application of applications) {
    assert.equal(application.status, "approved");
    assert.equal(application.directory_consent, 1);
  }
  const bengaluruApplication = applications[10];
  assert.equal(bengaluruApplication.farm_name, "Lalbagh Terrace Farm");
  assert.equal(bengaluruApplication.state, "Karnataka");
  assert.equal(bengaluruApplication.district, "Bengaluru Urban");
  assert.equal(bengaluruApplication.city_village, "Bengaluru");
  assert.equal(bengaluruApplication.pincode, "560001");

  const duplicateOffers = await all(appDb, `SELECT offer_seed_key,COUNT(*) AS count FROM products
    WHERE offer_seed_key LIKE 'demo-offer:%' GROUP BY offer_seed_key HAVING count>1`);
  assert.deepEqual(duplicateOffers, []);

  const bengaluruOffers = await all(appDb, `SELECT p.*,a.city_village,a.state FROM products p
    JOIN farmer_applications a ON a.user_id=p.owner_user_id
    WHERE p.owner_user_id=? ORDER BY p.id`, [demoUsers[10].id]);
  assert.equal(bengaluruOffers.length, 10);
  for (const offer of bengaluruOffers) {
    assert.ok(offer.price_minor > 0, "offer price must be positive");
    assert.ok(offer.quantity > 0, "offer stock must be positive");
    assert.equal(offer.available, 1);
    assert.equal(offer.approval_status, "approved");
    assert.ok(offer.catalogue_product_id, "offer must link to a canonical catalogue product");
    assert.equal(offer.location, "Bengaluru, Karnataka");
  }
});

test("Bengaluru, the Bangalore alias and PIN 560001 return the new farm", async () => {
  const bengaluru = await request("/marketplace/farmers?location=Bengaluru");
  assert.equal(bengaluru.response.status, 200, JSON.stringify(bengaluru.data));
  assert.equal(bengaluru.data.total, 1);
  assert.equal(bengaluru.data.farmers[0].farm_name, "Lalbagh Terrace Farm");
  assert.equal(bengaluru.data.farmers[0].city, "Bengaluru");
  assert.equal(bengaluru.data.farmers[0].proximity.match, "city");

  const bangalore = await request("/marketplace/farmers?location=Bangalore");
  assert.equal(bangalore.response.status, 200, JSON.stringify(bangalore.data));
  assert.equal(bangalore.data.total, 1);
  assert.equal(bangalore.data.farmers[0].farm_name, "Lalbagh Terrace Farm");
  assert.equal(bangalore.data.farmers[0].city, "Bengaluru");
  assert.equal(bangalore.data.farmers[0].proximity.match, "city");

  const lowerCaseAlias = await request("/marketplace/farmers?location=bangalore");
  assert.equal(lowerCaseAlias.data.total, 1);
  assert.equal(lowerCaseAlias.data.farmers[0].public_id, bangalore.data.farmers[0].public_id);

  const pin = await request("/marketplace/farmers?location=560001");
  assert.equal(pin.response.status, 200, JSON.stringify(pin.data));
  assert.equal(pin.data.total, 1);
  assert.equal(pin.data.farmers[0].farm_name, "Lalbagh Terrace Farm");
  assert.equal(pin.data.farmers[0].proximity.match, "pincode");

  // Every demo farmer lists 560001 as delivery coverage, but only the Bengaluru farm has
  // it as its application PIN. Discovery must use the application, never delivery coverage.
  const coverage = await all(appDb, `SELECT farmer_user_id FROM farmer_delivery_pincodes WHERE pin_code='560001' ORDER BY farmer_user_id`);
  assert.equal(coverage.length, 11);
  const applicationPins = await all(appDb, "SELECT user_id FROM farmer_applications WHERE pincode='560001'");
  assert.equal(applicationPins.length, 1);
  assert.equal(applicationPins[0].user_id, coverage[coverage.length - 1].farmer_user_id);
});

test("existing Mandya and Karnataka discovery still works", async () => {
  const karnataka = await request("/marketplace/farmers?location=Karnataka");
  assert.equal(karnataka.response.status, 200, JSON.stringify(karnataka.data));
  assert.equal(karnataka.data.total, 2);
  assert.deepEqual(karnataka.data.farmers.map((farmer) => farmer.farm_name).sort(), [
    "Cauvery Farm Collective", "Lalbagh Terrace Farm",
  ]);
  assert.equal(karnataka.data.farmers.every((farmer) => farmer.proximity.match === "state"), true);

  const mandya = await request("/marketplace/farmers?location=Mandya");
  assert.equal(mandya.response.status, 200, JSON.stringify(mandya.data));
  assert.equal(mandya.data.total, 1);
  assert.equal(mandya.data.farmers[0].farm_name, "Cauvery Farm Collective");
  assert.equal(mandya.data.farmers[0].proximity.match, "city");

  const mandyaPin = await request("/marketplace/farmers?location=571401");
  assert.equal(mandyaPin.response.status, 200, JSON.stringify(mandyaPin.data));
  assert.equal(mandyaPin.data.total, 1);
  assert.equal(mandyaPin.data.farmers[0].farm_name, "Cauvery Farm Collective");
  assert.equal(mandyaPin.data.farmers[0].proximity.match, "pincode");
});

test("directory consent and approval still gate alias discovery", async () => {
  const name = "Alias Consent Farm";
  const userId = await makeFixtureFarmer({
    email: "alias-consent-m14@example.test", farmName: name, status: "approved", consent: 0,
  });

  const hiddenByConsent = await request("/marketplace/farmers?location=Bangalore");
  assert.equal(hiddenByConsent.data.total, 1, "a farm without directory consent must stay hidden");

  await run(appDb, "UPDATE farmer_applications SET directory_consent=1 WHERE user_id=?", [userId]);
  const visible = await request("/marketplace/farmers?location=Bangalore");
  assert.equal(visible.data.total, 2);
  assert.equal(visible.data.farmers.some((farmer) => farmer.farm_name === name && farmer.proximity.match === "city"), true);

  const pendingId = await makeFixtureFarmer({
    email: "alias-pending-m14@example.test", farmName: "Alias Pending Farm", status: "pending", consent: 1,
  });
  const suspendedId = await makeFixtureFarmer({
    email: "alias-suspended-m14@example.test", farmName: "Alias Suspended Farm", status: "approved", consent: 1, userStatus: "suspended",
  });

  for (const location of ["Bengaluru", "Bangalore", "560001"]) {
    const result = await request(`/marketplace/farmers?location=${encodeURIComponent(location)}`);
    assert.equal(result.response.status, 200, JSON.stringify(result.data));
    const names = result.data.farmers.map((farmer) => farmer.farm_name);
    assert.equal(names.includes("Alias Pending Farm"), false, "pending applications must stay hidden");
    assert.equal(names.includes("Alias Suspended Farm"), false, "suspended accounts must stay hidden");
  }

  for (const userIdToCheck of [pendingId, suspendedId]) {
    const row = await get(appDb, "SELECT a.status,u.status AS user_status,a.directory_consent FROM farmer_applications a JOIN users u ON u.id=a.user_id WHERE a.user_id=?", [userIdToCheck]);
    assert.ok(row);
    assert.equal(row.status === "approved" && row.user_status === "active" && row.directory_consent === 1, false);
  }
});
