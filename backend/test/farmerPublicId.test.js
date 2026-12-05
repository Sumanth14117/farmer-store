const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-public-id-"));
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "phase3-public-id-isolated-test-secret-never-use-in-production-123";
process.env.DB_FILE = path.join(root, "test.sqlite");
process.env.UPLOAD_DIR = path.join(root, "uploads");
process.env.ENV_FILE = path.join(root, "absent.env");

const db = require("../db");
const { createApp } = require("../index");
const { run, get, all } = require("../sqlite");
const { normalizeProductSearchText } = require("../productSearch");
const { createRateLimiter } = require("../middleware");
const { createWriteLimiter } = require("../writeLimits");

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const NIL_UUID = "00000000-0000-0000-0000-000000000000";
const UUID_V1 = "f47ac10b-58cc-1372-a567-0e02b2c3d479";

let server;
let base;
let categoryId;
const fixtures = {};

async function request(url, { token, method = "GET", body } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(`${base}${url}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = response.status === 204 ? null : await response.json();
  return { response, data };
}

async function makeFarmer({
  label,
  farmName,
  status = "approved",
  consent = 1,
  role = "farmer",
  userStatus = "active",
  directoryConsent = consent,
  email = `public-id-${crypto.randomUUID()}@example.test`,
} = {}) {
  const user = await run(db, "INSERT INTO users(name,email,password,role,status) VALUES(?,?,?,'" + role + "',?)", [
    `${farmName} Owner`, email, "fixture-password-hash", userStatus,
  ]);
  const publicId = crypto.randomUUID();
  await run(db, `INSERT INTO farmer_applications(
    user_id,public_id,status,farm_name,full_name,contact_phone,contact_email,farm_description,farm_address,
    state,district,city_village,pincode,farming_type,primary_crops,farm_size,farm_size_unit,
    years_experience,farming_practices,directory_consent
  ) VALUES(?,?,?,?,?,?,?,?,?,'Karnataka','Mysuru','Mysuru','570001','individual_farmer','Mango',2,'acre',6,'Compost',?)`, [
    user.lastID, publicId, status, farmName, `${farmName} Owner`, "+91 90000 10000",
    email, `${farmName} grows fruit.`, "9 Fixture Lane, Mysuru", directoryConsent,
  ]);
  return { id: user.lastID, publicId, email, label: label || farmName };
}

async function makeProduct(ownerId, {
  name = "PublicId Mango",
  price = 100,
  unit = "kg",
  quantity = 5,
  available = 1,
  approval = "approved",
} = {}) {
  const inserted = await run(db, `INSERT INTO products(
    owner_user_id,name,normalized_name,description,price,price_minor,unit,normalized_unit,
    quantity,available,approval_status,category_id,updated_at
  ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,CURRENT_TIMESTAMP)`, [
    ownerId, name, normalizeProductSearchText(name), "Public identifier fixture listing",
    price, Math.round(price * 100), unit, normalizeProductSearchText(unit),
    quantity, available, approval, categoryId,
  ]);
  return inserted.lastID;
}

before(async () => {
  await db.ready;
  categoryId = (await get(db, "SELECT id FROM product_categories WHERE active=1 AND parent_id IS NULL ORDER BY id LIMIT 1")).id;
  const app = createApp({
    database: db,
    secret: process.env.JWT_SECRET,
    allowedOrigins: ["http://localhost:5173"],
    marketplaceRateLimit: createRateLimiter({ max: 5000, windowMs: 60000 }),
    farmerApplicationWriteLimit: createWriteLimiter({ name: "public id test", max: 200, windowMs: 60000 }),
  });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}/api`;

  fixtures.visible = await makeFarmer({ label: "visible", farmName: "PublicId Visible Farm" });
  fixtures.visibleProduct = await makeProduct(fixtures.visible.id, { name: "Visible PublicId Mango", price: 100 });
  fixtures.pending = await makeFarmer({ label: "pending", farmName: "PublicId Pending Farm", status: "pending" });
  fixtures.rejected = await makeFarmer({ label: "rejected", farmName: "PublicId Rejected Farm", status: "rejected" });
  fixtures.needsChanges = await makeFarmer({ label: "needs_changes", farmName: "PublicId Changes Farm", status: "needs_changes" });
  fixtures.draft = await makeFarmer({ label: "draft", farmName: "PublicId Draft Farm", status: "draft" });
  fixtures.private = await makeFarmer({ label: "private", farmName: "PublicId Private Farm", consent: 0 });
  fixtures.customer = await makeFarmer({ label: "customer", farmName: "PublicId Customer Farm", role: "customer" });
  fixtures.suspended = await makeFarmer({ label: "suspended", farmName: "PublicId Suspended Farm", userStatus: "suspended" });
  for (const hidden of [fixtures.pending, fixtures.rejected, fixtures.needsChanges, fixtures.draft, fixtures.private, fixtures.customer, fixtures.suspended]) {
    await makeProduct(hidden.id, { name: `Hidden ${hidden.label} Produce`, price: 25 });
  }

  fixtures.alpha = await makeFarmer({ label: "alpha", farmName: "PublicId Alpha Farm" });
  fixtures.beta = await makeFarmer({ label: "beta", farmName: "PublicId Beta Farm" });
  fixtures.alphaProduct = await makeProduct(fixtures.alpha.id, { name: "PublicId Compared Tomato", price: 120 });
  fixtures.betaProduct = await makeProduct(fixtures.beta.id, { name: "PublicId Compared Tomato", price: 90 });
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  await db.closeAsync().catch(() => {});
  fs.rmSync(root, { recursive: true, force: true });
});

