"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createSharedDatabase } = require("../sharedDatabase");

function makeDb() {
  if (process.env.DATABASE_CLIENT === "postgres") {
    return createSharedDatabase({ env: process.env });
  }
  return createSharedDatabase({ env: { ...process.env, DATABASE_CLIENT: "sqlite" } });
}

test("shared db: connection and health", async () => {
  const db = makeDb();
  const h = await db.health();
  assert.equal(h.ok, true);
  await db.close();
});

test("shared db: parameterized single-row read", async () => {
  const db = makeDb();
  const r = await db.queryOne("SELECT 1 AS ok", []);
  assert.equal(Number(r.ok), 1);
  await db.close();
});

test("shared db: transaction commit and rollback", async () => {
  const db = (process.env.DATABASE_CLIENT === "postgres")
    ? createSharedDatabase({ env: process.env })
    : createSharedDatabase({ env: { ...process.env, DATABASE_CLIENT: "sqlite" } });
  if (db.client === "postgres") {
    // Keep scratch objects out of the public schema so schema parity and other
    // test files never see them.
    await db.run("DROP SCHEMA IF EXISTS sd_scratch CASCADE");
    await db.run("CREATE SCHEMA sd_scratch");
    await db.run("CREATE TABLE sd_scratch.sd_t (id serial PRIMARY KEY, v text)");
    const r = await db.transaction(async (tx) => {
      await tx.run("INSERT INTO sd_scratch.sd_t(v) VALUES($1)", ["a"]);
      const c = await tx.queryOne("SELECT count(*)::int AS c FROM sd_scratch.sd_t");
      return c.c;
    });
    assert.equal(r, 1);
    const after = await db.queryOne("SELECT count(*)::int AS c FROM sd_scratch.sd_t");
    assert.equal(after.c, 1);
    await db.run("INSERT INTO sd_scratch.sd_t(v) VALUES($1)", ["keep"]);
    await assert.rejects(async () => {
      await db.transaction(async (tx) => {
        await tx.run("INSERT INTO sd_scratch.sd_t(v) VALUES($1)", ["boom"]);
        throw new Error("fail");
      });
    });
    const after2 = await db.queryOne("SELECT count(*)::int AS c FROM sd_scratch.sd_t");
    assert.equal(after2.c, 2);
    await db.run("DROP SCHEMA sd_scratch CASCADE");
  } else {
    await db.run("CREATE TABLE IF NOT EXISTS sd_t (id INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT)");
    await db.run("DELETE FROM sd_t");
    const r = await db.transaction(async (tx) => {
      await tx.run("INSERT INTO sd_t(v) VALUES(?)", ["a"]);
      const c = await tx.queryOne("SELECT count(*) AS c FROM sd_t");
      return c.c;
    });
    assert.equal(r, 1);
    const after = await db.queryOne("SELECT count(*) AS c FROM sd_t");
    assert.equal(after.c, 1);
    await db.run("INSERT INTO sd_t(v) VALUES(?)", ["keep"]);
    await assert.rejects(async () => {
      await db.transaction(async (tx) => {
        await tx.run("INSERT INTO sd_t(v) VALUES(?)", ["boom"]);
        throw new Error("fail");
      });
    });
    const after2 = await db.queryOne("SELECT count(*) AS c FROM sd_t");
    assert.equal(after2.c, 2);
  }
  await db.close();
});

test("shared db: multi-row read and update/delete", async () => {
  const db = (process.env.DATABASE_CLIENT === "postgres")
    ? createSharedDatabase({ env: process.env })
    : createSharedDatabase({ env: { ...process.env, DATABASE_CLIENT: "sqlite" } });
  if (db.client === "postgres") {
    await db.run("DROP SCHEMA IF EXISTS sd_scratch CASCADE");
    await db.run("CREATE SCHEMA sd_scratch");
    await db.run("CREATE TABLE sd_scratch.sd_u (id serial PRIMARY KEY, v text)");
    await db.run("INSERT INTO sd_scratch.sd_u(v) VALUES($1)", ["x"]);
    await db.run("INSERT INTO sd_scratch.sd_u(v) VALUES($1)", ["y"]);
    const rows = await db.query("SELECT v FROM sd_scratch.sd_u ORDER BY id");
    assert.equal(rows.rowCount, 2);
    await db.run("UPDATE sd_scratch.sd_u SET v=$1 WHERE v=$2", ["z", "x"]);
    const r = await db.queryOne("SELECT v FROM sd_scratch.sd_u WHERE v=$1", ["z"]);
    assert.equal(r.v, "z");
    await db.run("DELETE FROM sd_scratch.sd_u WHERE v=$1", ["y"]);
    const c = await db.queryOne("SELECT count(*)::int AS c FROM sd_scratch.sd_u");
    assert.equal(c.c, 1);
    await db.run("DROP SCHEMA sd_scratch CASCADE");
  } else {
    await db.run("CREATE TABLE IF NOT EXISTS sd_u (id INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT)");
    await db.run("DELETE FROM sd_u");
    await db.run("INSERT INTO sd_u(v) VALUES(?)", ["x"]);
    await db.run("INSERT INTO sd_u(v) VALUES(?)", ["y"]);
    const rows = await db.query("SELECT v FROM sd_u ORDER BY id");
    assert.equal(rows.rowCount, 2);
    await db.run("UPDATE sd_u SET v=? WHERE v=?", ["z", "x"]);
    const r = await db.queryOne("SELECT v FROM sd_u WHERE v=?", ["z"]);
    assert.equal(r.v, "z");
    await db.run("DELETE FROM sd_u WHERE v=?", ["y"]);
    const c = await db.queryOne("SELECT count(*) AS c FROM sd_u");
    assert.equal(c.c, 1);
  }
  await db.close();
});

test("shared db: postgres does not silently fall back to sqlite", async () => {
  const db = createSharedDatabase({ env: { ...process.env, DATABASE_CLIENT: "postgres", DATABASE_URL: "postgresql://postgres:wrong@127.0.0.1:5498/farmer_store_m4a_test", DATABASE_SSL: "disable" } });
  assert.equal(db.client, "postgres");
  const h = await db.health();
  assert.equal(h.ok, false);
  await db.close().catch(() => {});
});
