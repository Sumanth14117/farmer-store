"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const { test } = require("node:test");
const { loadMigrations } = require("../postgres/migrationRunner");

const MIGRATIONS_DIR = path.join(__dirname, "..", "postgres", "migrations");
const testUrl =
  process.env.POSTGRES_TEST_DATABASE_URL ||
  (process.env.POSTGRES_INTEGRATION_TESTS === "1" ? process.env.DATABASE_URL : "");
const hasDatabase = Boolean(testUrl && testUrl.trim());
const skipOpts = { skip: !hasDatabase };

test("postgres trigger security: all discovered migrations are recorded with matching checksums", skipOpts, async () => {
  const { Pool } = require("pg");
  const expected = loadMigrations(MIGRATIONS_DIR);
  const pool = new Pool({ connectionString: testUrl.trim(), ssl: false });
  try {
    const r = await pool.query("SELECT version, name, checksum FROM postgres_schema_migrations ORDER BY version");
    assert.equal(r.rows.length, expected.length);
    assert.equal(expected.length, 10);
    for (let i = 0; i < expected.length; i += 1) {
      assert.equal(Number(r.rows[i].version), expected[i].version);
      assert.equal(r.rows[i].name, expected[i].name);
      assert.equal(r.rows[i].checksum, expected[i].checksum);
    }
  } finally {
    await pool.end();
  }
});

test("postgres trigger security: 90 trigger functions are invoker, pinned and non-public", skipOpts, async () => {
  const { Pool } = require("pg");
  const pool = new Pool({ connectionString: testUrl.trim(), ssl: false });
  try {
    const r = await pool.query(`
      SELECT count(*)::int AS total,
             count(*) FILTER (WHERE p.prosecdef)::int AS secdef,
             count(*) FILTER (WHERE p.proconfig IS NULL OR NOT (p.proconfig::text LIKE '%search_path=pg_catalog, pg_temp%'))::int AS unpinned,
             count(*) FILTER (WHERE (p.proacl IS NULL OR array_to_string(p.proacl, ',') ~ '(^|,)=[Xx]/'))::int AS public_execute
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname LIKE 'fs_trg_%'
    `);
    assert.equal(r.rows[0].total, 90);
    assert.equal(r.rows[0].secdef, 0);
    assert.equal(r.rows[0].unpinned, 0);
    assert.equal(r.rows[0].public_execute, 0);
  } finally {
    await pool.end();
  }
});

test("postgres trigger security: helper and 90 triggers exist", skipOpts, async () => {
  const { Pool } = require("pg");
  const pool = new Pool({ connectionString: testUrl.trim(), ssl: false });
  try {
    const funcs = await pool.query("SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname='fs_gen_random_bytes'");
    const triggers = await pool.query("SELECT count(*)::int AS n FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND NOT t.tgisinternal");
    assert.equal(funcs.rows[0].n, 1);
    assert.equal(triggers.rows[0].n, 90);
  } finally {
    await pool.end();
  }
});

test("postgres trigger security: direct trigger invocation is rejected", skipOpts, async () => {
  const { Pool } = require("pg");
  const pool = new Pool({ connectionString: testUrl.trim(), ssl: false });
  try {
    await assert.rejects(
      () => pool.query("SELECT public.fs_trg_admin_activity_events_no_delete()"),
      () => true
    );
  } finally {
    await pool.end();
  }
});

test("postgres compatibility functions: all eight are invoker, pinned, non-public and compatible", skipOpts, async () => {
  const { Pool } = require("pg");
  const pool = new Pool({ connectionString: testUrl.trim(), ssl: false });
  const expectedNames = [
    "json_valid",
    "json_extract",
    "json_type",
    "json_each",
    "strftime",
    "bool_eq_int",
    "bool_ne_int",
    "int4_to_bool",
  ];
  try {
    const r = await pool.query(
      `SELECT p.proname,
              p.prosecdef,
              p.proconfig,
              array_to_string(p.proacl, ',') AS acl
       FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public' AND p.proname = ANY($1::text[])
       ORDER BY p.proname`,
      [expectedNames]
    );
    assert.equal(r.rows.length, 8);
    for (const row of r.rows) {
      assert.equal(row.prosecdef, false, `${row.proname} must be SECURITY INVOKER`);
      assert.deepEqual(row.proconfig, ["search_path=pg_catalog, pg_temp"], `${row.proname} search_path must be pinned`);
      assert.equal(row.acl === null || /(^|,)=[Xx]\//.test(row.acl), false, `${row.proname} must not grant EXECUTE to PUBLIC`);
    }

    // Behavioral compatibility checks.
    const behavior = await pool.query(
      `SELECT
         public.json_valid('{"ok":true}'::text) AS jv_ok,
         public.json_valid('{bad'::text) AS jv_bad,
         public.json_extract('{"a":{"b":"hi"}}'::text, '$.a.b') AS jx,
         public.json_type('{"a":1}'::text, '$.a') AS jt_int,
         public.json_type('{"a":true}'::text, '$.a') AS jt_bool,
         (SELECT count(*)::int FROM public.json_each('["x","y"]'::text)) AS je_count,
         public.strftime('%Y-%m-%d', '2026-12-21T00:00:00Z'::timestamptz) AS sf_date,
         public.bool_eq_int(true, 1) AS be_true,
         public.bool_eq_int(false, 1) AS be_false,
         public.bool_ne_int(true, 0) AS bn_true,
         public.int4_to_bool(1) AS i2b_true,
         public.int4_to_bool(0) AS i2b_false`
    );
    const b = behavior.rows[0];
    assert.equal(b.jv_ok, true);
    assert.equal(b.jv_bad, false);
    assert.equal(b.jx, "hi");
    assert.equal(b.jt_int, "integer");
    assert.equal(b.jt_bool, "true");
    assert.equal(b.je_count, 2);
    assert.equal(b.sf_date, "2026-12-21");
    assert.equal(b.be_true, true);
    assert.equal(b.be_false, false);
    assert.equal(b.bn_true, true);
    assert.equal(b.i2b_true, true);
    assert.equal(b.i2b_false, false);
  } finally {
    await pool.end();
  }
});