test("every public identifier is a unique, stable v4 UUID enforced by the database", async () => {
  const rows = await all(db, "SELECT id,public_id FROM farmer_applications ORDER BY id");
  assert.ok(rows.length >= 9);
  for (const row of rows) assert.match(row.public_id, UUID_V4, `application ${row.id} must carry a v4 public identifier`);
  assert.equal(new Set(rows.map((row) => row.public_id)).size, rows.length, "public identifiers must be unique");

  const indexes = await all(db, "PRAGMA index_list(farmer_applications)");
  assert.ok(indexes.some((index) => index.name === "idx_farmer_applications_public_id" && Number(index.unique) === 1), "the unique public identifier index must exist");

  const duplicate = rows[0].public_id;
  await assert.rejects(
    run(db, "INSERT INTO farmer_applications(user_id,public_id,status,farm_name) VALUES(999999,?,'draft','Duplicate')", [duplicate]),
    /UNIQUE|constraint/i,
    "the database must refuse a duplicate public identifier"
  );

  // Stability: repeated reads, a status transition and a repeated migration must not change it.
  const before = await request(`/marketplace/farmers/${fixtures.visible.publicId}`);
  assert.equal(before.response.status, 200);
  assert.equal(before.data.farmer.public_id, fixtures.visible.publicId);
  const again = await request(`/marketplace/farmers/${fixtures.visible.publicId}`);
  assert.deepEqual(again.data, before.data, "repeated reads return an identical payload");

  await run(db, "UPDATE farmer_applications SET status='approved',revision=revision+1 WHERE user_id=?", [fixtures.visible.id]);
  await db.migrateDatabase(db);
  const stable = await get(db, "SELECT public_id FROM farmer_applications WHERE user_id=?", [fixtures.visible.id]);
  assert.equal(stable.public_id, fixtures.visible.publicId, "a status change or repeated migration must preserve the identifier");
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM schema_migrations WHERE version=18")).n, 1);
});

test("an approved farmer is reachable by public identifier and by nothing else", async () => {
  const profile = await request(`/marketplace/farmers/${fixtures.visible.publicId}`);
  assert.equal(profile.response.status, 200, JSON.stringify(profile.data));
  const farmer = profile.data.farmer;
  assert.equal(farmer.public_id, fixtures.visible.publicId);
  assert.equal(farmer.farm_name, "PublicId Visible Farm");
  assert.equal(farmer.city, "Mysuru");
  assert.equal(farmer.product_count, 1);
  assert.ok(farmer.products.some((product) => product.id === fixtures.visibleProduct));
  assert.equal(farmer.distance, null);
  assert.equal(farmer.distance_available, false);

  const listing = await request(`/marketplace/farmers/${fixtures.visible.publicId}/products`);
  assert.equal(listing.response.status, 200, JSON.stringify(listing.data));
  assert.equal(listing.data.farmer.public_id, fixtures.visible.publicId);
  assert.equal(listing.data.total, 1);

  const discovery = await request("/marketplace/farmers?location=Mysuru&limit=50");
  assert.equal(discovery.response.status, 200);
  const card = discovery.data.farmers.find((entry) => entry.farm_name === "PublicId Visible Farm");
  assert.ok(card, "the approved farm must be discoverable");
  assert.equal(card.public_id, fixtures.visible.publicId, "the discovery card links to the public profile");

  // The old sequential identifier is not a public identifier and never resolves.
  const numeric = await request(`/marketplace/farmers/${fixtures.visible.id}`);
  assert.equal(numeric.response.status, 400);
  assert.equal((await request(`/marketplace/farmers/${fixtures.visible.id}/products`)).response.status, 400);
});

