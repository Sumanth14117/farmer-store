"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");

const testUrl =
  process.env.POSTGRES_TEST_DATABASE_URL ||
  (process.env.POSTGRES_INTEGRATION_TESTS === "1" ? process.env.DATABASE_URL : "");

const hasDatabase = Boolean(testUrl && testUrl.trim());

test(
  "PostgreSQL schema migrations and parity",
  { skip: !hasDatabase },
  async () => {
    const env = { ...process.env };
    env.DATABASE_CLIENT = "postgres";
    env.DATABASE_URL = testUrl.trim();
    env.DATABASE_SSL = env.DATABASE_SSL || "disable";

    const { runPostgresMigrations } = require("../postgres/migrationRunner");
    const migrationResult = await runPostgresMigrations({ env, logger: console });
    assert.equal(migrationResult.total, 14);

    const { runSchemaParity } = require("../postgres/schemaParity");
    const parity = await runSchemaParity({ env });
    assert.equal(parity.ok, true, JSON.stringify(parity, null, 2));

    const { readDatabaseConfig } = require("../databaseConfig");
    const { createDatabaseAdapter } = require("../databaseAdapter");
    const config = readDatabaseConfig(env);
    const adapter = createDatabaseAdapter({ env });
    const pool = adapter.postgres.getPool();
    try {
      const client = await pool.connect();
      try {
        await client.query("SELECT setval(pg_get_serial_sequence('users','id'), GREATEST(COALESCE((SELECT MAX(id) FROM users), 0), 1), (SELECT COUNT(*) > 0 FROM users))");
        // Unique email per run keeps this probe idempotent across repeated runs.
        const probeEmail = `integration-${process.pid}-${Date.now()}@example.test`;
        const identity = await client.query(
          'INSERT INTO "users" ("name","email","password","is_admin","status","email_verified","mfa_enabled","failed_login_count","is_demo","password_hash","role") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING "id"',
          ["Integration User", probeEmail, "hash", false, "active", true, false, 0, false, "hash", "customer"]
        );
        assert.ok(Number.isInteger(identity.rows[0].id));
        await client.query('DELETE FROM "users" WHERE "email"=$1', [probeEmail]);

        const money = await client.query(
          'SELECT "price" FROM "products" LIMIT 1'
        );
        assert.ok(money, "products table is queryable");

        const json = await client.query(
          "SELECT '{\"ok\":true}'::jsonb AS value"
        );
        assert.equal(json.rows[0].value.ok, true);

        // Live verification of the cross-database type contract.
        const contract = await client.query(
          "SELECT '2026-01-02T08:34:05.789+05:30'::timestamptz AS ts, 'null'::jsonb AS json_null, '42'::int8 AS big, NULL::text AS sql_null, '[1,2]'::jsonb AS arr"
        );
        assert.equal(contract.rows[0].ts, "2026-01-02 03:04:05");
        assert.equal(contract.rows[0].json_null, null);
        assert.equal(contract.rows[0].big, 42);
        assert.equal(contract.rows[0].sql_null, null);
        assert.deepEqual(contract.rows[0].arr, [1, 2]);
      } finally {
        client.release();
      }
    } finally {
      await adapter.postgres.close();
    }
  }
);
