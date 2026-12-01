const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-m5-"));
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "m5-isolated-test-secret-never-use-in-production-123";
process.env.DB_FILE = path.join(root, "test.sqlite");
process.env.UPLOAD_DIR = path.join(root, "uploads");
process.env.ENV_FILE = path.join(root, "absent.env");

const db = require("../db");
const { createApp } = require("../index");
const { run, get, all } = require("../sqlite");
const { parseDiscoveryQuery, normalizeText, normalizeUnit, collapseWhitespace } = require("../marketplaceRoutes");

let server, base;
const PASSWORD = "m5-test-password-123";
let defaultCategoryId;

async function request(url, { token, method = "GET", body, headers = {} } = {}) {
  const requestHeaders = { ...headers };
  if (token) requestHeaders.Authorization = `Bearer ${token}`;
  if (body !== undefined) requestHeaders["Content-Type"] = "application/json";
  const response = await fetch(`${base}${url}`, { method, headers: requestHeaders, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = response.status === 204 ? null : await response.json();
  return { response, data };
}
async function signup(name, email) {
  const result = await request("/auth/signup", { method: "POST", body: { name, email, password: PASSWORD } });
  assert.equal(result.response.status, 201, JSON.stringify(result.data));
  return result.data;
}

test("M5.2 locality-only discovery validation and normalization helpers", () => {
  assert.equal(parseDiscoveryQuery({}).error, "Enter a city, locality or six-digit PIN code");
  assert.match(parseDiscoveryQuery({ location: "M" }).error, /at least two characters/i);
  assert.match(parseDiscoveryQuery({ location: "12345" }).error, /six-digit PIN/i);
  assert.match(parseDiscoveryQuery({ location: "1".repeat(101) }).error, /100 characters/i);
  assert.match(parseDiscoveryQuery({ location: "  Mysuru" }).error, /extra spaces/i);
  assert.match(parseDiscoveryQuery({ location: "Mysuru", latitude: "12.9" }).error, /Coordinate and distance search/i);
  assert.match(parseDiscoveryQuery({ location: "Mysuru", latitude: "91", longitude: "76" }).error, /Coordinate and distance search/i);
  assert.match(parseDiscoveryQuery({ location: "Mysuru", longitude: "76" }).error, /Coordinate and distance search/i);
  assert.match(parseDiscoveryQuery({ location: "Mysuru", sort: "distance" }).error, /Invalid sort option/i);
  assert.match(parseDiscoveryQuery({ location: "Mysuru", maxDistanceKm: "10" }).error, /Coordinate and distance search/i);
  assert.match(parseDiscoveryQuery({ location: "Mysuru", maxDistanceBand: "1_5_km" }).error, /Coordinate and distance search/i);
  assert.match(parseDiscoveryQuery({ location: "Mysuru", limit: "51" }).error, /limit/i);
  assert.match(parseDiscoveryQuery({ location: "Mysuru", sort: "price" }).error, /Invalid sort/i);
  assert.match(parseDiscoveryQuery({ location: "Mysuru", foo: "bar" }).error, /Unsupported discovery parameter/i);

  const parsed = parseDiscoveryQuery({ location: "Mysuru" });
  assert.equal(parsed.error, undefined);
  assert.equal(parsed.value.sort, "proximity");
  assert.equal(parsed.value.isPin, false);
  assert.equal(parseDiscoveryQuery({ location: "570001" }).value.isPin, true);
  assert.equal(normalizeUnit("  KG "), "kg");
  assert.equal(collapseWhitespace("  Synthetic   Tomato "), "Synthetic Tomato");
  assert.equal(normalizeText("Ｔｏｍａｔｏ"), "tomato");
  assert.equal(normalizeText("Synthetic  Tomato"), "synthetic tomato");
  assert.equal(normalizeText("  Mysuru  "), "mysuru");
});

test("M5.2 Unicode place validation accepts Indian scripts and rejects unsafe input", () => {
  for (const location of ["Bengaluru", "ಬೆಂಗಳೂರು", "मैसूरु", "மைசூரு", "హైదరాబాద్", "Mysuru ಬೆಂಗಳೂರು", "570001"]) {
    assert.equal(parseDiscoveryQuery({ location }).error, undefined, `${location} should be accepted`);
  }
  assert.match(parseDiscoveryQuery({ location: "12345" }).error, /six-digit PIN/i);
  assert.match(parseDiscoveryQuery({ location: "1234567" }).error, /six-digit PIN/i);
  assert.match(parseDiscoveryQuery({ location: "Mysuru\u0000Bad" }).error, /control characters/i);
  assert.match(parseDiscoveryQuery({ location: "x".repeat(101) }).error, /100 characters/i);
  assert.match(parseDiscoveryQuery({ location: "12345!" }).error, /six-digit PIN/i);
});

test("M5.2 locality discovery, consent, comparison and visibility", async (t) => {
  await db.ready;
  defaultCategoryId = (await get(db, "SELECT id FROM product_categories WHERE active=1 AND parent_id IS NULL ORDER BY id LIMIT 1")).id;
  const app = createApp({ database: db, secret: process.env.JWT_SECRET, allowedOrigins: ["http://localhost:5173"] });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}/api`;
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await db.closeAsync().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  });

  const customer = await signup("M5 Customer", "customer-m5@example.test");
  const admin = await signup("M5 Admin", "admin-m5@example.test");
  const f1 = await signup("Farmer One", "f1-m5@example.test");
  const f2 = await signup("Farmer Two", "f2-m5@example.test");
  const f3 = await signup("Farmer Three", "f3-m5@example.test");
  const f4 = await signup("Farmer Pending", "f4-m5@example.test");
  const f5 = await signup("Farmer Suspended", "f5-m5@example.test");
  const f6 = await signup("Farmer Pending Product", "f6-m5@example.test");
  const f7 = await signup("Farmer Without Consent", "f7-m5@example.test");
  await run(db, "UPDATE users SET role='farmer' WHERE id IN (?,?,?,?,?,?,?)", [f1.user.id, f2.user.id, f3.user.id, f4.user.id, f5.user.id, f6.user.id, f7.user.id]);
  await run(db, "UPDATE users SET role='admin',is_admin=1 WHERE id=?", [admin.user.id]);

  const insertApplication = (user, farm, location, status = "approved", coordinates = null, consent = 1) => run(db,
    "INSERT INTO farmer_applications(user_id,status,farm_name,full_name,state,district,city_village,pincode,latitude,longitude,directory_consent) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
    [user.user.id, status, farm, user.user.name, location.state, location.district, location.city, location.pincode, coordinates?.[0] ?? null, coordinates?.[1] ?? null, consent]);
  await insertApplication(f1, "Green Valley Farm", { state: "Karnataka", district: "Bengaluru Urban", city: "Bengaluru", pincode: "560001" }, "approved", [12.9716, 77.5946]);
  await insertApplication(f2, "River Farm", { state: "Karnataka", district: "Mysuru", city: "Mysuru", pincode: "570001" }, "approved", [12.2958, 76.6394]);
  await insertApplication(f3, "Hill Farm", { state: "Karnataka", district: "Mysuru", city: "Mysuru", pincode: "570001" }, "approved", null);
  await insertApplication(f4, "Pending Farm", { state: "Karnataka", district: "Mysuru", city: "Mysuru", pincode: "570001" }, "pending", [12.3, 76.64]);
  await insertApplication(f5, "Suspended Farm", { state: "Karnataka", district: "Mysuru", city: "Mysuru", pincode: "570001" }, "approved", [12.31, 76.65]);
  await insertApplication(f6, "Pending Product Farm", { state: "Karnataka", district: "Mysuru", city: "Mysuru", pincode: "570001" }, "approved", [12.32, 76.66]);
  await insertApplication(f7, "Private Farm", { state: "Karnataka", district: "Mysuru", city: "Mysuru", pincode: "570001" }, "approved", [12.33, 76.67], 0);

  const contentVersion = async (id) => {
    const detail = await request(`/admin/products/${id}`, { token: admin.accessToken });
    assert.equal(detail.response.status, 200);
    return detail.data.product.content_version;
  };
  const moderate = async (id, action) => request(`/admin/products/${id}/${action}`, { token: admin.accessToken, method: "POST", body: { content_version: await contentVersion(id) } });
  const createProduct = async (user, body) => {
    const created = await request("/products/farmer", { token: user.accessToken, method: "POST", body: { description: "M5 test listing", location: "Test farm", category_id: defaultCategoryId, ...body } });
    assert.equal(created.response.status, 201, JSON.stringify(created.data));
    return created.data.product.id;
  };

  const tomatoF1 = await createProduct(f1, { name: "Tomato", price: 30, unit: "kg", quantity: 5, available: true });
  const tomatoesF1 = await createProduct(f1, { name: "Tomatoes", price: 22, unit: "kg", quantity: 5, available: true });
  const spinachF1 = await createProduct(f1, { name: "Spinach", price: 10, unit: "kg", quantity: 0, available: false });
  const tomatoF2 = await createProduct(f2, { name: "Tomato", price: 25, unit: "kg", quantity: 5, available: true });
  const bunchF2 = await createProduct(f2, { name: "Tomato", price: 10, unit: "bunch", quantity: 5, available: true });
  const tomatoF3 = await createProduct(f3, { name: "Tomato", price: 20, unit: "kg", quantity: 5, available: true });
  const suspendedProduct = await createProduct(f5, { name: "Tomato", price: 5, unit: "kg", quantity: 5, available: true });
  await createProduct(f6, { name: "Tomato", price: 4, unit: "kg", quantity: 5, available: true });
  const privateProduct = await createProduct(f7, { name: "Private Okra", price: 3, unit: "kg", quantity: 5, available: true });
  const pendingF1 = await createProduct(f1, { name: "Pending Tomato", price: 1, unit: "kg", quantity: 5, available: true });

  for (const id of [tomatoF1, tomatoesF1, spinachF1, tomatoF2, bunchF2, tomatoF3, suspendedProduct, privateProduct]) {
    assert.equal((await moderate(id, "approve")).response.status, 200);
  }
  await run(db, "UPDATE users SET status='suspended' WHERE id=?", [f5.user.id]);

  // --- Discovery validation: coordinate and distance inputs are rejected ---
  for (const query of ["", "?location=M", "?location=12345", "?location=1", "?latitude=12.9", "?location=Mysuru&latitude=91&longitude=76", "?location=Mysuru&sort=distance", "?location=Mysuru&maxDistanceKm=5", "?location=Mysuru&maxDistanceBand=1_5_km", "?location=Mysuru&maxDistanceBand=invalid", "?location=Mysuru&limit=0", "?location=Mysuru&limit=51", "?location=Mysuru&foo=bar"]) {
    const result = await request(`/marketplace/farmers${query}`);
    assert.equal(result.response.status, 400, `expected 400 for ${query}: ${JSON.stringify(result.data)}`);
  }

  const pendingStatus = await request("/marketplace/farmers?location=Mysuru&latitude=12.3&longitude=76.6&sort=distance");
  assert.equal(pendingStatus.response.status, 400);

  // --- Locality/PIN discovery: public administrative-area matches only ---
  const place = await request("/marketplace/farmers?location=Mysuru&limit=10");
  assert.equal(place.response.status, 200);
  assert.equal(place.data.mode, "locality");
  assert.equal(place.data.distance_available, false);
  assert.deepEqual(place.data.farmers.map((farmer) => farmer.farm_name).sort(), ["Hill Farm", "River Farm"]);
  for (const farmer of place.data.farmers) {
    assert.equal(farmer.proximity.match, "city");
    assert.equal(farmer.proximity.label, "Same city or village");
    assert.equal(farmer.proximity_label, "Same city or village");
    assert.equal(farmer.distance_kind, undefined);
    assert.equal(farmer.distance_band, undefined);
    assert.equal(farmer.distance_km, undefined);
    assert.equal(farmer.latitude, undefined);
    assert.equal(farmer.longitude, undefined);
    assert.equal(farmer.email, undefined);
    assert.equal(farmer.contact_phone, undefined);
  }
  const publicResponse = JSON.stringify(place.data);
  for (const privateValue of ["12.9716", "77.5946", "12.2958", "76.6394", "farm_address", "contact_phone", "email"]) {
    assert.equal(publicResponse.includes(privateValue), false, `public discovery must not expose ${privateValue}`);
  }
  assert.equal(place.data.farmers.find((farmer) => farmer.farm_name === "Hill Farm").location_basis, "pincode");
  assert.equal(place.data.farmers.some((farmer) => farmer.farm_name === "Private Farm"), false, "approved farms without consent must stay hidden");

  const pin = await request("/marketplace/farmers?location=570001&limit=10");
  assert.equal(pin.response.status, 200);
  assert.equal(pin.data.farmers.length, 2);
  for (const farmer of pin.data.farmers) {
    assert.equal(farmer.proximity.match, "pincode");
    assert.equal(farmer.proximity.label, "Same PIN code");
  }

  const bengaluruPlace = await request("/marketplace/farmers?location=Bengaluru&limit=10");
  assert.deepEqual(bengaluruPlace.data.farmers.map((farmer) => farmer.farm_name), ["Green Valley Farm"]);
  assert.equal(bengaluruPlace.data.farmers[0].proximity.match, "city");
  for (const location of ["ಬೆಂಗಳೂರು", "मैसूरु", "மைசூரு", "హైదరాబాద్", "Mysuru ಬೆಂಗಳೂರು"]) {
    const unicode = await request(`/marketplace/farmers?location=${encodeURIComponent(location)}`);
    assert.equal(unicode.response.status, 200, `${location} must be accepted`);
  }

  const karnataka = await request("/marketplace/farmers?location=Karnataka&sort=name&limit=10");
  assert.deepEqual(karnataka.data.farmers.map((farmer) => farmer.farm_name), ["Green Valley Farm", "Hill Farm", "River Farm"]);
  for (const farmer of karnataka.data.farmers) assert.equal(farmer.proximity.match, "state");

  const newest = await request("/marketplace/farmers?location=Karnataka&sort=newest&limit=10");
  assert.equal(newest.response.status, 200);
  assert.equal(newest.data.sorting, "newest");

  // Repeated directional probes cannot recover a distance or coordinate: the API rejects
  // coordinates before querying and never returns either value.
  const arbitraryPoints = [
    [12.3, 76.64], [12.29, 76.64], [12.31, 76.64], [12.2958, 76.63],
    [12.2958, 76.65], [12.35, 76.70], [12.24, 76.58], [12.40, 76.80],
  ];
  for (const [latitude, longitude] of arbitraryPoints) {
    const response = await request(`/marketplace/farmers?latitude=${latitude}&longitude=${longitude}&sort=distance&limit=10`);
    assert.equal(response.response.status, 400);
    assert.match(response.data.error, /Coordinate and distance search is not supported/);
    assert.equal(JSON.stringify(response.data).includes("farmers"), false);
  }
  for (let index = 0; index < 8; index += 1) {
    const latitude = 12.2 + index / 100;
    const response = await request(`/marketplace/farmers?location=Mysuru&latitude=${latitude}&longitude=76.6394`, { headers: { "X-Forwarded-For": `203.0.113.${50 + index}` } });
    assert.equal(response.response.status, 400, "coordinate probes remain rejected across caller-supplied IP addresses");
  }

  let low = 12.2;
  let high = 12.4;
  for (let index = 0; index < 16; index += 1) {
    const midpoint = (low + high) / 2;
    const response = await request(`/marketplace/farmers?location=Mysuru&latitude=${midpoint}&longitude=76.6394`);
    assert.equal(response.response.status, 400, "binary-search boundary probes must not receive a location-dependent response");
    if (index % 2 === 0) low = midpoint;
    else high = midpoint;
  }

  // --- Price comparison: identical name + category + unit only, sorted and server-priced ---
  const comparison = await request("/marketplace/price-comparison?q=tomato&limit=10");
  assert.equal(comparison.response.status, 200);
  const tomatoGroup = comparison.data.groups.find((group) => group.name === "Tomato" && group.unit === "kg");
  assert.ok(tomatoGroup, "the identical kg tomato offers must be grouped");
  assert.equal(tomatoGroup.offer_count, 3);
  assert.equal(tomatoGroup.farmer_count, 3);
  assert.deepEqual(tomatoGroup.offers.map((offer) => offer.price), [20, 25, 30]);
  assert.equal(tomatoGroup.offers[0].is_cheapest, true);
  assert.equal(tomatoGroup.offers.filter((offer) => offer.is_cheapest).length, 1);
  assert.equal(tomatoGroup.cheapest_price, 20);
  assert.equal(tomatoGroup.offers.some((offer) => offer.product_id === suspendedProduct), false, "suspended farmers must not appear");
  assert.equal(tomatoGroup.offers.some((offer) => offer.name === "Pending Tomato"), false);
  assert.equal(JSON.stringify(tomatoGroup).includes("\"latitude\""), false);

  const unitGroup = comparison.data.groups.find((group) => group.name === "Tomato" && group.unit === "bunch");
  assert.ok(unitGroup);
  assert.equal(unitGroup.offer_count, 1, "different units must never be grouped together");
  const pluralGroup = comparison.data.groups.find((group) => group.name === "Tomatoes");
  assert.ok(pluralGroup, "similar but different names must remain separate");
  assert.equal(pluralGroup.offer_count, 1);

  const zeroStockSearch = await request("/marketplace/price-comparison?q=Spinach");
  assert.equal(zeroStockSearch.data.groups.length, 0, "unavailable or zero-stock products must not be compared");

  // Frontend-supplied prices are ignored: a bogus price parameter cannot alter the result.
  const bogus = await request("/marketplace/price-comparison?q=Tomato&price=0.01");
  const bogusGroup = bogus.data.groups.find((group) => group.name === "Tomato" && group.unit === "kg");
  assert.equal(bogusGroup.offers[0].price, 20);

  // --- Per-product offers ---
  const offers = await request(`/marketplace/products/${tomatoF1}/offers`);
  assert.equal(offers.response.status, 200);
  assert.equal(offers.data.comparison.offer_count, 3);
  assert.equal(offers.data.comparison.offers_returned_total, 3);
  assert.equal(offers.data.comparison.cheapest_product_id, tomatoF3);
  assert.deepEqual(offers.data.offers.map((offer) => offer.price), [20, 25, 30]);
  assert.equal(offers.data.offers.some((offer) => offer.farmer_name === "Farmer Suspended"), false);
  const page = await request(`/marketplace/products/${tomatoF1}/offers?limit=1&offset=1`);
  assert.equal(page.data.offers.length, 1);
  assert.equal(page.data.offers[0].price, 25);
  assert.equal(page.data.total, 3);
  assert.equal((await request(`/marketplace/products/${pendingF1}/offers`)).response.status, 404, "pending products must not reveal offers");
  assert.equal((await request(`/marketplace/products/${spinachF1}/offers`)).response.status, 404, "unavailable products must not reveal offers");
  assert.equal((await request("/marketplace/products/999999/offers")).response.status, 404);
  assert.equal((await request(`/marketplace/products/${tomatoF1}/offers?price=1`)).response.status, 400);

  // --- Pagination and sorting ---
  const firstGroupPage = await request("/marketplace/price-comparison?q=tomato&limit=1&offset=0");
  assert.equal(firstGroupPage.data.groups.length, 1);
  assert.ok(firstGroupPage.data.total >= 3);
  const priceSorted = await request("/marketplace/price-comparison?q=tomato&sort=price_asc&limit=10");
  assert.equal(priceSorted.data.sort, "price_asc");
  assert.equal(priceSorted.data.groups[0].cheapest_price <= priceSorted.data.groups.at(-1).cheapest_price, true);
  assert.equal((await request("/marketplace/price-comparison?sort=cheapest")).response.status, 400);
  assert.equal((await request(`/marketplace/price-comparison?q=${"a".repeat(101)}`)).response.status, 400);

  // --- SQL injection resistance and table integrity ---
  const injection = await request(`/marketplace/price-comparison?q=${encodeURIComponent("x' OR 1=1 --")}`);
  assert.equal(injection.response.status, 200);
  assert.equal(injection.data.groups.length, 0);
  const locationInjection = await request(`/marketplace/farmers?location=${encodeURIComponent("'; DROP TABLE products; --")}`);
  assert.equal(locationInjection.response.status, 200);
  assert.equal(locationInjection.data.farmers.length, 0);
  assert.ok((await get(db, "SELECT COUNT(*) AS n FROM products")).n > 0, "products table must remain intact");

  // --- Unauthorized access: the M5 surface is read-only ---
  for (const [method, url] of [["POST", "/marketplace/farmers"], ["DELETE", "/marketplace/price-comparison"], ["PATCH", `/marketplace/products/${tomatoF1}/offers`]]) {
    const result = await request(url, { method, body: {} });
    assert.equal(result.response.status, 404, `${method} ${url} must not exist`);
  }
  assert.equal((await request("/products?limit=5")).response.status, 200);

  // --- Suspension removes the farmer from both features ---
  await run(db, "UPDATE users SET status='suspended' WHERE id=?", [f2.user.id]);
  const afterSuspension = await request("/marketplace/farmers?location=Mysuru&limit=10");
  assert.equal(afterSuspension.data.farmers.some((farmer) => farmer.farm_name === "River Farm"), false);
  const afterComparison = await request("/marketplace/price-comparison?q=Tomato");
  const afterGroup = afterComparison.data.groups.find((group) => group.name === "Tomato" && group.unit === "kg");
  assert.equal(afterGroup.offers.some((offer) => offer.product_id === tomatoF2), false);

  const normalizedUpdate = await request(`/products/mine/${tomatoF1}`, {
    token: f1.accessToken,
    method: "PATCH",
    body: { name: "Ｆａｒｍ   TOMATO" },
  });
  assert.equal(normalizedUpdate.response.status, 200);
  const normalizedStored = await get(db, "SELECT name,normalized_name FROM products WHERE id=?", [tomatoF1]);
  assert.equal(normalizedStored.name, "Ｆａｒｍ   TOMATO");
  assert.equal(normalizedStored.normalized_name, "farm tomato");

  assert.equal((await get(db, "PRAGMA integrity_check")).integrity_check, "ok");
  assert.deepEqual(await all(db, "PRAGMA foreign_key_check"), []);
});
