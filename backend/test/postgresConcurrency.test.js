"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");

const testUrl =
  process.env.POSTGRES_TEST_DATABASE_URL ||
  (process.env.POSTGRES_INTEGRATION_TESTS === "1" ? process.env.DATABASE_URL : "");
const hasDatabase = Boolean(testUrl && testUrl.trim());
const skipOpts = { skip: !hasDatabase };

function success(result) {
  return Boolean(result && !result.code && (result.rowCount > 0 || Array.isArray(result.rows)));
}

async function runSerializedPair(c1, c2, run1, run2) {
  await c1.query("BEGIN");
  await c2.query("BEGIN");
  await c1.query("SET LOCAL lock_timeout = '3000ms'");
  await c2.query("SET LOCAL lock_timeout = '3000ms'");
  const p1 = Promise.resolve().then(run1).then(
    (result) => ({ idx: 0, client: c1, result }),
    (error) => ({ idx: 0, client: c1, result: error })
  );
  const p2 = Promise.resolve().then(run2).then(
    (result) => ({ idx: 1, client: c2, result }),
    (error) => ({ idx: 1, client: c2, result: error })
  );
  // Settle whichever query finishes first BEFORE awaiting the other so a
  // transaction waiting on the winner's row/index lock can proceed immediately.
  const first = await Promise.race([p1, p2]);
  if (first.result && !first.result.code) {
    try { await first.client.query("COMMIT"); } catch (_) { await first.client.query("ROLLBACK").catch(() => {}); }
  } else {
    await first.client.query("ROLLBACK").catch(() => {});
  }
  const second = await (first.idx === 0 ? p2 : p1);
  if (second.result && !second.result.code) {
    try { await second.client.query("COMMIT"); } catch (_) { await second.client.query("ROLLBACK").catch(() => {}); }
  } else {
    await second.client.query("ROLLBACK").catch(() => {});
  }
  const results = [null, null];
  results[first.idx] = first.result;
  results[second.idx] = second.result;
  return results;
}

test("postgres concurrency: product delete and order insert do not both succeed", skipOpts, async () => {
  const { Pool } = require("pg");
  const pool = new Pool({ connectionString: testUrl.trim(), ssl: false });
  try {
    const product = await pool.query("INSERT INTO products (name, price) VALUES ($1, $2) RETURNING id", ["p6-concurrency-product", 1]);
    const productId = product.rows[0].id;
    const c1 = await pool.connect();
    const c2 = await pool.connect();
    let r1; let r2;
    try {
      [r1, r2] = await runSerializedPair(
        c1,
        c2,
        () => c1.query("DELETE FROM products WHERE id = $1", [productId]),
        () => c2.query("INSERT INTO orders (user_id, items, total) VALUES ($1, $2, $3)", [null, JSON.stringify([{ productId, quantity: 1 }]), 1])
      );
    } finally {
      c1.release();
      c2.release();
    }
    assert.ok(success(r1) + success(r2) <= 1, "product delete and order insert must serialize");
  } finally {
    await pool.end();
  }
});

test("postgres concurrency: duplicate ingestion does not both succeed", skipOpts, async () => {
  const { Pool } = require("pg");
  const pool = new Pool({ connectionString: testUrl.trim(), ssl: false });
  const event = `evt_dup_${Date.now()}`;
  try {
    const c1 = await pool.connect();
    const c2 = await pool.connect();
    let r1; let r2;
    try {
      const q = `INSERT INTO payment_event_ingestions (provider, provider_event_id, event_type, received_at, legacy_evidence) VALUES ('p6conc', '${event}', 'charge', CURRENT_TIMESTAMP, true) RETURNING id`;
      [r1, r2] = await runSerializedPair(c1, c2, () => c1.query(q), () => c2.query(q));
    } finally {
      c1.release();
      c2.release();
    }
    assert.ok(success(r1) + success(r2) <= 1, "duplicate ingestion must not both commit");
  } finally {
    await pool.end();
  }
});

test("postgres concurrency: cross-ledger identity serializes", skipOpts, async () => {
  const { Pool } = require("pg");
  const pool = new Pool({ connectionString: testUrl.trim(), ssl: false });
  const event = `evt_cross_${Date.now()}`;
  let ingestionId = null;
  try {
    const ingestion = await pool.query(
      `INSERT INTO payment_event_ingestions (provider, provider_event_id, event_type, received_at, legacy_evidence) VALUES ('p6conc', '${event}', 'charge', CURRENT_TIMESTAMP, true) RETURNING id`
    );
    ingestionId = ingestion.rows[0].id;
    const c1 = await pool.connect();
    const c2 = await pool.connect();
    let r1; let r2;
    try {
      const q = `INSERT INTO payment_events (provider, provider_event_id, event_type, payment_status, amount_minor, currency, provider_payment_intent_id, processing_outcome) VALUES ('p6conc', '${event}', 'charge', 'pending', 1, 'INR', 'pi_cross', 'applied') RETURNING id`;
      [r1, r2] = await runSerializedPair(c1, c2, () => c1.query(q), () => c2.query(q));
    } finally {
      c1.release();
      c2.release();
    }
    assert.ok(success(r1) + success(r2) <= 1, "cross-ledger identity must serialize");
  } finally {
    await pool.end();
  }
});