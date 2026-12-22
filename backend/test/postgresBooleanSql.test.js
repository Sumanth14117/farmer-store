const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const sqlite3 = require("sqlite3");
const { run, get } = require("../sqlite");
const { translateSqliteSqlToPostgres } = require("../sqliteToPostgres");
const { createApplicantRouter } = require("../farmerApplicationRoutes");

test("SQLite accepts explicit Boolean literals in user, order, product, and preference SQL", async () => {
  const db = new sqlite3.Database(":memory:");
  try {
    await run(db, `CREATE TABLE boolean_sql_probe (
      id INTEGER PRIMARY KEY,
      email_verified BOOLEAN NOT NULL DEFAULT 0,
      mfa_enabled BOOLEAN NOT NULL DEFAULT 0,
      is_admin BOOLEAN NOT NULL DEFAULT 0,
      quantity INTEGER NOT NULL DEFAULT 0,
      available BOOLEAN NOT NULL DEFAULT 1,
      auto_sold_out BOOLEAN NOT NULL DEFAULT 0,
      inventory_reserved BOOLEAN NOT NULL DEFAULT 0,
      legacy BOOLEAN NOT NULL DEFAULT 0,
      directory_consent BOOLEAN NOT NULL DEFAULT 0,
      in_app_enabled BOOLEAN NOT NULL DEFAULT 1,
      email_enabled BOOLEAN NOT NULL DEFAULT 1
    )`);
    await run(db, `INSERT INTO boolean_sql_probe(
      id,email_verified,mfa_enabled,is_admin,quantity,available,auto_sold_out,
      inventory_reserved,legacy,directory_consent,in_app_enabled,email_enabled
    ) VALUES(1,TRUE,TRUE,FALSE,1,TRUE,FALSE,TRUE,FALSE,FALSE,TRUE,TRUE)`);
    await run(db, `UPDATE boolean_sql_probe
      SET email_verified=TRUE, mfa_enabled=FALSE, directory_consent=TRUE
      WHERE id=? AND email_verified=TRUE AND mfa_enabled=TRUE`, [1]);
    await run(db, `UPDATE boolean_sql_probe
      SET available=CASE WHEN quantity - ? = 0 THEN FALSE ELSE available END,
          auto_sold_out=CASE WHEN quantity - ? = 0 THEN TRUE ELSE auto_sold_out END,
          inventory_reserved=FALSE, legacy=FALSE
      WHERE id=? AND available=TRUE AND quantity>=? AND inventory_reserved=TRUE AND legacy=FALSE`,
    [1, 1, 1, 1]);
    await run(db, `UPDATE boolean_sql_probe
      SET in_app_enabled=FALSE, email_enabled=FALSE
      WHERE id=? AND in_app_enabled=TRUE AND email_enabled=TRUE`, [1]);

    const row = await get(db, "SELECT * FROM boolean_sql_probe WHERE id=1");
    assert.equal(Number(row.email_verified), 1);
    assert.equal(Number(row.mfa_enabled), 0);
    assert.equal(Number(row.is_admin), 0);
    assert.equal(Number(row.available), 0);
    assert.equal(Number(row.auto_sold_out), 1);
    assert.equal(Number(row.inventory_reserved), 0);
    assert.equal(Number(row.legacy), 0);
    assert.equal(Number(row.directory_consent), 1);
    assert.equal(Number(row.in_app_enabled), 0);
    assert.equal(Number(row.email_enabled), 0);
  } finally {
    await new Promise((resolve) => db.close(resolve));
  }
});

