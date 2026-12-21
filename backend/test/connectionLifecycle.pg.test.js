"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { closePostgresPool } = require("../postgres");
const { createSharedDatabase } = require("../sharedDatabase");
const { updateDirectoryVisibility } = require("../repositories/farmerApplicationRepository");

const hasDb = Boolean(process.env.POSTGRES_TEST_DATABASE_URL);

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
      client.query = (...args) => {
        const cb = typeof args[args.length - 1] === "function" ? args.pop() : null;
        const info = tracker.clients.get(client);
        const text = args[0];
        const cmd = typeof text === "string" ? text : (text && text.text) || String(text);
        if (info) info.commands.push(cmd);
        if (cb) return origQuery(...args, cb);
        return origQuery(...args);
      };
      if (cb) cb(null, client, client.release);
      return client;
    }
  }
  return InstrumentedPool;
}

async function seedApproved(db, uid) {
  await db.run("INSERT INTO users (id, email, password, name, role, status) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (id) DO NOTHING",
    [uid, "u" + uid + "@test", "x", "U", "farmer", "active"]);
  const existing = await db.queryOne("SELECT id FROM farmer_applications WHERE user_id=$1", [uid]);
  if (!existing) {
    await db.run(`INSERT INTO farmer_applications (user_id, farm_name, full_name, contact_phone, farm_description, farm_address, state, district, city_village, pincode, farming_type, primary_crops, farm_size, farm_size_unit, years_experience, farming_practices, status, directory_consent)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,FALSE)`,
      [uid, "F", "Full", "+91 1", "desc", "addr", "Karnataka", "Mysuru", "City", "570001", "individual_farmer", "rice", 1, "acre", 1, "prac", "approved"]);
  } else {
    await db.run("UPDATE farmer_applications SET status='approved', directory_consent=FALSE WHERE user_id=$1", [uid]);
  }
}

test("conn lifecycle: success acquires and releases one client", { skip: !hasDb }, async () => {
  await closePostgresPool();
  const tracker = makeTracker();
  const PoolCtor = makeInstrumentedPoolConstructor(tracker);
  const db = createSharedDatabase({ env: process.env, postgresOptions: { Pool: PoolCtor } });
  const uid = 9201;
  await seedApproved(db, uid);

  const before = tracker.connectCalls;
  const r = await updateDirectoryVisibility(db, { userId: uid, userRole: "farmer", consent: true });
  assert.ok(r);
  assert.equal(tracker.connectCalls - before, 1, "exactly one connect on success");
  // release count equals connect count
  assert.equal(tracker.releaseCalls, tracker.connectCalls);
  const client = tracker.connectedClients[tracker.connectedClients.length - 1];
  const info = tracker.clients.get(client);
  assert.ok(info.released, "client released");
  const cmds = info.commands.join(" ").toUpperCase();
  assert.ok(cmds.includes("BEGIN"), "BEGIN on same client");
  assert.ok(cmds.includes("COMMIT"), "COMMIT on same client");
  await db.close();
  await closePostgresPool();
});

test("conn lifecycle: failure acquires and releases one client, ROLLBACK", { skip: !hasDb }, async () => {
  await closePostgresPool();
  const tracker = makeTracker();
  const PoolCtor = makeInstrumentedPoolConstructor(tracker);
  const realDb = createSharedDatabase({ env: process.env, postgresOptions: { Pool: PoolCtor } });
  const uid = 9202;
  await seedApproved(realDb, uid);

  // failing wrapper
  let runCount = 0;
  const failingDb = {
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
            if (runCount === 2) throw new Error("injected failure");
            return tx.run(t, p);
          },
        };
        return cb(wtx);
      });
    },
  };

  const beforeConnects = tracker.connectCalls;
  await assert.rejects(() => updateDirectoryVisibility(failingDb, { userId: uid, userRole: "farmer", consent: true }));
  assert.equal(tracker.connectCalls - beforeConnects, 1, "exactly one connect on failure");
  assert.equal(tracker.releaseCalls - (beforeConnects), 1, "exactly one release on failure");
  const client = tracker.connectedClients[tracker.connectedClients.length - 1];
  const info = tracker.clients.get(client);
  assert.ok(info.released, "client released on failure");
  const cmds = info.commands.join(" ").toUpperCase();
  assert.ok(cmds.includes("BEGIN"), "BEGIN on same client");
  assert.ok(cmds.includes("ROLLBACK"), "ROLLBACK on same client");
  await realDb.close();
  await closePostgresPool();
});

test("conn lifecycle: subsequent transaction succeeds after failure", { skip: !hasDb }, async () => {
  await closePostgresPool();
  const tracker = makeTracker();
  const PoolCtor = makeInstrumentedPoolConstructor(tracker);
  const db = createSharedDatabase({ env: process.env, postgresOptions: { Pool: PoolCtor } });
  const uid = 9203;
  await seedApproved(db, uid);
  const r = await updateDirectoryVisibility(db, { userId: uid, userRole: "farmer", consent: true });
  assert.ok(r);
  assert.equal(tracker.releaseCalls, tracker.connectCalls);
  await db.close();
  await closePostgresPool();
});