test("pending, rejected, private, customer and suspended farms remain inaccessible", async () => {
  const bodies = [];
  for (const hidden of [fixtures.pending, fixtures.rejected, fixtures.needsChanges, fixtures.draft, fixtures.private, fixtures.customer, fixtures.suspended]) {
    const profile = await request(`/marketplace/farmers/${hidden.publicId}`);
    assert.equal(profile.response.status, 404, `${hidden.label} must not be publicly accessible`);
    bodies.push(profile.data);
    assert.equal((await request(`/marketplace/farmers/${hidden.publicId}/products`)).response.status, 404);
  }
  const unknown = await request(`/marketplace/farmers/${crypto.randomUUID()}`);
  assert.equal(unknown.response.status, 404);
  bodies.push(unknown.data);
  for (const body of bodies) assert.deepEqual(body, { error: "Farmer not found" }, "every ineligible or unknown farm answers the same 404");

  const discovery = await request("/marketplace/farmers?location=Mysuru&limit=50");
  const names = discovery.data.farmers.map((entry) => entry.farm_name);
  assert.equal(names.includes("PublicId Pending Farm"), false);
  assert.equal(names.includes("PublicId Rejected Farm"), false);
  assert.equal(names.includes("PublicId Private Farm"), false);
  assert.equal(names.includes("PublicId Customer Farm"), false);
  assert.equal(names.includes("PublicId Suspended Farm"), false);
});

test("no internal identifier appears in public farmer payloads", async () => {
  const profile = await request(`/marketplace/farmers/${fixtures.visible.publicId}`);
  const farmer = profile.data.farmer;
  for (const key of ["id", "farmer_id", "user_id", "application_id", "owner_user_id", "email", "contact_email", "contact_phone", "farm_address", "latitude", "longitude"]) {
    assert.equal(Object.hasOwn(farmer, key), false, `the public profile must not expose ${key}`);
  }
  assert.notEqual(farmer.public_id, String(fixtures.visible.id));

  const listing = await request(`/marketplace/farmers/${fixtures.visible.publicId}/products`);
  assert.deepEqual(Object.keys(listing.data.farmer).sort(), ["farm_name", "public_id"]);
  for (const product of listing.data.products) {
    for (const key of ["owner_user_id", "owner_id", "farmer_id"]) {
      assert.equal(Object.hasOwn(product, key), false, `a public listing must not expose ${key}`);
    }
  }

  const discovery = await request("/marketplace/farmers?location=Mysuru&limit=50");
  const card = discovery.data.farmers.find((entry) => entry.farm_name === "PublicId Visible Farm");
  for (const key of ["id", "farmer_id", "user_id", "owner_user_id"]) {
    assert.equal(Object.hasOwn(card, key), false, `a discovery card must not expose ${key}`);
  }

  // A product detail remains public and still hides the owning account id.
  const detail = await request(`/products/${fixtures.visibleProduct}`);
  assert.equal(detail.response.status, 200);
  assert.equal(JSON.stringify(detail.data).includes("owner_user_id"), false, "a public product payload never names the owning account column");
  assert.equal(JSON.stringify(detail.data).includes("user_id"), false);
});

test("malformed identifiers are rejected and unknown identifiers stay opaque", async () => {
  const malformed = [
    "abc", "1", "0", "-1", "1.5", String(fixtures.visible.id), "9".repeat(20),
    fixtures.visible.publicId.toUpperCase(), NIL_UUID, UUID_V1, `${fixtures.visible.publicId}x`,
    "  ", "%20", "public_id",
  ];
  for (const value of malformed) {
    const encoded = encodeURIComponent(value);
    for (const suffix of ["", "/products"]) {
      const result = await request(`/marketplace/farmers/${encoded}${suffix}`);
      assert.equal(result.response.status, 400, `${JSON.stringify(value)} must be rejected`);
    }
  }
  // Well-formed but non-existent v4 UUIDs are indistinguishable from an ineligible farm.
  const unknown = await request(`/marketplace/farmers/${crypto.randomUUID()}`);
  assert.equal(unknown.response.status, 404);
  assert.deepEqual(unknown.data, { error: "Farmer not found" });
  assert.equal((await request(`/marketplace/farmers/${crypto.randomUUID()}/products`)).response.status, 404);
});

