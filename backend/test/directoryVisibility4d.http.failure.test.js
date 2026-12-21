"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const hasPg = Boolean(process.env.POSTGRES_TEST_DATABASE_URL);

const root = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-4d-httpfail-"));
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "4d-httpfail-isolated-test-secret-never-use-in-production-123";
process.env.DB_FILE = path.join(root, "api.sqlite");
process.env.UPLOAD_DIR = path.join(root, "uploads");
process.env.ENV_FILE = path.join(root, "absent.env");
process.env.DATABASE_CLIENT = "sqlite";

const db = require("../db");
const { createSharedDatabase } = require("../sharedDatabase");
const { closePostgresPool } = require("../postgres");
const { createApp } = require("../index");
const { get, run } = require("../sqlite");

function makeTracker() {
  return { connectCalls: 0, releaseCalls: 0, connectedClients: [], releasedClients: [], clients: new Map() };
}
function makeInstrumentedPoolConstructor(tracker) {
  const { Pool } = require("pg");
  class InstrumentedPool extends Pool {
    async connect(...args) {
      const cb = typeof args[args.length - 1] === "function" ? args.pop() : null;
      tracker.connectCalls += 1;
      const client = await super.connect();
      tracker.connectedClients.push(client);
      tracker.clients.set(client, { released: false, commands: [] });
      const origRelease = client.release;
      const origQuery = client.query.bind(client);
      client.release = (err) => {
        tracker.releaseCalls += 1;
        const info = tracker.clients.get(client);
        if (info) info.released = true;
        tracker.releasedClients.push(client);
        return origRelease(err);
      };
      client.query = (...qargs) => {
        const qcb = typeof qargs[qargs.length - 1] === "function" ? qargs.pop() : null;
        const info = tracker.clients.get(client);
        const text = qargs[0];
        const cmd = typeof text === "string" ? text : (text && text.text) || String(text);
        if (info) info.commands.push(cmd);
        if (qcb) return origQuery(...qargs, qcb);
        return origQuery(...qargs);
      };
      if (cb) cb(null, client, client.release);
      return client;
    }
  }
  return InstrumentedPool;
}
function makeFailingDb(realDb, failOnRunCall) {
  let runCount = 0;
  return {
    client: realDb.client,
    query: (t, p) => realDb.query(t, p),
    queryOne: (t, p) => realDb.queryOne(t, p),
    run: (t, p) => realDb.run(t, p),
    health: () => realDb.health(),
    close: () => realDb.close(),
    transaction: async (cb) => {
      return realDb.transaction(async (tx) => {
        const wtx = {
          client: tx.client,
          query: (t, p) => tx.query(t, p),
          queryOne: (t, p) => tx.queryOne(t, p),
          run: async (t, p) => {
            runCount++;
            if (runCount === failOnRunCall) throw new Error("injected failure");
            return tx.run(t, p);
          },
        };
        return cb(wtx);
      });
    },
  };
}
async function makeServer(sharedDb) {
  const app = createApp({ database: db, secret: process.env.JWT_SECRET, allowedOrigins: ["http://localhost:5173"], sharedDatabase: sharedDb });
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  const base = "http://127.0.0.1:" + server.address().port + "/api";
  return { server, base };
}
async function request(base, pathname, opts) {
  opts = opts || {};
  const headers = {};
  if (opts.token) headers.Authorization = "Bearer " + opts.token;
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(base + pathname, { method: opts.method || "GET", headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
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
async function seedApproved(dbHandle, uid) {
  await dbHandle.run("INSERT INTO users (id, email, password, name, role, status) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (id) DO NOTHING",
    [uid, "u" + uid + "@test", "x", "U", "farmer", "active"]);
  const existing = await dbHandle.queryOne("SELECT id FROM farmer_applications WHERE user_id=$1", [uid]);
  if (!existing) {
    await dbHandle.run("INSERT INTO farmer_applications (user_id, farm_name, full_name, contact_phone, farm_description, farm_address, state, district, city_village, pincode, farming_type, primary_crops, farm_size, farm_size_unit, years_experience, farming_practices, status, directory_consent) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,FALSE)",
      [uid, "F", "Full", "+91 1", "desc", "addr", "Karnataka", "Mysuru", "City", "570001", "individual_farmer", "rice", 1, "acre", 1, "prac", "approved"]);
  } else {
    await dbHandle.run("UPDATE farmer_applications SET status='approved', directory_consent=FALSE WHERE user_id=$1", [uid]);
  }
}

test("hybrid HTTP: PG failure atomicity via Express", { skip: !hasPg }, async (t) => {
  await db.ready;
  const tracker = makeTracker();
  const PoolCtor = makeInstrumentedPoolConstructor(tracker);
  const realPgDb = createSharedDatabase({ env: { ...process.env, DATABASE_CLIENT: "postgres", DATABASE_URL: process.env.POSTGRES_TEST_DATABASE_URL, DATABASE_SSL: "disable" }, postgresOptions: { Pool: PoolCtor } });

  const failingSharedDb = makeFailingDb(realPgDb, 2);

  const { server, base } = await makeServer(failingSharedDb);
  t.after(async () => { await new Promise(resolve => server.close(resolve)); });

  const farmer = await signup(base, "Farmer", "m4dc-farmer@example.test", "test-password-123");
  await run(db, "UPDATE users SET role='farmer', is_admin=0, email_verified=1 WHERE id=?", [farmer.user.id]);
  const farmerLogin = await login(base, "m4dc-farmer@example.test", "test-password-123");
  const uid = farmer.user.id;

  await seedApproved(realPgDb, uid);

  const appRow = await realPgDb.queryOne("SELECT id, directory_consent FROM farmer_applications WHERE user_id=$1", [uid]);
  const beforeConsent = appRow.directory_consent;
  const beforeEvents = (await realPgDb.queryOne("SELECT COUNT(*)::int AS c FROM farmer_application_events WHERE application_id=$1", [appRow.id])).c;
  const beforeConnects = tracker.connectCalls;
  const beforeReleases = tracker.releaseCalls;

  const res = await request(base, "/farmer-applications/me/directory-visibility", { token: farmerLogin.accessToken, method: "PATCH", body: { directory_consent: true } });
  const afterRequestConnects = tracker.connectCalls;
  const afterRequestReleases = tracker.releaseCalls;

  assert.equal(res.response.status, 500, "safe 500 on failure");
  assert.deepEqual(res.data, { error: "Unable to update directory visibility" }, "safe error body");
  const bodyStr = JSON.stringify(res.data);
  assert.ok(!bodyStr.includes("stack"), "no stack trace");
  assert.ok(!bodyStr.includes("password"), "no credentials");
  assert.ok(!bodyStr.includes("connect"), "no connection details");

  const afterApp = await realPgDb.queryOne("SELECT directory_consent FROM farmer_applications WHERE id=$1", [appRow.id]);
  assert.equal(afterApp.directory_consent, beforeConsent, "consent unchanged after rollback");
  const afterEvents = (await realPgDb.queryOne("SELECT COUNT(*)::int AS c FROM farmer_application_events WHERE application_id=$1", [appRow.id])).c;
  assert.equal(afterEvents, beforeEvents, "no event inserted after rollback");

  assert.equal(afterRequestConnects - beforeConnects, 1, "exactly one connect");
  assert.equal(afterRequestReleases - beforeReleases, 1, "exactly one release");

  // subsequent valid request succeeds
  await new Promise(resolve => server.close(resolve));
  const { server: s2, base: b2 } = await makeServer(realPgDb);
  t.after(async () => { await new Promise(resolve => s2.close(resolve)); });

  const ok = await request(b2, "/farmer-applications/me/directory-visibility", { token: farmerLogin.accessToken, method: "PATCH", body: { directory_consent: true } });
  assert.equal(ok.response.status, 200, "subsequent request succeeds");
  assert.equal(ok.data.application.directory_consent, 1, "consent updated on success");

  const finalApp = await realPgDb.queryOne("SELECT directory_consent FROM farmer_applications WHERE user_id=$1", [uid]);
  assert.equal(finalApp.directory_consent, true, "final consent true");

  await realPgDb.close();
  await closePostgresPool();
});

test("hybrid HTTP: PG success comparison", { skip: !hasPg }, async (t) => {
  await db.ready;
  const realPgDb = createSharedDatabase({ env: { ...process.env, DATABASE_CLIENT: "postgres", DATABASE_URL: process.env.POSTGRES_TEST_DATABASE_URL, DATABASE_SSL: "disable" } });

  const { server, base } = await makeServer(realPgDb);
  t.after(async () => { await new Promise(resolve => server.close(resolve)); });

  const farmer = await signup(base, "Farmer2", "m4dc-farmer2@example.test", "test-password-123");
  await run(db, "UPDATE users SET role='farmer', is_admin=0, email_verified=1 WHERE id=?", [farmer.user.id]);
  const farmerLogin = await login(base, "m4dc-farmer2@example.test", "test-password-123");
  const uid = farmer.user.id;

  await seedApproved(realPgDb, uid);

  const beforeEvents = (await realPgDb.queryOne("SELECT COUNT(*)::int AS c FROM farmer_application_events WHERE application_id=(SELECT id FROM farmer_applications WHERE user_id=$1)", [uid])).c;
  const res = await request(base, "/farmer-applications/me/directory-visibility", { token: farmerLogin.accessToken, method: "PATCH", body: { directory_consent: true } });
  assert.equal(res.response.status, 200);
  assert.equal(res.data.application.directory_consent, 1);

  const afterEvents = (await realPgDb.queryOne("SELECT COUNT(*)::int AS c FROM farmer_application_events WHERE application_id=(SELECT id FROM farmer_applications WHERE user_id=$1)", [uid])).c;
  assert.equal(afterEvents, beforeEvents + 1, "exactly one event on success");

  const sqliteUser = await get(db, "SELECT role FROM users WHERE id=?", [uid]);
  assert.equal(sqliteUser.role, "farmer", "SQLite user intact");

  await realPgDb.close();
});
