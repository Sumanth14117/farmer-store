const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-m5-2-consent-"));
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "m5-2-consent-isolated-test-secret-never-use-in-production-123";
process.env.DB_FILE = path.join(root, "test.sqlite");
process.env.UPLOAD_DIR = path.join(root, "uploads");
process.env.ENV_FILE = path.join(root, "absent.env");

const db = require("../db");
const { createApp } = require("../index");
const { run, get, all, transaction } = require("../sqlite");

const PASSWORD = "m5-2-consent-test-password-123";
let server;
let base;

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

test("M5.2 rejected-application reopen resets consent and narrow discovery survives a 2,000+ catalogue", async (t) => {
  await db.ready;
  const defaultCategoryId = (await get(db, "SELECT id FROM product_categories WHERE active=1 AND parent_id IS NULL ORDER BY id LIMIT 1")).id;
  const app = createApp({ database: db, secret: process.env.JWT_SECRET, allowedOrigins: ["http://localhost:5173"] });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}/api`;
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await db.closeAsync().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  });

  const applicant = await signup("Reopen Applicant", "reopen-applicant-m5-2@example.test");
  const otherFarmer = await signup("Other Applicant", "other-applicant-m5-2@example.test");
  await run(db, "UPDATE users SET role='farmer' WHERE id=?", [otherFarmer.user.id]);

  const inserted = await run(db, `INSERT INTO farmer_applications(
    user_id,status,farm_name,full_name,contact_phone,farm_description,farm_address,
    state,district,city_village,pincode,farming_type,primary_crops,farm_size,
    farm_size_unit,years_experience,farming_practices,directory_consent,directory_consent_updated_at
  ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [
    applicant.user.id, "rejected", "Rejected Green Farm", "Reopen Applicant", "+91 98765 43210",
    "A rejected application that previously consented to the public directory.", "Farm lane",
    "Karnataka", "Mysuru", "Mysuru", "570001", "individual_farmer", "Tomato", 2,
    "acre", 5, "Crop rotation", 1, new Date().toISOString(),
  ]);
  await run(db, "INSERT INTO farmer_application_events(application_id,revision,from_status,to_status,event_type,actor_user_id,actor_role,comments) VALUES(?,1,'pending','rejected','rejected',?,'admin','Rejected for this test')", [inserted.lastID, otherFarmer.user.id]);
  await run(db, "INSERT INTO farmer_applications(user_id,status,farm_name,full_name,state,district,city_village,pincode,directory_consent) VALUES(?,'approved','Other Farm','Other Applicant','Karnataka','Mysuru','Mysuru','570001',0)", [otherFarmer.user.id]);

  const reopened = await request("/farmer-applications/", {
    token: applicant.accessToken,
    method: "POST",
    body: { farm_name: "Reopened Green Farm", directory_consent: true },
  });
  assert.equal(reopened.response.status, 201, JSON.stringify(reopened.data));
  assert.equal(reopened.data.consent_reset, true);
  assert.equal(reopened.data.application.status, "draft");
  assert.equal(reopened.data.application.revision, 2);
  assert.equal(reopened.data.application.directory_consent, 0, "reopening must reset consent even when the client sends true");
  assert.equal(reopened.data.application.directory_consent_updated_at, null);

  const reopenEvent = await get(db, "SELECT * FROM farmer_application_events WHERE application_id=? AND event_type='reopened' ORDER BY id DESC LIMIT 1", [inserted.lastID]);
  assert.ok(reopenEvent);
  assert.equal(reopenEvent.from_status, "rejected");
  assert.equal(reopenEvent.to_status, "draft");
  assert.match(reopenEvent.comments, /consent was reset/i);
  assert.deepEqual(JSON.parse(reopenEvent.application_snapshot_json), { previous_directory_consent: 1, directory_consent: 0 });

  const withoutConsent = await request("/farmer-applications/me/submit", { token: applicant.accessToken, method: "POST", body: {} });
  assert.equal(withoutConsent.response.status, 400);
  assert.ok(withoutConsent.data.fields.includes("public directory consent"));

  // The endpoint is owner-scoped: another farmer's consent update cannot alter this row.
  const otherToggle = await request("/farmer-applications/me/directory-visibility", {
    token: otherFarmer.accessToken,
    method: "PATCH",
    body: { directory_consent: true },
  });
  assert.equal(otherToggle.response.status, 200);
  assert.equal((await get(db, "SELECT directory_consent FROM farmer_applications WHERE user_id=?", [applicant.user.id])).directory_consent, 0);

  const renewed = await request("/farmer-applications/me", {
    token: applicant.accessToken,
    method: "PATCH",
    body: { directory_consent: true },
  });
  assert.equal(renewed.response.status, 200, JSON.stringify(renewed.data));
  assert.equal(renewed.data.application.directory_consent, 1);
  assert.ok(renewed.data.application.directory_consent_updated_at);

  const submitted = await request("/farmer-applications/me/submit", { token: applicant.accessToken, method: "POST", body: {} });
  assert.equal(submitted.response.status, 200, JSON.stringify(submitted.data));
  assert.equal(submitted.data.application.status, "pending");
  assert.equal(submitted.data.application.directory_consent, 1);

  // --- Scale: 2,005 consented farms. A narrow PIN/locality search must not be capped out ---
  await transaction(db, async () => {
    for (let index = 0; index < 2005; index += 1) {
      const narrow = index < 5;
      const email = `bulk-farm-${index}-m5-2@example.test`;
      const user = await run(db, "INSERT INTO users(name,email,password,role,status) VALUES(?,?,?,'farmer','active')", [`Bulk Farmer ${index}`, email, "bulk-test-password-hash"]);
      const city = narrow ? "Narrowville" : "Bengaluru";
      const district = narrow ? "Mysuru" : "Bengaluru Urban";
      const pincode = narrow ? "571999" : "560001";
      await run(db, "INSERT INTO farmer_applications(user_id,status,farm_name,full_name,state,district,city_village,pincode,directory_consent) VALUES(?,'approved',?,?,'Karnataka',?,?,?,1)", [
        user.lastID, narrow ? `Narrow Farm ${index}` : `Irrelevant Farm ${index}`, `Bulk Farmer ${index}`, district, city, pincode,
      ]);
      await run(db, "INSERT INTO products(name,description,price,price_minor,unit,quantity,available,approval_status,owner_user_id,category_id,updated_at) VALUES(?,?,?,?, 'kg',5,1,'approved',?,?,CURRENT_TIMESTAMP)", [
        `Bulk Produce ${index}`, "M5.2 scale fixture", 10, 1000, user.lastID, defaultCategoryId,
      ]);
    }
  });

  const narrowPin = await request("/marketplace/farmers?location=571999&limit=10");
  assert.equal(narrowPin.response.status, 200, JSON.stringify(narrowPin.data));
  assert.equal(narrowPin.data.total, 5);
  assert.deepEqual(narrowPin.data.farmers.map((farmer) => farmer.farm_name).sort(), ["Narrow Farm 0", "Narrow Farm 1", "Narrow Farm 2", "Narrow Farm 3", "Narrow Farm 4"]);
  for (const farmer of narrowPin.data.farmers) assert.equal(farmer.proximity.match, "pincode");

  const narrowPlace = await request("/marketplace/farmers?location=Narrowville&limit=10");
  assert.equal(narrowPlace.response.status, 200, JSON.stringify(narrowPlace.data));
  assert.equal(narrowPlace.data.total, 5);
  assert.equal(narrowPlace.data.farmers.every((farmer) => farmer.proximity.match === "city"), true);

  const broad = await request("/marketplace/farmers?location=Karnataka&limit=10&offset=0");
  assert.equal(broad.response.status, 200, JSON.stringify(broad.data));
  assert.ok(broad.data.total >= 2005, `expected the full filtered count, received ${broad.data.total}`);
  assert.equal(broad.data.farmers.length, 10);
  assert.ok(broad.data.total > 2000, "the response must not silently cap the total at 2,000");

  assert.equal((await get(db, "PRAGMA integrity_check")).integrity_check, "ok");
  assert.deepEqual(await all(db, "PRAGMA foreign_key_check"), []);
});