test("product ownership and farmer association are unchanged by the identifier change", async () => {
  await makeProduct(fixtures.beta.id, { name: "Beta Only PublicId Guava", price: 40 });
  const listing = await request(`/marketplace/farmers/${fixtures.visible.publicId}/products?availability=all`);
  assert.equal(listing.response.status, 200);
  assert.equal(listing.data.products.every((product) => product.id !== fixtures.betaProduct), true, "another farm's product never appears");
  const owned = await all(db, "SELECT id FROM products WHERE owner_user_id=? AND approval_status='approved'", [fixtures.visible.id]);
  assert.deepEqual(listing.data.products.map((product) => product.id).sort((a, b) => a - b), owned.map((row) => row.id).sort((a, b) => a - b));

  const owners = await all(db, "SELECT id,owner_user_id FROM products WHERE id IN (?,?)", [fixtures.alphaProduct, fixtures.betaProduct]);
  assert.equal(owners.find((row) => row.id === fixtures.alphaProduct).owner_user_id, fixtures.alpha.id);
  assert.equal(owners.find((row) => row.id === fixtures.betaProduct).owner_user_id, fixtures.beta.id);
});

test("a client cannot supply or spoof a public identifier", async () => {
  const supplied = crypto.randomUUID();
  const intruder = await signup("PublicId Supplied");
  const rejected = await request("/farmer-applications", {
    method: "POST",
    token: intruder.token,
    body: { public_id: fixtures.visible.publicId },
  });
  assert.equal(rejected.response.status, 400);
  assert.equal(rejected.data.error, "Application contains an unsupported field");

  const applicant = await signup("PublicId Applicant");
  const token = applicant.token;
  const created = await request("/farmer-applications", {
    method: "POST",
    token,
    body: {
      farm_name: "PublicId Applicant Farm", full_name: "PublicId Applicant", contact_phone: "+91 90000 20000",
      farm_description: "Applicant fixture farm.", farm_address: "1 Applicant Lane", state: "Karnataka",
      district: "Mysuru", city_village: "Mysuru", pincode: "570001", farming_type: "individual_farmer",
      primary_crops: "Mango", farm_size: 1.5, farm_size_unit: "acre", years_experience: 3,
      farming_practices: "Compost", directory_consent: false,
    },
  });
  assert.equal(created.response.status, 201, JSON.stringify(created.data));
  assert.match(created.data.application.public_id, UUID_V4, "the server must mint the identifier");
  assert.notEqual(created.data.application.public_id, supplied);

  const patched = await request("/farmer-applications/me", {
    method: "PATCH",
    token,
    body: { public_id: fixtures.visible.publicId },
  });
  assert.equal(patched.response.status, 400);
  assert.equal(patched.data.error, "Application contains an unsupported field");
  const stored = await get(db, "SELECT public_id FROM farmer_applications WHERE user_id=?", [applicant.id]);
  assert.equal(stored.public_id, created.data.application.public_id, "an unsupported field never changes the stored identifier");
});

