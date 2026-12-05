const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-phase3-discovery-"));
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "phase3-discovery-isolated-test-secret-never-use-in-production-123";
process.env.DB_FILE = path.join(root, "test.sqlite");
process.env.UPLOAD_DIR = path.join(root, "uploads");
process.env.ENV_FILE = path.join(root, "absent.env");

const db = require("../db");
const { createApp } = require("../index");
const { run, get, all } = require("../sqlite");
const { normalizeProductSearchText } = require("../productSearch");

let server;
let base;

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

test("Phase 3 approved-farmer discovery, public profiles and farmer product listings", async (t) => {
  await db.ready;
  const categoryId = (await get(db, "SELECT id FROM product_categories WHERE active=1 AND parent_id IS NULL ORDER BY id LIMIT 1")).id;
  const app = createApp({ database: db, secret: process.env.JWT_SECRET, allowedOrigins: ["http://localhost:5173"] });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}/api`;
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await db.closeAsync().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  });

  const secretPhone = "+91 98765 43210";
  const secretEmail = "private-owner-phase3@example.test";
  const secretAddress = "12 Private Farm Lane, behind the temple";

  async function makeFarmer({
    farmName,
    email = `farmer-${Math.random().toString(16).slice(2)}@example.test`,
    status = "approved",
    consent = 1,
    role = "farmer",
    userStatus = "active",
    latitude = null,
    longitude = null,
  }) {
    const user = await run(db, "INSERT INTO users(name,email,password,role,status) VALUES(?,?,?,'" + role + "',?)", [
      `${farmName} Owner`, email, "fixture-password-hash", userStatus,
    ]);
    const publicId = crypto.randomUUID();
    await run(db, `INSERT INTO farmer_applications(
      user_id,public_id,status,farm_name,full_name,contact_phone,contact_email,farm_description,farm_address,
      state,district,city_village,pincode,latitude,longitude,farming_type,primary_crops,
      farm_size,farm_size_unit,years_experience,farming_practices,directory_consent
    ) VALUES(?,?,?,?,?,?,?,?,?,'Karnataka','Mysuru','Mysuru','570001',?,?,'individual_farmer','Mango',2,'acre',6,'Compost and drip irrigation',?)`, [
      user.lastID, publicId, status, farmName, `${farmName} Owner`, secretPhone, secretEmail,
      `${farmName} grows fruit without synthetic pesticides.`, secretAddress, latitude, longitude, consent,
    ]);
    return { id: user.lastID, publicId, email, status, consent };
  }

  async function makeProduct(ownerId, {
    name = "Fixture Mango",
    price = 100,
    unit = "kg",
    quantity = 5,
    available = 1,
    approval = "approved",
    archived = false,
    category = categoryId,
  }) {
    const inserted = await run(db, `INSERT INTO products(
      owner_user_id,name,normalized_name,description,price,price_minor,unit,normalized_unit,
      quantity,available,approval_status,archived_at,category_id,updated_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,CURRENT_TIMESTAMP)`, [
      ownerId, name, normalizeProductSearchText(name), "Phase 3 fixture listing",
      price, Math.round(price * 100), unit, normalizeProductSearchText(unit),
      quantity, available, approval, archived ? new Date().toISOString() : null, category,
    ]);
    return inserted.lastID;
  }

  // --- Public profile of an approved, directory-visible farmer -------------------------------
  const visible = await makeFarmer({ farmName: "Phase3 Visible Farm" });
  const availableId = await makeProduct(visible.id, { name: "Visible Mango", price: 100, unit: "kg" });
  const soldOutId = await makeProduct(visible.id, { name: "Visible Guava", price: 90, unit: "kg", quantity: 0, available: 0 });
  const pendingId = await makeProduct(visible.id, { name: "Visible Pending Papaya", price: 70, approval: "pending" });
  const rejectedId = await makeProduct(visible.id, { name: "Visible Rejected Banana", price: 60, approval: "rejected" });
  const archivedId = await makeProduct(visible.id, { name: "Visible Archived Lime", price: 50, archived: true });
  const gramsId = await makeProduct(visible.id, { name: "Visible Honey", price: 40, unit: "250 g", quantity: 4 });

  const profile = await request(`/marketplace/farmers/${visible.publicId}`);
  assert.equal(profile.response.status, 200, JSON.stringify(profile.data));
  const farmer = profile.data.farmer;
  assert.equal(farmer.public_id, visible.publicId);
  assert.match(farmer.public_id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(farmer.farm_name, "Phase3 Visible Farm");
  assert.equal(farmer.description, "Phase3 Visible Farm grows fruit without synthetic pesticides.");
  assert.equal(farmer.city, "Mysuru");
  assert.equal(farmer.district, "Mysuru");
  assert.equal(farmer.state, "Karnataka");
  assert.equal(farmer.pincode, "570001");
  assert.equal(farmer.location, "Mysuru, Mysuru, Karnataka");
  assert.equal(farmer.farming_type, "individual_farmer");
  assert.equal(farmer.primary_crops, "Mango");
  assert.equal(farmer.farm_size, 2);
  assert.equal(farmer.farm_size_unit, "acre");
  assert.equal(farmer.years_experience, 6);
  assert.equal(farmer.farming_practices, "Compost and drip irrigation");
  assert.equal(farmer.product_count, 2, "only available listings count as current products");
  assert.equal(farmer.listed_product_count, 3, "approved listings include the out-of-stock row");
  assert.equal(farmer.distance, null);
  assert.equal(farmer.distance_available, false);
  assert.deepEqual(farmer.products.map((entry) => entry.id).sort((a, b) => a - b), [availableId, gramsId].sort((a, b) => a - b));

  const grams = farmer.products.find((entry) => entry.id === gramsId);
  assert.equal(grams.price, 40);
  assert.equal(grams.unit, "250 g");
  assert.equal(grams.base_unit, "kg");
  assert.equal(grams.price_per_base_unit, 160, "₹40 for 250 g is ₹160 per kg");
  assert.equal(grams.available, true);
  assert.equal(grams.availability, "available");

  // Privacy: no contact, address, coordinate, credential or personal-name field is exposed.
  const serialized = JSON.stringify(profile.data);
  for (const forbidden of [secretPhone, secretEmail, secretAddress, "+91", "Private Farm Lane"]) {
    assert.equal(serialized.includes(forbidden), false, `profile must not contain ${forbidden}`);
  }
  for (const key of ["id", "farmer_id", "user_id", "email", "password", "token", "contact_phone", "contact_email", "farm_address", "latitude", "longitude", "full_name", "account_name"]) {
    assert.equal(Object.hasOwn(farmer, key), false, `profile must not expose ${key}`);
  }
  assert.equal(/password|bearer|jwt/i.test(serialized), false);

  // --- Farmer product listings and availability filtering ------------------------------------
  const defaultList = await request(`/marketplace/farmers/${visible.publicId}/products`);
  assert.deepEqual(Object.keys(defaultList.data.farmer).sort(), ["farm_name", "public_id"], "a listing header exposes only the public identifier");
  assert.equal(defaultList.response.status, 200, JSON.stringify(defaultList.data));
  assert.equal(defaultList.data.total, 2);
  assert.equal(defaultList.data.availability, "available");
  assert.deepEqual(defaultList.data.products.map((entry) => entry.id).sort((a, b) => a - b), [availableId, gramsId].sort((a, b) => a - b));
  for (const entry of defaultList.data.products) assert.equal(entry.available, true);

  const everything = await request(`/marketplace/farmers/${visible.publicId}/products?availability=all&sort=price_asc`);
  assert.equal(everything.response.status, 200, JSON.stringify(everything.data));
  assert.equal(everything.data.total, 3, "approved listings include the out-of-stock row and nothing else");
  const ids = everything.data.products.map((entry) => entry.id);
  assert.equal(ids.includes(pendingId), false, "pending listings are never disclosed");
  assert.equal(ids.includes(rejectedId), false, "rejected listings are never disclosed");
  assert.equal(ids.includes(archivedId), false, "archived listings are never disclosed");
  assert.deepEqual(ids, [gramsId, soldOutId, availableId], "price_asc orders approved listings by stated price");
  const soldOut = everything.data.products.find((entry) => entry.id === soldOutId);
  assert.equal(soldOut.available, false);
  assert.equal(soldOut.availability, "unavailable");
  assert.equal(soldOut.image, null, "an unavailable listing exposes no image URL that would 404");

  const onlyUnavailable = await request(`/marketplace/farmers/${visible.publicId}/products?availability=unavailable`);
  assert.equal(onlyUnavailable.response.status, 200, JSON.stringify(onlyUnavailable.data));
  assert.deepEqual(onlyUnavailable.data.products.map((entry) => entry.id), [soldOutId]);

  const page = await request(`/marketplace/farmers/${visible.publicId}/products?limit=1&offset=1&sort=name`);
  assert.equal(page.response.status, 200, JSON.stringify(page.data));
  assert.equal(page.data.total, 2);
  assert.equal(page.data.products.length, 1);

  for (const [query, expected] of [
    ["?availability=sometimes", 400],
    ["?sort=popular", 400],
    ["?limit=0", 400],
    ["?limit=51", 400],
    ["?offset=-1", 400],
    ["?latitude=12.9", 400],
    ["?farmer_id=2", 400],
  ]) {
    const invalid = await request(`/marketplace/farmers/${visible.publicId}/products${query}`);
    assert.equal(invalid.response.status, expected, `${query} must be rejected`);
  }
  // The old sequential identifier is not a valid public identifier: it must never resolve.
  const internalUserId = String(visible.id);
  assert.equal((await request(`/marketplace/farmers/${internalUserId}`)).response.status, 400, "a numeric internal id is not a public identifier");
  assert.equal((await request(`/marketplace/farmers/${internalUserId}/products`)).response.status, 400, "a numeric internal id never resolves a listing");
  for (const id of ["0", "-1", "abc", "1.5", "9".repeat(20)]) {
    assert.equal((await request(`/marketplace/farmers/${id}`)).response.status, 400);
    assert.equal((await request(`/marketplace/farmers/${id}/products`)).response.status, 400);
  }
  assert.equal((await request(`/marketplace/farmers/${visible.publicId}?expand=orders`)).response.status, 400);

  // --- Pending, rejected, private, non-farmer and suspended applicants stay hidden -----------
  const pending = await makeFarmer({ farmName: "Phase3 Pending Farm", status: "pending" });
  const rejected = await makeFarmer({ farmName: "Phase3 Rejected Farm", status: "rejected" });
  const privateFarmer = await makeFarmer({ farmName: "Phase3 Private Farm", consent: 0 });
  const customer = await makeFarmer({ farmName: "Phase3 Customer Farm", role: "customer" });
  const suspended = await makeFarmer({ farmName: "Phase3 Suspended Farm", userStatus: "suspended" });
  for (const hidden of [pending, rejected, privateFarmer, customer, suspended]) {
    await makeProduct(hidden.id, { name: `Hidden ${hidden.id} Produce`, price: 25, unit: "kg" });
    const hiddenProfile = await request(`/marketplace/farmers/${hidden.publicId}`);
    assert.equal(hiddenProfile.response.status, 404, `farmer ${hidden.id} profile must not exist publicly`);
    assert.deepEqual(hiddenProfile.data, { error: "Farmer not found" });
    assert.equal((await request(`/marketplace/farmers/${hidden.publicId}/products`)).response.status, 404);
  }
  // A well-formed but unknown public identifier is indistinguishable from a hidden farm.
  const unknownPublicId = crypto.randomUUID();
  assert.equal((await request(`/marketplace/farmers/${unknownPublicId}`)).response.status, 404);
  assert.equal((await request(`/marketplace/farmers/${unknownPublicId}/products`)).response.status, 404);
  // A sequential id is no longer a public identifier at all.
  assert.equal((await request("/marketplace/farmers/999999")).response.status, 400);

  const directory = await request("/marketplace/farmers?location=Mysuru&limit=50");
  assert.equal(directory.response.status, 200, JSON.stringify(directory.data));
  const listedNames = directory.data.farmers.map((entry) => entry.farm_name);
  assert.ok(listedNames.includes("Phase3 Visible Farm"));
  for (const name of ["Phase3 Pending Farm", "Phase3 Rejected Farm", "Phase3 Private Farm", "Phase3 Suspended Farm", "Phase3 Customer Farm"]) {
    assert.equal(listedNames.includes(name), false, `${name} must not be discoverable`);
  }
  const card = directory.data.farmers.find((entry) => entry.farm_name === "Phase3 Visible Farm");
  assert.equal(card.public_id, visible.publicId, "the discovery card links to the public profile");
  assert.equal(Object.hasOwn(card, "farmer_id"), false, "the discovery card never exposes an internal id");
  assert.equal(card.product_count, 2);
  assert.equal(directory.data.distance_available, false);
  assert.equal(JSON.stringify(directory.data).includes(secretPhone), false);
  // Coordinate search stays unsupported: no geometric oracle is introduced here.
  assert.equal((await request("/marketplace/farmers?location=Mysuru&latitude=12.97&longitude=77.59")).response.status, 400);
  assert.equal((await request("/marketplace/farmers?location=Mysuru&sort=distance")).response.status, 400);

  // --- A farm with no currently available products is a valid, empty profile -----------------
  const empty = await makeFarmer({ farmName: "Phase3 Empty Farm" });
  await makeProduct(empty.id, { name: "Empty Farm Sold Out", price: 30, quantity: 0, available: 0 });
  const emptyProfile = await request(`/marketplace/farmers/${empty.publicId}`);
  assert.equal(emptyProfile.response.status, 200, JSON.stringify(emptyProfile.data));
  assert.equal(emptyProfile.data.farmer.product_count, 0);
  assert.equal(emptyProfile.data.farmer.listed_product_count, 1);
  assert.deepEqual(emptyProfile.data.farmer.products, []);
  assert.equal(emptyProfile.data.farmer.farm_name, "Phase3 Empty Farm");
  assert.equal((await request(`/marketplace/farmers/${empty.publicId}/products`)).data.total, 0);

  const bare = await makeFarmer({ farmName: "Phase3 Bare Farm" });
  const bareProfile = await request(`/marketplace/farmers/${bare.publicId}`);
  assert.equal(bareProfile.response.status, 200);
  assert.equal(bareProfile.data.farmer.product_count, 0);
  assert.equal(bareProfile.data.farmer.listed_product_count, 0);
  assert.deepEqual(bareProfile.data.farmer.products, []);

  // --- Authorization and data isolation ------------------------------------------------------
  // The endpoints are public read-only discovery: no token is required, and a caller's identity
  // never widens or changes what is returned.
  const signup = await request("/auth/signup", {
    method: "POST",
    body: { name: "Phase3 Caller Farmer", email: "phase3-caller@example.test", password: "phase3-caller-password-123" },
  });
  assert.equal(signup.response.status, 201, JSON.stringify(signup.data));
  const callerToken = signup.data.accessToken;
  await run(db, "UPDATE users SET role='farmer' WHERE id=?", [signup.data.user.id]);
      await run(db, "INSERT INTO farmer_applications(user_id,public_id,status,farm_name,full_name,state,district,city_village,pincode,directory_consent) VALUES(?,?,'approved','Phase3 Caller Farm','Phase3 Caller','Karnataka','Mysuru','Mysuru','570001',1)", [signup.data.user.id, crypto.randomUUID()]);

  const withToken = await request(`/marketplace/farmers/${visible.publicId}/products?availability=all&sort=price_asc`, { token: callerToken });
  assert.equal(withToken.response.status, 200);
  assert.deepEqual(withToken.data, everything.data, "a caller's identity must not change public listing data");
  const profileWithToken = await request(`/marketplace/farmers/${visible.publicId}`, { token: callerToken });
  assert.deepEqual(profileWithToken.data, profile.data);

  // Only read methods exist on the new routes.
  assert.equal((await request(`/marketplace/farmers/${visible.publicId}`, { method: "POST", token: callerToken, body: {} })).response.status, 404);
  assert.equal((await request(`/marketplace/farmers/${visible.publicId}/products`, { method: "DELETE", token: callerToken })).response.status, 404);

  // No fixture write happened during the reads.
  const untouched = await get(db, "SELECT price_minor,quantity,available,approval_status FROM products WHERE id=?", [availableId]);
  assert.deepEqual({ ...untouched }, { price_minor: 10000, quantity: 5, available: 1, approval_status: "approved" });
  assert.equal((await get(db, "PRAGMA integrity_check")).integrity_check, "ok");
  assert.deepEqual(await all(db, "PRAGMA foreign_key_check"), []);
});
