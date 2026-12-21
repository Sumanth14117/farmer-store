"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const hasPg = Boolean(process.env.POSTGRES_TEST_DATABASE_URL);

const root = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-4d-http-"));
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "4d-http-isolated-test-secret-never-use-in-production-123";
process.env.DB_FILE = path.join(root, "api.sqlite");
process.env.UPLOAD_DIR = path.join(root, "uploads");
process.env.ENV_FILE = path.join(root, "absent.env");
process.env.DATABASE_CLIENT = "sqlite";

const db = require("../db");
const { createSharedDatabase } = require("../sharedDatabase");
const { createApp } = require("../index");
const { get, run } = require("../sqlite");

async function makeServer(sharedDb) {
  const app = createApp({ database: db, secret: process.env.JWT_SECRET, allowedOrigins: ["http://localhost:5173"], sharedDatabase: sharedDb });
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  return { server, base };
}
async function request(base, pathname, { token, method = "GET", body } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(`${base}${pathname}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { response, data: await response.json() };
}
async function signup(base, name, email, password) {
  const result = await request(base, "/auth/signup", { method: "POST", body: { name, email, password } });
  assert.equal(result.response.status, 201);
  return result.data;
}
async function login(base, email, password) {
  const result = await request(base, "/auth/login", { method: "POST", body: { email, password } });
  assert.equal(result.response.status, 200);
  return result.data;
}

async function runConfig(configName, sharedDb, pgDb, t) {
  const { server, base } = await makeServer(sharedDb);
  t.after(async () => { await new Promise(resolve => server.close(resolve)); });

  const farmer = await signup(base, "Farmer", `${configName}-farmer@example.test`, "test-password-123");
  await run(db, "UPDATE users SET role='farmer', is_admin=0, email_verified=1 WHERE id=?", [farmer.user.id]);
  const farmerLogin = await login(base, `${configName}-farmer@example.test`, "test-password-123");
  const uid = farmer.user.id;

  // seed application data in the shared db
  if (sharedDb.client === "postgres") {
    await sharedDb.run("INSERT INTO users (id, email, password, name, role, status) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (id) DO NOTHING",
      [uid, `${configName}-farmer@example.test`, "x", "Farmer", "farmer", "active"]);
    const existing = await sharedDb.queryOne("SELECT id FROM farmer_applications WHERE user_id=$1", [uid]);
    if (!existing) {
      await sharedDb.run(`INSERT INTO farmer_applications (user_id, farm_name, full_name, contact_phone, farm_description, farm_address, state, district, city_village, pincode, farming_type, primary_crops, farm_size, farm_size_unit, years_experience, farming_practices, status, directory_consent)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,FALSE)`,
        [uid, "F", "Full", "+91 1", "desc", "addr", "Karnataka", "Mysuru", "City", "570001", "individual_farmer", "rice", 1, "acre", 1, "prac", "approved"]);
    } else {
      await sharedDb.run("UPDATE farmer_applications SET status='approved', directory_consent=FALSE WHERE user_id=$1", [uid]);
    }
  } else {
    const existing = await get(db, "SELECT id FROM farmer_applications WHERE user_id=?", [uid]);
    if (!existing) {
      await run(db, `INSERT INTO farmer_applications (user_id, farm_name, full_name, contact_phone, farm_description, farm_address, state, district, city_village, pincode, farming_type, primary_crops, farm_size, farm_size_unit, years_experience, farming_practices, status, directory_consent)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0)`,
        [uid, "F", "Full", "+91 1", "desc", "addr", "Karnataka", "Mysuru", "City", "570001", "individual_farmer", "rice", 1, "acre", 1, "prac", "approved"]);
    } else {
      await run(db, "UPDATE farmer_applications SET status='approved', directory_consent=0 WHERE user_id=?", [uid]);
    }
  }

  // 1. unauthenticated -> 401
  const unauth = await request(base, "/farmer-applications/me/directory-visibility", { method: "PATCH", body: { directory_consent: true } });
  assert.equal(unauth.response.status, 401, `${configName}: unauth status`);

  // 2. delivery partner -> 403
  const dp = await signup(base, "Delivery", `${configName}-dp@example.test`, "test-password-123");
  await run(db, "UPDATE users SET role='delivery_partner', email_verified=1 WHERE id=?", [dp.user.id]);
  const dpLogin = await login(base, `${configName}-dp@example.test`, "test-password-123");
  const forbidden = await request(base, "/farmer-applications/me/directory-visibility", { token: dpLogin.accessToken, method: "PATCH", body: { directory_consent: true } });
  assert.equal(forbidden.response.status, 403, `${configName}: forbidden status`);

  // 3. farmer without application -> 404
  const noAppUser = await signup(base, "NoApp", `${configName}-noapp@example.test`, "test-password-123");
  await run(db, "UPDATE users SET role='farmer', email_verified=1 WHERE id=?", [noAppUser.user.id]);
  const noAppLogin = await login(base, `${configName}-noapp@example.test`, "test-password-123");
  const missing = await request(base, "/farmer-applications/me/directory-visibility", { token: noAppLogin.accessToken, method: "PATCH", body: { directory_consent: true } });
  assert.equal(missing.response.status, 404, `${configName}: missing status`);

  // 4-6. authorized farmer with application -> 200, update, event
  let beforeEvents;
  if (sharedDb.client === "postgres") {
    beforeEvents = (await sharedDb.queryOne("SELECT COUNT(*)::int AS c FROM farmer_application_events WHERE application_id=(SELECT id FROM farmer_applications WHERE user_id=$1)", [uid])).c;
  } else {
    const appRow = await get(db, "SELECT id FROM farmer_applications WHERE user_id=?", [uid]);
    beforeEvents = (await get(db, "SELECT COUNT(*) AS c FROM farmer_application_events WHERE application_id=?", [appRow.id])).c;
  }
  const ok = await request(base, "/farmer-applications/me/directory-visibility", { token: farmerLogin.accessToken, method: "PATCH", body: { directory_consent: true } });
  assert.equal(ok.response.status, 200, `${configName}: ok status`);
  assert.equal(ok.data.application.directory_consent, 1, `${configName}: consent value`);

  if (sharedDb.client === "postgres") {
    const pgApp = await sharedDb.queryOne("SELECT directory_consent FROM farmer_applications WHERE user_id=$1", [uid]);
    assert.equal(pgApp.directory_consent, true, `${configName}: pg row`);
    const afterEvents = (await sharedDb.queryOne("SELECT COUNT(*)::int AS c FROM farmer_application_events WHERE application_id=(SELECT id FROM farmer_applications WHERE user_id=$1)", [uid])).c;
    assert.equal(afterEvents, beforeEvents + 1, `${configName}: event inserted`);
  } else {
    const liteApp = await get(db, "SELECT directory_consent FROM farmer_applications WHERE user_id=?", [uid]);
    assert.equal(liteApp.directory_consent, 1, `${configName}: sqlite row`);
    const appRow = await get(db, "SELECT id FROM farmer_applications WHERE user_id=?", [uid]);
    const afterEvents = (await get(db, "SELECT COUNT(*) AS c FROM farmer_application_events WHERE application_id=?", [appRow.id])).c;
    assert.equal(afterEvents, beforeEvents + 1, `${configName}: event inserted`);
  }

  // 7. invalid body -> 400
  const invalid = await request(base, "/farmer-applications/me/directory-visibility", { token: farmerLogin.accessToken, method: "PATCH", body: { directory_consent: "yes" } });
  assert.equal(invalid.response.status, 400, `${configName}: invalid status`);

  // 8. SQLite user record intact
  const sqliteUser = await get(db, "SELECT role FROM users WHERE id=?", [uid]);
  assert.equal(sqliteUser.role, "farmer", `${configName}: sqlite role intact`);
}

test("HTTP parity: SQLite auth + SQLite data (Config A)", async (t) => {
  const sqliteShared = createSharedDatabase({ env: { ...process.env, DATABASE_CLIENT: "sqlite" }, sqliteDb: db });
  await db.ready;
  await runConfig("cfgA", sqliteShared, null, t);
  await sqliteShared.close().catch(() => {});
});

test("HTTP parity: SQLite auth + PostgreSQL data (Config B)", { skip: !hasPg }, async (t) => {
  const pgDb = createSharedDatabase({ env: { ...process.env, DATABASE_CLIENT: "postgres", DATABASE_URL: process.env.POSTGRES_TEST_DATABASE_URL, DATABASE_SSL: "disable" } });
  await db.ready;
  await runConfig("cfgB", pgDb, pgDb, t);
  await pgDb.close().catch(() => {});
});
