const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-m5-1-"));
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "m5-1-isolated-test-secret-never-use-in-production-123";
process.env.DB_FILE = path.join(root, "test.sqlite");
process.env.UPLOAD_DIR = path.join(root, "uploads");
process.env.ENV_FILE = path.join(root, "absent.env");

const db = require("../db");
const { createApp } = require("../index");
const { run, get, all } = require("../sqlite");
const { createRateLimiter } = require("../middleware");
const { createWriteLimiter } = require("../writeLimits");
const { normalizeProductSearchText } = require("../productSearch");

const PASSWORD = "m5-1-test-password-123";
let defaultCategoryId;
let server;
let base;
let database;
let secondServer;
let secondBase;

async function start(app) {
  const instance = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => instance.once("listening", resolve));
  return { instance, origin: `http://127.0.0.1:${instance.address().port}/api` };
}

async function request(url, { token, method = "GET", body, headers = {}, origin = base } = {}) {
  const requestHeaders = { ...headers };
  if (token) requestHeaders.Authorization = `Bearer ${token}`;
  if (body !== undefined) requestHeaders["Content-Type"] = "application/json";
  const response = await fetch(`${origin}${url}`, { method, headers: requestHeaders, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = response.status === 204 ? null : await response.json();
  return { response, data };
}

async function signup(name, email) {
  const result = await request("/auth/signup", { method: "POST", body: { name, email, password: PASSWORD } });
  assert.equal(result.response.status, 201, JSON.stringify(result.data));
  return result.data;
}

function insertApplication(user, farm, { consent = 0, status = "approved", coordinates = [12.2958, 76.6394] } = {}) {
  return run(database, "INSERT INTO farmer_applications(user_id,status,farm_name,full_name,state,district,city_village,pincode,latitude,longitude,directory_consent) VALUES(?,?,?,?,?,?,?,?,?,?,?)", [user.user.id, status, farm, user.user.name, "Karnataka", "Mysuru", "Mysuru", "570001", coordinates?.[0] ?? null, coordinates?.[1] ?? null, consent]);
}

function insertProduct(user, name, price, { unit = "kg", quantity = 5, category = defaultCategoryId } = {}) {
  return run(database, "INSERT INTO products(name,normalized_name,description,price,price_minor,unit,normalized_unit,quantity,available,approval_status,owner_user_id,category_id,updated_at) VALUES(?,?,?,?,?,?,?,?,1,'approved',?,?,CURRENT_TIMESTAMP)", [name, normalizeProductSearchText(name), "M5.1 test listing", price, Math.round(price * 100), unit, normalizeProductSearchText(unit), quantity, user.user.id, category]);
}

test("M5.1 consent, opt-out, read bounds and rate limiting", async (t) => {
  await db.ready;
  database = db;
  defaultCategoryId = (await get(database, "SELECT id FROM product_categories WHERE active=1 AND parent_id IS NULL ORDER BY id LIMIT 1")).id;
  const app = createApp({ database, secret: process.env.JWT_SECRET, allowedOrigins: ["http://localhost:5173"], trustProxy: 0, rateLimit: createRateLimiter({ max: 1000, windowMs: 60000 }) });
  ({ instance: server, origin: base } = await start(app));

  const farmer = await signup("Private Farmer", "private-farmer-m5-1@example.test");
  const otherFarmer = await signup("Other Farmer", "other-farmer-m5-1@example.test");
  const customer = await signup("M5.1 Customer", "customer-m5-1@example.test");
  await run(database, "UPDATE users SET role='farmer' WHERE id IN (?,?)", [farmer.user.id, otherFarmer.user.id]);
  await insertApplication(farmer, "Private Farm", { consent: 0 });
  await insertApplication(otherFarmer, "Other Farm", { consent: 1 });
  const privateProduct = await insertProduct(farmer, "Private Tomato", 20);
  await insertProduct(otherFarmer, "Other Tomato", 30);

  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    if (secondServer) await new Promise((resolve) => secondServer.close(resolve));
    await db.closeAsync().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  });

  // Existing farmers default private; explicitly enabling consent publishes them immediately.
  const before = await request("/marketplace/farmers?location=Mysuru&limit=10");
  assert.equal(before.response.status, 200);
  assert.equal(before.data.farmers.some((farm) => farm.farm_name === "Private Farm"), false);
  assert.equal(before.data.farmers.some((farm) => farm.farm_name === "Other Farm"), true);
  assert.equal(JSON.stringify(before.data).includes("directory_consent"), false, "public responses must not expose consent metadata");

  assert.equal((await request("/farmer-applications/me/directory-visibility", { method: "PATCH", body: { directory_consent: true } })).response.status, 401);
  assert.equal((await request("/farmer-applications/me/directory-visibility", { token: customer.accessToken, method: "PATCH", body: { directory_consent: true } })).response.status, 404);
  assert.equal((await request("/farmer-applications/me/directory-visibility", { token: farmer.accessToken, method: "PATCH", body: { directory_consent: "yes" } })).response.status, 400);

  const optedIn = await request("/farmer-applications/me/directory-visibility", { token: farmer.accessToken, method: "PATCH", body: { directory_consent: true } });
  assert.equal(optedIn.response.status, 200);
  assert.equal(optedIn.data.application.directory_consent, 1);
  assert.ok(optedIn.data.application.directory_consent_updated_at);
  const visible = await request("/marketplace/farmers?location=Mysuru&limit=10");
  assert.equal(visible.data.farmers.some((farm) => farm.farm_name === "Private Farm"), true);

  // Another farmer can only change their own row, never the first farmer's consent.
  const otherToggle = await request("/farmer-applications/me/directory-visibility", { token: otherFarmer.accessToken, method: "PATCH", body: { directory_consent: false } });
  assert.equal(otherToggle.response.status, 200);
  assert.equal((await get(database, "SELECT directory_consent FROM farmer_applications WHERE user_id=?", [farmer.user.id])).directory_consent, 1, "one farmer must not modify another farmer's consent");
  assert.equal((await get(database, "SELECT directory_consent FROM farmer_applications WHERE user_id=?", [otherFarmer.user.id])).directory_consent, 0);
  await request("/farmer-applications/me/directory-visibility", { token: otherFarmer.accessToken, method: "PATCH", body: { directory_consent: true } });

  const optOut = await request("/farmer-applications/me/directory-visibility", { token: farmer.accessToken, method: "PATCH", body: { directory_consent: false } });
  assert.equal(optOut.response.status, 200);
  const hidden = await request("/marketplace/farmers?location=Mysuru&limit=10");
  assert.equal(hidden.data.farmers.some((farm) => farm.farm_name === "Private Farm"), false, "opt-out must remove the farm immediately");
  const marketplace = await request("/products?limit=100");
  assert.equal(marketplace.data.products.some((product) => product.id === privateProduct.lastID), true, "opting out must not remove marketplace products");
  assert.equal((await get(database, "SELECT COUNT(*) AS n FROM farmer_application_events WHERE application_id=(SELECT id FROM farmer_applications WHERE user_id=?) AND comments LIKE 'Farmer % directory visibility'", [farmer.user.id])).n, 2);

  // The API rejects caller-supplied coordinates before querying, so repeated directional
  // probing cannot recover a distance, a coordinate or a deterministic geometric boundary.
  const directions = [[12.3, 76.64], [12.29, 76.64], [12.31, 76.64], [12.2958, 76.63], [12.2958, 76.65], [12.35, 76.70], [12.24, 76.58]];
  for (const [latitude, longitude] of directions) {
    const probe = await request(`/marketplace/farmers?latitude=${latitude}&longitude=${longitude}&sort=distance&limit=10`);
    assert.equal(probe.response.status, 400);
    assert.match(probe.data.error, /Coordinate and distance search is not supported/);
    assert.equal(JSON.stringify(probe.data).includes("farmers"), false);
  }

  // Bounded group offers: 30 identical offers return at most 25, with the true cheapest first.
  for (let index = 0; index < 30; index += 1) await insertProduct(otherFarmer, "Bounded Tomato", 10 + index);
  const comparison = await request("/marketplace/price-comparison?q=Bounded%20Tomato&limit=10");
  assert.equal(comparison.response.status, 200);
  const group = comparison.data.groups.find((item) => item.name === "Bounded Tomato");
  assert.ok(group);
  assert.equal(group.offer_count, 30);
  assert.equal(group.offers.length, 25);
  assert.equal(group.offers_truncated, true);
  assert.equal(group.offers[0].price, 10);
  assert.equal(group.offers[0].is_cheapest, true);
  assert.equal(group.cheapest_price, 10);

  // Discovery pagination and result count are bounded.
  for (let index = 0; index < 20; index += 1) {
    const extra = await signup(`Extra Farmer ${index}`, `extra-${index}-m5-1@example.test`);
    await run(database, "UPDATE users SET role='farmer' WHERE id=?", [extra.user.id]);
    await insertApplication(extra, `Extra Farm ${index}`, { consent: 1 });
    await insertProduct(extra, `Extra Product ${index}`, 5);
  }
  const paged = await request("/marketplace/farmers?location=Mysuru&limit=5&offset=0");
  assert.equal(paged.response.status, 200);
  assert.equal(paged.data.farmers.length, 5);
  assert.ok(paged.data.total > 5);
  assert.equal((await request("/marketplace/farmers?location=Mysuru&limit=51")).response.status, 400);

  // Read limiter: normal requests succeed, excess requests return a safe 429, and the window resets.
  let now = 0;
  const limiter = createRateLimiter({ max: 2, windowMs: 1000, message: "Too many marketplace requests.", now: () => now });
  const fakeResponse = () => ({ headers: {}, set(key, value) { this.headers[key] = value; }, status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } });
  const next = () => {};
  const first = fakeResponse(); limiter({ ip: "192.0.2.1" }, first, next);
  const second = fakeResponse(); limiter({ ip: "192.0.2.1" }, second, next);
  assert.equal(first.code, undefined);
  assert.equal(second.code, undefined);
  const blocked = fakeResponse(); limiter({ ip: "192.0.2.1" }, blocked, next);
  assert.equal(blocked.code, 429);
  assert.equal(blocked.body.error, "Too many marketplace requests.");
  assert.equal(blocked.headers["RateLimit-Remaining"], "0");
  assert.equal(blocked.headers["Retry-After"], "1");
  now = 1001;
  const reset = fakeResponse(); limiter({ ip: "192.0.2.1" }, reset, next);
  assert.equal(reset.code, undefined, "the limiter must reset after its window");
  const otherIp = fakeResponse(); limiter({ ip: "192.0.2.2" }, otherIp, next);
  assert.equal(otherIp.code, undefined, "different clients use independent buckets");

  // Bounded storage: expired buckets are pruned, but active buckets are never evicted to
  // make room. A full table rejects the new client instead of resetting another client's
  // counter, which would accidentally grant unlimited requests.
  let boundedNow = 0;
  const bounded = createRateLimiter({ max: 2, windowMs: 1000, maxBuckets: 2, now: () => boundedNow });
  const firstBounded = fakeResponse(); bounded({ ip: "198.51.100.1" }, firstBounded, next);
  const secondBounded = fakeResponse(); bounded({ ip: "198.51.100.2" }, secondBounded, next);
  assert.equal(firstBounded.code, undefined);
  assert.equal(secondBounded.code, undefined);
  assert.equal(bounded.bucketCount(), 2);
  assert.equal(bounded.maxBuckets, 2);
  const overCapacity = fakeResponse(); bounded({ ip: "198.51.100.3" }, overCapacity, next);
  assert.equal(overCapacity.code, 429);
  assert.equal(overCapacity.headers["RateLimit-Limit"], "2");
  assert.equal(overCapacity.headers["RateLimit-Remaining"], "0");
  assert.equal(overCapacity.headers["Retry-After"], "1");
  assert.equal(bounded.bucketCount(), 2, "active buckets must not be evicted");
  const firstAgain = fakeResponse(); bounded({ ip: "198.51.100.1" }, firstAgain, next);
  assert.equal(firstAgain.code, undefined, "an existing active bucket keeps its counter");
  assert.equal(firstAgain.headers["RateLimit-Remaining"], "0");
  const firstBlocked = fakeResponse(); bounded({ ip: "198.51.100.1" }, firstBlocked, next);
  assert.equal(firstBlocked.code, 429, "the active bucket was not reset by capacity pressure");
  boundedNow = 1001;
  const afterExpiry = fakeResponse(); bounded({ ip: "198.51.100.4" }, afterExpiry, next);
  assert.equal(afterExpiry.code, undefined, "expired buckets free capacity for a new client");
  assert.ok(bounded.bucketCount() <= 2);

  let highCardinalityNow = 0;
  const highCardinality = createRateLimiter({ max: 1, windowMs: 1000, maxBuckets: 100, now: () => highCardinalityNow });
  for (let index = 0; index < 100; index += 1) {
    const allowed = fakeResponse();
    highCardinality({ ip: `198.18.0.${index}` }, allowed, next);
    assert.equal(allowed.code, undefined, `client ${index} should fit in the bounded table`);
  }
  assert.equal(highCardinality.bucketCount(), 100);
  const highCardinalityOverflow = fakeResponse();
  highCardinality({ ip: "198.18.1.1" }, highCardinalityOverflow, next);
  assert.equal(highCardinalityOverflow.code, 429);
  assert.equal(highCardinality.bucketCount(), 100, "capacity overflow must not grow the table");

  let aggregateNow = 0;
  const aggregate = createRateLimiter({ max: 100, globalMax: 2, windowMs: 2000, maxBuckets: 3, now: () => aggregateNow });
  const aggregateFirst = fakeResponse(); aggregate({ ip: "203.0.113.1" }, aggregateFirst, next);
  const aggregateSecond = fakeResponse(); aggregate({ ip: "203.0.113.2" }, aggregateSecond, next);
  const rotatedIp = fakeResponse(); aggregate({ ip: "203.0.113.3" }, rotatedIp, next);
  assert.equal(aggregateFirst.code, undefined);
  assert.equal(aggregateSecond.code, undefined);
  assert.equal(rotatedIp.code, 429, "rotating client IPs cannot bypass the aggregate marketplace cap");
  assert.equal(rotatedIp.headers["RateLimit-Limit"], "2");
  assert.equal(rotatedIp.headers["Retry-After"], "2");
  assert.equal(aggregate.bucketCount(), 2, "globally blocked rotating IPs must not consume bucket capacity");
  aggregateNow = 2001;
  const aggregateAfterExpiry = fakeResponse(); aggregate({ ip: "203.0.113.3" }, aggregateAfterExpiry, next);
  assert.equal(aggregateAfterExpiry.code, undefined);

  let writeNow = 0;
  const writeLimit = createWriteLimiter({ name: "unit", max: 2, windowMs: 1000, maxBuckets: 2, now: () => writeNow });
  const writeFirst = fakeResponse(); writeLimit({ user: { id: 1 }, ip: "10.0.0.1" }, writeFirst, next);
  const writeSecond = fakeResponse(); writeLimit({ user: { id: 2 }, ip: "10.0.0.1" }, writeSecond, next);
  assert.equal(writeFirst.code, undefined);
  assert.equal(writeSecond.code, undefined);
  const writeOverflow = fakeResponse(); writeLimit({ user: { id: 3 }, ip: "10.0.0.1" }, writeOverflow, next);
  assert.equal(writeOverflow.code, 429);
  assert.equal(writeLimit.bucketCount(), 2);
  const writeSecondForFirstUser = fakeResponse(); writeLimit({ user: { id: 1 }, ip: "10.0.0.1" }, writeSecondForFirstUser, next);
  assert.equal(writeSecondForFirstUser.code, undefined, "active write bucket keeps its counter");
  const writeBlocked = fakeResponse(); writeLimit({ user: { id: 1 }, ip: "10.0.0.1" }, writeBlocked, next);
  assert.equal(writeBlocked.code, 429, "active write buckets keep their counters under capacity pressure");
  writeNow = 1001;
  const writeAfterExpiry = fakeResponse(); writeLimit({ user: { id: 4 }, ip: "10.0.0.1" }, writeAfterExpiry, next);
  assert.equal(writeAfterExpiry.code, undefined);
  assert.ok(writeLimit.bucketCount() <= 2);

  const limitedApp = createApp({ database, secret: process.env.JWT_SECRET, allowedOrigins: [], trustProxy: 0, rateLimit: createRateLimiter({ max: 1000, windowMs: 60000 }), marketplaceRateLimit: createRateLimiter({ max: 2, windowMs: 60000 }) });
  ({ instance: secondServer, origin: secondBase } = await start(limitedApp));
  for (let index = 0; index < 2; index += 1) {
    const allowed = await request("/marketplace/farmers?location=Mysuru", { origin: secondBase, headers: { "X-Forwarded-For": `203.0.113.${index + 1}` } });
    assert.equal(allowed.response.status, 200);
  }
  const tooMany = await request("/marketplace/farmers?location=Mysuru", { origin: secondBase, headers: { "X-Forwarded-For": "203.0.113.99" } });
  assert.equal(tooMany.response.status, 429, "untrusted forwarded headers must not bypass the IP limiter");

  assert.equal((await get(database, "PRAGMA integrity_check")).integrity_check, "ok");
  assert.deepEqual(await all(database, "PRAGMA foreign_key_check"), []);
});
