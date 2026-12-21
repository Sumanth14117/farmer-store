"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const hasDb = Boolean(process.env.POSTGRES_TEST_DATABASE_URL || process.env.POSTGRES_INTEGRATION_TESTS);
const { createSharedDatabase } = require("../sharedDatabase");
const { updateDirectoryVisibility } = require("../repositories/farmerApplicationRepository");

function makeFailingDb(realDb, failOnRunCall) {
  let runCount = 0;
  const wrapped = {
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
  return wrapped;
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

test("PG: successful write + event inserted", { skip: !hasDb }, async () => {
  const db = createSharedDatabase({ env: process.env });
  const uid = 9101;
  await seedApproved(db, uid);
  const app = await db.queryOne("SELECT id, directory_consent FROM farmer_applications WHERE user_id=$1", [uid]);
  const beforeEvents = (await db.queryOne("SELECT COUNT(*)::int AS c FROM farmer_application_events WHERE application_id=$1", [app.id])).c;

  const r = await updateDirectoryVisibility(db, { userId: uid, userRole: "farmer", consent: true });
  assert.ok(r);
  assert.equal(r.directory_consent, 1);

  const afterApp = await db.queryOne("SELECT directory_consent FROM farmer_applications WHERE id=$1", [app.id]);
  assert.equal(afterApp.directory_consent, true);
  const afterEvents = (await db.queryOne("SELECT COUNT(*)::int AS c FROM farmer_application_events WHERE application_id=$1", [app.id])).c;
  assert.equal(afterEvents, beforeEvents + 1);
  await db.close();
});

test("PG: missing application", { skip: !hasDb }, async () => {
  const db = createSharedDatabase({ env: process.env });
  const r = await updateDirectoryVisibility(db, { userId: 999999, userRole: "farmer", consent: true });
  assert.equal(r.missing, true);
  await db.close();
});

test("PG: conflict behavior no partial write", { skip: !hasDb }, async () => {
  const db = createSharedDatabase({ env: process.env });
  const uid = 9102;
  await db.run("INSERT INTO users (id, email, password, name, role, status) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (id) DO NOTHING",
    [uid, "u9102@test", "x", "U", "customer", "active"]);
  const existing = await db.queryOne("SELECT id FROM farmer_applications WHERE user_id=$1", [uid]);
  if (!existing) {
    await db.run(`INSERT INTO farmer_applications (user_id, farm_name, full_name, contact_phone, farm_description, farm_address, state, district, city_village, pincode, farming_type, primary_crops, farm_size, farm_size_unit, years_experience, farming_practices, status, directory_consent)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,FALSE)`,
      [uid, "F", "Full", "+91 1", "desc", "addr", "Karnataka", "Mysuru", "City", "570001", "individual_farmer", "rice", 1, "acre", 1, "prac", "draft"]);
  } else {
    await db.run("UPDATE farmer_applications SET status='draft', directory_consent=FALSE WHERE user_id=$1", [uid]);
  }
  const app = await db.queryOne("SELECT id, directory_consent FROM farmer_applications WHERE user_id=$1", [uid]);
  const beforeConsent = app.directory_consent;
  const beforeEvents = (await db.queryOne("SELECT COUNT(*)::int AS c FROM farmer_application_events WHERE application_id=$1", [app.id])).c;

  const r = await updateDirectoryVisibility(db, { userId: uid, userRole: "customer", consent: true });
  assert.equal(r.conflict, true);
  const afterApp = await db.queryOne("SELECT directory_consent FROM farmer_applications WHERE id=$1", [app.id]);
  assert.equal(afterApp.directory_consent, beforeConsent);
  const afterEvents = (await db.queryOne("SELECT COUNT(*)::int AS c FROM farmer_application_events WHERE application_id=$1", [app.id])).c;
  assert.equal(afterEvents, beforeEvents);
  await db.close();
});

test("PG: injected failure rolls back, no partial data, connection released", { skip: !hasDb }, async () => {
  const realDb = createSharedDatabase({ env: process.env });
  const uid = 9103;
  await seedApproved(realDb, uid);
  const app = await realDb.queryOne("SELECT id, directory_consent FROM farmer_applications WHERE user_id=$1", [uid]);
  const beforeConsent = app.directory_consent;
  const beforeEvents = (await realDb.queryOne("SELECT COUNT(*)::int AS c FROM farmer_application_events WHERE application_id=$1", [app.id])).c;

  const failingDb = makeFailingDb(realDb, 2);
  await assert.rejects(() => updateDirectoryVisibility(failingDb, { userId: uid, userRole: "farmer", consent: true }));

  const afterApp = await realDb.queryOne("SELECT directory_consent FROM farmer_applications WHERE id=$1", [app.id]);
  assert.equal(afterApp.directory_consent, beforeConsent);
  const afterEvents = (await realDb.queryOne("SELECT COUNT(*)::int AS c FROM farmer_application_events WHERE application_id=$1", [app.id])).c;
  assert.equal(afterEvents, beforeEvents);

  const r2 = await updateDirectoryVisibility(realDb, { userId: uid, userRole: "farmer", consent: true });
  assert.ok(r2);
  assert.equal(r2.directory_consent, 1);
  await realDb.close();
});

test("PG: concurrent updates leave consistent state", { skip: !hasDb }, async () => {
  const db = createSharedDatabase({ env: process.env });
  const uid = 9104;
  await seedApproved(db, uid);
  const app = await db.queryOne("SELECT id FROM farmer_applications WHERE user_id=$1", [uid]);
  const beforeEvents = (await db.queryOne("SELECT COUNT(*)::int AS c FROM farmer_application_events WHERE application_id=$1", [app.id])).c;

  const results = await Promise.all([
    updateDirectoryVisibility(db, { userId: uid, userRole: "farmer", consent: true }),
    updateDirectoryVisibility(db, { userId: uid, userRole: "farmer", consent: false }),
  ]);
  for (const r of results) assert.ok(r && !r.missing && !r.conflict, "both operations succeed");

  const finalApp = await db.queryOne("SELECT directory_consent FROM farmer_applications WHERE id=$1", [app.id]);
  assert.ok(finalApp.directory_consent === true || finalApp.directory_consent === false);
  const afterEvents = (await db.queryOne("SELECT COUNT(*)::int AS c FROM farmer_application_events WHERE application_id=$1", [app.id])).c;
  assert.equal(afterEvents, beforeEvents + 2, "two successful events added");
  // no orphan events
  const orphans = (await db.queryOne("SELECT COUNT(*)::int AS c FROM farmer_application_events WHERE application_id=$1 AND (from_status IS NULL AND to_status IS NULL)", [app.id])).c;
  assert.equal(orphans, 0, "no orphan events");
  await db.close();
});