test("PostgreSQL translation preserves explicit Boolean literals and integer counters", () => {
  const statements = [
    "UPDATE users SET email_verified=TRUE, email_verified_at=CURRENT_TIMESTAMP WHERE id=? AND email_verified=FALSE",
    "UPDATE users SET mfa_enabled=FALSE WHERE id=? AND mfa_enabled=TRUE",
    "UPDATE orders SET inventory_reserved=FALSE, stock_restored_at=? WHERE id=? AND inventory_reserved=TRUE AND legacy=FALSE",
    "UPDATE products SET available=CASE WHEN quantity - ? = 0 THEN FALSE ELSE available END, auto_sold_out=CASE WHEN quantity - ? = 0 THEN TRUE ELSE auto_sold_out END WHERE id = ? AND available = TRUE",
    "INSERT INTO orders(user_id,inventory_reserved,legacy) VALUES(?,TRUE,FALSE)",
    "INSERT INTO payment_event_ingestions(provider,provider_event_id,legacy_evidence) VALUES(?,?,FALSE)",
    "INSERT INTO user_notification_preferences(user_id,in_app_enabled,email_enabled) VALUES(?,TRUE,TRUE)",
  ];
  const booleanColumns = "email_verified|mfa_enabled|inventory_reserved|legacy|legacy_evidence|available|auto_sold_out|in_app_enabled|email_enabled";
  for (const sql of statements) {
    const translated = translateSqliteSqlToPostgres(sql);
    assert.match(translated, /\bTRUE\b|\bFALSE\b/);
    assert.doesNotMatch(translated, new RegExp(`\\b(${booleanColumns})\\s*(?:=|<>|!=)\\s*[01]\\b`, "i"));
    assert.doesNotMatch(translated, /THEN\s+[01]\s+ELSE\s+(?:available|auto_sold_out)\b/i);
    assert.match(translated, /\$\d+/);
  }

  const numericCounts = translateSqliteSqlToPostgres(
    "SELECT SUM(CASE WHEN quantity=0 THEN 1 ELSE 0 END) AS sold_out FROM products"
  );
  assert.match(numericCounts, /quantity=0/);
  assert.match(numericCounts, /THEN 1 ELSE 0 END/);
});

test("Farmer application submit accepts PostgreSQL boolean directory_consent", async (t) => {
  const baseApplication = {
    id: 1,
    user_id: 1,
    revision: 1,
    status: "draft",
    farm_name: "Green Farm",
    full_name: "Farmer Name",
    contact_phone: "+91 98765 43210",
    contact_email: "farmer@example.test",
    farm_description: "A complete farm description.",
    farm_address: "Farm lane",
    state: "Karnataka",
    district: "Mysuru",
    city_village: "Mysuru",
    pincode: "570001",
    latitude: null,
    longitude: null,
    farming_type: "individual_farmer",
    primary_crops: "Tomato",
    additional_crop_info: null,
    farm_size: 2,
    farm_size_unit: "acre",
    years_experience: 5,
    farming_practices: "Crop rotation",
    directory_consent: true,
  };
  function createHandle(row) {
    const state = { row: { ...row } };
    const handle = {
      client: "postgres",
      async get(sql) {
        if (/SELECT \* FROM farmer_applications WHERE user_id=/i.test(sql)) return state.row;
        if (/FROM farmer_applications WHERE id=/i.test(sql)) return state.row;
        return null;
      },
      async all() { return []; },
      async run(sql) {
        if (/UPDATE farmer_applications SET contact_email=/i.test(sql)) state.row.status = "pending";
        return { changes: 1, lastID: 1 };
      },
      async transaction(callback) { return callback(handle); },
    };
    return { handle, state };
  }
  async function submit(row) {
    const { handle } = createHandle(row);
    const app = express();
    app.use(express.json());
    app.use("/farmer-applications", createApplicantRouter({
      db: handle,
      auth: (req, _res, next) => { req.user = { id: 1, role: "customer", email: "farmer@example.test" }; next(); },
      applicationWriteLimit: (_req, _res, next) => next(),
    }));
    const server = await new Promise((resolve) => {
      const started = app.listen(0, "127.0.0.1", () => resolve(started));
    });
    try {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/farmer-applications/me/submit`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      return { status: response.status, data: await response.json() };
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }

  const accepted = await submit(baseApplication);
  assert.equal(accepted.status, 200, JSON.stringify(accepted.data));
  assert.equal(accepted.data.application.status, "pending");

  const rejected = await submit({ ...baseApplication, directory_consent: false });
  assert.equal(rejected.status, 400, JSON.stringify(rejected.data));
  assert.ok(rejected.data.fields.includes("public directory consent"));
});