test("directory visibility changes take effect for the same public identifier", async () => {
  const account = await signup("PublicId Consent");
  const token = account.token;
  const userId = account.id;
  await run(db, "UPDATE users SET role='farmer' WHERE id=?", [userId]);
  const publicId = crypto.randomUUID();
  await run(db, `INSERT INTO farmer_applications(user_id,public_id,status,farm_name,full_name,contact_phone,farm_description,farm_address,state,district,city_village,pincode,farming_type,primary_crops,farm_size,farm_size_unit,years_experience,farming_practices,directory_consent)
    VALUES(?,?,'approved','PublicId Consent Farm','PublicId Consent','+91 90000 30000','Consent fixture.','2 Consent Lane','Karnataka','Mysuru','Mysuru','570001','individual_farmer','Mango',1,'acre',2,'Compost',1)`, [userId, publicId]);
  await makeProduct(userId, { name: "Consent PublicId Pumpkin", price: 35 });

  assert.equal((await request(`/marketplace/farmers/${publicId}`)).response.status, 200);

  const off = await request("/farmer-applications/me/directory-visibility", { method: "PATCH", token, body: { directory_consent: false } });
  assert.equal(off.response.status, 200, JSON.stringify(off.data));
  assert.equal((await request(`/marketplace/farmers/${publicId}`)).response.status, 404);
  const hidden = await request("/marketplace/farmers?location=Mysuru&limit=50");
  assert.equal(hidden.data.farmers.some((entry) => entry.farm_name === "PublicId Consent Farm"), false);

  const on = await request("/farmer-applications/me/directory-visibility", { method: "PATCH", token, body: { directory_consent: true } });
  assert.equal(on.response.status, 200, JSON.stringify(on.data));
  assert.equal((await request(`/marketplace/farmers/${publicId}`)).response.status, 200);
});

test("price comparison and product offers carry the opaque farm identifier", async () => {
  const comparison = await request("/marketplace/price-comparison?q=PublicId%20Compared%20Tomato");
  assert.equal(comparison.response.status, 200, JSON.stringify(comparison.data));
  const group = comparison.data.groups.find((entry) => entry.name === "PublicId Compared Tomato");
  assert.ok(group, "both farms must share one comparison group");
  assert.equal(group.offers.length, 2);

  const expected = new Map([
    ["PublicId Alpha Farm", fixtures.alpha.publicId],
    ["PublicId Beta Farm", fixtures.beta.publicId],
  ]);
  for (const offer of group.offers) {
    assert.match(offer.farmer_public_id, UUID_V4);
    assert.equal(offer.farmer_public_id, expected.get(offer.farmer_name));
    assert.equal(Object.hasOwn(offer, "farmer_id"), false);
    assert.equal(Object.hasOwn(offer, "user_id"), false);
    assert.equal(Object.hasOwn(offer, "owner_user_id"), false);
    // Existing offer fields remain intact.
    for (const key of ["product_id", "name", "price", "unit", "base_unit", "price_per_base_unit", "normalized", "quantity", "available", "availability", "category", "farmer_name", "image", "is_cheapest", "price_rank"]) {
      assert.equal(Object.hasOwn(offer, key), true, `offer must keep ${key}`);
    }
  }
  assert.equal(group.offers[0].farmer_name, "PublicId Beta Farm", "the cheaper offer still sorts first");
  assert.equal(group.offers[0].is_cheapest, true);

  const offers = await request(`/marketplace/products/${fixtures.betaProduct}/offers`);
  assert.equal(offers.response.status, 200, JSON.stringify(offers.data));
  assert.equal(offers.data.offers.length, 2);
  for (const offer of offers.data.offers) {
    assert.equal(offer.farmer_public_id, expected.get(offer.farmer_name));
  }
  assert.equal(JSON.stringify(offers.data).includes("owner_user_id"), false);
  assert.equal(JSON.stringify(comparison.data).includes("owner_user_id"), false);
});

test("the public read surface performs no writes and the database stays consistent", async () => {
  const snapshot = () => get(db, "SELECT public_id,status,directory_consent,updated_at FROM farmer_applications WHERE user_id=?", [fixtures.visible.id]);
  const before = await snapshot();
  await request(`/marketplace/farmers/${fixtures.visible.publicId}`);
  await request(`/marketplace/farmers/${fixtures.visible.publicId}/products?availability=all`);
  await request("/marketplace/farmers?location=Mysuru&limit=50");
  await request("/marketplace/price-comparison?q=PublicId%20Compared%20Tomato");
  assert.deepEqual(await snapshot(), before, "public reads must not modify the farmer application");

  assert.equal((await get(db, "PRAGMA integrity_check")).integrity_check, "ok");
  assert.deepEqual(await all(db, "PRAGMA foreign_key_check"), []);
  assert.equal((await all(db, "SELECT public_id FROM farmer_applications")).filter((row) => row.public_id === null).length, 0);
});

async function signup(name) {
  const result = await request("/auth/signup", {
    method: "POST",
    body: { name, email: `public-id-${crypto.randomUUID()}@example.test`, password: "public-id-test-password-123" },
  });
  assert.equal(result.response.status, 201, JSON.stringify(result.data));
  return { token: result.data.accessToken, id: result.data.user.id };
}
